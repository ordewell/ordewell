import { flattenTasks, runsAsOps, type Task } from '../models/Task';
import { blockingFailures } from './blocking';
import { planStartWaits, type StartWait } from './readiness';
import { betweenRounds } from '../models/Loop';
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

/** The tasks a start wait holds its task back for: what the scheduler waits on in the plan itself, not on the user or the machine. */
function waitedOn(wait: StartWait): readonly string[] {
  switch (wait.kind) {
    case 'dependencies':
    case 'queued':
    case 'repeating': return wait.waiting;
    case 'loop-check': return [wait.check];
    case 'blocked': return wait.failed;
    default: return [];
  }
}

/**
 * Every task `taskId` waits for, directly or through the waits of those: the
 * scheduler's own reading ({@link StartWait}), so a dependency met through a
 * skipped or completed task, a loop's check waiting on its body, a body
 * waiting on its check and a task held by a failure are each followed exactly
 * as the start rule holds them. A replacement that waits for a task it redoes
 * could never start before that task passes, and the link hides the task from
 * Needs you meanwhile.
 */
export function transitiveWaits(taskId: string, waits: ReadonlyMap<string, readonly StartWait[]>): Set<string> {
  const reached = new Set<string>();
  const queue = [taskId];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const wait of waits.get(next) ?? []) {
      for (const id of waitedOn(wait)) {
        if (reached.has(id)) continue;
        reached.add(id);
        queue.push(id);
      }
    }
  }
  return reached;
}

/**
 * A plan judged in itself: nothing held, approved or running, and a completed
 * task landed. The start rule's reading of its own dependencies, loops and
 * failures is all it is asked for.
 */
function planWaits(tasks: readonly Task[]): Map<string, StartWait[]> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return planStartWaits({
    store: {
      allTasks: tasks,
      get: (id) => byId.get(id),
      isCompleted: (id) => byId.get(id)?.status === 'completed',
      isSkipped: (id) => byId.get(id)?.status === 'skipped',
      isOps: (id) => { const t = byId.get(id); return !!t && runsAsOps(t); },
      resolveTaskRunner: (t) => t.assignedRunner,
    },
    onHold: new Set<string>(),
    approved: () => true,
    runs: { openTaskState: () => undefined, awaitsMerge: () => false },
    merging: false,
    startsHeld: false,
    completing: new Set<string>(),
    queued: new Set<string>(),
  });
}

/**
 * The links a replacement not running holds on tasks it waits for, which hide
 * a task the replacement cannot start before: by task, the ids to let go of.
 * `waits` is the plan's start rule as the scheduler reads it. Not running: a
 * task not started, or a loop's check between rounds, whose link a failure
 * keeps.
 */
export function strandedLinks(tasks: readonly Task[], waits: ReadonlyMap<string, readonly StartWait[]>): Map<string, string[]> {
  const stranded = new Map<string, string[]>();
  for (const task of tasks) {
    if (!task.replaces?.length) continue;
    if (task.status !== 'pending' && task.status !== 'approved' && !betweenRounds(task)) continue;
    const waited = transitiveWaits(task.id, waits);
    const ids = task.replaces.filter((id) => waited.has(id));
    if (ids.length > 0) stranded.set(task.id, ids);
  }
  return stranded;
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
  let waits: Map<string, StartWait[]> | undefined;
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
      if (transitiveWaits(task.id, (waits ??= planWaits([...byId.values()]))).has(id)) { refusals.push({ taskId: task.id, message: message('it waits on that task, so it could not start until the task it redoes passes') }); break; }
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
