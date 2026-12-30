import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type {
  ConfirmDifference, ConfirmValue, FileSaveRequest, GitActionResponse, GitBranchCreateRequest, GitBranchDeleteRequest,
  GitChangesRequest, GitCommitRequest, GitDiscardRequest, GitRemoteRequest, GitRepoInfo, GitStashRefRequest, GitStashRequest,
  GitSwitchRequest, LandingBranchHeld,
} from '../daemonContract';
import { realPathOf } from '../utils/realPath';
import { augmentedPath } from '../utils/shellPath';
import { defaultExecFile, isAncestor, tryGit, type GitExecFn, type GitInvoker, type GitResult } from './gitExec';
import { SELF_REPO } from './isolationRecord';
import { interlock, type LandingCheckout, type LandingMove, type LandingRun } from './landingInterlock';
import { insideOf } from './workspaceLinks';
import { type CheckoutScope, type WorkspaceReader } from './workspaceReader';

/**
 * A person's own git actions on their checkout (ADR-0062). They run as the
 * person would run them: their git, config, hooks and credentials (G5), on
 * the checkout alone and never a run's worktree or branch (G1), and only
 * after the interlock (G7) and the person's confirmation (G3) both allow them.
 * Nothing here takes a session's lease: the interlock reads what runs hold.
 */

export type UserGitErrorCode = 'landing_branch_held' | 'confirm_stale' | 'stale' | 'not_checkout' | 'ordewell_branch' | 'pushed' | 'git_failed' | 'refused';

export class UserGitError extends Error {
  constructor(readonly code: UserGitErrorCode, message: string, readonly detail: { held?: LandingBranchHeld; difference?: ConfirmDifference } = {}) {
    super(message);
    this.name = 'UserGitError';
  }
}

export interface UserGitDeps {
  reader: WorkspaceReader;
  resolvePath?: () => Promise<string>;
  exec?: GitExecFn;
  /** Every open run's landing branch in a checkout, each judged live or settled by its host. */
  landingRuns: (checkout: LandingCheckout) => LandingRun[];
  /** One line in the timeline of the session, saved in `workspace`, for an action on its live run's landing branch (G6). */
  record: (workspace: string, held: LandingBranchHeld, text: string) => void;
}

/** Which repository of which workspace an action is on. */
export interface UserGitScope {
  workspace: string;
  repo?: string;
}

/** The hunks a person chose, byte for byte: `apply.whitespace=fix` would stage other lines than they saw, and `error` refuse them. */
const AS_SHOWN = ['--whitespace=nowarn'];

/** The mode of a submodule's entry: a commit, and no file. */
const SUBMODULE = '160000';

/** Back to HEAD. The edits in a submodule are not shown, so `submodule.recurse` must not check it out over them. */
const TO_HEAD = ['restore', '--no-recurse-submodules', '--source=HEAD', '--staged', '--worktree', '--'];

/** What one git command is given in file names: Windows takes no command line above 32767 characters. */
const MAX_NAMES = 24_000;

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const ORDEWELL_BRANCH = /^ordewell(-preserved)?\//;
const WORKTREES = `${path.sep}.ordewell${path.sep}worktrees${path.sep}`;

const literal = (file: string) => `:(literal)${file}`;
const sorted = (files: readonly string[]) => [...new Set(files)].sort();
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

function stale(field: string, shown: ConfirmValue, now: ConfirmValue): never {
  throw new UserGitError('confirm_stale', `What you confirmed has changed: ${field} was ${JSON.stringify(shown)}, it is now ${JSON.stringify(now)}.`, { difference: { field, shown, now } });
}

function refused(message: string): never {
  throw new UserGitError('refused', message);
}

/** A ref a person names: never an option git would read. */
function refName(name: string, what: string): string {
  if (name === '' || name.startsWith('-') || /[\s\0]/.test(name)) refused(`Refused ${what} "${name}".`);
  return name;
}

function list(files: readonly string[]): string {
  return files.length <= 3 ? files.join(', ') : `${files.slice(0, 3).join(', ')} and ${files.length - 3} more`;
}

/** `files` in runs short enough for one command line each. */
function batches(files: readonly string[]): string[][] {
  const runs: string[][] = [];
  let length = Infinity;
  for (const file of files) {
    const size = Buffer.byteLength(literal(file)) + 3;
    if (length + size > MAX_NAMES) {
      runs.push([]);
      length = 0;
    }
    runs[runs.length - 1].push(file);
    length += size;
  }
  return runs;
}

/** Whether nothing stands where git would write `file`: at its name, or in place of a folder above it. Links are not followed, as git replaces the link itself. */
function vacant(root: string, file: string): boolean {
  let at = root;
  for (const part of file.split('/')) {
    at = path.join(at, part);
    const found = fs.lstatSync(at, { throwIfNoEntry: false });
    if (!found) return true;
    if (!found.isDirectory()) return false;
  }
  return false;
}

/** One spelling for names a disk may hold to be the same: letter case, and how an accent is written. */
const folded = (name: string) => name.normalize('NFC').toLowerCase();

/** The folders `file` is in, the outermost first. */
function foldersAbove(file: string): string[] {
  const parts = file.split('/');
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('/'));
}

/** What the disk calls `name` in `dir`, which on a disk that ignores case may be spelled otherwise. */
function nameOnDisk(dir: string, name: string): string {
  const names = fs.readdirSync(dir);
  return names.includes(name) ? name : names.find((n) => folded(n) === folded(name)) ?? name;
}

/** `file`, which is on disk, with each name as the disk spells it. */
function spelledOnDisk(root: string, file: string): string {
  let real = '';
  for (const part of file.split('/')) real += `${real && '/'}${nameOnDisk(path.join(root, real), part)}`;
  return real;
}

function* filesBelow(root: string, dir: string): Generator<string> {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) yield* filesBelow(root, file);
    else yield file;
  }
}

/**
 * The other files git would remove to write `file`: all of a folder at its name, or what stands in place of a folder above it.
 * Read from the disk, as the status leaves out what git ignores. With `file` staged as `gone`, one spelled in other letters, itself or a folder above it, is another file too.
 */
