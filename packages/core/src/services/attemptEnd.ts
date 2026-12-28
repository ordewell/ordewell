import type { AttemptKind } from './attemptKind';
import type { PlanStore } from './PlanStore';

/**
 * Every way an attempt ends, in one vocabulary: what its own run is told as it
 * ends ({@link AttemptLeaves.stopsRunner}, its claim's release) and what it
 * leaves behind. The attempt's ender names it; nothing translates it.
 *
 * Ended by the attempt itself:
 * - `passed`: its verdict passed; Landing settles the task and its worktree.
 * - `failed`: its verdict did not pass. `unsettled`: settling its verdict threw.
 * - `usage-limit`: its runner's limit paused it (ADR-0018, U1).
 * - `turn-failed`: its turn failed on what a wait fixes, and it retries from its saved session.
 * - `parked`: it waits for a sibling's work with `wait_for` (ADR-0074).
 * - `spawn-failed`: it never ran. What it leaves is decided by why it failed
 *   (`SpawnFailure`), not by the end alone, so it leaves nothing here.
 *
 * Ended by a control or by the run:
 * - `cancelled`: the task's Stop. `released`: the task left the plan.
 * - `skipped`, `retried`: the Skip and Retry of the task. `carried-over`: a
 *   Retry or Continue whose work the next attempt restores, in its saved
 *   session or on another runner (ADR-0018, K1 and U1).
 * - `completed`: Mark complete, whose landing settles the task and its worktree.
 * - `stopped`: the run's Stop. `loaded`: the plan was replaced under it.
 * - `abandoned`: a spawn whose ender left its task in progress, as a load does.
 */
export type AttemptEnding =
  | 'passed' | 'failed' | 'unsettled' | 'usage-limit' | 'turn-failed' | 'parked' | 'spawn-failed'
  | 'cancelled' | 'released' | 'skipped' | 'retried' | 'carried-over' | 'completed' | 'stopped' | 'loaded' | 'abandoned';

/** The start hold a cancelled task is put on, so the scheduler does not start it again at once. */
export const CANCELLED_HOLD = 'cancelled; retry or force start to run it again';

/** The start hold of a task its plan's budget stopped (ADR-0056 M5). */
export const OUT_OF_BUDGET_HOLD = 'its plan reached its token limit; it goes on in its session once there is more';

/** What an ended attempt leaves behind, as {@link attemptLeaves} decides it. */
export interface AttemptLeaves {
  /**
   * What the task becomes: `conflict` waits on the user as its conflict did,
   * `pending` is not started, `failed` blocks its dependents (ADR-0034). Null
   * when the ender's own step settles it (a Skip, a Retry, a limit's pause, a
   * landing) or there is no task left to settle (a load).
   */
  readonly status: 'conflict' | 'pending' | 'failed' | null;
  /** The start hold a task back to not started is put on, or null. */
  readonly hold: string | null;
  /**
   * Whether a task back to not started drops a retry's note: it was for the
   * attempt this ends (ADR-0029). A spawn abandoned while it opened never ran,
   * so the note is still the next attempt's.
   */
  readonly dropsNote: boolean;
  /** What becomes of the worktree (ADR-0013): kept for inspection and Mark complete, removed, or not let go by this end. */
  readonly worktree: 'keep' | 'remove' | 'untouched';
  /**
   * Whose worktree it is: `attempt`, only one the attempt ran in; `task`,
   * whatever the task kept, attempt or not, as a Skip of a failed task keeps
   * the worktree its failure left.
   */
  readonly reaches: 'attempt' | 'task';
  /** Whether the let-go waits for the attempt's landing in flight, so a worktree is never torn down under its merge (ADR-0013). */
  readonly waitsForLanding: boolean;
  /** Why it is let go, as the execution backend is told. */
  readonly reason: string;
  /**
   * Whether its runner is stopped now. A verdict, a usage limit and a park end
   * it too (ADR-0018, L1; ADR-0074): its log lives in Ordewell, and whatever it
   * did after would go unverified. The run's Stop lets every runner go itself
   * before it ends the attempts; a load ends them and leaves their runners be.
   */
  readonly stopsRunner: boolean;
  /**
   * Whether an attempt this takes from a live runner is kept on its usage as
   * `stopped`: the next attempt's running-long threshold is then its running
   * time (ADR-0018 W1). Every control that ends a live attempt stops it; a
   * failed verdict records `failed` where it is reached.
   */
  readonly recordsStopped: boolean;
}

interface Left {
  status?: AttemptLeaves['status'];
  hold?: string;
  keepsNote?: true;
  worktree: AttemptLeaves['worktree'];
  reaches?: AttemptLeaves['reaches'];
  waitsForLanding?: true;
  reason: string;
  leavesRunner?: true;
  stops?: true;
}

