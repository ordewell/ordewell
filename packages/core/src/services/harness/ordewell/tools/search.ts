import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SEARCH_EXCLUSIONS } from '../../../../interfaces/IFileSystem';
import { envValue } from '../../../../utils/shellPath';
import { NO_HOOKS, NO_REPO_COMMANDS } from '../../../gitExec';
import { hasGitEntry } from '../../../repoGroup';
import { globMatcher, globReadings, rgGlobs } from '../../../ripgrepArgs';
import { worktreeOwnerOf } from '../../../stateRoot';
import { isInside, realish } from './paths';

export interface ExecResult {
  stdout: string;
  stderr: string;
  /** Null when the program could not be started (not installed). */
  code: number | null;
  /** The program was killed at the time limit, rather than exiting on its own. */
  timedOut: boolean;
}

const SEARCH_TIMEOUT_MS = 30_000;
const MAX_SEARCH_BYTES = 32 * 1024 * 1024;

interface SearchOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  timeout?: number;
  /** The rows to hold. The others are dropped as they arrive, so that they cannot fill the buffer and cut off the ones asked for. */
  keep?: (row: string) => boolean;
}

/** Runs a search program without a shell, so a pattern is never parsed as a command (the reason ripgrepArgs.ts returns arrays). */
export function runSearch(file: string, args: string[], opts: SearchOptions): Promise<ExecResult> {
  if (opts.keep) return runKept(file, args, opts, opts.keep);
  return new Promise((resolve) => {
    // Node throws some spawn errnos (a cwd that is a file) instead of calling back; one tool call must not take the loop down.
    try {
      execFile(file, args, { cwd: opts.cwd, env: opts.env, timeout: opts.timeout ?? SEARCH_TIMEOUT_MS, maxBuffer: MAX_SEARCH_BYTES, encoding: 'utf8', signal: opts.signal, windowsHide: true }, (err, stdout, stderr) => {
        const errno = err as (NodeJS.ErrnoException & { code?: unknown }) | null;
        if (errno && (errno.code === 'ENOENT' || errno.code === 'EACCES')) return resolve({ stdout: '', stderr: errno.message, code: null, timedOut: false });
        const code = errno ? (typeof errno.code === 'number' ? errno.code : 1) : 0;
        // Only Node's own timeout sets `killed`; an abort and a stdout overflow do not.
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '', code, timedOut: err?.killed === true });
      });
    } catch (err) {
      resolve({ stdout: '', stderr: err instanceof Error ? err.message : String(err), code: null, timedOut: false });
    }
  });
}

function runKept(file: string, args: string[], opts: SearchOptions, keep: (row: string) => boolean): Promise<ExecResult> {
  return new Promise((resolve) => {
    const failed = (err: unknown) => resolve({ stdout: '', stderr: err instanceof Error ? err.message : String(err), code: null, timedOut: false });
    try {
      const child = spawn(file, args, { cwd: opts.cwd, env: opts.env, timeout: opts.timeout ?? SEARCH_TIMEOUT_MS, signal: opts.signal, windowsHide: true });
      let stdout = '';
      let stderr = '';
      let partial = '';
      const take = (row: string) => {
        if (stdout.length < MAX_SEARCH_BYTES && keep(row)) stdout += `${row}\n`;
      };
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        const rows = (partial + chunk).split('\n');
        partial = rows.pop() ?? '';
        if (partial.length > MAX_SEARCH_BYTES) partial = '';
        rows.forEach(take);
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        if (stderr.length < 64 * 1024) stderr += chunk;
      });
      // An abort is reported here too, and is not a program that could not be started.
      child.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT' || err.code === 'EACCES') failed(err);
      });
      child.on('close', (code) => {
        const timedOut = child.killed && !opts.signal.aborted;
        if (!timedOut && partial) take(partial);
        resolve({ stdout, stderr, code: code ?? 1, timedOut });
      });
    } catch (err) {
      failed(err);
    }
  });
}

const rgProbes = new Map<string, Promise<boolean>>();

/** Whether `rg` runs under this PATH. The answer is kept per PATH: installing ripgrep mid-run is rare, and each call would otherwise pay a spawn. */
export function hasRipgrep(env: NodeJS.ProcessEnv, cwd: string): Promise<boolean> {
  const key = envValue(env, 'PATH') ?? '';
  let probe = rgProbes.get(key);
  if (!probe) {
    probe = runSearch('rg', ['--version'], { cwd, env, signal: new AbortController().signal }).then((r) => r.code === 0);
    rgProbes.set(key, probe);
  }
  return probe;
}

