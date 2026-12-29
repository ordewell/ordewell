import type { TaskStatus } from '../models/Task';

/**
 * Tasks the plan block lists. The block is re-sent whole after a reorder
 * or a compaction, and every line grows with the task, so a plan of thousands
 * would otherwise fill the planner's context with lines it cannot act on. A
 * plan this size or smaller is listed whole.
 */
export const PLAN_BLOCK_MAX_TASKS = 60;

/**
 * The finished tasks a larger plan's list holds: those that ended last, which
 * what is planned next most often builds on. Older ones are counted.
 */
export const PLAN_BLOCK_RECENT_FINISHED = 12;

/** A task the plan block may list: enough to count it, name it and order it. */
export interface PlannedTask {
  id: string;
  status: TaskStatus;
  /** When it ended. A skipped task may hold none, so it counts as the oldest: its turn names it as it is skipped. */
  verdict?: { decidedAt: string };
}

/**
 * What a planner acts on first: what needs a decision, then work in motion,
 * then what is next. Running tasks come after the decisions because they are
 * locked, and because a run can be wider than the block: the line that locks
 * them names them anyway, and nothing else names a failed task.
 */
const LISTING_RANK: Record<TaskStatus, number> = {
  failed: 0,
  awaiting_user: 0,
  in_progress: 1,
  approved: 2,
  pending: 3,
  completed: 4,
  skipped: 4,
};

/** Whether a task is over: nothing is left to do or decide on it. */
export function isOver(status: TaskStatus): boolean {
  return LISTING_RANK[status] === LISTING_RANK.completed;
}

/**
 * The ids to list from a plan: all of them within the limit, else the
 * unfinished ones — failed and waiting tasks, then running ones, then approved
 * and pending ones, each kind in plan order — and, in the room they leave, the
 * {@link PLAN_BLOCK_RECENT_FINISHED} that ended last.
 */
export function listedIds(tasks: readonly PlannedTask[], limit = PLAN_BLOCK_MAX_TASKS): Set<string> {
  if (tasks.length <= limit) return new Set(tasks.map(({ id }) => id));
  const placed = tasks.map((task, place) => ({ task, place }));
  const unfinished = placed
    .filter(({ task }) => !isOver(task.status))
    .sort((a, b) => LISTING_RANK[a.task.status] - LISTING_RANK[b.task.status] || a.place - b.place)
    .slice(0, limit);
  const endedAt = ({ task }: (typeof placed)[number]) => Date.parse(task.verdict?.decidedAt ?? '') || 0;
  const recent = placed
    .filter(({ task }) => isOver(task.status))
    .sort((a, b) => endedAt(b) - endedAt(a) || b.place - a.place)
    .slice(0, Math.min(PLAN_BLOCK_RECENT_FINISHED, limit - unfinished.length));
  return new Set([...unfinished, ...recent].map(({ task }) => task.id));
}

/**
 * The references a line naming running tasks gives, in the rows' limit: a run
 * can be wider than the block, and the refusal of an edit to a running task is
 * what guards it, so past the limit a count says as much.
 */
export function namedRefs(refs: readonly string[], limit = PLAN_BLOCK_MAX_TASKS): string {
  const more = refs.length - limit;
  return more > 0 ? `${refs.slice(0, limit).join(', ')} and ${more} more` : refs.join(', ');
}

const STATUS_ORDER: readonly TaskStatus[] = ['in_progress', 'failed', 'awaiting_user', 'approved', 'pending', 'completed', 'skipped'];

/** What stands in for the tasks the block does not list. */
export interface UnlistedSummary {
  /** How many, by status, and by reference those that need a decision, which could not be found otherwise. */
  counts: string;
  /** Which ones the list holds, and how to read the others: fixed wording, which follows {@link counts} once per context. */
  note: string;
}

/** The {@link UnlistedSummary} of a plan; null when every task is listed. */
export function unlistedSummary(shown: number, unlisted: readonly (Pick<PlannedTask, 'status'> & { ref: string })[], reread: string): UnlistedSummary | null {
  if (unlisted.length === 0) return null;
  const counts = new Map<TaskStatus, number>();
  for (const { status } of unlisted) counts.set(status, (counts.get(status) ?? 0) + 1);
  const byStatus = STATUS_ORDER.filter((s) => counts.has(s)).map((s) => `${counts.get(s)} ${s.replace('_', ' ')}`).join(', ');
  const undecided = unlisted.filter(({ status }) => LISTING_RANK[status] === 0).map(({ ref }) => ref);
  const named = undecided.length > 0 ? ` Failed or waiting among them: ${namedRefs(undecided)}.` : '';
  return {
    counts: `${shown} of ${shown + unlisted.length} tasks are listed. Not listed: ${byStatus}.${named}`,
    note: `The list holds the unfinished tasks (where not all fit, failed and waiting ones first, then running), then the ${PLAN_BLOCK_RECENT_FINISHED} that ended last; an older finished one leaves it without a word. A task not listed still exists, and ${reread} reads it by its reference (#order, or #order.subtask), as an edit names it.`,
  };
}
