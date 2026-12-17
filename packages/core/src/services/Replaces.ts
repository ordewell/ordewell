import { flattenTasks, type Task } from '../models/Task';
import { blockingFailures } from './blocking';
import type { StartWait } from './readiness';
import { resolveTaskRef } from './TaskRefs';
import { AFTER_ALL } from './AfterAll';
import { betweenRounds, type TaskLoop } from '../models/Loop';

/**
 * The replaces link (ADR-0053, "A task being redone"): a task the planner adds
 * or re-arms to redo a failed one names it in `replaces`. The old task leaves
 * Needs you only while its replacement is running or ready to start right now
 * ({@link hidesTarget}); in every other state of a replacement still to pass
 * it stays, its row saying it is being redone. Once the replacement passes
 * the old one ends skipped as replaced by it; if it fails or is skipped the
 * link goes and the old task waits on the user again, as it did before. The
 * link is the planner's word, never guessed.
 */

/** What a replacement is while its link holds, and its row says it is redoing a task: not started, at work, or waiting on the user mid-attempt. */
const STILL_TO_PASS: ReadonlySet<string> = new Set(['pending', 'approved', 'in_progress', 'awaiting_user']);

/** The skip reason a passing replacement closes the task it redoes with. */
export function replacedReason(ref: string): string {
  return `Replaced by ${ref}`;
}

/**
 * Why `target` cannot be replaced, completing "it is ...", or null when it
 * can: it failed, waits on the user, or has not started and cannot, blocked
 * by a failure (ADR-0034) or held after a revert (ADR-0054).
 */
function unreplaceable(target: Task, plan: readonly Task[]): string | null {
  switch (target.status) {
    case 'failed':
    case 'awaiting_user':
      return null;
    case 'in_progress': return 'running';
    case 'completed': return 'passed';
    case 'skipped': return 'skipped already';
    default:
      if (target.reverted || blockingFailures(plan).has(target.id)) return null;
      return 'not started, and nothing holds it';
  }
}

/** The tasks `id` names in `replaces`, followed through theirs: a link back to `id` would be a cycle. */
function reaches(byId: ReadonlyMap<string, Task>, from: readonly string[], id: string): boolean {
  const seen = new Set<string>();
  const queue = [...from];
  while (queue.length) {
    const next = queue.shift()!;
    if (next === id) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    queue.push(...byId.get(next)?.replaces ?? []);
  }
  return false;
}

/**
 * What the links a change writes break, one message per task, each naming it:
 * only a link that is new or changed since `before` is judged, so a plan whose
 * replaced task has since moved on keeps the link it holds. Judged on `after`,
 * the plan the change leaves, so a re-arm of the replaced task in the same
 * change is seen as the pending task it makes.
 */
export function replacesRefusals(before: readonly Task[], after: readonly Task[]): { taskId: string; message: string }[] {
  const was = new Map(flattenTasks(before).map((t) => [t.id, t]));
  const byId = new Map(flattenTasks(after).map((t) => [t.id, t]));
  const refusals: { taskId: string; message: string }[] = [];
  for (const task of byId.values()) {
    const links = task.replaces ?? [];
    if (links.length === 0 || String(links) === String(was.get(task.id)?.replaces ?? [])) continue;
    for (const id of links) {
      const target = byId.get(id);
      const named = target ? `"${target.title}"` : `"${id}"`;
      const message = (why: string) => `"${task.title}" cannot have "replaces" name ${named}: ${why}. "replaces" names only a task that failed, is blocked, is on hold or waits on the user`;
      if (!target) { refusals.push({ taskId: task.id, message: message('no such task is in the plan') }); break; }
      if (id === task.id) { refusals.push({ taskId: task.id, message: message('a task cannot redo itself') }); break; }
      const why = unreplaceable(target, after);
      if (why) { refusals.push({ taskId: task.id, message: message(`it is ${why}`) }); break; }
      if (reaches(byId, target.replaces ?? [], task.id)) { refusals.push({ taskId: task.id, message: message('it already redoes this task, and the links would form a cycle') }); break; }
    }
  }
  return refusals;
}

