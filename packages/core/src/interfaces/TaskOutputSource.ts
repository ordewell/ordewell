import type { IRunnerSession } from './IRunner';
import type { Handoff, StoredHandoff } from '../models/Handoff';

export interface LiveTailOptions {
  maxLines: number;
  /** A previous {@link LiveTail.nextOffset}: only output after it is rendered. */
  sinceOffset?: number;
}

export interface LiveTail {
  /** Plain text, escapes and control characters removed. */
  text: string;
  /** Total output received so far; pass it back as `sinceOffset` to read only what follows. */
  nextOffset: number;
  running: boolean;
}

/**
 * The one owner of a task attempt's output: what it printed while running
 * and what it answered once it ended.
 */
export interface TaskOutputSource {
  /** Start capturing a session; replaces any earlier capture of the task. */
  attach(taskId: string, session: IRunnerSession): void;
  /** Stop capturing the task's session; its answer and the end of its output stay readable. */
  detach(taskId: string): void;
  /** Drop every capture (a new plan reuses task ids). */
  reset(): void;
  /** The task's final answer: the summary its runner reported through `task_complete`, else what its last turn said. */
  finalText(taskId: string): string;
  /** The summary the runner reported through `task_complete` in its latest turn, if it made that call. */
  report(taskId: string): string | undefined;
  /** The handoff of that call, findings numbered (ADR-0047); undefined when the turn made none, or it handed nothing over. */
  handoff(taskId: string): StoredHandoff | undefined;
  /**
   * The handoff a `task_complete` report would hand over, redacted as that
   * call's is once its turn closes: what is written to the log as the call is
   * accepted (ADR-0081). Undefined when it hands nothing over.
   */
  reportedHandoff?(taskId: string, report: Handoff): StoredHandoff | undefined;
  /** Recent output of the task's latest capture, or null if it never had one. */
  liveTail(taskId: string, opts: LiveTailOptions): LiveTail | null;
}
