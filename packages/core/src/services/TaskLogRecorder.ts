import type { IRunner, IRunnerSession } from '../interfaces/IRunner';
import { defaultLogger, type ILogger } from '../interfaces/ILogger';
import { coalesceTaskLog, taskLogForSurface, toTaskLogEvent, type TaskLogEvent } from '../models/TaskLog';
import { openTaskLog, type TaskLogFile, type TaskLogLocation } from '../utils/taskLogStore';
import type { TaskSkillSnapshot } from '../models/Task';
import { promptPartSpans, type PromptPart } from '../models/PromptPart';
import type { SessionBroadcaster } from './SessionMessage';

/** Long enough to gather a burst of deltas into one message, short enough to read as live. */
const DEFAULT_FLUSH_MS = 50;

/*
 * A turn's start, a message read and a tool called are what void a report
 * noted before them (ADR-0081): held back for the batch, a host that died in
 * that window would leave the report standing on reload.
 */
const FLUSHED_AT_ONCE: ReadonlySet<TaskLogEvent['type']> = new Set(['turn_end', 'approval_requested', 'approval_decided', 'approval_withdrawn', 'message_undelivered', 'script_exit', 'turn_start', 'command', 'message_delivered', 'tool_call']);

export interface TaskLogRecorderDeps {
  broadcast: SessionBroadcaster;
  /** Hears each entry as it happens: a batch can hold both ends of a tool call, and hides how long it took. */
  trace?: (msg: Parameters<SessionBroadcaster>[0], location: TaskLogLocation) => void;
  /** Where the session's logs go, read as each attempt starts: a session's id can change between plans. */
  location: () => TaskLogLocation;
  /** Opens an attempt's file, under the attempt's number when the spawn named one; tests pass one that never touches the disk. */
  open?: (location: TaskLogLocation, taskId: string, attempt?: number) => TaskLogFile;
  flushMs?: number;
  logger?: ILogger;
}

/**
 * Keeps each structured task's log (ADR-0018, P1): every event of an attempt
 * is appended to that attempt's file and broadcast as `task_log`, in the same
 * batches, so what a surface saw live and what it reloads are one sequence.
 *
 * It sits around the runner rather than inside the orchestrator, which stays
 * unaware of logs.
 */
export class TaskLogRecorder {
  private readonly open: (location: TaskLogLocation, taskId: string, attempt?: number) => TaskLogFile;
  private readonly flushMs: number;
  private readonly logger: ILogger;
  /** Each task's latest attempt, by the session it records: its log takes a {@link note} until the next attempt starts. */
  private readonly latest = new Map<string, { sessionId: string; note: (entries: TaskLogEvent[]) => boolean }>();
  /** The logs of the attempts whose runner has not exited, each held open by its store until it does (#789). */
  private readonly running = new Set<TaskLogFile>();
  /** The host is going: nothing more reaches a file; see {@link leave}. */
  private left = false;

  constructor(private readonly deps: TaskLogRecorderDeps) {
    this.open = deps.open ?? openTaskLog;
    this.flushMs = deps.flushMs ?? DEFAULT_FLUSH_MS;
    this.logger = deps.logger ?? defaultLogger;
  }

  wrap(runner: IRunner): IRunner {
    return {
      spawn: async (opts) => {
        const session = await runner.spawn(opts);
        // Before returning: the first turn's events are emitted on the next
        // macrotask, and a listener attached later would miss them.
        this.record(opts.taskId, session, opts.skills, opts.attempt, opts.promptParts ? { prompt: opts.prompt, parts: opts.promptParts } : undefined);
        return session;
      },
      stop: (sessionId) => runner.stop(sessionId),
      stopAll: () => runner.stopAll(),
      get activeCount() { return runner.activeCount; },
    };
  }

  /**
   * An entry the session did not emit, written into the log of the attempt
   * that runs `sessionId` and sent at once: what Ordewell made of one of its
   * events once that settled. Dropped once the task's next attempt started.
   * With no session — a user task's completion has none — the entry opens an
   * attempt log of its own, so a reader of the task's logs finds it like any other.
   *
   * True only once the entries are in the file: a verdict that is not, a
   * reload cannot settle by, so nothing may act on it as if it could (ADR-0081).
   */
  note(sessionId: string | undefined, taskId: string, ...entries: TaskLogEvent[]): boolean {
    if (sessionId === undefined) return this.writeAlone(taskId, entries);
    const attempt = this.latest.get(taskId);
    return attempt?.sessionId === sessionId ? attempt.note(entries) : false;
  }

  /**
   * The host is going: what each log still held back is written, and nothing
   * after it, as the plan's own save is (ADR-0081). A step the close itself
   * killed would otherwise settle its script, on reload, as one that failed.
   */
  leave(): void {
    for (const { note } of this.latest.values()) note([]);
    this.left = true;
    for (const file of [...this.running]) this.ended(file);
  }