function* inTheWay(root: string, file: string, gone: boolean): Generator<string> {
  for (const dir of foldersAbove(file)) {
    const found = fs.lstatSync(path.join(root, dir), { throwIfNoEntry: false });
    if (!found) return;
    if (!found.isDirectory()) {
      yield spelledOnDisk(root, dir);
      return;
    }
  }
  const found = fs.lstatSync(path.join(root, file), { throwIfNoEntry: false });
  if (!found || (!found.isDirectory() && !gone)) return;
  const real = spelledOnDisk(root, file);
  if (found.isDirectory()) yield* filesBelow(root, real);
  else if (real.normalize('NFC') !== file.normalize('NFC')) yield real;
}

/** Whether `file` and `other`, of the same letters, are one file, which a disk that ignores case holds under one name. */
function twins(root: string, file: string, other: string): boolean {
  return standsAs(root, file) === 'file' && standsAs(root, other) === 'file' && spelledOnDisk(root, file) === spelledOnDisk(root, other);
}

function sameEntry(a: string, b: string): boolean {
  const [one, other] = [a, b].map((at) => fs.lstatSync(at, { bigint: true, throwIfNoEntry: false }));
  return one !== undefined && other !== undefined && one.dev === other.dev && one.ino === other.ino;
}

/** What `file` itself is on disk, and not what some link above it leads to. */
function standsAs(root: string, file: string): 'file' | 'folder' | undefined {
  const at = (name: string) => fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
  if (!foldersAbove(file).every((dir) => at(dir)?.isDirectory())) return undefined;
  const found = at(file);
  return found && (found.isDirectory() ? 'folder' : 'file');
}

/**
 * The first of `files` that cannot be removed or written where it is, as git finds out only on reaching it, with the ones before it done.
 * Answered with why, and what to do.
 */
function stuck(root: string, files: readonly string[]): { file: string; why: string } | undefined {
  const open = new Set<string>();
  for (const file of files) {
    if (process.platform === 'win32') {
      if (standsAs(root, file) !== 'file') continue;
      const at = path.join(root, spelledOnDisk(root, file));
      try {
        // To its own name: nothing moves, and Windows asks for the right to delete it, which a program holding the file denies.
        fs.renameSync(at, at);
      } catch {
        return { file, why: 'cannot be replaced now, as another program may have it open. Close it there first.' };
      }
      continue;
    }
    let dir = root;
    for (const above of foldersAbove(file)) {
      if (!fs.lstatSync(path.join(root, above), { throwIfNoEntry: false })?.isDirectory()) break;
      dir = path.join(root, above);
    }
    if (open.has(dir)) continue;
    try {
      fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    } catch {
      return { file, why: 'is in a folder you may not write to. Change that folder\'s permissions first.' };
    }
    open.add(dir);
  }
  return undefined;
}

/** What stands where git would create `file`, but for what is `leaving` with it: git stops there with the files before it done. */
function blocking(root: string, file: string, leaving: ReadonlySet<string>): string | undefined {
  const stands = standsAs(root, file);
  if (stands === 'file') return leaving.has(file) ? undefined : file;
  for (const found of inTheWay(root, file, false)) if (!leaving.has(found)) return found;
  return undefined;
}

/**
 * Which of `unnamed`, all with an entry in the index or in HEAD, git would drop from the index to put a file of HEAD back:
 * one below its name, or at the name of a folder above it. The disk need not hold it any more.
 */
function stagedInTheWay(unnamed: readonly string[]): (file: string) => string | undefined {
  const names = new Set(unnamed);
  const below = new Map(unnamed.flatMap((name) => foldersAbove(name).map((dir): [string, string] => [dir, name])));
  return (file) => below.get(file) ?? foldersAbove(file).find((dir) => names.has(dir));
}

/** Replaces an open file's content, whatever its size was. */
function writeWhole(fd: number, bytes: Buffer): void {
  fs.ftruncateSync(fd, 0);
  let done = 0;
  while (done < bytes.length) done += fs.writeSync(fd, bytes, done, bytes.length - done, done);
}

