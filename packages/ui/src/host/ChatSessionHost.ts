import type { Attachment, DaemonErrorCode, RunnerId } from '@ordewell/core';
// The browser-safe entry: the desktop renderer runs this too.
import { glued, sendNowGivesBack, type HeldPrompt } from '@ordewell/core/plan-utils';
import type { ComposerFile, SentFile } from '../shared/protocol';
import type { ConversationViewHost } from './ConversationViewHost';
import { MergeAll, type MergePort } from './MergeAll';
import { TaskControls, type TaskControlPort } from './TaskControls';

/** How one planner turn is asked for: a Send now stops the turn in flight and is answered in the one replacing it. */
export interface ChatTurn {
  readonly now: boolean;
  /** A Send now that takes the shared queue along, ahead of its own text. */
  readonly queued?: boolean;
  /** The runners a fresh session's first turn plans with, as the chat's pills had them. */
  readonly runners?: readonly RunnerId[];
  /** The files the message was sent with, already the session's (`SessionPort.attach`). */
  readonly attachments?: readonly Attachment[];
}

/** How a turn ended, in the daemon's codes, which an in-process session maps its errors to. */
export type TurnOutcome = { readonly ok: true } | {
  readonly ok: false;
  readonly code?: DaemonErrorCode;
  /** The message is known not to have reached the session: it goes back to the composer. */
  readonly unsent?: true;
};

/**
 * What a surface's session answers for the chat: the in-process Session in the
 * extension, the daemon's routes in the desktop app (ADR-0063 H7). The prompt
 * side is here; the plan's controls are {@link TaskControlPort}, and Merge all's
 * are {@link MergePort}.
 */
export interface SessionPort extends TaskControlPort, MergePort {
  /** The queue every client of the session shares; absent where the chat is the session's only client. */
  readonly queue?: SharedQueuePort;
  /**
   * Whether a planner turn holds the session as the surface last saw it: a
   * prompt typed now is held, and Send now stops that turn.
   */
  generating(): boolean;
  /**
   * Whether a turn this surface asked for is still waiting on its answer. The
   * release after a turn asks only this: over a daemon the answer can come in
   * before the frame that ends the turn, and a prompt held for that turn must
   * not wait on the frame.
   */
  answering(): boolean;
  /**
   * One planner turn answering `text`. It resolves once the surface's handling
   * of the turn has returned (its plan shown, its error reported), with how
   * the turn ended.
   */
  converse(text: string, turn: ChatTurn): Promise<TurnOutcome>;
  /**
   * Keep the files the composer attached in the session (the daemon's upload
   * route, or the in-process session's own store), answering each as a
   * message names it. Throws for one the session refuses. A surface whose
   * composer attaches nothing need not have it.
   */
  attach?(files: readonly ComposerFile[]): Promise<Attachment[]>;
  /**
   * Keep a message for `sessionId`, which the window left while its files
   * uploaded, until that session is on screen again. Absent where an upload
   * cannot outlast the session on screen.
   */
  keepUnsent?(sessionId: string, message: HeldPrompt): void;
}

/** A planner queue the session keeps for all its clients (ADR-0084 M8). */
export interface SharedQueuePort {
  /** Whether a turn the session itself runs is there to wait behind; before it is seen, the chat holds. */
  ready(): boolean;
  add(text: string, attachments?: readonly Attachment[]): Promise<void>;
  /** What the removed message said, with the files it was sent with; undefined once a turn already has it. */
  remove(id: string): Promise<HeldPrompt | undefined>;
}

/** The files the session keeps already, of those a message is sent with. */
const keptOf = (files: readonly SentFile[]): Attachment[] => files.flatMap((f) => ('kept' in f ? [f.kept] : []));

/**
 * The planner chat's prompt actions, the same on every surface (ADR-0017 Q1,
 * Q2): what is typed during a turn is held, the held prompts go glued once the
 * turn is over, and Send now takes everything held with the draft last and
 * stops the turn in flight. It keeps nothing of its own: the hold lives in the
 * conversation it was written against, so a surface may build one per message.
 * A slash command is the surface's to run before it gets here. The plan's
 * system commands go through it too, and so does Merge all with the questions
 * it asks, so a surface keeps only its transport.
 */
export class ChatSessionHost {
  private readonly controls: TaskControls;
  private readonly merging: MergeAll;

  constructor(
    private readonly conversation: ConversationViewHost,
    private readonly port: SessionPort,
  ) {
    this.controls = new TaskControls(port);
    this.merging = new MergeAll(port);
  }

