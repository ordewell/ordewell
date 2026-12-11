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
    setWritable(dir, false);
  } catch (err) {
    removeTree(dir);
    throw err;
  }
}

/** Every snapshot of the run goes, write permission given back first: a directory without it keeps what is in it. */
export function removeSnapshots(runRoot: string): void {
  removeTree(snapshotsDirOf(runRoot));
}

function removeTree(dir: string): void {
  if (!fs.existsSync(dir)) return;
  setWritable(dir, true);
  fs.rmSync(dir, { recursive: true, force: true });
}

/** Owner, group and other write bits off, or the owner's back on; links are neither followed nor changed. */
function setWritable(target: string, writable: boolean): void {
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) return;
  const chmod = (): void => fs.chmodSync(target, writable ? stat.mode | 0o200 : stat.mode & ~0o222);
  // A directory is opened up before its entries are reached and closed after them.
  if (writable || !stat.isDirectory()) chmod();
  if (stat.isDirectory()) for (const name of fs.readdirSync(target)) setWritable(path.join(target, name), writable);
  if (!writable && stat.isDirectory()) chmod();
}