const left = (l: Left): AttemptLeaves => ({
  status: l.status ?? null,
  hold: l.hold ?? null,
  dropsNote: l.status === 'pending' && !l.keepsNote,
  worktree: l.worktree,
  reaches: l.reaches ?? 'attempt',
  waitsForLanding: l.waitsForLanding ?? false,
  reason: l.reason,
  stopsRunner: !l.leavesRunner,
  recordsStopped: l.stops ?? false,
});

/**
 * What an attempt of this kind leaves as this ends it: the one policy every
 * end applies (ADR-0013, ADR-0015). `kind` is null when no attempt was live,
 * as a Skip or a Retry of a task that is not running finds it.
 *
 * A conflict repair that does not land goes back to waiting on its conflict
 * (ADR-0015), whatever ended it, never to not started and never failed, so
 * it blocks nothing: only a Skip and a Retry, which settle the conflict
 * themselves, and a limit's pause, which resumes it, leave it otherwise.
 * Every other attempt a Stop or a cancel ends is back to not started, a
 * cancelled one on a hold. A failed verdict and a verdict that could not be
 * settled fail the task.
 *
 * A park is back to not started with no hold, its new dependencies holding
 * it instead (ADR-0074), and keeps its worktree for the attempt that goes on.
 * A Stop, a cancel, a failure, a Skip and a limit's pause keep the worktree:
 * a runner is often stopped because it looked stuck after doing the work,
 * which Mark complete can still land. A Retry and a delete remove it: a retry
 * starts over from the integration tip, and a deleted task has nowhere to land.
 * A carried-over retry leaves it for the next attempt to restore, once the
 * landing in flight has settled. A pass and Mark complete leave it to their
 * landing. A load keeps only a repair's, which holds work that passed; a
 * running attempt's is left for the next run's prepare or a prune.
 */
export function attemptLeaves(ending: AttemptEnding, kind: AttemptKind | null): AttemptLeaves {
  const repair = kind?.kind === 'repair';
  switch (ending) {
    case 'passed':
      return left({ worktree: 'untouched', reason: 'passed' });
    case 'completed':
      return left({ worktree: 'untouched', reason: 'marked complete' });
    case 'spawn-failed':
      return left({ worktree: 'untouched', reason: 'spawn failed' });
    case 'stopped':
      return left({ status: repair ? 'conflict' : 'pending', worktree: 'keep', waitsForLanding: true, reason: 'stopped', leavesRunner: true, stops: true });
    case 'loaded':
      return repair
        ? left({ worktree: 'keep', waitsForLanding: true, reason: 'stopped', leavesRunner: true })
        : left({ worktree: 'untouched', reason: 'stopped', leavesRunner: true });
    case 'cancelled':
      return repair
        ? left({ status: 'conflict', worktree: 'keep', reaches: 'task', waitsForLanding: true, reason: 'cancelled', stops: true })
        : left({ status: 'pending', hold: CANCELLED_HOLD, worktree: 'keep', reaches: 'task', waitsForLanding: true, reason: 'cancelled', stops: true });
    case 'released':
      // The hold keeps it from starting while its worktree goes; leaving the plan drops it.
      return repair
        ? left({ status: 'conflict', worktree: 'remove', reaches: 'task', waitsForLanding: true, reason: 'left the plan', stops: true })
        : left({ status: 'pending', hold: CANCELLED_HOLD, worktree: 'remove', reaches: 'task', waitsForLanding: true, reason: 'left the plan', stops: true });
    case 'failed':
      return left({ status: repair ? 'conflict' : 'failed', worktree: 'keep', reason: 'failed' });
    case 'unsettled':
      // Its landing may be what threw, so the let-go does not wait on it.
      return left({ status: repair ? 'conflict' : 'failed', worktree: 'keep', reason: 'unsettled' });
    case 'usage-limit':
      return left({ worktree: 'keep', reason: 'usage limit' });
    case 'turn-failed':
      return left({ worktree: 'keep', reason: 'turn failed' });
    case 'parked':
      return left({ status: 'pending', worktree: 'keep', reason: 'parked' });
    case 'skipped':
      return left({ worktree: 'keep', reaches: 'task', waitsForLanding: true, reason: 'skipped', stops: true });
    case 'retried':
      return left({ worktree: 'remove', reaches: 'task', waitsForLanding: true, reason: 'retried', stops: true });
    case 'carried-over':
      return left({ worktree: 'untouched', waitsForLanding: true, reason: 'carried over', stops: true });
    case 'abandoned':
      // What its spawn made is the spawn's to let go, by its ender's decision ({@link keptLate}).
      return left({ status: repair ? 'conflict' : 'pending', keepsNote: true, worktree: 'untouched', reason: 'ended while opening' });
  }
}

