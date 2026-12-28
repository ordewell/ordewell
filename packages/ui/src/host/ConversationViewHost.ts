import type { ApprovalRequestMessage, Attachment, LegacyPlanState, SurfacePlan, SessionMessage, TranscriptWritten } from '@ordewell/core';
// The browser-safe entry: a host that runs in a renderer (the desktop app) folds the same view.
import {
  aheadOfDraft, EMPTY_CONVERSATION, EMPTY_HOLD, followTurn, fromTranscript, holdPrompt, NO_TURN, reconcileApprovals, stopTurn, TRIMMED_LOGS_NOTE, unsendAll, unsendFitting, unsendLatest, messagesThatFit,
  attachedNames, type ConversationInput, type ConversationView, type DisplayBlock, type GatedConversation, type HeldPrompt, type LocalEntry, type PromptHold,
  type TurnGate,
} from '@ordewell/core/plan-utils';
import { diffConversation } from '../shared/conversationPatch';
import type { HostToWebview, SharedPrompt } from '../shared/protocol';

const FLUSH_MS = 30;

const isUserMessage = (block: DisplayBlock): boolean => block.type === 'message' && block.role === 'user';

/**
 * One message of the shared queue as the host keeps it: what the webview is
 * shown, and the files it was sent with, which a Send now that takes it and is
 * refused gives back to the composer. The webview is never sent `files`.
 */
export type QueuedPrompt = SharedPrompt & { readonly files?: readonly Attachment[] };

const shownQueue = (queue: readonly QueuedPrompt[]): SharedPrompt[] => queue.map(({ files: _files, ...shown }) => shown);

/** Words going back to the composer, and the files they were sent with, which the session keeps. */
const unsentPrompt = (text: string, attachments: readonly Attachment[] = []): HostToWebview => ({
  type: 'promptUnsent', text, ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
});

/** What a reopened session is drawn from; `trimmedAt`, its `SessionMeta`'s, when the sweep removed its raw logs; `older`, what is drawn already of the messages before these. */
export type SavedConversation = (Pick<SurfacePlan, 'conversationHistory' | 'researchLog' | 'plannerUsage' | 'pendingTurns'> | Pick<LegacyPlanState, 'conversationHistory' | 'researchLog' | 'plannerUsage' | 'pendingTurns'>) & { trimmedAt?: string; older?: readonly DisplayBlock[] };

/**
 * The planner conversation the chat webview draws (#53), held on the host:
 * session events and local notices fold into core's view here, and the webview
 * only ever mirrors it.
 *
 * It goes out as block patches, not snapshots. A snapshot re-sends every block
 * — every command's full output — on each text delta, so a delta late in a
 * long session would cost the whole session so far. Core's reducer keeps each
 * untouched block's identity, so a patch costs only the blocks that changed.
 * Deltas also arrive faster than a frame, so patches wait `FLUSH_MS` and go out
 * as one per burst, which is one webview render rather than one per token.
 *
 * It also holds the queued prompts — what the user typed while a turn was in
 * flight — because they belong to this conversation: a reset or a reloaded
 * session drops them along with the view they were written against.
 */
