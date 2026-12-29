import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { NO_HOOKS } from './gitExec';

/**
 * A run's read-only snapshots of its repo group (ADR-0014): one checkout per
 * repo of the run's start, which a change task reads in place of each repo it
 * does not declare, and one of a later integration tip for a task that
 * depends on one that landed in that repo. A snapshot is its own repository, `git init` with
 * alternates onto the repo's objects and its start checked out detached, so
 * every read command a task runs answers (log, show, ls-tree, cat-file,
 * rev-parse, diff, status) and nothing it writes reaches the user's repo: it
 * names no ref or remote of theirs, and its files, directories and `.git` are
 * read-only. The evidence for the shape is in
 * `__tests__/GitWorktreeIsolation.snapshots.e2e.test.ts`.
 */

/** Under the run's directory, beside its task workspaces: outside every repo and every runner's working directory. */
const SNAPSHOT_DIR = 'snapshots';

/**
 * Checked out as the commit's blobs are, byte for byte: no filter, line-ending
 * or encoding conversion, so what a file holds is what its blob id names and
 * `snapshotWritten` can hash it as `git hash-object --no-filters` does. In
 * `.git/info/attributes`, which wins over the tree's own.
 */
const RAW_CHECKOUT = '* -text -filter -ident -working-tree-encoding\n';

/** Files hashed at once by `snapshotWritten`. */
const HASH_CONCURRENCY = 8;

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
 * The snapshot of a repo at a later commit of the run's integration branch,
 * which a task reads once a task it depends on landed there (D20): one per
 * repo and commit, beside the run's start, so every other task's reading
 * stays as it was. No repo's name ends in `@` and a commit id.
 */
export function snapshotAtOf(runRoot: string, repoPath: string, commit: string): string {
  return path.join(snapshotsDirOf(runRoot), `${repoPath}@${commit}`);
}

/**
 * Check `commit` of the repo at `repoRoot` out at `dir`, read-only, and
 * return what its `.git` holds, the digest `snapshotWritten` holds it to.
 * The caller keeps that digest where no task is handed a path (the run's
 * record), never beside the snapshot, where a task that wrote `.git` could
 * write the digest to match. `taken` is the digest of the snapshot already at
 * `dir`, which `snapshotWritten` has just found unwritten: it is kept, not
 * taken again. Without one, whatever is at `dir` goes first. `git` runs git in
 * a directory and throws on a failure, which leaves nothing at `dir`.
 */
export async function takeSnapshot(git: (cwd: string, args: string[]) => Promise<string>, repoRoot: string, commit: string, dir: string, taken?: string): Promise<string> {
  if (taken !== undefined && fs.existsSync(path.join(dir, '.git', 'index'))) {
    if (fs.statSync(dir).mode & 0o222) setWritable(dir, false);
    return taken;
  }
  dropSnapshot(dir);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const common = (await git(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    // As the repository whose objects it borrows, whatever the user's git makes new ones: a git that knows no such setting has one format.
    await git(dir, [...NO_HOOKS, '-c', `init.defaultObjectFormat=${commit.length === 64 ? 'sha256' : 'sha1'}`, 'init', '-q']);
    fs.writeFileSync(path.join(dir, '.git', 'objects', 'info', 'alternates'), `${path.join(common, 'objects')}\n`);
    fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'info', 'attributes'), RAW_CHECKOUT);
    await git(dir, [...NO_HOOKS, 'checkout', '-q', '--detach', commit]);
    for (const name of fs.readdirSync(dir)) if (name !== '.git') setWritable(path.join(dir, name), false);
    // Sealing the files changed their ctime, and a read-only `.git` could never
    // save the index git refreshes for it: every `git status` there would hash
    // the whole tree again.
    await git(dir, [...NO_HOOKS, 'update-index', '-q', '--refresh']).catch(() => undefined);
    setWritable(dir, false);
    return await gitDirDigest(path.join(dir, '.git'));
  } catch (err) {
    dropSnapshot(dir);
    throw err;
  }
}

/**
 * Whether the snapshot at `dir` no longer holds `commit` as taken: a file
 * written, added or removed, a mode changed, or anything in its `.git`. Its
 * modes deny a write, but the runner owns the files and can lift them, and
 * once it can write `.git` it can have git report whatever it likes (an index
 * flag, forged stat data, a filter or attribute, a work tree elsewhere). So
 * nothing git or the index says is trusted: `.git` must be byte for byte what
 * was recorded when it was taken, its index aside, whose entries must be the
 * commit's tree's, and every file in the tree, found by a plain walk, must
 * hash to the blob the commit's tree names for it, with its mode.
 * `taken` is the digest `takeSnapshot` returned for it, from the caller's
 * record, which no task can reach: undefined when the caller holds none.
 * Nothing at `dir` and no digest is a snapshot never taken, not written. Any
 * other pairing is written, as it can no longer be relied on: a snapshot the
 * caller took that is gone, or one there that it holds no digest for (a take
 * a crash cut short, which no task was given, or one from before digests were
 * kept). So is one that cannot be checked.
 */
