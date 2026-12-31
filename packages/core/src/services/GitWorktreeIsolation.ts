import { changeNames, landedFiles, placedLandings, readLandedDiff, readTaskDiff, type TaskDiffRead, type TaskDiffResult } from './taskDiffRead';
import { randomBytes } from 'crypto';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { IConfig } from '../interfaces/IConfig';
import type {
  BaseTakeIn,
  BranchConflict,
  DirtyGroup,
  IsolationAvailability,
  IIsolationPreview,
  IsolationHandoff,
  IsolationInactiveReason,
  IsolationMergeBlock,
  IsolationMergeBlockReason,
  IsolationMergeResult,
  IsolationOutcome,
  IsolationPreview,
  IsolationPruneResult,
  IsolationRemoval,
  IsolationRepo,
  IsolationRepoRevert,
  IsolationRevertResult,
  IsolationRun,
  IsolationTaskRecord,
  IsolationTaskRef,
  IsolationTaskRepo,
  IntegrationDisposal,
  IWorktreeIsolation,
  LandedTask,
  LandedWork,
  PreparedTask,
  PrepareIntent,
  PreviewRepo,
  RepoGroupLayout,
  RepoHead,
  PreservedWork,
  RefusedRemoval,
  RepairEvidence,
  RevertCommand,
  RevertWatch,
  RunOwner,
  SetupFailure,
  TakeInWatch,
  TookIn,
  TreeSnapshot,
  UncommittedOverlap,
} from '../interfaces/IWorktreeIsolation';
import type { Task } from '../models/Task';
import type { HandoffChange, HandoffCommit, HandoffLanding } from '../models/Handoff';
import { shellQuoted } from '../utils/shell';
import { augmentedPath, withPath } from '../utils/shellPath';
import { ensureStateDirIgnored, STATE_DIR } from '../utils/fsHelpers';
import { sanitizeSlug } from '../utils/prdStore';
import { absorbRemoval, handoffOf, integrationBranchFor, noRemoval, PrepareFailedError, repoRootOf, SELF_REPO } from './isolationRecord';
import { refusedRunLine, runRecordFault } from './savedRunCheck';
import { mayNeedRun, openSessions, ownerMark, ownerOf, readBranchLog, type MarkedOwner } from './runOwner';
import { isTaskWorkspaceOf, refuseUsersCheckout, removableUnder, runRootFor, samePlace, stateRootOf, worktreesDirOf } from './stateRoot';
import { CHECKOUT_LOCK, takeCheckouts } from './checkoutTurn';
import { integrationGoneNotice } from './mergeResultNotice';
import { asPlumbing, cleanEnv, CONFLICTS_STAY, defaultExecFile, filtersOff, git, inEnglish, isAncestor, mergeDriversOff, OWN_MERGE, plainDiff, tryGit, withoutHooks, type Ancestry, type GitExecFn, type GitInvoker, type GitResult } from './gitExec';
import { IsolationLocks } from './isolationLocks';
import { GitConfigWatch } from './gitConfigWatch';
import { IDENTITY_FIX, identityRefusal, lacksIdentity } from './gitIdentity';
import { bootstrap, installDirs, isDefaultLink, isEnvFile, lexists, LINKED_ARTIFACTS, listDir, SetupCommandError } from './worktreeBootstrap';
import { linkPath, mirrorDir, unlinkLink } from './worktreeLink';
import { alsoLandedBy, baseTakeInsIn, branchRepairOf, carriedTipsIn, forgetReverted, freshLedger, isCarried, keepBaseTakeIns, keepLandedOn, landedIn, landedTaskOf, landedTitleOf, landingsIn, landingsOf, mayHoldWorkIn, mergedIn, recordCarried, recordedCommitsIn, recordLanding, startedOlder, tookBaseIn } from './LandingLedger';
import { OLDER_RUN_REFUSAL } from './taskRevert';
import { ownCommits, ownTip, ownWorkBase } from './ownWork';
import { baseTakeInMessage, baseTakeInSubject, landingMessage, messageArgs, revertMessage, runMergeMessage, type LandingCommit, type LandingSubject } from './landingMessage';
import { childDirs, groupPaths, hasGitEntry, workspaceRepoGroup } from './repoGroup';
import { runnerConfigFromTop } from './repositoryRunnerConfig';
import { declaredWrites, snapshotWritesError, undeclaredWritesError } from './plannerModes';
import { dropSnapshot, isSnapshotsEntry, removeSnapshots, snapshotAtOf, snapshotOf, snapshotsDirOf, snapshotWritten, takeSnapshot } from './repoSnapshot';
import { scratchDir } from '../utils/privateTempDir';

export type { GitExecFn } from './gitExec';

/** Outcome of removing a worktree or task directory: `null` removed, `false` deferred busy directory, `string` refused. */
type DirRemoval = null | false | string;

/** Why a worktree a removal could not delete stays, when Windows is holding it open. */
const HELD_OPEN = 'a process still holds it open, so it could not be deleted now';

export interface WorktreeIsolationDeps {
  config: Pick<IConfig, 'worktreeIsolation' | 'worktreeSetupCommand' | 'workspaceRepos' | 'worktreeLinks'>;
  /** Test seam: every git invocation goes through this. */
  execFileImpl?: GitExecFn;
  /** Test seam: every recursive directory removal goes through this. */
  rmImpl?: (dir: string, opts: fs.RmOptions) => Promise<void>;
  /** Called when a non-fatal cleanup warning occurs (for example, a Windows-locked worktree left for later cleanup). */
  warn?: (message: string) => void;
  /** Every git call of this isolation runs with hooks off: what it lands came from a container (ADR-0059 L6). */
  noHooks?: boolean;
  resolvePath?: () => Promise<string>;
  platform?: NodeJS.Platform;
  /** Test seam: how a link is removed. Throws when it cannot be. */
  unlink?: (target: string) => void;
  mintRunId?: () => string;
  /** Test seam: how long Merge all waits for another session's in the same checkout. */
  checkoutWaitMs?: number;
  /** Whether the commits Ordewell writes end with the Planned-with trailer; read as each is written, so a change reaches the next landing. */
  plannedWith?: () => boolean;
}

const WINDOWS_BUSY_ERRORS = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);

function isWindowsBusyError(err: unknown, platform: NodeJS.Platform): boolean {
  if (platform !== 'win32' || !(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code !== undefined && WINDOWS_BUSY_ERRORS.has(code);
}

const INTEGRATION_DIR = 'integration';

// Ordewell's own messages land as written: the user's `commit.cleanup` would
// otherwise apply, and `strip` drops a stated `#42 Fix …` subject or a
// `# Changes` line. A config override rather than `--cleanup`, which `git
// merge` only learned in 2.23.
const VERBATIM = ['-c', 'commit.cleanup=whitespace'];

// The names Ordewell gives its own branches and task workspaces; the run id is
// the one segment it owns. Greedy, so a workspace that itself sits in a task
// workspace resolves to the innermost run.
const RUN_BRANCH = /^ordewell\/([^/]+)\/[^/]+$/;
const RUN_WORKTREE = /.*[\\/]\.ordewell[\\/]worktrees[\\/]([^\\/]+)[\\/]([^\\/]+)/;

/** What a sweep read of one repo: the branches of runs in it, and the runs with a worktree registered there, an integration branch's apart. */
interface SweptRepo {
  repo: IsolationRepo;
  branches: { branch: string; runId: string }[];
  withWorktree: Set<string>;
  withIntegrationWorktree: Set<string>;
}

// Where work a removal would otherwise delete is kept. Deliberately outside
// `ordewell/`, every branch of which some clean-up or sweep may delete.
const PRESERVED_BRANCHES = 'ordewell-preserved';

// How far below the workspace root a repository is looked for. Deeper ones are
// not scanned for: a walk of the whole tree would visit every dependency folder.
const NESTED_REPO_DEPTH = 2;
const GITLINK_MODE = '160000';
/** How many paths one git command is given: a command line has a length limit, the lowest on Windows. */
const PATHS_PER_CALL = 100;

// A look that runs on every window focus must leave the repository as it found
// it: `status` would otherwise refresh the index under a lock a commit in the
// editor then trips over, and run the user's fsmonitor hook.
const READ_ONLY = ['--no-optional-locks', '-c', 'core.fsmonitor=false'];

/** One repo's share of a worktree about to be removed, as {@link GitWorktreeIsolation.preserve} reads it; its rescue commit is named from the subject. */
interface RemovalTarget extends LandingSubject {
  /** Absent once the worktree is gone, or for a branch no worktree has. */
  worktree?: string;
  /** Artifacts linked in from the real workspace, which are never the task's work. */
  linked: string[];
  /** The task branch whose tip is kept when no worktree is left; null when there is none. */
  branch: string | null;
  /** The last segment of the branch it is kept on. */
  name: string;
  /** A change task's this machine checked out, whose worktree is read with the repository's own filters, as it was checked out. */
  changeTask?: boolean;
}

/**
 * The repo group a workspace forms, or the reason it forms none. `nested` is
 * the repositories found inside a lone repository, which cannot be isolated
 * with it and are shared live instead; empty for a folder group.
 */
type GroupScan = { paths: string[]; nested: string[]; toplevel?: string } | { refused: IsolationAvailability };

interface QueuedMerge {
  task: Task;
  /** Its place in the plan's list. */
  place: number;
  run: IsolationRun;
  persist: () => void;
  settle: (outcome: IsolationOutcome) => void;
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Whether a group's task folder holds anything but its repos' worktrees, the
 * folders on the way to them and links: a file a task wrote beside the
 * repos, which no git status sees. True where the folder cannot be read.
 */
function holdsOutside(dir: string, worktrees: readonly string[], shared: readonly string[] = [], rel = ''): boolean {
  if (worktrees.some((w) => path.resolve(w) === path.resolve(dir))) return false;
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return true; }
  return entries.some((entry) => {
    if (entry.isSymbolicLink()) return false;
    const name = rel ? `${rel}/${entry.name}` : entry.name;
    // A path the run shares, hard-linked or copied in where no link could be made, is the run's, not the task's work.
    if (shared.includes(name)) return false;
    const p = path.join(dir, entry.name);
    if (!entry.isDirectory() || !worktrees.some((w) => path.resolve(w) === path.resolve(p) || isInside(p, w))) return true;
    return holdsOutside(p, worktrees, shared, name);
  });
}

/** What the run's record holds of a snapshot's `.git` as taken: of the run's start, or with `at` of that integration tip. */
function snapshotDigestOf(run: IsolationRun, repoPath: string, at: string | undefined): string | undefined {
  return at === undefined ? run.snapshotDigests?.[repoPath] : run.tipSnapshotDigests?.[repoPath]?.[at];
}

/** Records a snapshot's digest, or with undefined forgets it. */
function keepSnapshotDigest(run: IsolationRun, repoPath: string, at: string | undefined, digest: string | undefined): void {
  if (at === undefined) {
    if (digest !== undefined) run.snapshotDigests = { ...run.snapshotDigests, [repoPath]: digest };
    else if (run.snapshotDigests) delete run.snapshotDigests[repoPath];
    return;
  }
  const byTip = { ...run.tipSnapshotDigests?.[repoPath] };
  if (digest !== undefined) byTip[at] = digest;
  else delete byTip[at];
  run.tipSnapshotDigests = { ...run.tipSnapshotDigests, [repoPath]: byTip };
}

/**
 * Whether `p`, below `base`, is where its name says, with no link on the way
 * down from `base`: a path the record or a package.json names may run
 * through a link a task put in its worktree, or in place of one. A path that
 * no longer exists has nothing left to unlink.
 */
function resolvesAsNamed(base: string, p: string): boolean {
  const rel = path.relative(base, p);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  try {
    return fs.realpathSync(p) === path.join(fs.realpathSync(base), path.relative(base, p));
  } catch {
    return false;
  }
}

function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0].trim();
}

/**
 * Why a fresh attempt could not start over its last one's worktree. Keeping
 * that work is a commit: one git refused for want of an identity it makes on
 * the next start once the user sets one, so only another refusal is theirs to
 * resolve by hand.
 */
function unkeptWork(refused: RefusedRemoval): string {
  const held = `The worktree of its last attempt (${refused.worktree}) holds work Ordewell could not keep`;
  if (lacksIdentity(refused.reason)) return `${held} yet: ${IDENTITY_FIX}. Then start the task again, and that work is kept first`;
  return `${held} (${refused.reason}). Save or remove it by hand, then start the task again`;
}

/** What git said when it stopped, in a line; a hook that printed nothing leaves only how it ended. */
function stoppedOn(result: GitResult): string {
  return firstLine(result.stderr) || firstLine(result.stdout) || `exit status ${result.code ?? 'unknown'}`;
}

/**
 * The files git named as it refused to merge over the user's uncommitted or
 * untracked files, which it does before touching anything; null for any other
 * failure. Git runs in English here ({@link inEnglish}), and lists one file a
 * line, indented, below the line that says why.
 */
export function refusedOverChanges(merge: GitResult): string[] | null {
  const lines = `${merge.stderr}\n${merge.stdout}`.split(/\r?\n/);
  const refusal = /would be (?:overwritten|removed) by merge/;
  if (!lines.some((line) => refusal.test(line))) return null;
  const files: string[] = [];
  let listing = false;
  for (const line of lines) {
    if (refusal.test(line)) listing = true;
    else if (listing && /^\s+\S/.test(line)) files.push(line.trim());
    else listing = false;
  }
  return [...new Set(files)];
}

/**
 * Whether the merge strategy itself refused, as it does over staged files a
 * merge commit would not go over: it names them all on one line, joined by
 * spaces, which a name with a space in it makes unreadable, so the staged
 * paths are read from git instead.
 */
export function refusedByStrategy(merge: GitResult): boolean {
  return /^Merge with strategy \S+ failed\.$/m.test(`${merge.stderr}\n${merge.stdout}`);
}

/** Whether git refused a merge, before it began one, over a merge under way or files still unmerged. */
export function refusedOverMerge(merge: GitResult): boolean {
  return /^(?:fatal|error): (?:You have not concluded your merge|Merging is not possible because you have unmerged files)/m.test(`${merge.stderr}\n${merge.stdout}`);
}

/**
 * Whether git refused a merge over the repo's index lock. `Unable to create
 * '…/index.lock': File exists.` says another git process held it: `held`.
 * A merge's own bare `Unable to write index.` is said for a held lock and for
 * a full disk or a permission error alike: `unwritable`, which is a lock only
 * while the lock file is there. Git stops before it changes anything, and a
 * held lock goes as that process ends.
 */
export function refusedOverIndexLock(merge: GitResult): 'held' | 'unwritable' | undefined {
  const said = `${merge.stderr}\n${merge.stdout}`;
  if (/index\.lock'?: File exists/.test(said)) return 'held';
  return /^(?:fatal|error): Unable to write index\.?$/m.test(said) ? 'unwritable' : undefined;
}

/** The oldest git all of Ordewell works on: `merge-tree --write-tree`. */
const MINIMUM_GIT = '2.38';

/** The user's commits a repair is told of: enough to say what they were after, and the rest is one `git log` away. */
const COMMITS_NAMED = 5;

/** A repository may set no identity, and these commits are never read for one. */
const SIDE_COMMIT_IDENTITY = ['-c', 'user.name=ordewell', '-c', 'user.email=ordewell@localhost'];

/** What a failed `git merge-tree --write-tree --name-only -z` conflicted over: exit 1 after a tree is a conflict; without one, git could not even try. */
function mergeTreeConflict(trial: GitResult): string[] | null {
  const [tree, ...files] = trial.stdout.split('\0').filter(Boolean);
  return trial.code === 1 && /^[0-9a-f]{40,64}$/.test(tree ?? '') ? [...new Set(files)] : null;
}

/** The paths of `git status --porcelain -z`; a rename or copy names both of its paths. */
function statusPaths(porcelain: string): string[] {
  const fields = porcelain.split('\0');
  const paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2)) && fields[i + 1]) paths.push(fields[++i]);
  }
  return paths;
}

/** The directories above `file`, outermost first. */
function directoriesOf(file: string): string[] {
  const parts = file.split('/').slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

/**
 * The files of `theirs` that stand where `incoming` has git write a file: the
 * same path, a file where one of its directories must go, or a directory's
 * worth of files where it writes a file.
 */
function collidingPaths(theirs: string[], incoming: ReadonlySet<string>): string[] {
  const incomingDirs = new Set([...incoming].flatMap(directoriesOf));
  return theirs.filter((file) => incoming.has(file) || incomingDirs.has(file) || directoriesOf(file).some((dir) => incoming.has(dir)));
}

/** A name as a disk that ignores case reads it. */
const foldCase = (name: string): string => name.normalize('NFC').toLowerCase();

/** Something on disk where a merge would write `file`: at its path, or a file where it needs a folder. */
interface Standing {
  file: string;
  /** Its path as the disk spells it, which may differ in case from what the merge would write. */
  at: string;
  stat: fs.Stats;
}

/**
 * What stands on disk under `top` where git would write each of `files`. Only
 * those paths are looked at: listing what git ignores would walk whole
 * dependency folders. The disk says what is one file, so a name it holds in
 * another case, accented letters included, is found as itself.
 */
function standingAt(top: string, files: readonly string[]): Standing[] {
  const listed = new Map<string, Set<string>>();
  const spelled = (dir: string, name: string): string => {
    const names = listed.get(dir) ?? new Set(listDir(dir));
    listed.set(dir, names);
    return names.has(name) ? name : [...names].find((n) => foldCase(n) === foldCase(name)) ?? name;
  };
  const found: Standing[] = [];
  for (const file of files) {
    const parts = file.split('/');
    let at = '';
    for (const [i, part] of parts.entries()) {
      const dir = path.join(top, at);
      const stat = fs.lstatSync(path.join(dir, part), { throwIfNoEntry: false });
      if (!stat) break;
      at = at ? `${at}/${spelled(dir, part)}` : spelled(dir, part);
      if (i < parts.length - 1 && stat.isDirectory()) continue;
      found.push({ file, at, stat });
      break;
    }
  }
  return found;
}

/** The names git listed, each ended by a NUL. */
const nulList = (outputs: readonly string[]): string[] => outputs.flatMap((out) => out.split('\0').filter(Boolean));

/** Whether a side of {@link rawDiffStates} holds no file: it was deleted there. */
const isGone = (state: string): boolean => state.startsWith('000000:');
const isSubmodule = (state: string): boolean => state.startsWith('160000:');

function isReadable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** What a merge into one checkout runs into: why it may not start, or the files it leaves as the user has them. */
interface MergeObstacles {
  block?: IsolationMergeBlock;
  /** From the repository's top: an ignored file that says the same, or one both deleted, which git deletes or restores where the merge is taken back. */
  same?: string[];
}

/** The files `git diff --check` reports leftover conflict markers in; its whitespace warnings are not asked about. */
function leftoverMarkerFiles(check: string): string[] {
  const files = check.split(/\r?\n/).flatMap((line) => /^(.+):\d+: leftover conflict marker$/.exec(line)?.[1] ?? []);
  return [...new Set(files)];
}

/**
 * Tracked file → its state, from `git diff --raw -z --no-abbrev`: the mode and
 * blob on the right-hand side, all zeros for a deleted file.
 */
function rawDiffStates(raw: string): Record<string, string> {
  const parts = raw.split('\0');
  const states: Record<string, string> = {};
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i].trim();
    const file = parts[i + 1];
    if (!meta.startsWith(':') || !file) continue;
    const [, mode, , blob] = meta.slice(1).split(' ');
    states[file] = `${mode}:${blob}`;
  }
  return states;
}

/** `paths`, from the workspace root, by the snapshot's repo that holds each (the deepest), relative to it. */
function byRepo(snapshot: TreeSnapshot, paths: readonly string[]): Map<string, string[]> {
  const repos = Object.keys(snapshot).sort((a, b) => b.length - a.length);
  const out = new Map<string, string[]>();
  for (const p of paths) {
    const repo = repos.find((r) => r === SELF_REPO || p.startsWith(`${r}/`));
    if (repo === undefined) continue;
    out.set(repo, [...(out.get(repo) ?? []), repo === SELF_REPO ? p : p.slice(repo.length + 1)]);
  }
  return out;
}

/** One merge that landed a task in a repo. */
interface RepoLanding {
  record: LandedTask;
  merge: string;
}

/** What {@link GitWorktreeIsolation.landedLines} reads: {@link LandedWork}, with each repo's landings newest first. */
type LandedLines = Extract<LandedWork, { ok: false }> | (Extract<LandedWork, { ok: true }> & { lines: Map<string, RepoLanding[]> });

/** Why a task that landed in a repo cannot be reverted by its own merges there; only a merge made since `taskTip` was recorded can have been a resolver's. */
function noOwnMerge(run: IsolationRun, task: LandedTask, repoPath: string): string {
  return isCarried(run, task.taskId, repoPath) || run.tasks[task.taskId]?.repos[repoPath]?.taskTip
    ? `Task "${task.title}" landed work through the merge of the task that resolved its conflict, and that work has no merge of its own to revert. Nothing was reverted.`
    : `Task "${task.title}" landed before Ordewell kept a record of its merge, so it cannot tell which merge to revert. Nothing was reverted.`;
}

/** Every branch Ordewell makes is under one of these: an integration branch, a task's, a kept one's, or what a removal preserved. */
const OWN_BRANCHES = ['refs/heads/ordewell/', `refs/heads/${PRESERVED_BRANCHES}/`];

/** Ordewell's own branches are no one's: nothing on one is the user's, whatever it holds (ADR-0054). */
const isOwnBranch = (ref: string): boolean => OWN_BRANCHES.some((own) => ref.startsWith(own));

/**
 * A repo with no branch of its own to name takes Merge all as a merge commit:
 * with no base branch to read, that commit is the only thing that tells it from
 * a review checkout of the integration tip (ADR-0054). So does one the run took
 * new commits in from: a fast-forward would leave those off the first-parent
 * line of the user's own branch, and without the take-in it could not have
 * been one.
 */
const landsAsMergeCommit = (run: IsolationRun, repo: IsolationRepo): boolean => !repo.baseBranch || baseTakeInsIn(run, repo.path).length > 0;

/** A child plan's run merges into its delegated task's branch, which is Ordewell's (ADR-0055 D12): the user's settings for their own branch say nothing of it. */
const intoOwnBranch = (run: IsolationRun): boolean => run.stateRoot !== undefined;

const repoName = (repo: Pick<IsolationRepo, 'path'>): string => (repo.path === SELF_REPO ? 'the repository' : repo.path);

function revertCommand(repo: IsolationRepo, record: IsolationTaskRef, merge: string, heldBy: string[], merged: boolean): RevertCommand {
  // Single quotes: the user pastes this, and double quotes would still run a `$(...)` in a directory's name.
  const at = repo.path === SELF_REPO ? '' : `-C ${/^[\w./-]+$/.test(repo.path) ? repo.path : shellQuoted(repo.path)} `;
  return { task: { taskId: record.taskId, order: record.order, title: record.title }, repo: repo.path, commit: merge, command: `git ${at}revert -m 1 ${merge}`, heldBy, merged };
}

/**
 * One order out of each repo's newest-first line: a task goes once it heads
 * every line it is on, and among those the higher plan order first. Repos a
 * group's landings do not share say nothing of each other, so plan order is
 * what is left to say it.
 */
function newestFirst(lines: readonly LandedTask[][]): LandedTask[] {
  const left = lines.map((line) => [...line]);
  const order: LandedTask[] = [];
  for (let heads = left.flatMap((line) => line.slice(0, 1)); heads.length > 0; heads = left.flatMap((line) => line.slice(0, 1))) {
    const free = heads.filter((head) => left.every((line) => !line.includes(head) || line[0] === head));
    const next = (free.length > 0 ? free : heads).reduce((a, b) => (b.order > a.order ? b : a));
    order.push(next);
    for (const line of left) if (line[0] === next) line.shift();
  }
  return order;
}

/** Where a landing or a release leaves a task; a repair in flight ends there too, whatever the outcome. */
function settleStatus(record: IsolationTaskRecord, status: IsolationTaskRecord['status']): void {
  record.status = status;
  delete record.repairBase;
}

function realDir(p: string): string {
  try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
}

function sameDir(a: string, b: string): boolean {
  return realDir(a) === realDir(b);
}

function resolves(target: string): boolean {
  try { fs.statSync(target); return true; } catch { return false; }
}

/** An inactive availability naming `repos`; `.` is not a name, so a group of one names none. */
function inactive(reason: IsolationInactiveReason, repos: string[], fromHead?: DirtyGroup): IsolationAvailability {
  const named = repos.filter((r) => r !== SELF_REPO);
  return { active: false, reason, ...(named.length > 0 ? { repos: named } : {}), ...(fromHead ? { fromHead } : {}) };
}

/**
 * macOS immutable flags stop a recursive removal with ENOTEMPTY and leave the
 * throwaway worktree behind (ADR-0046). The tree is being discarded, so its
 * flags are cleared first; elsewhere `chflags` does not exist and is not needed.
 */
function clearImmutableFlags(platform: NodeJS.Platform, dir: string): void {
  if (platform !== 'darwin') return;
  spawnSync('/usr/bin/chflags', ['-R', 'nouchg', dir], { stdio: 'ignore' });
}

/**
 * What a task workspace has linked in, read off the directory when no record
 * says: its links, the artifacts linked into every workspace, and the install
 * directories mirrored there.
 */
function leftoverLinks(dir: string): string[] {
  const named = listDir(dir).filter((name) => LINKED_ARTIFACTS.has(name) || isEnvFile(name) || isLink(path.join(dir, name)));
  return [...new Set([...named, ...installDirs(dir)])];
}

function isLink(target: string): boolean {
  try { return fs.lstatSync(target).isSymbolicLink(); } catch { return false; }
}

/**
 * Whether a record's worktrees were checked out with the repository's own
 * filters, and are read with them: a change task's this machine made. Not a
 * read-only task's, nor one read from a session file this machine did not
 * write, whose worktree and `.git` a folder can ship, filters and all.
 */
function checkedOutWithFilters(record: IsolationTaskRecord): boolean {
  return !record.readOnly && !record.foreign;
}

class GitWorktreeIsolation implements IWorktreeIsolation {
  private readonly resolvePath: () => Promise<string>;
  private readonly platform: NodeJS.Platform;
  private readonly unlink: (target: string) => void;
  private readonly mintRunId: () => string;
  private readonly rmImpl?: (dir: string, opts: fs.RmOptions) => Promise<void>;
  private readonly warn: (message: string) => void;

  private readonly gitInvoker: GitInvoker;
  readonly configWatch: GitConfigWatch;
  private readonly locks = new IsolationLocks();
  private waiting: QueuedMerge[] = [];
  private draining = false;

  constructor(private readonly deps: WorktreeIsolationDeps) {
    this.resolvePath = deps.resolvePath ?? (() => augmentedPath());
    // A folder may come with its own `.git`, whose config names commands: none of them runs for Ordewell's bookkeeping.
    const exec = asPlumbing(inEnglish(deps.execFileImpl ?? defaultExecFile));
    this.gitInvoker = { exec: deps.noHooks ? withoutHooks(exec) : exec, resolvePath: this.resolvePath };
    this.configWatch = new GitConfigWatch(this.gitInvoker);
    this.platform = deps.platform ?? process.platform;
    this.unlink = deps.unlink ?? unlinkLink;
    this.mintRunId = deps.mintRunId ?? (() => randomBytes(4).toString('hex'));
    this.rmImpl = deps.rmImpl;
    this.warn = deps.warn ?? ((message) => console.warn(message));
  }

  taskDiff(run: IsolationRun, taskId: string, options: TaskDiffRead): Promise<TaskDiffResult> {
    return readTaskDiff(this.gitInvoker, run, taskId, options);
  }

  landedDiff(root: string, landings: readonly HandoffLanding[], options: TaskDiffRead): Promise<TaskDiffResult> {
    return readLandedDiff(this.gitInvoker, root, landings, options);
  }

  async takenOut(root: string, landings: readonly HandoffLanding[]): Promise<boolean> {
    for (const { cwd, merge } of placedLandings(root, landings)) {
      const known = await tryGit(this.gitInvoker, cwd, ['rev-parse', '--verify', '--quiet', `${merge}^{commit}`]);
      // 1: a repository git reads, without the commit, which no branch holds then.
      if (!known.ok) { if (known.code === 1) return true; continue; }
      const holding = await tryGit(this.gitInvoker, cwd, ['for-each-ref', '--contains', merge, '--format=%(refname)', 'refs/heads/']);
      if (!holding.ok || holding.stderr.trim() || holding.stdout.split(/\r?\n/).some((ref) => ref && !isOwnBranch(ref))) continue;
      // A checkout on no branch holds it too.
      if (await isAncestor(this.gitInvoker, cwd, merge, 'HEAD') === 'no') return true;
    }
    return false;
  }

  async landingsOut(root: string, landings: readonly HandoffLanding[]): Promise<readonly HandoffLanding[]> {
    const byRepo = new Map<string, HandoffLanding[]>();
    for (const landing of landings) byRepo.set(landing.repo, [...(byRepo.get(landing.repo) ?? []), landing]);
    const out: HandoffLanding[] = [];
    for (const [repo, theirs] of byRepo) {
      const [{ cwd }] = placedLandings(root, theirs);
      const merges = [...new Set(theirs.map(({ merge }) => merge))];
      const unheld = await tryGit(this.gitInvoker, cwd, ['rev-list', ...merges, '--not', 'HEAD', ...OWN_BRANCHES.map((own) => `--exclude=${own.slice('refs/heads/'.length)}*`), '--branches']);
      if (unheld.ok) {
        const listed = new Set(unheld.stdout.split(/\r?\n/));
        out.push(...theirs.filter(({ merge }) => listed.has(merge)));
        continue;
      }
      // One commit git has pruned fails the whole list.
      for (const merge of merges) if (await this.takenOut(root, [{ repo, merge }])) out.push(...theirs.filter((landing) => landing.merge === merge));
    }
    return out;
  }

