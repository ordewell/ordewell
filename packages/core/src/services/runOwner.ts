import * as path from 'path';
import type { IsolationRun, RunOwner } from '../interfaces/IWorktreeIsolation';
import { holderMayLive, leaseFile, listLeases, readLeaseRecord } from '../utils/leaseRecord';
import { loadChildSession, readSession } from '../utils/sessionStore';

/**
 * Whose run an integration branch is, as any process can tell (ADR-0013). Git
 * writes it in the branch's own log as it makes the branch, in one step: there
 * is no moment at which another session's clean-up finds the branch without
 * it, and it goes with the branch. It names the session, and that session's
 * lease (ADR-0049) says whether anyone is there.
 */
export interface MarkedOwner extends RunOwner {
  /** The state root the session is saved under: another workspace may hold the same repository. */
  root: string;
}

/** A saved run's owner, for a branch of it made again; undefined where its record does not say, as a child's from before they named their root. */
export function ownerOf({ session, rootSession, stateRoot }: IsolationRun): RunOwner | undefined {
  if (!session || (stateRoot !== undefined && !rootSession)) return undefined;
  return rootSession ? { session: rootSession, child: session } : { session };
}

const MARK = /^ordewell run of ([^\s/]+)(?:\/(\S+))? in (\S+)$/;

/** The log's line for a branch made for `owner`; encoded, since git folds the white space in one. */
export function ownerMark(owner: RunOwner, root: string): string {
  const whose = [owner.session, ...(owner.child ? [owner.child] : [])].map(encodeURIComponent).join('/');
  return `ordewell run of ${whose} in ${encodeURIComponent(path.resolve(root))}`;
}

function parseMark(line: string): MarkedOwner | null {
  const [, session, child, root] = MARK.exec(line) ?? [];
  if (!session || !root) return null;
  try {
    return { session: decodeURIComponent(session), ...(child ? { child: decodeURIComponent(child) } : {}), root: decodeURIComponent(root) };
  } catch {
    return null;
  }
}

/** What an integration branch's log says: who it was made for, where that is known, and whether it has moved since. */
export function readBranchLog(log: string): { owner: MarkedOwner | null; moved: boolean } {
  const lines = log.split(/\r?\n/).filter(Boolean);
  return { owner: lines.map(parseMark).find((owner) => owner !== null) ?? null, moved: lines.length > 1 };
}

/**
 * Whether `owner` may still need the branches of run `runId`: its session is
 * open in a process that may live, and has not let the run go. A run is saved
 * before its branch first moves, so for one that `moved` the saved session
 * says so; for one that never did, not being named there may only mean that
 * its start has not been saved yet. What cannot be read counts as needed.
 */
export function mayNeedRun(owner: MarkedOwner, runId: string, moved: boolean): boolean {
  try {
    const record = readLeaseRecord(leaseFile(owner.session, owner.root));
    if (!record || !holderMayLive(record)) return false;
    if (!moved) return true;
    const saved = owner.child
      ? loadChildSession({ baseDir: owner.root, rootSessionId: owner.session, sessionId: owner.child })
      : readSession(owner.session, owner.root);
    return !saved || saved.plan.isolation?.run.id === runId;
  } catch {
    return true;
  }
}

/** The sessions open under `root`, for a run no log says the owner of: one an older Ordewell made may be any of theirs. */
export function openSessions(root: string): MarkedOwner[] {
  return listLeases(root).filter(({ record }) => holderMayLive(record)).map(({ sessionId }) => ({ session: sessionId, root }));
}
