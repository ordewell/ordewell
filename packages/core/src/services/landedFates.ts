import type { IsolationRun } from '../interfaces/IWorktreeIsolation';
import { landedWork } from './LandingLedger';

/**
 * What became of a task's landed work: on the run's integration branch and
 * `waiting` for a merge, `merged` into the user's branch, gone with a
 * `discarded` run, or `reverted` before a merge (ADR-0013, ADR-0054).
 * `undone` was merged, and no branch of the user's holds that merge any more.
 * `gone` can no longer be merged, its integration branch deleted, and git
 * finds it in no branch of theirs: a squash merge leaves that, and so does a
 * plain delete, so nothing is said of it, not even that it no longer waits.
 */
export type LandedFate = 'waiting' | 'merged' | 'discarded' | 'reverted' | 'undone' | 'gone';

/** Each task's fate, by its id. */
export type LandedFates = Readonly<Record<string, LandedFate>>;

/** The plan's memory of it, past the run record a merge or a discard clears; `run` is the run last looked at. */
export interface LandedMemory {
  run?: string;
  tasks: LandedFates;
}

/**
 * The memory brought level with the plan's run as git last marked it.
 * Read off the run's own record rather than told by each merge, so work that
 * leaves by hand, at a gate or in another session's clean-up counts the same.
 * `mergedRun` is the run that closed with all it landed merged; one that is
 * gone without that name was discarded. `closed` is the run last cleared: git
 * may have marked it, and cleared it, since it was looked at.
 */
export function observeLanded(memory: LandedMemory | undefined, run: IsolationRun | null, mergedRun: string | null, closed: IsolationRun | null = null): LandedMemory | undefined {
  if (!memory && !run) return undefined;
  if (closed && memory?.run === closed.id && run?.id !== closed.id) return observeLanded(observeLanded(memory, closed, null), run, mergedRun);
  const tasks: Record<string, LandedFate> = { ...memory?.tasks };
  const waiting = () => Object.keys(tasks).filter((id) => tasks[id] === 'waiting');
  if (memory?.run && memory.run !== run?.id) {
    // Only a run git finds wholly in the user's branch is replaced by another (`spentRun`).
    const left = run || mergedRun === memory.run ? 'merged' : 'discarded';
    for (const id of waiting()) tasks[id] = left;
  }
  if (!run) return { tasks };
  // A retry drops a landed task's record and leaves its merge on the branch: only a revert takes that out of the ledger.
  if (run.reverted) for (const id of waiting()) if (!landedWork(run, id)) tasks[id] = 'reverted';
  for (const { taskId, status, inHead, branchGone } of Object.values(run.tasks)) {
    if (status !== 'merged' || !landedWork(run, taskId)) continue;
    // A discard that could not finish keeps its record, whose deleted branch reads as merged.
    if (!inHead) tasks[taskId] = 'waiting';
    else if (tasks[taskId] !== 'discarded') tasks[taskId] = !branchGone ? 'merged' : tasks[taskId] === 'merged' || tasks[taskId] === 'undone' ? 'undone' : 'gone';
  }
  return { run: run.id, tasks };
}

/** The memory once git was asked, of the `asked` tasks merged by a run now closed, whose merge is `out` of every branch of the user's. */
export function takenOutLanded(memory: LandedMemory, asked: readonly string[], out: ReadonlySet<string>): LandedMemory {
  return { ...memory, tasks: { ...memory.tasks, ...Object.fromEntries(asked.map((id) => [id, out.has(id) ? 'undone' as const : 'merged' as const])) } };
}

/**
 * The memory after the user discarded the run, whatever kept its record: what
 * `waited` and has no record or branch left to merge went with it. Git alone
 * reads a deleted branch as merged, as a squash merge leaves one.
 */
export function discardedLanded(memory: LandedMemory, waited: LandedFates, run: IsolationRun | null): LandedMemory {
  const gone = Object.keys(waited).filter((id) => waited[id] === 'waiting' && (!run?.tasks[id] || run.tasks[id].inHead));
  return { ...memory, tasks: { ...memory.tasks, ...Object.fromEntries(gone.map((id) => [id, 'discarded' as const])) } };
}

/**
 * What a planner is told of it, as one line of counts, or null when nothing
 * it needs to hear changed since `told`. Work it was told nothing of waits:
 * that a task landed, its status says. `into` is the branch a merge goes to.
 */
export function landedLine(told: LandedFates, now: LandedFates, into: string): string | null {
  const ids = Object.keys(now);
  const left = (fate: LandedFate) => ids.filter((id) => now[id] === fate && told[id] !== fate).length;
  const waiting = ids.filter((id) => now[id] === 'waiting').length;
  const parts = ([[left('merged'), `merged into ${into}`], [left('discarded'), 'discarded (work gone)'], [left('reverted'), 'reverted'], [left('undone'), 'no longer in the user\'s branch as merged (taken out or rewritten)']] as const)
    .flatMap(([count, what]) => (count > 0 ? [[count, what] as const] : []))
    .map(([count, what], i) => `${i === 0 ? tasksCounted(count) : count} ${what}`);
  if (parts.length > 0 && ids.some((id) => now[id] === 'gone')) return `Landed work: ${parts.join(', ')}.`;
  if (parts.length > 0) return `Landed work: ${parts.join(', ')}; ${waiting === 0 ? 'none waits' : waiting === 1 ? '1 still waits' : `${waiting} still wait`} to be merged.`;
  // Told as merged, and the user took the merge out or the task landed again since.
  return ids.some((id) => now[id] === 'waiting' && told[id] === 'merged') ? `Landed work: ${tasksCounted(waiting)} ${waiting === 1 ? 'waits' : 'wait'} to be merged.` : null;
}

const tasksCounted = (count: number): string => `${count} ${count === 1 ? 'task' : 'tasks'}`;