/**
 * The search path and a directory to anchor it in. ripgrep resolves a `--glob`
 * containing `/` against its cwd, not the search path, and a cwd that is a file
 * is rejected, so a file is anchored at its parent. The root is realpath'd
 * because ripgrep matches an anchored glob against the path as written
 * (ripgrepArgs.ts, VsCodeFileSystem.searchTarget).
 */
export async function searchTarget(abs: string): Promise<{ root: string; anchor: string }> {
  const root = await realpath(abs);
  return { root, anchor: (await stat(root)).isDirectory() ? root : path.dirname(root) };
}

/**
 * What grep and find are told to search. They leave a folder out by its name
 * even where it is the one they start at, and a project may itself be called
 * `build`; `/.` is the same folder without the name. Git's and Ordewell's own
 * folders stay out.
 */
export function startOf({ root, anchor }: { root: string; anchor: string }): string {
  const name = path.basename(root);
  return root === anchor && SEARCH_EXCLUSIONS.includes(name) && name !== '.git' && name !== '.ordewell' ? `${root}/.` : root;
}

/**
 * The checkout at or above `dir`. None above a task's own workspace: what lies
 * there is `.ordewell/.gitignore`, which hides the worktree from the user's
 * checkout, not its files from the task.
 */
function repositoryOf(dir: string, worktree: string): string | null {
  for (; ; dir = path.dirname(dir)) {
    if (hasGitEntry(dir)) return dir;
    if (path.dirname(dir) === dir || (path.relative(worktree, dir) === '' && worktreeOwnerOf(worktree) !== null)) return null;
  }
}

/**
 * `--no-require-git` where a `.gitignore` would mean nothing to rg without it:
 * in a folder that is no git checkout. In a checkout the flag makes rg read on
 * past the repository's root, and above a task's worktree that is
 * `.ordewell/.gitignore`, which ignores every file there is. A repo group's
 * workspace is no checkout, but lies below that file too.
 */
function requireGitArgs(from: string, worktree: string): string[] {
  const top = realish(worktree);
  if (repositoryOf(from, top) !== null) return [];
  return worktreeOwnerOf(top) !== null && isInside(top, from) ? [] : ['--no-require-git'];
}

/** The topmost folder with a `.gitignore` from `dir` up to `worktree`, or to the file system's root for a folder outside it. */
function rulesAbove(dir: string, worktree: string): string | null {
  let found: string | null = null;
  for (; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.gitignore'))) found = dir;
    if (path.dirname(dir) === dir || path.relative(worktree, dir) === '') return found;
  }
}