/**
 * A whole plan's `replaces` refs as ids: one of its own task ids, or a ref to
 * the plan it rewrites (`before`), which the planner was shown. A ref neither
 * holds is left as written, for {@link replacesRefusals} to name.
 */
export function resolveReplaces(tasks: readonly Task[], before: readonly Task[]): Task[] {
  const own = new Set(flattenTasks(tasks).map((t) => t.id));
  const walk = (list: readonly Task[]): Task[] => list.map((t) => {
    const subtasks = walk(t.subtasks ?? []);
    if (!t.replaces?.length) return { ...t, subtasks };
    const ids = t.replaces.filter((ref) => ref !== AFTER_ALL).map((ref) => (own.has(ref) ? ref : resolveTaskRef(before, ref)?.id ?? ref));
    return { ...t, subtasks, replaces: [...new Set(ids)] };
  });
  return walk(tasks);
}

/** What a link is read off: a plan task, or a surface's own shape of one. */
interface Linking {
  id: string;
  status?: string;
  replaces?: readonly string[];
  /** Read so a loop's check between rounds, failed yet keeping its link, still counts as redoing (ADR-0045 L3). */
  loop?: TaskLoop;
  loopRound?: number;
  verdict?: { outcome: string; reported?: string } | null;
}

/**
 * Each task's live replacement, by the id of the task it redoes: what a row
 * says it is being redone by. Every state in which the link is kept counts,
 * a loop's check between rounds included: it is `failed` in store, but has
 * not failed yet, so followReplaces keeps its link. What hides the task is
 * {@link hidesTarget}, which this does not widen.
 */
export function replacements<T extends Linking>(tasks: Iterable<T>): Map<string, T> {
  const by = new Map<string, T>();
  for (const task of tasks) {
    if (!STILL_TO_PASS.has(task.status ?? '') && !(task.status !== undefined && betweenRounds({ ...task, status: task.status }))) continue;
    for (const id of task.replaces ?? []) if (!by.has(id)) by.set(id, task);
  }
  return by;
}

/** The plan's tasks that name `id` in `replaces`: what a retry of it unlinks. */
export function linkedTo(tasks: readonly Task[], id: string): Task[] {
  return flattenTasks(tasks).filter((t) => t.replaces?.includes(id));
}

/** `replaces` without `id`, absent once nothing is left. */
export function withoutLink(replaces: readonly string[] | undefined, id: string): string[] | undefined {
  const left = (replaces ?? []).filter((r) => r !== id);
  return left.length > 0 ? left : undefined;
}

/**
 * Whether a replacement takes the task it redoes out of Needs you (ADR-0053):
 * only while it is running, or ready to start right now: not started, and held
 * by no start wait at all (`waits`, the scheduler's reading of it). Waiting on
 * anything, on the user, between a loop's rounds, held or failed, it does not:
 * the task stays listed, with its row saying who is redoing it.
 */
export function hidesTarget(replacement: Linking, waits: readonly StartWait[] | undefined): boolean {
  switch (replacement.status) {
    case 'in_progress': return true;
    case 'pending':
    case 'approved': return (waits ?? []).length === 0;
    default: return false;
  }
}

/** The ids of the tasks Needs you leaves out because a replacement is running or ready to start (see {@link hidesTarget}). `waits`: every task's start waits. */
export function hiddenTargets<T extends Linking>(tasks: Iterable<T>, waits: ReadonlyMap<string, readonly StartWait[]>): Set<string> {
  const hidden = new Set<string>();
  for (const task of tasks) {
    if (!hidesTarget(task, waits.get(task.id))) continue;
    for (const id of task.replaces ?? []) hidden.add(id);
  }
  return hidden;
}
