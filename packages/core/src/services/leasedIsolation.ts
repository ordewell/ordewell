import type { IWorktreeIsolation } from '../interfaces/IWorktreeIsolation';
import { SessionHeldError, type SessionHeld } from './sessionLease';

/** The changes to a run in flight, as a closing Session waits them out. */
export interface RunChanges {
  /** One is under way. */
  readonly changing: boolean;
  /** Every one under way has ended and none follows: nothing of this run changes git past here, so its lease can go. */
  closeChanges(): Promise<void>;
}

/**
 * The isolation a session's run works through, refusing every change to the
 * run while another host holds the session (ADR-0049). Both hosts continue
 * the same run id, so they name the same worktrees and branches: a second
 * host's `prepare` removes the first's live worktree and re-creates it under
 * its runner, and its prune sweeps worktrees it does not know are live.
 * Reads of git go through. So a Stop's release still running as its Session
 * closes reaches no repository a next host holds.
 */
export function leasedIsolation(isolation: IWorktreeIsolation, held: () => SessionHeld | null): IWorktreeIsolation & RunChanges {
  const underWay = new Set<Promise<unknown>>();
  let closed = false;
  const guarded = <A extends unknown[], R>(change: (...args: A) => Promise<R>) => (...args: A): Promise<R> => {
    if (closed) return Promise.reject(new Error('This session has closed, so its run changes nothing more.'));
    const holder = held();
    if (holder) return Promise.reject(new SessionHeldError(holder));
    return waitedOut(change(...args));
  };
  const waitedOut = <R>(changed: Promise<R>): Promise<R> => {
    const ended: Promise<unknown> = Promise.resolve(changed).catch(() => undefined).finally(() => underWay.delete(ended));
    underWay.add(ended);
    return changed;
  };
  const { commitRefusal, configWatch, repairPaths, taskDiff, landedDiff, takenOut, landingsOut, blobOn, branchConflicts, mergeBlocks, checkedOutHeads, uncommittedOverlap } = isolation;
  // Every method is named here, the optional ones too: a caller asks those with `?.`, so one left out would never run and nobody would hear of it.
  const forwarded: { [K in keyof Required<IWorktreeIsolation>]: IWorktreeIsolation[K] } = {
    isActive: (root) => isolation.isActive(root),
    gitShortfall: () => isolation.gitShortfall(),
    commitRefusal: commitRefusal && ((root, repos) => commitRefusal.call(isolation, root, repos)),
    // Never refused: it puts back what a task of this host did to the user's own config, whoever holds the session by then.
    configWatch: configWatch && {
      begin: (roots, holder) => configWatch.begin(roots, holder),
      noteCall: (holder, args) => configWatch.noteCall(holder, args),
      end: (roots, holder) => {
        const ended = configWatch.end(roots, holder);
        return ended && waitedOut(ended);
      },
      recover: (roots) => {
        const recovered = configWatch.recover(roots);
        return recovered && waitedOut(recovered);
      },
    },
    startRun: guarded((root, stateRoot, owner) => isolation.startRun(root, stateRoot, owner)),
    prepare: guarded((task, run, intent, opts) => isolation.prepare(task, run, intent, opts)),
    reopen: guarded((task, run) => isolation.reopen(task, run)),
    verifyRepair: guarded((task, run) => isolation.verifyRepair(task, run)),
    repairPaths: repairPaths && ((task, run) => repairPaths.call(isolation, task, run)),
    integrate: guarded((task, run, persist, commit, place) => isolation.integrate(task, run, persist, commit, place)),
    readLanded: (run, taskIds) => isolation.readLanded(run, taskIds),
    revert: guarded((run, taskIds, watch) => isolation.revert(run, taskIds, watch)),
    release: guarded((run, taskId, opts) => isolation.release(run, taskId, opts)),
    handoff: guarded((run) => isolation.handoff(run)),
    pruneOrphans: guarded((run, continuable) => isolation.pruneOrphans(run, continuable)),
    holdsUnlandedWork: (run, record) => isolation.holdsUnlandedWork(run, record),
    holdsUnmergedWork: (run, record) => isolation.holdsUnmergedWork(run, record),
    unreadableWorktrees: (run) => isolation.unreadableWorktrees(run),
    removeLandedWorktrees: guarded((run, taskIds) => isolation.removeLandedWorktrees(run, taskIds)),
    userBranchHolds: (run) => isolation.userBranchHolds(run),
    reviewDiff: (run) => isolation.reviewDiff(run),
    taskDiff: taskDiff && ((run, taskId, options) => taskDiff.call(isolation, run, taskId, options)),
    landedDiff: landedDiff && ((root, landings, options) => landedDiff.call(isolation, root, landings, options)),
    takenOut: takenOut && ((root, landings) => takenOut.call(isolation, root, landings)),
    landingsOut: landingsOut && ((root, landings) => landingsOut.call(isolation, root, landings)),
    blobOn: blobOn && ((root, branch, file) => blobOn.call(isolation, root, branch, file)),
    findInHead: (run) => isolation.findInHead(run),
    snapshotTree: (root, exclude) => isolation.snapshotTree(root, exclude),
    changedSince: (root, snapshot) => isolation.changedSince(root, snapshot),
    diffSince: (root, snapshot, paths) => isolation.diffSince(root, snapshot, paths),
    restoreSince: guarded((root, snapshot, paths) => isolation.restoreSince(root, snapshot, paths)),
    mergeIntoCheckedOut: guarded((run, takeIn) => isolation.mergeIntoCheckedOut(run, takeIn)),
    branchConflicts: branchConflicts && ((run, repos) => branchConflicts.call(isolation, run, repos)),
    mergeBlocks: mergeBlocks && ((run) => mergeBlocks.call(isolation, run)),
    checkedOutHeads: checkedOutHeads && ((run) => checkedOutHeads.call(isolation, run)),
    uncommittedOverlap: uncommittedOverlap && ((run, taskId) => uncommittedOverlap.call(isolation, run, taskId)),
    discard: guarded((run, opts) => isolation.discard(run, opts)),
    sweep: guarded((run) => isolation.sweep(run)),
  };
  return {
    ...forwarded,
    get changing() { return underWay.size > 0; },
    closeChanges: async () => {
      // A change leads to the next through a promise or a save, so the set is read again past both.
      do {
        await Promise.all(underWay);
        await new Promise<void>((resolve) => setImmediate(resolve));
      } while (underWay.size > 0);
      closed = true;
    },
  };
}