export async function snapshotWritten(git: (cwd: string, args: string[]) => Promise<string>, dir: string, commit: string, taken: string | undefined): Promise<boolean> {
  const there = fs.lstatSync(dir, { throwIfNoEntry: false }) !== undefined;
  if (taken === undefined || !there) return there || taken !== undefined;
  const gitDir = path.join(dir, '.git');
  // Its repository, work tree and every setting that has `status` skip a file
  // are named here, over its config, and `status` saves no index it refreshed.
  const asTaken = [
    '--no-replace-objects', '--no-optional-locks', `--git-dir=${gitDir}`, `--work-tree=${dir}`,
    '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.trustctime=true', '-c', 'core.checkStat=default',
  ];
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) return true;
    // HEAD, refs, config, info (attributes included), hooks, objects: all as taken, or the git run below could be told anything.
    if (taken !== await gitDirDigest(gitDir)) return true;
    if ((await git(dir, [...asTaken, 'rev-parse', '--verify', '-q', 'HEAD'])).trim() !== commit) return true;
    // A checkout flags no entry, so any skip-worktree (`S`) or assume-unchanged (lower case) one hides a write from `status`.
    if ((await git(dir, [...asTaken, 'ls-files', '-v'])).split('\n').some((line) => line !== '' && !line.startsWith('H '))) return true;
    const tree = await git(dir, [...asTaken, 'ls-tree', '-r', '-z', '--full-tree', commit]);
    // The index, git's cache that a reader's git may save again, is held to what it lists, not to its bytes: the tree's own entries, unmerged none.
    if (indexEntriesDiffer(await git(dir, [...asTaken, 'ls-files', '-s', '-z']), tree)) return true;
    // Ignored files too: a fresh checkout has none, so any is a write.
    if ((await git(dir, [...asTaken, 'status', '--porcelain', '--ignored', '--untracked-files=all'])).trim() !== '') return true;
    return await treeDiffers(dir, tree, commit.length === 64 ? 'sha256' : 'sha1', fileModeKept(gitDir));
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

interface TreeEntry { mode: string; oid: string; path: string }

/** Whether the index (`ls-files -s -z`) lists other than the tree (`ls-tree -r -z`): another path, mode or blob, or a stage but 0. */
function indexEntriesDiffer(index: string, tree: string): boolean {
  const listed = (records: string, entry: (fields: string[]) => string): Set<string> => new Set(records.split('\0').filter(Boolean).map((record) => {
    const tab = record.indexOf('\t');
    return `${entry(record.slice(0, tab).split(' '))}\t${record.slice(tab + 1)}`;
  }));
  const inTree = listed(tree, ([mode, , oid]) => `${mode} ${oid} 0`);
  const inIndex = listed(index, ([mode, oid, stage]) => `${mode} ${oid} ${stage}`);
  return inIndex.size !== inTree.size || [...inIndex].some((entry) => !inTree.has(entry));
}

/**
 * Whether the files under `dir`, its `.git` aside, differ from `tree`
 * (`ls-tree -r -z` of the commit): one more or one fewer, of another kind, an
 * executable bit other than its mode's (where the snapshot's file system keeps
 * one), or content whose blob id is not the one named. A submodule is the
 * empty directory a checkout leaves for it.
 */