  /**
   * A prompt sent from the chat. Typed during a turn it is held: starting
   * another turn now would race the one in flight. A button's message (not
   * typed) is not the user's words, so it is neither held nor shown as theirs.
   */
  async send(text: string, typed: boolean, runners?: readonly RunnerId[], files: readonly SentFile[] = []): Promise<void> {
    // Awaited only with files: a prompt alone is held in the same tick it arrived in, as before.
    const attachments = files.length > 0 ? await this.upload(text, files) : [];
    if (!attachments) return;
    if (typed && this.port.generating()) {
      await this.holdOrQueue(text, [], attachments);
      return;
    }
    await this.answer(text, typed, runners, attachments);
  }

  /**
   * The files go to the session before the message that names them, in the
   * order attached; one the session keeps already (given back to the
   * composer) goes as it is. A refusal sends nothing: the words go back to
   * the composer with the files the session keeps, and the surface says why.
   * Null once another session came on screen meanwhile: the message is kept
   * for its own, and the one on screen is told nothing of it.
   */
  private async upload(text: string, files: readonly SentFile[]): Promise<Attachment[] | null> {
    const here = this.port.sessionId();
    const left = (attachments: Attachment[]): boolean => {
      if (!this.port.keepUnsent || this.port.sessionId() === here) return false;
      this.port.keepUnsent(here, { text, attachments });
      return true;
    };
    const fresh = files.filter((f): f is ComposerFile => !('kept' in f));
    try {
      if (fresh.length === 0) return keptOf(files);
      if (!this.port.attach) throw new Error('This window cannot send attachments.');
      const uploaded = await this.port.attach(fresh);
      const attachments = files.map((f) => ('kept' in f ? f.kept : uploaded[fresh.indexOf(f)]));
      return left(attachments) ? null : attachments;
    } catch (error) {
      if (left(keptOf(files))) return null;
      this.conversation.giveBack(text, keptOf(files));
      throw error;
    }
  }

  /** Try Again: the message of a turn that failed, shown in the conversation already, sent as it was. */
  async sendAgain(text: string, runners?: readonly RunnerId[]): Promise<void> {
    const attachments = this.conversation.resend(text);
    const outcome = await this.port.converse(text, { now: false, ...(runners ? { runners } : {}), ...(attachments.length > 0 ? { attachments } : {}) });
    if (!outcome.ok && outcome.unsent) this.conversation.unsent(text, attachments);
    else await this.turnEnded();
  }

  /**
   * A prompt the chat held because it saw a turn in flight. Whether it is held
   * here is the surface's call; false means that turn has ended since, and the
   * surface sends it as typed.
   */
  async hold(text: string, files: readonly SentFile[] = []): Promise<boolean> {
    if (!this.port.generating()) return false;
    const attachments = files.length > 0 ? await this.upload(text, files) : [];
    if (attachments) await this.holdOrQueue(text, [], attachments);
    return true;
  }

  /** Esc: the newest this client typed, held here or in the shared queue; another client's stays. */
  async unsend(toComposer: boolean): Promise<void> {
    if (this.conversation.holding) {
      this.conversation.unsendPrompt(toComposer);
      return;
    }
    const own = this.conversation.newestOwnQueued();
    if (own) await this.unqueue(own.id, toComposer);
  }

  /** A queued row's ×, whoever queued it. It refills an empty composer only, its files with its words. */
  async unqueue(id: string, toComposer: boolean): Promise<void> {
    const removed = await this.port.queue?.remove(id);
    if (removed !== undefined && toComposer) this.conversation.giveBack(removed.text, removed.attachments);
  }

  /** What was held before the session's turn was seen joins the queue every client is shown. */
  async shareHeld(): Promise<void> {
    if (!this.port.queue?.ready()) return;
    const held = this.conversation.takeHeld();
    for (const [at, { text, attachments }] of held.entries()) {
      await this.holdOrQueue(text, held.slice(at + 1), attachments ?? []);
    }
  }

  /** `behind`: taken from the hold with `text` and not tried yet, so a refusal returns them too, files and all. */
  private async holdOrQueue(text: string, behind: readonly HeldPrompt[], attachments: readonly Attachment[]): Promise<void> {
    const queue = this.port.queue;
    if (!queue?.ready()) {
      this.conversation.holdPrompt(text, attachments);
      return;
    }
    try {
      await (attachments.length > 0 ? queue.add(text, attachments) : queue.add(text));
    } catch (error) {
      this.conversation.giveBack(glued([text, ...behind.map((p) => p.text)]), [...attachments, ...behind.flatMap((p) => p.attachments ?? [])]);
      throw error;
    }
  }