export class ConversationViewHost {
  private view: ConversationView = EMPTY_CONVERSATION;
  private sent: readonly DisplayBlock[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private gate: TurnGate = NO_TURN;
  private held: PromptHold = EMPTY_HOLD;
  /** The newest message drawn as the user's, with the files themselves, which its line only names. */
  private noted: { text: string; attachments: readonly Attachment[] } | undefined;
  /** The queue the session's clients share, as last told; empty where the host holds prompts alone. */
  private shared: readonly QueuedPrompt[] = [];
  /** The queue as it stood before a Send now took from it, until the session says how it stands. */
  private takenFrom: readonly QueuedPrompt[] | null = null;
  /** The open turn produced output since the last flush; see `plannerTurnAlive`. */
  private alive = false;
  /** The planner is parked on the agent probe; a webview that opens now was never told. */
  private detecting = false;

  constructor(private readonly post: (msg: HostToWebview) => void) {}

  get blocks(): readonly DisplayBlock[] {
    return this.view.blocks;
  }

  /** `transcript_written`: a joined turn's replay only (see `replayTurn`). */
  receive(msg: SessionMessage | TranscriptWritten): void {
    if (msg.type === 'planner_liveness') {
      this.post({ type: 'plannerLiveness' });
      return;
    }
    if (msg.type === 'planner_detection') {
      this.detecting = msg.waiting;
      this.post({ type: 'plannerDetection', waiting: msg.waiting });
      return;
    }
    const wasOpen = this.gate.open;
    this.update(followTurn(this.view, this.gate, msg));
    if (this.gate.open !== wasOpen) {
      if (this.gate.open !== null) this.detecting = false;
      this.announceTurn();
    } else if (wasOpen !== null && 'turnId' in msg && msg.turnId === wasOpen) {
      // Only an event tagged with the turn the gate holds open: untagged or
      // late traffic of an ended or stopped one must never re-lock the input.
      this.alive = true;
      this.timer ??= setTimeout(() => this.flush(), FLUSH_MS);
    }
  }

  /** `attachments`: a user's prompt's files, named under it. */
  note(role: LocalEntry['role'], text: string, attachments: readonly Attachment[] = []): void {
    if (role === 'user') this.noted = { text, attachments };
    this.fold({ type: 'local_entry', role, text, ...(attachments.length > 0 ? { attachments: attachedNames(attachments) } : {}) });
  }

  holdPrompt(text: string, attachments: readonly Attachment[] = []): void {
    this.showHeld(holdPrompt(this.held, text, attachments));
  }

  get holding(): boolean {
    return this.held.length > 0;
  }

  /**
   * How many of the user's messages drawn here say `text`, whole or as lines of
   * their own: the session sends what is queued together as one message.
   */
  timesSaid(text: string): number {
    const said = `\n${text.trim()}\n`;
    return this.view.blocks.filter((block) => isUserMessage(block) && block.type === 'message' && `\n${block.text.trim()}\n`.includes(said)).length;
  }

  /** What the newest of them says. */
  lastSaid(): string | undefined {
    const newest = [...this.view.blocks].reverse().find(isUserMessage);
    return newest?.type === 'message' ? newest.text : undefined;
  }

  /** Whether the person had the last word: nothing the planner said is drawn after it. */
  waitsForReply(): boolean {
    const last = [...this.view.blocks].reverse().find((block) => block.type === 'message' && block.role !== 'system');
    return last !== undefined && isUserMessage(last);
  }

  /** Whether the queue every client shares holds `text`. */
  queues(text: string): boolean {
    return this.shared.some((prompt) => prompt.text.trim() === text.trim());
  }

  /** Everything held here, handed over to a queue every client shares. */
  takeHeld(): PromptHold {
    const held = this.held;
    if (held.length > 0) this.showHeld(EMPTY_HOLD);
    return held;
  }

  /** The shared queue as the session says it stands now. */
  showQueue(queue: readonly QueuedPrompt[]): void {
    this.takenFrom = null;
    if (queue.length === 0 && this.shared.length === 0) return;
    this.shared = queue;
    this.post({ type: 'sharedQueue', queue: shownQueue(queue) });
  }

  /** This client's newest in the shared queue, the one Esc takes back. */
  newestOwnQueued(): SharedPrompt | undefined {
    return [...this.shared].reverse().find((p) => p.own);
  }

  /**
   * What a Send now takes from the shared queue, off the screen at once; the
   * session confirms. As the session takes it: oldest first, as many as the
   * message's `files` leave room for, the rest still queued. Each with the
   * files the host was told it carries, for a refusal to give back.
   */
  takeQueued(files = 0): HeldPrompt[] {
    const n = messagesThatFit(this.shared, files);
    const taken = this.shared.slice(0, n).map((p) => ({ text: p.text, ...(p.files?.length ? { attachments: p.files } : {}) }));
    const before = this.shared;
    this.showQueue(before.slice(n));
    this.takenFrom = before;
    return taken;
  }

  /** The Send now never reached the session, which still holds its queue, unless it has said how that stands since. */
  returnQueued(): void {
    if (this.takenFrom) this.showQueue(this.takenFrom);
  }

  /**
   * Takes back the newest held prompt. It refills the composer only when the
   * composer was empty; over a draft it is discarded, so taking it back never
   * buries what is being typed. The host decides what goes, not the webview: a
   * prompt the turn's end sent in the meantime has already gone, and must not
   * also reappear.
   */
  unsendPrompt(toComposer: boolean): void {
    const latest = unsendLatest(this.held);
    if (!latest) return;
    if (toComposer) this.post(unsentPrompt(latest.text, latest.attachments));
    this.showHeld(latest.rest);
  }

  /**
   * Everything held, as the one message the next turn answers: the prompts
   * glued in the order typed. Asked by whoever owns the host's turn once it
   * has fully ended — the `planner_turn_ended` event comes while the turn is
   * still unwinding, too early to start the next one. The webview is told
   * they went, since it did not send them itself: a Try Again still offered
   * for the turn before would draw that turn's message a second time.
   */
  nextPrompt(): HeldPrompt | undefined {
    // Within the cap on a message's files: what is left goes once this has been answered.
    const all = unsendFitting(this.held);
    if (!all) return undefined;
    this.showHeld(all.rest);
    this.post({ type: 'heldPromptsSent' });
    return { text: all.text, ...(all.attachments ? { attachments: all.attachments } : {}) };
  }

  /**
   * What a Send now sends (ADR-0017 Q2): everything held, glued in the order
   * typed, with `draft` — the composer's text, which may be empty — last. The
   * hold empties, so nothing is left to follow the forced turn — but for the
   * cap on a message's files: only as many prompts, oldest first, go as the
   * draft's own `files` leave room for, and any past it stay held to follow
   * the forced turn. The files held with them come along, in the order typed.
   */
  takeAll(draft: string, files = 0): HeldPrompt {
    const all = unsendFitting(this.held, files);
    if (!all) return { text: draft };
    this.showHeld(all.rest);
    return { text: aheadOfDraft(all.text, draft), ...(all.attachments ? { attachments: all.attachments } : {}) };
  }

  /**
   * A Send now the planner refused before its turn began: what it took from
   * the hold and the composer goes back to the composer, above anything typed
   * since, rather than being lost with a turn that never ran (as the TUI's
   * restoreForced does). A stop is not a refusal: its caller does not call this.
   * The files it took come back with it, files alone included.
   */
  giveBack(text: string, attachments: readonly Attachment[] = []): void {
    if (text.trim() || attachments.length > 0) this.post(unsentPrompt(text, attachments));
  }

  /**
   * A message the planner refused before any turn started (planner_not_ready):
   * it was never sent, so it is taken back off the chat rather than left drawn
   * as the user's, and goes back to the composer with what was held behind it,
   * above anything typed since, so none of it is sent into the same refusal
   * and nothing has to be typed again (as the TUI's giveBackUnsent does).
   * `drawn`: what the chat shows for it, where that is more than goes back.
   */
  unsent(text: string, attachments: readonly Attachment[] = [], shown = text): void {
    const { blocks } = this.view;
    let at = blocks.length - 1;
    while (at >= 0 && !isUserMessage(blocks[at])) at--;
    const drawn = blocks[at];
    if (drawn?.type === 'message' && drawn.text === shown) this.show({ ...this.view, blocks: [...blocks.slice(0, at), ...blocks.slice(at + 1)] });
    const held = unsendAll(this.held);
    if (held) this.showHeld(held.rest);
    this.giveBack(held ? [text, held.text].filter(Boolean).join('\n') : text, [...attachments, ...(held?.attachments ?? [])]);
  }

  /**
   * Try Again: `text`, drawn already as the newest message, is sent again. The
   * failed turn that answered it lets the line go, with the skill loads drawn
   * under it, so the turn answering it now takes that line over instead of
   * drawing it a second time. Answers the files it was sent with.
   */
  resend(text: string): readonly Attachment[] {
    this.redraw(text);
    return this.noted?.text === text ? this.noted.attachments : [];
  }

  private redraw(text: string): void {
    const { blocks } = this.view;
    let at = blocks.length - 1;
    while (at >= 0 && !isUserMessage(blocks[at])) at--;
    const drawn = blocks[at];
    if (drawn?.type !== 'message' || drawn.text !== text || drawn.turnId === undefined) return;
    let end = at + 1;
    for (let next = blocks[end]; next?.type === 'skill_load' && next.turnId === drawn.turnId; next = blocks[end]) end++;
    const line = { ...drawn };
    delete line.turnId;
    this.show({ ...this.view, blocks: [...blocks.slice(0, at), line, ...blocks.slice(end)] });
  }

  /**
   * The user stopped the planner. The turn ends on screen now rather than when
   * the backend notices the abort, and whatever it still streams until its
   * real end is dropped. Queued prompts go back to the input rather than
   * following the stop — the host may not have opened the turn yet, so they
   * are released whether or not one is.
   */
  stop(): void {
    const all = unsendAll(this.held);
    if (all) {
      this.post(unsentPrompt(all.text, all.attachments));
      this.showHeld(all.rest);
    }
    if (this.gate.open === null) {
      // The webview locks its composer at send, before the host has opened the
      // turn. Announcing the closed turn releases that gate even when there is
      // nothing here to stop; otherwise later plan updates stay dropped.
      this.post({ type: 'plannerTurn', active: false });
      return;
    }
    this.update(stopTurn(this.view, this.gate));
    this.announceTurn();
  }

  /** The view a saved session reopens with, built from its records alone (#51). */
  reload(saved: SavedConversation): void {
    const view = fromTranscript(saved.conversationHistory, saved.researchLog, saved.plannerUsage, saved.pendingTurns);
    this.replace(saved.older?.length ? { ...view, blocks: [...saved.older, ...view.blocks] } : view);
    // A task's log opened from here finds nothing: the session says why before anyone looks.
    if (saved.trimmedAt !== undefined) this.note('system', TRIMMED_LOGS_NOTE);
  }

  /** Older messages, before all that is drawn: at once, so whoever is told they are there finds them. */
  prepend(older: readonly DisplayBlock[]): void {
    if (older.length === 0) return;
    this.show({ ...this.view, blocks: [...older, ...this.view.blocks] });
    this.flush();
  }

  /** The view as it stands, for a host that shows it again later; `open` when a turn still runs in it, `stopped` when one was stopped here whose end the session has not told. */
  get kept(): { view: ConversationView; open: boolean; stopped: boolean } {
    return { view: this.view, open: this.gate.open !== null, stopped: this.gate.stopped !== null };
  }

  /** A view {@link kept} earlier: what it looked like, with nothing of the turn that may have run in it. */
  restore(view: ConversationView): void {
    this.replace(view);
  }

  /**
   * The planner's requests the Session says are still waiting. A reload is
   * drawn from the transcript, which keeps no approval card, and a request is
   * announced once — so without this a card still waiting was gone, and
   * nothing was left to answer it with.
   */
  waiting(requests: readonly ApprovalRequestMessage[]): void {
    this.show(reconcileApprovals(this.view, requests));
  }

  /**
   * A new session or a cleared plan. A turn the webview asked for that never
   * opened here belongs to the old session too: replace() stops whatever is
   * open and announces the closed turn either way (see stop()).
   */
  reset(): void {
    this.showQueue([]);
    this.replace(EMPTY_CONVERSATION);
  }

  /** A new webview holds nothing, so it is sent every block. */
  resync(): void {
    this.sent = [];
    this.flush();
    this.post({ type: 'heldPrompts', prompts: this.held });
    if (this.shared.length > 0) this.post({ type: 'sharedQueue', queue: shownQueue(this.shared) });
    this.postTurn();
    if (this.detecting) this.post({ type: 'plannerDetection', waiting: true });
  }

  flush(): void {
    this.send(false);
  }

  private send(replaced: boolean): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const patch = diffConversation(this.sent, this.view.blocks);
    this.sent = this.view.blocks;
    if (patch) this.post(replaced ? { ...patch, replaced } : patch);
    if (this.alive && this.gate.open !== null) this.post({ type: 'plannerTurnAlive' });
    this.alive = false;
  }

