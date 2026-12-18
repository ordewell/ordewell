import * as path from 'path';
import type { IsolationRun, IsolationTaskRecord } from '../interfaces/IWorktreeIsolation';
import { isRunId, repoRootOf } from './isolationRecord';
import { isTaskWorkspaceOf, runRootFor, samePlace, stateRootOf } from './stateRoot';

/*
 * A saved run record is a file in the workspace, which a repository can ship
 * or anyone can edit, and every worktree, folder and branch a cleanup removes
 * is named by it. So before a record is adopted, swept or discarded, each path
 * it names is held to where Ordewell itself would have put it, under the live
 * workspace; one that is not is another's, and nothing is done with it.
 */

/** Where the session that reads a record runs now. */
export interface LiveRoots {
  /** The code root: the workspace, or a child's delegated task worktree. Absent for a child read from its root's files. */
  workspaceRoot?: string;
  /** A child's state root, the root session's workspace (ADR-0055 D11); absent for a root session. */
  stateRoot?: string;
}

function samePath(a: string, b: string): boolean {
  const [x, y] = [path.resolve(a), path.resolve(b)];
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * One folder, as the file system resolves both, a gone one by its nearest
 * folder that is there ({@link samePlace}). Never by name alone: `<task>/up/..`
 * reads as `<task>` but, with `up` a link, is wherever that leads.
 */
function sameDir(a: string, b: string): boolean {
  return samePlace(a, b);
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

const isAbsolutePath = (p: unknown): p is string => typeof p === 'string' && path.isAbsolute(p);

/** A repo's path in its group: relative, below the code root, never up out of it. */
function plainRepoPath(p: unknown): p is string {
  return typeof p === 'string' && p !== '' && !path.isAbsolute(p) && !path.win32.isAbsolute(p)
    && !p.split(/[\\/]/).includes('..') && !/^[A-Za-z]:/.test(p);
}

/** The branches a run may name and have deleted: its own, `ordewell/<id>/…`. */
function ownBranch(run: IsolationRun, branch: unknown): boolean {
  return typeof branch === 'string' && branch.startsWith(`ordewell/${run.id}/`) && !branch.includes('..');
}

/**
 * Why the run-wide part of a record is not where Ordewell would have put it,
 * read from the record alone: its id a plain name, its roots absolute, each
 * repo inside the code root at the path it names, on a branch of the run's.
 * Null when it holds together.
 */
function runFault(run: IsolationRun): string | null {
  if (!isRunId(run.id)) return 'its run id is not a plain name';
  if (!isAbsolutePath(run.workspaceRoot)) return 'its workspace root is not an absolute path';
  if (run.stateRoot !== undefined && !isAbsolutePath(run.stateRoot)) return 'its state root is not an absolute path';
  if (!Array.isArray(run.repos)) return 'it names no list of repositories';
  for (const repo of run.repos) {
    if (!plainRepoPath(repo?.path)) return `its repository path ${JSON.stringify(repo?.path)} leads out of the workspace`;
    // A child's repos are read from its code root, or from the checkout under its state root once that worktree has gone (`childRuns`).
    const at = (root: string) => typeof repo.root === 'string' && samePath(repo.root, repoRootOf(root, repo.path));
    if (!at(run.workspaceRoot) && !(run.stateRoot !== undefined && at(run.stateRoot))) return `repository ${repo.path} is not where the workspace holds it`;
    if (!ownBranch(run, repo.integrationBranch)) return `repository ${repo.path} names a branch that is not the run's`;
  }
  return null;
}

/** Why a task's record is not the run's: its workspace one folder of the run's own, its worktrees inside that, its branch the run's. */
function taskFault(run: IsolationRun, runRoot: string, record: IsolationTaskRecord | undefined): string | null {
  if (typeof record?.workspace !== 'string' || !samePath(path.dirname(path.resolve(record.workspace)), runRoot)) return 'a task\'s workspace is not a folder of the run\'s';
  if (!ownBranch(run, record.branch)) return 'a task names a branch that is not the run\'s';
  for (const entry of Object.values(record.repos ?? {})) {
    if (typeof entry?.worktree !== 'string' || !(samePath(entry.worktree, record.workspace) || isInside(record.workspace, entry.worktree))) return 'a task\'s worktree is outside its workspace';
  }
  return null;
}

/**
 * Why a record's paths are not where Ordewell would have put them, read from
 * the record alone: the run-wide part ({@link runFault}) and every task's. What
 * a cleanup asks before it acts on any of them. Null when the record holds together.
 */
export function runRecordFault(run: IsolationRun): string | null {
  const fault = runFault(run);
  if (fault) return fault;
  const runRoot = runRootFor(stateRootOf(run), run.id);
  for (const record of Object.values(run.tasks ?? {})) {
    const task = taskFault(run, runRoot, record);
    if (task) return task;
  }
  return null;
}

/**
 * Why a saved record is not the live session's run to act on: its run-wide
 * part does not hold together, or its roots are not the live ones. A root's
 * run names this workspace and no state root; a child's names its root's
 * workspace as state root, and the code root it runs in, or one of the root's
 * task worktrees where that is not known. Null when it is. Each task's record
 * is held to its run's folder by the isolation that acts on it
 * ({@link runRecordFault}).
 */
export function savedRunFault(run: IsolationRun, live: LiveRoots): string | null {
  const fault = runFault(run);
  if (fault) return fault;
  if (live.stateRoot === undefined) {
    if (run.stateRoot !== undefined) return 'it names a state root, which only a child\'s run has';
    if (live.workspaceRoot === undefined || !sameDir(run.workspaceRoot, live.workspaceRoot)) return 'it names another workspace';
    return null;
  }
  if (run.stateRoot === undefined || !sameDir(run.stateRoot, live.stateRoot)) return 'it names another state root';
  if (live.workspaceRoot !== undefined ? !sameDir(run.workspaceRoot, live.workspaceRoot) : !isTaskWorkspaceOf(live.stateRoot, run.workspaceRoot)) return 'it names another code root';
  return null;
}

/** The one line said when a saved record is left alone for `fault`. */
export function refusedRunLine(runId: unknown, fault: string): string {
  const named = JSON.stringify(typeof runId === 'string' ? runId.slice(0, 80) : String(runId));
  return `A saved worktree run (${named}) was left as it is and nothing of it removed: ${fault}.`;
}
