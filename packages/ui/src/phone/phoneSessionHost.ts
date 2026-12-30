import type { Attachment } from '@ordewell/core';
import { fromKeyboard } from '../chat/slashSuggestions';
import { isBuiltinSlashCommand, slashHelp } from '../shared/slashCommands';
import type { WebviewToHost } from '../shared/protocol';
import { lessAskingConfirmation } from '../host/confirmations';
import { DaemonSessionHost, type DaemonSessionHostOptions } from '../host/DaemonSessionHost';
import type { Confirm, HostEnv } from '../host/hostEnv';
import type { ChildPlanPort } from '../host/WebviewHandler';
import type { PhoneBridge, PhoneSessionStart } from './bridge';
import { isBareCommand, NOT_ON_PHONE, PHONE_COMMANDS, phoneCommand } from './commands';
import type { PhoneTransport } from './phoneTransport';
import { Sending, textOf, type ChatRead, type KeptSends } from './sending';

/** Commands that open a screen and read no words. */
const SCREEN_ONLY: ReadonlySet<string> = new Set(['settings', 'inbox', 'sessions', 'new']);

/**
 * How often a session is opened by itself in a row when no answer comes. The
 * connection is every screen's: one tunnel may break it once, but twice may be
 * this load, which would break it at each return, the list of sessions' too.
 */
const MOST_LOST = 2;

/** The app's own dialog; no answer, or one that was not offered, is no. */
function confirmOver(bridge: PhoneBridge): Confirm {
  return async (request) => {
    const answer = await bridge.ask(request.message, request.detail, request.choices.map(({ id, label }) => ({ id, label })));
    return request.choices.find((choice) => choice.id === answer)?.id ?? null;
  };
}

function phoneEnv(bridge: PhoneBridge): HostEnv {
  return {
    surface: 'phone',
    appName: 'the phone app',
    confirm: confirmOver(bridge),
    askForKey: () => { throw new Error('API keys are added on the computer, not from a phone.'); },
    openLogin: () => { throw new Error('Sign in on the computer: a phone cannot.'); },
    // The app opens an https page alone, in the phone's browser.
    openExternal: (url) => { void bridge.openLink(url).catch(() => undefined); },
    // Nothing of a session is kept on the phone.
    storage: { get: () => null, set: () => undefined },
    // The page is told nothing by the app: the web view says when it is in front again.
    onFocus: (listener) => {
      const shown = (): void => { if (document.visibilityState === 'visible') listener(); };
      document.addEventListener('visibilitychange', shown);
      return () => document.removeEventListener('visibilitychange', shown);
    },
  };
}

/** The one session of the page: ui's session logic over the app's channel, held to that session. */
export class PhoneSessionHost extends DaemonSessionHost {
  private readonly offStatus: () => void;

  constructor(private readonly start: PhoneSessionStart, private readonly phone: PhoneTransport, private readonly bridge: PhoneBridge, options: DaemonSessionHostOptions = {}) {
    super(start.workspace, phone, phoneEnv(bridge), { tellRestored: false, rereadOnRejoin: true, inParts: true, startOnce: true, ...(start.start ? { newSessionId: start.sessionId } : {}), ...options });
    this.memory = start.memory;
    this.offStatus = phone.onStatus((status) => { if (status.state !== 'connected') return; this.sending?.connected(); void this.show(); this.checkoutChanged(); });
  }

  /** Whether the session itself is on screen, and not the blank one every host starts with. */
  get showing(): boolean {
    return this.sessionId === this.start.sessionId;
  }

  /** Whether it is no longer opened by itself: that is the person's to ask. */
  get leftAlone(): boolean {
    return !this.showing && this.phone.lostLoads - this.lostBefore >= MOST_LOST;
  }

  private lostBefore = 0;
  /** Of the page before this one, until it was shown. */
  private memory: string | undefined;

