import type { IsolationRemoval, IsolationRun, IWorktreeIsolation } from '../interfaces/IWorktreeIsolation';
import { hasOwnDataDir } from '../utils/sessionDir';
import { listChildSessions, loadChildSession, type ChildSessionPlace } from '../utils/sessionStore';
import { absorbRemoval, noRemoval, repoRootOf } from './isolationRecord';
import { refusedRunLine, savedRunFault } from './savedRunCheck';
import { stateRootOf } from './stateRoot';

/**
 * Its repos as seen from the checkout under the state root: the delegated
 * task's worktree it was rooted in may have gone before it, and one repository
 * answers the same from either place.
 */
function fromCheckout(run: IsolationRun): IsolationRun {
  return { ...run, repos: run.repos.map((repo) => ({ ...repo, root: repoRootOf(stateRootOf(run), repo.path) })) };
}

/**
 * A child's saved run, when its record is one of this root's children's: its
 * state root the root's workspace, its code root one of the root's task
 * worktrees, and every path it names under its own run folder there. Any other
 * is left alone, and said so once.
 */
function childRunOf(place: ChildSessionPlace): IsolationRun | null {
  const run = loadChildSession(place)?.plan.isolation?.run;
  if (!run) return null;
  const fault = savedRunFault(run, { stateRoot: place.baseDir });
  if (!fault) return run;
  console.warn(refusedRunLine(run.id, fault));
  return null;
}

/**
 * One child's run, with everything under it, for a fresh attempt or a removal
 * of its delegated task (ADR-0055 D15). Its state stays on disk under the root:
 * only the worktrees and branches its records name go.
 */
export async function discardChildRun(place: ChildSessionPlace, isolation: Pick<IWorktreeIsolation, 'discard'>): Promise<IsolationRemoval> {
  const removal = noRemoval();
  const run = childRunOf(place);
  if (!run) return removal;
  for (const { childSession } of Object.values(run.tasks)) {
    if (childSession) absorbRemoval(removal, await discardChildRun({ ...place, sessionId: childSession }, isolation));
  }
  absorbRemoval(removal, await isolation.discard(fromCheckout(run), { integration: 'delete' }));
  return removal;
}

/**
 * What deleting a root owes its children (ADR-0055 D11), once
 * {@link unmergedChildPlans} has been asked: `deleteSession` removes
 * files and no worktree, and a child's run is named only by a file that goes
 * with the root's, so each is discarded first as Session's `discardRun` does.
 * Unlanded work is kept on a branch; what git could not let go is in `refused`,
 * for the caller to stop on while the records still name it.
 */
export async function discardChildRuns(rootSessionId: string, baseDir: string, isolation: Pick<IWorktreeIsolation, 'discard'>): Promise<IsolationRemoval> {
  const removal = noRemoval();
  if (!hasOwnDataDir(rootSessionId, baseDir)) return removal;
  for (const sessionId of listChildSessions(rootSessionId, baseDir)) {
    const run = childRunOf({ baseDir, rootSessionId, sessionId });
    if (run) absorbRemoval(removal, await isolation.discard(fromCheckout(run), { integration: 'delete' }));
  }
  return removal;
}

/** A child plan whose run holds work the user's branch lacks. */
export interface UnmergedChildPlan {
  goal: string;
  /** The tasks whose own worktree or branch holds some, by title; none where all of it had landed on the child's integration branch. */
  tasks: string[];
}

/**
 * The child plans, at any depth, that {@link discardChildRuns} would take work
 * from that the user's branch lacks: what landed on a child's integration
 * branch goes with it, kept nowhere. Reads git alone; what git cannot say
 * counts as held.
 */
export async function unmergedChildPlans(rootSessionId: string, baseDir: string, isolation: Pick<IWorktreeIsolation, 'holdsUnmergedWork'>): Promise<UnmergedChildPlan[]> {
  const unmerged: UnmergedChildPlan[] = [];
  for (const sessionId of listChildSessions(rootSessionId, baseDir)) {
    const place = { baseDir, rootSessionId, sessionId };
    const saved = childRunOf(place);
    if (!saved) continue;
    const run = fromCheckout(saved);
    if (!(await isolation.holdsUnmergedWork(run).catch(() => true))) continue;
    const tasks: string[] = [];
    for (const record of Object.values(run.tasks)) {
      if (await isolation.holdsUnmergedWork(run, record).catch(() => true)) tasks.push(record.title);
    }
    unmerged.push({ goal: loadChildSession(place)?.meta.goal ?? sessionId, tasks });
  }
  return unmerged;
}