/**
 * What an ender decides for a workspace still being made as it ends, before
 * it knows the attempt it took: whether a plain attempt's worktree is kept.
 * {@link keptLate} adds what the kind decides once the spawn lets it go.
 */
export function endKeeps(ending: AttemptEnding): boolean {
  return attemptLeaves(ending, null).worktree === 'keep';
}

/**
 * Whether an end says anything of a workspace still being made: one that
 * leaves the worktree to its landing or to the next run leaves an earlier
 * ender's say as it was.
 */
export function endSays(ending: AttemptEnding): boolean {
  return attemptLeaves(ending, null).worktree !== 'untouched';
}

/**
 * Whether a workspace an ender could not reach, made while the attempt was
 * still opening, is kept as it is let go late: as the ender decided, and a
 * repair's always, since it reopened a worktree that holds work that passed
 * and is only handed back.
 */
export function keptLate(kind: AttemptKind, enderKeeps: boolean): boolean {
  return kind.kind === 'repair' || enderKeeps;
}

/** What the end state is decided from: the attempt's kind, whether it ran in a worktree, and the landing it has in flight. */
export interface EndingAttempt {
  readonly kind: AttemptKind;
  readonly worktree: boolean;
  readonly integration?: Promise<unknown> | null;
}

/** What {@link AttemptEnder} ends an attempt through. */
export interface AttemptEndPort<A extends EndingAttempt> {
  readonly store: Pick<PlanStore, 'get' | 'markAwaitingUser' | 'markFailed' | 'markPending' | 'setRetryNote'>;
  /** End the task's live attempt's run as `ending` (`Attempts.end`): the attempt it ended, or undefined when none was live. */
  endRun(taskId: string, ending: AttemptEnding): A | undefined;
  /** Put the task on a start hold someone chose. */
  hold(taskId: string, reason: string): void;
  /** Let go of the task's workspace (`ExecutionBackend.letGo`). */
  letGo(taskId: string, how: { keep: boolean; landing?: Promise<unknown> | null; reason: string }): Promise<void>;
}

/** An attempt ended: the one it took, if any, and its workspace's let-go, which settles once that is done. */
export interface AttemptEndResult<A> {
  readonly attempt: A | undefined;
  readonly released: Promise<void>;
}

/**
 * The one way an attempt ends. Every caller (a verdict, a pause, a park, the
 * user's Skip, Retry, Stop, delete and Mark complete, the run's Stop, a plan
 * load, a spawn its ender left) names its {@link AttemptEnding}, and this ends
 * the run and leaves the task as {@link attemptLeaves} decides.
 */
export class AttemptEnder<A extends EndingAttempt> {
  constructor(private readonly port: AttemptEndPort<A>) {}

  /**
   * End the task's attempt as `ending`. `ended` is an attempt that ended its
   * own run (a verdict, a pause, a park, the run's Stop, a load, a spawn its
   * ender left), so its run is not ended again; otherwise whatever attempt is
   * live is ended here. The task's status, hold and note are settled at once,
   * before anything awaits, so no tick finds it in progress with nothing
   * behind it; `released` lets its worktree go. With no attempt taken, only a
   * task still shown in progress is settled.
   */
  end(taskId: string, ending: AttemptEnding): AttemptEndResult<A>;
  end<E extends EndingAttempt>(taskId: string, ending: AttemptEnding, ended: E): AttemptEndResult<E>;
  end(taskId: string, ending: AttemptEnding, ended?: EndingAttempt): AttemptEndResult<EndingAttempt> {
    const attempt = ended ?? this.port.endRun(taskId, ending);
    const leaves = attemptLeaves(ending, attempt?.kind ?? null);
    this.settle(taskId, leaves, attempt !== undefined);
    return { attempt, released: this.release(taskId, leaves, attempt) };
  }

  private settle(taskId: string, leaves: AttemptLeaves, took: boolean): void {
    const { store } = this.port;
    if (!took && store.get(taskId)?.status !== 'in_progress') return;
    if (leaves.status === 'conflict') store.markAwaitingUser(taskId, 'conflict');
    else if (leaves.status === 'failed') store.markFailed(taskId);
    else if (leaves.status === 'pending') {
      store.markPending(taskId);
      if (leaves.dropsNote) store.setRetryNote(taskId, undefined);
      if (leaves.hold) this.port.hold(taskId, leaves.hold);
    }
  }

  private async release(taskId: string, leaves: AttemptLeaves, attempt: EndingAttempt | undefined): Promise<void> {
    const landing = leaves.waitsForLanding ? attempt?.integration : undefined;
    if (leaves.worktree === 'untouched') {
      await landing;
      return;
    }
    if (leaves.reaches === 'attempt' && !attempt?.worktree) return;
    await this.port.letGo(taskId, { keep: leaves.worktree === 'keep', landing, reason: leaves.reason });
  }
}
