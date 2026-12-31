import { execFile } from 'child_process';
import { promisify } from 'util';
import { withPath } from '../utils/shellPath';

export type GitExecFn = (
  file: string,
  args: string[],
  opts: { cwd?: string; env: NodeJS.ProcessEnv; input?: string },
) => Promise<{ stdout: string; stderr: string }>;

export interface GitResult { ok: boolean; stdout: string; stderr: string; code?: string | number }

/** What every git call goes through: the process seam and the PATH it runs with. */
export interface GitInvoker {
  exec: GitExecFn;
  resolvePath: () => Promise<string>;
}

const execFileAsync = promisify(execFile);

// Generous on purpose: `reviewDiff` returns the whole run's diff in one buffer.
export const MAX_BUFFER = 64 * 1024 * 1024;

// Landings wait on each other, so one git call that never returns — a commit
// hook waiting on input, a GPG pinentry nobody will see — would stall every
// landing after it. Generous, since a commit hook may run a whole test suite.
const GIT_TIMEOUT_MS = 10 * 60 * 1000;

export function execFileWithTimeout(timeoutMs: number): GitExecFn {
  return async (file, args, opts) => {
    try {
      const running = execFileAsync(file, args, {
        cwd: opts.cwd,
        env: opts.env,
        maxBuffer: MAX_BUFFER,
        timeout: timeoutMs,
        // The signal reaches git itself, not a hook it runs. SIGTERM lets git
        // remove index.lock and ref locks on the way out; SIGKILL would leave
        // them behind and wedge the user's own checkout.
        killSignal: 'SIGTERM',
        windowsHide: true,
      });
      if (opts.input !== undefined) {
        // A git that dies before reading says so by how it exits; the write's own EPIPE would only crash us.
        running.child.stdin?.on('error', () => undefined);
        running.child.stdin?.end(opts.input);
      }
      const { stdout, stderr } = await running;
      return { stdout: String(stdout), stderr: String(stderr) };
    } catch (err) {
      if (!timedOut(err)) throw err;
      const stderr = String(err.stderr ?? '').trim();
      throw Object.assign(err, {
        code: 'ETIMEDOUT',
        stderr: [`timed out after ${describeDuration(timeoutMs)}`, stderr].filter(Boolean).join('\n'),
      });
    }
  };
}

export const defaultExecFile: GitExecFn = execFileWithTimeout(GIT_TIMEOUT_MS);

/** What keeps a repository's hooks from running: no name of one can be missed, and git hands it to every git it runs. */
export const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];

/** `exec` for work a repository's hooks must not run over, whichever hook git would fire and however it gets there. */
export const withoutHooks = (exec: GitExecFn): GitExecFn => (file, args, opts) => exec(file, [...NO_HOOKS, ...args], opts);

/**
 * What else a repository's own config could have git run for Ordewell: an
 * fsmonitor command on any look at the index, and, with `submodule.recurse`,
 * a checkout in every submodule under that submodule's own config.
 */
export const NO_REPO_COMMANDS = ['-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false'];

/**
 * For a merge whose conflicts Ordewell reports. With `rerere.autoUpdate`, git
 * stages a resolution it remembers and still stops, so nothing is left unmerged
 * and the conflict would read as a failure; `apply --3way` even fails over the
 * index lock it holds itself.
 */
export const CONFLICTS_STAY = ['-c', 'rerere.autoUpdate=false'];

/**
 * How Ordewell's own branches are merged into each other, by Ordewell and by
 * a runner it asks to: as git merges out of the box, over settings a person
 * keeps for their own branches. `merge.ff=only` refuses the merge once both
 * sides moved, `merge.verifySignatures` refuses every commit a runner did not
 * sign, `merge.log` writes the internal branch names into history, and
 * `rerere.autoUpdate` stages a conflict away. A later `--no-ff` wins.
 */
export const OWN_MERGE = ['--ff', '--no-log', '--no-verify-signatures', '--no-rerere-autoupdate'];

const FILTER_KEYS = '^filter\\..*\\.(clean|smudge|process|required)$';

/**
 * `-c` options emptying the filter drivers git's config names at `cwd`: every
 * one with `all`, or with `repository` only those the repository's own config
 * names (its `.git/config`, a worktree's and what they include), which came
 * with the folder. The user's own, such as Git LFS's, then still check a file
 * out as it is meant to be. A key a driver needs is emptied, and `required`
 * turned off, so git copies the bytes through.
 */
export async function filtersOff(invoker: GitInvoker, cwd: string, scope: 'all' | 'repository'): Promise<string[]> {
  const listed = await tryGit(invoker, cwd, [...NO_REPO_COMMANDS, 'config', '-z', ...(scope === 'repository' ? ['--show-scope'] : []), '--name-only', '--get-regexp', FILTER_KEYS]);
  if (!listed.ok && listed.code !== 1) throw new Error('Could not inspect git filter configuration.');
  const keys = listedKeys(listed.stdout, scope === 'repository');
  if (keys.some(unsafeKey)) throw new Error('A git filter driver is named with "=" or a control character, which Ordewell cannot turn off.');
  return [...new Set(keys)].flatMap((key) => ['-c', `${key}=${key.endsWith('.required') ? 'false' : ''}`]);
}