  async blobOn(root: string, branch: string, file: string): Promise<string | null | undefined> {
    const named = await tryGit(this.gitInvoker, root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
    const tip = named.ok ? named : await tryGit(this.gitInvoker, root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    if (!tip.ok) return undefined;
    // `./` reads from the workspace, which may sit below the repository's top.
    const blob = await tryGit(this.gitInvoker, root, ['rev-parse', '--verify', '--quiet', `${tip.stdout.trim()}:./${file}`]);
    return blob.ok ? blob.stdout.trim() : null;
  }

  async isActive(workspaceRoot: string): Promise<IsolationAvailability> {
    if (!this.deps.config.worktreeIsolation) return { active: false, reason: 'disabled' };

    const version = await this.tryGit(undefined, ['--version']);
    if (!version.ok) return { active: false, reason: 'git-missing' };

    const scan = await this.scanGroup(workspaceRoot);
    if ('refused' in scan) return scan.refused;
    // A commitless repo is shared rather than isolated; only a group of nothing but those is refused.
    const committed = await this.committedRepos(workspaceRoot, scan.paths);
    if (committed.length === 0) return inactive('no-commits', scan.paths);

    const dirtyFiles: Record<string, number> = {};
    for (const repoPath of committed) {
      const tracked = await this.uncommittedPaths(repoRootOf(workspaceRoot, repoPath));
      if (tracked === null) return { active: false, reason: 'not-git' };
      if (tracked.length > 0) dirtyFiles[repoPath] = tracked.length;
    }
    const layout: RepoGroupLayout = committed.includes(SELF_REPO)
      ? { repos: [SELF_REPO], shared: scan.nested }
      : { repos: committed, shared: this.sharedPaths(workspaceRoot, committed) };
    const dirty = Object.keys(dirtyFiles);
    if (dirty.length > 0) {
      const live = [...scan.paths.filter((repoPath) => !committed.includes(repoPath)), ...await this.editedNested(workspaceRoot, scan.nested)];
      return inactive('dirty', dirty, { layout, dirtyFiles, ...(live.length > 0 ? { live } : {}) });
    }
    if (committed.includes(SELF_REPO)) return layout.shared.length > 0 ? { active: true, shared: layout.shared } : { active: true };
    return { active: true, ...layout };
  }

  /**
   * The same discovery `isActive` and `startRun` use, read for display: which
   * repositories a run would isolate and where each stands now. Reads only,
   * and takes no turn behind a run's own git work.
   */
  async preview(workspaceRoot: string): Promise<IsolationPreview> {
    try {
      const [group, empty, code] = await Promise.all([this.previewGroup(workspaceRoot), isEmptyFolder(workspaceRoot), holdsCode(workspaceRoot)]);
      return { ...group, ...(empty ? { emptyFolder: true } : {}), ...(code ? { code: true } : {}) };
    } catch (err) {
      return { status: 'failed', repos: [], shared: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async previewGroup(workspaceRoot: string): Promise<IsolationPreview> {
    const enabled = this.deps.config.worktreeIsolation;
    if (!(await this.tryGit(undefined, ['--version'])).ok) {
      // Without git the group is read off the files alone; nothing about any repo is known.
      const repos = workspaceRepoGroup(workspaceRoot, this.deps.config.workspaceRepos)
        .map((repoPath): PreviewRepo => ({ path: repoPath, head: { kind: 'unknown' } }));
      return { status: enabled ? 'git-missing' : 'disabled', repos, shared: [] };
    }

    const scan = await this.scanGroup(workspaceRoot);
    if ('refused' in scan) return { status: enabled ? 'no-repo' : 'disabled', repos: [], shared: [] };

    const repos: PreviewRepo[] = [];
    for (const repoPath of scan.paths) {
      const root = repoRootOf(workspaceRoot, repoPath);
      const head = await this.headOf(root);
      const repo: PreviewRepo = { path: repoPath, head };
      if (scan.toplevel !== undefined) {
        // git names the real path, so a workspace opened through a symlink (macOS's /var, /tmp) is read by its own.
        const top = path.relative(realDir(workspaceRoot), scan.toplevel).split(path.sep).join('/');
        if (top !== '') repo.top = top;
      }
      if (enabled && (head.kind === 'branch' || head.kind === 'detached')) {
        const tracked = await this.trackedChanges(root, { readOnly: true });
        if (tracked !== null) repo.dirty = tracked;
      }
      repos.push(repo);
    }

    if (!enabled) return { status: 'disabled', repos, shared: [] };
    const unreadable = repos.find((r) => r.head.kind === 'unknown' || (r.head.kind !== 'unborn' && r.dirty === undefined));
    if (unreadable) return { status: 'failed', repos, shared: [], error: `git could not be read in ${unreadable.path === SELF_REPO ? 'the workspace' : unreadable.path}` };
    const committed = repos.filter((r) => r.head.kind !== 'unborn').map((r) => r.path);
    if (committed.length === 0) return { status: 'no-commits', repos, shared: [] };
    const shared = committed.includes(SELF_REPO) ? scan.nested : this.sharedPaths(workspaceRoot, committed);
    return { status: repos.some((r) => r.dirty) ? 'dirty' : 'ready', repos, shared };
  }

  private async headOf(root: string): Promise<RepoHead> {
    const branch = (await this.tryGit(root, [...READ_ONLY, 'symbolic-ref', '--short', '-q', 'HEAD'])).stdout.trim();
    const commit = await this.tryGit(root, [...READ_ONLY, 'rev-parse', '--verify', '-q', '--short', 'HEAD']);
    if (commit.ok) return branch ? { kind: 'branch', branch, commit: commit.stdout.trim() } : { kind: 'detached', commit: commit.stdout.trim() };
    // `symbolic-ref` answers for a branch with no commit; an unreadable repository answers neither.
    return branch ? { kind: 'unborn', branch } : { kind: 'unknown' };
  }

  /**
   * A workspace inside a repository is a group of one at `.`, and any
   * repositories nested in it are shared live. A folder that is not forms a
   * group from `workspaceRepos` when set, otherwise from the repositories
   * directly inside it.
   */
  private async scanGroup(workspaceRoot: string): Promise<GroupScan> {
    // cwd may not exist; any failure here is "not a repository" as far as the caller can act on it.
    const toplevel = await this.tryGit(workspaceRoot, ['rev-parse', '--show-toplevel']);
    if (toplevel.ok) return { paths: [SELF_REPO], nested: await this.nestedRepos(workspaceRoot, toplevel.stdout.trim()), toplevel: toplevel.stdout.trim() };
    const paths = groupPaths(workspaceRoot, this.deps.config.workspaceRepos);
    return paths.length > 0 ? { paths, nested: [] } : { refused: { active: false, reason: 'not-git' } };
  }

  private async committedRepos(workspaceRoot: string, paths: string[]): Promise<string[]> {
    const committed: string[] = [];
    for (const repoPath of paths) {
      if ((await this.tryGit(repoRootOf(workspaceRoot, repoPath), ['rev-parse', '--verify', '-q', 'HEAD'])).ok) committed.push(repoPath);
    }
    return committed;
  }

  /** Whether tracked files differ from HEAD; null when git cannot tell. Untracked and ignored files never count: the bootstrap step accounts for them. */
  private async trackedChanges(root: string, opts: { readOnly?: boolean } = {}): Promise<boolean | null> {
    const status = await this.status(root, [...(opts.readOnly ? READ_ONLY : []), 'status', '--porcelain', '--untracked-files=no']);
    return status?.ok ? status.stdout.trim() !== '' : null;
  }

  /** The tracked files with uncommitted changes, a rename's two paths each counted; null where git cannot say. */
  private async uncommittedPaths(root: string): Promise<string[] | null> {
    const status = await this.status(root, [...READ_ONLY, 'status', '--porcelain', '-z', '--untracked-files=no']);
    return status?.ok ? statusPaths(status.stdout) : null;
  }

  /**
   * A `status` Ordewell takes for itself, of the user's checkout (which may be
   * a folder that came with its own `.git`, looked at before anyone agreed to
   * run anything there) or of a task's worktree: the filters the repository's
   * own config names are emptied, and its submodules' files, compared under
   * their own config, are not looked into. Null where git cannot say which filters.
   */
  private async status(root: string, args: string[]): Promise<GitResult | null> {
    const filters = await filtersOff(this.gitInvoker, root, 'repository').catch(() => null);
    if (filters === null) return null;
    return this.tryGit(root, [...filters, ...args, '--ignore-submodules=dirty']);
  }

  /**
   * The global options of a checkout Ordewell makes in its own worktrees. A
   * read-only task's has the filters the repository's own config names emptied,
   * so it holds the files as committed and nothing the folder brought runs
   * outside the task's sandbox; the user's own filters, such as Git LFS's,
   * still apply. A change task's, which the user's Execute agreed to, keeps
   * them: a git-crypt or `git lfs install --local` repository decodes its files
   * there, as in the user's own checkout.
   */
  private async checkout(cwd: string, readOnly: boolean): Promise<string[]> {
    return readOnly ? filtersOff(this.gitInvoker, cwd, 'repository') : [];
  }

  /**
   * Repositories below the workspace that the outer repository does not own as
   * submodules. Isolating the outer one would leave them out of every task
   * worktree, so they are linked live into each task instead. A nested repo the
   * outer repo ignores is shared too: no linked artifact stands in for it, and
   * leaving it out would make it vanish with no word.
   */
  private async nestedRepos(workspaceRoot: string, toplevel: string): Promise<string[]> {
    const found: string[] = [];
    const walk = (rel: string, depth: number): void => {
      for (const name of childDirs(path.join(workspaceRoot, rel))) {
        const child = rel ? `${rel}/${name}` : name;
        if (hasGitEntry(path.join(workspaceRoot, child))) found.push(child);
        else if (depth < NESTED_REPO_DEPTH) walk(child, depth + 1);
      }
    };
    walk('', 1);
    if (found.length === 0) return [];

    const owned = await this.submodulePaths(workspaceRoot, toplevel);
    const prefix = (await this.tryGit(workspaceRoot, ['rev-parse', '--show-prefix'])).stdout.trim();
    return found.filter((rel) => !owned.has(`${prefix}${rel}`));
  }

  /** The nested repositories that hold work a commit does not: tracked changes, or no commit at all. One git cannot read counts. */
  private async editedNested(workspaceRoot: string, nested: string[]): Promise<string[]> {
    const committed = await this.committedRepos(workspaceRoot, nested);
    const edited: string[] = [];
    for (const rel of nested) {
      if (!committed.includes(rel) || (await this.uncommittedPaths(repoRootOf(workspaceRoot, rel)))?.length !== 0) edited.push(rel);
    }
    return edited;
  }

  /** Paths, relative to the repository's top level, that are submodules: staged gitlinks and `.gitmodules` entries. */
  private async submodulePaths(workspaceRoot: string, toplevel: string): Promise<Set<string>> {
    const paths = new Set<string>();
    const staged = await this.tryGit(workspaceRoot, ['ls-files', '-s', '-z']);
    for (const entry of staged.stdout.split('\0')) {
      const [meta, file] = entry.split('\t');
      if (file !== undefined && meta.startsWith(`${GITLINK_MODE} `)) paths.add(file);
    }
    const declared = await this.tryGit(workspaceRoot, ['config', '-z', '-f', path.join(toplevel, '.gitmodules'), '--get-regexp', '^submodule\\..*\\.path$']);
    for (const entry of declared.stdout.split('\0')) {
      const value = entry.split('\n')[1];
      if (value) paths.add(value.replace(/\/+$/, ''));
    }
    return paths;
  }

  startRun(workspaceRoot: string, stateRoot?: string, owner?: RunOwner): Promise<IsolationRun> {
    return this.admin(stateRoot ?? workspaceRoot, async () => {
      if (stateRoot !== undefined) refuseUsersCheckout(workspaceRoot, stateRoot);
      const scan = await this.scanGroup(workspaceRoot);
      const paths = 'paths' in scan ? scan.paths : [SELF_REPO];
      const nested = 'paths' in scan ? scan.nested : [];
      const run: IsolationRun = { id: this.mintRunId(), workspaceRoot, ...(stateRoot !== undefined ? { stateRoot } : {}), ...(owner?.child ? { rootSession: owner.session } : {}), repos: [], shared: [], sharedRepos: [], tasks: {}, ...freshLedger() };
      for (const repoPath of paths) {
        const repo = await this.startRepo(run, repoPath, owner);
        if (repo) run.repos.push(repo);
        else run.sharedRepos.push(repoPath);
      }
      if (run.repos.length === 0) throw new Error(`No repository could be isolated: ${run.sharedRepos.join(', ')}`);
      // A lone repository shares the repositories nested in it; a folder shares its loose entries.
      run.shared = paths.includes(SELF_REPO)
        ? nested
        : this.sharedPaths(workspaceRoot, run.repos.map((r) => r.path));
      // No snapshot yet: a run whose tasks declare no repos writes every one and reads none through one (D48).
      // `prepare` takes each, of the run's start, the first time a task that declares repos leaves it out.
      return run;
    });
  }

  /** The repo's share of a new run, or null when it cannot be isolated and is to be shared instead. */
  private async startRepo(run: IsolationRun, repoPath: string, owner: RunOwner | undefined): Promise<IsolationRepo | null> {
    const root = repoRootOf(run.workspaceRoot, repoPath);
    const head = await this.tryGit(root, ['rev-parse', '--verify', '-q', 'HEAD']);
    if (!head.ok) return null;
    const baseRef = head.stdout.trim();
    const branch = (await this.tryGit(root, ['symbolic-ref', '--short', '-q', 'HEAD'])).stdout.trim();
    const repo: IsolationRepo = {
      path: repoPath,
      root,
      baseRef,
      ...(branch ? { baseBranch: branch } : { startedDetached: true as const }),
      integrationBranch: integrationBranchFor(run.id),
    };
    if (!(await this.makeIntegration(run, repo, baseRef, owner)).ok) return null;
    if (await this.acceptsWorktree(run, repo)) return repo;
    await this.tryGit(root, ['branch', '-D', repo.integrationBranch]);
    return null;
  }

  /** Makes the repo's integration branch at `at`, never over one that is there, with whose run it is in the branch's own log from its first moment ({@link ownerMark}). */
  private makeIntegration(run: IsolationRun, repo: IsolationRepo, at: string, owner: RunOwner | undefined): Promise<GitResult> {
    if (!owner) return this.tryGit(repo.root, ['branch', repo.integrationBranch, at]);
    return this.tryGit(repo.root, ['update-ref', '--create-reflog', '-m', ownerMark(owner, stateRootOf(run)), `refs/heads/${repo.integrationBranch}`, at, '']);
  }

  /**
   * The run's read-only snapshot of a repo of its group, of the run's start
   * (ADR-0014), taken the first time a task that declares repos leaves this
   * one out, or null when git could not take it: a task then gets a
   * worktree there, as a declared repo does, and its landing still refuses
   * what it writes. Taken again here for a run from before snapshots, or one
   * a crash cut short, of the same start, and for one a task wrote: its
   * modes are the runner's to lift, so what is in it is checked each time a
   * task is given it or lands, and every task that could have written it is
   * held to that write. What each snapshot's `.git` held when taken is kept
   * in the run's record (`snapshotDigests`), which no task is handed a path
   * to: a snapshot the run took that is gone, or one there the record holds
   * no digest for, is held as written too. With `at`, the snapshot of that
   * later integration tip instead (D20), held to the same checks.
   */
  private async snapshotFor(run: IsolationRun, repo: IsolationRepo, at?: string): Promise<string | null> {
    const dir = at === undefined ? snapshotOf(this.runRoot(run), repo.path) : snapshotAtOf(this.runRoot(run), repo.path, at);
    const git = (cwd: string, args: string[]): Promise<string> => this.git(cwd, args);
    try {
      ensureStateDirIgnored(stateRootOf(run));
      let taken = snapshotDigestOf(run, repo.path, at);
      if (await snapshotWritten(git, dir, at ?? repo.baseRef, taken)) {
        this.heldToSnapshotWrite(run, repo, at);
        // The digest goes with the snapshot: a take that fails now leaves neither, which is a snapshot never taken.
        keepSnapshotDigest(run, repo.path, at, undefined);
        taken = undefined;
        dropSnapshot(dir);
      }
      keepSnapshotDigest(run, repo.path, at, await takeSnapshot(git, repo.root, at ?? repo.baseRef, dir, taken));
      return dir;
    } catch {
      return null;
    }
  }

  /**
   * The integration tip a task reads `repo` at when it does not declare it:
   * the branch's tip as it is cut, once a task it depends on, directly or
   * not, has landed there (D20), so it reads the work it was ordered after;
   * else what the run last took in from the user's branch (ADR-0013), which
   * holds no sibling's work it was not ordered after; else undefined, the run's
   * start. A repair of a conflict with the user's branch reads the tip whoever
   * landed there: it brings the whole run together with that branch (ADR-0015).
   */
  private async readsAt(run: IsolationRun, task: Task, repo: IsolationRepo): Promise<string | undefined> {
    const dependencies = run.landedOn?.[task.id] ?? [];
    if (!branchRepairOf(run, task.id) && !dependencies.some((id) => landedIn(run, id, repo.path))) {
      const takenIn = baseTakeInsIn(run, repo.path).at(-1)?.theirs;
      if (takenIn) this.dropPassedSnapshots(run, repo, takenIn);
      return takenIn;
    }
    const tip = (await this.git(repo.root, ['rev-parse', '--verify', `${repo.integrationBranch}^{commit}`])).trim();
    return tip === repo.baseRef ? undefined : tip;
  }

  /** A user who commits often would leave a whole checkout behind for each take-in: those before `current` go once no task has one linked. */
  private dropPassedSnapshots(run: IsolationRun, repo: IsolationRepo, current: string): void {
    for (const { theirs } of baseTakeInsIn(run, repo.path)) {
      if (theirs === current || snapshotDigestOf(run, repo.path, theirs) === undefined) continue;
      if (Object.values(run.tasks).some((record) => record.snapshotTips?.[repo.path] === theirs && isLink(path.join(record.workspace, repo.path)))) continue;
      dropSnapshot(snapshotAtOf(this.runRoot(run), repo.path, theirs));
      keepSnapshotDigest(run, repo.path, theirs, undefined);
    }
  }

  /**
   * The run's snapshot of `repo` (of its start, or with `at` of that tip) was
   * written. Any task that has it linked may
   * have written it, the one landing now or one still running, and which one
   * did no file says: each one's landing is refused (ADR-0014), in words
   * that claim the write for none of them, so none lands as if it had kept
   * to its repos, and none is offered a landing of kept work the write is not in.
   */
  private heldToSnapshotWrite(run: IsolationRun, repo: IsolationRepo, at?: string): void {
    for (const record of Object.values(run.tasks)) {
      if (record.repos[repo.path] || !isLink(path.join(record.workspace, repo.path)) || record.snapshotTips?.[repo.path] !== at) continue;
      const written = new Set([...(record.snapshotWrites ?? []), repo.path]);
      record.snapshotWrites = run.repos.map((r) => r.path).filter((p) => written.has(p));
    }
  }

  /**
   * Whether git will add a worktree for this repo. Only trying tells — a
   * repository format it cannot extend, an admin directory it cannot write —
   * and a refusal found here shares the repo for the whole run instead of
   * failing its first task. `--no-checkout` keeps the try cheap.
   */
  private async acceptsWorktree(run: IsolationRun, repo: IsolationRepo): Promise<boolean> {
    const dir = this.integrationDir(run, repo);
    ensureStateDirIgnored(stateRootOf(run));
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const added = await this.tryGit(repo.root, ['worktree', 'add', '-q', '--no-checkout', dir, repo.integrationBranch]);
    await this.removeWorktreeDir(run, repo, dir, []);
    return added.ok;
  }

  /**
   * What each task workspace links live from the real workspace: everything
   * outside the isolated repos except `.ordewell` and `.git`. A directory that
   * holds a deeper repo is recreated rather than linked, so the repo's worktree
   * can sit at its real path inside it.
   */
  private sharedPaths(workspaceRoot: string, isolated: string[]): string[] {
    if (isolated.includes(SELF_REPO)) return [];
    const shared: string[] = [];
    const walk = (rel: string): void => {
      for (const name of listDir(path.join(workspaceRoot, rel))) {
        if (!rel && (name === STATE_DIR || name === '.git')) continue;
        const child = rel ? `${rel}/${name}` : name;
        if (isolated.includes(child)) continue;
        if (isolated.some((p) => p.startsWith(`${child}/`))) walk(child);
        // A link that leads nowhere, such as an editor's lock file, has nothing to share, and linking it would fail every task.
        else if (resolves(path.join(workspaceRoot, child))) shared.push(child);
      }
    };
    walk('');
    return shared;
  }

  /**
   * Where a task's link to a shared path leads. A child plan's workspace holds
   * only a link to it, so the task is linked to the checkout under the state
   * root, as its installs are (ADR-0055 D11): a sealed run sees no other plan's
   * worktree, and could follow no link through one.
   */
  private sharedSource(run: IsolationRun, rel: string): string {
    const source = path.join(run.workspaceRoot, rel);
    const live = path.join(stateRootOf(run), rel);
    try {
      return fs.realpathSync.native(source) === path.join(fs.realpathSync.native(stateRootOf(run)), rel) ? live : source;
    } catch {
      return source;
    }
  }

  prepare(task: Task, run: IsolationRun, intent: PrepareIntent = 'fresh', opts: { readOnly?: boolean; takeIn?: TakeInWatch; holds?: readonly BranchConflict[] } = {}): Promise<PreparedTask> {
    // The turn first, for any intent: a group's integration tips are only a consistent set between landings. A fresh task branched mid-landing
    // would hold a merge that is rolled back a moment later, and land it through its own.
    return this.inTurn(() => this.admin(stateRootOf(run), async () => {
      // Before the earlier attempt goes or anything else changes: a gone branch the run landed work on refuses the task (ADR-0014).
      const gone = await this.goneIntegrations(run);
      const previous = run.tasks[task.id];
      const replaced = previous ? await this.removeTask(run, previous, { dropRecord: true, intent }) : noRemoval();
      const [refused] = replaced.refused;
      if (refused) {
        throw new Error(unkeptWork(refused));
      }
      const { branch, dir } = this.namesFor(run, task);
      // What the record did not name: a crash between `worktree add` and the save, or a record lost to another save, leaves a registration, a
      // directory or a branch that would fail the add below, or be reset by it.
      const leftover = await this.clearLeftovers(run, task, { branch, dir });
      // Its child's run is tied to this path and its path to this run, so a Continue that cannot open leaves the next one what to reopen by, and the work to restore (ADR-0055 D17).
      const keepChild = (work: PreservedWork[]): void => {
        if (intent === 'restore' && previous?.childSession) run.tasks[task.id] = { ...previous, status: 'kept', repos: {}, continuationWork: work };
      };
      const [stuck] = leftover.refused;
      if (stuck) {
        keepChild([...replaced.preserved, ...leftover.preserved, ...(previous?.continuationWork ?? [])]);
        throw new Error(unkeptWork(stuck));
      }
      const preserved = intent === 'restore'
        ? [...replaced.preserved, ...leftover.preserved, ...(previous?.continuationWork ?? [])]
        : [...replaced.preserved, ...leftover.preserved];

      const record: IsolationTaskRecord = {
        taskId: task.id, order: task.order, title: task.title, branch, workspace: dir, status: 'active', repos: {},
        ...(opts.readOnly || (intent === 'restore' && previous?.readOnly) ? { readOnly: true } : {}),
        // A restore continues the same work, so its merges keep the subject its landing stated; a fresh attempt states its own.
        ...(intent === 'restore' && previous?.commit ? { commit: previous.commit } : {}),
        // And the same child, which Continue reopens (ADR-0055 D17); a fresh attempt starts one over (D15).
        ...(intent === 'restore' && previous?.childSession ? { childSession: previous.childSession } : {}),
      };
      let cwd = dir;
      const copied: string[] = [];
      const setupFailed: SetupFailure[] = [];
      let restoration: PreparedTask['restoration'];
      try {
        ensureStateDirIgnored(stateRootOf(run));
        // A repo group's change task writes only the repos it declares; it reads the rest through the run's snapshots (ADR-0014),
        // of the run's start, or of the integration tip where a task it depends on landed (D20).
        // A repo its kept work is restored into gets a worktree too, so the attempt can go on from that work or undo it.
        const declared = declaredWrites(task, run.repos.map((repo) => repo.path));
        const restored = new Set(intent === 'restore' ? preserved.map((kept) => kept.repo) : []);
        // Every repo before the first worktree, so one git cannot remake leaves none made; a snapshot's task lands there too.
        await this.remakeIntegrations(run, gone);
        // Not under a restore: kept work goes back onto the tip it is likeliest to fit, and new commits below it could only make it conflict.
        if (opts.takeIn && intent === 'fresh') await this.takeInBase(run, run.repos, opts.takeIn);
        for (const repo of run.repos) {
          const worktree = path.join(dir, repo.path);
          fs.mkdirSync(path.dirname(worktree), { recursive: true });
          const reads = declared && !declared.includes(repo.path) && !restored.has(repo.path);
          const at = reads ? await this.readsAt(run, task, repo) : undefined;
          const snapshot = reads ? await this.snapshotFor(run, repo, at) : null;
          if (snapshot) {
            linkPath(snapshot, worktree, this.platform);
            if (at !== undefined) record.snapshotTips = { ...record.snapshotTips, [repo.path]: at };
            continue;
          }
          const holds = opts.holds?.find((conflict) => conflict.repo === repo.path);
          const tip = holds?.theirs ?? (await this.git(repo.root, ['rev-parse', repo.integrationBranch])).trim();
          // -B stays for a branch with no work to lose: clearLeftovers kept and removed what a crashed attempt left, so nothing is reset here that was not kept.
          await this.git(repo.root, [...await this.checkout(repo.root, record.readOnly === true), 'worktree', 'add', '-q', '-B', branch, worktree, tip]);
          record.repos[repo.path] = { worktree, linked: [], baseRef: tip, ...(holds ? { changed: true, taskTip: tip } : {}) };
        }

        if (intent === 'restore') {
          restoration = await this.restorePrevious(record, preserved);
          const now = preserved.map((kept) => (restoration === 'fallback' ? { ...kept, told: true as const } : kept));
          const from = [...(previous?.continuedFrom ?? []).filter((was) => !now.some((kept) => kept.repo === was.repo && kept.branch === was.branch)), ...now];
          if (from.length > 0) record.continuedFrom = from;
        }

        // A group re-takes its loose paths for every task, so a file the user
        // adds mid-run is shared from the next task on; a lone repository's
        // shared paths are the repositories nested in it, fixed for the run.
        const self = run.repos.find((r) => r.path === SELF_REPO);
        if (!self) run.shared = this.sharedPaths(run.workspaceRoot, run.repos.map((r) => r.path));

        for (const repo of run.repos) {
          const entry = record.repos[repo.path];
          if (!entry) continue;
          const inRepo = await this.inWorkspacePlace(repo, entry.worktree);
          if (repo.path === SELF_REPO) cwd = inRepo;
          const options = { links: this.deps.config.worktreeLinks, platform: this.platform, resolvePath: this.resolvePath };
          // From the checkout under the state root: a delegated task's worktree holds only links to it (ADR-0055 D11).
          const source = { ...repo, root: repoRootOf(stateRootOf(run), repo.path) };
          const leaveOut = await this.editsNotLinked(run, repo, source.root, inRepo);
          let boot;
          try {
            boot = await bootstrap(source, inRepo, { ...options, leaveOut, setupCommand: this.deps.config.worktreeSetupCommand });
          } catch (err) {
            if (!(err instanceof SetupCommandError)) throw err;
            // The setting is not scoped to one repository: a user-level VS Code
            // setting or an exported variable follows the user into every
            // workspace, and a group runs it in every repo. A command that does
            // not fit this repo must not stop the run, so the repo gets the
            // default links instead, from a checkout wiped of whatever the
            // command left half-done.
            await this.git(entry.worktree, [...await this.checkout(entry.worktree, record.readOnly === true), 'reset', '-q', '--hard']);
            await this.git(entry.worktree, ['clean', '-ffdxq']);
            boot = await bootstrap(source, inRepo, { ...options, leaveOut });
            setupFailed.push({ repo: repo.path, detail: err.detail });
          }
          entry.linked = boot.linked;
          copied.push(...boot.copied.map((name) => path.posix.join(repo.path, name)));
        }

        // After the bootstrap: a nested repo already live through a linked
        // artifact (`vendor/`, `.venv/`) is left as it is, so the whole artifact
        // stays linked. A lone repository's shared paths sit inside its worktree,
        // so they are recorded like its bootstrapped artifacts and kept out of
        // its commit.
        for (const rel of run.shared) {
          const source = this.sharedSource(run, rel);
          const target = path.join(cwd, rel);
          // A shared path that vanished mid-run is left out rather than failing
          // the task: a group re-scans for every task, a lone repository's
          // nested repositories are fixed for the run.
          if (!resolves(source) || lexists(target)) continue;
          fs.mkdirSync(path.dirname(target), { recursive: true });
          // The install of a package manager's workspace the repositories are packages of: mirrored as a repository's own is (ADR-0013).
          if (path.basename(rel) === 'node_modules' && fs.statSync(source).isDirectory()) {
            copied.push(...mirrorDir(source, target, { platform: this.platform, from: run.workspaceRoot, to: cwd }).map((name) => path.join(rel, name)));
          } else if (linkPath(source, target, this.platform) === 'copy') copied.push(rel);
          const entry = self ? record.repos[SELF_REPO] : undefined;
          if (entry) entry.linked.push(rel);
        }
        for (const repo of run.repos) {
          const entry = record.repos[repo.path];
          if (entry) await this.excludeLinks(entry, await this.prefixOf(repo));
        }
        // Last, so a restore above that falls back resets to the tip and not to a tree with conflicts marked in it.
        await this.readAgainstGitsMerge(run, record);
        const [stopped] = opts.holds ?? [];
        if (stopped) {
          // The user's branch, as a task's whose landing conflicted: from here on it is repaired as any is (ADR-0015).
          Object.assign(record, { status: 'conflict', conflictRepo: stopped.repo, conflictFiles: stopped.files, repairs: branchRepairOf(run, task.id)?.before ?? 0 });
          record.commit = { subject: baseTakeInSubject(stopped.branch) };
          record.repairedFiles = opts.holds!.flatMap(({ repo, files }) => files.map((file) => (repo === SELF_REPO ? file : `${repo}/${file}`)));
        }
      } catch (err) {
        record.status = 'failed';
        await this.removeTask(run, record, { dropRecord: false, preserve: false });
        keepChild(preserved);
        // The attempt this one replaced is gone with its record; where its work went is the one thing left to say.
        const untold = intent === 'restore' ? (previous?.continuedFrom ?? []).filter((was) => !was.told && !preserved.some((kept) => kept.repo === was.repo && kept.branch === was.branch)) : [];
        const unsaid = [...preserved, ...untold];
        throw unsaid.length > 0 ? new PrepareFailedError(err, unsaid) : err;
      }
      run.tasks[task.id] = record;
      return {
        cwd, branch, copied,
        ...(setupFailed.length > 0 ? { setupFailed } : {}),
        ...(preserved.length > 0 ? { preserved } : {}),
        ...(restoration ? { restoration } : {}),
      };
    }));
  }

  /**
   * Take what is new on the user's branch into the integration branches of
   * `repos`, each on its own (ADR-0013): only where it merges cleanly, and
   * where it does not, or anything is unsure, that repo stays as it is. The
   * caller holds the turn, so no landing is under way, and no worktree of a
   * task is touched. Never throws: a run without it is the run as it always was.
   *
   * The checkouts' turn is held for as long as the tips are read, so a group
   * another session is merging is not read half merged; where that session has
   * it, nobody waits, and the next call looks again.
   */
  private async takeInBase(run: IsolationRun, repos: readonly IsolationRepo[], watch: TakeInWatch): Promise<void> {
    // A child plan's checkout is its delegated task's worktree, which nobody but its own Merge all commits to.
    if (run.stateRoot !== undefined || run.landing) return;
    const took: TookIn[] = [];
    try {
      for (const repo of repos) await this.dropUnmadeTakeIns(run, repo);
      if ((await this.newBaseTips(run, repos)).length === 0 || !(await this.canPreflight())) return;
      const turn = await takeCheckouts([...(await this.checkoutLocks(repos)).keys()], 0);
      if ('busy' in turn) return;
      const tips = await this.newBaseTips(run, repos).finally(() => turn.release());
      for (const { repo, branch, theirs } of tips) {
        const result = await this.takeInFrom(run, repo, branch, theirs, watch).catch(() => null);
        if (!result) continue;
        // Nothing was changed: the run goes on without `theirs` until a later look finds it merges, or a Merge all has it repaired (ADR-0015).
        if ('conflict' in result) continue;
        took.push({ repo: repo.path, branch, commits: result.commits });
      }
    } catch {
      // Nothing half done is left: a branch moves last, in one step.
    }
    if (took.length > 0) watch.took(took);
  }

  async branchConflicts(run: IsolationRun, repoPaths: readonly string[]): Promise<BranchConflict[] | null> {
    if (run.stateRoot !== undefined || !(await this.canPreflight())) return null;
    return this.inTurn(async () => {
      const repos = run.repos.filter((repo) => repoPaths.includes(repo.path));
      const turn = await takeCheckouts([...(await this.checkoutLocks(repos)).keys()], 0);
      if ('busy' in turn) return null;
      const tips = await this.newBaseTips(run, repos).finally(() => turn.release());
      const found: BranchConflict[] = [];
      for (const { repo, branch, theirs } of tips) {
        const ours = (await this.git(repo.root, ['rev-parse', '--verify', `refs/heads/${repo.integrationBranch}^{commit}`])).trim();
        const trial = await this.mergeTrial(repo, ours, theirs);
        const files = trial.ok ? [] : mergeTreeConflict(trial);
        if (!files) return null;
        if (files.length === 0) continue;
        const base = (await this.git(repo.root, ['merge-base', ours, theirs])).trim();
        const brought = await this.git(repo.root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--relative=', '--name-only', '-z', base, theirs]);
        // Left out for the reason a clean take-in leaves it out: see {@link takeInFrom}.
        if ((await this.configIn(repo, nulList([brought]))).length > 0) return null;
        const at = files.map((file) => `:(top,literal)${file}`);
        const landed = new Map(landingsIn(run, repo.path).map(({ taskId, merge }) => [merge, taskId]));
        const line = await this.git(repo.root, ['rev-list', '--first-parent', `${base}..${ours}`, '--', ...at]);
        const commits = await this.git(repo.root, ['log', '--no-show-signature', '--no-merges', '--format=%s', '-n', String(COMMITS_NAMED), `${base}..${theirs}`, '--', ...at]);
        found.push({
          repo: repo.path, branch, ours, theirs, files,
          changedBy: [...new Set(line.split(/\r?\n/).flatMap((commit) => landed.get(commit) ?? []))],
          commits: commits.split(/\r?\n/).filter(Boolean),
        });
      }
      return found.length > 0 ? found : null;
    });
  }

  /**
   * Read a repair of a conflict with the user's branch against what git makes
   * of the two sides by itself, conflicts marked: how it settled them is all
   * that is left to see, and neither side's work is taken for the task's.
   */
  private async readAgainstGitsMerge(run: IsolationRun, record: IsolationTaskRecord, tips: Readonly<Record<string, string>> = {}, brought: Readonly<Record<string, string>> = {}): Promise<void> {
    for (const [repoPath, side] of Object.entries(branchRepairOf(run, record.taskId)?.sides ?? {})) {
      const theirs = brought[repoPath] ?? side.theirs;
      const repo = run.repos.find((r) => r.path === repoPath);
      const entry = record.repos[repoPath];
      if (!repo || !entry) continue;
      const ours = tips[repoPath] ?? (await this.git(repo.root, ['rev-parse', '--verify', `refs/heads/${repo.integrationBranch}^{commit}`])).trim();
      const tree = (await this.mergeTrial(repo, ours, theirs)).stdout.split('\0')[0].trim();
      const made = await this.tryGit(repo.root, [...SIDE_COMMIT_IDENTITY, 'commit-tree', tree, '-p', ours, '-p', theirs, '-m', 'Both sides as git merges them']);
      if (made.ok) entry.baseRef = made.stdout.trim();
    }
  }

  /**
   * Try a merge nobody asked for, as a tree alone. It runs no driver or filter
   * the repository's own config names: a file one would merge reads as a conflict.
   */
  private async mergeTrial(repo: IsolationRepo, ours: string, theirs: string): Promise<GitResult> {
    return this.tryGit(repo.root, [...await this.programsOff(repo), 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', ours, theirs]);
  }

  private async programsOff(repo: IsolationRepo): Promise<string[]> {
    return (await Promise.all([mergeDriversOff(this.gitInvoker, repo.root), filtersOff(this.gitInvoker, repo.root, 'repository')])).flat();
  }

  /** Forget a take-in whose merge the integration branch does not hold: it was saved, and a crash came before the branch moved, or the branch was made again since. */
  private async dropUnmadeTakeIns(run: IsolationRun, repo: IsolationRepo): Promise<void> {
    const saved = baseTakeInsIn(run, repo.path);
    // Each was made on top of those before it, so from the newest the branch holds, it holds them all.
    let made = saved.length;
    while (made > 0 && (await this.isAncestor(repo.root, saved[made - 1].merge, `refs/heads/${repo.integrationBranch}`)) === 'no') made--;
    if (made < saved.length) keepBaseTakeIns(run, repo.path, saved.slice(0, made));
  }

  /**
   * The repos whose base branch, checked out, holds commits the run does not,
   * on top of what it last knew there. A branch renamed, deleted, reset or
   * rebased, or another one checked out, is not one of them: whatever the user
   * is doing there, the run goes on from what it has.
   */
  private async newBaseTips(run: IsolationRun, repos: readonly IsolationRepo[]): Promise<{ repo: IsolationRepo; branch: string; theirs: string }[]> {
    const found: { repo: IsolationRepo; branch: string; theirs: string }[] = [];
    for (const repo of repos) {
      if (!repo.baseBranch) continue;
      const ref = `refs/heads/${repo.baseBranch}`;
      if ((await this.tryGit(repo.root, ['symbolic-ref', '-q', 'HEAD'])).stdout.trim() !== ref) continue;
      const tip = await this.tryGit(repo.root, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]);
      if (!tip.ok) continue;
      const theirs = tip.stdout.trim();
      if ((await this.isAncestor(repo.root, theirs, `refs/heads/${repo.integrationBranch}`)) !== 'no') continue;
      const known = baseTakeInsIn(run, repo.path).at(-1)?.theirs ?? repo.baseRef;
      if ((await this.isAncestor(repo.root, known, theirs)) !== 'yes') continue;
      // A new branch may have taken the name of the one the run started on.
      if (!(await this.userBranches(repo))?.includes(ref)) continue;
      found.push({ repo, branch: repo.baseBranch, theirs });
    }
    return found;
  }

  /**
   * Merge `theirs` into one repo's integration branch: a tree first, then a
   * commit off to the side, saved on the run before the branch moves onto it,
   * as a revert's is ({@link revertLanding}). Null where there is nothing to
   * take in, or it is not to be taken in now.
   */
  private async takeInFrom(run: IsolationRun, repo: IsolationRepo, branch: string, theirs: string, watch: TakeInWatch): Promise<{ commits: number } | { conflict: string[] } | null> {
    const onto = (await this.git(repo.root, ['rev-parse', '--verify', `refs/heads/${repo.integrationBranch}^{commit}`])).trim();
    const trial = await this.mergeTrial(repo, onto, theirs);
    if (!trial.ok) {
      const conflict = mergeTreeConflict(trial);
      return conflict && { conflict };
    }
    const tree = trial.stdout.split('\0')[0].trim();
    // The user merged what this run landed, and nothing else: there is nothing in it the run does not have.
    if (tree === await this.treeOf(repo, onto)) return null;
    const brought = await this.git(repo.root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--relative=', '--name-only', '-z', onto, tree]);
    // Runner configuration is active in a run only by a person's own start from a branch that holds it (ADR-0028). Taken in, it
    // would hold every later start of this run, so the run goes on without it instead.
    if ((await this.configIn(repo, nulList([brought]))).length > 0) return null;

    const made = await this.commitTree(repo, tree, [onto, theirs], baseTakeInMessage(branch, this.deps.plannedWith?.() ?? false));
    if (!made.ok) return null;
    const merge = made.stdout.trim();
    const before = baseTakeInsIn(run, repo.path);
    keepBaseTakeIns(run, repo.path, [...before, { merge, theirs, base: await this.baseWith(repo, before.at(-1)?.base ?? repo.baseRef, { onto, merge, theirs }) }]);
    watch.persist();
    if (!('onto' in await this.moveIntegration(run, repo, onto, merge))) {
      keepBaseTakeIns(run, repo.path, before);
      watch.persist();
      return null;
    }
    const counted = await this.tryGit(repo.root, ['rev-list', '--count', '--no-merges', `${onto}..${theirs}`]);
    return { commits: Math.max(1, Number(counted.stdout.trim()) || 0) };
  }

  /**
   * What the run's own work is read against once `merge` took `theirs` in:
   * `before`, what it was read against until then, with what the merge brought
   * put on it. That is `theirs` itself, unless the user's branch holds work of
   * this run, as after a Merge all part-way: read against `theirs`, that work
   * would drop out of the run's diff. Where what came changes that very work,
   * it is the user's branch's by now, and `theirs` is all there is to say.
   */
  private async baseWith(repo: IsolationRepo, before: string, { onto, merge, theirs }: { onto: string; merge: string; theirs: string }): Promise<string> {
    const trial = await this.mergeOver(repo, onto, before, merge, await this.programsOff(repo));
    const tree = trial.stdout.split('\0')[0].trim();
    if (!trial.ok || tree === await this.treeOf(repo, theirs)) return theirs;
    const made = await this.tryGit(repo.root, [...SIDE_COMMIT_IDENTITY, 'commit-tree', tree, '-p', theirs, '-m', 'What a run took in']);
    return made.ok ? made.stdout.trim() : theirs;
  }

  private async treeOf(repo: IsolationRepo, commit: string): Promise<string> {
    return (await this.git(repo.root, ['rev-parse', '--verify', `${commit}^{tree}`])).trim();
  }

  /** Commit a tree with no worktree. `commit-tree` reads no `commit.gpgsign`, and a repository that signs its commits signs this one. */
  private async commitTree(repo: IsolationRepo, tree: string, parents: readonly string[], message: string): Promise<GitResult> {
    const sign = (await this.tryGit(repo.root, ['config', '--type=bool', 'commit.gpgsign'])).stdout.trim() === 'true' ? ['-S'] : [];
    return this.tryGit(repo.root, ['commit-tree', ...sign, tree, ...parents.flatMap((parent) => ['-p', parent]), ...messageArgs(message)]);
  }

  /**
   * The artifacts in `source` that a run from the user's last commit does not
   * link into `worktree`, since they hold edits the user was told no agent sees
   * or changes: a new `.env.example`, say, whether staged or not yet added. One
   * git ignores is no edit and is linked. A child plan's tasks go without what
   * the worktree it runs in went without, so its run needs no such word of its own.
   */
  private async editsNotLinked(run: IsolationRun, repo: IsolationRepo, source: string, worktree: string): Promise<ReadonlySet<string>> {
    if (!run.fromLastCommit && run.stateRoot === undefined) return new Set();
    const names = listDir(source).filter((name) => isDefaultLink(name) && !lexists(path.join(worktree, name)) && (run.fromLastCommit || !lexists(path.join(repo.root, name))));
    if (names.length === 0) return new Set();
    const listed = await this.git(source, ['ls-files', '--cached', '--others', '--exclude-standard', '--directory', '-z', '--', ...names.map((name) => `:(literal)${name}`)]);
    return new Set(listed.split('\0').filter(Boolean).map((file) => file.split('/')[0]));
  }

  /**
   * What a task's own names still hold when no record does: a worktree git
   * has registered (prunable or live) or a directory at its path, and the
   * branch itself. Under the session lease only this host prepares in the run
   * (ADR-0049), so a registration no live record holds is a crashed attempt's.
   * Its work is kept as {@link removeTask} keeps it; one that cannot be kept
   * leaves everything in place and is refused. A name another record of the
   * run holds is never touched, and fails the prepare instead.
   */
  private async clearLeftovers(run: IsolationRun, task: Task, names: { branch: string; dir: string }): Promise<IsolationRemoval> {
    const removal = noRemoval();
    const holder = Object.values(run.tasks).find((r) => r.taskId !== task.id && (
      r.branch === names.branch || path.resolve(r.workspace) === path.resolve(names.dir) || isInside(r.workspace, names.dir)));
    if (holder) throw new Error(`Its worktree path or branch is held by the record of task ${holder.order} (${holder.title}); Ordewell will not remove it`);
    const found: { repo: IsolationRepo; worktree: string; target: RemovalTarget }[] = [];
    for (const repo of run.repos) {
      await this.tryGit(repo.root, ['worktree', 'prune']);
      const listed = await this.tryGit(repo.root, ['worktree', 'list', '--porcelain']);
      if (!listed.ok) {
        removal.refused.push({ worktree: names.dir, reason: 'git could not list the worktrees that may hold it' });
        return removal;
      }
      const registered = listed.stdout.split(/\r?\n\r?\n/).map((block) => ({
        worktree: /^worktree (.+)$/m.exec(block)?.[1],
        branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1],
      }));
      const at = new Set([path.join(names.dir, repo.path)]);
      for (const entry of registered) {
        // Outside the run's own directories it is not ours to remove, whatever branch it has; git's refusal then stands.
        if (entry.worktree && entry.branch === names.branch && isInside(this.runRoot(run), path.resolve(entry.worktree))) at.add(entry.worktree);
      }
      const base = { branch: names.branch, name: path.basename(names.dir), title: task.title };
      for (const worktree of at) {
        // `worktree prune` ran above, so a registration is a directory that exists; a path with neither, or a link to the run's snapshot of a repo, has nothing to keep or remove.
        if (!fs.existsSync(worktree) || isLink(worktree)) continue;
        const linked = leftoverLinks(path.join(worktree, await this.prefixOf(repo)));
        found.push({ repo, worktree, target: { ...base, worktree, linked } });
      }
      found.push({ repo, worktree: names.dir, target: { ...base, linked: [] } });
    }
    const alreadyDeferred = this.isDeferred(run, names.dir);
    if (!alreadyDeferred) {
      for (const { repo, worktree, target } of found) {
        try {
          const kept = await this.preserve(run, repo, target);
          if (kept && !removal.preserved.some((p) => p.repo === kept.repo && p.branch === kept.branch)) removal.preserved.push(kept);
        } catch (err) {
          removal.refused.push({ worktree, reason: firstLine(err instanceof Error ? err.message : String(err)) });
          return removal;
        }
      }
    }
    let deferred = false;
    for (const { repo, worktree, target } of found) {
      const left = target.worktree ? await this.removeWorktreeDir(run, repo, worktree, target.linked) : null;
      if (typeof left === 'string') {
        removal.refused.push({ worktree, reason: left });
        return removal;
      }
      if (left === false) deferred = true;
    }
    for (const repo of run.repos) await this.tryGit(repo.root, ['branch', '-D', names.branch]);
    const left = deferred
      ? this.clearWorkspaceLinks(run, names.dir).refusal
      : await this.removeTaskWorkspace(run, names.dir);
    if (typeof left === 'string') {
      removal.refused.push({ worktree: names.dir, reason: left });
      return removal;
    }
    if (left === false) deferred = true;
    if (deferred) this.markDeferred(run, names.dir);
    else this.clearDeferred(run, names.dir);
    return removal;
  }

  private async restorePrevious(record: IsolationTaskRecord, preserved: PreservedWork[]): Promise<'restored' | 'fallback'> {
    for (const kept of preserved) {
      const { worktree } = record.repos[kept.repo];
      try {
        // Named for the task: git's default names the internal branch, and this merge lands with the task.
        await this.git(worktree, [...VERBATIM, 'merge', ...OWN_MERGE, '--no-edit', ...messageArgs(this.message('restore-merge', record)), kept.commit]);
      } catch (err) {
        const unmerged = await this.git(worktree, ['diff', '--name-only', '--diff-filter=U']);
        if (!unmerged.trim()) throw err;
        record.continuationWork = preserved;
        // A restore puts back the whole task or none of it, as a landing does.
        for (const entry of Object.values(record.repos)) {
          await this.tryGit(entry.worktree, ['merge', '--abort']);
          await this.git(entry.worktree, ['reset', '--hard', entry.baseRef!]);
        }
        return 'fallback';
      }
    }
    return 'restored';
  }

  reopen(task: Task, run: IsolationRun): Promise<PreparedTask> {
    return this.admin(stateRootOf(run), async () => {
      const record = run.tasks[task.id];
      if (record?.status !== 'conflict') throw new Error(`Task ${task.order} has no conflict to repair`);
      let cwd = record.workspace;
      const repairBase: Record<string, string> = {};
      for (const repo of run.repos) {
        const entry = record.repos[repo.path];
        if (!entry) continue;
        if (!fs.existsSync(entry.worktree)) throw new Error(`The worktree of task ${task.order} is gone: ${entry.worktree}`);
        if (repo.path === SELF_REPO) cwd = await this.inWorkspacePlace(repo, entry.worktree);
        // A record from before `changed` was kept names only the repo that stopped it.
        if (entry.changed || repo.path === record.conflictRepo) {
          repairBase[repo.path] = (await this.git(repo.root, ['rev-parse', '--verify', repo.integrationBranch])).trim();
        }
      }
      const files = (record.conflictFiles ?? []).map((file) => (record.conflictRepo && record.conflictRepo !== SELF_REPO ? `${record.conflictRepo}/${file}` : file));
      record.repairs = (record.repairs ?? 0) + 1;
      record.repairBase = repairBase;
      record.repairedFiles = [...new Set([...(record.repairedFiles ?? []), ...files])];
      record.status = 'repairing';
      await this.readAgainstGitsMerge(run, record, repairBase);
      return { cwd, branch: record.branch, copied: [] };
    });
  }

  async verifyRepair(task: Task, run: IsolationRun): Promise<RepairEvidence> {
    const record = run.tasks[task.id];
    if (!record?.repairBase) return { ok: false, reason: 'failed', repo: record?.conflictRepo ?? SELF_REPO };
    for (const repo of run.repos) {
      const entry = record.repos[repo.path];
      if (!entry) continue;
      try {
        await this.commitWorktree(repo, entry, this.message('work', record));
      } catch {
        return { ok: false, reason: 'failed', repo: repo.path };
      }
    }
    for (const repo of run.repos) {
      const base = record.repairBase[repo.path];
      if (base !== undefined) {
        const contains = await this.isAncestor(repo.root, base, record.branch);
        if (contains !== 'yes') return { ok: false, reason: contains === 'no' ? 'not-merged' : 'failed', repo: repo.path };
      }
      // A repo the landing did not change has no `repairBase`, and a repair can still edit it (ADR-0055 D14).
      const from = base ?? record.repos[repo.path]?.taskTip;
      if (from === undefined) continue;
      const check = await this.tryGit(repo.root, ['-c', 'core.quotePath=false', 'diff', '--check', from, record.branch]);
      // Exit 2 is "found something", which is whitespace just as often; anything else is git failing.
      if (!check.ok && check.code !== 2) return { ok: false, reason: 'failed', repo: repo.path };
      const files = leftoverMarkerFiles(check.stdout);
      if (files.length > 0) return { ok: false, reason: 'conflict-markers', repo: repo.path, files };
    }
    return { ok: true };
  }

  async repairPaths(task: Task, run: IsolationRun): Promise<string[]> {
    const record = run.tasks[task.id];
    const paths: string[] = [];
    for (const repo of run.repos) {
      const from = record?.repairBase?.[repo.path] ?? record?.repos[repo.path]?.taskTip;
      if (from === undefined) continue;
      const prefix = await this.prefixOf(repo);
      const listed = await this.git(repo.root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--relative=', '--name-only', '-z', from, record.branch]);
      const names = listed.split('\0').filter(Boolean).flatMap((file) => changeNames(file, prefix, true));
      paths.push(...names.map((file) => (repo.path === SELF_REPO ? file : `${repo.path}/${file}`)));
    }
    return paths;
  }

  /**
   * The place in a repo's worktree that matches where the workspace sits in
   * the real repo: the worktree itself, or a subdirectory of it when the
   * workspace root is a subdirectory of the repository.
   */
  private async inWorkspacePlace(repo: IsolationRepo, worktree: string): Promise<string> {
    const prefix = await this.prefixOf(repo);
    return prefix ? path.join(worktree, prefix) : worktree;
  }

  /**
   * The runner configuration among the paths a landing brought (ADR-0028),
   * named as the launch check names it: from a group's repository, its path
   * first; in a lone repository whose workspace is below its top, at the top
   * and in the directory the runner starts in.
   */
  private async configIn(repo: IsolationRepo, paths: readonly string[]): Promise<string[]> {
    if (repo.path !== SELF_REPO) return runnerConfigFromTop(paths, '').map((name) => path.posix.join(repo.path, name));
    return runnerConfigFromTop(paths, paths.length > 0 ? await this.prefixOf(repo).catch(() => '') : '');
  }

  private async prefixOf(repo: IsolationRepo): Promise<string> {
    return (await this.git(repo.root, ['rev-parse', '--show-prefix'])).trim();
  }

  integrate(task: Task, run: IsolationRun, persist: () => void = () => undefined, commit?: HandoffCommit, place = task.order): Promise<IsolationOutcome> {
    const record = run.tasks[task.id];
    if (record && commit) record.commit = commit;
    if (record?.readOnly) {
      // Whatever a read-only task changed was never meant to land (ADR-0046).
      record.status = 'failed';
      record.landingError = 'a read-only task lands nothing';
      return Promise.resolve('failed');
    }
    return new Promise((settle) => {
      this.waiting.push({ task, place, run, persist, settle });
      // Deferred a microtask so verdicts landing in the same tick queue up
      // together and plan order, not arrival order, decides who merges first.
      if (!this.draining) {
        this.draining = true;
        queueMicrotask(() => void this.drain());
      }
    });
  }

  release(run: IsolationRun, taskId: string, opts: { keep: boolean; record?: IsolationTaskRecord }): Promise<IsolationRemoval> {
    return this.admin(stateRootOf(run), async () => {
      const record = run.tasks[taskId];
      // Read under the lock a newer start's prepare may have held first, so it can be that start's record.
      if (!record || (opts.record && record !== opts.record)) return noRemoval();
      // A read-only task's worktree is never kept for inspection: nothing in it is work (ADR-0046).
      // A read-only task's worktree goes whatever it holds, unless it is a child's code root, which a Continue reopens (ADR-0055 D17).
      const removal = opts.keep && (!record.readOnly || record.childSession) ? noRemoval() : await this.removeTask(run, record, { dropRecord: true });
      if (opts.keep || removal.refused.length > 0) {
        // Off `active` so a crash-recovery prune does not mistake a kept attempt for an orphan.
        if (record.status === 'active') record.status = 'kept';
        else if (record.status === 'repairing') settleStatus(record, 'conflict');
      }
      return removal;
    });
  }

  handoff(run: IsolationRun): Promise<IsolationHandoff> {
    return this.inTurn(() => this.admin(stateRootOf(run), async () => {
      // A branch checked out in a worktree cannot be checked out in the main
      // one, and the user is about to review it.
      const refused = await this.removeIntegrationWorktrees(run);
      // The handoff has no place for a refusal, and settling the landing past a worktree still holding the branch would go on regardless: the caller tells the user why.
      if (refused) throw new Error(`the integration worktree at ${refused.worktree} was left in place: ${refused.reason}`);
      await this.settleLanding(run);
      return handoffOf(run);
    }));
  }

  pruneOrphans(run: IsolationRun, continuable: ReadonlySet<string> = new Set()): Promise<IsolationPruneResult> {
    const fault = this.recordRefusal(run);
    if (fault) return Promise.resolve({ kept: [], preserved: [], refused: [fault] });
    return this.inTurn(() => this.admin(stateRootOf(run), async () => {
      // A half-finished merge from a crash is easier to drop than to repair;
      // the branch refs are the only state that matters. What a landing had
      // merged goes back too, since the run was saved as not having it.
      const refused = await this.removeIntegrationWorktrees(run);
      const kept: IsolationPruneResult['kept'] = [];
      const removal = noRemoval();
      if (refused) return { kept, preserved: removal.preserved, refused: [refused] };
      await this.settleLanding(run);
      for (const record of Object.values(run.tasks)) {
        // Its worktree is a child's code root, whatever git finds in it. Off `active` as kept work is, and a read-only one too: Continue reopens the child there (ADR-0055 D17).
        if (record.childSession && (record.status === 'active' || record.status === 'kept')) {
          if (record.status === 'active') kept.push({ taskId: record.taskId, order: record.order, title: record.title });
          record.status = 'kept';
        } else if (record.readOnly) absorbRemoval(removal, await this.removeTask(run, record, { dropRecord: true }));
        else if (record.status === 'active') {
          // Adopting a plan is not proof its runner died: another host may
          // have adopted the same record mid-run. Deleting an active worktree
          // that still holds work would take the runner's commits and edits
          // with it, so it is kept exactly as an interrupted attempt's is.
          if (await this.holdsUnlandedWork(run, record)) {
            record.status = 'kept';
            kept.push({ taskId: record.taskId, order: record.order, title: record.title });
          } else if (continuable.has(record.taskId)) {
            // Empty, but the folder its saved session belongs to, named after this run: kept as a stopped attempt's is, so a Continue finds both.
            record.status = 'kept';
          } else {
            absorbRemoval(removal, await this.removeTask(run, record, { dropRecord: true }));
          }
        } else if (record.status === 'merged') absorbRemoval(removal, await this.removeTask(run, record, { dropRecord: false }));
        // The work a repair was given is committed on the branch; only the attempt died.
        else if (record.status === 'repairing') settleStatus(record, 'conflict');
      }
      absorbRemoval(removal, await this.removeUnowned(run));
      for (const repo of run.repos) await this.tryGit(repo.root, ['worktree', 'prune']);
      return { kept, ...removal };
    }));
  }

  /**
   * Whether an attempt record still holds work nobody else has: commits its
   * branch carries that the integration branch does not, or edits in its
   * worktree. Only an attempt that left neither behind is safe to prune.
   */
  async holdsUnlandedWork(run: IsolationRun, record: IsolationTaskRecord): Promise<boolean> {
    for (const repo of run.repos) {
      const entry = record.repos[repo.path];
      if (!entry) continue;
      if ((await this.brings(repo, record.branch)) !== false) return true;
      if (await this.worktreeHasChanges(entry, await this.prefixOf(repo), checkedOutWithFilters(record))) return true;
    }
    return false;
  }

  async holdsUnmergedWork(run: IsolationRun, record?: IsolationTaskRecord): Promise<boolean> {
    // A record that does not hold together is read nowhere, and reads as holding work, so nothing frees it.
    if (this.recordRefusal(run)) return true;
    try {
      if (record) return await this.recordUnmerged(run, record);
      for (const repo of run.repos) {
        const tip = await ownTip(this.gitInvoker, run, repo);
        if (!tip.ok && tip.code === 1) continue;
        if (!tip.ok || !(await this.mergedIntoHead(repo, tip.stdout.trim()))) return true;
      }
      // A landed record too: a worktree its landing's clean-up left can hold an edit or a commit made since, which a discard
      // would keep on a branch the sweep names to no one.
      for (const each of Object.values(run.tasks)) {
        if (await this.recordUnmerged(run, each)) return true;
      }
      return await this.unownedUnmerged(run);
    } catch {
      return true;
    }
  }

  /**
   * In each repo: edits in the worktree, or a tip the user's branch lacks: the
   * worktree's and the task branch's both, since a worktree moved off its
   * branch leaves the branch's commits to be deleted with it. And a file in
   * its task folder outside every repo, which no git status sees and the
   * folder's removal takes, as {@link landedWorktreeOnly} counts it.
   */
  private async recordUnmerged(run: IsolationRun, record: IsolationTaskRecord): Promise<boolean> {
    // Only ever a folder in the run's own: one a record names elsewhere is never removed. A read-only task's keeps nothing (ADR-0046).
    if (!record.readOnly && isInside(this.runRoot(run), record.workspace) && fs.existsSync(record.workspace)
      && holdsOutside(record.workspace, Object.values(record.repos).map((e) => e.worktree), run.shared)) return true;
    for (const repo of run.repos) {
      const entry = record.repos[repo.path];
      const tips = new Set<string>();
      if (entry && fs.existsSync(entry.worktree)) {
        // Asked outside a worktree, git would answer for the repository around it.
        if (!hasGitEntry(entry.worktree)) return true;
        if (await this.worktreeHasChanges(entry, await this.prefixOf(repo), checkedOutWithFilters(record))) return true;
        const head = await this.tryGit(entry.worktree, ['rev-parse', '--verify', 'HEAD']);
        if (!head.ok) return true;
        tips.add(head.stdout.trim());
      }
      const branch = await this.tryGit(repo.root, ['rev-parse', '--verify', '-q', `refs/heads/${record.branch}`]);
      if (!branch.ok && branch.code !== 1) return true;
      if (branch.ok) tips.add(branch.stdout.trim());
      for (const tip of tips) {
        if (!(await this.mergedIntoHead(repo, tip))) return true;
      }
    }
    return false;
  }

  /**
   * What a crash or a lost save leaves that no record names, and a discard
   * would keep on a branch ({@link removeUnowned}) or remove: a task folder in
   * the run's directory, its worktrees and what is beside them, and a branch
   * of the run's. Judged as a record's are.
   */
  private async unownedUnmerged(run: IsolationRun): Promise<boolean> {
    const owned = new Set(Object.values(run.tasks).map((r) => path.resolve(r.workspace)));
    const root = this.runRoot(run);
    for (const entry of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      const dir = path.join(root, entry);
      if (entry === INTEGRATION_DIR || isSnapshotsEntry(entry) || owned.has(path.resolve(dir))) continue;
      for (const repo of run.repos) {
        const worktree = path.join(dir, repo.path);
        if (isLink(worktree) || !fs.existsSync(worktree)) continue;
        if (!hasGitEntry(worktree)) return true;
        const prefix = await this.prefixOf(repo);
        if (await this.worktreeHasChanges({ worktree, linked: leftoverLinks(path.join(worktree, prefix)) }, prefix)) return true;
        const head = await this.tryGit(worktree, ['rev-parse', '--verify', 'HEAD']);
        if (!head.ok || !(await this.mergedIntoHead(repo, head.stdout.trim()))) return true;
      }
      if (holdsOutside(dir, run.repos.map((repo) => path.join(dir, repo.path)), run.shared)) return true;
    }
    const taskBranches = new Set(Object.values(run.tasks).map((r) => r.branch));
    for (const repo of run.repos) {
      const listed = await this.tryGit(repo.root, ['branch', '--list', `ordewell/${run.id}/*`, '--format=%(refname:short)']);
      if (!listed.ok) return true;
      for (const branch of listed.stdout.split('\n').map((b) => b.trim()).filter(Boolean)) {
        if (branch === repo.integrationBranch || taskBranches.has(branch)) continue;
        const tip = await this.tryGit(repo.root, ['rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`]);
        if (!tip.ok || !(await this.mergedIntoHead(repo, tip.stdout.trim()))) return true;
      }
    }
    return false;
  }

  async unreadableWorktrees(run: IsolationRun): Promise<string[]> {
    const found: string[] = [];
    if (this.recordRefusal(run)) return found;
    for (const record of Object.values(run.tasks)) {
      for (const entry of Object.values(record.repos)) {
        if (!entry.worktree || !fs.existsSync(entry.worktree) || found.includes(entry.worktree)) continue;
        // Asked outside a worktree, git would answer for the repository around it.
        if (!hasGitEntry(entry.worktree) || !(await this.tryGit(entry.worktree, ['rev-parse', '--verify', '-q', 'HEAD'])).ok) found.push(entry.worktree);
      }
    }
    return found;
  }

  removeLandedWorktrees(run: IsolationRun, taskIds: readonly string[]): Promise<string[]> {
    if (this.recordRefusal(run)) return Promise.resolve([]);
    return this.inTurn(() => this.admin(stateRootOf(run), async () => {
      const removed: string[] = [];
      for (const taskId of taskIds) {
        const record = run.tasks[taskId];
        if (!record || !(await this.landedWorktreeOnly(run, record))) continue;
        let stuck: string | null = null;
        let deferred = false;
        for (const repo of run.repos) {
          const entry = record.repos[repo.path];
          if (!entry) continue;
          const res = await this.removeWorktreeDir(run, repo, entry.worktree, entry.linked);
          if (typeof res === 'string') {
            stuck = res;
            break;
          }
          if (res === false) deferred = true;
        }
        if (!stuck) {
          const res = deferred
            ? this.clearWorkspaceLinks(run, record.workspace).refusal
            : await this.removeTaskWorkspace(run, record.workspace);
          if (typeof res === 'string') stuck = res;
          else if (res === false) deferred = true;
        }
        if (deferred) this.markDeferred(run, record.workspace);
        // Left in place, the worktree is still the task's, and not freed.
        if (!stuck && !deferred) {
          this.clearDeferred(run, record.workspace);
          removed.push(taskId);
        }
      }
      return removed;
    }));
  }

  /**
   * Whether a landed record's worktree is all that is left of it to free:
   * one is there, and in every repo it holds no edit and no tip the
   * integration branch lacks, nor does the task branch. No where git cannot say.
   */
  private async landedWorktreeOnly(run: IsolationRun, record: IsolationTaskRecord): Promise<boolean> {
    if (record.status !== 'merged' || record.childSession || (record.continuationWork?.length ?? 0) > 0) return false;
    // A record is a file anyone can edit: only ever a folder in the run's own.
    if (!isInside(this.runRoot(run), record.workspace) || !fs.existsSync(record.workspace)) return false;
    try {
      for (const repo of run.repos) {
        const entry = record.repos[repo.path];
        if (!entry || !fs.existsSync(entry.worktree)) continue;
        if (path.resolve(entry.worktree) !== path.resolve(record.workspace) && !isInside(record.workspace, entry.worktree)) return false;
        // Asked outside a worktree, git would answer for the repository around it.
        if (!hasGitEntry(entry.worktree)) {
          if (this.isDeferred(run, entry.worktree)) continue;
          return false;
        }
        if (await this.worktreeHasChanges(entry, await this.prefixOf(repo), checkedOutWithFilters(record))) return false;
        const head = await this.tryGit(entry.worktree, ['rev-parse', '--verify', 'HEAD']);
        if (!head.ok || (await this.isAncestor(repo.root, head.stdout.trim(), repo.integrationBranch)) !== 'yes') return false;
        const branch = await this.tryGit(repo.root, ['rev-parse', '--verify', '-q', `refs/heads/${record.branch}`]);
        if (!branch.ok && branch.code !== 1) return false;
        if (branch.ok && (await this.isAncestor(repo.root, branch.stdout.trim(), repo.integrationBranch)) !== 'yes') return false;
      }
      return !holdsOutside(record.workspace, Object.values(record.repos).map((e) => e.worktree), run.shared);
    } catch {
      return false;
    }
  }

  /** HEAD is on a branch and holds `tip`: as an ancestor, or as a merge of it that would change nothing. */
  private async mergedIntoHead(repo: IsolationRepo, tip: string): Promise<boolean> {
    if (!(await this.tryGit(repo.root, ['symbolic-ref', '-q', 'HEAD'])).ok) return false;
    const ancestry = await this.isAncestor(repo.root, tip, 'HEAD');
    if (ancestry === 'yes') return true;
    return ancestry === 'no' && this.mergesAsNothing(repo, tip);
  }

  /**
   * Whether merging `tip` into HEAD would leave HEAD's tree as it is: what a
   * squash merge, or a cherry-pick, of it leaves. False where the trial merge
   * conflicts or git cannot run one (before 2.38). Nobody asked for this
   * merge, so it runs no merge driver, nor filter, the repository's own
   * config names: a file one would merge reads as a conflict, and is kept.
   */
  private async mergesAsNothing(repo: IsolationRepo, tip: string): Promise<boolean> {
    const off = await Promise.all([mergeDriversOff(this.gitInvoker, repo.root), filtersOff(this.gitInvoker, repo.root, 'repository')]).catch(() => null);
    if (!off) return false;
    const trial = await this.tryGit(repo.root, [...off.flat(), 'merge-tree', '--write-tree', '--no-messages', 'HEAD', tip]);
    const head = await this.tryGit(repo.root, ['rev-parse', '--verify', '-q', 'HEAD^{tree}']);
    if (!trial.ok || !head.ok) return false;
    return trial.stdout.split(/\r?\n/)[0].trim() === head.stdout.trim();
  }

  /**
   * Changes in a worktree, ignoring the artifacts Ordewell bootstrapped there
   * so a prepared-but-untouched attempt still reads as empty. `prefix` is where
   * the workspace sits in the repo, which is what the recorded link names are
   * relative to. A worktree git cannot read is treated as holding work: it is
   * out of sync, and deleting it is the one action that cannot be undone.
   */
  private async worktreeHasChanges(entry: IsolationTaskRepo, prefix: string, changeTask = false): Promise<boolean> {
    if (!fs.existsSync(entry.worktree)) return false;
    // Asked for explicitly: the user's `status.showUntrackedFiles=no` would otherwise hide new files, and a worktree of nothing else would be deleted unkept.
    const args = ['status', '--porcelain', '-z', '--untracked-files=normal'];
    // A change task's is read with the filters it was checked out with, or every file they decode would look edited. Any
    // other worktree, a read-only task's or one no record names, is looked at too: no filter of the repository's own config runs for that.
    const status = changeTask ? await this.tryGit(entry.worktree, args) : await this.status(entry.worktree, args);
    if (!status?.ok) return true;
    const linked = new Set(entry.linked);
    return statusPaths(status.stdout).some((p) => {
      const rel = (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p).replace(/\/+$/, '');
      return !linked.has(rel) && !linked.has(rel.split('/')[0]);
    });
  }

  /**
   * Strict, since a yes lets a run's branches go: a detached HEAD, an
   * integration branch git cannot find, a tip HEAD lacks or that only a review
   * or another branch holds, is no, in any one repository. A squash merge
   * leaves the tip out of HEAD, so it is no too: the run then goes on, as it
   * would have.
   */
  async userBranchHolds(run: IsolationRun): Promise<boolean> {
    if (run.repos.length === 0) return false;
    for (const repo of run.repos) {
      if (!(await this.tryGit(repo.root, ['symbolic-ref', '-q', 'HEAD'])).ok) return false;
      // Less a take-in on top: the user's branch may not hold that merge, and it is none of the run's work.
      const tip = await ownTip(this.gitInvoker, run, repo);
      if (!tip.ok) return false;
      const merge = tip.stdout.trim();
      if ((await this.isAncestor(repo.root, merge, 'HEAD')) !== 'yes') return false;
      if ((await this.inUserBranch(repo, merge)) !== true) return false;
    }
    return true;
  }

  async findInHead(run: IsolationRun): Promise<string[]> {
    const changed: string[] = [];
    // The same for every task, and a planner's turn waits for this: asked of each repo once.
    const user = new Map<string, Promise<string[] | null>>();
    const gone = new Map<string, Promise<boolean>>();
    const once = <T>(known: Map<string, Promise<T>>, repo: IsolationRepo, ask: () => Promise<T>): Promise<T> => {
      const asked = known.get(repo.path) ?? ask();
      known.set(repo.path, asked);
      return asked;
    };
    const asks = { userBranches: (repo: IsolationRepo) => once(user, repo, () => this.userBranches(repo)), integrationGone: (repo: IsolationRepo) => once(gone, repo, () => this.integrationGone(repo)) };
    for (const record of Object.values(run.tasks)) {
      if (record.status !== 'merged') continue;
      const found = await this.headContains(run, record, asks);
      if ((found !== null) === !!record.inHead && (found === 'gone') === !!record.branchGone) continue;
      if (found) record.inHead = true;
      else delete record.inHead;
      if (found === 'gone') record.branchGone = true;
      else delete record.branchGone;
      changed.push(record.taskId);
    }
    return changed;
  }

  /** `gone`: none of it can be merged any more, and in some repo only for want of the integration branch. */
  private async headContains(run: IsolationRun, record: IsolationTaskRecord, asks: { userBranches(repo: IsolationRepo): Promise<string[] | null>; integrationGone(repo: IsolationRepo): Promise<boolean> }): Promise<'merged' | 'gone' | null> {
    let gone = false;
    for (const repo of run.repos) {
      const entry = record.repos[repo.path];
      // Every merge of the task, since a later attempt's record says nothing of those before it. A task landed before its tip was recorded counts as merged once the whole integration branch is.
      const landed = [...landingsOf(run, record.taskId, repo.path), ...(entry?.changed && !entry.landedTip ? [repo.integrationBranch] : [])];
      for (const commit of landed) {
        const merged = await this.inUserBranch(repo, commit, asks.userBranches);
        if (merged === null) return null;
        if (merged) continue;
        if (await asks.integrationGone(repo)) gone = true;
        else if (!(await this.settledByUser(run, repo, commit))) return null;
      }
    }
    return gone ? 'gone' : 'merged';
  }

  /** A repair of a conflict with the user's branch, which their branch lacks though it holds all the run did: they settled that conflict themselves, and nothing is left of it to merge (ADR-0015). */
  private async settledByUser(run: IsolationRun, repo: IsolationRepo, merge: string): Promise<boolean> {
    if (!baseTakeInsIn(run, repo.path).some((takeIn) => takeIn.merge === merge)) return false;
    const own = await ownTip(this.gitInvoker, run, repo);
    return own.ok && (await this.inUserBranch(repo, own.stdout.trim())) === true;
  }

  /**
   * Is this work merged, so a gate may open and a run may close (ADR-0054)?
   * Strict, since a false yes clears a run: only the user's own branch counts.
   * That is the branch the run started on, a fast-forward of it included, under
   * any name its reflog gives it. Git is asked every time and wherever the user
   * stands, since a saved fact goes with the record it is on. A revert asks
   * something else, of {@link holdersOf}. Null when git cannot say, which reads
   * as not merged, and which names no branch as only a review either.
   */
  private async inUserBranch(repo: IsolationRepo, commit: string, userBranches = (of: IsolationRepo) => this.userBranches(of)): Promise<boolean | null> {
    const sha = await this.tryGit(repo.root, ['rev-parse', '--verify', '-q', `${commit}^{commit}`]);
    if (!sha.ok) return sha.code === 1 ? false : null;
    const merge = sha.stdout.trim();
    if (!repo.baseBranch) return this.mergedIntoCheckout(repo, merge);
    const holding = await this.branchesHolding(repo, merge);
    if (!holding) return null;
    if (holding.length === 0) return false;
    return (await userBranches(repo))?.some((ref) => holding.includes(ref)) ?? null;
  }

  /**
   * The branch the run started on, as it stands now. The reflog speaks first: a
   * branch whose reflog says it was renamed from that name is the one, so a new
   * branch taking the old name is never the user's. It has to hold the commit the
   * run started from, or the rename was before the run and says nothing of it.
   * With no such branch it is the one of that name. Null when git cannot say.
   */
  private async userBranches(repo: IsolationRepo): Promise<string[] | null> {
    const named = `refs/heads/${repo.baseBranch}`;
    // Asked of all at once first, since a repository can have hundreds and a task's start waits for this.
    const any = await this.tryGit(repo.root, ['log', '-g', '--branches', '--format=%gD', '-F', `--grep-reflog=Branch: renamed ${named} to `]);
    const told = any.ok ? new Set(any.stdout.split(/\r?\n/).filter(Boolean).map((entry) => entry.slice(0, entry.lastIndexOf('@{')))) : null;
    if (told?.size === 0) return [named];
    const branches = await this.refsListed(repo, ['--format=%(refname)', 'refs/heads/']);
    if (!branches) return null;
    const renamed: string[] = [];
    for (const ref of branches.filter((branch) => !isOwnBranch(branch) && (!told || told.has(branch) || told.has(branch.slice('refs/heads/'.length))))) {
      // `git branch -m` takes the reflog along and writes the old name in it, whether or not a new branch has since taken that name.
      const log = await this.tryGit(repo.root, ['log', '-g', '-1', '--format=%H', '-F', `--grep-reflog=Branch: renamed ${named} to `, ref]);
      if (!log.ok) return null;
      if (!log.stdout.trim()) continue;
      const startedHere = await this.isAncestor(repo.root, repo.baseRef, ref);
      if (startedHere === 'unknown') return null;
      if (startedHere === 'yes') renamed.push(ref);
    }
    return renamed.length > 0 ? renamed : [named];
  }

  /**
   * A run with no base branch has only what is checked out for the user's own
   * branch, and it has to show a merge: `merge` off its first-parent line, and no
   * tip of Ordewell's that holds `merge` on it, or it stands on that tip as a
   * review does, whatever merged it there. Null when git cannot say.
   */
  private async mergedIntoCheckout(repo: IsolationRepo, merge: string): Promise<boolean | null> {
    const inHead = await this.isAncestor(repo.root, merge, 'HEAD');
    if (inHead !== 'yes') return inHead === 'no' ? false : null;
    const line = await this.tryGit(repo.root, ['rev-list', '--first-parent', 'HEAD']);
    if (!line.ok) return null;
    const onLine = new Set(line.stdout.split(/\r?\n/));
    const own = await this.refsListed(repo, ['--contains', merge, '--format=%(objectname)', ...OWN_BRANCHES]);
    if (!own) return null;
    return ![merge, ...own].some((commit) => onLine.has(commit));
  }

  /**
   * May a revert touch this merge (ADR-0054)? Not while anything of the user's
   * holds it: what that is goes unread, since a review and a merge look alike and
   * a revert refuses when it cannot be sure. So these are every local branch that
   * is not Ordewell's, the base branch always, and a detached HEAD, as 'HEAD',
   * unless it stands on a tip of Ordewell's. Null when git cannot say, which is
   * no answer: a revert needs to know that nothing holds the merge.
   */
  private async holdersOf(repo: IsolationRepo, merge: string): Promise<string[] | null> {
    const holding = await this.branchesHolding(repo, merge);
    if (!holding) return null;
    const holders = holding
      .filter((ref) => ref === `refs/heads/${repo.baseBranch}` || !isOwnBranch(ref))
      .map((ref) => ref.replace(/^refs\/heads\//, ''));
    const head = await this.tryGit(repo.root, ['symbolic-ref', '-q', 'HEAD']);
    if (head.ok) return holders;
    if (head.code !== 1) return null;
    const inHead = await this.isAncestor(repo.root, merge, 'HEAD');
    if (inHead !== 'yes') return inHead === 'no' ? holders : null;
    const onOwnTip = await this.refsListed(repo, ['--points-at', 'HEAD', '--format=%(refname)', ...OWN_BRANCHES]);
    if (!onOwnTip) return null;
    return onOwnTip.length > 0 ? holders : [...holders, 'HEAD'];
  }

  /** Every local branch that holds `commit`; null when git cannot say, which is not the same as none. */
  private async branchesHolding(repo: IsolationRepo, commit: string): Promise<string[] | null> {
    return this.refsListed(repo, ['--contains', commit, '--format=%(refname)', 'refs/heads/']);
  }

  /**
   * What `for-each-ref` lists; null when it cannot say. A ref it cannot read it
   * passes over with a warning and exit 0, so a list with anything said beside
   * it is no list of all there is, and that ref may be the one that matters.
   */
  private async refsListed(repo: IsolationRepo, args: string[]): Promise<string[] | null> {
    const listed = await this.tryGit(repo.root, ['for-each-ref', ...args]);
    return listed.ok && !listed.stderr.trim() ? listed.stdout.split(/\r?\n/).filter(Boolean) : null;
  }

  /**
   * The repo's integration branch is gone — deleted by hand, or by a squash
   * merge's clean-up — in a repo git can read. Merge all merges that branch by
   * name, so no merge can bring the work in again, and it is not offered as
   * work to merge. A repo git cannot read at all (moved, or git failing)
   * proves nothing either way and counts as not merged. So does a ref it cannot
   * read: `rev-parse --verify -q` exits 1 for that as for one not there, where
   * this lists nothing and warns, so gone is an empty answer with nothing said.
   */
  private async integrationGone(repo: IsolationRepo): Promise<boolean> {
    if (!(await this.tryGit(repo.root, ['rev-parse', '--verify', '-q', 'HEAD'])).ok) return false;
    return (await this.refsListed(repo, ['--format=%(refname)', `refs/heads/${repo.integrationBranch}`]))?.length === 0;
  }

  /**
   * The repos whose integration branch is gone, each with where it is made
   * again (ADR-0014). Where the run landed work that HEAD does not hold, that
   * work went with its branch, and this refuses, before anything is changed in
   * any repo, rather than start over without it.
   */
  private async goneIntegrations(run: IsolationRun): Promise<Array<{ repo: IsolationRepo; at: string }>> {
    const gone: Array<{ repo: IsolationRepo; at: string }> = [];
    for (const repo of run.repos) {
      if (!(await this.integrationGone(repo))) continue;
      const at = await this.goneBranchHeld(run, repo);
      if (at === null) throw new Error(`${integrationGoneNotice(repo.path, repo.integrationBranch)}. Nothing was changed.`);
      gone.push({ repo, at });
    }
    return gone;
  }

  /**
   * What a gone integration branch held, where nothing of it is lost: the run's
   * start where the run landed nothing in the repo, or the newest commit the
   * ledger names there where HEAD holds every one of them, as a hand merge and
   * a sweep after it leave it. Null where it may have held work HEAD lacks.
   */
  private async goneBranchHeld(run: IsolationRun, repo: IsolationRepo): Promise<string | null> {
    if (!mayHoldWorkIn(run, repo.path)) return repo.baseRef;
    const commits = recordedCommitsIn(run, repo.path);
    if (!commits || commits.length === 0) return null;
    for (const commit of commits) if ((await this.isAncestor(repo.root, commit, 'HEAD')) !== 'yes') return null;
    for (const newest of commits) {
      let holdsAll = true;
      for (const commit of commits) {
        if (commit !== newest && (await this.isAncestor(repo.root, commit, newest)) !== 'yes') {
          holdsAll = false;
          break;
        }
      }
      if (holdsAll) return newest;
    }
    return null;
  }

  /**
   * Each gone integration branch `goneIntegrations` found, made again where
   * it stood: at the run's start, or at the run's last commit the user has
   * merged, never at HEAD, whose commits since are the user's.
   */
  private async remakeIntegrations(run: IsolationRun, gone: ReadonlyArray<{ repo: IsolationRepo; at: string }>): Promise<void> {
    for (const { repo, at } of gone) {
      const made = await this.makeIntegration(run, repo, at, ownerOf(run));
      if (!made.ok) throw new Error(`git could not make ${repo.integrationBranch} again${repo.path === SELF_REPO ? '' : ` in ${repo.path}`}: ${made.stderr.trim()}`);
    }
  }

  async snapshotTree(workspaceRoot: string, exclude: readonly string[]): Promise<TreeSnapshot | null> {
    const scan = await this.scanGroup(workspaceRoot);
    if ('refused' in scan) return null;
    const repos = (await this.committedRepos(workspaceRoot, scan.paths)).filter((repoPath) => !exclude.includes(repoPath));
    if (repos.length === 0) return null;
    const snapshot: TreeSnapshot = {};
    for (const repoPath of repos) {
      const states = await this.trackedStates(repoRootOf(workspaceRoot, repoPath));
      if (states) snapshot[repoPath] = states;
    }
    return snapshot;
  }

  async changedSince(workspaceRoot: string, snapshot: TreeSnapshot): Promise<string[]> {
    const changed: string[] = [];
    for (const [repoPath, before] of Object.entries(snapshot)) {
      const now = await this.trackedStates(repoRootOf(workspaceRoot, repoPath));
      if (!now) continue;
      for (const [file, state] of Object.entries(now)) {
        if (before[file] !== state) changed.push(repoPath === SELF_REPO ? file : `${repoPath}/${file}`);
      }
    }
    return changed.sort();
  }

  async diffSince(workspaceRoot: string, snapshot: TreeSnapshot, paths: readonly string[]): Promise<string | null> {
    let patch = '';
    for (const [repoPath, files] of byRepo(snapshot, paths)) {
      const root = repoRootOf(workspaceRoot, repoPath);
      const tree = await this.snapshotTreeOf(root, snapshot[repoPath], files);
      if (!tree) return null;
      const prefixes = repoPath === SELF_REPO ? [] : [`--src-prefix=a/${repoPath}/`, `--dst-prefix=b/${repoPath}/`];
      // Against the working tree, which is what a revert takes back.
      const diff = await this.tryGit(root, ['--literal-pathspecs', ...plainDiff('--binary', '--no-renames', ...prefixes, tree, '--', ...files)]);
      if (!diff.ok) return null;
      patch += diff.stdout;
    }
    return patch;
  }

  async restoreSince(workspaceRoot: string, snapshot: TreeSnapshot, paths: readonly string[]): Promise<string[]> {
    const left: string[] = [];
    for (const [repoPath, files] of byRepo(snapshot, paths)) {
      const root = repoRootOf(workspaceRoot, repoPath);
      const before = snapshot[repoPath];
      const named = (fs: readonly string[]) => fs.map((f) => (repoPath === SELF_REPO ? f : `${repoPath}/${f}`));
      const tree = await this.snapshotTreeOf(root, before, files);
      if (!tree || !(await this.tryGit(root, ['--literal-pathspecs', 'restore', `--source=${tree}`, '--worktree', '--', ...files])).ok) {
        left.push(...named(files));
        continue;
      }
      // A file clean when the attempt started had nothing staged either: what the attempt staged goes too.
      const clean = files.filter((f) => before[f] === undefined);
      if (clean.length > 0) await this.tryGit(root, ['--literal-pathspecs', 'reset', '-q', 'HEAD', '--', ...clean]);
      const now = await this.trackedStates(root);
      left.push(...named(now ? files.filter((f) => now[f] !== before[f]) : files));
    }
    return left.sort();
  }

  /**
   * HEAD's tree with `files` as `before` recorded them: a scratch index, so
   * the user's own is never touched. Null when git cannot build it.
   */
  private async snapshotTreeOf(root: string, before: Record<string, string>, files: readonly string[]): Promise<string | null> {
    const dir = scratchDir('snapshot-index');
    try {
      const env = { ...withPath(cleanEnv(), await this.resolvePath()), GIT_INDEX_FILE: path.join(dir, 'index') };
      const run = async (args: string[], input?: string): Promise<string | null> => {
        try {
          return (await this.gitInvoker.exec('git', args, { cwd: root, env, ...(input === undefined ? {} : { input }) })).stdout;
        } catch {
          return null;
        }
      };
      if ((await run(['read-tree', 'HEAD'])) === null) return null;
      const entries = files.flatMap((f) => {
        const state = before[f];
        if (state === undefined) return [];
        const [mode, blob] = state.split(':');
        // A file deleted then leaves the index; one changed then takes the content it had.
        return [/^0+$/.test(blob) ? `0 ${'0'.repeat(blob.length)}\t${f}\0` : `${mode} ${blob}\t${f}\0`];
      });
      if (entries.length > 0 && (await run(['update-index', '-z', '--index-info'], entries.join(''))) === null) return null;
      return (await run(['write-tree']))?.trim() || null;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * Each tracked file that differs from HEAD, with what it holds. `git stash
   * create` records the working tree as a commit without touching the tree,
   * the index or the stash, so a file changed again is told apart from one
   * left as it was. Null when git cannot tell — a merge in progress, say.
   */
  private async trackedStates(root: string): Promise<Record<string, string> | null> {
    const stash = await this.tryGit(root, ['stash', 'create']);
    if (!stash.ok) return null;
    const commit = stash.stdout.trim();
    if (!commit) return {};
    const diff = await this.tryGit(root, ['diff', '--raw', '--no-abbrev', '--no-renames', '-z', 'HEAD', commit]);
    return diff.ok ? rawDiffStates(diff.stdout) : null;
  }

  /**
   * One section per repo with changes. A repo below the workspace root gets a
   * header and paths prefixed with its own, so the whole reads as one patch
   * over the workspace; a repo that is the workspace needs neither.
   */
  async reviewDiff(run: IsolationRun): Promise<string> {
    let diff = '';
    // Every repo first: a refusal is all a review gets, never part of a diff, and it remakes no other repo's branch.
    await this.remakeIntegrations(run, await this.goneIntegrations(run));
    for (const repo of run.repos) {
      const prefixes = repo.path === SELF_REPO ? [] : [`--src-prefix=a/${repo.path}/`, `--dst-prefix=b/${repo.path}/`];
      const base = await ownWorkBase(this.gitInvoker, run, repo);
      const section = await this.git(repo.root, plainDiff(...prefixes, base, repo.integrationBranch));
      if (section === '') continue;
      if (repo.path !== SELF_REPO) diff += `# ${repo.path}: ${repo.integrationBranch} against ${base.slice(0, 12)}\n`;
      diff += section;
    }
    return diff;
  }

  mergeIntoCheckedOut(run: IsolationRun, takeIn?: TakeInWatch): Promise<IsolationMergeResult> {
    return this.inTurn(() => this.mergeAll(run, takeIn));
  }

  private async mergeAll(run: IsolationRun, takeIn?: TakeInWatch): Promise<IsolationMergeResult> {
    // Below every route to a merge, an automatic one included, and for the saved record a reopened child reads its checkout from (ADR-0055 D12).
    const { stateRoot } = run;
    const stray = stateRoot === undefined ? undefined : run.repos.find((repo) => !isTaskWorkspaceOf(stateRoot, repo.root));
    if (stray) return { outcome: 'failed', repo: stray.path, error: `A child plan runs in its delegated task's worktree, never in the user's checkout: ${stray.root} takes no merge from it.` };
    const partial = await this.settleLanding(run);
    if (partial.length > 0) return { outcome: 'blocked', blocked: partial.map((repo) => ({ repo, reason: 'partial-landing', files: [] })) };
    const { repos, gone } = await this.reposWithWork(run);
    // Before the checkouts' turn, which waits for no lock of this session's: what lands there in between is merged over as ever.
    if (takeIn) await this.admin(stateRootOf(run), () => this.takeInBase(run, repos, takeIn));
    // Preflight and merges are one turn: another session's merge between them would make the preflight's word stale.
    const locks = await this.checkoutLocks(repos);
    const turn = await takeCheckouts([...locks.keys()], this.deps.checkoutWaitMs);
    if ('busy' in turn) return { outcome: 'blocked', blocked: [...gone, { repo: locks.get(turn.busy)!, reason: 'merge-in-progress', files: [] }] };
    try {
      const { blocks, same } = await this.obstacles(run, repos);
      const blocked = [...gone, ...blocks];
      return blocked.length > 0 ? { outcome: 'blocked', blocked } : await this.mergeInTurn(run, repos, same);
    } finally {
      turn.release();
    }
  }

  /** The lock file of each repo's checkout, by which every session merging there knows it, to the repo. */
  private async checkoutLocks(repos: readonly IsolationRepo[]): Promise<Map<string, string>> {
    const locks = new Map<string, string>();
    for (const repo of repos) {
      const dir = await this.tryGit(repo.root, ['rev-parse', '--absolute-git-dir']);
      // A repo git cannot read takes no merge, and its preflight says so.
      if (dir.ok) locks.set(path.join(fs.realpathSync.native(dir.stdout.trim()), CHECKOUT_LOCK), repo.path);
    }
    return locks;
  }

  mergeBlocks(run: IsolationRun): Promise<IsolationMergeBlock[]> {
    // In turn, so the integration branches it reads are between two landings, as a merge's are.
    // A lone repo is preflighted too: only a look that sees its overlap can wait for it without merging.
    return this.inTurn(async () => {
      const { repos, gone } = await this.reposWithWork(run);
      return [...gone, ...(await this.obstacles(run, repos, { look: true })).blocks];
    });
  }

  async checkedOutHeads(run: IsolationRun): Promise<Record<string, string>> {
    const heads: Record<string, string> = {};
    for (const repo of run.repos) {
      const head = await this.tryGit(repo.root, ['rev-parse', '-q', '--verify', 'HEAD']);
      if (head.ok) heads[repo.path] = head.stdout.trim();
    }
    return heads;
  }

  async uncommittedOverlap(run: IsolationRun, taskId: string): Promise<UncommittedOverlap[]> {
    const record = run.tasks[taskId];
    if (!record) return [];
    const found: UncommittedOverlap[] = [];
    for (const repo of run.repos) {
      const tip = record.repos[repo.path]?.landedTip;
      if (!tip) continue;
      // Read now, not at the run's start: the user goes on editing while it runs.
      const editing = await this.uncommittedPaths(repo.root);
      if (!editing || editing.length === 0) continue;
      const landed = await landedFiles(this.gitInvoker, repo.root, tip).catch(() => undefined);
      const files = landed?.paths.filter((file) => editing.includes(file)) ?? [];
      if (files.length > 0) found.push({ repo: repo.path, files });
    }
    return found;
  }

  /**
   * What keeps `repos`, those with work, from their merge now; read-only.
   * Every repo is asked what of the user's a merge would write over, since git
   * itself refuses only over part of it (ADR-0014). A conflict is reported
   * where it must stop the group, and to a `look`, which merges nothing; a
   * lone repo's merge answers for its own, and is aborted whole.
   */
  private async obstacles(run: IsolationRun, repos: IsolationRepo[], opts: { look?: boolean } = {}): Promise<{ blocks: IsolationMergeBlock[]; same: Map<string, string[]> }> {
    const same = new Map<string, string[]>();
    // Only where a merge lands: one the run never touched takes nothing, whatever its user has checked out there (ADR-0042).
    const misplaced = await this.offBaseBranch(repos);
    if (misplaced.length > 0) return { blocks: misplaced, same };
    const conflicts = run.repos.length > 1 || opts.look === true;
    const blocks: IsolationMergeBlock[] = [];
    for (const repo of repos) {
      const met = await this.obstaclesIn(run, repo, conflicts);
      if (met.block) blocks.push(met.block);
      if (met.same) same.set(repo.path, met.same);
    }
    return { blocks, same };
  }

  /**
   * Repos whose integration branch holds commits their base does not. What the
   * run took in from the user's branch is none, and where a take-in is on top
   * of work HEAD holds whole there is nothing left to merge; one git
   * cannot tell about is kept, so its merge says what is wrong. A branch that
   * is gone holds no work where the run landed none or HEAD holds all it
   * landed, and is a refusal where it may not (`gone`): that work has no
   * branch left to merge from.
   */
  private async reposWithWork(run: IsolationRun): Promise<{ repos: IsolationRepo[]; gone: IsolationMergeBlock[] }> {
    const repos: IsolationRepo[] = [];
    const gone: IsolationMergeBlock[] = [];
    for (const repo of run.repos) {
      const own = await ownCommits(this.gitInvoker, run, repo);
      if (own) {
        if (own.length > 0 && (await this.isAncestor(repo.root, own[0], 'HEAD')) !== 'yes') repos.push(repo);
        continue;
      }
      const ahead = await this.tryGit(repo.root, ['rev-list', '--count', `${repo.baseRef}..${repo.integrationBranch}`]);
      if (ahead.ok) {
        if (Number(ahead.stdout.trim()) > 0) repos.push(repo);
      } else if (!(await this.integrationGone(repo))) repos.push(repo);
      else if ((await this.goneBranchHeld(run, repo)) === null) gone.push({ repo: repo.path, reason: 'integration-gone', files: [], branch: repo.integrationBranch });
    }
    return { repos, gone };
  }

  /**
   * A merge goes into whatever is checked out, which is only what the user
   * meant if it is the branch the run started on. A run that started on a
   * detached HEAD named no branch, so anything is as good as it was.
   */
  private async offBaseBranch(repos: IsolationRepo[]): Promise<IsolationMergeBlock[]> {
    const off: IsolationMergeBlock[] = [];
    for (const repo of repos) {
      if (!repo.baseBranch) continue;
      const current = (await this.tryGit(repo.root, ['symbolic-ref', '--short', '-q', 'HEAD'])).stdout.trim();
      if (current === repo.baseBranch) continue;
      off.push({
        repo: repo.path, reason: 'wrong-branch', files: [], expected: repo.baseBranch,
        ...(current ? { actual: current } : (await this.rebaseInProgress(repo.root)) ? { rebasing: true as const } : {}),
      });
    }
    return off;
  }

  async commitRefusal(workspaceRoot: string, repos: readonly string[]): Promise<string | null> {
    for (const repo of repos) {
      const said = await identityRefusal(this.gitInvoker, repoRootOf(workspaceRoot, repo));
      if (said) return `${IDENTITY_FIX}${repo === SELF_REPO ? '' : ` in repository \`${repo}\``} (git said: ${said})`;
    }
    return null;
  }

  /** `git merge-tree --write-tree`, which merges without touching a tree, arrived in git 2.38. */
  private canPreflight(): Promise<boolean> {
    return this.gitAtLeast(2, 38);
  }

  async gitShortfall(): Promise<string | null> {
    const version = await this.tryGit(undefined, ['--version']);
    const found = /\d+\.\d+[.\d]*/.exec(version.stdout)?.[0];
    if (!version.ok || !found || (await this.canPreflight())) return null;
    // `apply --cached --3way` is refused before 2.32, and on 2.32 calls a clean merge a conflict.
    const patches = (await this.gitAtLeast(2, 33)) ? '' : " Applying another task's patch fails or reports conflicts that are not there.";
    return `Ordewell needs git ${MINIMUM_GIT} or newer, and this is git ${found}. Reverting a task is refused, and Merge all cannot check a group of repositories before it starts.${patches}`;
  }

  private async gitAtLeast(wantMajor: number, wantMinor: number): Promise<boolean> {
    const version = await this.tryGit(undefined, ['--version']);
    const [, major, minor] = /(\d+)\.(\d+)/.exec(version.stdout) ?? [];
    return Number(major) > wantMajor || (Number(major) === wantMajor && Number(minor) >= wantMinor);
  }

  /** Why this repo should not take its merge right now, found without touching the user's tree. `conflicts`: a conflict counts too. */
  private async obstaclesIn(run: IsolationRun, repo: IsolationRepo, conflicts: boolean): Promise<MergeObstacles> {
    const block = (reason: IsolationMergeBlockReason, files: string[] = []): MergeObstacles => ({ block: { repo: repo.path, reason, files } });
    if (await this.mergeInProgress(repo.root)) return block('merge-in-progress');
    // Merged by hand already: git has nothing to write, whatever is uncommitted.
    if ((await this.isAncestor(repo.root, repo.integrationBranch, 'HEAD')) === 'yes') return {};
    const dropped = await this.wouldBringBack(run, repo);
    if (dropped) return { block: { repo: repo.path, reason: 'dropped-commits', files: [], branch: repo.baseBranch, commits: dropped } };

    const setting = intoOwnBranch(run) ? null : await this.settingAgainst(run, repo);
    if (setting) return { block: { repo: repo.path, reason: 'git-setting', files: [], ...setting } };

    // What the merge would leave on disk, conflict markers included: one that conflicts writes too, and aborting it
    // deletes what it added and resets each file in conflict. A git that cannot try it says only what the run changed.
    let [from, to] = ['', repo.integrationBranch];
    let conflicted: string[] = [];
    if (await this.canPreflight()) {
      const trial = await this.tryGit(repo.root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', 'HEAD', repo.integrationBranch]);
      const files = trial.ok ? [] : mergeTreeConflict(trial);
      if (conflicts && files === null) return block('git-error');
      if (conflicts && files && files.length > 0) return block('conflict', files);
      if (files) [from, to, conflicted] = ['HEAD', trial.stdout.split('\0')[0], files];
    }
    try {
      if (!from) {
        const base = await this.tryGit(repo.root, ['merge-base', 'HEAD', to]);
        // Nothing in common, as once the only commit was amended: git refuses that merge whole, and says why.
        if (base.code === 1 && !conflicts) return {};
        if (!base.ok) return block('git-error');
        from = base.stdout.trim();
      }
      const { inTheWay, same } = await this.editsInTheWay(run, repo, from, to, conflicted);
      return inTheWay.length > 0 ? block('uncommitted-changes', inTheWay) : { same };
    } catch {
      return block('git-error');
    }
  }

  /**
   * The subjects of the commits this run took in that the user has since taken
   * off their branch, by a reset, an amend or a rebase, where a merge would put
   * more back than the run's own work: what they removed must not return with
   * nobody saying so. Null where all of it is still there, or what they put in
   * its place holds it, as a rebase or a new message does: git then merges as
   * it would have. A later take-in contains the earlier ones, so the last is asked.
   */
  private async wouldBringBack(run: IsolationRun, repo: IsolationRepo): Promise<string[] | null> {
    const made = [...baseTakeInsIn(run, repo.path)];
    while (made.length > 0 && (await this.isAncestor(repo.root, made.at(-1)!.merge, repo.integrationBranch)) === 'no') made.pop();
    const last = made.at(-1);
    if (!last || (await this.isAncestor(repo.root, last.theirs, 'HEAD')) === 'yes') return null;
    const [plain, own] = await Promise.all([
      this.tryGit(repo.root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', 'HEAD', repo.integrationBranch]),
      this.mergeOver(repo, await ownWorkBase(this.gitInvoker, run, repo), 'HEAD', repo.integrationBranch),
    ]);
    if (plain.ok && own.ok && plain.stdout.split('\0')[0] === own.stdout.split('\0')[0]) return null;
    const gone = await this.tryGit(repo.root, ['log', '--no-show-signature', '--no-merges', '--format=%s', '-n', String(COMMITS_NAMED), last.theirs, '--not', 'HEAD']);
    return gone.stdout.split(/\r?\n/).filter(Boolean);
  }

  /**
   * What of the user's is lost to a merge that writes what changed `from` one
   * tree `to` another and, taken back, resets the `conflicted` files. Git
   * refuses over most of it. It brings back a file they deleted, though, and
   * writes over one they ignore, both without a word.
   */
  private async editsInTheWay(run: IsolationRun, repo: IsolationRepo, from: string, to: string, conflicted: readonly string[]): Promise<{ inTheWay: string[]; same: string[] }> {
    // The workspace may sit below the repository's top, which is what a diff's paths are from.
    const top = (await this.git(repo.root, ['rev-parse', '--show-toplevel'])).trim();
    const states = async (...args: string[]) => rawDiffStates(await this.git(top, ['diff', '--raw', '--no-abbrev', '--no-renames', '-z', ...args]));
    const incoming = new Map(Object.entries(await states(from, to)));
    const staged = Object.entries(await states('--cached'));
    // A merge moves a submodule's commit and leaves its files alone, so what is edited in one is not in the way.
    const unstaged = Object.entries(await states('--ignore-submodules=all'));

    // Only a file HEAD does not have can meet one git does not track; one no longer in the index is staged as deleted.
    const added = Object.keys(await states('--diff-filter=A', 'HEAD', to)).filter((file) => incoming.has(file));
    const standing = standingAt(top, [...new Set([...added, ...conflicted])]);
    const touched = new Set([...incoming.keys(), ...conflicted, ...standing.map(({ at }) => at)]);
    // A file both sides deleted, or staged as the run has it, holds nothing to lose, and git goes on beside it.
    const stagedPaths = new Set(staged.map(([file]) => file));
    const folds = (await this.tryGit(top, ['config', '--type=bool', '--get', 'core.ignorecase'])).stdout.trim() === 'true';
    const bothGone = [...unstaged, ...staged].filter(([file, state]) => isGone(state) && isGone(incoming.get(file) ?? '')).map(([file]) => file);
    const instead = await this.inPlaceOf(top, bothGone, stagedPaths, folds ? added : []);
    const taken = new Set(instead.map(({ file }) => file));
    const bothDeleted = bothGone.filter((file) => !stagedPaths.has(file) && !taken.has(file));
    const agreed = new Set([...bothDeleted, ...staged.filter(([file, state]) => incoming.get(file) === state && !taken.has(file)).map(([file]) => file)]);
    const { inTheWay: untracked, same } = await this.untrackedAmong(top, standing, incoming, folds);
    // Unless the run put a file in the submodule's place: git then deletes its folder with all that is in it.
    const replaced = Object.entries(await states('--diff-filter=T', to, 'HEAD')).filter(([file, state]) => isSubmodule(state) && incoming.has(file)).map(([file]) => file);
    const worked: string[] = [];
    for (const file of replaced) if (await this.holdsWork(path.join(top, file))) worked.push(file);
    return {
      inTheWay: [...new Set([
        ...collidingPaths([...unstaged.map(([file]) => file), ...stagedPaths].filter((file) => !agreed.has(file)), touched),
        ...instead.map(({ at }) => at),
        ...untracked,
        ...worked,
        ...await this.overlooked(top, new Set([...incoming.keys(), ...conflicted].filter((file) => !agreed.has(file)))),
        // A merge commit is refused over anything staged, overlapping or not; a fast-forward is not.
        ...(staged.length > 0 && !(await this.fastForwards(run, repo)) ? stagedPaths : []),
      ])],
      same: [...same, ...bothDeleted],
    };
  }

  /**
   * The user's own git setting that this merge into their branch would meet,
   * and what git does under it. It is their wish for their branch, so it is
   * named and never overridden, and found before the first merge: git would
   * refuse part-way through a group, or report a merge it never committed as
   * done. A branch's `mergeOptions` win over the general settings, as in git.
   * A merge commit the run needs is no reason to go over `merge.ff=only`; only
   * a repo with no branch to have a wish for takes one regardless.
   */
  private async settingAgainst(run: IsolationRun, repo: IsolationRepo): Promise<{ setting: string; effect: string } | null> {
    const config = async (...args: string[]) => (await this.tryGit(repo.root, ['config', ...args])).stdout.trim();
    const branch = (await this.tryGit(repo.root, ['symbolic-ref', '--short', '-q', 'HEAD'])).stdout.trim();
    const key = `branch.${branch}.mergeOptions`;
    const options = branch ? (await config('--get', key)).split(/\s+/) : [];
    const last = (...names: string[]) => options.filter((option) => names.includes(option)).at(-1);

    const ff = repo.baseBranch ? last('--ff', '--no-ff', '--ff-only') : '--no-ff';
    const general = ff ? '' : await config('--get', 'merge.ff');
    const forward = await this.fastForwards(run, repo);
    if (last('--squash', '--no-squash') === '--squash') return { setting: `${key}=--squash`, effect: 'stage the merge without committing it' };
    if (last('--commit', '--no-commit') === '--no-commit' && !(forward && ff !== '--no-ff' && general !== 'false')) {
      return { setting: `${key}=--no-commit`, effect: 'stage the merge without committing it' };
    }
    if (!forward && (ff === '--ff-only' || general === 'only')) {
      const tookIn = landsAsMergeCommit(run, repo) && (await this.isAncestor(repo.root, 'HEAD', repo.integrationBranch)) === 'yes';
      const why = tookIn ? 'this run took in commits from the branch and needs a merge commit' : 'the branch has commits this run does not';
      return { setting: ff ? `${key}=--ff-only` : 'merge.ff=only', effect: `refuse it, as ${why}` };
    }
    const signed = last('--verify-signatures', '--no-verify-signatures');
    const verifies = signed ? signed === '--verify-signatures' : (await config('--type=bool', '--get', 'merge.verifySignatures')) === 'true';
    if (verifies && !(await this.tryGit(repo.root, ['verify-commit', repo.integrationBranch])).ok) {
      return { setting: signed ? `${key}=--verify-signatures` : 'merge.verifySignatures=true', effect: 'refuse it, as the run\'s last commit has no signature it accepts' };
    }
    return null;
  }

  /** `args` over `files`, a batch at a time; `as` words each as a pathspec. */
  private async inBatches(top: string, files: readonly string[], args: string[], as: (file: string) => string = (file) => `:(literal)${file}`): Promise<string[]> {
    const out: string[] = [];
    for (let i = 0; i < files.length; i += PATHS_PER_CALL) out.push(await this.git(top, [...args, '--', ...files.slice(i, i + PATHS_PER_CALL).map(as)]));
    return out;
  }

  /** What each of `files` would hash to as git would add it, or, `raw`, as its bytes are. */
  private async blobsOf(top: string, files: readonly string[], raw = false): Promise<string[]> {
    return (await this.inBatches(top, files, ['hash-object', ...(raw ? ['--no-filters'] : [])], (file) => file)).flatMap((out) => out.split(/\r?\n/).filter(Boolean));
  }

  /**
   * Of the files both sides deleted, those whose place the user has put
   * something else in: git refuses over it, or deletes it where the merge is
   * taken back. So does one of `added` that is the same name in another case,
   * which would bring the file back. A file they only untracked and ignore
   * stays on disk whatever git does.
   */
  private async inPlaceOf(top: string, files: readonly string[], untracked: ReadonlySet<string>, added: readonly string[]): Promise<{ file: string; at: string }[]> {
    if (files.length === 0) return [];
    const standing = standingAt(top, files);
    const own = standing.filter(({ file, at, stat }) => untracked.has(file) && at === file && !stat.isDirectory()).map(({ file }) => file);
    const listed = new Set(nulList(await this.inBatches(top, own, ['ls-files', '--others', '--exclude-standard', '-z'])));
    const ignored = new Set(own.filter((file) => !listed.has(file)));
    const again = new Set(added.map(foldCase));
    return [...standing.filter(({ file }) => !ignored.has(file)), ...files.filter((file) => again.has(foldCase(file))).map((file) => ({ file, at: file }))];
  }

  /** Whether deleting a submodule's folder would lose anything: files its commit does not hold, or a repository kept in the folder itself. */
  private async holdsWork(dir: string): Promise<boolean> {
    const git = fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false });
    if (!git) return listDir(dir).length > 0;
    if (git.isDirectory()) return true;
    const status = await this.tryGit(dir, ['status', '--porcelain', '--ignored', '--untracked-files=normal', '--ignore-submodules=none', '-z']);
    return !status.ok || status.stdout !== '';
  }

  /**
   * The files among `paths` the user told git to overlook (`git update-index
   * --assume-unchanged` or `--skip-worktree`) and then edited or deleted: no
   * diff lists them. A sparse checkout leaves files out by the second mark,
   * which deletes nothing of theirs.
   */
  private async overlooked(top: string, paths: ReadonlySet<string>): Promise<string[]> {
    const marked = nulList([await this.git(top, ['ls-files', '-v', '-z'])]).filter((entry) => /^[a-zS]/.test(entry) && paths.has(entry.slice(2)));
    if (marked.length === 0) return [];
    const sparse = (await this.tryGit(top, ['config', '--type=bool', '--get', 'core.sparseCheckout'])).stdout.trim() === 'true';
    const lost: string[] = [];
    const present: string[] = [];
    for (const entry of marked) {
      const file = entry.slice(2);
      const stat = fs.lstatSync(path.join(top, file), { throwIfNoEntry: false });
      if (stat?.isFile() && isReadable(path.join(top, file))) present.push(file);
      else if (stat ? stat.isFile() : !(sparse && /^s/i.test(entry))) lost.push(file);
    }
    const held = new Map(nulList(await this.inBatches(top, present, ['ls-files', '-s', '-z'])).map((entry) => [entry.slice(entry.indexOf('\t') + 1), entry.split(' ')[1]]));
    const blobs = await this.blobsOf(top, present);
    return [...lost, ...present.filter((file, i) => held.get(file) !== blobs[i])];
  }

  /**
   * The files among `standing` that git does not track, ignored ones included.
   * Asked of the index rather than for untracked files, so that one git does
   * not list, as inside a nested repository, is still theirs. An ignored file
   * that holds what the merge would write is `same`: git refuses over an
   * identical file only where it is not ignored.
   */
  private async untrackedAmong(top: string, standing: readonly Standing[], incoming: ReadonlyMap<string, string>, folds: boolean): Promise<{ inTheWay: string[]; same: string[] }> {
    const key = (file: string) => (folds ? foldCase(file) : file);

    const folders = standing.filter(({ stat }) => stat.isDirectory()).filter(({ file }) => !isSubmodule(incoming.get(file) ?? '')).map(({ at }) => at);
    const within = nulList(await this.inBatches(top, folders, ['ls-files', '--others', '--directory', '--no-empty-directory', '-z']));

    const files = standing.filter(({ stat }) => !stat.isDirectory());
    const tracked = new Set(nulList(await this.inBatches(top, files.map(({ at }) => at), ['ls-files', '--cached', '-z'], (file) => `:(${folds ? 'literal,icase' : 'literal'})${file}`)).map(key));
    const theirs = files.filter(({ at }) => !tracked.has(key(at)));
    const plain = theirs.filter(({ file, at, stat }) => at === file && stat.isFile() && incoming.get(file)?.startsWith('100') && isReadable(path.join(top, at)));
    const blobs = await this.blobsOf(top, plain.map(({ at }) => at), true);
    const alike = plain.filter(({ file }, i) => incoming.get(file)?.endsWith(`:${blobs[i]}`)).map(({ at }) => at);
    const refused = new Set(nulList(await this.inBatches(top, alike, ['ls-files', '--others', '--exclude-standard', '-z'])));
    const same = alike.filter((file) => !refused.has(file));
    const kept = new Set(same);
    return { inTheWay: [...theirs.map(({ at }) => at).filter((at) => !kept.has(at)), ...within], same };
  }

  /** Whether merging the integration branch moves HEAD without a merge commit: the checked-out HEAD is its ancestor, and the merge is allowed to. */
  private async fastForwards(run: IsolationRun, repo: IsolationRepo): Promise<boolean> {
    return !landsAsMergeCommit(run, repo) && (await this.isAncestor(repo.root, 'HEAD', repo.integrationBranch)) === 'yes';
  }

  /** Merge each repo in turn, stopping at the first that does not take its merge. Only a merge started here is ever aborted. */
  private async mergeInTurn(run: IsolationRun, repos: IsolationRepo[], same: ReadonlyMap<string, string[]>): Promise<IsolationMergeResult> {
    // An autostash puts the user's changes back unstaged, and what they had staged of a file they edited since is lost.
    // The option, since a branch's own `mergeOptions` wins over a setting; a git without it stashes nothing.
    const asTheyAre = (await this.gitAtLeast(2, 27)) ? ['--no-autostash'] : [];
    const landed: string[] = [];
    let nothing = true;
    const stopped = (outcome: 'conflict' | 'failed', repo: IsolationRepo, extra: { files?: string[]; error?: string } = {}): IsolationMergeResult => ({
      outcome,
      repo: repo.path,
      ...(extra.files ? { files: extra.files } : {}),
      ...(extra.error ? { error: extra.error } : {}),
      ...(landed.length > 0 ? { landed } : {}),
    });
    // What the user's own tree kept back, untouched: it clears as they commit, stash or finish, as a preflight's block does.
    const kept = (repo: IsolationRepo, reason: 'merge-in-progress' | 'uncommitted-changes' | 'index-locked', files: string[] = []): IsolationMergeResult => ({
      outcome: 'blocked',
      blocked: [{ repo: repo.path, reason, files }],
      ...(landed.length > 0 ? { landed } : {}),
    });
    for (const repo of repos) {
      // The user keeps working in this tree during a run. An unfinished merge
      // there is theirs: git refuses ours, and the abort below would otherwise
      // throw away their resolution as if it were ours.
      if (await this.mergeInProgress(repo.root)) return kept(repo, 'merge-in-progress');
      const message = runMergeMessage(this.bringsToHead(run, repo), this.deps.plannedWith?.() ?? false);
      const putBack = await this.held(repo, same.get(repo.path) ?? []);
      const tip = await this.tryGit(repo.root, ['rev-parse', '-q', '--verify', `${repo.integrationBranch}^{commit}`]);
      // Read before the merge, which git calls a success either way.
      const had = await this.isAncestor(repo.root, repo.integrationBranch, 'HEAD');
      const merge = await this.tryGit(repo.root, [...VERBATIM, ...CONFLICTS_STAY, 'merge', '--no-edit', ...(intoOwnBranch(run) ? OWN_MERGE : ['--no-log']), ...asTheyAre, ...(landsAsMergeCommit(run, repo) ? ['--no-ff'] : []), ...messageArgs(message), repo.integrationBranch]);
      if (merge.ok) {
        if (had !== 'yes') nothing = false;
        landed.push(repo.path);
        continue;
      }
      // Refused before it began, so there is nothing of ours to abort (ADR-0014).
      const inTheWay = refusedOverChanges(merge);
      if (inTheWay) return kept(repo, 'uncommitted-changes', refusedByStrategy(merge) ? await this.stagedPaths(repo.root) ?? inTheWay : inTheWay);
      // One the user, or another session, began since the look above: git refused ours, and what is unmerged is theirs.
      const under = await this.tryGit(repo.root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
      const begun = under.ok && tip.ok && under.stdout === tip.stdout;
      // Refused over the index lock, ours never began, so even a merge of this same tip is theirs. A merge that began and met the lock later says its conflict first.
      const neverBegan = refusedOverMerge(merge) || (refusedOverIndexLock(merge) !== undefined && !/^CONFLICT /m.test(merge.stdout));
      if (under.ok ? !begun || neverBegan : refusedOverMerge(merge)) return kept(repo, 'merge-in-progress');
      const files = await this.unmergedPaths(repo.root);
      // Not `abortMerge`: its `reset --hard` fallback is for Ordewell's own
      // integration worktree, and here it would discard uncommitted work.
      if (begun) {
        await this.tryGit(repo.root, ['merge', '--abort']);
        putBack();
      }
      if (files.length > 0) return stopped('conflict', repo, { files });
      // Another git process's lock refused it before it began: that clears as the process ends.
      const lock = begun ? undefined : refusedOverIndexLock(merge);
      if (lock === 'held' || (lock === 'unwritable' && await this.indexLocked(repo.root))) return kept(repo, 'index-locked');
      return stopped('failed', repo, { error: stoppedOn(merge) });
    }
    return { outcome: 'merged', ...(nothing ? { nothing } : {}) };
  }

  /** Holds the user's `files`, from the repository's top, as they are now; the answer makes each so again where aborting a merge deleted or restored it. */
  private async held(repo: IsolationRepo, files: readonly string[]): Promise<() => void> {
    if (files.length === 0) return () => undefined;
    const top = (await this.git(repo.root, ['rev-parse', '--show-toplevel'])).trim();
    const before = files.map((file) => path.join(top, file)).map((at) => ({ at, was: fs.existsSync(at) ? { bytes: fs.readFileSync(at), mode: fs.statSync(at).mode } : null }));
    return () => {
      for (const { at, was } of before) {
        if (lexists(at) === (was !== null)) continue;
        if (!was) {
          fs.rmSync(at);
          continue;
        }
        fs.mkdirSync(path.dirname(at), { recursive: true });
        fs.writeFileSync(at, was.bytes, { mode: was.mode });
      }
    };
  }

  /** The landed tasks that changed `repo` and are not in the user's HEAD yet, in plan order: what Merge all brings there, less what took the user's own commits in. */
  private bringsToHead(run: IsolationRun, repo: IsolationRepo): IsolationTaskRecord[] {
    return Object.values(run.tasks)
      .filter((record) => record.status === 'merged' && !record.inHead && mergedIn(run, record, repo.path) && !tookBaseIn(run, record.taskId))
      .sort((a, b) => a.order - b.order);
  }

  discard(run: IsolationRun, opts: { integration: IntegrationDisposal }): Promise<IsolationRemoval> {
    const fault = this.recordRefusal(run);
    if (fault) return Promise.resolve({ preserved: [], refused: [fault] });
    return this.inTurn(() => this.admin(stateRootOf(run), async () => {
      const removal = noRemoval();
      const blocked = await this.removeIntegrationWorktrees(run, { busyRefuses: true });
      // Nothing else is discarded past a link left unaccounted for; every record stays as the pointer to what is left.
      if (blocked) {
        removal.refused.push(blocked);
        return removal;
      }
      for (const record of Object.values(run.tasks)) {
        absorbRemoval(removal, await this.removeTask(run, record, { dropRecord: record.status !== 'merged', busyRefuses: true }));
      }
      absorbRemoval(removal, await this.removeUnowned(run));
      // The run is over and no task of it runs (the caller refuses a live one), so nothing reads its snapshots any more.
      // Cleared and retried as a task workspace is; one that still will not go holds no work (a checkout of a commit the
      // repo has), so it is left rather than cutting the rest of the discard short. The snapshots folder is judged where
      // the file system puts it, before its flags or modes change: a run folder that is a link out leaves it as it is.
      if (!this.outsideRun(run, this.runRoot(run)) && !this.outsideRun(run, snapshotsDirOf(this.runRoot(run)))) await removeSnapshots(this.runRoot(run), (dir) => clearImmutableFlags(this.platform, dir), async (dir) => { await this.removeDir(run, dir); }).catch(() => undefined);
      delete run.snapshotDigests;
      delete run.tipSnapshotDigests;
      if (opts.integration !== 'keep') {
        for (const repo of run.repos) {
          if (!this.ownsBranch(run, repo.integrationBranch)) continue;
          if (opts.integration === 'delete') await this.tryGit(repo.root, ['branch', '-D', repo.integrationBranch]);
          else await this.deleteIfMerged(repo, repo.integrationBranch, run);
        }
        // A refused worktree keeps its record: the one pointer left to what is still in it.
        const refused = new Set(removal.refused.flatMap((r) => (r.task ? [r.task.taskId] : [])));
        run.tasks = Object.fromEntries(Object.entries(run.tasks).filter(([taskId]) => refused.has(taskId)));
        this.removeIfEmpty(this.runRoot(run));
      }
      for (const repo of run.repos) await this.tryGit(repo.root, ['worktree', 'prune']);
      return removal;
    }));
  }

  sweep(run: IsolationRun): Promise<void> {
    // A child's HEAD holds the tip its siblings start from, so a sibling that
    // has no worktree yet reads as an earlier run, merged. The root sweeps a tree.
    if (run.stateRoot !== undefined) return Promise.resolve();
    return this.admin(stateRootOf(run), async () => {
      const failed: string[] = [];
      const read: SweptRepo[] = [];
      for (const repo of run.repos) {
        const swept = await this.readForSweep(repo);
        if (swept) read.push(swept);
        else failed.push(repo.path);
      }
      // A run is one unit across the group (ADR-0013): a repo it landed nothing in holds its branch at the base, which HEAD
      // contains, so only the whole group says whether it is over. A repo git could not read may be where it is alive.
      if (failed.length === 0) {
        const gitFailed = new Set<string>();
        for (const runId of new Set(read.flatMap(({ branches }) => branches.map((b) => b.runId)))) {
          // Judged and cleared a run at a time: its session may be opened again while others are.
          if (runId === run.id || (await this.isAlive(run, runId, read))) continue;
          for (const { repo, branches } of read) {
            for (const { branch } of branches.filter((b) => b.runId === runId)) {
              if ((await this.deleteIfMerged(repo, branch)) === 'failed') gitFailed.add(repo.path);
            }
          }
          this.removeIfEmpty(path.join(worktreesDirOf(stateRootOf(run)), runId));
        }
        failed.push(...read.map(({ repo }) => repo.path).filter((repoPath) => gitFailed.has(repoPath)));
      }
      if (failed.length > 0) throw new Error(`git failed clearing merged branches of earlier runs in ${failed.join(', ')}`);
    });
  }

  /** A repo's runs' branches and worktrees, as a sweep reads them; null when git cannot list them. */
  private async readForSweep(repo: IsolationRepo): Promise<SweptRepo | null> {
    await this.tryGit(repo.root, ['worktree', 'prune']);
    const worktrees = await this.tryGit(repo.root, ['worktree', 'list', '--porcelain']);
    const refs = await this.tryGit(repo.root, ['for-each-ref', '--format=%(refname)', 'refs/heads/ordewell/']);
    if (!worktrees.ok || !refs.ok) return null;
    const withWorktree = new Set<string>();
    const withIntegrationWorktree = new Set<string>();
    for (const line of worktrees.stdout.split(/\r?\n/)) {
      const [, runId, entry] = (line.startsWith('worktree ') && RUN_WORKTREE.exec(line)) || [];
      if (runId) (entry === INTEGRATION_DIR ? withIntegrationWorktree : withWorktree).add(runId);
    }
    const branches = refs.stdout.split(/\r?\n/).filter(Boolean).flatMap((ref) => {
      const branch = ref.slice('refs/heads/'.length);
      const runId = RUN_BRANCH.exec(branch)?.[1];
      return runId ? [{ branch, runId }] : [];
    });
    return { repo, branches, withWorktree, withIntegrationWorktree };
  }

  /**
   * Whether `runId` is alive anywhere in the group: a worktree of it
   * registered in any repo, its folder under the run worktrees directory
   * holding anything but the snapshots its tasks read (an empty one is what a
   * clean-up that kept the branches leaves, and snapshots outlast every task),
   * an integration branch in any repo whose HEAD does not hold it, one git
   * cannot say of included, or a session that may still need it. Only the last
   * tells a run that has just started from an old one: both stand at HEAD with
   * nothing else to show. It also tells a start under way from one that was
   * killed as it tried whether git takes a worktree ({@link acceptsWorktree}):
   * no session names that run, so nothing else would ever clear what it left.
   */
  private async isAlive(run: IsolationRun, runId: string, read: readonly SweptRepo[]): Promise<boolean> {
    if (read.some(({ withWorktree }) => withWorktree.has(runId))) return true;
    const root = stateRootOf(run);
    const folder = (): string[] => listDir(path.join(worktreesDirOf(root), runId)).filter((name) => !isSnapshotsEntry(name));
    if (folder().some((name) => name !== INTEGRATION_DIR)) return true;
    const tried = folder().length > 0 || read.some(({ withIntegrationWorktree }) => withIntegrationWorktree.has(runId));
    const branch = integrationBranchFor(runId);
    const within = read.filter(({ branches }) => branches.some((b) => b.branch === branch)).map(({ repo }) => repo.root);
    for (const at of within) if ((await this.isAncestor(at, branch, 'HEAD')) !== 'yes') return true;
    let owner: MarkedOwner | null = null;
    // A start makes the integration branch first: a run without one is no new run.
    let moved = within.length === 0;
    for (const at of within) {
      // Each line counts as a move, and that setting of the user's adds some for a signed commit.
      const log = await this.tryGit(at, ['-c', 'log.showSignature=false', 'reflog', 'show', '--format=%gs', `refs/heads/${branch}`, '--']);
      if (!log.ok) return true;
      const said = readBranchLog(log.stdout);
      owner ??= said.owner;
      moved ||= said.moved;
    }
    const isOwn = (o: MarkedOwner): boolean => o.session === run.session && samePlace(o.root, root);
    // A session has one run, and this one has just started or gone on: any other of its own is one it left.
    const needed = owner
      ? !(isOwn(owner) && !owner.child) && mayNeedRun(owner, runId, moved)
      : openSessions(root).some((other) => !isOwn(other) && mayNeedRun(other, runId, moved));
    if (needed || !tried) return needed;
    // Only a start's own try: a branch that moved had landings, whose worktree its session clears.
    if (moved || !owner || !samePlace(owner.root, root)) return true;
    await this.removeTried({ ...run, id: runId, tasks: {} });
    return folder().length > 0;
  }

  /** The integration worktrees a start that was killed had just made, with nothing checked out in them; git keeps one it was stopped in locked. */
  private async removeTried(run: IsolationRun): Promise<void> {
    for (const repo of run.repos) await this.tryGit(repo.root, ['worktree', 'unlock', this.integrationDir(run, repo)]);
    await this.removeIntegrationWorktrees(run);
  }

  /**
   * Delete `branch` only if the repo's checked-out HEAD already contains it —
   * HEAD, not an upstream: what the user has checked out is what they merged
   * into — and that is a merge, not a review checkout standing on the branch,
   * nor a branch any worktree has checked out. Of `run`'s integration branch
   * only the run's own work counts, where it is given: a take-in above that is
   * in no user's branch, and holds nothing but what came from there. Git
   * deletes it only while it still stands where it was judged, so a commit
   * landed on it meanwhile, by whatever process, keeps it.
   */
  private async deleteIfMerged(repo: IsolationRepo, branch: string, run?: IsolationRun): Promise<'deleted' | 'kept' | 'failed'> {
    const ref = `refs/heads/${branch}`;
    const read = await this.tryGit(repo.root, ['rev-parse', '--verify', '-q', ref]);
    // Gone already: another session's clean-up took it.
    if (!read.ok) return read.code === 1 ? 'kept' : 'failed';
    const tip = read.stdout.trim();
    // Read after the tip: a commit landed between the two is judged here, and one landed later moves the branch off the tip.
    const own = run ? await ownTip(this.gitInvoker, run, repo) : null;
    const work = own?.ok ? own.stdout.trim() : tip;
    const merged = await this.isAncestor(repo.root, work, 'HEAD');
    if (merged !== 'yes') return merged === 'no' ? 'kept' : 'failed';
    if (!(await this.inUserBranch(repo, work))) return 'kept';
    const held = await this.worktreeHolding(repo, branch);
    if (!held || held.worktree) return held ? 'kept' : 'failed';
    if (!(await this.tryGit(repo.root, ['update-ref', '-d', ref, tip])).ok) {
      const now = await this.tryGit(repo.root, ['rev-parse', '--verify', '-q', ref]);
      return now.ok && now.stdout.trim() === tip ? 'failed' : 'kept';
    }
    // What the user set for it, an upstream say, goes too, as with git's own delete; there is mostly none.
    await this.tryGit(repo.root, ['config', '--local', '--remove-section', `branch.${branch}`]);
    return 'deleted';
  }

  private async drain(): Promise<void> {
    try {
      while (this.waiting.length > 0) {
        // Only ever the first in the list among tasks already waiting: blocking for an
        // earlier one that has not finished would deadlock against its dependents.
        const runId = this.waiting[0].run.id;
        let pick = -1;
        this.waiting.forEach((entry, i) => {
          if (entry.run.id === runId && (pick < 0 || entry.place < this.waiting[pick].place)) pick = i;
        });
        const [entry] = this.waiting.splice(pick, 1);
        entry.settle(await this.inTurn(() => this.land(entry.task, entry.run, entry.persist)).catch((): IsolationOutcome => 'failed'));
      }
    } finally {
      this.draining = false;
    }
  }

  /**
   * Land a task in every repo it changed, or in none. The tips are recorded
   * on the run and persisted before the first merge, so a rollback — now, or
   * after a crash — knows exactly what to return to.
   */
  private async land(task: Task, run: IsolationRun, persist: () => void): Promise<IsolationOutcome> {
    const record = run.tasks[task.id];
    if (!record) return 'failed';
    if (record.status === 'merged') return 'merged';
    // A landing left half-rolled-back would have this one merged on top of it.
    if ((await this.settleLanding(run)).length > 0) return this.stopLanding(record, 'failed');

    const changed: IsolationRepo[] = [];
    for (const repo of run.repos) {
      const entry = record.repos[repo.path];
      if (!entry) continue;
      // Named before git is asked: a worktree removed under a running attempt
      // fails every git call with the same opaque error, and the user needs to
      // know the directory is gone, not that a command exited non-zero.
      if (!fs.existsSync(entry.worktree)) {
        return this.stopLanding(record, 'failed', repo, undefined, `its worktree is gone (${entry.worktree})`);
      }
      try {
        await this.commitWorktree(repo, entry, this.message('work', record));
        entry.taskTip = (await this.git(repo.root, ['rev-parse', '--verify', `refs/heads/${record.branch}^{commit}`])).trim();
      } catch (err) {
        const detail = firstLine(err instanceof Error ? err.message : String(err));
        return this.stopLanding(record, 'failed', repo, undefined, `git could not commit its work (${detail})`);
      }
      // A resolver may have landed this branch already; what it changed stays recorded.
      const brings = await this.brings(repo, record.branch);
      if (brings === null) return this.stopLanding(record, 'failed', repo, undefined, 'git could not say whether its work is on the integration branch');
      if (brings) {
        entry.changed = true;
        changed.push(repo);
      } else {
        entry.changed ??= false;
      }
    }
    // A repo group's change task lands only in the repos it declares
    // (ADR-0014): one that wrote another lands nowhere, its work kept on its
    // branches for a retry that declares it.
    const declared = declaredWrites(task, run.repos.map((repo) => repo.path));
    // The repos it read through the run's snapshots are checked too: their
    // modes were the runner's to lift, and a write there reaches no branch for
    // the check above to see. Each written one is taken again for the tasks after.
    // Every snapshot it was given is checked, whatever its repos say now: a
    // list widened or removed since it was prepared leaves its snapshots
    // linked, and a write there is lost all the same.
    const snapshots = run.repos.filter((repo) => !record.repos[repo.path] && isLink(path.join(record.workspace, repo.path)));
    if (snapshots.length > 0) {
      await this.admin(stateRootOf(run), async () => {
        for (const repo of snapshots) await this.snapshotFor(run, repo, record.snapshotTips?.[repo.path]);
      });
    }
    // Only ever a repo this attempt had as a snapshot: a write there reached no branch, declared now or not.
    const written = record.snapshotWrites ?? [];
    const undeclared = declared ? run.repos.filter((repo) => !declared.includes(repo.path) && changed.includes(repo)) : [];
    if (undeclared.length > 0 || written.length > 0) {
      // Work on its branches is kept for a landing once its repos include them;
      // a snapshot write is not: it is gone, and may not be this task's at all.
      const why = [
        ...(declared && undeclared.length > 0 ? [undeclaredWritesError(undeclared.map((repo) => repo.path), declared)] : []),
        ...(written.length > 0 ? [snapshotWritesError(written)] : []),
      ].join('; ');
      const first = run.repos.find((repo) => undeclared.includes(repo) || written.includes(repo.path))!;
      const outcome = this.stopLanding(record, 'failed', first, undefined, why);
      // Landing the kept work would leave the snapshot write behind unsaid, so none is offered while one is held.
      if (written.length > 0) record.lostSnapshotWrites = written;
      else record.undeclaredWrites = undeclared.map((repo) => repo.path);
      return outcome;
    }

    const landedTips: [IsolationRepo, string][] = [];
    const ontoTips: Record<string, string> = {};
    if (changed.length > 0) {
      try {
        const tips: Record<string, string> = {};
        for (const repo of changed) tips[repo.path] = (await this.git(repo.root, ['rev-parse', '--verify', repo.integrationBranch])).trim();
        run.landing = { taskId: task.id, tips };
        Object.assign(ontoTips, tips);
        persist();
      } catch {
        delete run.landing;
        return this.stopLanding(record, 'failed');
      }
      for (const repo of changed) {
        const merged = await this.mergeTask(run, repo, record);
        if (merged.outcome === 'merged') {
          landedTips.push([repo, merged.tip]);
          continue;
        }
        const { outcome, files, error } = merged;
        return (await this.settleLanding(run)).length === 0 ? this.stopLanding(record, outcome, repo, files, error) : this.stopLanding(record, 'failed', repo);
      }
    }

    // A repair of a conflict with the user's branch is a take-in of it, recorded as any is (ADR-0013), and counts as how it settled the conflict.
    const tookBase = await this.takenInBy(run, record, landedTips).catch(() => null);
    if (!tookBase) {
      // Kept without the record, the user's commits would read as the run's own work from here on.
      await this.settleLanding(run);
      return this.stopLanding(record, 'failed', undefined, undefined, 'git could not say what its merge took in from your branch');
    }
    if (tookBase.length > 0) await this.readAgainstGitsMerge(run, record, ontoTips, Object.fromEntries(tookBase.map(({ repo, takeIn }) => [repo.path, takeIn.theirs]))).catch(() => undefined);
    // Counted as it lands, while git can still say what this landing brought; a count git cannot give is none, never a guess.
    const changes = new Map<string, HandoffChange>();
    // The configuration among it is read from the same count, for the landing to say (ADR-0028).
    const configs = new Map<string, string[]>();
    for (const [repo, tip] of landedTips) {
      const landed = await landedFiles(this.gitInvoker, repo.root, tip, tookBase.some((took) => took.repo === repo) ? record.repos[repo.path].baseRef : undefined).catch(() => undefined);
      if (!landed) continue;
      changes.set(repo.path, landed.change);
      const config = await this.configIn(repo, landed.paths);
      if (config.length > 0) configs.set(repo.path, config);
    }
    // A run that started without the record never gets one (recordCarried), so git is not asked for it.
    const carried = startedOlder(run) ? [] : await this.carriedIn(run, record, landedTips);
    const tookIn = await this.tookIn(run, record);
    // No await between these: a persist must never see the landing cleared
    // without the task merged, nor a merge a rollback may yet take off counted as landed.
    recordLanding(run, record, landedTips.map(([repo, tip]) => [repo.path, tip] as const));
    recordCarried(run, carried);
    for (const { repo, takeIn } of tookBase) keepBaseTakeIns(run, repo.path, [...baseTakeInsIn(run, repo.path), takeIn]);
    if (tookIn.length > 0) keepLandedOn(run, record.taskId, tookIn);
    delete run.landing;
    settleStatus(record, 'merged');
    delete record.continuationWork;
    delete record.conflictRepo;
    delete record.conflictFiles;
    delete record.landingError;
    delete record.undeclaredWrites;
    delete record.lostSnapshotWrites;
    delete record.snapshotWrites;
    for (const [repoPath, entry] of Object.entries(record.repos)) {
      const change = changes.get(repoPath);
      if (change) entry.change = change;
      else delete entry.change;
      const config = configs.get(repoPath);
      if (config) entry.config = config;
      else delete entry.config;
    }
    // The work is on the integration branches already; a stuck cleanup must
    // not turn that into a failure. `pruneOrphans` sweeps up whatever it leaves.
    await this.admin(stateRootOf(run), async () => {
      const unlanded = await this.settleContinued(run, record);
      await this.removeTask(run, record, { dropRecord: false });
      // For whoever asked for the landing to say: its outcome has no place for it.
      if (unlanded.length > 0) record.continuedFrom = unlanded;
    }).catch(() => undefined);
    return 'merged';
  }

  /**
   * The take-ins a repair of a conflict with the user's branch just landed:
   * none where its merge does not bring the user's tip, whatever it says. An
   * agent may have merged what the user committed since as well, so `theirs` is
   * the newest of their branch the merge holds. The run is read against that
   * alone: how the agent settled it, and all else it changed, is for the review.
   */
  private async takenInBy(run: IsolationRun, record: IsolationTaskRecord, landedTips: readonly [IsolationRepo, string][]): Promise<{ repo: IsolationRepo; takeIn: BaseTakeIn }[]> {
    const found: { repo: IsolationRepo; takeIn: BaseTakeIn }[] = [];
    const sides = branchRepairOf(run, record.taskId)?.sides ?? {};
    for (const [repo, merge] of landedTips) {
      const held = sides[repo.path]?.theirs;
      if (held === undefined) continue;
      const brought = await this.broughtBy(repo, held, merge);
      if (brought === 'unknown') throw new Error('git could not say');
      if (brought === 'no') continue;
      const newest = (await this.tryGit(repo.root, ['merge-base', merge, `refs/heads/${repo.baseBranch}`])).stdout.trim();
      const theirs = newest && (await this.isAncestor(repo.root, held, newest)) === 'yes' ? newest : held;
      found.push({ repo, takeIn: { merge, theirs, base: theirs } });
    }
    return found;
  }

  /**
   * What a task's merges just brought in of a task yet to land: a conflict's
   * resolver, which took that task's branch with it. A tip git cannot say of is
   * kept too: the moment passes with this landing, and the record only ever
   * refuses a revert.
   */
  private async carriedIn(run: IsolationRun, record: IsolationTaskRecord, landedTips: readonly [IsolationRepo, string][]): Promise<{ record: IsolationTaskRecord; repoPath: string; tip: string }[]> {
    const carried: { record: IsolationTaskRecord; repoPath: string; tip: string }[] = [];
    for (const [repo, merge] of landedTips) {
      for (const other of Object.values(run.tasks)) {
        const entry = other.repos[repo.path];
        if (other === record || other.status === 'merged' || !entry?.changed || !entry.taskTip) continue;
        if ((await this.broughtBy(repo, entry.taskTip, merge)) !== 'no') carried.push({ record: other, repoPath: repo.path, tip: entry.taskTip });
      }
    }
    return carried;
  }

  /**
   * The tasks whose landings a task took in while it ran (ADR-0013): no plan
   * edge says so, yet its code stands on them, so a revert of one takes it too
   * (ADR-0054). A landing its worktree was cut from is not one; a landing git
   * cannot say of counts, since this only ever widens a revert.
   */
  private async tookIn(run: IsolationRun, record: IsolationTaskRecord): Promise<string[]> {
    const found = new Set<string>();
    for (const repo of run.repos) {
      const entry = record.repos[repo.path];
      if (!entry?.taskTip || !entry.baseRef) continue;
      for (const { taskId, merge } of landingsIn(run, repo.path)) {
        if (taskId === record.taskId || found.has(taskId)) continue;
        if ((await this.isAncestor(repo.root, merge, entry.taskTip)) === 'no') continue;
        if ((await this.isAncestor(repo.root, merge, entry.baseRef)) !== 'yes') found.add(taskId);
      }
    }
    return [...found];
  }

  /**
   * A task at work whose branch took in `merge` since its worktree was cut,
   * which a revert would leave standing on work taken back (ADR-0054); null
   * when git cannot say. The plan cannot tell: a take-in is the runner's own
   * merge (ADR-0013).
   */
  private async atWorkOn(run: IsolationRun, repo: IsolationRepo, merge: string, reverting: readonly string[]): Promise<{ task: IsolationTaskRecord | undefined } | null> {
    for (const other of Object.values(run.tasks)) {
      const entry = other.repos[repo.path];
      if ((other.status !== 'active' && other.status !== 'repairing') || other.readOnly || reverting.includes(other.taskId) || !entry?.baseRef) continue;
      const held = await this.isAncestor(repo.root, merge, `refs/heads/${other.branch}`);
      if (held === 'no') continue;
      const atStart = held === 'yes' ? await this.isAncestor(repo.root, merge, entry.baseRef) : held;
      if (atStart === 'unknown') return null;
      if (atStart === 'no') return { task: other };
    }
    return { task: undefined };
  }

  /** Whether a landing's merge is what put `tip` on the integration branch. */
  private async broughtBy(repo: IsolationRepo, tip: string, merge: string): Promise<Ancestry> {
    const inMerge = await this.isAncestor(repo.root, tip, merge);
    if (inMerge !== 'yes') return inMerge;
    const before = await this.isAncestor(repo.root, tip, `${merge}^1`);
    return before === 'unknown' ? before : before === 'no' ? 'yes' : 'no';
  }

  /** Under admin, as {@link revert} is: what it lists is what a worktree's removal is taking away. */
  async readLanded(run: IsolationRun, taskIds: readonly string[]): Promise<LandedWork> {
    const read = await this.admin(stateRootOf(run), () => this.landedLines(run, taskIds));
    return read.ok ? { ok: true, tasks: read.tasks, inBranch: read.inBranch } : read;
  }

  /**
   * Each repo's share of the tasks' landings, newest first. The integration
   * branch is one line of landings, so its first parents say the order, in
   * each repo and however the record was saved; records alone could not tell
   * it across a group.
   */
  private async landedLines(run: IsolationRun, taskIds: readonly string[]): Promise<LandedLines> {
    if (startedOlder(run)) return { ok: false, reason: 'no-own-merge', error: OLDER_RUN_REFUSAL };
    const records = taskIds.flatMap((id): LandedTask | [] => landedTaskOf(run, id) ?? []);
    const base = records.find(({ taskId }) => tookBaseIn(run, taskId));
    if (base) return { ok: false, reason: 'no-own-merge', error: `Task "${base.title}" brought your own commits into the run, so reverting it would take those back from your branch at the next Merge all. Nothing was reverted.` };
    const lines = new Map<string, RepoLanding[]>();
    const inBranch: RevertCommand[] = [];
    if (!(await this.canPreflight())) return { ok: false, reason: 'git', error: `A revert needs git ${MINIMUM_GIT} or newer, to merge without touching a worktree. Nothing was reverted.` };
    for (const repo of run.repos) {
      const landed = records.filter(({ taskId }) => landedIn(run, taskId, repo.path));
      if (landed.length === 0) continue;
      const unmerged = landed.find(({ taskId }) => landingsOf(run, taskId, repo.path).length === 0 || isCarried(run, taskId, repo.path));
      if (unmerged) return { ok: false, reason: 'no-own-merge', error: noOwnMerge(run, unmerged, repo.path) };
      const held = await this.integrationHeldBy(run, repo);
      if (!held) return { ok: false, reason: 'git', error: `Git could not say where the integration branch${repo.path === SELF_REPO ? '' : ` of ${repo.path}`} is checked out, and a revert that cannot be sure refuses. Nothing was reverted.` };
      if (held.worktree) return { ok: false, reason: 'checked-out', error: `The integration branch${repo.path === SELF_REPO ? '' : ` of ${repo.path}`} is checked out in ${held.worktree}, and a revert has to commit to it. Check out another branch there first. Nothing was reverted.` };
      const off = await this.integrationOffBranch(run, repo);
      if (off) return { ok: false, reason: 'checked-out', error: `The integration worktree ${this.integrationDir(run, repo)} is ${off}, and a revert has to commit to that branch there. Check it out there first. Nothing was reverted.` };
      const line = await this.tryGit(repo.root, ['rev-list', '--first-parent', repo.integrationBranch]);
      // A branch that is gone has no line, and what still holds its merges says what to run. Any other failure leaves their order unread.
      if (!line.ok && !(await this.integrationGone(repo))) return { ok: false, reason: 'git', error: `Git could not read the integration branch${repo.path === SELF_REPO ? '' : ` of ${repo.path}`}, and a revert that cannot be sure refuses. Nothing was reverted.` };
      const position = new Map(line.stdout.split(/\r?\n/).filter(Boolean).map((commit, i) => [commit, i]));
      const at = ({ merge }: RepoLanding) => position.get(merge) ?? -1;
      const landings = landed.flatMap((record) => landingsOf(run, record.taskId, repo.path).map((merge) => ({ record, merge }))).sort((a, b) => at(a) - at(b));
      lines.set(repo.path, landings);
      for (const { record, merge } of landings) {
        const shared = alsoLandedBy(run, repo.path, record.taskId, merge);
        if (shared) return { ok: false, reason: 'no-own-merge', error: `Tasks "${record.title}" and "${shared}" are recorded as landed by the same merge, so Ordewell cannot tell whose work a revert of it would take. Nothing was reverted.` };
        const heldBy = await this.holdersOf(repo, merge);
        if (!heldBy) return { ok: false, reason: 'git', error: `Git could not say what holds the merge of task "${record.title}" in ${repoName(repo)}, and a revert that cannot be sure refuses. Nothing was reverted.` };
        if (heldBy.length > 0) {
          const merged = await this.inUserBranch(repo, merge);
          // Merged or not decides whether the refusal calls what holds it a review to delete, and that may be the user's own branch.
          if (merged === null) return { ok: false, reason: 'git', error: `Git could not say whether the merge of task "${record.title}" is in your branch in ${repoName(repo)}, and a revert that cannot be sure refuses. Nothing was reverted.` };
          inBranch.push(revertCommand(repo, record, merge, heldBy, merged));
        } else if (!position.has(merge)) return { ok: false, reason: 'git', error: `The merge of task "${record.title}" is not on the integration branch in ${repoName(repo)}.` };
        const carried = await this.carriedBy(run, repo, merge);
        if (!carried) return { ok: false, reason: 'git', error: `Git could not say what the merge of task "${record.title}" brought in ${repoName(repo)}, and a revert that cannot be sure refuses. Nothing was reverted.` };
        if (carried.task) return { ok: false, reason: 'no-own-merge', error: `The work of task "${carried.task}" landed through the merge of task "${record.title}", so reverting that merge would take it too, and it has no merge of its own to go with it. Nothing was reverted.` };
        const atWork = await this.atWorkOn(run, repo, merge, taskIds);
        if (!atWork) return { ok: false, reason: 'git', error: `Git could not say whether a task at work took in the merge of task "${record.title}" in ${repoName(repo)}, and a revert that cannot be sure refuses. Nothing was reverted.` };
        if (atWork.task) return { ok: false, reason: 'live-dependent', error: `Task "${atWork.task.title}" took in the work of task "${record.title}" and is still at work on it, from a tip that holds this work. Nothing was reverted. Let it finish, or stop it, first.` };
      }
    }
    const tasks = newestFirst([...lines.values()].map((line) => [...new Set(line.map((l) => l.record))])).map((record) => ({
      taskId: record.taskId, order: record.order, title: record.title,
      repos: [...lines].filter(([, line]) => line.some((l) => l.record === record)).map(([repoPath]) => repoPath),
    }));
    return { ok: true, lines, tasks, inBranch };
  }

  /**
   * The title of a task whose work `merge` brought in without being its own
   * landing: a conflicted task its resolver took along. Reverting it would
   * remove work no record lets go of, whether that task made no merge, landed
   * one later or lost its record to a retry. The ledger's carried tips keep what a record
   * dropped since can no longer say; the records still answer for a task whose
   * branch went in by any other merge. Null when git cannot say, which is not
   * the same as none.
   */
  private async carriedBy(run: IsolationRun, repo: IsolationRepo, merge: string): Promise<{ task: string | null } | null> {
    const kept = carriedTipsIn(run, repo.path);
    const recorded = Object.values(run.tasks).flatMap(({ taskId, repos }) => (repos[repo.path]?.changed && repos[repo.path].taskTip ? [{ taskId, tip: repos[repo.path].taskTip! }] : []));
    for (const { taskId, tip } of [...kept, ...recorded]) {
      if (landingsOf(run, taskId, repo.path).includes(merge)) continue;
      const brought = await this.broughtBy(repo, tip, merge);
      if (brought === 'unknown') return null;
      if (brought === 'yes') return { task: landedTitleOf(run, taskId) };
    }
    return { task: null };
  }

  /**
   * Under admin too: a task that just ended has its worktree and branch
   * removed under that lock alone, and git listing them meanwhile can fail on
   * one half gone, on Windows above all, which refused the revert.
   */
  revert(run: IsolationRun, taskIds: readonly string[], watch: RevertWatch): Promise<IsolationRevertResult> {
    return this.inTurn(() => this.admin(stateRootOf(run), () => this.revertInTurn(run, taskIds, watch)));
  }

  private async revertInTurn(run: IsolationRun, taskIds: readonly string[], watch: RevertWatch): Promise<IsolationRevertResult> {
    const partial = await this.settleLanding(run);
    if (partial.length > 0) return { outcome: 'failed', error: `a landing could not be rolled back in ${partial.join(', ')}` };
    const refusal = watch.refusal();
    if (refusal) return { outcome: 'refused', reason: refusal };
    const read = await this.landedLines(run, taskIds);
    if (!read.ok) return read.reason === 'git' ? { outcome: 'failed', error: read.error } : { outcome: 'refused', reason: read.error };
    if (read.inBranch.length > 0) return { outcome: 'in-branch', commands: read.inBranch };
    if (read.tasks.length === 0) return { outcome: 'refused', reason: 'None of this has landed any more, so there is nothing to revert.' };

    const repos = run.repos.filter((repo) => read.lines.has(repo.path));
    const tips: Record<string, string> = {};
    for (const repo of repos) tips[repo.path] = (await this.git(repo.root, ['rev-parse', '--verify', repo.integrationBranch])).trim();
    const reverts = Object.fromEntries([...read.lines.keys()].map((repoPath) => [repoPath, { commits: [] as string[] }]));
    run.landing = { taskId: read.tasks[0].taskId, tips, reverts };
    watch.persist();

    for (const repo of repos) {
      const strayed = async (): Promise<IsolationRevertResult> => {
        const unsettled = await this.settleLanding(run);
        const left = `the integration branch of ${repoName(repo)} is not what the revert made in ${this.integrationDir(run, repo)}, so the revert did not reach it`;
        return { outcome: 'failed', repo: repo.path, error: unsettled.length > 0 ? `${left}, and the integration branch could not be put back in ${unsettled.join(', ')}` : left };
      };
      let onto = tips[repo.path];
      for (const { record, merge } of read.lines.get(repo.path)!) {
        const stopped = await this.revertLanding(run, repo, record, merge, onto, (commit) => {
          reverts[repo.path].commits.push(commit);
          watch.persist();
        });
        if ('strayed' in stopped) return strayed();
        if (!('onto' in stopped)) {
          const unsettled = await this.settleLanding(run);
          const task = { taskId: record.taskId, order: record.order, title: record.title };
          if (unsettled.length > 0) return { outcome: 'failed', task, repo: repo.path, error: `${'error' in stopped ? stopped.error : 'it conflicted'}, and the integration branch could not be put back in ${unsettled.join(', ')}` };
          return 'files' in stopped ? { outcome: 'conflict', task, repo: repo.path, files: stopped.files } : { outcome: 'failed', task, repo: repo.path, error: stopped.error };
        }
        onto = stopped.onto;
      }
      // A line of landings a later one had already taken out makes no commit, and the branch may have moved under that too.
      const at = await this.tryGit(repo.root, ['rev-parse', '--verify', '-q', repo.integrationBranch]);
      if (at.stdout.trim() !== onto) return strayed();
    }

    // Judged again with the commits made: a plan loaded while they were being made has not seen them, and the rollback leaves it nothing to see.
    const late = watch.refusal();
    if (late) {
      const unsettled = await this.settleLanding(run);
      return unsettled.length > 0 ? { outcome: 'failed', error: `${late} The integration branch could not be put back in ${unsettled.join(', ')}` } : { outcome: 'refused', reason: late };
    }

    // No await between these: a persist must never see the records gone with the tasks not back, or the tips cleared with either undone.
    delete run.landing;
    forgetReverted(run, read.tasks.map((t) => t.taskId), reverts);
    watch.settled(read.tasks.map((t) => t.taskId));
    return { outcome: 'reverted', tasks: read.tasks };
  }

  /**
   * Revert one merge that landed a task, as a commit Ordewell words, on top of
   * `onto`, and say the tip that leaves or what stopped it. All of it is off to
   * the side until the branch moves, from the tip it was asked to move from: the
   * merge is a tree, the commit is saved before it goes on the branch, and the
   * worktree comes last, by a two-tree read that leaves every other path as it is,
   * staged or not (ADR-0054).
   */
  private async revertLanding(run: IsolationRun, repo: IsolationRepo, record: LandedTask, merge: string, onto: string, save: (commit: string) => void): Promise<{ files: string[] } | { error: string } | { strayed: true } | { onto: string }> {
    const trial = await this.mergeOverLanding(repo, merge, onto);
    if (!trial.ok) {
      const files = mergeTreeConflict(trial);
      return files ? { files } : { error: `git could not revert it (${stoppedOn(trial)})` };
    }
    const tree = trial.stdout.split('\0')[0].trim();
    // A later landing took all of it out already, so there is nothing to commit.
    if ((await this.tryGit(repo.root, ['rev-parse', `${onto}^{tree}`])).stdout.trim() === tree) return { onto };
    const commit = await this.commitTree(repo, tree, [onto], revertMessage(record, merge, this.deps.plannedWith?.() ?? false));
    if (!commit.ok) return { error: `git could not commit its revert (${stoppedOn(commit)})` };
    const made = commit.stdout.trim();
    save(made);
    return this.moveIntegration(run, repo, onto, made);
  }

  /**
   * Move a repo's integration branch from `onto` to `made`, a commit on top of
   * it, only while it is still there, and bring the run's integration worktree
   * along where there is one. Says the tip that leaves, or what stopped it with
   * the branch left at `onto`; `strayed` where the branch is not the run's alone
   * to move just now.
   */
  private async moveIntegration(run: IsolationRun, repo: IsolationRepo, onto: string, made: string): Promise<{ error: string } | { strayed: true } | { onto: string }> {
    const held = await this.integrationHeldBy(run, repo);
    if (!held) return { error: 'git could not say where the integration branch is checked out' };
    if (held.worktree || (await this.integrationOffBranch(run, repo))) return { strayed: true };
    const ref = `refs/heads/${repo.integrationBranch}`;
    if (!(await this.tryGit(repo.root, ['update-ref', ref, made, onto])).ok) return { strayed: true };
    const dir = this.integrationDir(run, repo);
    if (!fs.existsSync(path.join(dir, '.git'))) return { onto: made };
    const read = await this.readAcross(dir, onto, made);
    if (read.ok) return { onto: made };
    // Only the branch moved, so only the branch goes back: a rollback's read would start from a tree this worktree never took.
    if (!(await this.tryGit(repo.root, ['update-ref', ref, onto, made])).ok) return { strayed: true };
    return { error: `a change in ${dir} is in its way (${stoppedOn(read)}): commit or clear it there first` };
  }

  /**
   * Merge what the branch held before `merge` into `onto`, with `merge` as the
   * base. `merge-tree --merge-base` says that only from git 2.40, so two commits
   * off to the side say it instead: holding those trees, with `merge` as the one
   * parent of each, they leave git no other base. Nothing refers to them after.
   */
  private mergeOverLanding(repo: IsolationRepo, merge: string, onto: string): Promise<GitResult> {
    return this.mergeOver(repo, merge, onto, `${merge}^1`);
  }

  /** Merge the trees of `one` and `other` with `base`'s as their base, whatever their history says. */
  private async mergeOver(repo: IsolationRepo, base: string, one: string, other: string, options: readonly string[] = []): Promise<GitResult> {
    const side = (commit: string) => this.tryGit(repo.root, [...SIDE_COMMIT_IDENTITY, 'commit-tree', `${commit}^{tree}`, '-p', base, '-m', 'A side of a merge']);
    const [ours, theirs] = await Promise.all([side(one), side(other)]);
    if (!ours.ok) return ours;
    if (!theirs.ok) return theirs;
    return this.tryGit(repo.root, [...options, 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', ours.stdout.trim(), theirs.stdout.trim()]);
  }

  private stopLanding(record: IsolationTaskRecord, outcome: Exclude<IsolationOutcome, 'merged'>, repo?: IsolationRepo, files?: string[], error?: string): IsolationOutcome {
    settleStatus(record, outcome);
    if (error) record.landingError = error;
    else delete record.landingError;
    delete record.undeclaredWrites;
    delete record.lostSnapshotWrites;
    if (repo) record.conflictRepo = repo.path;
    else delete record.conflictRepo;
    if (files && files.length > 0) record.conflictFiles = files;
    else delete record.conflictFiles;
    return outcome;
  }

  /** Merge the task branch into one repo's integration branch. A merge that does not complete is aborted: it is Ordewell's own. */
  private async mergeTask(run: IsolationRun, repo: IsolationRepo, record: IsolationTaskRecord): Promise<{ outcome: 'merged'; tip: string } | { outcome: Exclude<IsolationOutcome, 'merged'>; files: string[]; error?: string }> {
    let dir: string;
    try {
      dir = await this.ensureIntegrationWorktree(run, repo);
    } catch (err) {
      return { outcome: 'failed', files: [], error: await this.integrationWorktreeError(repo, err) };
    }
    const off = await this.integrationOffBranch(run, repo);
    if (off) return { outcome: 'failed', files: [], error: `its integration worktree ${dir} is ${off}` };
    const merge = await this.tryGit(dir, [...VERBATIM, 'merge', ...OWN_MERGE, '--no-ff', '--no-edit', ...messageArgs(this.message('merge', record)), record.branch]);
    if (merge.ok) {
      const tip = await this.mergeMade(run, repo, record);
      return tip ? { outcome: 'merged', tip } : { outcome: 'failed', files: [], error: `its merge did not reach the integration branch: the integration worktree ${dir} left it` };
    }
    // A hook that refuses the merge commit leaves a merge in progress with nothing unmerged: a failure, not a conflict.
    const files = await this.unmergedPaths(dir);
    if (await this.mergeInProgress(dir)) await this.abortMerge(dir);
    return files.length > 0 ? { outcome: 'conflict', files } : { outcome: 'failed', files, error: `git could not merge its work (${stoppedOn(merge)})` };
  }

  /**
   * The merge that just landed a task, read off the integration branch and not
   * HEAD: its tip with the landing's recorded tip and the task's for parents.
   * Nothing else may be called this task's landing, or a revert of it would
   * take whatever really made that commit (ADR-0054).
   */
  private async mergeMade(run: IsolationRun, repo: IsolationRepo, record: IsolationTaskRecord): Promise<string | null> {
    const listed = await this.tryGit(repo.root, ['rev-list', '--parents', '-n', '1', repo.integrationBranch]);
    const [tip, onto, brought, ...more] = listed.stdout.trim().split(' ');
    return listed.ok && onto === run.landing?.tips[repo.path] && brought === record.repos[repo.path].taskTip && more.length === 0 ? tip : null;
  }

  /**
   * Why the integration worktree could not be prepared. Git refuses to check a
   * branch out in two worktrees at once, so the usual cause is the integration
   * branch sitting in the user's own checkout; naming it is the actionable part
   * of git's error, which would otherwise be dropped.
   */
  private async integrationWorktreeError(repo: IsolationRepo, err: unknown): Promise<string> {
    const holder = (await this.worktreeHolding(repo, repo.integrationBranch))?.worktree;
    if (holder) return `the integration branch is checked out in ${holder}`;
    return `git could not prepare its integration worktree (${firstLine(err instanceof Error ? err.message : String(err))})`;
  }

  /**
   * Return every repo of the landing in flight to its recorded tip, then
   * forget the landing. Resolves to the repos still holding part of it: a tip
   * git would not move stays recorded, so the next attempt tries again rather
   * than building on top of it.
   */
  private async settleLanding(run: IsolationRun): Promise<string[]> {
    const landing = run.landing;
    if (!landing) return [];
    const unsettled: string[] = [];
    for (const repo of run.repos) {
      const tip = landing.tips[repo.path];
      if (tip !== undefined && !(await this.restoreTip(run, repo, tip, landing.reverts?.[repo.path]))) unsettled.push(repo.path);
    }
    if (unsettled.length === 0) delete run.landing;
    return unsettled;
  }

  /**
   * Put a repo's integration branch back at `tip`. Only ever a branch
   * Ordewell owns, and only when what sits on it is one merge on top of `tip`
   * — the one the serialized queue made — or, for a revert, its own commits and
   * nothing else; anything else is left alone, since
   * resetting it could drop work that is not this landing's. The branch
   * moves with Ordewell's integration worktree if it is checked out there,
   * and not at all if it is checked out anywhere else, or if git cannot say
   * and that worktree is not on it: a checkout may be under the branch.
   */
  private async restoreTip(run: IsolationRun, repo: IsolationRepo, tip: string, reverts?: IsolationRepoRevert): Promise<boolean> {
    const current = await this.tryGit(repo.root, ['rev-parse', '--verify', '-q', repo.integrationBranch]);
    if (!current.ok) return false;
    const head = current.stdout.trim();
    if (head === tip) return true;
    if (!(await (reverts ? this.isRevertsOn(repo, head, tip, reverts) : this.isOneMergeOn(repo, head, tip)))) return false;

    const dir = this.integrationDir(run, repo);
    const held = await this.worktreeHolding(repo, repo.integrationBranch);
    // With no list, the run's own worktree can still answer for itself, and a branch moved without it would leave it out of step.
    if (!held && (!fs.existsSync(path.join(dir, '.git')) || (await this.integrationOffBranch(run, repo)))) return false;
    const holder = held ? held.worktree : dir;
    if (holder === null) return (await this.tryGit(repo.root, ['update-ref', `refs/heads/${repo.integrationBranch}`, tip, head])).ok;
    if (!sameDir(holder, dir)) return false;
    if (reverts) return this.takeCommitsOff(holder, head, tip);
    return (await this.tryGit(holder, ['reset', '-q', '--hard', tip])).ok;
  }

  /**
   * Take a revert off the integration worktree, leaving what has been staged or
   * changed there since where it is: a hard reset would take it (ADR-0054). Git
   * refuses over a path the revert touched, and then it stays, recorded, until
   * that change is cleared.
   */
  private async takeCommitsOff(dir: string, from: string, tip: string): Promise<boolean> {
    return (await this.readAcross(dir, from, tip)).ok && (await this.tryGit(dir, ['reset', '-q', '--soft', tip])).ok;
  }

  /** Bring a worktree from one tree to another, every path neither changes left as it is. Git refuses, and writes nothing, over a change on a path they do. */
  private async readAcross(dir: string, from: string, to: string): Promise<GitResult> {
    await this.tryGit(dir, ['update-index', '-q', '--refresh']);
    return this.tryGit(dir, ['read-tree', '-m', '-u', from, to]);
  }

  private async isOneMergeOn(repo: IsolationRepo, head: string, tip: string): Promise<boolean> {
    const parent = await this.tryGit(repo.root, ['rev-parse', '--verify', '-q', `${head}^1`]);
    const merge = await this.tryGit(repo.root, ['rev-parse', '--verify', '-q', `${head}^2`]);
    return merge.ok && parent.stdout.trim() === tip;
  }

  /**
   * Whether `head` is `tip` with this revert's own commits on it and nothing
   * else: the line it saved, each on the last (ADR-0054). A commit is saved before
   * the branch moves, so the line can run past `head` and never short of it.
   */
  private async isRevertsOn(repo: IsolationRepo, head: string, tip: string, { commits }: IsolationRepoRevert): Promise<boolean> {
    const listed = await this.tryGit(repo.root, ['rev-list', '--reverse', '--parents', `${tip}..${head}`]);
    if (!listed.ok) return false;
    let onto = tip;
    for (const [i, entry] of listed.stdout.split(/\r?\n/).filter(Boolean).entries()) {
      const [commit, ...parents] = entry.split(' ');
      if (parents.length !== 1 || parents[0] !== onto || commit !== commits[i]) return false;
      onto = commit;
    }
    return onto === head;
  }

  /** {@link worktreeHolding} for the repo's integration branch, not counting Ordewell's own: a commit from anywhere else cannot reach it. */
  private async integrationHeldBy(run: IsolationRun, repo: IsolationRepo): Promise<{ worktree: string | null } | null> {
    const held = await this.worktreeHolding(repo, repo.integrationBranch);
    return held?.worktree && sameDir(held.worktree, this.integrationDir(run, repo)) ? { worktree: null } : held;
  }

  /**
   * Where the run's own integration worktree stands, when that is not the
   * integration branch: git commits to whatever HEAD says, so a commit made
   * there would never reach the branch. Null too when there is no such worktree
   * yet, since one made for the work is on it (ADR-0054).
   */
  private async integrationOffBranch(run: IsolationRun, repo: IsolationRepo): Promise<string | null> {
    const dir = this.integrationDir(run, repo);
    if (!fs.existsSync(path.join(dir, '.git'))) return null;
    const head = (await this.tryGit(dir, ['symbolic-ref', '-q', 'HEAD'])).stdout.trim();
    if (head === `refs/heads/${repo.integrationBranch}`) return null;
    return `${head ? `on ${head.replace(/^refs\/heads\//, '')}` : 'detached'}, not on ${repo.integrationBranch}`;
  }

  /** The worktree that has `branch` checked out, null in it when none does; null for all of it when git cannot say, which is not the same as none. */
  private async worktreeHolding(repo: IsolationRepo, branch: string): Promise<{ worktree: string | null } | null> {
    // Not `-z`: that needs git 2.36, and the Merge-all fallback serves older git.
    const listed = await this.tryGit(repo.root, ['worktree', 'list', '--porcelain']);
    if (!listed.ok) return null;
    let worktree: string | null = null;
    for (const line of listed.stdout.split(/\r?\n/)) {
      // Git for Windows names it with forward slashes; the user is told it as the platform writes it.
      if (line.startsWith('worktree ')) worktree = path.normalize(line.slice('worktree '.length));
      else if (line === `branch refs/heads/${branch}`) return { worktree };
    }
    return { worktree: null };
  }

  /** Whether the task branch holds commits the repo's integration branch does not; null when git cannot say, which is not the same as none. */
  private async brings(repo: IsolationRepo, branch: string): Promise<boolean | null> {
    const ahead = await this.tryGit(repo.root, ['rev-list', '--count', `${repo.integrationBranch}..${branch}`]);
    return ahead.ok ? Number(ahead.stdout.trim()) > 0 : null;
  }

  /**
   * A task may stage with `git add -A` itself, which {@link commitWorktree}'s
   * excludes never see, and a rule like `.venv/` matches the directory but not
   * the link the bootstrap put in its place, so the link would be committed and
   * merged back. Each link whose source its own checkout ignores is ignored in
   * the worktree too, anchored, through the `info/exclude` all of the repo's
   * worktrees share: it names a path the main checkout already ignores, so it
   * changes nothing the user sees there. A link to something the user leaves
   * unignored is not hidden from them; only Ordewell's own commit leaves it out.
   */
  private async excludeLinks(entry: IsolationTaskRepo, prefix: string): Promise<void> {
    const patterns: string[] = [];
    for (const name of entry.linked) {
      const rel = (prefix + name).replace(/\\/g, '/');
      const at = path.join(entry.worktree, rel);
      let source: string;
      // A hard link or a copy is a plain file, which the rule matches as it does the source.
      try { source = path.resolve(path.dirname(at), fs.readlinkSync(at)); } catch { continue; }
      if (/[\r\n]/.test(rel) || (await this.tryGit(entry.worktree, ['check-ignore', '-q', '--', rel])).ok) continue;
      if (!(await this.tryGit(path.dirname(source), ['check-ignore', '-q', '--', path.basename(source)])).ok) continue;
      patterns.push(`/${rel.replace(/[\\*?[]/g, '\\$&').replace(/ $/, '\\ ')}`);
    }
    if (patterns.length === 0) return;
    const file = path.resolve(entry.worktree, (await this.git(entry.worktree, ['rev-parse', '--git-path', 'info/exclude'])).trim());
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const have = new Set(current.split(/\r?\n/));
    const missing = [...new Set(patterns)].filter((line) => !have.has(line));
    if (missing.length === 0) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const separator = current === '' || current.endsWith('\n') ? '' : '\n';
    fs.appendFileSync(file, `${separator}${missing.join('\n')}\n`);
  }

  private async commitWorktree(repo: IsolationRepo, entry: Pick<IsolationTaskRepo, 'worktree' | 'linked'>, message: string, opts: { rescue?: boolean } = {}): Promise<void> {
    // Bootstrapped links are untracked, and an ignore rule like `node_modules/`
    // does not match a symlink — without this they would be committed. Staging
    // one that is a junction would even walk into the main tree's contents.
    // Only links git does not already ignore need excluding: naming an ignored
    // path such as `.env` in an exclude pathspec makes `add` refuse.
    const prefix = await this.prefixOf(repo);
    const excludes: string[] = [];
    for (const name of entry.linked) {
      if ((await this.tryGit(entry.worktree, ['check-ignore', '-q', '--', prefix + name])).ok) continue;
      excludes.push(`:(exclude,literal)${(prefix + name).replace(/\\/g, '/')}`);
    }
    if (this.platform === 'win32') {
      // A link under one the bootstrap made is out with it: a mirrored install's thousand packages are one exclude.
      const made = entry.linked.map((name) => (prefix + name).replace(/\\/g, '/'));
      const under = (link: string) => made.some((dir) => link === dir || link.startsWith(`${dir}/`));
      for (const link of await this.linksGitWalksInto(entry.worktree)) {
        if (!under(link)) excludes.push(`:(exclude,literal)${link}`);
      }
    }
    await this.git(entry.worktree, ['add', '-A', '--', '.', ...excludes]);
    const staged = await this.tryGit(entry.worktree, ['diff', '--cached', '--quiet']);
    if (staged.ok) return;
    // A rescue exists only so a removal deletes nothing: a hook that refuses
    // the commit, or a signing prompt nobody will answer, must not stop it.
    const commit = opts.rescue ? ['-c', 'commit.gpgsign=false', 'commit', '--no-verify'] : ['commit'];
    await this.git(entry.worktree, [...VERBATIM, ...commit, '-q', ...messageArgs(message)]);
  }

  /**
   * The links git would walk into when it stages `worktree`: on Windows a
   * junction reads to git as the directory it leads to, so staging one a task
   * left commits what it holds, a folder of the user's as readily as anything.
   * A symbolic link git stages as a link, as it does elsewhere, and keeps. Read
   * from git's own listing, one call, so what git ignores, a mirrored install
   * among it, is never walked; and a link is told by lstat, as Windows reports
   * every reparse point, a OneDrive placeholder too, as a link in a directory
   * listing.
   */
  private async linksGitWalksInto(worktree: string): Promise<string[]> {
    // A listing git could not give leaves nothing known, and staging then would walk every junction: refused.
    const listed = await this.tryGit(worktree, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']);
    if (!listed.ok) throw new Error(`git could not list what the worktree holds: ${firstLine(listed.stderr.trim() || `exit ${listed.code}`)}`);
    const isLink = new Map<string, boolean>();
    const linkAt = (rel: string): boolean => {
      let link = isLink.get(rel);
      if (link === undefined) {
        try { link = fs.lstatSync(path.join(worktree, rel)).isSymbolicLink(); } catch { link = false; }
        isLink.set(rel, link);
      }
      return link;
    };
    const found = new Set<string>();
    for (const entry of listed.stdout.split('\0')) {
      const parts = entry.slice(3).split('/');
      for (let depth = 1; depth < parts.length; depth++) {
        const dir = parts.slice(0, depth).join('/');
        if (linkAt(dir)) {
          found.add(dir);
          break;
        }
      }
    }
    return [...found];
  }

  /** A message Ordewell writes, with the trailer if the user's setting says so right now. */
  private message(kind: LandingCommit, from: LandingSubject): string {
    return landingMessage(kind, from, this.deps.plannedWith?.() ?? false);
  }

  private integrationDir(run: IsolationRun, repo: IsolationRepo): string {
    return path.join(this.runRoot(run), INTEGRATION_DIR, repo.path);
  }

  private async ensureIntegrationWorktree(run: IsolationRun, repo: IsolationRepo): Promise<string> {
    return this.admin(stateRootOf(run), async () => {
      const dir = this.integrationDir(run, repo);
      if (fs.existsSync(path.join(dir, '.git'))) return dir;
      await this.tryGit(repo.root, ['worktree', 'prune']);
      ensureStateDirIgnored(stateRootOf(run));
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      await this.git(repo.root, ['worktree', 'add', '-q', dir, repo.integrationBranch]);
      return dir;
    });
  }

  /**
   * Stops at the first repo whose worktree is refused, and returns it: later repos are not cleaned past a link left unaccounted for.
   * `busyRefuses`: a worktree Windows holds open is refused too, for a caller whose run record is about to go, which was the only
   * pointer a later cleanup had to it.
   */
  private async removeIntegrationWorktrees(run: IsolationRun, opts: { busyRefuses?: boolean } = {}): Promise<RefusedRemoval | null> {
    for (const repo of run.repos) {
      const dir = this.integrationDir(run, repo);
      const reason = await this.removeWorktreeDir(run, repo, dir, []);
      if (typeof reason === 'string') return { worktree: dir, reason };
      if (reason === false && opts.busyRefuses) return { worktree: dir, reason: HELD_OPEN, busy: true };
    }
    return null;
  }

  /**
   * A task's worktrees and branch go, and with `dropRecord` its record — but
   * never work that has not landed: that is kept on a branch first
   * ({@link preserve}), and a task whose work cannot be kept in every repo
   * loses nothing, record included. `preserve: false` is only for what a
   * failed `prepare` made a moment ago, which holds no work yet. A read-only
   * task's holds none either (ADR-0046), and keeping it would mean running
   * git, as the user, in a worktree its sealed commands wrote, `.git` file
   * and all.
   */
  private async removeTask(run: IsolationRun, record: IsolationTaskRecord, opts: { dropRecord: boolean; preserve?: boolean; intent?: PrepareIntent; busyRefuses?: boolean }): Promise<IsolationRemoval> {
    const task = { taskId: record.taskId, order: record.order, title: record.title };
    const removal = noRemoval();
    for (const repo of opts.preserve === false || record.readOnly ? [] : run.repos) {
      const entry = record.repos[repo.path];
      const target: RemovalTarget = { worktree: entry?.worktree, linked: entry?.linked ?? [], branch: record.branch, name: path.basename(record.workspace), title: record.title, commit: record.commit, changeTask: checkedOutWithFilters(record) };
      // Its work was kept when Windows first held it, and what a partial delete left is no worktree git can read: only its removal is left.
      if (entry && fs.existsSync(entry.worktree) && !hasGitEntry(entry.worktree) && this.isDeferred(run, entry.worktree)) continue;
      try {
        const kept = await this.preserve(run, repo, target, opts.intent);
        if (kept) removal.preserved.push({ task, ...kept });
        // A worktree moved off its task branch leaves the branch's own commits, which `branch -D` below would otherwise lose.
        if (entry && fs.existsSync(entry.worktree)) {
          const own = await this.preserve(run, repo, { ...target, worktree: undefined }, opts.intent, kept ? [kept.commit] : []);
          if (own && own.commit !== kept?.commit) removal.preserved.push({ task, ...own });
        }
      } catch (err) {
        removal.refused.push({ task, worktree: entry?.worktree ?? record.workspace, reason: firstLine(err instanceof Error ? err.message : String(err)) });
        return removal;
      }
    }
    // A Continue takes them over with the work; any other end of the record is the last that knows of them.
    if (opts.intent !== 'restore') {
      for (const kept of await this.settleContinued(run, record)) {
        if (!removal.preserved.some((p) => p.repo === kept.repo && p.branch === kept.branch)) removal.preserved.push(kept);
      }
    }
    let deferred = false;
    for (const repo of run.repos) {
      const entry = record.repos[repo.path];
      const left = entry ? await this.removeWorktreeDir(run, repo, entry.worktree, entry.linked) : null;
      if (typeof left === 'string' && entry) {
        // Nothing of the repos after it is touched: a refusal stops the removal where it is.
        removal.refused.push({ task, worktree: entry.worktree, reason: left });
        return removal;
      }
      if (left === false) deferred = true;
      // The branch holds what the worktree may still hold, so it goes once removal is not refused.
      if (this.ownsBranch(run, record.branch)) await this.tryGit(repo.root, ['branch', '-D', record.branch]);
    }
    const left = deferred
      ? this.clearWorkspaceLinks(run, record.workspace).refusal
      : await this.removeTaskWorkspace(run, record.workspace);
    if (typeof left === 'string') {
      removal.refused.push({ task, worktree: record.workspace, reason: left });
      return removal;
    }
    if (left === false) deferred = true;
    if (deferred) this.markDeferred(run, record.workspace);
    else this.clearDeferred(run, record.workspace);
    // The record stays as the pointer to what Windows still holds: the caller's run is about to go, and with it any later cleanup.
    if (deferred && opts.busyRefuses) {
      removal.refused.push({ task, worktree: record.workspace, reason: HELD_OPEN, busy: true });
      return removal;
    }
    if (opts.dropRecord) delete run.tasks[record.taskId];
    return removal;
  }

  /**
   * Let go of the branches a Continue kept the task's work on (ADR-0018): one
   * goes only where git shows that its tip, as it is now, is in what the run
   * landed, so a commit made on it since keeps it, and so does a git that cannot
   * say. `branch -D` refuses one that is checked out, whose work has landed all
   * the same. Returns those with work that did not land and nobody told of.
   */
  private async settleContinued(run: IsolationRun, record: IsolationTaskRecord): Promise<PreservedWork[]> {
    const unlanded: PreservedWork[] = [];
    for (const { told, ...kept } of record.continuedFrom ?? []) {
      const repo = run.repos.find(({ path: at }) => at === kept.repo);
      // The record is a file anyone can edit: no branch but one of this run's own is read or deleted by it.
      if (!repo || !kept.branch.startsWith(`${PRESERVED_BRANCHES}/${run.id}/`)) continue;
      const tip = await this.tryGit(repo.root, ['rev-parse', '--verify', '-q', `refs/heads/${kept.branch}`]);
      // Gone already: whoever deleted it knew of it.
      if (!tip.ok && tip.code === 1) continue;
      const commit = tip.ok ? tip.stdout.trim() : kept.commit;
      if (tip.ok && (await this.isAncestor(repo.root, commit, `refs/heads/${repo.integrationBranch}`)) === 'yes') await this.tryGit(repo.root, ['branch', '-D', kept.branch]);
      else if (!told) unlanded.push({ ...kept, task: { taskId: record.taskId, order: record.order, title: record.title }, commit });
    }
    delete record.continuedFrom;
    return unlanded;
  }

  /**
   * Keep what one repo's share of a worktree holds that has not landed, before
   * it is removed: edits never committed go into a rescue commit on whatever
   * the worktree has checked out, and that tip gets a branch of its own under
   * `ordewell-preserved/<run-id>/`. With no worktree left, it is the task
   * branch's tip that is kept. Null when there is nothing to keep — the tip is
   * on the integration branch, or, outside a restore, in what the user has
   * checked out, or merges into it as no change, or is in one of `keptIn`, tips
   * already kept. Throws when there is work git cannot keep, and the caller
   * then removes nothing.
   */
  private async preserve(run: IsolationRun, repo: IsolationRepo, target: RemovalTarget, intent: PrepareIntent = 'fresh', keptIn: string[] = []): Promise<Omit<PreservedWork, 'task'> | null> {
    const tip = await this.tipToKeep(run, repo, target);
    if (tip === null) return null;
    // A restore starts from integration, even if the user's HEAD already contains this tip.
    for (const into of [...(intent === 'restore' ? [repo.integrationBranch] : [repo.integrationBranch, 'HEAD']), ...keptIn]) {
      if ((await this.isAncestor(repo.root, tip, into)) === 'yes') return null;
    }
    // Squash-merged, or cherry-picked: HEAD holds what it changed, under other commits.
    if (intent !== 'restore' && (await this.mergesAsNothing(repo, tip))) return null;
    return { repo: repo.path, branch: await this.preservedBranch(run, repo, target.name, tip), commit: tip };
  }

  private async tipToKeep(run: IsolationRun, repo: IsolationRepo, target: RemovalTarget): Promise<string | null> {
    const { worktree } = target;
    // Before git runs there: a task can put a link where its worktree was, and status, add and commit would then act on whatever it leads to.
    if (worktree && (isLink(worktree) || this.strayRefusal(run, worktree))) throw new Error('its worktree path is a link, or leads out of the run');
    if (worktree && fs.existsSync(worktree)) {
      // Asked outside a worktree, git would answer for the repository around it.
      if (!hasGitEntry(worktree)) throw new Error('it is not a git worktree any more');
      if (await this.worktreeHasChanges({ worktree, linked: target.linked }, await this.prefixOf(repo), target.changeTask === true)) {
        await this.commitWorktree(repo, { worktree, linked: target.linked }, this.message('rescue', target), { rescue: true });
      }
      return (await this.git(worktree, ['rev-parse', '--verify', 'HEAD'])).trim();
    }
    if (target.branch === null) return null;
    const branch = await this.tryGit(repo.root, ['rev-parse', '--verify', '-q', `refs/heads/${target.branch}`]);
    if (!branch.ok && branch.code !== 1) throw new Error(`git could not read branch ${target.branch}`);
    return branch.ok ? branch.stdout.trim() : null;
  }

  /** A new branch at `tip` named for the task; never one that already holds something else. */
  private async preservedBranch(run: IsolationRun, repo: IsolationRepo, name: string, tip: string): Promise<string> {
    const base = `${PRESERVED_BRANCHES}/${run.id}/${name}`;
    for (let n = 1; n < 100; n++) {
      const branch = n === 1 ? base : `${base}-${n}`;
      const existing = await this.tryGit(repo.root, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]);
      if (existing.ok && existing.stdout.trim() === tip) return branch;
      if (existing.ok) continue;
      await this.git(repo.root, ['branch', '--no-track', branch, tip]);
      return branch;
    }
    throw new Error(`no free branch name under ${base}`);
  }

  /**
   * What is left of a task workspace once its worktrees are gone: the shared
   * links and the directories that held deeper repos. Links are unlinked
   * first, so removing the rest can never walk into the real workspace; a link
   * that stays leaves the directory in place, and the reason is returned.
   */
  private clearWorkspaceLinks(run: IsolationRun, dir: string): { done: boolean; refusal: string | null } {
    if (!isInside(this.runRoot(run), dir) || (!isLink(dir) && !fs.existsSync(dir))) return { done: true, refusal: null };
    const outside = this.outsideRun(run, dir);
    if (outside) return { done: true, refusal: outside };
    // Before anything walks it: a link on the way to `dir` leads the walk, and the removal, out of the run.
    const stray = this.strayRefusal(run, dir);
    if (stray) return { done: true, refusal: stray };
    const stuck: string[] = [];
    // A task can replace its workspace with a link: only the link goes, never a walk through it into what it leads to.
    if (isLink(dir)) {
      this.unlinkIfLink(dir, stuck);
      return { done: true, refusal: this.linkRefusal(run, dir, stuck) };
    }
    this.unlinkLinksUnder(dir, stuck);
    const refusal = this.linkRefusal(run, dir, stuck);
    return { done: refusal !== null, refusal };
  }

  private async removeTaskWorkspace(run: IsolationRun, dir: string): Promise<DirRemoval> {
    const { done, refusal } = this.clearWorkspaceLinks(run, dir);
    if (done) return refusal;
    clearImmutableFlags(this.platform, dir);
    return this.removeDir(run, dir);
  }

  /**
   * Why `dir` must not be removed: a link in it is still there, or cannot be
   * told from a folder. Git for Windows and `rm` walk a junction into what it
   * leads to and empty it, so a removal never goes on past one. Null when
   * none is left or `dir` is gone. A `dir` that does not lead where its name
   * says is refused on every platform. Only Windows walks the tree for links:
   * elsewhere git never follows one inside a worktree, so the ones that would
   * not unlink are all there is to report.
   */
  private linkRefusal(run: IsolationRun, dir: string, stuck: string[]): string | null {
    const left = new Set(stuck);
    if (this.strayRefusal(run, dir)) left.add(dir);
    else if (this.platform === 'win32' && fs.existsSync(dir)) for (const link of this.linksUnder(dir)) left.add(link);
    if (left.size === 0) return null;
    const shown = [...left].slice(0, 3).join(', ');
    return `a link in the way was not removed, and removing the worktree would follow it into what it leads to (${shown}${left.size > 3 ? `, and ${left.size - 3} more` : ''})`;
  }

  /**
   * Why `dir` must not be walked or removed: a link on the way to it, from the
   * run's directories, leads elsewhere. A task can move the folder above its
   * worktree and put a link in its place, so the name stays inside the run and
   * the removal would delete what the user keeps beyond it. A link at `dir`
   * itself is judged by the folder it stands in, since only the link goes.
   * Null when `dir` is gone or leads where its name says.
   */
  private strayRefusal(run: IsolationRun, dir: string): string | null {
    let at = dir;
    try {
      if (fs.lstatSync(dir).isSymbolicLink()) at = path.dirname(dir);
    } catch { return null; }
    if (resolvesAsNamed(this.runRoot(run), at)) return null;
    return `${dir} does not lead where its name says, a link on the way to it leaves the run's directories, and removing it would follow that link`;
  }

  /** Every link under `dir`, entering none; a folder the walk cannot read is reported as if it were one. */
  private linksUnder(dir: string): string[] {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? [] : [dir];
    }
    const found: string[] = [];
    for (const entry of entries) {
      const target = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        // A OneDrive placeholder is listed as a link and is a folder; lstat says which.
        if (isLink(target)) found.push(target);
        else if (fs.existsSync(target)) found.push(...this.linksUnder(target));
      } else if (entry.isDirectory()) found.push(...this.linksUnder(target));
    }
    return found;
  }

  private markDeferred(run: IsolationRun, dir: string): void {
    const resolved = path.resolve(dir);
    const list = run.deferredRemovals ?? (run.deferredRemovals = []);
    if (!list.some((p) => path.resolve(p) === resolved)) list.push(resolved);
  }

  private clearDeferred(run: IsolationRun, dir: string): void {
    if (!run.deferredRemovals) return;
    const resolved = path.resolve(dir);
    const next = run.deferredRemovals.filter((p) => path.resolve(p) !== resolved);
    if (next.length > 0) run.deferredRemovals = next;
    else delete run.deferredRemovals;
  }

  private isDeferred(run: IsolationRun, dir: string): boolean {
    const resolved = path.resolve(dir);
    return this.ownDeferred(run).some((p) => {
      const target = path.resolve(p);
      return resolved === target || isInside(target, resolved);
    });
  }

  /** The deferred removals inside the run's own folder: an entry the record names anywhere else is no removal of the run's. */
  private ownDeferred(run: IsolationRun): string[] {
    const root = this.runRoot(run);
    return (run.deferredRemovals ?? []).filter((p) => typeof p === 'string' && isInside(root, path.resolve(p)));
  }

  /**
   * Windows removes no directory a process works in, and a runner stopped
   * there a moment ago may still be going: taskkill ends it from another
   * process. So there the removal waits for it, a while, before it gives up;
   * a directory still held after retries is left for a later cleanup rather
   * than failing the task.
   */
  private async removeDir(run: IsolationRun, dir: string): Promise<DirRemoval> {
    const outside = this.outsideRun(run, dir);
    if (outside) return outside;
    try {
      if (this.platform === 'win32') {
        await (this.rmImpl ?? fs.promises.rm)(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } else if (this.rmImpl) {
        await this.rmImpl(dir, { recursive: true, force: true });
      } else {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      return null;
    } catch (err) {
      if (!isWindowsBusyError(err, this.platform)) throw err;
      this.warn(`Could not remove worktree directory ${dir} (${firstLine(err instanceof Error ? err.message : String(err))}), so it is left for a later cleanup.`);
      return false;
    }
  }

  /** Unlinks every link under `dir`, entering none. Those that would not go are added to `stuck`. */
  private unlinkLinksUnder(dir: string, stuck: string[]): void {
    // A link at the root is no folder to walk: readdir would follow it out of the run.
    if (isLink(dir)) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) this.unlinkLinksUnder(target, stuck);
      else if (entry.isSymbolicLink()) {
        // Windows lists every reparse point as a link, a OneDrive placeholder
        // folder among them; lstat says which are, and a folder is walked.
        let stat: fs.Stats | undefined;
        try { stat = fs.lstatSync(target); } catch { /* gone */ }
        if (stat?.isSymbolicLink()) this.unlinkIfLink(target, stuck);
        else if (stat?.isDirectory()) this.unlinkLinksUnder(target, stuck);
      }
    }
  }

  /**
   * Task workspaces and branches under this run that no record accounts for —
   * what a crash or a lost save leaves. No record says what was linked in, so
   * whatever a workspace still has linked is left out of what counts as work.
   */
  private async removeUnowned(run: IsolationRun): Promise<IsolationRemoval> {
    const removal = noRemoval();
    const keep = async (repo: IsolationRepo, target: RemovalTarget, worktree: string): Promise<boolean> => {
      try {
        const kept = await this.preserve(run, repo, target);
        // A leftover workspace's branch is left over too, and is kept at the same tip.
        if (kept && !removal.preserved.some((p) => p.repo === kept.repo && p.branch === kept.branch)) removal.preserved.push(kept);
        return true;
      } catch (err) {
        removal.refused.push({ worktree, reason: firstLine(err instanceof Error ? err.message : String(err)) });
        return false;
      }
    };
    const owned = new Set(Object.values(run.tasks).map((r) => path.resolve(r.workspace)));
    const root = this.runRoot(run);
    if (fs.existsSync(root)) {
      for (const entry of fs.readdirSync(root)) {
        const dir = path.join(root, entry);
        if (entry === INTEGRATION_DIR || isSnapshotsEntry(entry) || owned.has(path.resolve(dir))) continue;
        // Already preserved or discarded before a Windows busy error interrupted deletion (possibly leaving no `.git`).
        const alreadyDeferred = this.isDeferred(run, dir);
        if (!alreadyDeferred) {
          let kept = true;
          for (const repo of run.repos) {
            const worktree = path.join(dir, repo.path);
            // A link here leads to the run's snapshot of a repo the task did not declare, which holds none of its work.
            if (isLink(worktree)) continue;
            const linked = leftoverLinks(path.join(worktree, await this.prefixOf(repo)));
            // Failing closed at once: git runs in no later repo's worktree of this workspace, nor in any later workspace.
            if (!(await keep(repo, { worktree, linked, branch: null, name: entry, title: entry }, worktree))) {
              kept = false;
              break;
            }
          }
          // Work that could not be kept ends the cleanup, so no later workspace or branch goes either.
          if (!kept) return removal;
        }
        let stuck: string | null = null;
        let deferred = false;
        for (const repo of run.repos) {
          const res = await this.removeWorktreeDir(run, repo, path.join(dir, repo.path), []);
          if (typeof res === 'string') {
            stuck = res;
            break;
          }
          if (res === false) deferred = true;
        }
        if (!stuck) {
          const res = deferred
            ? this.clearWorkspaceLinks(run, dir).refusal
            : await this.removeTaskWorkspace(run, dir);
          if (typeof res === 'string') stuck = res;
          else if (res === false) deferred = true;
        }
        if (deferred) this.markDeferred(run, dir);
        // Failing closed: one refusal ends the cleanup, so no later workspace or branch goes while a link is unaccounted for.
        if (stuck) {
          removal.refused.push({ worktree: dir, reason: stuck });
          return removal;
        }
        if (!deferred) this.clearDeferred(run, dir);
      }
    }
    if (run.deferredRemovals) {
      run.deferredRemovals = this.ownDeferred(run).filter((p) => fs.existsSync(p) || isLink(p));
      if (run.deferredRemovals.length === 0) delete run.deferredRemovals;
    }
    const taskBranches = Object.values(run.tasks).map((r) => r.branch);
    for (const repo of run.repos) {
      const ownedBranches = new Set([repo.integrationBranch, ...taskBranches]);
      const listed = await this.tryGit(repo.root, ['branch', '--list', `ordewell/${run.id}/*`, '--format=%(refname:short)']);
      for (const branch of listed.stdout.split('\n').map((b) => b.trim()).filter(Boolean)) {
        if (ownedBranches.has(branch)) continue;
        const name = branch.slice(branch.lastIndexOf('/') + 1);
        if (!(await keep(repo, { linked: [], branch, name, title: name }, branch))) return removal;
        await this.tryGit(repo.root, ['branch', '-D', branch]);
      }
    }
    return removal;
  }

  /**
   * Removes the worktree at `dir`, unless a link in it would not go: git would
   * walk it, so then nothing is removed and the reason is returned (`null` when
   * removed, `false` when directory removal is deferred on a Windows busy error).
   */
  private async removeWorktreeDir(run: IsolationRun, repo: IsolationRepo, dir: string, linked: string[]): Promise<DirRemoval> {
    // Before anything is unlinked, walked or handed to git: a record can name any path.
    const outside = this.outsideRun(run, dir);
    if (outside) return outside;
    // Before any unlinking or walking, on every platform: a link above `dir` leads them out of the run.
    const stray = this.strayRefusal(run, dir);
    if (stray) return stray;
    // A link is no worktree: the way to the run's snapshot of a repo the task did not declare, which goes only with the run.
    if (isLink(dir)) {
      const unlinked: string[] = [];
      this.unlinkIfLink(dir, unlinked);
      await this.tryGit(repo.root, ['worktree', 'prune']);
      return this.linkRefusal(run, dir, unlinked);
    }
    const stuck: string[] = [];
    // Links first, so no removal path can ever walk through one into the main
    // worktree's node_modules. A mirrored install is a real directory of links;
    // it is found again from the workspace's manifests when no record names it. Only
    // where the way to it is still the run's own directories: a link a task
    // put in place of one would lead the unlinking into a directory of the
    // user's. They were made where the workspace sits in the worktree, below
    // its top for a workspace in a folder of the repository: Git for Windows
    // removes a junction by walking into it, so one missed empties the
    // user's own folder.
    // Not prefixOf, which throws: a repository git no longer reads still has its worktree removed.
    const prefix = (await this.tryGit(repo.root, ['rev-parse', '--show-prefix'])).stdout.trim();
    for (const base of new Set([dir, path.join(dir, prefix)])) {
      for (const name of new Set([...linked, ...installDirs(base)])) {
        const target = path.join(base, name);
        if (!resolvesAsNamed(this.runRoot(run), path.dirname(target))) continue;
        this.unlinkIfLink(target, stuck);
        this.unlinkLinksUnder(target, stuck);
      }
      for (const name of resolvesAsNamed(this.runRoot(run), base) ? fs.readdirSync(base) : []) {
        if (LINKED_ARTIFACTS.has(name) || isEnvFile(name)) this.unlinkIfLink(path.join(base, name), stuck);
      }
    }
    // On Windows every link goes, not only the ones the bootstrap made: a task
    // can leave a junction anywhere in its worktree, and git would empty what it
    // leads to. The walk enters no link, so it reaches nothing of the user's.
    if (this.platform === 'win32' && resolvesAsNamed(this.runRoot(run), dir)) this.unlinkLinksUnder(dir, stuck);
    // Failing closed: with a link left, git would empty what it leads to.
    const refusal = this.linkRefusal(run, dir, stuck);
    if (refusal) return refusal;
    await this.tryGit(repo.root, ['worktree', 'remove', '--force', dir]);
    let removed: DirRemoval = null;
    if (fs.existsSync(dir) && isInside(this.runRoot(run), dir)) {
      clearImmutableFlags(this.platform, dir);
      removed = await this.removeDir(run, dir);
    }
    await this.tryGit(repo.root, ['worktree', 'prune']);
    // A deeper repo's worktree leaves the directories above it behind.
    for (let parent = path.dirname(dir); isInside(this.runRoot(run), parent); parent = path.dirname(parent)) this.removeIfEmpty(parent);
    return removed;
  }

  /** A link that is still there afterwards, or that would not unlink, is added to `stuck`. */
  private unlinkIfLink(target: string, stuck: string[]): void {
    if (!isLink(target)) return;
    try { this.unlink(target); } catch { /* the check below names it */ }
    if (isLink(target)) stuck.push(target);
  }

  private removeIfEmpty(dir: string): void {
    try { fs.rmdirSync(dir); } catch { /* not empty, or already gone */ }
  }

  /** Under the state root, so a child's worktrees sit beside its parent's run and no prune of the parent's worktree reaches them (ADR-0055 D11). */
  private runRoot(run: IsolationRun): string {
    return runRootFor(stateRootOf(run), run.id);
  }

  /**
   * Why `target` must not be removed, unlinked or handed to git to remove: it
   * is not strictly inside the state root's worktrees folder as the file
   * system resolves them, or that folder leads out of the state root. A
   * record is a file anyone can edit, so this is asked last, before each
   * removal, whatever was checked before. Null when it is the run's to remove.
   */
  private outsideRun(run: IsolationRun, target: string): string | null {
    let root: string;
    try { root = this.runRoot(run); } catch (err) { return firstLine(err instanceof Error ? err.message : String(err)); }
    // Nothing there, nothing to remove: a path under a link the cleanup is about to unlink is one.
    if (!isLink(target) && !fs.existsSync(target)) return null;
    if (removableUnder(stateRootOf(run), target) && (path.resolve(target) === root || isInside(root, path.resolve(target)))) return null;
    return `${target} is not inside the run's own folder under ${worktreesDirOf(stateRootOf(run))}, so it was left as it is`;
  }

  /**
   * Why nothing of `run` is to be pruned, discarded or freed: its record does
   * not hold together ({@link runRecordFault}). Asked before git runs or any
   * lock is taken under the state root it names. Null when it does.
   */
  private recordRefusal(run: IsolationRun): RefusedRemoval | null {
    const fault = runRecordFault(run);
    if (!fault) return null;
    this.warn(refusedRunLine(run.id, fault));
    return { worktree: typeof run.workspaceRoot === 'string' ? run.workspaceRoot : '', reason: `the run's record is not one this workspace made: ${fault}` };
  }

  /** Whether `branch` is one of the run's own, the only branches a record may have deleted. */
  private ownsBranch(run: IsolationRun, branch: string): boolean {
    return typeof branch === 'string' && branch.startsWith(`ordewell/${run.id}/`) && !branch.includes('..');
  }

  private namesFor(run: IsolationRun, task: Task): { branch: string; dir: string } {
    const slug = sanitizeSlug(task.title).slice(0, 40).replace(/-+$/, '') || 'task';
    let name = `${task.order}-${slug}`;
    const clash = Object.values(run.tasks).some((r) => r.taskId !== task.id && r.branch === `ordewell/${run.id}/${name}`);
    if (clash) name = `${name}-${sanitizeSlug(task.id) || 'x'}`;
    return { branch: `ordewell/${run.id}/${name}`, dir: path.join(this.runRoot(run), name) };
  }

  /** The paths staged in `cwd`, as git names them; null when git cannot tell. */
  private async stagedPaths(cwd: string): Promise<string[] | null> {
    const listed = await this.tryGit(cwd, ['diff', '--cached', '--name-only', '-z']);
    const paths = listed.ok ? listed.stdout.split('\0').filter(Boolean) : [];
    return paths.length > 0 ? paths : null;
  }

  private async unmergedPaths(cwd: string): Promise<string[]> {
    const listed = await this.tryGit(cwd, ['diff', '--name-only', '-z', '--diff-filter=U']);
    return [...new Set(listed.stdout.split('\0').filter(Boolean))];
  }

  private async mergeInProgress(cwd: string): Promise<boolean> {
    if ((await this.tryGit(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).ok) return true;
    return (await this.tryGit(cwd, ['ls-files', '-u'])).stdout.trim() !== '';
  }

  /** Whether another git process holds the repo's index lock now. */
  private async indexLocked(cwd: string): Promise<boolean> {
    const found = await this.tryGit(cwd, ['rev-parse', '--git-path', 'index.lock']);
    return found.ok && fs.existsSync(path.resolve(cwd, found.stdout.trim()));
  }

  /** A rebase leaves HEAD detached, so it is told from a checkout the user detached on purpose. */
  private async rebaseInProgress(cwd: string): Promise<boolean> {
    for (const dir of ['rebase-merge', 'rebase-apply']) {
      const found = await this.tryGit(cwd, ['rev-parse', '--git-path', dir]);
      if (found.ok && fs.existsSync(path.resolve(cwd, found.stdout.trim()))) return true;
    }
    return false;
  }

  private async abortMerge(cwd: string): Promise<void> {
    if (!(await this.tryGit(cwd, ['merge', '--abort'])).ok) await this.tryGit(cwd, ['reset', '--hard']);
  }

  private inTurn<T>(fn: () => Promise<T>): Promise<T> {
    return this.locks.inTurn(fn);
  }

  private admin<T>(stateRoot: string, fn: () => Promise<T>): Promise<T> {
    return this.locks.admin(stateRoot, fn);
  }

  private tryGit(cwd: string | undefined, args: string[]): Promise<GitResult> {
    return tryGit(this.gitInvoker, cwd, args);
  }

  private isAncestor(cwd: string, ancestor: string, descendant: string): Promise<Ancestry> {
    return isAncestor(this.gitInvoker, cwd, ancestor, descendant);
  }

  private git(cwd: string, args: string[]): Promise<string> {
    return git(this.gitInvoker, cwd, args);
  }
}

/** Whether a folder holds nothing but dot names. Read an entry at a time, since a full one answers at its first file. */
async function isEmptyFolder(dir: string): Promise<boolean> {
  try {
    for await (const entry of await fs.promises.opendir(dir)) {
      if (!entry.name.startsWith('.')) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|html?|s?css|py|ipynb|rb|php|go|rs|java|kts?|scala|clj|swift|mm?|cc?|cpp|cxx|hh?|hpp|cs|fs|vb|dart|exs?|erl|hs|ml|lua|r|jl|pl|sh|bash|zsh|ps1|sql|tf|sol|zig|nim)$/i;
const FETCHED = new Set(['node_modules', 'vendor', 'venv', 'target', 'dist', 'build', '__pycache__']);
const CODE_LOOK_ENTRIES = 3000;

/**
 * Whether a source file lies in `root`: the top first, then folder by folder,
 * up to a number of entries that keeps the first screen quick. The home folder,
 * or one that holds it, is read at its top alone: macOS asks the person about
 * Documents, Photos and other apps' data as each is opened.
 */
async function holdsCode(root: string): Promise<boolean> {
  const fromHome = path.relative(realDir(root), realDir(os.homedir()));
  const holdsHome = fromHome.split(path.sep)[0] !== '..' && !path.isAbsolute(fromHome);
  const folders = [root];
  let left = CODE_LOOK_ENTRIES;
  for (let dir = folders.shift(); dir !== undefined; dir = folders.shift()) {
    try {
      for await (const entry of await fs.promises.opendir(dir)) {
        if (left-- <= 0) return false;
        if (entry.isFile() && SOURCE_FILE.test(entry.name)) return true;
        if (!holdsHome && entry.isDirectory() && !entry.name.startsWith('.') && !FETCHED.has(entry.name)) folders.push(path.join(dir, entry.name));
      }
    } catch { /* A folder that cannot be read shows no code. */ }
  }
  return false;
}

/** The preview alone, for a surface that shows isolation without ever running it. */
export function createIsolationPreview(deps: Pick<WorktreeIsolationDeps, 'config' | 'execFileImpl' | 'resolvePath'>): IIsolationPreview {
  return new GitWorktreeIsolation(deps);
}

export function createWorktreeIsolation(deps: WorktreeIsolationDeps): IWorktreeIsolation {
  return new GitWorktreeIsolation(deps);
}
