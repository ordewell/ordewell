import { walkPlan, type TreeTask } from '../services/PlanTree';
import { taskStatusKind, type TaskStatusKind } from './status';

/**
 * Behind the plan, as its progress counts: passed (merged or waiting for a
 * merge) or skipped. A failed, blocked or waiting-on-you task is still ahead.
 */
export function countsAsDone(kind: TaskStatusKind): boolean {
  return kind === 'done' || kind === 'skipped';
}

type ProgressTask<T> = TreeTask<T> & { status: string; idleSince?: string | null };

/** A plan's "n of m": every task and subtask once, so the open session's header and another session's list row agree. */
export function planProgressCount<T extends ProgressTask<T>>(tasks: readonly T[]): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const { task } of walkPlan(tasks)) {
    total += 1;
    if (countsAsDone(taskStatusKind(task))) done += 1;
  }
  return { done, total };
}

interface LiveTask {
  id: string;
  status: string;
  idleSince?: string | null;
  subtasks?: readonly LiveTask[];
}

/**
 * The plan's tasks with the status and silence the run holds for each, at any
 * depth. A host sends the whole plan when the plan changed, not on a status
 * tick, so the run view is the newer word; a task it does not know keeps its own.
 */
export function withRunStatus<T extends { id: string; status: string; idleSince?: string | null; subtasks?: readonly T[] }>(tasks: readonly T[], run: readonly LiveTask[]): T[] {
  const live = new Map<string, LiveTask>();
  const index = (level: readonly LiveTask[]): void => level.forEach((t) => { live.set(t.id, t); index(t.subtasks ?? []); });
  index(run);
  const apply = (level: readonly T[]): T[] => level.map((task) => {
    const now = live.get(task.id);
    const subtasks = task.subtasks && apply(task.subtasks);
    const nested = subtasks?.some((sub, i) => sub !== task.subtasks?.[i]);
    const moved = now && (now.status !== task.status || (now.idleSince ?? null) !== (task.idleSince ?? null));
    if (!moved && !nested) return task;
    return { ...task, ...(moved ? { status: now.status, idleSince: now.idleSince ?? null } : {}), ...(nested ? { subtasks } : {}) };
  });
  return apply(tasks);
}