/**
 * The keys a `config -z --name-only --get-regexp` lists, each whole: a
 * driver's name can hold a tab, or another control character, and only a NUL
 * ends one. With `scoped` (its `--show-scope`), only those the repository's
 * own config names; output not in scope and key pairs is refused.
 */
function listedKeys(stdout: string, scoped: boolean): string[] {
  const fields = stdout.split('\0');
  if (fields.pop() !== '') throw new Error('Could not read git configuration keys.');
  if (!scoped) return fields;
  if (fields.length % 2 !== 0) throw new Error('Could not read git configuration keys.');
  const keys: string[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    if (fields[i] === 'local' || fields[i] === 'worktree') keys.push(fields[i + 1]);
  }
  return keys;
}

/**
 * A key no `-c` can be trusted to empty. Git splits a `-c` at its first `=`,
 * so `-c filter.x=y.clean=` would set `filter.x` and leave the driver named
 * `x=y` live. A name holding a control character is refused too, rather than
 * relied on to come through every reading of it whole.
 */
const unsafeKey = (key: string): boolean => /[=\p{Cc}]/u.test(key);

const MERGE_DRIVER_KEYS = '^merge\\..*\\.driver$';

/**
 * `-c` options emptying every merge driver the repository's own config
 * names at `cwd` (its `.git/config`, a worktree's and what they include),
 * for a trial merge nobody asked for. Git cannot run an empty driver, so a
 * file one would have merged reads as a conflict: work is kept, never judged
 * merged. The user's own drivers stay as they are.
 */
export async function mergeDriversOff(invoker: GitInvoker, cwd: string): Promise<string[]> {
  const listed = await tryGit(invoker, cwd, [...NO_REPO_COMMANDS, 'config', '-z', '--show-scope', '--name-only', '--get-regexp', MERGE_DRIVER_KEYS]);
  if (!listed.ok && listed.code !== 1) throw new Error('Could not inspect git merge driver configuration.');
  const keys = listedKeys(listed.stdout, true);
  // As with a filter: `-c merge.x=y.driver=` would set `merge.x` and leave the driver named `x=y` live.
  if (keys.some(unsafeKey)) throw new Error('A git merge driver is named with "=" or a control character, which Ordewell cannot turn off.');
  return [...new Set(keys)].flatMap((key) => ['-c', `${key}=`]);
}

/**
 * `env` with git config entries added where the command line's `-c` puts
 * them, `GIT_CONFIG_PARAMETERS`, which every git reads (`GIT_CONFIG_COUNT`
 * only from 2.31) and hands to every git it starts; the arguments stay as the
 * caller wrote them. Ordewell's own keys and values, which hold no quote.
 */
export function withGitConfig(env: NodeJS.ProcessEnv, entries: ReadonlyArray<readonly [string, string]>): NodeJS.ProcessEnv {
  const added = entries.map(([key, value]) => `'${key}=${value}'`).join(' ');
  return { ...env, GIT_CONFIG_PARAMETERS: [env.GIT_CONFIG_PARAMETERS, added].filter(Boolean).join(' ') };
}

/**
 * `diff` asked for a patch, or for counts and names beside one. The user's own
 * settings would otherwise shape it: `diff.noprefix` leaves out the `a/` and
 * `b/` that `git apply` strips, `color.diff=always`, an external diff tool or a
 * textconv driver writes what no `git apply` takes, `diff.context=0` leaves it
 * nothing to place a hunk by, and `diff.suppressBlankEmpty` drops the mark of a
 * blank context line. `diff.submodule` puts a log in the place of a moved
 * submodule's patch. Context and blank mark go as `-c`: there is no option for the
 * blank mark, and `--unified` would add a patch to a `--numstat`.
 */
export const plainDiff = (...options: string[]): string[] => [
  '-c', 'diff.context=3', '-c', 'diff.suppressBlankEmpty=false',
  'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--submodule=short', '--src-prefix=a/', '--dst-prefix=b/', ...options,
];

/** The subcommands that write the commits a landing makes, which run the user's commit hooks as the user's own commit would. */
const COMMIT_WRITERS = new Set(['commit', 'merge', 'revert', 'cherry-pick']);

/**
 * `exec` for Ordewell's own work in a repository: no fsmonitor and no
 * submodule recursion anywhere, and no hook but on a commit it writes. Its
 * branches, worktrees, resets and reads are bookkeeping, and a read-only run
 * makes no commit, so the repository's hooks run nothing for it.
 *
 * Its diffs name every change, by its path from the repository's top: with
 * `diff.ignoreSubmodules=all` a task's moved submodule read as no change and
 * was dropped, and `diff.relative` hides what is outside a workspace folder.
 * An option a call gives still wins, and `untracked` is what git does unset.
 */
