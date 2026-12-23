import type { CheckpointCommand, CommandOutcome } from '@ordewell/core';
// The browser-safe entry: the desktop renderer runs this too.
import { checkpointCommand, checkpointNotWaiting } from '@ordewell/core/plan-utils';
import type { HostToWebview, WebviewToHost } from '../shared/protocol';
import { messageOf } from './daemonTransport';

export type CheckpointAnswerMessage = Extract<WebviewToHost, { type: 'answerCheckpoint' }>;
export type EscalationAnswerMessage = Extract<WebviewToHost, { type: 'answerEscalation' }>;

/**
 * The session a webview's messages act on, in the Session's own terms. Two
 * adapters supply it: the extension host's over the Session in its process, and
 * {@link daemonWebviewSession} over a daemon's routes. An outcome is the
 * Session's; an adapter throws only when it got none.
 */
export interface WebviewSession {
  /**
   * Whether a runner waits at the task's checkpoint now. Undefined where only
   * the session's own host can say: it is sent the answer, and refuses it in
   * the same words.
   */
  awaitsCheckpoint(taskId: string): boolean | undefined;
  /** One command at the seam, as the user (ADR-0029). */
  execute(command: CheckpointCommand): Promise<CommandOutcome>;
  /** The user's answer to an escalation (ADR-0053). */
  answerEscalation(id: string, option: string, note?: string, confirmed?: boolean): Promise<CommandOutcome>;
}

export interface WebviewHandlerPort {
  /** The session on screen when it is called: a host may show another by the next message. */
  readonly session: WebviewSession;
  post(message: HostToWebview): void;
  /** A card's answer was refused: a host that says so outside the chat too does it here. */
  refused?(message: string): void;
}

/**
 * What a webview's message does to the session, and what the webview is told
 * of it, once for every host (ADR-0063 H7).
 */
export class WebviewHandler {
  constructor(private readonly port: WebviewHandlerPort) {}

  /**
   * A rejection resumes the paused agent with the reason, rather than
   * cancelling the task. A delegated task's approval carries words and a raise
   * of its budget too (ADR-0056 M5, M8); the seam refuses them for any other.
   */
  async answerCheckpoint({ answerId, taskId, approved, reason, raiseTokens }: CheckpointAnswerMessage): Promise<void> {
    const { port } = this;
    const outcome = port.session.awaitsCheckpoint(taskId) === false
      ? { ok: false as const, message: checkpointNotWaiting() }
      : await settled(() => port.session.execute(checkpointCommand(taskId, approved ? 'approve' : 'reject', approved ? { reason, raiseTokens } : { reason })));
    if (!outcome.ok) port.refused?.(outcome.message);
    // Said on success too: the card closed when the answer was given, and the
    // same question can be asked again, so the webview must know this one is
    // no longer in doubt. A refused answer leaves the question waiting.
    port.post({ type: 'checkpointResult', answerId, ...(outcome.ok ? {} : { error: outcome.message }) });
  }

  /**
   * The verdict goes to the inbox alone: the entry it names has usually left
   * the list by the time a refusal arrives. A Merge all that the user's
   * checkout held says what held it, so a surface that can clear that offers to.
   */
  async answerEscalation({ requestId, id, option, note, confirmed }: EscalationAnswerMessage): Promise<void> {
    const { port } = this;
    const outcome = await settled(() => port.session.answerEscalation(id, option, note, confirmed));
    if (outcome.ok) {
      port.post({ type: 'escalationAnswered', requestId, id, ok: true });
      return;
    }
    const stopped = outcome.payload?.kind === 'merge' && outcome.payload.result.outcome === 'blocked' ? outcome.payload.result.blocked : undefined;
    port.post({ type: 'escalationAnswered', requestId, id, ok: false, message: outcome.message, ...(stopped ? { heldBy: stopped } : {}) });
  }
}

type Settled = { ok: true } | Pick<Extract<CommandOutcome, { ok: false }>, 'ok' | 'message' | 'payload'>;

/** A call that brought no outcome is a refusal to the webview too: its entry must not stay sending. */
async function settled(call: () => Promise<CommandOutcome>): Promise<Settled> {
  try {
    return await call();
  } catch (error) {
    return { ok: false, message: messageOf(error) };
  }
}