  // A turn still open belongs to the view being replaced; stopping it keeps
  // its late output out of the new one. Its queued prompts are dropped, not
  // given back: they were written for a conversation that is gone.
  private replace(view: ConversationView): void {
    if (this.held.length > 0) this.showHeld(EMPTY_HOLD);
    this.stop();
    this.view = view;
    this.send(true);
  }

  private showHeld(held: PromptHold): void {
    this.held = held;
    this.post({ type: 'heldPrompts', prompts: held });
  }

  // The turn opening or closing flushes first, so the webview never learns of
  // the change ahead of the blocks it was drawn with.
  private announceTurn(): void {
    this.flush();
    this.postTurn();
  }

  private postTurn(): void {
    const open = this.gate.open !== null;
    this.post({ type: 'plannerTurn', active: open, ...(open && this.gate.openedAt ? { startedAt: this.gate.openedAt } : {}) });
  }

  private fold(input: ConversationInput): void {
    this.update(followTurn(this.view, this.gate, input));
  }

  private update({ view, gate }: GatedConversation): void {
    this.gate = gate;
    this.show(view);
  }

  private show(next: ConversationView): void {
    if (next === this.view) return;
    this.view = next;
    this.timer ??= setTimeout(() => this.flush(), FLUSH_MS);
  }
}
