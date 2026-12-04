import { resumesOnItsOwn, waitsOnFailedTurn, type Task } from '../models/Task';
import { handoffKept, type AttemptKind } from './attemptKind';
import type { PlanStore } from './PlanStore';
import { summarizeOutput } from './promptAugment';
import { retryDelayMs, type TurnFailure, type TurnFailureKind } from './runnerExit';
import { runnerLabel } from './RunnerAccounts';
import { resumeTime } from '../taskRow/status';

/** What a wait fixes: everything a failed turn can end on but `other`, which only a person can judge. */
export type RetriedFailure = Exclude<TurnFailureKind, 'other'>;

/** A task's retries began: told once however many tries follow, so the user hears of the wait once. */
export interface RetryWait {
  taskId: string;
  kind: RetriedFailure;
  /** When the first try goes (ISO time). */
  resumeAt: string;
  /** What failed, in a few words without the task: "its account is out of funds". */
  why: string;
}

/** The attempt whose turn failed, as far as its wait reads it. */
export interface RetriedAttempt {
  readonly runner: string;
  readonly kind: AttemptKind;
  /** Whether it ran in a worktree of its own, which the wait keeps for the retry. */
  readonly worktree: boolean;
}

export interface TurnRetriesHost {
  readonly store: Pick<PlanStore, 'get' | 'allTasks' | 'markAwaitingUser' | 'setTaskResumeAt' | 'setTaskOutputSummary'>;
  tell(level: 'info' | 'warn', message: string): void;
  /** The first try of a run of failures was set: see {@link RetryWait}. */
  waitStarted(wait: RetryWait): void;
  changed(): void;
  unawaited(work: Promise<unknown>, failure: string): void;
  /** Let go of the failed attempt's worktree as its wait leaves it: kept, since the retry continues the work in it. */
  leaveWorktree(taskId: string, attempt: RetriedAttempt): Promise<void>;
  /** What follows an attempt that ended, here on a wait: the slot is free, and the run goes on. */
  settled(taskId: string): Promise<void>;
  /** Start the task's next attempt as a continue of its saved session, its try being due. */
  resume(taskId: string): Promise<void>;
}

/**
 * Tasks whose turn failed on what a wait fixes, retried from their saved
 * session at Act with nobody asked: a provider or network error, an account
 * out of funds, a runner or tool signed out, and, through {@link LimitPauses},
 * a usage limit whose reset nobody knows. Each try comes after
 * {@link retryDelayMs} — a minute, doubling, at most half an hour — and they
 * never stop, since a top-up or a login is nothing Ordewell hears of: the
 * task resumes once the next try finds it done. A turn that goes through
 * starts the delay over.
 *
 * The task waits with reason `turn-failed` and its next try as `resumeAt`; the
 * attempt has ended, so its slot goes to other work, and what depends on it
 * waits, as it is not done. The tries live here, in memory: a loaded plan
 * drops every resume time (ADR-0044), so nothing is owed after a restart.
 */
