import type { LastGoal } from '../daemonContract';
import { walkPlan, type TreeTask } from './PlanTree';
import { isInterrupted } from '../models/cutReasons';

/** Work that is not in the user's branch yet, as a label of its own. */
export const NOT_MERGED = 'Not merged';

/** How far the last goal came and what waits: "4 of 4 passed, not merged". Apart from the reader, so a renderer may import it. */
export function lastGoalFacts(last: LastGoal): string {
  if (last.total === 0) return 'no plan yet';
  const started = last.ran || last.done || last.failed || last.waiting || last.skipped || last.run || last.merge;
  if (!started) return `${last.total} ${last.total === 1 ? 'task' : 'tasks'} planned, not run`;
  return [
    // A task marked complete by hand has no verdict, so the count is then of tasks done.
    `${last.done} of ${last.total} ${last.passed ? 'passed' : 'done'}`,
    last.failed ? `${last.failed} failed` : '',
    last.waiting ? `${last.waiting} waiting for you` : '',
    last.skipped ? `${last.skipped} skipped` : '',
    last.run ?? '',
    last.merge === 'unmerged' ? 'not merged' : last.merge ?? '',
  ].filter(Boolean).join(', ');
}

/**
 * How far a run that was cut off came, in {@link lastGoalFacts}'s words: "1 of
 * 2 passed, interrupted". Undefined for one that was not. For a run no
 * host has at work: a task still in progress was cut too.
 */
export function interruptedFacts<T extends TreeTask<T> & { status: string; verdict?: { outcome?: string; reason?: string } | null }>(plan: readonly T[]): string | undefined {
  const tasks = [...walkPlan(plan)].map(({ task }) => task);
  const wasCut = (task: T): boolean => task.status === 'in_progress' || isInterrupted(task);
  if (!tasks.some(wasCut)) return undefined;
  const done = tasks.filter((task) => task.status === 'completed');
  return lastGoalFacts({
    sessionId: '', goal: '', done: done.length, total: tasks.length,
    ...(done.every((task) => task.verdict?.outcome === 'pass') ? { passed: true as const } : {}),
    failed: tasks.filter((task) => task.status === 'failed' && !isInterrupted(task)).length,
    skipped: tasks.filter((task) => task.status === 'skipped').length,
    run: 'interrupted',
  });
}

/** The state's mark, one of the status shapes every surface draws. */
export interface LastGoalState {
  status: 'needs-you' | 'running' | 'waiting-for-merge' | 'stalled' | 'failed' | 'passed' | 'not-started';
  label: string;
}

/** Whether work of it waits to be merged. A failed attempt's kept edits are none: with nothing done, the failure is what waits. */
export function awaitsMerge(last: LastGoal): boolean {
  return last.merge === 'unmerged' && (last.done > 0 || !last.failed);
}

/** The one thing of {@link lastGoalFacts} a line with room for a few words says: what waits on the user first. */
export function lastGoalState(last: LastGoal): LastGoalState {
  if (last.waiting) return { status: 'needs-you', label: 'Needs you' };
  if (last.run === 'running') return { status: 'running', label: 'Running' };
  // A run cut off is not finished, whatever of it waits to be merged: how far it came says so.
  if (last.run === 'interrupted') return { status: 'stalled', label: lastGoalFacts(last) };
  if (awaitsMerge(last)) return { status: 'waiting-for-merge', label: NOT_MERGED };
  if (last.failed) return { status: 'failed', label: 'Failed' };
  if (last.total === 0) return { status: 'not-started', label: 'No plan yet' };
  if (last.done + (last.skipped ?? 0) >= last.total) return { status: 'passed', label: last.merge === 'merged' ? 'Merged' : 'Done' };
  return { status: 'not-started', label: last.done || last.ran ? `${last.done} of ${last.total} done` : 'Not run' };
}
