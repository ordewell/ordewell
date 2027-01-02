import * as fs from 'fs';
import * as path from 'path';
import type { IsolationRun } from '../interfaces/IWorktreeIsolation';
import { STATE_DIR } from '../utils/fsHelpers';
import { isRunId } from './isolationRecord';

/*
 * The state root, apart from the code root (ADR-0055 D11). Not in
 * `isolationRecord`, which a webview bundles and which must not reach `fs`.
 */

/** Where a run's own files live: one path with its code root on a flat run. */
export function stateRootOf(run: Pick<IsolationRun, 'workspaceRoot' | 'stateRoot'>): string {
  return run.stateRoot ?? run.workspaceRoot;
}

/** The directory every run under a state root keeps its worktrees in, at any depth. */
export function worktreesDirOf(stateRoot: string): string {
  return path.join(stateRoot, STATE_DIR, 'worktrees');
}

/** `<root>` for a path under `<root>/.ordewell/worktrees/`, else null. */
export function worktreeOwnerOf(dir: string): string | null {
  const parts = path.resolve(dir).split(path.sep);
  const at = parts.findIndex((part, i) => part === STATE_DIR && parts[i + 1] === 'worktrees');
  if (at < 0) return null;
  return parts.slice(0, at).join(path.sep) || path.sep;
}

/**
 * The folder a run keeps its worktrees in under the live state root, checked:
 * `runId` must be a plain name that leaves that root's worktrees folder by
 * nothing. Throws otherwise, since every path of the run is built from it.
 */
export function runRootFor(stateRoot: string, runId: string): string {
  const dir = worktreesDirOf(stateRoot);
  const root = path.join(dir, runId);
  if (!isRunId(runId) || path.dirname(root) !== dir) throw new Error(`Refused a run id that is not a plain name: ${JSON.stringify(runId)}.`);
  return root;
}

/**
 * The file system's name for `p`, or for the nearest folder above it that
 * exists with the rest of `p` on it: what exists and what does not are named
 * alike, through every link and, on Windows, by the long name of a folder an
 * 8.3 short name (`RUNNER~1`) leads to.
 *
 * Windows takes a `..` off by name before it follows anything; POSIX follows
 * the link before a `..` after it, so there `p` goes to the file system as
 * named, never with `..` taken off by text first. Undefined for a `..` in
 * the part that does not exist: what it leads to is not known until that part
 * is there, a link perhaps.
 */
export function realOrNearest(p: string): string | undefined {
  const rest: string[] = [];
  for (let at = asNamed(p); ; at = path.dirname(at)) {
    try { return path.join(fs.realpathSync.native(at), ...rest); } catch { /* not there: try the folder above */ }
    if (path.basename(at) === '..') return undefined;
    if (path.dirname(at) === at) return path.resolve(p);
    rest.unshift(path.basename(at));
  }
}

/** `p` made absolute as the file system would read it: by name on Windows, with each `..` left in place on POSIX. */
function asNamed(p: string): string {
  if (process.platform === 'win32') return path.resolve(p);
  return path.isAbsolute(p) ? p : `${process.cwd()}${path.sep}${p}`;
}

/** Whether `child` is strictly inside `parent`; false for a path that could not be named. */
function strictlyInside(parent: string | undefined, child: string | undefined): boolean {
  if (parent === undefined || child === undefined) return false;
  const rel = path.relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Whether `a` and `b` name one folder, as the file system resolves both ({@link realOrNearest}); without regard to case on Windows, as `path.relative` reads it there. False when either cannot be named. */
export function samePlace(a: string, b: string): boolean {
  const [x, y] = [realOrNearest(a), realOrNearest(b)];
  return x !== undefined && y !== undefined && path.relative(x, y) === '';
}

/** Whether `child` is strictly inside `parent`, as the file system resolves both ({@link realOrNearest}). */
export function placeInside(parent: string, child: string): boolean {
  return strictlyInside(realOrNearest(parent), realOrNearest(child));
}

/**
 * Whether the entry at `target` sits strictly inside the worktrees folder of
 * `stateRoot`, as the file system resolves both, and that folder inside the
 * state root itself, so neither `.ordewell` nor `.ordewell/worktrees` can be
 * a link out. The entry is judged where it stands, not where a link there
 * leads: a removal takes the link, never what it leads to. The last check
 * before anything is removed; false when in doubt.
 */
export function removableUnder(stateRoot: string, target: string): boolean {
  if (!path.isAbsolute(stateRoot) || !path.isAbsolute(target)) return false;
  const dir = realOrNearest(worktreesDirOf(stateRoot));
  if (!strictlyInside(realOrNearest(stateRoot), dir)) return false;
  const at = asNamed(target);
  const name = path.basename(at);
  if (name === '..' || name === '.') return false;
  const parent = realOrNearest(path.dirname(at));
  return parent !== undefined && strictlyInside(dir, path.join(parent, name));
}

/**
 * Whether `codeRoot` is a task's workspace under `stateRoot` and not the user's
 * checkout. Git cannot tell: to it a task worktree is a repository like any
 * other, and `mergeIntoCheckedOut` merges into whatever is checked out.
 */
export function isTaskWorkspaceOf(stateRoot: string, codeRoot: string): boolean {
  return placeInside(worktreesDirOf(stateRoot), codeRoot);
}

/** Only the root touches the user's branch (ADR-0055 D12): a child's code root is a delegated task's worktree, or the child is not built. */
export function refuseUsersCheckout(codeRoot: string, stateRoot: string): void {
  if (!isTaskWorkspaceOf(stateRoot, codeRoot)) {
    throw new Error(`A child plan runs in its delegated task's worktree, never in the user's checkout: ${codeRoot} is not under ${worktreesDirOf(stateRoot)}.`);
  }
}
