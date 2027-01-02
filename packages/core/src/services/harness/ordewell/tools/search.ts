import { execFile } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { envValue } from '../../../../utils/shellPath';
import { hasGitEntry } from '../../../repoGroup';
import { globMatcher, globReadings } from '../../../ripgrepArgs';
import { worktreeOwnerOf } from '../../../stateRoot';
import { realish } from './paths';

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

/** Runs a search program without a shell, so a pattern is never parsed as a command (the reason ripgrepArgs.ts returns arrays). */
export function runSearch(
  file: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; timeout?: number },
): Promise<ExecResult> {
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
 * `--no-require-git` where a `.gitignore` would mean nothing to rg without it:
 * in a folder that is no git checkout. In a checkout the flag makes rg read on
 * past the repository's root, and above a task's worktree that is
 * `.ordewell/.gitignore`, which ignores every file there is. A repo group's
 * workspace is no checkout, but lies below that file too.
 */
function requireGitArgs(from: string, worktree: string): string[] {
  const top = realish(worktree);
  for (let dir = from; ; dir = path.dirname(dir)) {
    if (hasGitEntry(dir)) return [];
    if (path.relative(top, dir) === '' && worktreeOwnerOf(top) !== null) return [];
    if (path.dirname(dir) === dir) return ['--no-require-git'];
  }
}

/** Whether a part of a glob between two `/` can be read alone: no brace or set runs on past it. */
function readsAlone(part: string): boolean {
  return !/[:\\]|\{[^}]*\{/.test(part) && part.split('{').length === part.split('}').length && part.split('[').length === part.split(']').length;
}

const MAX_PRUNED = 500;

/**
 * Globs that leave out the folders `folders`, a glob's parts before the file
 * name, cannot lead into, so that `src/**\/*.ts` does not walk what lies beside
 * `src`. Only a saving: a folder whose name a glob could misread stays in, and
 * `wanted` drops what was found there.
 */
function pruneArgs(root: string, folders: string[]): string[] {
  const args: string[] = [];
  let below = '';
  for (const part of folders) {
    if (part === '' || part === '.' || part === '..' || part.includes('**')) break;
    const leads = globMatcher(part);
    try {
      for (const entry of readdirSync(path.join(root, below), { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[\w.@+-]+$/.test(entry.name) || leads(entry.name)) continue;
        args.push('--glob', `!/${below}${entry.name}`);
        if (args.length >= 2 * MAX_PRUNED) return args;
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
export function ripgrepScope(target: { root: string; anchor: string }, worktree: string, glob?: string): RipgrepScope {
  // `--hidden` shows a linked worktree's `.git`, a file that the exclusions, which are folders, leave in.
  const args = ['--hidden', ...requireGitArgs(target.anchor, worktree), '--glob', '!**/.git'];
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