  private ended(file: TaskLogFile): void {
    if (this.running.delete(file)) file.close?.();
  }

  /** Several entries noted together are appended in one write: a host that dies cannot keep some and lose the rest. */
  private writeAlone(taskId: string, entries: TaskLogEvent[]): boolean {
    let file: TaskLogFile | null = null;
    let saved = false;
    try {
      if (!this.left) {
        file = this.open(this.deps.location(), taskId, undefined);
        file.append(entries);
        saved = true;
      }
    } catch (err: unknown) {
      this.logger.warn('taskLog', `could not write the log of task ${taskId}; the entry is sent but not saved`, err);
    } finally {
      file?.close?.();
    }
    this.deps.trace?.({ type: 'task_log', taskId, attempt: file?.attempt ?? 0, events: entries }, this.deps.location());
    this.deps.broadcast({ type: 'task_log', taskId, attempt: file?.attempt ?? 0, events: taskLogForSurface(entries) });
    return saved;
  }

  /**
   * Start a new attempt's log for `session`, opening with the skills it was
   * given, and keep it until the session exits. `first` is the message the
   * attempt was spawned with and the parts it was joined from: its turn
   * carries where each part sits.
   */
  record(taskId: string, session: IRunnerSession, skills: readonly TaskSkillSnapshot[] = [], attemptNumber?: number, first?: { prompt: string; parts: readonly PromptPart[] }): void {
    let file: TaskLogFile | null;
    try {
      file = this.left ? null : this.open(this.deps.location(), taskId, attemptNumber);
    } catch (err: unknown) {
      this.logger.warn('taskLog', `could not create the log of task ${taskId}; it streams but is not saved`, err);
      file = null;
    }
    if (file) this.running.add(file);
    const attempt = file?.attempt ?? 0;
    let pending: TaskLogEvent[] = skills.length > 0 ? [{ type: 'task_skills', skills: [...skills] }] : [];
    // The session it began in: what its runner still says after another plan was opened is not that one's.
    const location = this.deps.location();
    const trace = (events: TaskLogEvent[]): void => this.deps.trace?.({ type: 'task_log', taskId, attempt: attemptNumber ?? attempt, events }, location);
    trace(pending);
    let timer: ReturnType<typeof setTimeout> | null = null;
    let writeFailed = false;
    // Matched by the text, not by being first: a runner may open a turn of its own before it delivers the message.
    let firstMessage = first;

    /** Whether what was pending reached the file; once a write failed, the log has a gap and nothing after it counts as saved. */
    const flush = (): boolean => {
      if (timer) { clearTimeout(timer); timer = null; }
      const writes = file !== null && !writeFailed && !this.left;
      if (pending.length === 0) return writes;
      const events = coalesceTaskLog(pending);
      pending = [];
      if (file && writes) {
        try {
          file.append(events);
        } catch (err: unknown) {
          // Once: a full disk would otherwise warn on every batch.
          writeFailed = true;
          this.logger.warn('taskLog', `could not append to the log of task ${taskId}, attempt ${attempt}; it keeps streaming unsaved`, err);
        }
      }
      this.deps.broadcast({ type: 'task_log', taskId, attempt, events: taskLogForSurface(events) });
      return writes && !writeFailed;
    };

    // Past the session's exit too: a note can settle after the process ended.
    this.latest.set(taskId, { sessionId: session.id, note: (entries) => { trace(entries); pending.push(...entries); return flush(); } });

    session.onEvent((event) => {
      const logged = toTaskLogEvent(event);
      if (!logged) return;
      // Dated here, where every runner's events meet the log, so a reload
      // knows when an open turn began (#81).
      let entry = logged.type === 'turn_start' || logged.type === 'command' ? { ...logged, startedAt: new Date().toISOString() } : logged;
      if (entry.type === 'turn_start' && firstMessage && entry.message === firstMessage.prompt) {
        const parts = promptPartSpans(entry.message, firstMessage.parts);
        firstMessage = undefined;
        if (parts) entry = { ...entry, parts };
      }
      trace([entry]);
      pending.push(entry);
      // A turn's end is what a surface shows "waiting for input" on, an
      // approval is someone's to answer, and a script step's end settles its
      // row, so these go out at once rather than after the batch window.
      if (FLUSHED_AT_ONCE.has(entry.type)) flush();
      else if (!timer) {
        timer = setTimeout(flush, this.flushMs);
        timer.unref?.();
      }
    });
    session.onExit(() => {
      trace([{ type: 'runner_ended' }]);
      pending.push({ type: 'runner_ended' });
      flush();
      if (file) this.ended(file);
    });
  }
}