export function createUserGit(deps: UserGitDeps) {
  // The person's own git: their hooks run and their credentials answer (G5). `cleanEnv` keeps GIT_TERMINAL_PROMPT=0, so nothing waits on a prompt nobody sees.
  const invoker: GitInvoker = { exec: deps.exec ?? defaultExecFile, resolvePath: deps.resolvePath ?? (() => augmentedPath()) };
  const { reader } = deps;

  async function run(cwd: string, args: string[], input?: string): Promise<GitResult> {
    const result = await tryGit(invoker, cwd, args, input);
    if (!result.ok) throw new UserGitError('git_failed', (result.stderr.trim() || result.stdout.trim() || `git ${args[0]} failed`));
    return result;
  }

  /** `args` on `files`, however many. */
  async function runOn(cwd: string, args: readonly string[], files: readonly string[]): Promise<string> {
    let out = '';
    for (const some of batches(files)) out += (await run(cwd, [...args, ...some.map(literal)])).stdout;
    return out;
  }

  async function maybe(cwd: string, args: string[]): Promise<string | null> {
    const result = await tryGit(invoker, cwd, args);
    return result.ok ? result.stdout.trim() : null;
  }

  /**
   * The person's checkout of the repository, and never a run's worktree in it
   * (G1). The workspace folder that is no repository only for a write that runs
   * no git (ADR-0064 R2); every git action there is refused as the reader refuses it.
   */
  async function open(scope: UserGitScope, { folder = false }: { folder?: boolean } = {}): Promise<CheckoutScope> {
    const checkout = await reader.checkout(scope, { folder });
    if (`${checkout.root}${path.sep}`.includes(WORKTREES)) {
      throw new UserGitError('not_checkout', 'This is a task worktree Ordewell made: act on your own checkout, and leave a run\'s worktrees to the run.');
    }
    return checkout;
  }

  function ownBranch(branch: string | null, doing: string): void {
    if (branch !== null && ORDEWELL_BRANCH.test(branch)) {
      throw new UserGitError('ordewell_branch', `${branch} is a run's own branch: Ordewell ${doing === 'name' ? 'keeps the ordewell/ names for its runs' : `will not ${doing} it for you`}.`);
    }
  }

  async function answer(scope: CheckoutScope, workspace: string, extra: Omit<GitActionResponse, 'repo'> = {}): Promise<GitActionResponse> {
    if (!scope.git) return { repo: { repo: scope.repo, branch: null, detached: false, head: null, upstream: null, ahead: 0, behind: 0 }, ...extra };
    const { repos } = await reader.repos(workspace);
    const repo = repos.find((r) => r.repo === scope.repo) as GitRepoInfo;
    return { repo, ...extra };
  }

  /** Git's view of which files a patch touches, each one a path a person may name. */
  async function patchFiles(checkout: CheckoutScope, patch: string): Promise<string[]> {
    const fields = (await run(checkout.root, ['apply', ...AS_SHOWN, '--numstat', '-z'], patch)).stdout.split('\0');
    const files: string[] = [];
    for (const field of fields) {
      const name = field.includes('\t') ? field.split('\t')[2] : field;
      if (name) files.push(name);
    }
    if (files.length === 0) refused('The hunks name no file.');
    for (const file of files) reader.writable(checkout.root, file);
    return sorted(files);
  }

  /** The top folder of the repository, which the checkout may be a folder of. */
  async function topOf(checkout: CheckoutScope): Promise<string> {
    return checkout.prefix === '' ? checkout.root : (await run(checkout.root, ['rev-parse', '--show-toplevel'])).stdout.trim();
  }

  /**
   * `git apply` reads a git diff's paths from the top of the repository,
   * while the reader's diffs name them from the checkout's root.
   */
  async function apply(checkout: CheckoutScope, patch: string, flags: string[]): Promise<GitResult> {
    const top = await topOf(checkout);
    const directory = checkout.prefix === '' ? [] : [`--directory=${checkout.prefix.replace(/\/$/, '')}`];
    return tryGit(invoker, top, ['apply', ...AS_SHOWN, ...directory, ...flags], patch);
  }

  async function paths(checkout: CheckoutScope, files: readonly string[] | undefined): Promise<string[]> {
    if (!files || files.length === 0) refused('Name the files.');
    for (const file of files) reader.writable(checkout.root, file);
    return sorted(files);
  }

  /** Every file with a change in the checkout now, as the reader shows them. */
  async function changed(scope: UserGitScope, checkout: CheckoutScope): Promise<{
    all: Set<string>; added: Set<string>; deleted: Set<string>; gone: Set<string>; untracked: Set<string>; conflicted: Set<string>; movedFrom: Map<string, string>;
  }> {
    const status = await reader.status({ workspace: scope.workspace, repo: checkout.repo });
    const all = new Set<string>([...status.untracked, ...status.conflicted]);
    for (const change of [...status.staged, ...status.unstaged]) {
      all.add(change.path);
      if (change.from) all.add(change.from);
    }
    return {
      all,
      added: new Set(status.staged.filter((c) => c.status === 'A').map((c) => c.path)),
      deleted: new Set(status.staged.filter((c) => c.status === 'D').map((c) => c.path)),
      gone: new Set(status.staged.flatMap((c) => (c.status === 'D' ? [c.path] : c.status === 'R' && c.from ? [c.from] : []))),
      untracked: new Set(status.untracked),
      conflicted: new Set(status.conflicted),
      movedFrom: new Map(status.staged.flatMap((c): Array<[string, string]> => (c.status === 'R' && c.from ? [[c.path, c.from]] : []))),
    };
  }

  /** What HEAD holds at each of `files`; one it lacks is left out. */
  async function inHead(checkout: CheckoutScope, files: readonly string[]): Promise<Map<string, { mode: string; sha: string }>> {
    const entries = (await runOn(checkout.root, ['ls-tree', '-z', 'HEAD', '--'], files)).split('\0').filter(Boolean);
    return new Map(entries.map((entry) => {
      const [mode, , sha] = entry.slice(0, entry.indexOf('\t')).split(' ');
      return [entry.slice(entry.indexOf('\t') + 1), { mode, sha }];
    }));
  }

  /** The first of `files`, all on disk, that is not there as HEAD has it: its text, being a link, or whether it may be run. */
  async function unlikeHead(checkout: CheckoutScope, files: readonly string[]): Promise<string | undefined> {
    if (files.length === 0) return undefined;
    const head = await inHead(checkout, files);
    const odd = files.find((file) => {
      const stat = fs.lstatSync(path.join(checkout.root, file));
      const mode = head.get(file)?.mode;
      return !stat.isFile() || (mode !== '100644' && mode !== '100755') || (process.platform !== 'win32' && ((stat.mode & 0o100) !== 0) !== (mode === '100755'));
    });
    if (odd !== undefined) return odd;
    // Git reads these from the top of the repository, and a quoted one as C would.
    const quoted = files.map((file) => `"${(checkout.prefix + file).replace(/["\\]/g, '\\$&').replace(/\n/g, '\\n')}"\n`);
    const shas = (await run(checkout.root, ['hash-object', '--stdin-paths'], quoted.join(''))).stdout.split('\n');
    return files.find((file, i) => head.get(file)?.sha !== shas[i]);
  }

  /**
   * Refuses a discard of `chosen` that would lose what no row of them shows, or stop with some of them done, before anything is touched.
   * Answers the ones staged as deleted that are on disk still, just as committed: those go back to being tracked.
   */
  async function mayDiscard(checkout: CheckoutScope, chosen: readonly string[], { all, deleted, gone, untracked, added, conflicted }: Awaited<ReturnType<typeof changed>>): Promise<Set<string>> {
    const { root } = checkout;
    const own = chosen.find((f) => untracked.has(f) && standsAs(root, f) === 'folder');
    if (own !== undefined) refused(`Nothing was discarded: "${own}" is a repository of its own, and its history would go with it. Leave it out, or delete that folder yourself.`);

    // Taken out of the index with the file left there, a file is edited on with no row to show it. A new file at a rename's old name has its own row.
    const still = chosen.filter((f) => (deleted.has(f) || (gone.has(f) && !untracked.has(f))) && standsAs(root, f) === 'file' && spelledOnDisk(root, f).normalize('NFC') === f.normalize('NFC'));
    const edited = await unlikeHead(checkout, still);
    if (edited !== undefined) refused(`Nothing was discarded: "${edited}" is staged as deleted, but the file is still there and differs from your last commit. Unstage it to see those edits, then discard it.`);

    const unmerged = chosen.filter((f) => conflicted.has(f));
    const kept = await inHead(checkout, unmerged);
    const homeless = unmerged.find((f) => !kept.has(f));
    if (homeless !== undefined) refused(`Nothing was discarded: "${homeless}" is in a conflict, and your last commit has no such file to go back to. Resolve the conflict first: stage the file to keep it, or delete it.`);

    const picked = new Set(chosen);
    const others = new Map([...all].filter((f) => !untracked.has(f) && !added.has(f) && !gone.has(f) && !picked.has(f)).map((f) => [folded(f), f]));
    for (const file of chosen) {
      if (!untracked.has(file) && !added.has(file)) continue;
      const other = others.get(folded(file));
      if (other !== undefined && twins(root, file, other)) refused(`Nothing was discarded: "${file}" and "${other}" are one file on this disk, and "${other}" has edits. Choose both to go back to your last commit.`);
    }
    return new Set(still);
  }

  /** Refuses where one of `files` cannot be replaced, before the others are. */
  function writableAll(root: string, files: readonly string[], nothing: string, after = ''): void {
    const held = stuck(root, files);
    if (held) refused(`${nothing}: "${held.file}" ${held.why}${after}`);
  }

  /**
   * The files of `named` that putting `files` back to HEAD replaces. Refused where it would replace one not named:
   * the confirmation is a discard's only safeguard, and the person never saw that file in it.
   */
  async function replacedBy(checkout: CheckoutScope, files: readonly string[], named: readonly string[], gone: ReadonlySet<string>, staged: (file: string) => string | undefined = () => undefined): Promise<Set<string>> {
    const { root } = checkout;
    const spelled = new Map<string, string[]>();
    for (const name of named) spelled.set(folded(name), [...(spelled.get(folded(name)) ?? []), name]);
    const blocked = files.flatMap((file): Array<{ file: string; replaced: string[]; unnamed?: string; unstaged?: string }> => {
      const replaced: string[] = [];
      const unstaged = staged(file);
      for (const found of inTheWay(root, file, gone.has(file))) {
        const names = (spelled.get(folded(found)) ?? []).filter((name) => name !== file);
        const name = names.find((n) => n === found) ?? names.find((n) => sameEntry(path.join(root, n), path.join(root, found)));
        if (name === undefined) return [{ file, replaced, unnamed: found, unstaged }];
        replaced.push(name);
      }
      return replaced.length > 0 || unstaged !== undefined ? [{ file, replaced, unstaged }] : [];
    });
    if (blocked.length === 0) return new Set();
    // Git puts nothing back for a path HEAD lacks (a rename's new name), and leaves the folder of a submodule alone, though not what stands in place of one above it.
    const head = await inHead(checkout, blocked.map(({ file }) => file));
    const replacing = blocked.filter(({ file }) => head.has(file)).map((block) => (
      head.get(block.file)?.mode === SUBMODULE && standsAs(root, block.file) === 'folder' ? { ...block, replaced: [], unnamed: undefined } : block
    ));
    for (const { file, unnamed, unstaged } of replacing) {
      if (unnamed !== undefined) refused(`Nothing was discarded: "${unnamed}" is where "${file}" would go back, and is not among the files you chose to discard. Move it away first.`);
      if (unstaged !== undefined) refused(`Nothing was discarded: "${unstaged}" is staged where "${file}" would go back, and is not among the files you chose to discard. Commit it first, or choose it too.`);
    }
    return new Set(replacing.flatMap(({ replaced }) => replaced));
  }

  /**
   * Whether the folder of the added submodule `file` holds nothing that would be lost with it: its history is kept in
   * the repository's own git folder, all in it is committed, ignored files too, and no repository inside it is checked out.
   */
  async function spareSubmodule(root: string, file: string): Promise<boolean> {
    if (standsAs(root, `${file}/.git`) !== 'file') return false;
    const sub = path.join(root, file);
    const [entry, modules, own, status] = await Promise.all([
      tryGit(invoker, root, ['ls-files', '-s', '-z', '--', literal(file)]),
      tryGit(invoker, root, ['rev-parse', '--git-path', 'modules']),
      tryGit(invoker, sub, ['rev-parse', '--absolute-git-dir']),
      tryGit(invoker, sub, ['status', '--porcelain', '--untracked-files=all', '--ignored', '--ignore-submodules=none']),
    ]);
    if (!entry.ok || !entry.stdout.startsWith('160000 ') || !modules.ok || !own.ok || !status.ok || status.stdout !== '') return false;
    const kept = path.resolve(root, modules.stdout.trim());
    if (!fs.existsSync(kept) || !insideOf(realPathOf(kept), realPathOf(own.stdout.trim()))) return false;
    for (const found of filesBelow(sub, '.')) {
      if (found !== './.git' && found.split('/').includes('.git')) return false;
    }
    return true;
  }

  /**
   * `named` with both names of each staged rename it touches, as half a rename
   * left staged still blocks a merge, and those of them staged as gone: a
   * deletion, or the name a rename moved away from.
   */
  async function toStash(scope: UserGitScope, checkout: CheckoutScope, named: readonly string[]): Promise<{ files: string[]; gone: string[]; renames: string[][] }> {
    const { staged } = await reader.status({ workspace: scope.workspace, repo: checkout.repo });
    const renames = staged.flatMap((c) => (c.status === 'R' && c.from ? [[c.from, c.path]] : []));
    const files = sorted([...named, ...renames.filter((names) => names.some((name) => named.includes(name))).flat()]);
    const gone = new Set([...staged.filter((c) => c.status === 'D').map((c) => c.path), ...renames.map(([from]) => from)]);
    return { files, gone: files.filter((file) => gone.has(file)), renames: renames.filter(([, to]) => files.includes(to)) };
  }

  /** Refuses a stash git would make and then not clear the checkout for, or not give back whole. */
  async function mayStash({ root }: CheckoutScope, files: readonly string[], renames: readonly string[][]): Promise<void> {
    const folders = files.filter((f) => !f.endsWith('/') && standsAs(root, f) === 'folder' && !filesBelow(root, f).next().done);
    if (folders.length > 0) {
      const names = folders.map(literal);
      const entries = [(await run(root, ['ls-files', '-s', '-z', '--', ...names])).stdout, (await maybe(root, ['ls-tree', '-z', 'HEAD', '--', ...names])) ?? ''].join('\0').split('\0');
      const submodules = new Set(entries.filter((e) => e.startsWith(SUBMODULE)).map((e) => e.slice(e.indexOf('\t') + 1)));
      const file = folders.find((f) => !submodules.has(f));
      if (file !== undefined) refused(`Nothing was stashed: "${file}" was a file and is a folder now, which git cannot bring back from a stash. Commit your changes instead.`);
    }
    const leaving = new Set(files.map(folded));
    for (const file of files) {
      if (standsAs(root, file) !== undefined) continue;
      for (const found of inTheWay(root, file, false)) {
        if (!leaving.has(folded(found))) refused(`Nothing was stashed: "${found}" is where "${file}" would go back, and is not among the changes to stash. Move it away first.`);
      }
    }
    for (const [from, to] of renames) {
      if (folded(from) === folded(to) && twins(root, from, to)) refused(`Nothing was stashed: "${from}" is now "${to}", and git cannot stash a rename that only changes letter case on this disk. Commit your changes instead.`);
    }
    writableAll(root, files, 'Nothing was stashed');
  }

  /** Where a stash is, for a person to find it by. */
  const keptIn = (ref: string, sha: string) => `Your stashed edits are safe: they are kept in ${ref} (${sha.slice(0, 12)}).`;

  /**
   * Refuses a pop that would bring back only some of the stash, or write over a file git does not track. Git checks the tracked files
   * before it touches one, but brings the new files back all the same where it refused those, and only up to the first with something in
   * its place. And it takes a file it ignores for one nobody wants, and writes over it.
   */
  async function mayPop(checkout: CheckoutScope, sha: string, kept: string): Promise<void> {
    const top = await topOf(checkout);
    const names = async (...args: string[]): Promise<string[]> => (await run(top, args)).stdout.split('\0').filter(Boolean);
    const differ = (...args: string[]) => names('diff', '--no-ext-diff', '--no-renames', '--ignore-submodules', '--name-only', '-z', ...args);
    // A stash of some files holds what was staged of the others too: what is staged so still is left as it is.
    const unlike = new Set(await differ('--cached', sha));
    const touched = (await differ(`${sha}^1`, sha)).filter((f) => unlike.has(f));
    const fresh = (await maybe(top, ['rev-parse', '--verify', '-q', `${sha}^3`])) === null ? [] : await names('ls-tree', '-r', '--name-only', '-z', `${sha}^3`);
    if (fresh.length > 0) {
      const touching = new Set(touched);
      // The edits to a file renamed since go to its new name.
      const moved = await names('diff', '--no-ext-diff', '--cached', '--find-renames', '--diff-filter=R', '--name-status', '-z', `${sha}^1`);
      for (let i = 0; i < moved.length; i += 3) if (touching.has(moved[i + 1])) touching.add(moved[i + 2]);
      const edited = (await differ()).find((f) => touching.has(f));
      if (edited !== undefined) refused(`Nothing was brought back: "${edited}" has been edited since. Commit or discard those edits first. ${kept}`);
    }
    const untracked = new Set(await differ('--cached', '--diff-filter=D', sha));
    const tracked = new Set(await differ('--cached', '--diff-filter=A', sha));
    const leaving = new Set((await differ('--diff-filter=D', `${sha}^1`, sha)).filter((f) => tracked.has(f)));
    for (const file of [...fresh, ...touched.filter((f) => untracked.has(f))]) {
      const found = blocking(top, file, leaving);
      if (found !== undefined) refused(`Nothing was brought back: "${found}" is where ${found === file ? 'a file of the stash' : `"${file}"`} would go. Move it away first. ${kept}`);
    }
    writableAll(top, [...touched, ...fresh], 'Nothing was brought back', ` ${kept}`);
  }

  /** A timeline line in each live run whose landing branch the action was on (G6). */
  function record(scope: UserGitScope, checkout: CheckoutScope, did: string): void {
    const branch = checkout.at.branch;
    if (branch === null) return;
    const where = checkout.repo === SELF_REPO ? '' : ` in ${checkout.repo}`;
    for (const landing of deps.landingRuns({ workspace: scope.workspace, repo: checkout.repo, root: checkout.root })) {
      if (!landing.live || landing.repo !== checkout.repo || landing.branch !== branch) continue;
      deps.record(landing.workspace, { sessionId: landing.sessionId, runId: landing.runId, repo: landing.repo, branch }, `You ${did} on ${branch}${where}.`);
    }
  }

  /** The interlock's word on a move: refused while a live run lands there, warned while a settled one does (G7). */
  function interlocked(scope: UserGitScope, checkout: CheckoutScope, move: LandingMove): string | undefined {
    const { held, warnings } = interlock(deps.landingRuns({ workspace: scope.workspace, repo: checkout.repo, root: checkout.root }), move);
    if (held) {
      throw new UserGitError('landing_branch_held', `Session ${held.sessionId} is running ${held.runId}, which lands on ${held.branch}: ${move.kind === 'delete' ? 'deleting' : 'switching away from'} it waits until the run settles.`, { held });
    }
    return warnings.length > 0 ? warnings.join(' ') : undefined;
  }

  async function upstreamOf(checkout: CheckoutScope): Promise<{ branch: string; remote: string; merge: string }> {
    const branch = checkout.at.branch;
    if (branch === null) refused('HEAD is detached: switch to a branch that tracks a remote.');
    const remote = await maybe(checkout.root, ['config', '--get', `branch.${branch}.remote`]);
    const merge = await maybe(checkout.root, ['config', '--get', `branch.${branch}.merge`]);
    if (!remote || !merge) refused(`${branch} tracks no remote branch.`);
    if (remote.startsWith('-') || merge.startsWith('-')) refused(`${branch} tracks "${remote}" "${merge}", which git would read as an option.`);
    return { branch, remote, merge };
  }

  async function confirmedRemote(checkout: CheckoutScope, confirm: GitRemoteRequest['confirm'] | undefined) {
    const upstream = await upstreamOf(checkout);
    const now = upstream.merge.replace(/^refs\/heads\//, '');
    if (confirm?.remote !== upstream.remote) stale('remote', confirm?.remote ?? null, upstream.remote);
    if (confirm.branch !== now) stale('branch', confirm.branch, now);
    return { ...upstream, name: `${upstream.remote}/${now}` };
  }

  async function stashIndex(checkout: CheckoutScope, sha: string): Promise<string> {
    const shas = (await maybe(checkout.root, ['stash', 'list', '--format=%H']))?.split('\n') ?? [];
    const index = shas.indexOf(sha);
    if (index < 0) throw new UserGitError('stale', `No stash ${sha.slice(0, 12)} any more: it was popped or dropped.`);
    return `stash@{${index}}`;
  }

  /** The files a stash holds a staged version of that is neither what it holds of the file itself nor what is staged now: a plain pop drops it. */
  async function stagedOnlyIn(checkout: CheckoutScope, sha: string): Promise<string[]> {
    const differ = async (...args: string[]): Promise<string[]> => (await run(checkout.root, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', ...args])).stdout.split('\0').filter(Boolean);
    const edited = new Set(await differ(`${sha}^2`, sha));
    const now = new Set(await differ('--cached', `${sha}^2`));
    return (await differ(`${sha}^1`, `${sha}^2`)).filter((file) => edited.has(file) && now.has(file));
  }

  return {
    /** G10: a write of a file read at `baseHash`, or of one that must not exist yet. */
    async save(scope: UserGitScope, request: FileSaveRequest): Promise<GitActionResponse> {
      const checkout = await open(scope, { folder: true });
      const file = reader.openToSave(scope, checkout, request.path);
      let { fd } = file;
      try {
        const bytes = fd === null ? null : fs.readFileSync(fd);
        const now = bytes && createHash('sha256').update(bytes).digest('hex');
        if (now !== request.baseHash) throw new UserGitError('stale', `"${request.path}" ${now === null ? 'is gone' : request.baseHash === null ? 'exists now' : 'changed'} since you opened it: reopen it before saving.`);
        const marked = bytes?.subarray(0, UTF8_BOM.length).equals(UTF8_BOM);
        // A read decodes the byte-order mark away, so the text cannot say whether the file has one.
        const text = request.text.replace(/^\uFEFF/, '');
        writeWhole(fd ??= file.create(), Buffer.from(marked ? `\uFEFF${text}` : text, 'utf8'));
      } finally {
        if (fd !== null) fs.closeSync(fd);
      }
      // A file of the workspace folder, or one a link leads to, may be another repository's: the save is on that one's branch.
      const { owner } = file;
      const landed = owner && owner.repo !== checkout.repo ? await reader.checkout({ workspace: scope.workspace, repo: owner.repo }) : checkout;
      record(scope, landed, `saved ${owner?.path ?? request.path}`);
      return answer(checkout, scope.workspace);
    },

    async stage(scope: UserGitScope, request: GitChangesRequest): Promise<GitActionResponse> {
      const checkout = await open(scope);
      if (request.hunks !== undefined) {
        await patchFiles(checkout, request.hunks);
        const applied = await apply(checkout, request.hunks, ['--cached']);
        if (!applied.ok) throw new UserGitError('stale', `The hunks no longer match the file: ${applied.stderr.trim()}`);
      } else {
        await run(checkout.root, ['add', '--', ...(await paths(checkout, request.paths)).map(literal)]);
      }
      return answer(checkout, scope.workspace);
    },

    async unstage(scope: UserGitScope, request: GitChangesRequest): Promise<GitActionResponse> {
      const checkout = await open(scope);
      if (request.hunks !== undefined) {
        await patchFiles(checkout, request.hunks);
        const applied = await apply(checkout, request.hunks, ['--cached', '-R']);
        if (!applied.ok) throw new UserGitError('stale', `The hunks are no longer staged as shown: ${applied.stderr.trim()}`);
      } else {
        const named = await paths(checkout, request.paths);
        // A rename is one row and two paths: with only the new name unstaged, the old one's deletion stays behind for the next commit.
        const { movedFrom } = await changed(scope, checkout);
        const files = sorted([...named, ...named.flatMap((f) => movedFrom.get(f) ?? [])]);
        // On an unborn branch there is no HEAD to restore the index from.
        const args = checkout.at.commit === null ? ['rm', '--cached', '-q', '--'] : ['restore', '--staged', '--'];
        await run(checkout.root, [...args, ...files.map(literal)]);
      }
      return answer(checkout, scope.workspace);
    },

    /** G4: an amend only of the commit the person saw, and only while no remote has it. */
    async commit(scope: UserGitScope, request: GitCommitRequest): Promise<GitActionResponse> {
      const checkout = await open(scope);
      ownBranch(checkout.at.branch, 'commit on');
      if (request.message.trim() === '') refused('Write a commit message.');
      if (request.amend) {
        if (request.confirm?.head !== checkout.at.commit) stale('head', request.confirm?.head ?? null, checkout.at.commit);
        const remotes = await run(checkout.root, ['for-each-ref', '--count=1', '--format=%(refname:short)', '--contains', 'HEAD', 'refs/remotes']);
        if (remotes.stdout.trim() !== '') throw new UserGitError('pushed', `The last commit is on ${remotes.stdout.trim()} already: amending it would rewrite pushed history.`);
      }
      await run(checkout.root, ['commit', ...(request.amend ? ['--amend'] : []), '-m', request.message]);
      record(scope, checkout, request.amend ? 'amended the last commit' : `committed "${request.message.split('\n')[0].trim()}"`);
      return answer(checkout, scope.workspace);
    },

    /** G3: only the files the person was shown, each with a change to discard still. */
    async discard(scope: UserGitScope, request: GitDiscardRequest): Promise<GitActionResponse> {
      const checkout = await open(scope);
      const shown = sorted(request.confirm?.files ?? []);
      const changes = await changed(scope, checkout);
      const { all, added, gone, untracked, movedFrom } = changes;
      if (request.hunks !== undefined) {
        const files = await patchFiles(checkout, request.hunks);
        const now = files.filter((f) => all.has(f));
        if (!same(shown, now)) stale('files', shown, now);
        const check = await apply(checkout, request.hunks, ['-R', '--check']);
        if (!check.ok) throw new UserGitError('stale', `The hunks no longer match the file: ${check.stderr.trim()}`);
        // The check passes a file whose place is taken, and the apply then stops there with the files before it done.
        await replacedBy(checkout, files, now, gone);
        writableAll(checkout.root, files, 'Nothing was discarded');
        const applied = await apply(checkout, request.hunks, ['-R']);
        if (!applied.ok) throw new UserGitError('git_failed', applied.stderr.trim());
        record(scope, checkout, `discarded changes to ${list(files)}`);
        return answer(checkout, scope.workspace);
      }
      const requested = await paths(checkout, request.paths);
      const now = requested.filter((f) => all.has(f));
      if (!same(shown, now)) stale('files', shown, now);
      const still = await mayDiscard(checkout, now, changes);
      // Before the first commit there is no HEAD to go back to: a file marked with `git add -N` goes as a staged new one does.
      const unborn = checkout.at.commit === null;
      const tracked = unborn ? [] : now.filter((f) => still.has(f) || (!untracked.has(f) && !added.has(f)));
      const isNew = (f: string) => untracked.has(f) && !still.has(f);
      const chosen = new Set(now);
      const staged = stagedInTheWay([...all].filter((f) => !untracked.has(f) && !chosen.has(f)));
      const replaced = await replacedBy(checkout, tracked, now, gone, staged);
      const fresh = now.filter((f) => added.has(f) || (unborn && !untracked.has(f)));
      // An added file gone from the disk since is only unstaged: git would delete the file a link in place of its folder leads to, and fail on a folder at its name.
      const [present, missing] = [true, false].map((there) => fresh.filter((f) => (standsAs(checkout.root, f) === 'file') === there));
      const spare: string[] = [];
      for (const file of missing) if (await spareSubmodule(checkout.root, file)) spare.push(file);
      writableAll(checkout.root, [...tracked, ...present, ...spare, ...now.filter(isNew)], 'Nothing was discarded');
      // Put back under its committed name, the one file two rows named is not a new one to remove any more.
      const spellings = new Map(tracked.map((f) => [folded(f), f]));
      const loose = now.filter((f) => isNew(f) && !replaced.has(f) && !twins(checkout.root, f, spellings.get(folded(f)) ?? ''));
      await runOn(checkout.root, ['rm', '--cached', '-f', '-q', '--'], missing);
      for (const file of spare) fs.rmSync(path.join(checkout.root, file), { recursive: true, force: true });
      await runOn(checkout.root, ['rm', '-f', '-q', '--'], present);
      await runOn(checkout.root, TO_HEAD, tracked);
      for (const file of loose) fs.rmSync(reader.entryOf(checkout.root, file), { force: true });
      // A rename goes back whole, or the file would be left under neither name. Anything made since at the old one is not the rename's to replace, ignored or not;
      // looked for only now, as on a Mac `B.txt` answers for `b.txt` until it is gone.
      const before = now.flatMap((f) => movedFrom.get(f) ?? []).filter((f) => vacant(checkout.root, f) && staged(f) === undefined);
      await runOn(checkout.root, TO_HEAD, before);
      record(scope, checkout, `discarded changes to ${list(now)}`);
      return answer(checkout, scope.workspace);
    },

    async createBranch(scope: UserGitScope, request: GitBranchCreateRequest): Promise<GitActionResponse> {
      const checkout = await open(scope);
      const name = refName(request.name, 'branch name');
      ownBranch(name, 'name');
      await run(checkout.root, ['check-ref-format', '--branch', name]);
      const from = request.from === undefined ? [] : [refName(request.from, 'start point')];
      let warning: string | undefined;
      if (request.switch) {
        warning = interlocked(scope, checkout, { kind: 'switch', repo: checkout.repo, from: checkout.at.branch, to: name });
        await run(checkout.root, ['switch', '-c', name, ...from]);
      } else {
        await run(checkout.root, ['branch', name, ...from]);
      }
      return answer(checkout, scope.workspace, warning ? { warning } : {});
    },

    async switchBranch(scope: UserGitScope, request: GitSwitchRequest): Promise<GitActionResponse> {
      const checkout = await open(scope);
      const branch = refName(request.branch, 'branch');
      ownBranch(branch, 'switch to');
      const warning = interlocked(scope, checkout, { kind: 'switch', repo: checkout.repo, from: checkout.at.branch, to: branch });
      await run(checkout.root, ['switch', branch]);
      return answer(checkout, scope.workspace, warning ? { warning } : {});
    },

    /** G3: a delete of the branch confirmed, said to be merged or not as it is now. */
    async deleteBranch(scope: UserGitScope, request: GitBranchDeleteRequest): Promise<GitActionResponse> {
      const checkout = await open(scope);
      const branch = refName(request.branch, 'branch');
      ownBranch(branch, 'delete');
      if (request.confirm?.branch !== branch) stale('branch', request.confirm?.branch ?? null, branch);
      const tip = await maybe(checkout.root, ['rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`]);
      if (tip === null) throw new UserGitError('stale', `No branch ${branch} any more.`);
      // Git's own test for `branch -d`: merged into its upstream, or into HEAD when it has none.
      const upstream = await maybe(checkout.root, ['for-each-ref', '--format=%(upstream)', `refs/heads/${branch}`]);
      const unmerged = (await isAncestor(invoker, checkout.root, tip, upstream || 'HEAD')) !== 'yes';
      if (request.confirm.unmerged !== unmerged) stale('unmerged', request.confirm.unmerged, unmerged);
      const warning = interlocked(scope, checkout, { kind: 'delete', repo: checkout.repo, branch });
      await run(checkout.root, ['branch', unmerged ? '-D' : '-d', '--', branch]);
      return answer(checkout, scope.workspace, warning ? { warning } : {});
    },

    /** A stash of the paths named, or of every change the person can see; answered by its commit, which outlives its stash@{n}. */
    async stash(scope: UserGitScope, request: GitStashRequest): Promise<GitActionResponse> {
      const checkout = await open(scope);
      const named = request.paths && request.paths.length > 0 ? await paths(checkout, request.paths) : sorted([...(await changed(scope, checkout)).all]);
      if (named.length === 0) refused('Nothing to stash: the checkout has no changes.');
      // A path staged as gone is in neither the index nor the folder: git makes the stash, then fails to clear such a path and leaves everything in place. Unstaged, it is found.
      const { files, gone, renames } = await toStash(scope, checkout, named);
      await mayStash(checkout, files, renames);
      if (gone.length > 0) await run(checkout.root, ['restore', '--staged', '--', ...gone.map(literal)]);
      const before = await maybe(checkout.root, ['rev-parse', '--verify', '-q', 'refs/stash']);
      const message = request.message?.trim() ? ['-m', request.message.trim()] : [];
      let after: string | null;
      try {
        await run(checkout.root, ['stash', 'push', '--include-untracked', ...message, '--', ...files.map(literal)]);
        after = await maybe(checkout.root, ['rev-parse', '--verify', '-q', 'refs/stash']);
        if (after === null || after === before) refused('Nothing to stash: those files have no changes.');
      } catch (error) {
        // Staged as gone again, or the person's next commit would leave the deletion out without a word.
        if (gone.length > 0) await tryGit(invoker, checkout.root, ['rm', '--cached', '-q', '-f', '--ignore-unmatch', '--', ...gone.map(literal)]);
        const made = await maybe(checkout.root, ['rev-parse', '--verify', '-q', 'refs/stash']);
        if (error instanceof UserGitError && made !== null && made !== before) throw new UserGitError(error.code, `${error.message}\n${keptIn('stash@{0}', made)}`);
        throw error;
      }
      const subject = (await run(checkout.root, ['stash', 'list', '-n', '1', '--format=%gs'])).stdout.trim();
      record(scope, checkout, 'stashed changes');
      return answer(checkout, scope.workspace, { stash: { sha: after, message: subject } });
    },

    async stashPop(scope: UserGitScope, request: GitStashRefRequest): Promise<GitActionResponse> {
      const checkout = await open(scope);
      const ref = await stashIndex(checkout, request.stash);
      const kept = keptIn(ref, request.stash);
      await mayPop(checkout, request.stash, kept);
      const unmerged = async () => [...new Set((await run(checkout.root, ['diff', '--no-ext-diff', '--name-only', '--diff-filter=U', '-z'])).stdout.split('\0').filter(Boolean))];
      const before = await unmerged();
      const failed = async (result: GitResult): Promise<never> => {
        const now = before.length > 0 ? [] : await unmerged();
        throw new UserGitError('git_failed', now.length > 0
          ? `The stash and your checkout both changed ${list(now)}, which is in a conflict now: choose what to keep between the marks. ${kept}`
          : `${result.stderr.trim() || result.stdout.trim() || 'git stash failed'}\n${kept}`);
      };
      // Applied by its commit and only then dropped: another window's stash may have taken its place in the list since.
      const drop = async (): Promise<void> => {
        const now = await stashIndex(checkout, request.stash).catch(() => undefined);
        if (now !== undefined) await run(checkout.root, ['stash', 'drop', '-q', now]);
      };
      // A plain pop brings it all back unstaged. `--index` does not, but where it fails it unstages whatever else is staged.
      if ((await tryGit(invoker, checkout.root, ['diff', '--cached', '--quiet'])).ok) {
        const whole = await tryGit(invoker, checkout.root, ['stash', 'apply', '--index', request.stash]);
        if (whole.ok) {
          await drop();
          return answer(checkout, scope.workspace);
        }
        if ((await unmerged()).length > 0) return failed(whole);
      }
      const lost = await stagedOnlyIn(checkout, request.stash);
      const plain = await tryGit(invoker, checkout.root, ['stash', 'apply', request.stash]);
      if (!plain.ok) return failed(plain);
      if (lost.length === 0) await drop();
      return answer(checkout, scope.workspace, lost.length > 0
        ? { warning: `Your files are back, but not what you had staged of ${list(lost)} before you edited it again: that is kept in stash ${request.stash.slice(0, 12)}.` }
        : {});
    },

    async stashDrop(scope: UserGitScope, request: GitStashRefRequest): Promise<GitActionResponse> {
      const checkout = await open(scope);
      await run(checkout.root, ['stash', 'drop', await stashIndex(checkout, request.stash)]);
      return answer(checkout, scope.workspace);
    },

    async fetch(scope: UserGitScope): Promise<GitActionResponse> {
      const checkout = await open(scope);
      await run(checkout.root, ['fetch']);
      return answer(checkout, scope.workspace);
    },

    /** G3: from the remote branch the person was shown, which is the one the branch tracks. */
    async pull(scope: UserGitScope, request: GitRemoteRequest): Promise<GitActionResponse> {
      const checkout = await open(scope);
      ownBranch(checkout.at.branch, 'pull into');
      const upstream = await confirmedRemote(checkout, request.confirm);
      await run(checkout.root, ['pull', upstream.remote, upstream.merge]);
      record(scope, checkout, `pulled from ${upstream.name}`);
      return answer(checkout, scope.workspace);
    },

    /** G3: to the remote branch the person was shown, never forced. */
    async push(scope: UserGitScope, request: GitRemoteRequest): Promise<GitActionResponse> {
      const checkout = await open(scope);
      ownBranch(checkout.at.branch, 'push');
      const upstream = await confirmedRemote(checkout, request.confirm);
      await run(checkout.root, ['push', upstream.remote, `refs/heads/${upstream.branch}:${upstream.merge}`]);
      return answer(checkout, scope.workspace);
    },
  };
}

export type UserGit = ReturnType<typeof createUserGit>;