export class TurnRetries {
  /** How many tries each task has had since its last turn went through. */
  private readonly tries = new Map<string, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly host: TurnRetriesHost) {}

  /**
   * When to try `taskId` next, counting the try. The first of a run of
   * failures is told to the host, and only it.
   */
  nextTry(taskId: string, kind: RetriedFailure, why: string): { at: Date; first: boolean } {
    const tries = this.tries.get(taskId) ?? 0;
    this.tries.set(taskId, tries + 1);
    const at = new Date(Date.now() + retryDelayMs(tries));
    if (tries === 0) this.host.waitStarted({ taskId, kind, resumeAt: at.toISOString(), why });
    return { at, first: tries === 0 };
  }

  /** A turn of the task went through, or it settled some other way: the next failure starts the delay over. */
  passed(taskId: string): void {
    this.tries.delete(taskId);
  }

  /**
   * The attempt has ended on a failed turn of this `kind`: the task waits
   * for its next try, which continues the saved session. `output` is what the
   * attempt printed.
   */
  async wait(taskId: string, attempt: RetriedAttempt, failure: TurnFailure, kind: RetriedFailure, output: string): Promise<void> {
    const { store } = this.host;
    const task = store.get(taskId);
    if (!task) return;
    store.markAwaitingUser(taskId, 'turn-failed');
    const why = failedTurn(kind, runnerLabel(attempt.runner));
    // A task an edit made manual has nothing to retry: `settled` releases it (ADR-0053).
    if (task.type === 'user') this.host.tell('info', `Task "${task.title}" stopped: ${why}. It is a manual task now, so it is yours to do.`);
    else this.schedule(task, kind, why, attempt.worktree ? ': its worktree is kept' : '');
    store.setTaskOutputSummary(taskId, summarizeOutput(failure.message, output), handoffKept(task, attempt.kind));
    if (attempt.worktree) await this.host.leaveWorktree(taskId, attempt);
    await this.host.settled(taskId);
  }

  /**
   * A due try could not start (no slot, say): it goes again at the next step
   * of the delay, as a failure would, rather than leave the task to a person.
   */
  later(taskId: string): void {
    const task = this.host.store.get(taskId);
    if (!task || !resumesOnItsOwn(task) || !waitsOnFailedTurn(task)) return;
    const { at } = this.nextTry(taskId, 'transient', 'its retry could not start');
    this.host.store.setTaskResumeAt(taskId, at.toISOString());
    this.arm(taskId, at);
    this.host.changed();
  }

  /** Keep a waiting task from retrying on its own (Don't resume): it waits for the user. False when no try was set. */
  cancel(taskId: string): boolean {
    const task = this.host.store.get(taskId);
    if (!task || !waitsOnFailedTurn(task) || !task.resumeAt) return false;
    this.disarm(taskId);
    this.tries.delete(taskId);
    this.host.store.setTaskResumeAt(taskId, undefined);
    this.host.changed();
    return true;
  }

  /** A stopped run does not start itself again: what waited on a try waits for the user now. */
  cancelAll(): void {
    for (const task of this.host.store.allTasks.filter((t) => waitsOnFailedTurn(t) && t.resumeAt)) this.cancel(task.id);
  }

  /** Tasks stopped waiting some other way (an edit, a retry, Mark complete): no timer tries one nothing owes. */
  recount(): void {
    for (const taskId of [...this.timers.keys()]) {
      const task = this.host.store.get(taskId);
      if (!task || !waitsOnFailedTurn(task) || !task.resumeAt) this.disarm(taskId);
    }
  }

  /** The tries a plan the Session reloaded still owes; one whose time passed goes at once. */
  rearm(): void {
    for (const taskId of [...this.timers.keys()]) this.disarm(taskId);
    for (const task of this.host.store.allTasks.filter((t) => waitsOnFailedTurn(t) && t.resumeAt)) {
      const at = Date.parse(task.resumeAt ?? '');
      if (Number.isNaN(at)) this.host.store.setTaskResumeAt(task.id, undefined);
      else this.arm(task.id, new Date(at));
    }
  }

  /** Whether a task waits for a try that comes by itself: the run is not over while one does. */
  waiting(): boolean {
    return this.host.store.allTasks.some((t) => waitsOnFailedTurn(t) && !!t.resumeAt);
  }

  private schedule(task: Readonly<Task>, kind: RetriedFailure, why: string, kept: string): void {
    const { at } = this.nextTry(task.id, kind, why);
    this.host.store.setTaskResumeAt(task.id, at.toISOString());
    this.arm(task.id, at);
    this.host.tell('info', `Task "${task.title}" stopped: ${why}. It retries on its own at ${resumeTime(at)}, continuing its session${kept}.`);
  }

  private arm(taskId: string, at: Date): void {
    this.disarm(taskId);
    const timer = setTimeout(() => {
      if (this.timers.get(taskId) !== timer) return;
      this.timers.delete(taskId);
      this.host.unawaited(this.host.resume(taskId), `Could not retry task "${this.host.store.get(taskId)?.title ?? taskId}"`);
    }, Math.max(0, at.getTime() - Date.now()));
    // A pending try is no reason to keep a finished CLI process alive.
    timer.unref?.();
    this.timers.set(taskId, timer);
  }

  private disarm(taskId: string): void {
    const timer = this.timers.get(taskId);
    if (timer) clearTimeout(timer);
    this.timers.delete(taskId);
  }
}

/** What failed, worded for the user. */
export function failedTurn(kind: RetriedFailure, runner: string): string {
  switch (kind) {
    case 'transient': return `its turn on ${runner} failed on a provider or network error`;
    case 'funds': return `${runner}'s account is out of funds`;
    case 'auth': return `${runner}, or a tool it uses, is signed out`;
    case 'usage-limit': return `${runner} hit its usage limit, and no reset time could be read`;
  }
}