async function treeDiffers(dir: string, tree: string, algorithm: 'sha1' | 'sha256', execBits: boolean): Promise<boolean> {
  const expected = new Map<string, TreeEntry>();
  const parents = new Set<string>();
  for (const record of tree.split('\0')) {
    if (record === '') continue;
    const tab = record.indexOf('\t');
    const [mode, , oid] = record.slice(0, tab).split(' ');
    const entry = { mode, oid, path: record.slice(tab + 1) };
    expected.set(keyOf(entry.path), entry);
    for (let at = entry.path.lastIndexOf('/'); at > 0; at = entry.path.lastIndexOf('/', at - 1)) parents.add(keyOf(entry.path.slice(0, at)));
  }
  const files: { entry: TreeEntry; full: string; kind: 'file' | 'link' }[] = [];
  const pending = [''];
  let seen = 0;
  while (pending.length) {
    const rel = pending.pop()!;
    for (const dirent of await fs.promises.readdir(path.join(dir, rel), { withFileTypes: true })) {
      if (rel === '' && dirent.name === '.git') continue;
      const name = rel === '' ? dirent.name : `${rel}/${dirent.name}`;
      const key = keyOf(name);
      const entry = expected.get(key);
      if (dirent.isDirectory()) {
        if (entry?.mode === '160000') seen++;
        else if (!parents.has(key)) return true;
        // A submodule's directory is walked too: anything in it is in no tree entry.
        pending.push(name);
      } else if (!entry || entry.mode === '160000') {
        return true;
      } else if (dirent.isFile() || dirent.isSymbolicLink()) {
        seen++;
        files.push({ entry, full: path.join(dir, name), kind: dirent.isFile() ? 'file' : 'link' });
      } else {
        return true;
      }
    }
  }
  if (seen !== expected.size) return true;
  let differs = false;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (!differs && next < files.length) {
      const { entry, full, kind } = files[next++];
      if (!(await fileMatches(entry, full, kind, algorithm, execBits))) differs = true;
    }
  };
  await Promise.all(Array.from({ length: HASH_CONCURRENCY }, worker));
  return differs;
}

/** A file against its tree entry. A symlink checked out where links are not kept is a file that holds its target, as git leaves it. */
async function fileMatches(entry: TreeEntry, full: string, kind: 'file' | 'link', algorithm: 'sha1' | 'sha256', execBits: boolean): Promise<boolean> {
  if (kind === 'link') return entry.mode === '120000' && blobId(algorithm, Buffer.from(await fs.promises.readlink(full, { encoding: 'buffer' }))) === entry.oid;
  if (entry.mode !== '100644' && entry.mode !== '100755' && entry.mode !== '120000') return false;
  // Opened without following a link one swapped in since the walk, and read from the handle, so what is hashed is the file the mode is read from.
  const handle = await fs.promises.open(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return false;
    if (execBits && entry.mode !== '120000' && ((stat.mode & 0o100) !== 0) !== (entry.mode === '100755')) return false;
    const hash = crypto.createHash(algorithm).update(`blob ${stat.size}\0`);
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let size = 0;
    for (let read; (read = (await handle.read(chunk, 0, chunk.length, null)).bytesRead) > 0; size += read) hash.update(chunk.subarray(0, read));
    return size === stat.size && hash.digest('hex') === entry.oid;
  } finally {
    await handle.close();
  }
}

/** What `git hash-object --no-filters` names this content. */
function blobId(algorithm: 'sha1' | 'sha256', content: Buffer): string {
  return crypto.createHash(algorithm).update(`blob ${content.length}\0`).update(content).digest('hex');
}

/** A path as the file system names it: macOS may hand back a name decomposed that the tree has composed. */
function keyOf(name: string): string {
  return process.platform === 'darwin' ? name.normalize('NFC') : name;
}

/** Whether the snapshot's file system keeps the executable bit: `git init` found out, and wrote it in the config the digest holds as taken. */
function fileModeKept(gitDir: string): boolean {
  return process.platform !== 'win32' && !/^\s*filemode\s*=\s*false\s*$/im.test(fs.readFileSync(path.join(gitDir, 'config'), 'utf8'));
}

/**
 * Everything in a `.git` but its index, as one digest: each entry's path and
 * kind, a file's content and executable bit, a link's target. Write bits are
 * left out: the seal sets them, and lifting one writes nothing.
 */
async function gitDirDigest(gitDir: string): Promise<string> {
  const lines: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    const names = (await fs.promises.readdir(path.join(gitDir, rel))).sort();
    for (const name of names) {
      if (rel === '' && name === 'index') continue;
      const entry = rel === '' ? name : `${rel}/${name}`;
      const full = path.join(gitDir, entry);
      const stat = await fs.promises.lstat(full);
      if (stat.isDirectory()) {
        lines.push(`d ${entry}`);
        await walk(entry);
      } else if (stat.isSymbolicLink()) {
        lines.push(`l ${entry} ${await fs.promises.readlink(full)}`);
      } else if (stat.isFile()) {
        const content = crypto.createHash('sha256').update(await fs.promises.readFile(full)).digest('hex');
        lines.push(`f ${entry} ${stat.mode & 0o111 ? 'x' : '-'} ${content}`);
      } else {
        lines.push(`o ${entry}`);
      }
    }
  };
  await walk('');
  return crypto.createHash('sha256').update(lines.join('\0')).digest('hex');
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
