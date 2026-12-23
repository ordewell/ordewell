import type { CommandOutcome, ExecutionCommand, RunnerCommand, TaskLogEvent } from '@ordewell/core';
// The browser-safe entry: the desktop renderer runs this too.
import { checkpointCommand, checkpointNotWaiting } from '@ordewell/core/plan-utils';
import type { HostToWebview, WebviewToHost } from '../shared/protocol';
import { messageOf } from './daemonTransport';
import type { TaskActionPort } from './TaskControls';
import { taskMessageCommand, type TaskComposerAction } from './taskMessages';

type Message<T extends WebviewToHost['type']> = Extract<WebviewToHost, { type: T }>;
export type CheckpointAnswerMessage = Message<'answerCheckpoint'>;
export type EscalationAnswerMessage = Message<'answerEscalation'>;

/**
 * The session a webview's messages act on, in the Session's own terms. Two
 * adapters supply it: the extension host's over the Session in its process, and
 * {@link daemonWebviewSession} over a daemon's routes. An outcome is the
 * Session's; an adapter throws only when it got none.
 */
export interface WebviewSession {
  /** Whose session this is. One adapter speaks for one session, wherever the window is by the time it is used. */
  readonly id: string;
  /**
   * Whether a runner waits at the task's checkpoint now. Undefined where only
   * the session's own host can say: it is sent the answer, and refuses it in
   * the same words.
   */
  awaitsCheckpoint(taskId: string): boolean | undefined;
  /** One command at the seam, as the user (ADR-0029). */
  execute(command: ExecutionCommand): Promise<CommandOutcome>;
  /** The user's answer to an escalation (ADR-0053). */
  answerEscalation(id: string, option: string, note?: string, confirmed?: boolean): Promise<CommandOutcome>;
  /** The user's yes or no to an outstanding request, a runner's or the planner's own. */
  decideApproval(id: string, granted: boolean): Promise<CommandOutcome>;
  /** Runs one of the runner's own commands (ADR-0018, R1). A refusal is thrown. */
  invokeTaskCommand(taskId: string, name: string, args: string): Promise<void>;
  /** The attempts whose log is saved, oldest first. */
  taskLogAttempts(taskId: string): Promise<readonly number[]>;
  taskLog(taskId: string, attempt: number): Promise<readonly TaskLogEvent[]>;
}

export interface WebviewHandlerPort {
  /**
   * The session on screen when it is read: a host may show another by the next
   * message, so what a message does goes to the one read as it came in, a
   * question the user takes their time over included.
   */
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
  constructor(
    private readonly port: WebviewHandlerPort,
    /** What the task controls ask the same host for: its place to say no. */
    private readonly surface: Pick<TaskActionPort, 'refuse'>,
  ) {}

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

  /** Nothing is told of an answer that landed: the session broadcasts `approval_settled`, which redraws the card with its outcome. */
  async resolveApproval({ id, granted }: Message<'resolveApproval'>): Promise<void> {
    const { session } = this.port;
    this.said(await settled(() => session.decideApproval(id, granted)));
  }

  /** Talking to a task from its card: a task not running, or a message already read, is the seam's refusal to word. */
  async taskMessage(message: TaskComposerAction & { taskId: string }): Promise<void> {
    const { session } = this.port;
    this.said(await settled(() => session.execute(taskMessageCommand(message.taskId, message))));
  }

  async invokeTaskCommand({ taskId, name, args }: Message<'invokeTaskCommand'>): Promise<void> {
    const { session } = this.port;
    try {
      await session.invokeTaskCommand(taskId, name, args);
    } catch (error) {
      this.surface.refuse(error);
    }
  }

  /** The commands a task's card offers, when the card asks and again when its runner loads them. */
  async taskCommands(taskId: string): Promise<void> {
    const { session } = this.port;
    const commands = await latestTaskCommands(session, taskId);
    if (this.shown(session)) this.port.post({ type: 'taskCommands', taskId, commands });
  }

  private said(outcome: Settled): void {
    if (!outcome.ok) this.surface.refuse(new Error(outcome.message));
  }

  private shown(session: WebviewSession): boolean {
    return session.id === this.port.session.id;
  }
}

/**
 * The commands a task's runner loaded, read off its latest attempt's log,
 * which holds a batch before the frame that cues this is sent. A log that
 * cannot be read offers none: the card still sends what is typed.
 */
export async function latestTaskCommands(session: Pick<WebviewSession, 'taskLogAttempts' | 'taskLog'>, taskId: string): Promise<readonly RunnerCommand[]> {
  try {
    const latest = (await session.taskLogAttempts(taskId)).at(-1);
    if (latest === undefined) return [];
    const events = await session.taskLog(taskId, latest);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === 'runner_loaded') return event.commands;
    }
  } catch { /* as with a log that holds none */ }
  return [];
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