  /** Opens the page's session, unless it is already open: its own socket keeps it from then on. */
  async show(): Promise<void> {
    const { memory } = this;
    this.memory = undefined;
    // Before a word from the computer, and with no way to it too: what it says since is read behind it.
    if (memory !== undefined && !this.showing && this.recall(this.start.sessionId, memory)) return;
    if (this.showing || this.leftAlone || this.getSnapshot().opening !== undefined) return;
    if ((await this.phone.status()).state !== 'connected') return;
    await this.open(this.start.sessionId);
  }

  /** The person asks for it again, after it did not load: now, or once there is a connection. */
  async tryAgain(): Promise<void> {
    this.lostBefore = this.phone.lostLoads;
    if (this.showing) return this.readConversation();
    await this.show();
  }

  override async open(sessionId: string): Promise<void> {
    // The page is one session's: another is opened from the app's own list.
    if (sessionId !== this.start.sessionId) return;
    await super.open(sessionId);
  }

  override async handle(msg: WebviewToHost): Promise<void> {
    if (msg.type === 'changeSettings') {
      // One tap is all that is between a finger and the setting: whatever has Ordewell ask less is asked first, here or in the shared handler.
      const question = lessAskingConfirmation(msg.change);
      if (question && await confirmOver(this.bridge)(question) !== 'accept') return;
    }
    if (msg.type === 'newSession') return this.say('Start a new session from the list of sessions.');
    if ((msg.type === 'sendMessage' || msg.type === 'sendMessageNow' || msg.type === 'holdPrompt') && isBuiltinSlashCommand(msg.text)) {
      if (await this.answered(msg.text)) return;
    }
    const { state } = this.getSnapshot();
    // Taken back over a draft, the newest that waits is dropped, and no word says so.
    const dropped = msg.type === 'unsendPrompt' && !msg.toComposer ? state.held.at(-1) : undefined;
    if (dropped) this.sending?.letGo(dropped);
    const done = this.sending?.start(msg, state, () => ({ memory: this.remember()?.text, connected: this.phone.connected }), () => this.getSnapshot().state);
    await super.handle(msg);
    // Let go meanwhile, the page gives nothing back: the next one does.
    if (this.sending) done?.();
  }

  private sending: Sending | undefined;
  private looking = false;

  /** Where what is sent is kept until it is answered. */
  keepSent(kept: KeptSends): () => void {
    const sending = new Sending(kept);
    this.sending = sending;
    return this.subscribe(() => { if (this.sending === sending) sending.heard(this.getSnapshot().state); });
  }

  /**
   * Puts back in the composer what a page before this one sent and the
   * computer does not have. It is asked anew: what is on screen may be that
   * page's memory, which shows the words as sent.
   */
  async giveBackSent(): Promise<void> {
    const { sending } = this;
    if (!sending?.asks || this.looking) return;
    this.looking = true;
    try {
      const ask = async (older: { before?: string }) => await this.call('sessions.load', { id: this.start.sessionId, workspace: this.workspace, part: 'chat', ...older }) as ChatRead;
      const reads = [await ask({})];
      for (let before = sending.readsOn(reads); before !== undefined && this.sending === sending; before = sending.readsOn(reads)) {
        const page = await ask({ before });
        // A computer that has no pages answers its newest again, which says nothing of what is older: the words stay kept.
        if (!('part' in page) || page.before !== before) return;
        reads.push(page);
      }
      if (this.sending !== sending) return;
      const lost = sending.lacking(reads);
      if (lost.length > 0) this.askPlanner(textOf(lost), lost.flatMap(({ files }) => files ?? []));
    } catch {
      // Still kept: asked again with the next connection, or by the next page.
    } finally {
      this.looking = false;
    }
  }