/** The paths git prints as ignored among `files`, which are relative to `folder`. Git reads no `.gitignore` outside a repository, so a folder in none is given an empty one for the question. */
async function ignoredIn(folder: string, repository: boolean, files: string[], env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string[]> {
  if (repository) return checkIgnore(folder, [], files, env, signal);
  let empty: string | undefined;
  try {
    empty = await mkdtemp(path.join(tmpdir(), 'ordewell-ignore-'));
    await Promise.all([mkdir(path.join(empty, 'objects')), mkdir(path.join(empty, 'refs')), writeFile(path.join(empty, 'HEAD'), 'ref: refs/heads/main\n')]);
    return await checkIgnore(folder, [`--git-dir=${empty}`, `--work-tree=${folder}`], files, env, signal);
  } catch {
    return [];
  } finally {
    if (empty) await rm(empty, { recursive: true, force: true }).catch(() => {});
  }
}

function checkIgnore(cwd: string, place: string[], files: string[], env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string[]> {
  return new Promise((resolve) => {
    try {
      // The checkout's own config may name an fsmonitor command, which would run outside the task's sandbox.
      const child = execFile('git', [...NO_HOOKS, ...NO_REPO_COMMANDS, ...place, 'check-ignore', '-z', '--stdin'], { cwd, env, signal, maxBuffer: MAX_SEARCH_BYTES, encoding: 'utf8', windowsHide: true }, (_err, stdout) => {
        resolve(stdout.split('\0').filter(Boolean));
      });
      // git may be gone before it has read every path.
      child.stdin?.on('error', () => {});
      child.stdin?.end(files.map((file) => `${file}\0`).join(''));
    } catch {
      resolve([]);
    }
  });
}

/**
 * Which of `files` git ignores, each by the repository it is in or, in none,
 * by the `.gitignore` files above it, for the programs that stand in for rg and
 * read none. A folder is named with a `/` at its end, and answered without.
 */
export async function gitIgnored(files: string[], worktree: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<Set<string>> {
  const top = realish(worktree);
  const places = new Map<string, { folder: string | null; repository: boolean }>();
  const inside = new Map<string, { repository: boolean; listed: string[] }>();
  for (const file of files) {
    const dir = path.dirname(file);
    let place = places.get(dir);
    if (!place) {
      const repo = repositoryOf(dir, top);
      places.set(dir, place = { folder: repo ?? rulesAbove(dir, top), repository: repo !== null });
    }
    const { folder, repository } = place;
    if (folder === null) continue;
    let asked = inside.get(folder);
    if (!asked) inside.set(folder, asked = { repository, listed: [] });
    asked.listed.push(`${withinSearch(folder, file)}${file.endsWith('/') ? '/' : ''}`);
  }
  const ignored = new Set<string>();
  for (const [folder, { repository, listed }] of inside) {
    for (const file of await ignoredIn(folder, repository, listed, env, signal)) ignored.add(path.resolve(folder, file));
  }
  return ignored;
}

/** Whether a part of a glob between two `/` can be read alone: no brace or set runs on past it. */
function readsAlone(part: string): boolean {
  return !/[:\\]|\{[^}]*\{/.test(part) && part.split('{').length === part.split('}').length && part.split('[').length === part.split(']').length;
}

/** Room for the globs that prune, well inside the 32 767 characters of a Windows command line. */
const PRUNE_ROOM = 16_000;

/**
 * Globs that leave out the folders `folders`, a glob's parts before the file
 * name, cannot lead into, so that `src/**\/*.ts` does not walk what lies beside
 * `src`. Only a saving: a folder whose name a glob could misread stays in, and
 * `wanted` drops what was found there.
 */
function pruneArgs(root: string, folders: string[]): string[] {
  const args: string[] = [];
  let room = PRUNE_ROOM;
  let below = '';
  for (const part of folders) {
    if (part === '' || part === '.' || part === '..' || part.includes('**')) break;
    const leads = globMatcher(part);
    try {
      for (const entry of readdirSync(path.join(root, below), { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[\w.@+-]+$/.test(entry.name) || leads(entry.name)) continue;
        const prune = `!/${below}${entry.name}`;
        room -= '--glob '.length + prune.length + 1;
        if (room < 0) return args;
        args.push('--glob', prune);
      }
    } catch {
      break; // No such folder: nothing below it to leave out.
    }
    if (!/^[\w.@+-]+$/.test(part)) break;
    below += `${part}/`;
  }
  return args;
}

export interface RipgrepScope {
  args: string[];
  /** The glob to build rg's own arguments with: only one that leaves files out. */
  glob?: string;
  /** Whether a file rg printed, relative to the folder searched, is one the glob asks for; absent when each is. */
  wanted?: (file: string) => boolean;
}

/**
 * How rg searches `target` as the tools promise: dotfiles are code, and what
 * `.gitignore` hides stays hidden. rg's `--glob` lists an ignored file that it
 * matches, and with `**\/*` whole ignored folders, so `glob` narrows by rg's
 * file types, which do not, and by path afterwards.
 */
export function ripgrepScope(target: { root: string; anchor: string }, worktree: string, glob?: string, { hidden = true } = {}): RipgrepScope {
  // `--hidden` shows a linked worktree's `.git`, a file that the exclusions, which are folders, leave in.
  const args = [...(hidden ? ['--hidden'] : []), ...requireGitArgs(target.anchor, worktree), '--glob', '!**/.git'];
  if (glob === undefined || glob.startsWith('!')) return { args, glob };
  // rg searches a file it is given by name whatever the glob says.
  if (target.root !== target.anchor) return { args };
  const folders = glob.replace(/^(?:\/|(?:\.\/)+)/, '').split('/');
  const name = folders.pop() ?? '';
  if (name === '' || ![...folders, name].every(readsAlone)) return { args, wanted: globMatcher(glob) };
  for (const reading of globReadings(name)) args.push('--type-add', `ordewell:${reading}`);
  args.push('--type', 'ordewell', ...pruneArgs(target.root, folders));
  const anywhere = glob === name || glob === `**/${name}`;
  return { args, ...(anywhere ? {} : { wanted: globMatcher(glob) }) };
}

/** What rg says of a glob it cannot read: `wanted` reads any, and would answer such a one with nothing. */
export async function globRefusal(scope: RipgrepScope, glob: string | undefined, opts: SearchOptions): Promise<string | null> {
  if (!scope.wanted || glob === undefined || !/[{}\\]/.test(glob)) return null;
  const read = await runSearch('rg', ['--no-config', '--files', '--max-depth', '0', ...rgGlobs(glob).flatMap((g) => ['--glob', g]), '--', '.'], opts);
  return read.code === 2 ? read.stderr.trim() : null;
}

/** `file` as `wanted` takes it: relative to the folder searched, with `/`. */
export function withinSearch(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/');
}
