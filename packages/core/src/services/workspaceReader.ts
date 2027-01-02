import { execFile } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import type {
  FileBytesResponse, FileChangeStatus, FileContentResponse, FileFindMatch, FileFindResponse, FileLink, FileTreeEntry, FileTreeResponse, GitDiffFile, GitDiffResponse,
  GitBranchesResponse, GitBranchInfo, GitCommitResponse, GitCommitSummary, GitLogResponse, GitRepoInfo, GitReposResponse,
  GitStatusChange, GitStatusResponse, GitWorktreeInfo, MergePreflightRepo, MergePreflightResponse, OrdewellRefOwner, ReadAt, ReadTarget, ViewScopeKind,
} from '../daemonContract';
import type { IConfig } from '../interfaces/IConfig';
import type { IsolationRun } from '../interfaces/IWorktreeIsolation';
import { savedPatchOf } from '../models/Handoff';
import type { LegacyPlanState } from '../models/Task';
import { openConfined, PathSwappedError } from '../utils/confinedOpen';
import { realPathOf } from '../utils/realPath';
import { contentTypeOf } from './contentType';
import { listSessions, loadChildSession, readSession } from '../utils/sessionStore';
import { readTaskPatch } from '../utils/taskLogStore';
import { augmentedPath, withPath } from '../utils/shellPath';
import { cleanEnv, defaultExecFile, MAX_BUFFER, NO_HOOKS, plainDiff, submodulesUnread, tryGit, type GitExecFn, type GitInvoker, type GitResult } from './gitExec';
import { repoRootOf, SELF_REPO } from './isolationRecord';
import { branchRepairOf, integratedIn, landingsIn } from './LandingLedger';
import { ownWorkBase } from './ownWork';
import { hasGitEntry, workspaceRepoGroup } from './repoGroup';
import { gitIgnored } from './harness/ordewell/tools/search';
import { NEVER_SCANNED } from './worktreeBootstrap';
import { savedRunFault } from './savedRunCheck';
import { stateRootOf } from './stateRoot';
import { insideOf as inside, linkInCommit, LINK_MODE, linkOnDisk, notReadHere, repoHolding, type CommitEntry } from './workspaceLinks';
import {
  allowedPath, diffWithoutRecord, readLandedDiff, readOnlyGitArgs, readSavedPatch, readTaskDiff, taskForkPoint,
  type TaskDiffRead, type TaskDiffResult,
} from './taskDiffRead';

/**
 * The workspace reader (ADR-0064): what a person's own surfaces read of a
 * workspace's files and git, confined to one view scope of one repository.
 * It serves the user principal, so it shares nothing with the planner's
 * envelope (ADR-0008) but `allowedPath`, and it never takes a session's lease.
 */

export type WorkspaceReadErrorCode = 'gone' | 'path_refused' | 'path_not_found' | 'refused';

export class WorkspaceReadError extends Error {
  constructor(readonly code: WorkspaceReadErrorCode, message: string, /** The link the refused path is. */ readonly link?: FileLink) {
    super(message);
    this.name = 'WorkspaceReadError';
  }
}

export interface WorkspaceReaderDeps {
  config: Pick<IConfig, 'workspaceRepos'>;
  resolvePath?: () => Promise<string>;
  exec?: GitExecFn;
  /** The largest file `content` answers with its text; a larger one answers `too-large` (ADR-0064 R5). */
  maxFileBytes?: number;
  /** The largest file `bytes` answers, for a preview; a larger one answers `too-large`. */
  maxPreviewBytes?: number;
}

const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
/**
 * A preview's cap: a short video, a long PDF or a large workbook fits, and the
 * answer, base64 in JSON (a third larger), stays well inside what one read
 * holds in the daemon, main and the renderer at once, and under git's
 * `MAX_BUFFER` for a blob.
 */
export const DEFAULT_MAX_PREVIEW_BYTES = 50 * 1024 * 1024;
const DEFAULT_FIND_LIMIT = 200;
const MAX_FIND_LIMIT = 2000;
const PREVIEW_CHARS = 200;
const DEFAULT_LOG_LIMIT = 50;
const MAX_LOG_LIMIT = 500;
const ORDEWELL_REFS = /^ordewell(-preserved)?\//;
// One field per placeholder, NUL between, a record separator after: a subject holds anything else.
const COMMIT_FORMAT = ['%H', '%P', '%D', '%s', '%an', '%ae', '%aI'].join('%x00') + '%x1e';
const CONFLICTED = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
const SKILLS = '.ordewell/skills';
// Git's own test for a binary file: a NUL among the first 8000 bytes.
const BINARY_SNIFF = 8000;
// What a search of the workspace folder's own files walks before it says it stopped short: git lists a repository's, nothing lists these.
const MAX_FOLDER_FILES = 20000;

/** One resolved view scope: where its files are, read from disk or from one commit. */
interface Scope {
  at: ReadAt;
  /** Absolute, real: the directory the scope's paths are relative to, for a disk scope. */
  root: string | null;
  /** Where git runs for this scope. */
  cwd: string;
  /** The scope root's place in its repository, `/`-terminated or empty. */
  prefix: string;
  /** What the scope's changes are against: the checkout's HEAD, a run's starting commit or a task's fork point. Null on an unborn branch. */
  base: string | null;
  /** Which task changed a path: the task a task scope is, or the run's landings on its integration branch. */
  changedBy: { task: string } | { landings: Array<{ taskId: string; merge: string }> } | null;
  /** Paths Ordewell linked into a task's worktree from the workspace: not the task's work. */
  linked: string[];
  /** The workspace folder that is no repository (ADR-0064 R2): read from disk, and no git runs in it. */
  folder?: true;
}

export interface FindOptions { query: string; text?: boolean; limit?: number }
export interface LogOptions { ref?: string; cursor?: string; limit?: number }
export interface DiffOptions { kind?: 'staged' | 'unstaged'; from?: string; to?: string; path?: string }

const execBuffer = promisify(execFile);

/**
 * A person may name any workspace path but one that leaves the workspace or
 * reaches git's or Ordewell's internals; `.ordewell/skills/` is committed by
 * design (ADR-0024), so it is the one part of `.ordewell` shown (ADR-0064 R3).
 */
export function userPath(file: string): boolean {
  if (allowedPath(file)) return true;
  if (file === SKILLS) return true;
  return file.startsWith(`${SKILLS}/`) && allowedPath(file.slice(SKILLS.length + 1));
}

const SHA = /^[a-f0-9]{40,64}$/;
/** A run's own refs: `ordewell/<run>/…` and `ordewell-preserved/<run>/…`. */
const RUN_OF_REF = /^ordewell(?:-preserved)?\/([^/]+)\//;

function gone(why: string): never {
  throw new WorkspaceReadError('gone', why);
}

/** A directory a person may list: a user path, the root, or `.ordewell` itself, which shows only its skills. */
function listable(dir: string): boolean {
  return dir === '' || dir === '.ordewell' || userPath(dir);
}

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

function nulList(out: string): string[] {
  return out.split('\0').filter(Boolean);
}

/** `git diff --name-status -z`, as path → status letter. */
function nameStatus(out: string): Map<string, FileChangeStatus> {
  const fields = nulList(out);
  const changes = new Map<string, FileChangeStatus>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const letter = fields[i][0];
    changes.set(fields[i + 1], letter === 'A' || letter === 'D' || letter === 'U' ? letter : 'M');
  }
  return changes;
}

function parseCommits(out: string): GitCommitSummary[] {
  return out.split('\x1e').map((r) => r.replace(/^\n/, '')).filter(Boolean).map((record) => {
    const [sha, parents, refs, subject, author, email, date] = record.split('\0');
    return {
      sha, parents: parents ? parents.split(' ') : [], subject, author, email, date,
      refs: refs ? refs.split(', ').flatMap((r) => r.replace(/^tag: /, '').split(' -> ')) : [],
    };
  });
}

/** `upstream:track,nobracket`: "ahead 1, behind 2", "gone" or nothing. */
function trackOf(track: string): { ahead: number; behind: number } {
  return { ahead: Number(/ahead (\d+)/.exec(track)?.[1] ?? 0), behind: Number(/behind (\d+)/.exec(track)?.[1] ?? 0) };
}

