import { flattenTasks, type Task } from '../models/Task';
import { blockingFailures, heldDependencies } from './blocking';
import { resolveTaskRef } from './TaskRefs';
import { AFTER_ALL } from './AfterAll';

/**
 * The replaces link (ADR-0053, "A task being redone"): a task the planner adds
 * or re-arms to redo a failed one names it in `replaces`. While the
 * replacement is still to pass the old task is out of Needs you; once it
 * passes the old one ends skipped as replaced by it; if it fails or is skipped
 * the link goes and the old task waits on the user again, as it did before.
 * The link is the planner's word, never guessed.
 */

/** What a replacement is while its link holds: not started, at work, or waiting on the user mid-attempt. */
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
 * Whether `task` waits, through any chain of dependencies (its ancestors'
 * included, a skipped task's excepted: it releases what waits on it), on `id`: a replacement that does could never start, since the
 * task it redoes is failed and its failure would be out of Needs you for the
 * very link that is blocked.
 */
function waitsOn(held: ReturnType<typeof heldDependencies>, byId: ReadonlyMap<string, Task>, task: Task, id: string): boolean {
  const seen = new Set<string>();
  const queue = held(task).map((d) => d.id);
  while (queue.length) {
    const next = queue.shift()!;
    if (next === id) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    const dep = byId.get(next);
    // A skipped task releases its dependents (readiness walks through it): nothing behind it is waited on.
    if (dep && dep.status !== 'skipped') queue.push(...held(dep).map((d) => d.id));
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
  const held = heldDependencies(after);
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
      if (waitsOn(held, byId, task, id)) { refusals.push({ taskId: task.id, message: message('it waits on that task, so it could not start until the task it redoes passes') }); break; }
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
}

/** Each task's live replacement, by the id of the task it redoes: what a row says and Needs you leaves out. */
export function replacements<T extends Linking>(tasks: Iterable<T>): Map<string, T> {
  const by = new Map<string, T>();
  for (const task of tasks) {
    if (!STILL_TO_PASS.has(task.status ?? '')) continue;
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
