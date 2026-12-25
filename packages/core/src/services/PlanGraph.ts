import { renumberTasks, type Task } from '../models/Task';
import { subtreeIds } from './PlanTree';
import { afterAllReader } from './AfterAll';

/**
 * What the plan's edges become when tasks leave it or are swapped for others,
 * and the order a new plan is first listed in. `PlanTree`'s rules say which edges may
 * exist; this is the one place that rewrites them, so removal, merge and split
 * cannot disagree about a subtask that depended on the task going away. Every
 * rewrite reaches a dependency list at any depth, and a list comes out with
 * each id once.
 */

/**
 * A removed task leaves every dependency on it, and every loop's body it was
 * in (ADR-0045 L8): a loop it leaves with no body is no loop. Whether its
 * removal may go ahead at all — a loop's check may not be removed — is the
 * caller's to say.
 */
export function remove(tasks: readonly Task[], taskId: string): Task[] {
  const removed = subtreeIds(tasks, taskId);
  const prune = (level: readonly Task[]): Task[] => level
    .filter((t) => !removed.has(t.id))
    .map((t) => {
      const pruned: Task = {
        ...t,
        dependencies: t.dependencies.filter((depId) => !removed.has(depId)),
        subtasks: prune(t.subtasks),
      };
      if (!t.loop?.body.some((id) => removed.has(id))) return pruned;
      const body = t.loop.body.filter((id) => !removed.has(id));
      if (body.length > 0) return { ...pruned, loop: { ...t.loop, body } };
      delete pruned.loop;
      delete pruned.loopRound;
      return pruned;
    });
  return renumberTasks(prune(tasks));
}

/**
 * Swap `ids` for `newTasks`, which take the slot of the first of them, and
 * point everything that depended on any of `ids` at `tailId` — the new task
 * that stands for what they did — wherever it sits in the tree, so a task that
 * depended on both of two merged tasks depends on the merged one once. The new
 * tasks state their own dependencies and are not rewired. An edge into a
 * subtask the swap drops is left as it is: it dangles, and the plan's
 * invariants refuse it, as they do any unknown id. A loop's check and body are
 * not touched, because a task in either cannot be swapped (`loopReshapeRefusal`).
 */
export function replace(tasks: readonly Task[], ids: Iterable<string>, newTasks: readonly Task[], tailId: string): Task[] {
  const gone = new Set(ids);
  let placed = false;
  const rewire = (level: readonly Task[]): Task[] => {
    const out: Task[] = [];
    for (const t of level) {
      if (gone.has(t.id)) {
        if (!placed) { out.push(...newTasks); placed = true; }
        continue;
      }
      out.push({
        ...t,
        dependencies: [...new Set(t.dependencies.map((d) => (gone.has(d) ? tailId : d)))],
        subtasks: rewire(t.subtasks),
      });
    }
    return out;
  };
  const result = rewire(tasks);
  if (!placed) result.push(...newTasks);
  return renumberTasks(result);
}

/**
 * A plan's first listing: every dependency before its dependents, tasks the
 * graph does not constrain in the order they were written. Only for tasks that
 * have no number yet. A number is how a brief, a handoff, a message and a
 * person name a task, so once a plan has given it, adding a dependency moves
 * nothing: a task may be listed ahead of what it waits for, and its
 * dependencies alone say when it starts (ADR-0012 T11). A task that depends on
 * "*" goes after what it stands for (ADR-0077), and a dependency outside the
 * list constrains nothing. A cycle, which the caller refuses first, is left as
 * it was written.
 */
export function listDependenciesFirst(tasks: readonly Task[]): Task[] {
  const waitsOn = afterAllReader(tasks);
  const left = [...tasks];
  const unlisted = new Set(tasks.map((t) => t.id));
  const listed: Task[] = [];
  while (left.length > 0) {
    const next = left.findIndex((t) => !waitsOn(t).some((id) => unlisted.has(id)));
    if (next < 0) return [...tasks];
    const [task] = left.splice(next, 1);
    unlisted.delete(task.id);
    listed.push(task);
  }
  return listed;
}