/** `worktree list --porcelain`, its fields split by NUL (`-z`) or, from a git older than 2.36, by line. */
function parseWorktrees(out: string, separator: '\0' | RegExp): GitWorktreeInfo[] {
  const worktrees: GitWorktreeInfo[] = [];
  let current: GitWorktreeInfo | null = null;
  for (const field of out.split(separator)) {
    if (field.startsWith('worktree ')) {
      current = { path: field.slice('worktree '.length), branch: null, head: null, main: worktrees.length === 0 };
      worktrees.push(current);
    } else if (current && field.startsWith('HEAD ')) current.head = field.slice(5);
    else if (current && field.startsWith('branch ')) current.branch = field.slice(7).replace(/^refs\/heads\//, '');
  }
  return worktrees;
}

function byKindThenName(a: FileTreeEntry, b: FileTreeEntry): number {
  const dirA = a.kind === 'directory' || a.kind === 'repository';
  const dirB = b.kind === 'directory' || b.kind === 'repository';
  if (dirA !== dirB) return dirA ? -1 : 1;
  const [x, y] = [a.name.toLowerCase(), b.name.toLowerCase()];
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * A folder as the file system names it, to compare the names a run's record,
 * its state root and git give one place: on Windows a record may hold an 8.3
 * short name where git prints the long one, which the JS realpath keeps apart.
 */
function realOrSelf(file: string): string {
  try {
    return realPathOf(file);
  } catch {
    return path.resolve(file);
  }
}

/**
 * The first `size` bytes of a checked real path, the size its stat gave: a file that grows
 * between the stat and the read is not read past the cap it was checked against.
 */
function readAtMost(file: string, size: number): Buffer {
  const fd = openConfined(file, fs.constants.O_RDONLY);
  try {
    const buffer = Buffer.alloc(size);
    let filled = 0;
    while (filled < size) {
      const read = fs.readSync(fd, buffer, filled, size - filled, filled);
      if (read === 0) break;
      filled += read;
    }
    return filled === size ? buffer : buffer.subarray(0, filled);
  } finally {
    fs.closeSync(fd);
  }
}

function refusePath(file: string): never {
  throw new WorkspaceReadError('path_refused', `Refused path "${file}": name a workspace-relative path, without traversal, git's internals or Ordewell's state.`);
}

export function createWorkspaceReader(deps: WorkspaceReaderDeps) {
  const maxFileBytes = deps.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxPreviewBytes = deps.maxPreviewBytes ?? DEFAULT_MAX_PREVIEW_BYTES;
  const baseExec = deps.exec ?? defaultExecFile;
  // No hook runs, no optional lock is taken, nothing is fetched: a read leaves the repository as it found it (ADR-0064 R6).
  // No submodule's files are compared either, under that submodule's own config.
  const invoker: GitInvoker = {
    resolvePath: deps.resolvePath ?? (() => augmentedPath()),
    exec: submodulesUnread((file, args, opts) => baseExec(file, [...NO_HOOKS, ...args], { ...opts, env: { ...opts.env, GIT_OPTIONAL_LOCKS: '0' } })),
  };

  async function gitOut(cwd: string, args: string[]): Promise<string> {
    const result = await tryGit(invoker, cwd, [...await readOnlyGitArgs(invoker, cwd), ...args]);
    if (!result.ok) throw new Error(`git ${args[0]} failed: ${result.stderr.trim() || String(result.code ?? 'unknown error')}`);
    return result.stdout;
  }

  /**
   * `-z` keeps a path holding a line break whole, but arrived in git 2.36, and
   * older git (Ubuntu 22.04's 2.34) refuses it, which failed the whole Git
   * view. That refusal is read from the second attempt succeeding, not from
   * stderr, whose wording git translates.
   */
  async function worktreesOf(cwd: string): Promise<GitWorktreeInfo[]> {
    try {
      return parseWorktrees(await gitOut(cwd, ['worktree', 'list', '--porcelain', '-z']), '\0');
    } catch (error) {
      const lines = await gitOut(cwd, ['worktree', 'list', '--porcelain']).catch(() => { throw error; });
      return parseWorktrees(lines, /\r?\n/);
    }
  }

  /** A blob's bytes: the string seam would mangle a binary file. */
  async function blobBytes(cwd: string, object: string): Promise<Buffer> {
    const env = withPath(cleanEnv(), await invoker.resolvePath());
    const common = await readOnlyGitArgs(invoker, cwd);
    const { stdout } = await execBuffer('git', [...NO_HOOKS, ...common, 'cat-file', 'blob', object], {
      cwd, env: { ...env, GIT_OPTIONAL_LOCKS: '0' }, encoding: 'buffer', maxBuffer: MAX_BUFFER, windowsHide: true,
    });
    return stdout;
  }

  function repoOf(target: ReadTarget): string {
    const group = workspaceRepoGroup(target.workspace, deps.config.workspaceRepos);
    if (target.repo !== undefined) {
      if (!group.includes(target.repo)) throw new WorkspaceReadError('refused', `No repository "${target.repo}" in this workspace: it has ${group.map((r) => `"${r}"`).join(', ') || 'none'}.`);
      return target.repo;
    }
    if (group.length === 1) return group[0];
    throw new WorkspaceReadError('refused', group.length === 0 ? 'This workspace holds no repository.' : `Name a repository: this workspace has ${group.length}.`);
  }

  /**
   * Whether a target names the workspace folder itself where that folder is no
   * repository: an explicit `.` beside the repositories it holds, or in a
   * folder that holds none (ADR-0064 R2). Naming no repository stays refused.
   */
  function namesFolder(target: Pick<ReadTarget, 'workspace' | 'repo'>): boolean {
    return target.repo === SELF_REPO && !workspaceRepoGroup(target.workspace, deps.config.workspaceRepos).includes(SELF_REPO);
  }

  function folderScope(target: ReadTarget): Scope {
    if ((target.scope ?? 'checkout') !== 'checkout') {
      throw new WorkspaceReadError('refused', 'The workspace folder is not a repository, so it has no integration branch or task worktree: pick one of its repositories.');
    }
    const root = fs.realpathSync(target.workspace);
    return {
      at: { repo: SELF_REPO, scope: 'checkout', source: 'disk', commit: null, branch: null },
      root, cwd: root, prefix: '', base: null, changedBy: null, linked: [], folder: true,
    };
  }

  function notRepository(): never {
    throw new WorkspaceReadError('refused', 'The workspace folder is not a repository: pick one of its repositories for its git.');
  }

  async function checkoutScope(target: ReadTarget, repo: string): Promise<Scope> {
    const root = fs.realpathSync(repoRootOf(target.workspace, repo));
    const prefix = repo === SELF_REPO ? (await gitOut(root, ['rev-parse', '--show-prefix'])).trim() : '';
    const head = await tryGit(invoker, root, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
    const branch = await tryGit(invoker, root, ['symbolic-ref', '-q', '--short', 'HEAD']);
    return {
      at: { repo, scope: 'checkout', source: 'disk', commit: head.ok ? head.stdout.trim() : null, branch: branch.ok ? branch.stdout.trim() : null },
      root, cwd: root, prefix, base: head.ok ? head.stdout.trim() : null, changedBy: null, linked: [],
    };
  }

  /**
   * A session's saved run, read from its record on disk without adopting the
   * session (ADR-0064 R4), so a pre-upgrade run stays unnamed: nothing here
   * reads whose it is, and naming it reads every session file (ADR-0013).
   */
  function savedRun(workspace: string, sessionId: string): { plan: LegacyPlanState; run: IsolationRun | undefined } {
    const loaded = readSession(sessionId, workspace);
    if (!loaded) gone(`No session "${sessionId}" is saved in this workspace.`);
    const run = loaded.plan.isolation?.run;
    // Every path read below is anchored to the record's roots, so they are held to this workspace's first.
    const fault = run ? savedRunFault(run, { workspaceRoot: workspace }) : null;
    if (fault) gone(`The run session "${sessionId}" saved is not one of this workspace's: ${fault}.`);
    return { plan: loaded.plan, run };
  }

  /** A child plan's, kept with its root's session: its run works in a task's worktree, under this workspace's state root. */
  function savedChildRun(workspace: string, rootSessionId: string, sessionId: string): { plan: LegacyPlanState; run: IsolationRun | undefined } {
    const loaded = loadChildSession({ baseDir: workspace, rootSessionId, sessionId });
    if (!loaded) gone(`No child plan "${sessionId}" is saved under session "${rootSessionId}".`);
    const run = loaded.plan.isolation?.run;
    const fault = run ? savedRunFault(run, { stateRoot: workspace }) : null;
    if (fault) gone(`The run child plan "${sessionId}" saved is not one of this workspace's: ${fault}.`);
    return { plan: loaded.plan, run };
  }

  function runOf(target: ReadTarget, repo: string): { run: IsolationRun; repo: IsolationRun['repos'][number] } {
    if (!target.sessionId) throw new WorkspaceReadError('refused', `Name the session whose ${target.scope ?? 'checkout'} scope to read.`);
    const { run } = savedRun(target.workspace, target.sessionId);
    if (!run) gone(`Session "${target.sessionId}" has no isolated run: it has no integration branch or task worktrees.`);
    const entry = run.repos.find((r) => r.path === repo);
    if (!entry) gone(`The run of session "${target.sessionId}" does not cover repository ${repo}.`);
    // The record is on disk, where a task can write: a repository it names outside the run's state root is not the run's.
    if (!fs.existsSync(entry.root) || !inside(realOrSelf(stateRootOf(run)), realOrSelf(entry.root))) gone(`Repository ${repo} of this run is no longer where its record says.`);
    return { run, repo: entry };
  }

  async function branchTip(cwd: string, branch: string): Promise<string | null> {
    const tip = await tryGit(invoker, cwd, ['rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`]);
    return tip.ok ? tip.stdout.trim() : null;
  }

  async function prefixOf(cwd: string, repo: string): Promise<string> {
    return repo === SELF_REPO ? (await gitOut(cwd, ['rev-parse', '--show-prefix'])).trim() : '';
  }

  async function integrationScope(target: ReadTarget, repo: string): Promise<Scope> {
    const { run, repo: entry } = runOf(target, repo);
    const commit = await branchTip(entry.root, entry.integrationBranch);
    if (commit === null) gone(`The integration branch ${entry.integrationBranch} is gone: the run was merged or discarded.`);
    const landings = landingsIn(run, repo).filter(({ merge }) => SHA.test(merge));
    // What the run took in from the user's branch is no change of its own (ADR-0013).
    const base = await ownWorkBase(invoker, run, entry);
    return {
      at: { repo, scope: 'integration', source: 'commit', commit, branch: entry.integrationBranch },
      root: null, cwd: entry.root, prefix: await prefixOf(entry.root, repo), base: SHA.test(base) ? base : null,
      changedBy: { landings }, linked: [],
    };
  }

  /** A task's worktree while it is there, else its branch; once both are gone, `gone` (ADR-0064 R2). */
  async function taskScope(target: ReadTarget, repo: string): Promise<Scope> {
    if (!target.taskId) throw new WorkspaceReadError('refused', 'Name the task whose scope to read.');
    const { run, repo: runRepo } = runOf(target, repo);
    const record = run.tasks[target.taskId];
    if (!record) gone(`Task "${target.taskId}" has no worktree or branch in this run.`);
    // Ordewell runs no git in a read-only task's worktree, which its sealed runs may have written (ADR-0046); its report is its result.
    if (record.readOnly) gone(`Task "${target.taskId}" is read-only: Ordewell reads nothing from its worktree. Its report is its result.`);
    const entry = record.repos[repo];
    if (!entry) gone(`Task "${target.taskId}" has no share of repository ${repo}.`);
    const prefix = await prefixOf(runRepo.root, repo);
    const start = entry.baseRef && SHA.test(entry.baseRef) ? entry.baseRef : null;
    // What the task took in from its siblings is theirs: its changes start at its fork point, as its diff's do (ADR-0013).
    const forkOf = async (cwd: string, head: string): Promise<string | null> => start === null || branchRepairOf(run, record.taskId) ? start
      : taskForkPoint(invoker, cwd, await readOnlyGitArgs(invoker, cwd), { start, head, landedTip: entry.landedTip, ...(record.status === 'merged' ? {} : { integrated: integratedIn(run, repo) }) });
    const changedBy = { task: record.taskId };
    if (record.status !== 'merged' && fs.existsSync(entry.worktree)) {
      const worktree = fs.realpathSync(entry.worktree);
      if (!inside(realOrSelf(stateRootOf(run)), realOrSelf(worktree))) gone(`The worktree of task "${target.taskId}" is no longer where its record says.`);
      const toplevel = await tryGit(invoker, worktree, ['rev-parse', '--show-toplevel']);
      if (!toplevel.ok || realOrSelf(toplevel.stdout.trim()) !== realOrSelf(worktree)) gone(`The worktree of task "${target.taskId}" is no longer a repository.`);
      const root = fs.realpathSync(path.join(worktree, prefix));
      const head = await tryGit(invoker, root, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
      return {
        at: { repo, scope: 'task', source: 'disk', commit: head.ok ? head.stdout.trim() : null, branch: record.branch },
        root, cwd: root, prefix, base: head.ok ? await forkOf(root, 'HEAD') : start, changedBy, linked: entry.linked,
      };
    }
    const commit = await branchTip(runRepo.root, record.branch);
    if (commit === null) gone(`Task "${target.taskId}" is gone: its worktree was pruned and its branch ${record.branch} deleted.`);
    return {
      at: { repo, scope: 'task', source: 'commit', commit, branch: record.branch },
      root: null, cwd: runRepo.root, prefix, base: await forkOf(runRepo.root, commit), changedBy, linked: [],
    };
  }

  /** A target's scope: the workspace folder only where `folder` allows it, since every git read needs a repository. */
  async function scopeOf(target: ReadTarget, folder = false): Promise<Scope> {
    if (namesFolder(target)) return folder ? folderScope(target) : notRepository();
    const kind: ViewScopeKind = target.scope ?? 'checkout';
    const repo = repoOf(target);
    if (kind === 'checkout') return checkoutScope(target, repo);
    if (kind === 'integration') return integrationScope(target, repo);
    if (kind === 'task') return taskScope(target, repo);
    throw new WorkspaceReadError('refused', `Unknown scope "${String(kind)}".`);
  }

  /** Which task changed each path below `spec`, by the scope's record: the last landing that touched it wins. */
  async function changersOf(scope: Scope, spec: string[], changed: Iterable<string>): Promise<Map<string, string>> {
    const by = new Map<string, string>();
    if (scope.changedBy === null) return by;
    if ('task' in scope.changedBy) {
      for (const file of changed) by.set(file, scope.changedBy.task);
      return by;
    }
    for (const { taskId, merge } of scope.changedBy.landings) {
      const parent = await tryGit(invoker, scope.cwd, ['rev-parse', '--verify', '-q', `${merge}^1`]);
      if (!parent.ok) continue;
      const files = await gitOut(scope.cwd, ['diff', '--no-ext-diff', '--no-renames', '--relative', '--name-only', '-z', parent.stdout.trim(), merge, '--', ...spec]);
      for (const file of nulList(files)) by.set(file, taskId);
    }
    return by;
  }

  /**
   * The real path of `file` on a disk scope, refused when it leaves the scope
   * root or resolves onto a refused path. It is judged as the disk spells it,
   * so a name in another case is not taken for another file.
   */
  function onDisk(scope: { root: string }, file: string, allowed: (rel: string) => boolean = userPath): string {
    const root = realPathOf(scope.root);
    let real: string;
    try {
      real = realPathOf(path.join(root, file));
    } catch {
      throw new WorkspaceReadError('path_not_found', `No file "${file}" in this scope.`);
    }
    const rel = path.relative(root, real).split(path.sep).join('/');
    if (!inside(root, real) || (rel !== '' && !allowed(rel))) refusePath(file);
    return real;
  }

  /** What changed below `dir` against the scope's base, by path relative to the scope root, and its untracked files. */
  async function changesBelow(scope: Scope, dir: string): Promise<{ changed: Map<string, FileChangeStatus>; untracked: string[] }> {
    const spec = dir === '' ? ['.'] : [`:(literal)${dir}`];
    const base = scope.base ?? EMPTY_TREE;
    const to = scope.root === null && scope.at.commit !== null ? [scope.at.commit] : [];
    const changed = nameStatus(await gitOut(scope.cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--relative', '--name-status', '-z', base, ...to, '--', ...spec]));
    const untracked = scope.root === null ? [] : nulList(await gitOut(scope.cwd, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...spec]))
      .filter((file) => !scope.linked.some((link) => file === link || file.startsWith(`${link}/`)));
    return { changed, untracked };
  }

  /** Which of `paths` git ignores, a directory named with its trailing slash. */
  async function ignoredOf(cwd: string, paths: string[]): Promise<Set<string>> {
    if (paths.length === 0) return new Set();
    const common = await readOnlyGitArgs(invoker, cwd);
    const result = await tryGit(invoker, cwd, [...common, 'check-ignore', '-z', '--stdin'], paths.join('\0') + '\0');
    // Exit 1 is git's "none of them".
    if (!result.ok && result.code !== 1) throw new Error(`git check-ignore failed: ${result.stderr.trim()}`);
    return new Set(nulList(result.stdout));
  }

  async function tree(target: ReadTarget, dir: string): Promise<FileTreeResponse> {
    const rel = dir.split('\\').join('/').replace(/\/+$/, '');
    if (!listable(rel)) refusePath(dir);
    const scope = await scopeOf(target, true);
    const join = (name: string) => (rel === '' ? name : `${rel}/${name}`);
    const entries = scope.root === null ? await entriesAt(scope, rel, dir) : entriesOnDisk({ ...scope, root: scope.root }, rel, dir);
    const linkOf = linksOf(target, scope);
    for (const entry of entries) {
      const link = entry.kind === 'symlink' ? await linkOf(entry.path) : undefined;
      if (link) entry.link = link;
    }
    if (scope.folder) return { at: scope.at, dir: rel, entries: (await markIgnoredInRepo(target, rel, entries)).sort(byKindThenName) };
    const { changed, untracked } = await changesBelow(scope, rel);
    const childOf = (file: string): string | null => {
      const below = rel === '' ? file : file.startsWith(`${rel}/`) ? file.slice(rel.length + 1) : null;
      return below === null ? null : below.split('/')[0];
    };
    const statuses = new Map<string, FileChangeStatus>();
    const changers = await changersOf(scope, rel === '' ? ['.'] : [`:(literal)${rel}`], [...changed.keys(), ...untracked]);
    // A directory is credited to a task only when that task alone changed what is below it.
    const changerOf = new Map<string, string | null>();
    for (const [file, taskId] of changers) {
      const child = childOf(file);
      if (child === null || !(changed.has(file) || untracked.includes(file))) continue;
      changerOf.set(child, changerOf.has(child) && changerOf.get(child) !== taskId ? null : taskId);
    }
    for (const [file, status] of changed) {
      const child = childOf(file);
      if (child === null) continue;
      const direct = join(child) === file;
      statuses.set(child, direct ? status : 'M');
      // A file deleted from disk is still listed, so a person sees what went.
      if (direct && status === 'D' && !entries.some((e) => e.name === child)) entries.push({ name: child, path: file, kind: 'file', ignored: false });
    }
    for (const file of untracked) {
      const child = childOf(file);
      if (child !== null && !statuses.has(child)) statuses.set(child, '?');
    }
    // A commit holds no ignored file but one forced in, and the rules on disk are not the commit's.
    const ignored = scope.root === null ? new Set<string>() : await ignoredOf(scope.cwd, checkable(entries));
    for (const entry of entries) {
      const status = statuses.get(entry.name);
      if (status) entry.status = status;
      const taskId = status ? changerOf.get(entry.name) : undefined;
      if (taskId) entry.taskId = taskId;
      entry.ignored = ignored.has(entry.path) || ignored.has(`${entry.path}/`);
    }
    return { at: scope.at, dir: rel, entries: entries.sort(byKindThenName) };
  }

  /** The workspace's repositories by their real folders, spelled as `onDisk` spells the paths they are compared with. */
  function repoRoots(workspace: string): Array<{ repo: string; root: string }> {
    return workspaceRepoGroup(workspace, deps.config.workspaceRepos).map((repo) => ({ repo, root: realPathOf(repoRootOf(workspace, repo)) }));
  }

  /**
   * What follows a scope's links, for one answer. A checkout's may lead to
   * another repository of the workspace; a run's own never leave its scope,
   * so none shows the user's checkout as if it were the task's version.
   */
  function linksOf(target: ReadTarget, scope: Scope): (file: string) => Promise<FileLink | undefined> {
    if (scope.root !== null) {
      const root = realPathOf(scope.root);
      const workspace = scope.at.scope === 'checkout' ? { root: realPathOf(target.workspace), repos: repoRoots(target.workspace) } : undefined;
      const where = workspace ? 'the workspace' : 'the task\'s worktree';
      return async (file) => linkOnDisk({ repo: scope.at.repo, root, where, workspace }, file, userPath);
    }
    let read: ReturnType<typeof commitTree> | undefined;
    const where = scope.at.scope === 'task' ? 'the task\'s branch' : 'the integration branch';
    return async (file) => linkInCommit({ repo: scope.at.repo, where, ...(await (read ??= commitTree(scope))) }, file, userPath);
  }

  /** Every entry of a commit scope, and what its links hold: a link may lead through any of them. */
  async function commitTree(scope: Scope): Promise<{ entries: Map<string, CommitEntry>; textOf(object: string): string | undefined }> {
    const rows = scope.at.commit === null ? [] : lsRows(await gitOut(scope.cwd, ['ls-tree', '-r', '-t', '-z', scope.at.commit, '--', '.']));
    const links = [...new Set(rows.filter((r) => r.mode === LINK_MODE).map((r) => r.object))];
    const texts = new Map<string, string>();
    if (links.length > 0) {
      const batch = await tryGit(invoker, scope.cwd, [...await readOnlyGitArgs(invoker, scope.cwd), 'cat-file', '--batch'], `${links.join('\n')}\n`);
      if (!batch.ok) throw new Error(`git cat-file failed: ${batch.stderr.trim()}`);
      let rest = Buffer.from(batch.stdout, 'utf8');
      for (const object of links) {
        const end = rest.indexOf(0x0a);
        const size = Number(new RegExp(`^${object} blob (\\d+)$`).exec(rest.subarray(0, end).toString('utf8'))?.[1] ?? NaN);
        // A name that is no UTF-8 decodes to another length: what follows it cannot be placed, and reads as a link to nowhere.
        if (Number.isNaN(size)) break;
        texts.set(object, rest.subarray(end + 1, end + 1 + size).toString('utf8'));
        rest = rest.subarray(end + 1 + size + 1);
      }
    }
    return { entries: new Map(rows.map((r) => [r.path, r])), textOf: (object) => texts.get(object) };
  }

  /** The entries git is asked about, a directory named with its trailing slash. */
  function checkable(entries: FileTreeEntry[]): string[] {
    return entries.filter((e) => e.kind !== 'symlink').map((e) => (e.kind === 'file' ? e.path : `${e.path}/`));
  }

  /**
   * The workspace folder's entries below one of its repositories, marked as
   * that repository's rules ignore them; the folder itself has no rules, and
   * its changes are each repository's to show.
   */
  async function markIgnoredInRepo(target: ReadTarget, rel: string, entries: FileTreeEntry[]): Promise<FileTreeEntry[]> {
    const repo = workspaceRepoGroup(target.workspace, deps.config.workspaceRepos).find((r) => rel.startsWith(`${r}/`) || rel === r);
    if (repo === undefined) {
      // A repository in the folder has rules of its own, whatever the folder's say of it.
      const root = fs.realpathSync(target.workspace);
      const loose = await looseIgnored(root, checkable(entries.filter((e) => e.kind !== 'repository')));
      for (const entry of entries) entry.ignored = loose.has(path.join(root, entry.path));
      return entries;
    }
    const inRepo = (file: string) => file.slice(repo.length + 1);
    const ignored = await ignoredOf(fs.realpathSync(repoRootOf(target.workspace, repo)), checkable(entries).map(inRepo));
    for (const entry of entries) entry.ignored = ignored.has(inRepo(entry.path)) || ignored.has(`${inRepo(entry.path)}/`);
    return entries;
  }

  /** Which of `paths`, outside every repository of the folder `root`, its `.gitignore` files hide, as absolute paths. */
  async function looseIgnored(root: string, paths: string[]): Promise<Set<string>> {
    const env = withPath(cleanEnv(), await invoker.resolvePath());
    return gitIgnored(paths.map((file) => `${root}/${file}`), root, env, new AbortController().signal);
  }

  function entriesOnDisk(scope: Scope & { root: string }, rel: string, dir: string): FileTreeEntry[] {
    const real = rel === '' ? scope.root : onDisk(scope, rel, listable);
    if (!fs.statSync(real).isDirectory()) throw new WorkspaceReadError('path_not_found', `"${dir}" is not a directory.`);
    const entries: FileTreeEntry[] = [];
    for (const dirent of fs.readdirSync(real, { withFileTypes: true })) {
      const entryPath = rel === '' ? dirent.name : `${rel}/${dirent.name}`;
      const shown = userPath(entryPath) || (entryPath === '.ordewell' && fs.existsSync(path.join(scope.root, SKILLS)));
      if (!shown) continue;
      const kind: FileTreeEntry['kind'] = dirent.isSymbolicLink() ? 'symlink'
        : dirent.isDirectory() ? (hasGitEntry(path.join(real, dirent.name)) ? 'repository' : 'directory') : 'file';
      entries.push({ name: dirent.name, path: entryPath, kind, ignored: false });
    }
    return entries;
  }

  function lsRows(out: string): Array<{ mode: string; type: string; object: string; path: string }> {
    return nulList(out).flatMap((row) => {
      const match = /^(\d+) (\w+) ([a-f0-9]+)\t([\s\S]+)$/.exec(row);
      return match ? [{ mode: match[1], type: match[2], object: match[3], path: match[4] }] : [];
    });
  }

  /** `ls-tree -z` of one path or one directory's children, relative to the scope root. */
  async function treeEntries(scope: Scope, spec: string): Promise<Array<{ mode: string; type: string; object: string; path: string }>> {
    if (scope.at.commit === null) return [];
    return lsRows(await gitOut(scope.cwd, ['ls-tree', '-z', scope.at.commit, '--', spec]));
  }

  /** A side of a task's diff, shown as `content` shows a file of a commit: a link, a large file and a binary one are not. */
  async function sideAt(cwd: string, commit: string, file: string): Promise<string | null | undefined> {
    const [blob] = lsRows(await gitOut(cwd, ['ls-tree', '-z', '--full-tree', commit, '--', file]));
    if (!blob || blob.path !== file) return null;
    if (blob.mode === '120000' || blob.type !== 'blob') return undefined;
    if (Number((await gitOut(cwd, ['cat-file', '-s', blob.object])).trim()) > maxFileBytes) return undefined;
    return textOf(await blobBytes(cwd, blob.object));
  }

  async function entriesAt(scope: Scope, rel: string, dir: string): Promise<FileTreeEntry[]> {
    if (rel !== '') {
      const [self] = await treeEntries(scope, rel);
      if (!self) throw new WorkspaceReadError('path_not_found', `No directory "${dir}" in this scope.`);
      if (self.type !== 'tree') throw new WorkspaceReadError('path_not_found', `"${dir}" is not a directory.`);
    }
    const listed = await treeEntries(scope, rel === '' ? './' : `${rel}/`);
    const skills = rel === '' && (await treeEntries(scope, SKILLS)).length > 0;
    const entries: FileTreeEntry[] = [];
    for (const item of listed) {
      if (!(userPath(item.path) || (item.path === '.ordewell' && skills))) continue;
      const kind: FileTreeEntry['kind'] = item.mode === '120000' ? 'symlink' : item.type === 'tree' ? 'directory' : item.type === 'commit' ? 'repository' : 'file';
      entries.push({ name: item.path.slice(item.path.lastIndexOf('/') + 1), path: item.path, kind, ignored: false });
    }
    return entries;
  }

  function limitOf(limit: number | undefined): number {
    return Math.max(1, Math.min(MAX_FIND_LIMIT, Math.floor(limit ?? DEFAULT_FIND_LIMIT)));
  }

  /** Quick open matches names; a text search reads what git would, ignored files left out (ADR-0064 R5). */
  async function find(target: ReadTarget, options: FindOptions): Promise<FileFindResponse> {
    const scope = await scopeOf(target, true);
    const limit = limitOf(options.limit);
    const query = options.query;
    if (query.trim() === '') throw new WorkspaceReadError('refused', 'Name something to find.');
    if (scope.folder) return findInFolder(target, scope, options, limit);
    const matches: FileFindMatch[] = [];
    let truncated = false;
    if (options.text) {
      const where = scope.root !== null ? ['--untracked', '--exclude-standard'] : [];
      const object = scope.root !== null ? [] : [scope.at.commit ?? EMPTY_TREE];
      const grep = async (cap: string[]) => tryGit(invoker, scope.cwd, [
        ...await readOnlyGitArgs(invoker, scope.cwd), 'grep', ...where, '-I', '-n', '-z', '-i', '-F', '--no-color', '--no-column', '--full-name',
        ...cap, '-e', query, ...object, '--', '.',
      ]);
      const found = (answer: GitResult): boolean => answer.ok || answer.code === 1;
      // The cap is per file and only saves reading: the loop below stops at the
      // limit. Git before 2.38 (Ubuntu 22.04's 2.34) refuses it, which, as with
      // `worktree list -z`, the uncapped search succeeding says, not git's
      // translated stderr.
      let result = await grep([`--max-count=${limit + 1}`]);
      if (!found(result)) {
        const uncapped = await grep([]);
        if (found(uncapped)) result = uncapped;
      }
      if (!found(result)) throw new Error(`git grep failed: ${result.stderr.trim()}`);
      for (const line of result.stdout.split('\n')) {
        const [named, number, ...rest] = line.split('\0');
        if (number === undefined) continue;
        const repoPath = object.length ? named.slice(object[0].length + 1) : named;
        const file = repoPath.startsWith(scope.prefix) ? repoPath.slice(scope.prefix.length) : null;
        if (file === null || !userPath(file)) continue;
        if (matches.length === limit) { truncated = true; break; }
        matches.push({ path: file, line: Number(number), preview: rest.join('\0').trim().slice(0, PREVIEW_CHARS) });
      }
      return { at: scope.at, query, mode: 'text', matches, truncated };
    }
    const needle = query.toLowerCase();
    const linkOf = linksOf(target, scope);
    const { files, isLink } = await filesOf(scope);
    for (const file of files) {
      if (!file.toLowerCase().includes(needle) || !userPath(file)) continue;
      if (matches.length === limit) { truncated = true; break; }
      const link = isLink(file) ? await linkOf(file) : undefined;
      matches.push({ path: file, ...(link ? { link } : {}) });
    }
    return { at: scope.at, query, mode: 'name', matches, truncated };
  }

  /**
   * A search of the workspace folder: its own files walked from disk, then each
   * repository's as that repository's search finds them, so what git ignores
   * there stays left out.
   */
  async function findInFolder(target: ReadTarget, scope: Scope & { folder?: true }, options: FindOptions, limit: number): Promise<FileFindResponse> {
    const root = scope.root as string;
    const repos = workspaceRepoGroup(target.workspace, deps.config.workspaceRepos);
    const mode = options.text ? 'text' : 'name';
    const needle = options.query.toLowerCase();
    const matches: FileFindMatch[] = [];
    const walked = looseFiles(root, new Set(repos));
    const ignored = await looseIgnored(root, walked.files);
    const linkOf = linksOf(target, scope);
    let truncated = walked.truncated;
    const add = (match: FileFindMatch): boolean => {
      if (matches.length === limit) { truncated = true; return false; }
      matches.push(match);
      return true;
    };
    outer: for (const file of walked.files) {
      if (ignored.has(path.join(root, file))) continue;
      if (!options.text) {
        if (!file.toLowerCase().includes(needle)) continue;
        const link = walked.links.has(file) ? await linkOf(file) : undefined;
        if (!add({ path: file, ...(link ? { link } : {}) })) break;
        continue;
      }
      // Its text is the file's it leads to, found there, or none a search may read.
      if (walked.links.has(file)) continue;
      for (const match of textMatches(path.join(root, file), file, needle)) if (!add(match)) break outer;
    }
    for (const repo of repos) {
      if (truncated) break;
      const found = await find({ workspace: target.workspace, repo }, { ...options, limit: Math.max(1, limit - matches.length) });
      for (const match of found.matches) if (!add({ ...match, path: `${repo}/${match.path}` })) break;
      if (found.truncated) truncated = true;
    }
    return { at: scope.at, query: options.query, mode, matches, truncated };
  }

  /** The workspace folder's files outside its repositories, its links named among them and never followed, nor what is never scanned. */
  function looseFiles(root: string, repos: ReadonlySet<string>): { files: string[]; links: Set<string>; truncated: boolean } {
    const files: string[] = [];
    const links = new Set<string>();
    const visit = (rel: string): boolean => {
      let dirents: fs.Dirent[];
      try {
        dirents = fs.readdirSync(rel === '' ? root : path.join(root, rel), { withFileTypes: true });
      } catch {
        return true;
      }
      dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const dirent of dirents) {
        const file = rel === '' ? dirent.name : `${rel}/${dirent.name}`;
        if (dirent.isDirectory()) {
          if (NEVER_SCANNED.has(dirent.name) || repos.has(file) || !listable(file)) continue;
          if (!visit(file)) return false;
        } else if ((dirent.isFile() || dirent.isSymbolicLink()) && userPath(file)) {
          if (files.length === MAX_FOLDER_FILES) return false;
          files.push(file);
          if (dirent.isSymbolicLink()) links.add(file);
        }
      }
      return true;
    };
    const whole = visit('');
    return { files, links, truncated: !whole };
  }

  /** The lines of a text file holding `needle`, case folded as git grep -i folds it; a binary or too large file holds none. */
  function textMatches(full: string, file: string, needle: string): FileFindMatch[] {
    let bytes: Buffer;
    try {
      if (fs.statSync(full).size > maxFileBytes) return [];
      bytes = fs.readFileSync(full);
    } catch {
      return [];
    }
    if (bytes.subarray(0, BINARY_SNIFF).includes(0)) return [];
    const matches: FileFindMatch[] = [];
    bytes.toString('utf8').split(/\r?\n/).forEach((line, index) => {
      if (line.toLowerCase().includes(needle)) matches.push({ path: file, line: index + 1, preview: line.trim().slice(0, PREVIEW_CHARS) });
    });
    return matches;
  }

  /** Every file of the scope, relative to its root: what git tracks or would, on disk; what the commit holds, otherwise. */
  async function filesOf(scope: Scope): Promise<{ files: string[]; isLink(file: string): boolean }> {
    if (scope.root === null) {
      const rows = scope.at.commit === null ? [] : lsRows(await gitOut(scope.cwd, ['ls-tree', '-r', '-z', scope.at.commit, '--', '.']));
      const links = new Set(rows.filter((r) => r.mode === LINK_MODE).map((r) => r.path));
      return { files: rows.map((r) => r.path), isLink: (file) => links.has(file) };
    }
    const root = scope.root;
    const listed = nulList(await gitOut(scope.cwd, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate', '--', '.']));
    const stat = (file: string) => fs.lstatSync(path.join(root, file), { throwIfNoEntry: false });
    // A link to nowhere is there, as the tree lists it.
    return { files: [...new Set(listed)].filter((file) => stat(file) !== undefined), isLink: (file) => stat(file)?.isSymbolicLink() === true };
  }

  async function status(target: ReadTarget): Promise<GitStatusResponse> {
    const scope = await scopeOf(target);
    if (scope.root === null) throw new WorkspaceReadError('refused', 'A scope read from a commit has no working tree status.');
    const fields = nulList(await gitOut(scope.cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.']));
    const answer: GitStatusResponse = { at: scope.at, staged: [], unstaged: [], untracked: [], conflicted: [] };
    const local = (file: string) => (file.startsWith(scope.prefix) ? file.slice(scope.prefix.length) : null);
    for (let i = 0; i < fields.length; i++) {
      const xy = fields[i].slice(0, 2);
      const file = local(fields[i].slice(3));
      // A rename or copy carries its source as the next field.
      const from = /[RC]/.test(xy) ? local(fields[++i]) : null;
      // Git finds one in the working tree only for a new file added with `git add -N`. It is shown as the
      // deletion and the addition it is in the diff: each is staged and discarded by its own name.
      if (xy[1] === 'R' && from !== null && userPath(from)) answer.unstaged.push({ path: from, status: 'D' });
      if (file === null || !userPath(file)) continue;
      if (xy === '??') answer.untracked.push(file);
      else if (CONFLICTED.has(xy)) answer.conflicted.push(file);
      else {
        if (xy[0] !== ' ') answer.staged.push({ path: file, status: xy[0], ...(from !== null ? { from } : {}) });
        if (xy[1] !== ' ') answer.unstaged.push({ path: file, status: /[RC]/.test(xy[1]) ? 'A' : xy[1] });
      }
    }
    const byPath = (a: GitStatusChange, b: GitStatusChange) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    answer.staged.sort(byPath);
    answer.unstaged.sort(byPath);
    answer.untracked.sort();
    answer.conflicted.sort();
    return answer;
  }

  /** A ref a person names, as the commit it is now: never an option git would read, never a range. */
  async function commitOf(scope: Scope, ref: string): Promise<string> {
    if (ref === '' || ref.startsWith('-') || ref.includes('..') || /[\s\0]/.test(ref)) throw new WorkspaceReadError('refused', `Refused ref "${ref}".`);
    const resolved = await tryGit(invoker, scope.cwd, ['rev-parse', '--verify', '-q', '--end-of-options', `${ref}^{commit}`]);
    if (!resolved.ok) throw new WorkspaceReadError('path_not_found', `No commit "${ref}" in repository ${scope.at.repo}.`);
    return resolved.stdout.trim();
  }

  async function diff(target: ReadTarget, options: DiffOptions): Promise<GitDiffResponse> {
    const file = options.path === undefined ? undefined : checked(options.path);
    const scope = await scopeOf(target);
    let range: string[];
    let from: string | null;
    let to: string | null;
    if (options.from !== undefined || options.to !== undefined) {
      from = options.from !== undefined ? await commitOf(scope, options.from) : scope.base;
      to = options.to !== undefined ? await commitOf(scope, options.to) : scope.root === null ? scope.at.commit : null;
      range = [from ?? EMPTY_TREE, ...(to !== null ? [to] : [])];
    } else if (options.kind !== undefined) {
      if (scope.at.scope !== 'checkout') throw new WorkspaceReadError('refused', 'Only the checkout has an index to diff.');
      from = options.kind === 'staged' ? scope.base : null;
      to = null;
      range = options.kind === 'staged' ? ['--cached', scope.base ?? EMPTY_TREE] : [];
    } else {
      from = scope.base;
      to = scope.root === null ? scope.at.commit : null;
      range = [from ?? EMPTY_TREE, ...(to !== null ? [to] : [])];
    }
    const { files, patch } = await diffFiles(scope, range, file);
    return { at: scope.at, from, to, files, ...(patch !== undefined ? { patch } : {}) };
  }

  /** A diff's files with their counts, then, when one is named, that file's patch alone (ADR-0064 R5). */
  async function diffFiles(scope: Scope, range: string[], file: string | undefined): Promise<{ files: GitDiffFile[]; patch?: string }> {
    const args = plainDiff('--no-renames', '--relative', ...range);
    const spec = file === undefined ? ['.'] : [`:(literal)${file}`];
    const statuses = nameStatus(await gitOut(scope.cwd, [...args, '--name-status', '-z', '--', ...spec]));
    const counts = nulList(await gitOut(scope.cwd, [...args, '--numstat', '-z', '--', ...spec]));
    const files: GitDiffFile[] = [];
    for (const entry of counts) {
      const [added, removed, name] = entry.split('\t');
      if (name === undefined || !userPath(name)) continue;
      files.push({ path: name, status: statuses.get(name) ?? 'M', added: added === '-' ? null : Number(added), removed: removed === '-' ? null : Number(removed) });
    }
    if (file === undefined) return { files };
    return { files, patch: await gitOut(scope.cwd, [...args, '--', ...spec]) };
  }

  /**
   * One page of a ref's history. The cursor pins the tip the first page read
   * and counts what was shown, so a page follows on from the last even as the
   * branch moves (ADR-0064 R5).
   */
  async function log(target: ReadTarget, options: LogOptions): Promise<GitLogResponse> {
    const scope = await scopeOf(target);
    const limit = Math.max(1, Math.min(MAX_LOG_LIMIT, Math.floor(options.limit ?? DEFAULT_LOG_LIMIT)));
    const ref = options.ref ?? scope.at.branch ?? 'HEAD';
    let tip: string;
    let skip = 0;
    if (options.cursor !== undefined) {
      const cursor = /^([a-f0-9]{40,64}):(\d+)$/.exec(options.cursor);
      if (!cursor) throw new WorkspaceReadError('refused', 'Refused log cursor: pass back the one a page answered.');
      [tip, skip] = [cursor[1], Number(cursor[2])];
    } else if (options.ref === undefined && scope.at.commit === null) {
      return { repo: scope.at.repo, ref, commits: [], cursor: null };
    } else {
      tip = options.ref === undefined && scope.at.commit !== null ? scope.at.commit : await commitOf(scope, ref);
    }
    const out = await gitOut(scope.cwd, ['log', '--no-color', '--no-show-signature', `--format=${COMMIT_FORMAT}`, `--skip=${skip}`, `--max-count=${limit + 1}`, tip, '--']);
    const commits = parseCommits(out);
    const more = commits.length > limit;
    return { repo: scope.at.repo, ref, commits: commits.slice(0, limit), cursor: more ? `${tip}:${skip + limit}` : null };
  }

  async function commit(target: ReadTarget, sha: string, file?: string): Promise<GitCommitResponse> {
    const named = file === undefined ? undefined : checked(file);
    const scope = await scopeOf(target);
    const resolved = await commitOf(scope, sha);
    const out = await gitOut(scope.cwd, ['show', '-s', '--no-color', '--no-show-signature', `--format=${COMMIT_FORMAT.replace('%x1e', '%x00%b%x1e')}`, resolved, '--']);
    const end = out.lastIndexOf('\x1e');
    const record = end < 0 ? out : out.slice(0, end);
    const body = record.split('\0')[7] ?? '';
    const [summary] = parseCommits(record.split('\0').slice(0, 7).join('\0') + '\x1e');
    // Against its first parent, as a merge's own change is read; a root commit against nothing.
    const { files, patch } = await diffFiles(scope, [summary.parents[0] ?? EMPTY_TREE, resolved], named);
    return { repo: scope.at.repo, commit: { ...summary, body: body.trim() }, files, ...(patch !== undefined ? { patch } : {}) };
  }

  async function branches(target: ReadTarget): Promise<GitBranchesResponse> {
    const scope = await scopeOf(target);
    const cwd = scope.cwd;
    const refs = await gitOut(cwd, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(HEAD)%00%(committerdate:iso-strict)%00%(contents:subject)', 'refs/heads', 'refs/remotes']);
    const answer: GitBranchesResponse = { repo: scope.at.repo, current: null, detached: false, local: [], ordewell: [], remote: [], stashes: [], worktrees: [] };
    for (const line of refs.split('\n').filter(Boolean)) {
      // The subject is last and git folds it to one line; NUL cannot occur in a commit message, so no subject can split a field.
      const [refname, sha, upstream, track, head, date, subject] = line.split('\0');
      const local = refname.startsWith('refs/heads/');
      const name = refname.replace(/^refs\/(heads|remotes)\//, '');
      if (!local && name.endsWith('/HEAD')) continue;
      const branch: GitBranchInfo = { name, sha, upstream: upstream || null, ...trackOf(track), current: head === '*', date: date ?? '', subject: subject ?? '' };
      if (branch.current) answer.current = name;
      (local ? (ORDEWELL_REFS.test(name) ? answer.ordewell : answer.local) : answer.remote).push(branch);
    }
    answer.detached = answer.current === null && (await tryGit(invoker, cwd, ['rev-parse', '--verify', '-q', 'HEAD'])).ok;
    const stashes = await tryGit(invoker, cwd, ['stash', 'list', '--no-color', '--format=%gd%x00%H%x00%gs']);
    if (stashes.ok) {
      for (const line of stashes.stdout.split('\n').filter(Boolean)) {
        const [ref, sha, message] = line.split('\0');
        answer.stashes.push({ ref, sha, message });
      }
    }
    answer.worktrees = await worktreesOf(cwd);
    const owners = ownersIn(target.workspace, scope.at.repo);
    for (const branch of answer.ordewell) {
      const owner = owners.branches.get(branch.name) ?? owners.runs.get(RUN_OF_REF.exec(branch.name)?.[1] ?? '');
      if (owner) branch.owner = owner;
    }
    for (const branch of answer.local) {
      const landing = owners.landings.get(branch.name);
      if (landing) branch.landingFor = landing;
    }
    for (const worktree of answer.worktrees) {
      const owner = owners.worktrees.get(realOrSelf(worktree.path)) ?? (worktree.branch ? owners.branches.get(worktree.branch) : undefined);
      if (owner) worktree.owner = owner;
    }
    return answer;
  }

  /** What the workspace's saved runs say of one repository's refs: whose each branch and worktree is, and what each lands on. */
  function ownersIn(workspace: string, repo: string) {
    const owners = {
      runs: new Map<string, OrdewellRefOwner>(),
      branches: new Map<string, OrdewellRefOwner>(),
      worktrees: new Map<string, OrdewellRefOwner>(),
      landings: new Map<string, Array<{ sessionId: string; runId: string }>>(),
    };
    for (const meta of listSessions(workspace)) {
      const run = readSession(meta.id, workspace)?.plan.isolation?.run;
      const entry = run?.repos.find((r) => r.path === repo);
      if (!run || !entry) continue;
      const of = { sessionId: meta.id, runId: run.id };
      owners.runs.set(run.id, of);
      owners.branches.set(entry.integrationBranch, of);
      if (entry.baseBranch) owners.landings.set(entry.baseBranch, [...(owners.landings.get(entry.baseBranch) ?? []), of]);
      for (const record of Object.values(run.tasks)) {
        const share = record.repos[repo];
        if (!share) continue;
        const owner = { ...of, taskId: record.taskId };
        owners.branches.set(record.branch, owner);
        owners.worktrees.set(realOrSelf(share.worktree), owner);
      }
    }
    return owners;
  }

  async function repos(workspace: string): Promise<GitReposResponse> {
    const group = workspaceRepoGroup(workspace, deps.config.workspaceRepos);
    const answer: GitRepoInfo[] = [];
    for (const repo of group) {
      const cwd = repoRootOf(workspace, repo);
      const head = await tryGit(invoker, cwd, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
      const branch = await tryGit(invoker, cwd, ['symbolic-ref', '-q', '--short', 'HEAD']);
      const info: GitRepoInfo = { repo, branch: branch.ok ? branch.stdout.trim() : null, detached: !branch.ok && head.ok, head: head.ok ? head.stdout.trim() : null, upstream: null, ahead: 0, behind: 0 };
      if (info.branch !== null) {
        const tracked = await gitOut(cwd, ['for-each-ref', '--format=%(upstream:short)%00%(upstream:track,nobracket)', `refs/heads/${info.branch}`]);
        const [upstream, track] = tracked.trim().split('\0');
        if (upstream) Object.assign(info, { upstream }, trackOf(track ?? ''));
      }
      answer.push(info);
    }
    return { repos: answer };
  }

  function checked(file: string): string {
    if (!userPath(file)) refusePath(file);
    return file.split('\\').join('/');
  }

  /** A file's bytes as text, or undefined for a binary one. */
  function textOf(bytes: Buffer): string | undefined {
    if (bytes.subarray(0, BINARY_SNIFF).includes(0)) return undefined;
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return undefined;
    }
  }

  function answer(at: ReadAt, file: string, bytes: Buffer, linked: { link?: FileLink }): FileContentResponse {
    const text = textOf(bytes);
    if (text === undefined) return { at, path: file, kind: 'binary', size: bytes.length, ...linked };
    return { at, path: file, kind: 'text', text, hash: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, ...linked };
  }

  /**
   * One file of a scope, confined (ADR-0064 R3) and sized, with a way to read
   * it: `content` and `bytes` share it, so they refuse exactly the same paths.
   */
  async function located(target: ReadTarget, file: string): Promise<{ at: ReadAt; rel: string; size: number; linked: { link?: FileLink }; read(): Promise<Buffer> }> {
    const rel = checked(file);
    const scope = await scopeOf(target, true);
    if (scope.root !== null) {
      const link = await linksOf(target, scope)(rel);
      try {
        const real = onDisk({ ...scope, root: scope.root }, rel);
        const stat = fs.statSync(real);
        if (!stat.isFile()) throw new WorkspaceReadError('path_not_found', `"${file}" is not a file.`);
        return { at: scope.at, rel, size: stat.size, linked: link ? { link } : {}, read: async () => unswapped(file, () => readAtMost(real, stat.size)) };
      } catch (error) {
        // The refusal stands as it was judged; a link's says where it leads.
        throw link && error instanceof WorkspaceReadError ? new WorkspaceReadError(error.code, notReadHere(rel, link), link) : error;
      }
    }
    let [blob] = await treeEntries(scope, rel);
    if (!blob || blob.path !== rel) throw new WorkspaceReadError('path_not_found', `No file "${file}" in this scope.`);
    // A link in a commit is followed in that commit's tree, never on disk (ADR-0064 R3).
    const link = blob.mode === LINK_MODE ? await linksOf(target, scope)(rel) : undefined;
    if (link) {
      if (link.to !== 'file') throw new WorkspaceReadError(link.to === 'outside' || link.to === 'refused' ? 'path_refused' : 'path_not_found', notReadHere(rel, link), link);
      [blob] = await treeEntries(scope, link.path);
    }
    if (blob.type !== 'blob') throw new WorkspaceReadError('path_not_found', `"${file}" is not a file.`);
    const size = Number((await gitOut(scope.cwd, ['cat-file', '-s', blob.object])).trim());
    return { at: scope.at, rel, size, linked: link ? { link } : {}, read: () => blobBytes(scope.cwd, blob.object) };
  }

  async function content(target: ReadTarget, file: string): Promise<FileContentResponse> {
    const { at, rel, size, linked, read } = await located(target, file);
    if (size > maxFileBytes) return { at, path: rel, kind: 'too-large', size, limit: maxFileBytes, ...linked };
    return answer(at, rel, await read(), linked);
  }

  /**
   * A file's bytes for a preview, text or not, under {@link DEFAULT_MAX_PREVIEW_BYTES}; `unchanged` instead when
   * they still hash to `unlessHash`, so a preview asking whether its file changed is not sent it again.
   */
  async function bytes(target: ReadTarget, file: string, unlessHash?: string): Promise<FileBytesResponse> {
    const { at, rel, size, linked, read } = await located(target, file);
    if (size > maxPreviewBytes) return { at, path: rel, kind: 'too-large', size, limit: maxPreviewBytes, ...linked };
    const data = await read();
    const hash = createHash('sha256').update(data).digest('hex');
    if (hash === unlessHash) return { at, path: rel, kind: 'unchanged', hash, size: data.length };
    return { at, path: rel, kind: 'bytes', base64: data.toString('base64'), contentType: contentTypeOf(linked.link?.to === 'file' ? linked.link.path : rel), hash, size: data.length, ...linked };
  }

  /**
   * A task's diff as the run reads it for a verdict and VS Code, through
   * `readTaskDiff`, or the patch a read-only task saved (ADR-0050). Names are
   * those a person may be shown (ADR-0064 R3). A path read from commits also
   * carries the whole file on each side: once a task has landed, no scope holds
   * it to ask `content` for.
   */
  async function taskDiff(workspace: string, sessionId: string, taskId: string, options: Pick<TaskDiffRead, 'repo' | 'path'> & { names?: boolean; /** Set for a child plan's session, which is read under its root's. */ rootSessionId?: string }): Promise<TaskDiffResult> {
    if (options.path !== undefined) checked(options.path);
    const { rootSessionId, ...asked } = options;
    const { plan, run } = rootSessionId === undefined ? savedRun(workspace, sessionId) : savedChildRun(workspace, rootSessionId, sessionId);
    const task = plan.tasks.find((t) => t.id === taskId);
    if (!task) gone(`No task "${taskId}" in session "${sessionId}".`);
    const saved = savedPatchOf(task.handoff);
    const read = saved
      ? readSavedPatch(readTaskPatch({ baseDir: workspace, sessionId, ...(rootSessionId === undefined ? {} : { rootSessionId }) }, taskId, saved.attempt), saved, asked)
      : run?.tasks[taskId]
        ? await readTaskDiff(invoker, run, taskId, asked, sideAt)
        : await diffWithoutRecord(task, { runOpen: run !== undefined, merged: plan.mergedRun !== undefined }, (landings) => readLandedDiff(invoker, workspace, landings, asked, sideAt, rootSessionId !== undefined));
    if (!asked.names || !read.available) return read;
    return { available: true, text: read.text.split('\0').filter((name) => name && userPath(name)).join('\0') };
  }

  /**
   * The user's checkout of a target's repository, resolved as a read resolves
   * it: what a write to it starts from (ADR-0062 G1). The workspace folder
   * that is no repository only where `folder` allows it: a save, which runs no git.
   */
  async function checkout(target: Pick<ReadTarget, 'workspace' | 'repo'>, { folder = false }: { folder?: boolean } = {}): Promise<CheckoutScope> {
    if (namesFolder(target)) {
      if (!folder) notRepository();
      const scope = folderScope(target);
      return { repo: SELF_REPO, root: scope.root as string, prefix: '', at: scope.at, git: false };
    }
    const repo = repoOf(target);
    const scope = await checkoutScope(target, repo);
    return { repo, root: scope.root as string, prefix: scope.prefix, at: scope.at, git: true };
  }

  /**
   * Where a write of `file` lands in a checkout, confined as a read is (R3):
   * the file may not exist yet, so the nearest directory that does is what
   * must resolve inside the checkout (ADR-0062 G10).
   */
  function writable(checkoutRoot: string, file: string): string {
    const root = realPathOf(checkoutRoot);
    const rel = checked(file);
    if (fs.existsSync(path.join(root, rel))) return onDisk({ root }, rel);
    let existing = path.dirname(path.join(root, rel));
    while (!fs.existsSync(existing)) existing = path.dirname(existing);
    const real = path.join(realPathOf(existing), path.relative(existing, path.join(root, rel)));
    const relReal = path.relative(root, real).split(path.sep).join('/');
    if (!inside(root, real) || relReal === '' || !userPath(relReal)) refusePath(file);
    return real;
  }

  /** `file` itself in a checkout, a link not followed: what a deletion of it removes. */
  function entryOf(root: string, file: string): string {
    const rel = checked(file);
    const dir = path.posix.dirname(rel);
    return path.join(dir === '.' ? root : onDisk({ root }, dir), path.posix.basename(rel));
  }

  /**
   * Opens what a save writes, confined as a read is: a link is written
   * through to its file and stays a link. Null where there is no file yet.
   */
  function openToSave(target: Pick<ReadTarget, 'workspace'>, checkout: CheckoutScope, file: string): { fd: number | null; create(): number; owner: { repo: string; path: string } | undefined } {
    const rel = checked(file);
    const repos = repoRoots(target.workspace);
    const link = linkOnDisk({ repo: checkout.repo, root: realPathOf(checkout.root), where: 'the workspace', workspace: { root: realPathOf(target.workspace), repos } }, rel, userPath);
    // Made here, the file of a link to nowhere would be wherever that link says, which nothing checked.
    if (link && link.to === 'missing') throw new WorkspaceReadError('path_refused', link.why, link);
    let real: string;
    try {
      real = writable(checkout.root, rel);
    } catch (error) {
      throw link && error instanceof WorkspaceReadError ? new WorkspaceReadError(error.code, notReadHere(rel, link), link) : error;
    }
    const open = (flags: number) => unswapped(file, () => openConfined(real, flags));
    const stat = fs.statSync(real, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new WorkspaceReadError('refused', `"${file}" is not a file.`);
    return {
      fd: stat ? open(fs.constants.O_RDWR) : null,
      create: () => {
        fs.mkdirSync(path.dirname(real), { recursive: true });
        return open(fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL);
      },
      owner: repoHolding(repos, real),
    };
  }

  /** `open`, where a path swapped since it was checked is refused as any other that leaves the scope. */
  function unswapped<T>(file: string, open: () => T): T {
    try {
      return open();
    } catch (error) {
      if (error instanceof PathSwappedError) refusePath(file);
      throw error;
    }
  }

  /**
   * What stands in Merge all's way in each repository (ADR-0062 G8): the
   * person's uncommitted files the merge would bring in, which a stash of
   * those files alone clears, and whether anything else is uncommitted.
   */
  async function mergePreflight(workspace: string, sessionId: string): Promise<MergePreflightResponse> {
    const { run } = savedRun(workspace, sessionId);
    if (!run) gone(`Session "${sessionId}" has no isolated run, so nothing to merge.`);
    const repos: MergePreflightRepo[] = [];
    for (const entry of run.repos) {
      // The record is on disk: a repository it names must still be one of the workspace's.
      const target = { workspace, repo: repoOf({ workspace, repo: entry.path }) };
      const scope = await checkoutScope(target, target.repo);
      const tip = await branchTip(scope.cwd, entry.integrationBranch);
      const incoming = new Set<string>();
      if (tip !== null) {
        const fork = await tryGit(invoker, scope.cwd, ['merge-base', 'HEAD', tip]);
        const from = fork.ok ? fork.stdout.trim() : EMPTY_TREE;
        for (const file of nulList(await gitOut(scope.cwd, ['diff', '--no-ext-diff', '--no-renames', '--relative', '--name-only', '-z', from, tip]))) incoming.add(file);
      }
      const now = await status(target);
      const dirty = new Set<string>([...now.untracked, ...now.conflicted]);
      for (const change of [...now.staged, ...now.unstaged]) {
        dirty.add(change.path);
        if (change.from) dirty.add(change.from);
      }
      const overlap = [...dirty].filter((file) => incoming.has(file)).sort();
      const branch = entry.startedDetached ? null : entry.baseBranch ?? null;
      const head = branch === null || incoming.size === 0 ? undefined : await tryGit(invoker, scope.cwd, ['symbolic-ref', '-q', '--short', 'HEAD']);
      const on = head?.ok ? head.stdout.trim() : null;
      // Exit 1 is a detached HEAD; any other failure is no answer.
      const elsewhere = head !== undefined && (head.ok || head.code === 1) && on !== branch;
      repos.push({ repo: target.repo, branch, overlap, otherDirty: dirty.size > overlap.length, ...(elsewhere ? { checkedOut: on } : {}) });
    }
    return { runId: run.id, repos, stashMessage: `ordewell: before Merge all of ${run.id}` };
  }

  return { repos, tree, content, bytes, find, status, diff, log, commit, branches, taskDiff, checkout, writable, entryOf, openToSave, mergePreflight };
}

/** A repository's checkout, resolved for a write: `root` is real, `prefix` the root's place in its repository. */
export interface CheckoutScope {
  repo: string;
  root: string;
  prefix: string;
  at: ReadAt;
  /** False for the workspace folder that is no repository: nothing may run git there. */
  git: boolean;
}

export type WorkspaceReader = ReturnType<typeof createWorkspaceReader>;
