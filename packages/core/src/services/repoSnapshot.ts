import * as fs from 'fs';
import * as path from 'path';
import { NO_HOOKS } from './gitExec';

/**
 * A run's read-only snapshots of its repo group (ADR-0014): one checkout per
 * repo of the run's start, which a change task reads in place of each repo it
 * does not declare. A snapshot is its own repository, `git init` with
 * alternates onto the repo's objects and its start checked out detached, so
 * every read command a task runs answers (log, show, ls-tree, cat-file,
 * rev-parse, diff, status) and nothing it writes reaches the user's repo: it
 * names no ref or remote of theirs, and its files, directories and `.git` are
 * read-only. The evidence for the shape is in
 * `__tests__/GitWorktreeIsolation.snapshots.e2e.test.ts`.
 */

/** Under the run's directory, beside its task workspaces: outside every repo and every runner's working directory. */
const SNAPSHOT_DIR = 'snapshots';

export function snapshotsDirOf(runRoot: string): string {
  return path.join(runRoot, SNAPSHOT_DIR);
}

/** The run directory's entry that holds the snapshots, which no task workspace is. */
export function isSnapshotsEntry(name: string): boolean {
  return name === SNAPSHOT_DIR;
}

export function snapshotOf(runRoot: string, repoPath: string): string {
  return path.join(snapshotsDirOf(runRoot), repoPath);
}

/**
 * Check `commit` of the repo at `repoRoot` out at `dir`, read-only, unless a
 * snapshot is there already. `git` runs git in a directory and throws on a
 * failure, which leaves nothing at `dir`.
 */
export async function takeSnapshot(git: (cwd: string, args: string[]) => Promise<string>, repoRoot: string, commit: string, dir: string): Promise<void> {
  // The index is written last by the checkout and the top directory sealed last, so either missing means a take a crash cut short.
  if (fs.existsSync(path.join(dir, '.git', 'index'))) {
    if (fs.statSync(dir).mode & 0o222) setWritable(dir, false);
    return;
  }
  removeTree(dir);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const common = (await git(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    await git(dir, [...NO_HOOKS, 'init', '-q']);
    fs.writeFileSync(path.join(dir, '.git', 'objects', 'info', 'alternates'), `${path.join(common, 'objects')}\n`);
    await git(dir, [...NO_HOOKS, 'checkout', '-q', '--detach', commit]);
    for (const name of fs.readdirSync(dir)) if (name !== '.git') setWritable(path.join(dir, name), false);
    // Sealing the files changed their ctime, and a read-only `.git` could never
    // save the index git refreshes for it: every `git status` there, the one
    // `snapshotWritten` makes among them, would hash the whole tree again.
    await git(dir, [...NO_HOOKS, 'update-index', '-q', '--refresh']).catch(() => undefined);
    setWritable(dir, false);
  } catch (err) {
    removeTree(dir);
    throw err;
  }
}

/**
 * Whether the snapshot at `dir` no longer holds `commit` as taken: a file
 * written, added or removed, or its HEAD moved. Its modes deny a write, but
 * the runner owns the files and can give the write bit back (`chmod u+w`), so
 * what is in it is checked, not trusted. A snapshot not there, or one a crash
 * cut short, is not: taking it again is `takeSnapshot`'s. One git cannot read
 * is, as it can no longer be relied on.
 */
export async function snapshotWritten(git: (cwd: string, args: string[]) => Promise<string>, dir: string, commit: string): Promise<boolean> {
  if (!fs.existsSync(path.join(dir, '.git', 'index'))) return false;
  // A runner that can lift the modes can also write `.git`, so what git is
  // told there is not trusted either: its repository, work tree and every
  // setting that has `status` skip a file are named here, over its config.
  const asTaken = [
    '--no-replace-objects', `--git-dir=${path.join(dir, '.git')}`, `--work-tree=${dir}`,
    '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.trustctime=true', '-c', 'core.checkStat=default',
  ];
  try {
    if ((await git(dir, [...asTaken, 'rev-parse', '--verify', '-q', 'HEAD'])).trim() !== commit) return true;
    // A checkout flags no entry, so any skip-worktree (`S`) or assume-unchanged (lower case) one hides a write from `status`.
    if ((await git(dir, [...asTaken, 'ls-files', '-v'])).split('\n').some((line) => line !== '' && !line.startsWith('H '))) return true;
    // Ignored files too: a fresh checkout has none, so any is a write.
    return (await git(dir, [...asTaken, 'status', '--porcelain', '--ignored', '--untracked-files=all'])).trim() !== '';
  } catch {
    return true;
  }
}

/** One snapshot goes, for `takeSnapshot` to take it again. */
export function dropSnapshot(dir: string): void {
  removeTree(dir);
}

/**
 * Every snapshot of the run goes, write permission given back first: a
 * directory without it keeps what is in it. `clear` clears what else would
 * stop the removal (macOS immutable flags), and `remove` removes a tree, as
 * the caller removes a task workspace.
 */
export async function removeSnapshots(runRoot: string, clear: (dir: string) => void, remove: (dir: string) => Promise<void>): Promise<void> {
  const dir = snapshotsDirOf(runRoot);
  if (!fs.existsSync(dir)) return;
  clear(dir);
  setWritable(dir, true);
  await remove(dir);
}

function removeTree(dir: string): void {
  if (!fs.existsSync(dir)) return;
  setWritable(dir, true);
  fs.rmSync(dir, { recursive: true, force: true });
}

/** Owner, group and other write bits off, or the owner's back on; links are neither followed nor changed, nor a mode already so. */
function setWritable(target: string, writable: boolean): void {
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) return;
  const mode = writable ? stat.mode | 0o200 : stat.mode & ~0o222;
  // A chmod changes a file's ctime even to the mode it has, which `git status` takes for a change to hash again.
  const chmod = (): void => { if (mode !== stat.mode) fs.chmodSync(target, mode); };
  // A directory is opened up before its entries are reached and closed after them.
  if (writable || !stat.isDirectory()) chmod();
  if (stat.isDirectory()) for (const name of fs.readdirSync(target)) setWritable(path.join(target, name), writable);
  if (!writable && stat.isDirectory()) chmod();
}