export const asPlumbing = (exec: GitExecFn): GitExecFn => (file, args, opts) => {
  const entries: Array<[string, string]> = [['core.fsmonitor', 'false'], ['submodule.recurse', 'false']];
  const sub = subcommandOf(args);
  if (!COMMIT_WRITERS.has(sub)) entries.push(['core.hooksPath', '/dev/null']);
  if (sub === 'diff') entries.push(['diff.ignoreSubmodules', 'untracked'], ['diff.relative', 'false']);
  return exec(file, args, { ...opts, env: withGitConfig(opts.env, entries) });
};

/**
 * `exec` for a read: a `status` or a `diff` against the working files looks
 * into no submodule's files, which git compares under the submodule's own
 * config, and so with filters no `-c` here can empty without knowing their
 * names. A submodule moved to another commit still shows.
 */
export const submodulesUnread = (exec: GitExecFn): GitExecFn => (file, args, opts) => {
  const at = subcommandIndex(args);
  const sub = args[at];
  if ((sub !== 'status' && sub !== 'diff') || args.includes('--no-index')) return exec(file, args, opts);
  return exec(file, [...args.slice(0, at + 1), '--ignore-submodules=dirty', ...args.slice(at + 1)], opts);
};

/**
 * `exec` for git whose own words Ordewell reads (a commit refused for want of
 * an identity): a translated git would answer in the user's language, which no
 * pattern here matches. The user's own git actions do not go through this.
 */
export const inEnglish = (exec: GitExecFn): GitExecFn => (file, args, opts) => exec(file, args, { ...opts, env: { ...opts.env, LC_ALL: 'C' } });

function describeDuration(ms: number): string {
  return ms >= 60_000 ? `${ms / 60_000} minutes` : `${ms / 1000} seconds`;
}

/** Node kills the child itself for a timeout and for an overflowing buffer; only the first is a hang. */
function timedOut(err: unknown): err is Error & { stderr?: unknown } {
  if (!(err instanceof Error) || !('killed' in err) || err.killed !== true) return false;
  return !('code' in err) || err.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
}

// A hook or wrapper that runs Ordewell can export these, and they would point
// every git call at the outer repository instead of the workspace's, run
// another git's subcommands, or inject config such as `core.hooksPath`.
const INHERITED_GIT_VARS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY',
  'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_EXEC_PATH',
  // It overrides the context lines a patch is asked for with, down to none.
  'GIT_DIFF_OPTS',
];

export function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of INHERITED_GIT_VARS) delete env[key];
  return env;
}

export async function tryGit(invoker: GitInvoker, cwd: string | undefined, args: string[], input?: string): Promise<GitResult> {
  for (const wait of HALF_MADE_WAITS_MS) {
    const result = await runGit(invoker, cwd, args, input);
    if (result.ok || !HALF_MADE_WORKTREE.test(result.stderr)) return result;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  return runGit(invoker, cwd, args, input);
}

/**
 * Git reads every worktree's entry before it adds, lists or removes one, or
 * deletes a branch, and stops there, with nothing changed, over one another
 * git process has made but not filled in yet: another session's start. By the
 * file's name, as git words the rest in the user's language.
 */
const HALF_MADE_WORKTREE = /[\\/]worktrees[\\/][^\\/]+[\\/]commondir\b/;
/** An entry is filled in within milliseconds; one still empty after these was left by a git that was killed. */
const HALF_MADE_WAITS_MS = [20, 50, 100, 200, 400];

async function runGit(invoker: GitInvoker, cwd: string | undefined, args: string[], input?: string): Promise<GitResult> {
  try {
    const env = withPath(cleanEnv(), await invoker.resolvePath());
    const { stdout, stderr } = await invoker.exec('git', args, { cwd, env, ...(input === undefined ? {} : { input }) });
    return { ok: true, stdout, stderr };
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown; code?: string | number };
    return { ok: false, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? ''), code: e.code };
  }
}

/** Git's answer on one commit holding another; `unknown` is a query that failed, which is no answer (ADR-0054). */
export type Ancestry = 'yes' | 'no' | 'unknown';

/**
 * Whether `ancestor` is in `descendant`'s history. The only place that asks:
 * `.ok` alone reads a failed query as no, which has passed for "not merged here"
 * and "nothing else is in this merge" and lost work both ways.
 */
export async function isAncestor(invoker: GitInvoker, cwd: string, ancestor: string, descendant: string): Promise<Ancestry> {
  const asked = await tryGit(invoker, cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
  if (asked.ok) return 'yes';
  return asked.code === 1 ? 'no' : 'unknown';
}

export async function git(invoker: GitInvoker, cwd: string, args: string[]): Promise<string> {
  const result = await tryGit(invoker, cwd, args);
  if (!result.ok) throw new Error(`git ${subcommandOf(args)} failed: ${result.stderr.trim() || String(result.code ?? 'unknown error')}`);
  return result.stdout;
}

/** The subcommand git runs, past the global options in front of it (`-c commit.gpgsign=false commit` is a commit). */
export function subcommandOf(args: string[]): string {
  const at = subcommandIndex(args);
  return at < 0 ? args[0] ?? '' : args[at];
}

function subcommandIndex(args: string[]): number {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-c' || args[i] === '-C') i++;
    else if (!args[i].startsWith('-')) return i;
  }
  return -1;
}