  /** Whether a command is answered here: with a screen of the phone's own, or the sentence for one it has not got. */
  private async answered(text: string): Promise<boolean> {
    const command = phoneCommand(text);
    const [word, ...words] = text.trim().slice(1).split(/\s+/);
    // Nothing that answers with a sentence here takes the words with it: the composer has let go of them already.
    const keptWith = async (sentence: string): Promise<true> => {
      if (!isBareCommand(text)) this.askPlanner(text);
      await this.say(sentence);
      return true;
    };
    const refusal = NOT_ON_PHONE[command];
    if (refusal !== undefined) return keptWith(refusal);
    // These only open a screen.
    if (SCREEN_ONLY.has(command) && !isBareCommand(text)) return keptWith(`/${word} is a command only when it is typed alone, so nothing was sent.`);
    // A sentence is not a planner's name, and the computer's pick would read its first word as one.
    if (command === 'planner' && words.length > 1) return keptWith(`/${word} takes one planner's name, so nothing was sent.`);
    switch (command) {
      case 'help':
        await this.say(slashHelp(PHONE_COMMANDS));
        return true;
      case 'planner':
        // With a planner named, it is picked as on the computer.
        if (/\s\S/.test(text.trim())) return false;
        this.navigator?.showSettings?.();
        return true;
      case 'settings':
        this.navigator?.showSettings?.();
        return true;
      case 'inbox':
        this.navigator?.showNeedsYou?.();
        return true;
      case 'sessions':
        await this.bridge.goTo('sessions');
        return true;
      case 'new':
        await this.bridge.goTo('newSession');
        return true;
      default:
        return false;
    }
  }

  /**
   * A subplanner has a screen of its own here, over the socket its tasks are
   * read from too, so opening one is the page's to do from wherever it is
   * asked, and a person's words go to the one on screen.
   */
  protected override childPort(pane: ChildPlanPort): ChildPlanPort {
    return {
      refresh: () => pane.refresh(),
      open: async (childId, taskId) => { this.navigator?.openChild?.(childId, taskId); },
      close: () => undefined,
      message: (childId, text) => this.childPlan(childId).message(fromKeyboard(text)),
      answer: (answer) => this.childPlan(answer.childId).answer(answer),
      plans: () => pane.plans(),
      tree: (query) => pane.tree(query),
      stop: (childId, taskId) => pane.stop(childId, taskId),
      // Its own socket tells its screen what became of an act on it.
      show: async () => undefined,
      openTaskLog: async (childId, taskId) => { this.navigator?.openChildTask?.(childId, taskId, taskId); },
    };
  }

  /** Whether the session is there: always, but for one still to be started. */
  get started(): boolean {
    return this.start.start === undefined || this.getSnapshot().goal !== '';
  }

  private beginning: Promise<boolean> | null = null;
  private goalSent = false;

  /**
   * Has the computer let go of what was uploaded for a start that was then
   * cancelled: no session will name it. Never once a goal may have reached the
   * computer, since what is uploaded may be that session's by then.
   */
  dropUploads(): void {
    if (this.goalSent || this.started || this.start.start?.begun) return;
    void this.call('sessions.removeAttachments', { id: this.start.sessionId, workspace: this.workspace }).catch(() => undefined);
  }

  /**
   * Starts the session with its goal, and answers whether it is there. A
   * second call while one is under way is the same start; so is one after the
   * connection was lost, since the computer takes each id once.
   */
  begin(goal: string, files: readonly Attachment[] = []): Promise<boolean> {
    this.goalSent = true;
    // Not through `handle`: the start screen has told a command from a goal already.
    this.beginning ??= this.sendAsWritten(fromKeyboard(goal), files.map((kept) => ({ kept }))).then(() => this.started).finally(() => { this.beginning = null; });
    return this.beginning;
  }

  /** Looks for a session whose start was sent by a page iOS ended since. */
  async resume(): Promise<boolean> {
    if (!this.start.start?.begun || this.started) return this.started;
    return this.startStands(this.start.sessionId);
  }

  /** The app is told once: the page is a session's from then on. */
  tellStarted(): void {
    void this.bridge.started(this.getSnapshot().goal).catch(() => undefined);
  }

  override release(): void {
    this.offStatus();
    this.sending = undefined;
    super.release();
  }

  private say(text: string): Promise<void> {
    return super.handle({ type: 'addNote', text });
  }
}