  /**
   * Send now (ADR-0017 Q2, ADR-0023 F5): everything held, glued in the order
   * typed with the draft (which may be empty) last, as one message. With no
   * turn in flight it is a plain send, so the same key works before a turn
   * opens. A forced turn that does not answer gives back what it took, as
   * `sendNowGivesBack` rules for every surface.
   */
  async sendNow(draft: string, files: readonly SentFile[] = []): Promise<void> {
    const own = files.length > 0 ? await this.upload(draft, files) : [];
    if (!own) return;
    // Held and queued messages go only as far as the cap on a message's files; the rest follow.
    const taken = this.conversation.takeAll(draft, own.length);
    const { text } = taken;
    const attachments = [...(taken.attachments ?? []), ...own];
    // The session glues its queue ahead of this; what the chat draws and gives back is both.
    const queued = this.conversation.takeQueued(attachments.length);
    const whole = [...queued.map((p) => p.text), ...(text.trim() ? [text] : [])].join('\n');
    if (!whole.trim() && attachments.length === 0) return;
    if (!this.port.generating() && queued.length === 0) {
      await this.answer(text, true, undefined, attachments);
      return;
    }
    this.conversation.note('user', whole, attachments);
    const outcome = await this.port.converse(text, {
      now: true, ...(queued.length > 0 ? { queued: true } : {}), ...(attachments.length > 0 ? { attachments } : {}),
    });
    if (!outcome.ok && outcome.unsent) {
      // The session never had it, and still holds its own queue: that goes from there, and given back it would go twice.
      this.conversation.returnQueued();
      this.conversation.unsent(text, attachments, whole);
      return;
    }
    if (!outcome.ok && sendNowGivesBack(outcome.code)) this.conversation.giveBack(whole, [...queued.flatMap((p) => p.attachments ?? []), ...attachments]);
    await this.turnEnded();
  }

  /**
   * A system command from the plan's cards and the run bars (Mark complete,
   * Revert, Force start, Execute, Stop, Retry compaction…). It never releases
   * what was held: a Retry compaction is the one that is a planner turn, and
   * the surface calls {@link release} once its transport is done with the command.
   */
  systemCommand(command: string, taskId: string, requestId?: number): Promise<void> {
    return this.controls.systemCommand(command, taskId, requestId);
  }

  /**
   * Merge all from the plan card or the handoff, confirmed first and asked about
   * whatever the seam holds the merge for (ADR-0020, ADR-0055 D9). Resolves
   * whether it merged; false is a person's no, which leaves the run untouched.
   * A refusal is thrown, and the surface says it.
   */
  mergeAll(): Promise<boolean> {
    return this.merging.run();
  }

  /**
   * Merge all for a surface that asked the opening question itself, in a dialog
   * of its own (the Changes view's preflight, ADR-0062 G8).
   */
  mergeConfirmed(): Promise<boolean> {
    return this.merging.confirmed();
  }

  /**
   * A turn the chat did not send (a Retry compaction) or a slash command has
   * returned: what was held goes, unless a turn still holds the session, whose
   * end releases it instead.
   */
  async release(): Promise<void> {
    if (!this.port.generating()) await this.sendHeld();
  }

  /**
   * A planner turn this surface asked for has returned: what was held goes,
   * unless another of its turns is still answering (the Send now that stopped
   * it), whose end releases it instead.
   */
  async turnEnded(): Promise<void> {
    if (!this.port.answering()) await this.sendHeld();
  }

  private async sendHeld(): Promise<void> {
    const next = this.conversation.nextPrompt();
    if (next !== undefined) await this.answer(next.text, true, undefined, next.attachments ?? []);
  }

  private async answer(text: string, typed: boolean, runners?: readonly RunnerId[], attachments: readonly Attachment[] = []): Promise<void> {
    const shown = typed && (text.trim() !== '' || attachments.length > 0);
    if (shown) this.conversation.note('user', text, attachments);
    const outcome = await this.port.converse(text, {
      now: false, ...(runners ? { runners } : {}), ...(attachments.length > 0 ? { attachments } : {}),
    });
    // Refused before any turn started, nothing was sent: the message, and what
    // was held behind it, go back to the composer. A turn that started and
    // then failed was sent, and keeps its place (ADR-0017 Q2).
    if (shown && !outcome.ok && (outcome.unsent || outcome.code === 'planner_not_ready' || outcome.code?.startsWith('attachment_'))) {
      this.conversation.unsent(text, attachments);
      return;
    }
    await this.turnEnded();
  }
}
