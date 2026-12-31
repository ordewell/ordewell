import * as fs from 'fs';
import * as path from 'path';
import { ensureStateDirIgnored, STATE_DIR } from '../utils/fsHelpers';
import { diffWithoutRecord, landingsKept, TASK_DIFF_NO_RECORD, TASK_DIFF_NO_RUN, TASK_DIFF_SHARED, taskDiffUnavailable, type TaskDiffRead, type TaskDiffResult } from './taskDiffRead';
import type { Task } from '../models/Task';
import { totalChange, type HandoffChange, type HandoffCommit } from '../models/Handoff';
import type { IConfig } from '../interfaces/IConfig';
import type { INotification } from '../interfaces/INotification';
import type {
  IsolationHandoff,
  IsolationInactiveReason,
  IsolationMergeBlock,
  IsolationMergeResult,
  IsolationOutcome,
  IsolationRemoval,
  IsolationRevertResult,
  IsolationRun,
  IsolationTaskRecord,
  IsolationTaskRef,
  BranchConflict,
  BranchRepair,
  IsolationTaskStatus,
  IsolationView,
  IWorktreeIsolation,
  LandedWork,
  PlanIsolation,
  PreparedTask,
  PrepareIntent,
  PreservedWork,
  PreviousWork,
  RepairEvidence,
  RepoGroupLayout,
  RevertWatch,
  SetupFailure,
  TakeInWatch,
  TaskIsolation,
  TookIn,
  TreeSnapshot,
  UncommittedOverlap,
} from '../interfaces/IWorktreeIsolation';
import { discardChildRun } from './childRuns';
import { refusedRunLine, savedRunFault } from './savedRunCheck';
import { describeMergeResult, mergeWording, repairedLanded, repairedNotice, type MergeWording } from './mergeResultNotice';
import type { ChildSessionPlace } from '../utils/sessionStore';
import { quotedList } from '../utils/quotedList';
import { gitConfigNotice, type GitConfigChange } from './gitConfigWatch';
import { changedReposOf, handoffOf, layoutOf, PrepareFailedError, SELF_REPO, taskIsolationsOf } from './isolationRecord';
import { branchRepairOf, hasLedgeredLanding, hasReverted, keepLandedOn, landedTaskOf, landedWork, landingsOf, revertReach } from './LandingLedger';
import type { LandingSubject } from './landingMessage';
import { revertScope, type RevertScope, type RevertScopeInput } from './taskRevert';
import { handoffBranchName } from './mergeWording';
import { declaredWrites, type IsolatedExecution } from './plannerModes';
import { PlanEditError } from './PlanEditError';
import { SessionHeldError } from './sessionLease';
import { hasGitEntry, workspaceRepoGroup } from './repoGroup';
import { InstallWatch } from './sharedInstall';
import { truthy } from './FirstRunFeedback';
import type { SkillLayout } from './taskSkills';

export type IsolationNoticeLevel = 'info' | 'warn' | 'error';

/**
 * How an attempt that may run in a worktree gets one: fresh, the kept one for
 * a repair, restoring the previous attempt's work, or fresh and thrown away
 * whatever it changes, for a read-only task (ADR-0046).
 */
export type AttemptIntent = 'fresh' | 'repair' | 'readOnly' | PrepareIntent;

/** The run whose isolation choice an attempt was claimed under (ADR-0059 L1). */
export interface IsolationDecision {
  readonly epoch: number;
  readonly mode: 'isolated' | 'shared';
}

/**
 * How a start's activation ended. `closed` is the run it would have opened
 * settling and closing first, where `interrupted` is a stop or a plan load:
 * what closed the run (a revert, a skip) may have changed the task, so its
 * start says how rather than only that it stopped.
 */
export type IsolationStart = IsolationDecision | IsolationRefused | 'blocked' | 'interrupted' | 'closed';

/**
 * An isolated run git could not commit in, refused before it claims anything:
 * landing commits each task's work, so a run started anyway would do it all
 * and keep none of it. Nothing is decided, so the next start asks again.
 */
export interface IsolationRefused {
  readonly refused: string;
  /** The same for a person who has just read `refused` as a notice. */
  readonly brief: string;
}

export function isRefused(start: IsolationStart | 'checkout'): start is IsolationRefused {
  return typeof start === 'object' && 'refused' in start;
}

/** How the user lets a start a dirty tree turned away go on: each for this run only, and for its whole group. */
export type BlockedRunAnswer = 'last-commit' | 'shared';

const DECISION_CLOSED = 'The isolation decision changed or closed before this attempt could start.';

/**
 * What adopting a persisted run found: nothing to change, landed work git
 * shows the user has merged since or a record another session made, which is
 * not taken over, or a settled run that had nothing left to hand over and was
 * cleared up.
 */
export type AdoptOutcome = 'unchanged' | 'changed' | 'cleared';

export interface AttemptWorkspace {
  cwd: string;
  worktree: boolean;
  /** The task workspace holding the attempt's worktrees, which `cwd` is in; set with `worktree` when it was prepared. */
  workspace?: string;
  /** Set for a `restore` in a worktree; absent in the checkout, where the previous attempt's edits remain. */
  previousWork?: PreviousWork;
}

/**
 * What a task's landing left to resolve, as its repair, its resolver and the
 * words about it ask (ADR-0013, ADR-0015). Read whatever the record's status:
 * a repair reads it once `reopen` has recorded the tips it must bring in.
 */
export interface TaskConflict {
  /** The task's branch: what a repair or a resolver merges. */
  branch: string;
  /** What the merge commit of a repair or a resolver is written from. */
  subject: LandingSubject;
  /** The repos the task's work changed. */
  changedRepos: string[];
  /** The repos whose integration tips a repair brings in. */
  repairRepos: string[];
  conflictRepo?: string;
  conflictFiles?: string[];
}

/** One repo of a task's isolated work: where its worktree is and the branches it is between. */
export interface TaskRepo {
  path: string;
  root: string;
  baseRef: string;
  worktree: string;
  branch: string;
  integrationBranch: string;
  /** What Ordewell linked into the worktree from the checkout, relative to the task's working directory. */
  linked: readonly string[];
}

/** A task the run holds a record for, and the worktrees that record names. */
export interface RecordedTask {
  taskId: string;
  status: IsolationTaskStatus;
  worktrees: string[];
}

/**
 * What the controller reports. It never schedules or emits on its own: the
 * orchestrator turns these into observer events and decides what runs next.
 */
export interface IsolationRunListener {
  /**
   * The run record changed and should be persisted with the plan. `detached`
   * is set instead when the record that changed is no longer the plan's own —
   * a release that outlived the plan load that replaced its run — and belongs
   * to the session that was left.
   */
  changed(detached?: IsolationRun): void;
  /** A run did not start: `repos` of the group have tracked changes. */
  blocked(repos: string[]): void;
  /** An isolated run closed and handed its integration branches over. */
  handoff(handoff: IsolationHandoff): void;
  /** The run was cleared up and forgotten: nothing was handed over, or it was discarded. */
  closed(): void;
  /** The run is over, discarded or cleared up, whether or not its record stays: nothing it carried goes on (ADR-0045 L5). A Merge all it goes on after is not this. */
  ended(): void;
  /** Already said through the notifications; also for a surface that shows no toasts. */
  notice(level: IsolationNoticeLevel, message: string): void;
  /** The run took in new commits of the user's: a quiet line, and no notification (ADR-0013). */
  tookIn(took: readonly TookIn[]): void;
  /** A clean-up took the branches these resolver tasks would merge, and their links with them. */
  resolversEnded(resolverIds: readonly string[]): void;
  /** The run is gone, and with it the conflict with the user's branch this task was to repair (ADR-0015). */
  branchRepairEnded(taskId: string): void;
}

export interface IsolationRunControllerDeps {
  isolation: IWorktreeIsolation;
  config: IConfig;
  notifications: INotification;
  workspaceRoot: () => string;
  /** A child session's state root, which every run it mints keeps (ADR-0055 D11); absent on a flat run. */
  stateRoot?: string;
  listener: IsolationRunListener;
  /**
   * The tasks no clean-up of the whole run may take a worktree from: an
   * attempt is running them, or the plan has them in progress or waiting on
   * the user mid-attempt.
   */
  liveTasks: () => ReadonlySet<string>;
  /** Whether a Continue could take the task up in its saved session (ADR-0018 K1). */
  continuable?: (taskId: string) => boolean;
  /** Whether a cut or paused task is taken up again with its kept work, by Resume run or by itself: narrower than `continuable`, which a finished task is too. */
  goesOn?: (taskId: string) => boolean;
  /** What a task depends on now, directly or not, read as it lands: the plan may let go of that later, and a revert may not (ADR-0054). */
  landedOn: (taskId: string) => readonly string[];
  /**
   * The session this controller's runs belong to, as it saves under it
   * (ADR-0049): the one each run it mints names. Absent or empty, a run names
   * no session and every record is adopted as this one's.
   */
  sessionId?: () => string;
  /** Its tree's root's, whose lease covers a child's run; the session's own unless given. */
  treeId?: () => string;
  /**
   * The run's supervisor acts for the user now (`actsForUser`): a dirty tree
   * then starts the run from committed HEAD rather than wait on the user, and
   * each landing says what it brought that the user is still editing. Absent,
   * it does not.
   */
  actsForUser?: () => boolean;
  /**
   * How a warning names a running task, `#2 (codex)`, as the plan stands at
   * the call; one it cannot name is left out. The call may walk the whole plan
   * and what it returns does not, so many tasks are named with one call.
   */
  taskLabels?: () => (taskId: string) => string | undefined;
  /** A task's place in the plan's list, by which tasks waiting to land together go; absent, their numbers stand for it. */
  placeOf?: (taskId: string) => number;
}

type SharedRootReason = Exclude<IsolationInactiveReason, 'dirty'>;

type RunDecision =
  | { mode: 'isolated'; continuing: boolean; layout: RepoGroupLayout; dirtyFiles?: Record<string, number>; fromLastCommit?: true }
  | { mode: 'blocked'; repos: string[]; fromLastCommit: boolean }
  | { mode: 'shared'; reason: SharedRootReason; repos: string[] };

const SHARED_ROOT_TAIL = 'tasks run in the workspace root without worktree isolation.';

const NO_SEAT = 'A delegated task needs an isolated run, with a worktree of its own: this one has none, and a child plan never runs in the user\'s checkout.';

const FOREIGN_RUN = 'This plan was copied from another session, whose worktrees and branches stay as they are: this session starts a run of its own.';

const UNNAMED_RUN = 'Ordewell could not tell which session made this plan\'s saved run, since an older version saved it. Its worktrees and branches stay as they are, and this session starts a run of its own.';

const PLAN_REPLACED_REVERT = 'Another plan was loaded while this revert was under way, so nothing was reverted.';

const NO_LAST_COMMIT = 'This run cannot start from your last commit: tasks would work directly in a repository that has no commit yet, or in one nested inside this one that has uncommitted changes. Nothing was started.';

/** The user chose their last commit so that no task would touch their edits, which a run in their checkout would: there is no such run without worktrees. */
const lastCommitRefused = (why: string): string => `Nothing was started, and your edits are as they were. This run cannot start from your last commit: ${why.replace(/[.:\s]+$/, '')}.`;

const LAST_COMMIT_STARTED = 'Started from your last commit. Your edits stay as they are, and the agents do not see them.';

/** What a run at Act started over uncommitted edits says once: whose, and that its tasks never see them. */
function dirtyStartNotice(dirtyFiles: Record<string, number>): string {
  const counted = (n: number) => `${n} tracked file${n === 1 ? '' : 's'}`;
  const where = Object.entries(dirtyFiles).map(([repo, n]) => (repo === SELF_REPO ? `your checkout (${counted(n)})` : `${repo} (${counted(n)})`)).join(', ');
  return `Started from committed HEAD over uncommitted changes in ${where}: tasks work from committed HEAD and do not see them, and they stay as they are in your checkout. Merge all will not merge over a file you are still editing.`;
}

/** A landing at Act brought files the user is still editing in their checkout: said, never acted on. */
function uncommittedOverlapNotice(task: Task, repo: string, files: readonly string[]): string {
  const where = repo === SELF_REPO ? 'your checkout' : `\`${repo}\``;
  return `Task "${task.title}" landed changes to ${quotedList(files)}, which you are editing in ${where} without committing. Nothing was changed in your checkout, and Merge all will not merge over those edits.`;
}

/** Why there are no worktrees to give a run, in a few words. */
function sharedReason(reason: SharedRootReason): string {
  switch (reason) {
    case 'disabled': return 'worktree isolation is off';
    case 'git-missing': return 'git was not found';
    case 'no-commits': return 'there is no commit yet';
    case 'not-git': return 'git could not read the repository';
  }
}

/** Why a run fell back to the shared workspace root, as the one line the user is told. */
function sharedRootNotice(reason: SharedRootReason, repos: string[]): string {
  switch (reason) {
    case 'disabled': return 'Worktree isolation is off: tasks run in the workspace root.';
    case 'git-missing': return `git was not found: ${SHARED_ROOT_TAIL}`;
    case 'no-commits':
      return repos.length > 0
        ? `No repository in this folder has commits yet (${repos.join(', ')}): ${SHARED_ROOT_TAIL}`
        : `The repository has no commits yet: ${SHARED_ROOT_TAIL}`;
    case 'not-git': return `Not a git repository: ${SHARED_ROOT_TAIL}`;
  }
}

const quoted = (tasks: readonly IsolationTaskRef[]): string => quotedList(tasks.map((t) => t.title));

/** Tasks as the subject of a sentence: `Task "A"`, `Tasks "A" and "B"`. */
const tasksNamed = (tasks: readonly IsolationTaskRef[]): string => `${tasks.length === 1 ? 'Task' : 'Tasks'} ${quoted(tasks)}`;

/** What one removal kept on a branch, and how to get it back. */
function preservedNotice(kept: PreservedWork[]): string {
  const [first] = kept;
  // One attempt's work has one branch name in every repo; what earlier Continues kept can stand on others.
  const names = [...new Set(kept.map((k) => k.branch))];
  if (names.length > 1) {
    const at = kept.map((k) => `${k.branch} (${k.repo === SELF_REPO ? '' : `${k.repo}, `}${k.commit.slice(0, 7)})`).join(', ');
    return `Task "${first.task?.title}" had work that never landed. It was kept on branches ${at}. `
      + 'Look at each with `git log`; merge or cherry-pick what you want back, and delete the branches once you no longer need them.';
  }
  const where = kept.some((k) => k.repo !== SELF_REPO) ? ` in ${kept.map((k) => `${k.repo} (${k.commit.slice(0, 7)})`).join(', ')}` : ` (${first.commit.slice(0, 7)})`;
  const owner = first.task ? `Task "${first.task.title}"` : 'A leftover task workspace no record accounted for';
  return `${owner} had work that never landed, so before its worktree was removed it was kept on branch ${first.branch}${where}. `
    + `\`git log ${first.branch}\` shows it; merge or cherry-pick it to bring it back, and delete the branch once you no longer need it.`;
}

/**
 * A worktree a removal left alone, and what the user can do with it. Not `git
 * worktree remove` on Windows: Git for Windows walks into the junctions a
 * worktree holds and empties the folders of the checkout they lead to, where
 * `rmdir /s` removes a junction itself.
 */
export function refusedNotice(worktree: string, reason: string, task?: IsolationTaskRef, platform: NodeJS.Platform = process.platform, busy = false): string {
  const remove = platform === 'win32'
    ? `remove it with \`rmdir /s /q "${worktree}"\` in a Command Prompt, then \`git worktree prune\``
    : `remove it with \`git worktree remove --force ${worktree}\``;
  // Nothing in it is at risk: its work was kept on a branch before removal was tried.
  if (busy) return `Left ${task ? `the worktree of task "${task.title}"` : 'a leftover worktree'} in place at ${worktree}: ${reason}. Close what is using it, then ${remove}.`;
  return `Left ${task ? `the worktree of task "${task.title}"` : 'a leftover worktree'} in place at ${worktree}: it holds work Ordewell could not keep (${reason}). `
    + `Save what you need from it, then ${remove}.`;
}

/** What a new run shares live instead of isolating, as one line; null when it shares nothing. */
function sharedPathsNotice(run: IsolationRun): string | null {
  // A lone repository shares the repositories nested inside it: they cannot be
  // isolated with it, so they are linked live rather than left to vanish.
  if (run.repos.some((r) => r.path === SELF_REPO)) {
    if (run.shared.length === 0) return null;
    const one = run.shared.length === 1;
    return `${run.shared.join(', ')} ${one ? 'is a repository nested inside this one' : 'are repositories nested inside this one'}: linked live into every task, so edits there are not isolated.`;
  }
  const loose = run.shared.filter((p) => !run.sharedRepos.includes(p));
  if (run.sharedRepos.length === 0) {
    if (loose.length === 0) return null;
    const one = loose.length === 1;
    return `${loose.join(', ')} ${one ? 'is' : 'are'} shared live with every task, so edits to ${one ? 'it' : 'them'} are not isolated.`;
  }
  const one = run.sharedRepos.length === 1 && loose.length === 0;
  const subject = [run.sharedRepos.length === 1 ? 'It' : 'They', ...(loose.length > 0 ? [`and ${loose.join(', ')}`] : [])].join(' ');
  return `Could not isolate ${run.sharedRepos.join(', ')} (no commits, or git refused a worktree). `
    + `${subject} ${one ? 'is' : 'are'} shared live with every task, so edits to ${one ? 'it' : 'them'} are not isolated.`;
}

/**
 * The lifecycle of a plan's isolation run (ADR-0013, ADR-0014, ADR-0020),
 * between the scheduler and the git layer: deciding, at a run's first change
 * task, whether it executes in worktrees, a blocked run and how it goes on,
 * each attempt's working directory, releasing worktrees, which landed work the
 * user has merged, the tree check of an ops task, the handoff when the run
 * closes, and what the user does with it afterwards. The record it keeps
 * outlives one run — a resumed plan continues it.
 */
export class IsolationRunController {
  private readonly isolation: IWorktreeIsolation;
  private readonly config: IConfig;
  private readonly notifications: INotification;
  private readonly workspaceRoot: () => string;
  private readonly stateRoot: string | undefined;
  private readonly listener: IsolationRunListener;
  private readonly liveTasks: () => ReadonlySet<string>;
  private readonly continuable: (taskId: string) => boolean;
  private readonly goesOn: (taskId: string) => boolean;
  /**
   * The tasks an adopted run was left with at work whose saved session a
   * Continue could take up, until the prune has kept their records: that
   * session may be tied to its folder, which is named after the run. Not one
   * that landed: the ledger speaks for it, and its run may be spent.
   */
  private interrupted: ReadonlySet<string> = new Set();
  private readonly landedOn: IsolationRunControllerDeps['landedOn'];
  private readonly sessionId: () => string;
  private readonly treeId: () => string;
  private readonly actsForUser: () => boolean;
  private readonly taskLabels: () => (taskId: string) => string | undefined;
  private readonly placeOf: ((taskId: string) => number) | undefined;
  /** Each repository's install, checked at a run's start and after each attempt (ADR-0013). */
  private readonly installs = new InstallWatch();

  private run: IsolationRun | null = null;
  /** See {@link mergedRun}. */
  private merged: string | null = null;
  /** See {@link lastClosed}. */
  private closedRun: IsolationRun | null = null;
  /** See {@link mergedIntoCheckout}. */
  private sawLandedMerge = false;
  /** An adoption stays scoped even while cleanup temporarily leaves no run record. */
  private adoptions = 0;
  /** Copied paths already reported for the current run: every task gets the same copies. */
  private reportedCopies = new Set<string>();
  private gitShortfallSaid = false;
  /** The repos of each run whose landings have been said to bring files the user is editing: `run id NUL repo`. */
  private readonly overlapSaid = new Set<string>();
  private reportedSetupFailures = new Set<string>();
  /**
   * How the open run executes; null while no run is open, `undecided` until
   * its first change task asks. A run is one Execute-Plan or one manual task
   * run, from its start until it settles or is stopped.
   */
  private mode: 'undecided' | 'isolated' | 'shared' | null = null;
  /** Resolver task id → the conflicted task it resolves; see {@link linkResolver}. */
  private resolvers: Record<string, string> = {};
  private opening: Promise<IsolationStart> | null = null;
  /** What {@link plannerLayout} last told the planner, before a run decides. */
  private toldLayout: IsolatedExecution = false;
  private opened = 0;
  /** Bumped by an interrupt, so an activation in flight across it does not open the run it ended. */
  private activations = 0;
  /** The activation {@link close} last ended. */
  private closedActivation = -1;
  /** The start a dirty tree turned away, handed back once the user chooses how to go on. */
  private blockedStart: (() => Promise<void>) | null = null;
  /** How many starts it has turned away; a replay can be turned away again in the same run. */
  private turnedAway = 0;
  /** The dirty repos behind {@link blockedStart}. */
  private blockedRepos: string[] = [];
  /** {@link blockedStart} could go on from the last commit: no repo's uncommitted work would be shared live. */
  private lastCommitOffered = false;
  /** The user chose the last commit for the start about to be replayed; the run it opens keeps the choice on its record. */
  private fromLastCommit = false;
  /** The record each attempt's open made, null for none, by the decision it was claimed under, which is that attempt's own; see {@link stillToLetGo}. */
  private readonly made = new WeakMap<IsolationDecision, { run: IsolationRun; record: IsolationTaskRecord } | null>();
  /**
   * What last reached each record: the `keep` of a {@link release} that went
   * through, or a landing, which no later release overrides. An attempt ended
   * while opening does not let go again what its end did, but does what a
   * later end decided otherwise; see {@link stillToLetGo}.
   */
  private readonly reached = new WeakMap<IsolationTaskRecord, boolean | 'landed'>();
  /** Where each task's work that had not landed was last kept as its worktree went, so a fresh retry can say where it is rather than leave its caller to guess. */
  private readonly keptWork = new Map<string, readonly PreservedWork[]>();
  /** The releases in flight on each record, which a spawn ended meanwhile waits out before it asks. */
  private readonly reaching = new WeakMap<IsolationTaskRecord, Promise<unknown>>();

  /** The attempts whose agent can write a repository's shared git config, each with where it runs. */
  private readonly configWatched = new WeakMap<object, { title: string; repos: { path: string; root: string }[] }>();

  constructor(deps: IsolationRunControllerDeps) {
    this.isolation = deps.isolation;
    this.config = deps.config;
    this.notifications = deps.notifications;
    this.workspaceRoot = deps.workspaceRoot;
    this.stateRoot = deps.stateRoot;
    this.listener = deps.listener;
    this.liveTasks = deps.liveTasks;
    this.continuable = deps.continuable ?? (() => false);
    this.goesOn = deps.goesOn ?? (() => false);
    this.landedOn = deps.landedOn;
    this.sessionId = deps.sessionId ?? (() => '');
    this.treeId = deps.treeId ?? this.sessionId;
    this.actsForUser = deps.actsForUser ?? (() => false);
    this.taskLabels = deps.taskLabels ?? (() => () => undefined);
    this.placeOf = deps.placeOf;
  }

  /** What a child works through: this run's own, so a tree takes one admin lock (ADR-0055 D11). */
  get childIsolation(): IWorktreeIsolation { return this.isolation; }

  /**
   * The id of the plan's last isolated run once it closed with everything it
   * landed merged into the user's branch and was cleared up: what tells a
   * Merge all asked for after it, which has nothing to merge, from one in a
   * plan that never isolated (ADR-0029). Null while the plan holds a run
   * record, and once a later run decides how it executes. Saved with the plan.
   */
  get mergedRun(): string | null { return this.run ? null : this.merged; }

  /** The run last cleared from the plan, as git had marked it by then: what became of its work is read off it once more. */
  get lastClosed(): IsolationRun | null { return this.closedRun; }

  get isOpen(): boolean { return this.mode !== null; }

  /** This is a child plan's run (ADR-0055 D11), whose tasks its subplanner starts (D20). */
  get inChildPlan(): boolean { return this.stateRoot !== undefined; }

  /** In a child plan, the user's workspace, whose install its tree's worktrees link to (ADR-0055 D11); undefined on a flat run. */
  get userCheckout(): string | undefined { return this.stateRoot; }

  /** How many runs have opened: what tells one run's launches from the next one's. */
  get epoch(): number { return this.opened; }

  /** The open run has decided whether it isolates. */
  get decided(): boolean { return this.mode === 'isolated' || this.mode === 'shared'; }

  /** Read in the synchronous claim, before its lease opens or any observer hears it. */
  get decision(): IsolationDecision {
    if (this.mode !== 'isolated' && this.mode !== 'shared') throw new Error(DECISION_CLOSED);
    return { epoch: this.epoch, mode: this.mode };
  }

  /** The open run executes in worktrees. */
  get isolating(): boolean { return this.mode === 'isolated' && this.run !== null; }

  /** A run is waiting on the user to start from their last commit or to go on without isolation. */
  get blocked(): boolean { return this.blockedStart !== null; }

  /** The parked start can go on from the last commit. */
  get offersLastCommit(): boolean { return this.blockedStart !== null && this.lastCommitOffered; }

  /** How many starts a dirty tree has turned away: what tells one wait on it from the next (ADR-0053). */
  get blockedStarts(): number { return this.turnedAway; }
  /** The repositories whose tracked changes turned the parked start away, `.` for the workspace's own. */
  get blockedIn(): string[] { return this.blockedRepos.length > 0 ? [...this.blockedRepos] : ['.']; }

  /** What the plan persists of isolated execution; null when no run ever isolated. */
  get planIsolation(): PlanIsolation | null {
    return this.run ? { run: this.run, resolvers: this.resolvers } : null;
  }

  /** The one guard of every action on the run: a plan that never isolated is a request refused, not a fault. */
  requireRun(): IsolationRun {
    if (!this.run) throw new PlanEditError('This plan has no isolated run');
    return this.run;
  }

  // The queries below are what the rest of the plan asks of the run record,
  // so its shape stays this module's, isolationRecord's and LandingLedger's.
  // Each reads the plan's run, open or not, unless its name says `open`.

  /** Where a task's record stands; undefined when the run holds none for it. */
  taskState(taskId: string): IsolationTaskStatus | undefined {
    return this.run?.tasks[taskId]?.status;
  }

  /** {@link taskState} in the open run, only while that run isolates. */
  openTaskState(taskId: string): IsolationTaskStatus | undefined {
    return this.openRecord(taskId)?.status;
  }

  /** The task ran read-only in its worktree, so nothing it did lands (ADR-0046). */
  isReadOnly(taskId: string): boolean {
    return this.run?.tasks[taskId]?.readOnly === true;
  }

  /** What the task's landing left to resolve; null when the run holds no record for it. */
  conflictOf(taskId: string): TaskConflict | null {
    const record = this.run?.tasks[taskId];
    if (!record) return null;
    return {
      branch: record.branch,
      subject: { title: record.title, ...(record.commit ? { commit: record.commit } : {}) },
      changedRepos: changedReposOf(record),
      repairRepos: Object.keys(record.repairBase ?? {}),
      ...(record.conflictRepo ? { conflictRepo: record.conflictRepo } : {}),
      ...(record.conflictFiles ? { conflictFiles: record.conflictFiles } : {}),
    };
  }

  /** Why git could not land the task's work, as it said. */
  landingErrorOf(taskId: string): string | undefined {
    return this.run?.tasks[taskId]?.landingError;
  }

  /** The repos the task's landing stopped on because it does not declare them (ADR-0014); undefined when it stopped on nothing of the kind. */
  undeclaredWritesOf(taskId: string): readonly string[] | undefined {
    const repos = this.run?.tasks[taskId]?.undeclaredWrites;
    return repos?.length ? repos : undefined;
  }

  /** The repos whose run snapshot the task's landing stopped on because it was written (ADR-0014): nothing there is kept to land; undefined when it stopped on nothing of the kind. */
  lostSnapshotWritesOf(taskId: string): readonly string[] | undefined {
    const repos = this.run?.tasks[taskId]?.lostSnapshotWrites;
    return repos?.length ? repos : undefined;
  }

  /** The conflict repairs the task has had. */
  repairsOf(taskId: string): number {
    return this.run?.tasks[taskId]?.repairs ?? 0;
  }

  /** The repair of a conflict with the user's branch the task is, if it is one (ADR-0015). */
  branchRepair(taskId: string): BranchRepair | undefined {
    return branchRepairOf(this.run, taskId);
  }

  /** The last such repair since a Merge all went through. */
  lastBranchRepair(): BranchRepair | undefined {
    const last = this.run?.branchRepairs?.at(-1);
    return last?.over ? undefined : last;
  }

  /** What to call what the task landed, as its commit does. */
  landedTitle(taskId: string): string {
    const landed = landedTaskOf(this.run, taskId);
    return landed?.commit?.subject ?? landed?.title ?? taskId;
  }

  /** What the task's latest landing brought, as git counted it then, with every merge that landed it; undefined where it has none. */
  landedChangeOf(taskId: string): HandoffChange | undefined {
    const run = this.run;
    const change = totalChange(Object.values(run?.tasks[taskId]?.repos ?? {}).map((entry) => entry.change));
    // Its merge holds the user's own commits, so no diff is read from it: only what it settled is the task's.
    if (!run || !change || branchRepairOf(run, taskId)) return change;
    const landings = run.repos.flatMap((repo) => landingsOf(run, taskId, repo.path).map((merge) => ({ repo: repo.path, merge })));
    return landings.length > 0 ? { ...change, landings } : change;
  }

  /** The repository runner configuration the task's latest landing added, changed or removed (ADR-0028), in the run's repo order. */
  landedConfigOf(taskId: string): string[] {
    const record = this.run?.tasks[taskId];
    return record ? this.run!.repos.flatMap((repo) => record.repos[repo.path]?.config ?? []) : [];
  }

  /** The files the task's last repair resolved. */
  repairedFilesOf(taskId: string): string[] {
    return this.run?.tasks[taskId]?.repairedFiles ?? [];
  }

  /** The directory the task's runner starts in, below its worktrees; undefined before one was prepared. */
  workspaceOf(taskId: string): string | undefined {
    return this.run?.tasks[taskId]?.workspace;
  }

  /** The task's worktree in each repo of the run, in the run's repo order. */
  taskRepos(taskId: string): TaskRepo[] {
    const record = this.run?.tasks[taskId];
    if (!this.run || !record) return [];
    return this.run.repos.flatMap((repo) => {
      const entry = record.repos[repo.path];
      return entry ? [{ path: repo.path, root: repo.root, baseRef: repo.baseRef, worktree: entry.worktree, branch: record.branch, integrationBranch: repo.integrationBranch, linked: entry.linked }] : [];
    });
  }

  /** The repos of the run's group the task was given no worktree of: a read-only snapshot stands at each one's place (ADR-0014). */
  snapshotsOf(taskId: string): string[] {
    const record = this.run?.tasks[taskId];
    return this.run && record ? this.run.repos.map((repo) => repo.path).filter((repo) => !record.repos[repo]) : [];
  }

  /** The task's branch in each repo its record names. */
  branchesOf(taskId: string): Record<string, string> {
    const record = this.run?.tasks[taskId];
    return record ? Object.fromEntries(Object.keys(record.repos).map((repo) => [repo, record.branch])) : {};
  }

  /** The task's worktrees in the open run, only while that run isolates, with what was linked into each. */
  openWorktreesOf(taskId: string): { worktree: string; linked: readonly string[] }[] {
    return Object.values(this.openRecord(taskId)?.repos ?? {}).map(({ worktree, linked }) => ({ worktree, linked }));
  }

  /**
   * Of the task's {@link openWorktreesOf}, those a sealed run of it may write:
   * in a repo group, the worktrees of the repos it declares (ADR-0014).
   * Undefined where nothing limits it.
   */
  declaredWorktreesOf(task: Pick<Task, 'id' | 'type' | 'ops' | 'repos'>): string[] | undefined {
    const record = this.openRecord(task.id);
    const declared = record && this.run ? declaredWrites(task, this.run.repos.map((repo) => repo.path)) : undefined;
    if (!record || !declared) return undefined;
    return Object.entries(record.repos).filter(([repo]) => declared.includes(repo)).map(([, { worktree }]) => worktree);
  }

  /** Every task the run holds a record for. */
  recordedTasks(): RecordedTask[] {
    return Object.values(this.run?.tasks ?? {}).map((record) => ({
      taskId: record.taskId,
      status: record.status,
      worktrees: Object.values(record.repos).map((repo) => repo.worktree),
    }));
  }

  /** The run's repositories, each by its path in the workspace and its root. */
  get repoRoots(): { path: string; root: string }[] {
    return (this.run?.repos ?? []).map(({ path, root }) => ({ path, root }));
  }

  /** The run isolates a repo group: some repo other than the workspace's own (ADR-0014). */
  get inRepoGroup(): boolean {
    return this.run?.repos.some((r) => r.path !== SELF_REPO) ?? false;
  }

  /** The integration branches a handoff names, every repo's; null when the plan has no run. */
  get handoffBranch(): string | null {
    return this.run ? handoffBranchName(this.run) : null;
  }

  /** What reverting the task would take, as far as the run's ledger says (ADR-0054). */
  revertScope(taskId: string, plan: Omit<RevertScopeInput, 'run'>): RevertScope {
    return revertScope(taskId, { ...plan, run: this.run });
  }

  /** The task and the landed dependents a revert of it reaches. */
  revertReach(taskId: string, tasks: readonly Readonly<Task>[]): ReadonlySet<string> {
    return revertReach(taskId, tasks, this.run);
  }

  private openRecord(taskId: string): IsolationTaskRecord | undefined {
    return this.mode === 'isolated' ? this.run?.tasks[taskId] : undefined;
  }

  /** Where a task's isolated work stands; null when the plan has no isolation run to speak of. */
  taskIsolation(taskId: string): TaskIsolation | null {
    if (!this.run) return null;
    return taskIsolationsOf(this.run, this.config.conflictRepairAttempts)[taskId] ?? { state: 'none' };
  }

  view(): IsolationView | null {
    const run = this.run;
    if (!run) return null;
    return { tasks: taskIsolationsOf(run, this.config.conflictRepairAttempts), handoff: handoffOf(run) };
  }

  /**
   * Take over a plan's persisted isolation, or none for a plan that has not
   * isolated yet. Whatever a crashed process left behind for the run — a
   * worktree still marked active, a directory no record owns — is pruned,
   * while kept, failed and conflicted worktrees stay for the user. Then git is
   * asked which landed work the user has merged since the record was saved:
   * a settled run whose landed work is all in HEAD has nothing left to hand
   * over, so it is cleared up as Merge all would have, unless it still holds
   * work that never landed (ADR-0013). A run another session made, or one
   * whose record names no session, is not taken over at all: it resolves
   * `changed` with no run, for the caller to save the plan without that record.
   *
   * Deliberately not reported to the listener: adopting is not a change of the
   * session's own, and a host that adopts without persisting (VS Code's
   * restore) would otherwise write a new session file on every reload. What
   * git changed is returned instead, for the caller to save where it can and
   * announce. A plan loaded meanwhile supersedes this adoption, which then
   * touches nothing and resolves `unchanged`. `mergedRun` is the plan's saved
   * {@link mergedRun}.
   */
  async adopt(state: PlanIsolation | null, mergedRun?: string): Promise<AdoptOutcome> {
    const adoption = ++this.adoptions;
    const own = this.sessionId();
    // A copy of another session's plan (a saved file loaded under a new id, a
    // second checkout on the same state root) carries that session's run. Its
    // worktrees are that session's, which may be running in them now: the lease
    // that guards them is keyed by its id, not this one (ADR-0049), so nothing
    // here may prune them. This session starts clean, as a fork does. A record
    // saved before runs named theirs is named by the file it is read from when
    // no other session's file holds it (`ownerOfSavedRun`); one that still names
    // none came from no session's file or from one of several, so nothing shows
    // it is this one's, and it is left alone too.
    // One that names this session but whose paths are not this workspace's own run folder is left alone too: it is no run this session made.
    const another = !!state && !!own && state.run.session !== own;
    const fault = state && !another ? savedRunFault(state.run, { workspaceRoot: this.workspaceRoot(), ...(this.stateRoot !== undefined ? { stateRoot: this.stateRoot } : {}) }) : null;
    const foreign = another || fault !== null;
    if (another) this.tell('info', state.run.session === undefined ? UNNAMED_RUN : FOREIGN_RUN);
    else if (state && fault !== null) this.tell('warn', refusedRunLine(state.run.id, fault));
    this.run = foreign ? null : state?.run ?? null;
    this.resolvers = foreign ? {} : { ...(state?.resolvers ?? {}) };
    this.merged = this.run ? null : mergedRun ?? null;
    this.sawLandedMerge = false;
    const run = this.run;
    const interrupted = new Set(Object.values(run?.tasks ?? {})
      .filter((r) => r.status === 'active' && run?.landings?.[r.taskId] === undefined && this.continuable(r.taskId)).map((r) => r.taskId));
    this.interrupted = interrupted;
    const recovering = this.recoverGitConfig();
    if (!run) return foreign ? 'changed' : 'unchanged';
    // Ahead of the prune, which commits what a worktree holds.
    if (recovering) await recovering;
    if (this.run !== run) return 'unchanged';
    try {
      const pruned = await this.isolation.pruneOrphans(run, interrupted);
      // Never silently: work kept back from the sweep has to be named, or the
      // user has a worktree they do not know about and a task that looks done.
      // But not where Resume run goes on with it (ADR-0081): that is offered as
      // the plan opens, and nothing of the work is the user's to rescue.
      for (const task of pruned.kept) {
        if (this.goesOn(task.taskId)) continue;
        this.tell('warn', `Task "${task.title}" was still holding unlanded work when this plan was re-opened, so its worktree and branch were kept. Retry it to land the work, or review it by hand.`);
      }
      this.report(pruned);
    } catch (err) {
      this.tell('warn', `Could not prune leftover worktrees: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (this.interrupted === interrupted) this.interrupted = new Set();
    }
    if (this.run !== run) return 'unchanged';
    const found = await this.findLanded(run);
    if (this.run !== run) return 'unchanged';
    const outcome = found ? 'changed' : 'unchanged';
    if (this.isOpen || !this.allMerged(run)) return outcome;
    const holdouts = await this.holdouts(run);
    if (this.run !== run) return 'unchanged';
    if (this.isOpen || holdouts.length > 0) return outcome;
    // The record goes before git deletes the run's worktrees and branches: a
    // start that comes in meanwhile then mints a fresh run from HEAD instead
    // of continuing one whose branches are being deleted under it.
    const resolvers = this.resolvers;
    this.run = null;
    this.closedRun = run;
    this.resolvers = {};
    this.merged = run.id;
    const discarded = await this.discardMerged(run);
    if (this.adoptions !== adoption) return 'unchanged';
    if (!discarded) {
      // Refused: the record is the one pointer to what could not be let go.
      if (this.run === null) { this.run = run; this.resolvers = resolvers; this.merged = null; }
      return outcome;
    }
    // A start opened while git was deleting: the run in force is that one.
    return this.isOpen ? 'changed' : 'cleared';
  }

  /** Throws, as {@link hostChild} does, for a task with no worktree: read before a carve, so one that cannot seat a child spends nothing. */
  requireChildSeat(taskId: string): void {
    if (!this.run?.tasks[taskId]) throw new PlanEditError(NO_SEAT);
  }

  /**
   * The child session a task's worktree is the code root of, named on the
   * task's record so a reopen knows that worktree is a child's (ADR-0055 D17),
   * and the same child again once it is. A task with no worktree has nothing
   * to host one in: a run that shares the workspace root would root the child
   * in the user's checkout (D12).
   */
  hostChild(taskId: string, mintSessionId: () => string): string {
    const record = this.run?.tasks[taskId];
    if (!record) throw new PlanEditError(NO_SEAT);
    if (record.childSession) return record.childSession;
    record.childSession = mintSessionId();
    this.listener.changed();
    return record.childSession;
  }

  /** The child session seated in a task's worktree, if one is. */
  childSession(taskId: string): string | undefined {
    return this.run?.tasks[taskId]?.childSession;
  }

  /** A child's run goes, and what that kept or could not let go is said, as a run's own discard says it (ADR-0055 D15). */
  async discardChild(place: ChildSessionPlace): Promise<IsolationRemoval> {
    const removal = await discardChildRun(place, this.isolation);
    this.report(removal);
    return removal;
  }

  /** Open a run if none is, leaving whether it isolates to its first change task. */
  open(): void {
    if (this.mode) return;
    this.mode = 'undecided';
    this.opened += 1;
  }

  /**
   * Decide once per run, as its first change task starts, whether it executes
   * in worktrees (ADR-0020): an ops task needs none, so a run of only ops
   * tasks never asks. `resume` is what a dirty tree parks, below Act, until
   * the user chooses how to go on; at Act the run starts from committed HEAD
   * instead. An interrupted activation is refused separately
   * from one parked on a dirty tree, so an explicit start never disappears.
   *
   * `consent`: the start asking is a person's own, of a task whose launch in
   * a worktree the configuration check reads, so if it is the one that
   * decides, it may replace a spent run ({@link spentRun}). Only the start
   * that decides is judged: one that comes while another decides, or after,
   * takes that decision, whoever opened the run (ADR-0028).
   */
  decide(resume: () => Promise<void>, consent = false): Promise<IsolationStart> {
    this.open();
    if (this.opening) return this.opening;
    if (this.decided) return Promise.resolve(this.decision);
    if (this.blockedStart) return Promise.resolve('blocked');
    const opening = this.activate(resume, this.activations, consent).finally(() => {
      if (this.opening === opening) this.opening = null;
    });
    this.opening = opening;
    return opening;
  }

  /**
   * Whether the run in force, or else the next one, gives each task its own
   * worktrees, and of which repo group — what the planner is told, since it
   * decides whether tasks on the same file have to be ordered and which shared
   * paths two tasks must not edit at once. A tree that would block counts as
   * not isolating: the user may yet run without isolation, and ordering is
   * the safe rule then. At Act a dirty tree does not block, so it counts as
   * the isolated run from committed HEAD it starts.
   */
  async plannerLayout(): Promise<IsolatedExecution> {
    if (this.decided) return this.isolating && this.run ? layoutOf(this.run) : false;
    const decision = await this.assess(this.workspaceRoot());
    this.toldLayout = decision.mode === 'isolated' ? decision.layout : false;
    return this.toldLayout;
  }

  /**
   * The repo group the planner was told (`plannerLayout`), read synchronously
   * as a change is checked: what each task's `repos` are held to. The run's
   * once it isolates; undefined where tasks share the workspace root.
   */
  plannerRepos(): readonly string[] | undefined {
    if (this.decided) return this.isolating && this.run ? layoutOf(this.run).repos : undefined;
    return this.toldLayout ? this.toldLayout.repos : undefined;
  }

  /**
   * Where the workspace's skills are read, and whether tasks get worktrees.
   * Read synchronously inside a planner turn or a chip edit, so it comes from
   * the files, not git or the planner's last layout: a restored session is
   * right from its first edit. The run's repos while it isolates; otherwise
   * the group the workspace holds, in worktrees unless isolation is off or
   * this run chose to share the root.
   */
  skillLayout(): SkillLayout {
    if (this.isolating && this.run) return { repos: this.run.repos.map((r) => r.path), worktrees: true };
    return {
      repos: workspaceRepoGroup(this.workspaceRoot(), this.listedRepos()),
      worktrees: !this.decided && this.config.worktreeIsolation,
    };
  }

  /**
   * Go on with the start a dirty tree turned away. `last-commit`
   * isolates this one run from each repo's committed HEAD, as a run at Act
   * does, and leaves the user's changes where they are; `shared` runs
   * this one run in the workspace root, knowingly; `reread` does nothing to the
   * tree, so the replay asks about it again (ADR-0053). Returns the parked start
   * for the caller to replay; null when nothing was parked.
   */
  async continueBlocked(how: BlockedRunAnswer | 'reread'): Promise<(() => Promise<void>) | null> {
    const resume = this.blockedStart;
    if (!resume) return null;
    if (how === 'last-commit') {
      // Parked still: the user has the other answers.
      if (!this.lastCommitOffered) throw new PlanEditError(NO_LAST_COMMIT);
      this.blockedStart = null;
      this.fromLastCommit = true;
    } else if (how === 'reread') {
      this.blockedStart = null;
    } else {
      this.blockedStart = null;
      this.begin('shared');
      this.tell('info', 'Running without worktree isolation: tasks share the workspace root for this run.');
      // The replayed start finds the run decided, so this is its start's check.
      this.checkInstalls();
    }
    return resume;
  }

  /**
   * The working directory of an attempt that may run in a worktree — which
   * attempts do is the attempt kind's to say (see `attemptKind.attemptWorkspace`):
   * the worktree prepared for it in an isolated run, the kept one for a
   * conflict repair, or the workspace root under a shared decision. A stale
   * or closed decision is refused. `worktree` says which. Does not
   * itself report a worktree it creates as a change — the caller does once
   * the attempt is committed as running, so a spawn abandoned or failed after
   * this settles is not misreported as a change that stuck.
   */
  attemptCwd(task: Task, intent: AttemptIntent, decision: IsolationDecision): Promise<AttemptWorkspace> {
    this.assertDecision(decision);
    if (intent === 'repair' && this.run) return this.reopenCwd(task, this.run, decision);
    if (decision.mode === 'shared') return this.sharedCwd(task, decision);
    return this.prepareCwd(task, this.run!, intent === 'restore' ? intent : 'fresh', intent === 'readOnly', decision);
  }

  /** A lease rechecks after git has prepared its workspace: the run can close during that await. */
  assertDecision(decision: IsolationDecision): void {
    if (!decision || decision.epoch !== this.epoch || decision.mode !== this.mode || (decision.mode === 'isolated' && !this.run)) throw new Error(DECISION_CLOSED);
  }

  /**
   * Whether the workspace the open claimed under `decision` made is still its
   * attempt's to let go, by `keep`, once that attempt ended while opening: the
   * record that open made is the task's yet, in the run it opened in, and
   * nothing has reached it since with that decision — no release that went
   * through with the same `keep`, no landing. An end can come after another
   * whose release went through and decide otherwise, and its own release can
   * fail: the attempt's let-go is then that release's retry. A start since
   * has made the workspace its own, or an end removed it, or the open made
   * none, and then nothing is left. The open made one whether or not it then
   * returned it: a backend can make it and fail after. Undefined for an open
   * no workspace here was made by, which is its backend's to answer for.
   * Every release in flight on the record settles first, one begun while
   * this waits included, and `keep` is read once they have: an end that came
   * meanwhile may have changed it. One that failed reached nothing.
   */
  async stillToLetGo(taskId: string, decision: IsolationDecision | null, keep: () => boolean): Promise<boolean | undefined> {
    const made = decision ? this.made.get(decision) : undefined;
    if (!made) return made === null ? false : undefined;
    let inFlight = this.reaching.get(made.record);
    while (inFlight) {
      await inFlight;
      const next = this.reaching.get(made.record);
      inFlight = next === inFlight ? undefined : next;
    }
    const reached = this.reached.get(made.record);
    return made.run === this.run && made.run.tasks[taskId] === made.record && reached !== 'landed' && reached !== keep();
  }

  private madeUnder(decision: IsolationDecision, run: IsolationRun, taskId: string): IsolationTaskRecord | undefined {
    const record = run.tasks[taskId];
    this.made.set(decision, record ? { run, record } : null);
    // A repair reopens the record a release kept, and its own end decides afresh what becomes of it.
    if (record) this.reached.delete(record);
    return record;
  }

  private async sharedCwd(task: Task, decision: IsolationDecision): Promise<AttemptWorkspace> {
    const workspace = await this.workspaceCwd(task);
    // Outside any worktree: a record left now is an earlier attempt's, whose release failed.
    this.made.set(decision, null);
    return workspace;
  }

  /** The workspace root, for an attempt that runs outside any worktree. */
  async workspaceCwd(task: Task): Promise<{ cwd: string; worktree: boolean }> {
    // A worktree left by an earlier attempt describes work this attempt
    // replaces; left alone it could later be integrated as if it were this one's.
    await this.release(task.id, { keep: false });
    return { cwd: this.workspaceRoot(), worktree: false };
  }

  private async reopenCwd(task: Task, run: IsolationRun, decision: IsolationDecision): Promise<{ cwd: string; worktree: boolean }> {
    const { cwd } = await this.isolation.reopen(task, run);
    this.madeUnder(decision, run, task.id);
    return { cwd, worktree: true };
  }

  private async prepareCwd(task: Task, run: IsolationRun, intent: PrepareIntent, readOnly: boolean, decision: IsolationDecision): Promise<AttemptWorkspace> {
    // As it is cut, not as it lands: a plan edit from here on drops the link, and the worktree still stands on the work (ADR-0054).
    this.keepLandedOn(run, task.id);
    let result: PreparedTask;
    try {
      result = await this.isolation.prepare(task, run, intent, { ...(readOnly ? { readOnly } : {}), ...this.takeIn(run) });
    } catch (err) {
      // The attempt this one replaced is gone, record and all: only this says where its work went.
      if (err instanceof PrepareFailedError) this.report({ preserved: err.preserved, refused: [] });
      throw err;
    }
    const { cwd, copied, setupFailed, preserved, restoration } = result;
    this.reportCopies(copied);
    this.reportSetupFailures(setupFailed ?? []);
    // Put back in the new worktree, it goes on as it was: its branch is Ordewell's own way back until it lands.
    if (preserved && restoration !== 'restored') this.report({ preserved, refused: [] });
    const workspace = this.madeUnder(decision, run, task.id)?.workspace;
    const prepared = { cwd, worktree: true, ...(workspace ? { workspace } : {}) };
    if (!restoration) return prepared;
    const previousWork: PreviousWork = restoration === 'fallback' ? { outcome: 'fallback', preserved: preserved ?? [] } : { outcome: 'restored' };
    return { ...prepared, previousWork };
  }

  /**
   * What lets git take the user's new commits into `run` (ADR-0013), saved as
   * a landing is. Nothing with `ORDEWELL_NO_TAKE_IN=1`, the emergency stop:
   * the run then stays on what it has, and what it took in before stays told
   * from its own work.
   */
  private takeIn(run: IsolationRun): { takeIn?: TakeInWatch } {
    if (!this.takesInBase) return {};
    return {
      takeIn: {
        persist: () => this.listener.changed(run === this.run ? undefined : run),
        took: (took) => { if (run === this.run) this.listener.tookIn(took); },
      },
    };
  }

  /** Whether the user's new commits come into the run at all, cleanly or through a repair (ADR-0015): see {@link takeIn}. */
  get takesInBase(): boolean { return !truthy(process.env.ORDEWELL_NO_TAKE_IN); }

  /** What a repair of the conflicts a Merge all met in `repos` starts from; null where the user resolves them. */
  async branchConflicts(repos: readonly string[]): Promise<BranchConflict[] | null> {
    return await this.isolation.branchConflicts?.(this.requireRun(), repos) ?? null;
  }

  /**
   * Hold `conflicts` as the conflict of `task`, which `add` puts into the plan
   * (ADR-0015). The run names it first, and the plan's save carries both: cut
   * short after that, the task starts as any does and its landing is still
   * known for what it brings. Null where the plan takes no task.
   */
  async holdBranchConflict<T extends Readonly<Task>>(task: Task, conflicts: readonly BranchConflict[], before: number, add: () => T | null): Promise<T | null> {
    const run = this.requireRun();
    const repair: BranchRepair = { taskId: task.id, before, sides: Object.fromEntries(conflicts.map(({ repo, ours, theirs }) => [repo, { ours, theirs }])) };
    const earlier = run.branchRepairs;
    run.branchRepairs = [...earlier ?? [], repair];
    const added = add();
    if (!added) {
      if (earlier) run.branchRepairs = earlier;
      else delete run.branchRepairs;
      return null;
    }
    try {
      const { copied, setupFailed } = await this.isolation.prepare({ ...task, order: added.order }, run, 'fresh', { holds: conflicts });
      this.reportCopies(copied);
      this.reportSetupFailures(setupFailed ?? []);
    } catch (err) {
      repair.failed = true;
      throw err;
    } finally {
      this.listener.changed();
    }
    return added;
  }

  /** The repair ended without landing: nothing repeats it until one of its two sides has changed. */
  branchRepairFailed(taskId: string): void {
    const repair = this.branchRepair(taskId);
    if (!repair || repair.failed) return;
    repair.failed = true;
    this.listener.changed();
  }

  /** A Merge all went through: a later conflict is a new one, with a count of its own. */
  branchRepairsOver(): void {
    for (const repair of this.run?.branchRepairs ?? []) repair.over = true;
  }

  /**
   * Land a task's work on the run's integration branches. The record is
   * reported changed once the landing is set and before the first merge, so
   * a crash mid-landing leaves the tips to roll back to, and again once it
   * settles. A git error is `failed`, never a throw.
   */
  async integrate(task: Task, commit?: HandoffCommit): Promise<IsolationOutcome> {
    const run = this.run;
    if (!run) return 'failed';
    // A landing decides the record, whatever it comes to: what a Mark complete lands is not the ended spawn's to let go.
    const record = run.tasks[task.id];
    if (record) this.reached.set(record, 'landed');
    const outcome = await this.isolation.integrate(task, run, () => this.listener.changed(), commit, this.placeOf?.(task.id)).catch((): IsolationOutcome => 'failed');
    if (outcome === 'merged') this.keepLandedOn(run, task.id);
    const landed = run.tasks[task.id];
    const unlanded = outcome === 'merged' ? landed?.continuedFrom : undefined;
    if (unlanded) delete landed.continuedFrom;
    this.listener.changed();
    if (unlanded) this.report({ preserved: unlanded, refused: [] });
    // A run no edits were left beside has nothing to say, and its landing settles on the same tick as it always has.
    if (outcome === 'merged' && (this.actsForUser() || run.fromLastCommit)) await this.sayUncommittedOverlap(run, task);
    return outcome;
  }

  /**
   * At Act, or in a run started from the user's last commit, what a landing
   * brought that they are editing in their checkout now, said once per
   * repository and run. Advisory only: the landing went
   * into Ordewell's own worktree, and Merge all's own check is what keeps it
   * from merging over those edits.
   */
  private async sayUncommittedOverlap(run: IsolationRun, task: Task): Promise<void> {
    if (!this.isolation.uncommittedOverlap) return;
    const overlaps = await this.isolation.uncommittedOverlap(run, task.id).catch((): UncommittedOverlap[] => []);
    for (const { repo, files } of overlaps) {
      const key = `${run.id}\0${repo}`;
      if (this.overlapSaid.has(key)) continue;
      this.overlapSaid.add(key);
      this.tell('warn', uncommittedOverlapNotice(task, repo, files));
    }
  }

  private keepLandedOn(run: IsolationRun, taskId: string): void {
    keepLandedOn(run, taskId, this.landedOn(taskId));
  }

  /** What a conflict repair's work shows (ADR-0015); git that cannot tell counts against it. */
  async verifyRepair(task: Task): Promise<RepairEvidence> {
    const run = this.run;
    const unverified = (): RepairEvidence => ({ ok: false, reason: 'failed', repo: run?.tasks[task.id]?.conflictRepo ?? SELF_REPO });
    if (!run) return unverified();
    return this.isolation.verifyRepair(task, run).catch(unverified);
  }

  /** What a repair brings onto the tip it was repaired against (ADR-0055 D14); throws where git cannot say, so nothing lands on a guess. */
  repairPaths(task: Task): Promise<string[]> {
    return this.isolation.repairPaths?.(task, this.requireRun()) ?? Promise.resolve([]);
  }

  /**
   * Let go of a task's worktree. `keep` leaves it and its branch for
   * inspection; otherwise both go. A landing still in flight settles first, so
   * the worktree is never torn down underneath its merge. Bound to the run
   * the call was made in, and to the record it found: a plan loaded meanwhile
   * adopts its own run, and a start since makes its own record, which share
   * this task id and are not this release's to touch, even one made while
   * the release waits its turn behind that start's prepare. What it finds is
   * marked in flight as the call is made, before anything awaits, so a spawn
   * that resumes meanwhile waits for its end's decision to be carried out;
   * the record counts as reached only once the release goes through.
   */
  release(taskId: string, opts: { keep: boolean }, landing?: Promise<unknown> | null): Promise<void> {
    const run = this.run;
    const found = run?.tasks[taskId];
    const releasing = this.releaseFound(run, taskId, found, opts, landing);
    if (found) this.reaching.set(found, Promise.allSettled([this.reaching.get(found), releasing]));
    return releasing;
  }

  private async releaseFound(run: IsolationRun | null, taskId: string, found: IsolationTaskRecord | undefined, opts: { keep: boolean }, landing?: Promise<unknown> | null): Promise<void> {
    await landing;
    const record = run?.tasks[taskId];
    if (!run || !record || (found && record !== found)) return;
    try {
      this.report(await this.isolation.release(run, taskId, { ...opts, record }));
      if (this.reached.get(record) !== 'landed') this.reached.set(record, opts.keep);
    } catch (err) {
      this.notifications.warn(`Could not clean up the worktree of task ${taskId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.listener.changed(run === this.run ? undefined : run);
  }

  /**
   * Close the open run. An isolated one hands its integration branch over for
   * review — unless everything it landed is merged already, at merge gates or
   * by the run's automatic Merge all, which leaves nothing to hand over, so it
   * is cleared up as a Merge all would have. `merged`: the merge at the run's
   * end has just said that it is, so it is not said again.
   */
  async close({ merged = false }: { merged?: boolean } = {}): Promise<void> {
    const mode = this.mode;
    // An activation in flight does not open the run this ends, but a start a
    // dirty tree parked is still the user's to replay: only a stop or a plan
    // load drops it ({@link interrupt}).
    this.closedActivation = this.activations;
    this.endActivation();
    const run = this.run;
    if (mode !== 'isolated' || !run) return;
    await this.refreshInHead();
    if (this.allMerged(run)) {
      // A child's landed work goes into its delegated task's branch, never the user's (ADR-0055 D12).
      if (!merged) this.tell('info', `Everything this run landed is merged into ${this.inChildPlan ? 'its delegated task\'s branch' : 'your branch'} already.`);
      await this.clearMerged(run);
      return;
    }
    try {
      this.listener.handoff(await this.isolation.handoff(run));
    } catch (err) {
      this.tell('warn', `Could not hand the run's integration branch over: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.listener.changed();
  }

  /**
   * Whether a task's landed work still waits to be merged into the user's
   * branch — what holds an ops or user task at its merge gate (ADR-0020). A
   * task with no record never landed anything to wait for.
   */
  awaitsMerge(taskId: string): boolean {
    const record = this.run?.tasks[taskId];
    return !!record && record.status === 'merged' && !record.inHead;
  }

  /**
   * Look again for landed work the user has merged — by Merge all, or by hand
   * with git — or has taken back out. Resolves true when a mark changed.
   */
  async refreshInHead(): Promise<boolean> {
    const run = this.run;
    if (!run) return false;
    const changed = await this.findLanded(run);
    if (changed) this.listener.changed();
    return changed;
  }

  /** Whether any landed work reads as merged: an answer git can take back, if the user takes the merge out. */
  get readsMerged(): boolean {
    return Object.values(this.run?.tasks ?? {}).some((r) => r.status === 'merged' && r.inHead);
  }

  /**
   * Whether changes a task of this plan made are in the user's checkout by a
   * merge. A run whose tasks changed nothing also clears up as merged, so
   * {@link mergedRun} does not say it. Remembered past the record a full merge
   * clears, until another plan is loaded.
   */
  get mergedIntoCheckout(): boolean {
    return this.sawLandedMerge;
  }

  /** Mark the run's landed work as git finds it now; true when a mark changed. */
  private async findLanded(run: IsolationRun): Promise<boolean> {
    if (!Object.values(run.tasks).some((r) => r.status === 'merged')) return false;
    const changed = await this.isolation.findInHead(run).catch((): string[] => []);
    // Every record, not the changed ones alone: a saved run comes back already marked.
    if (Object.values(run.tasks).some((r) => r.inHead && landedWork(run, r.taskId))) this.sawLandedMerge = true;
    return changed.length > 0;
  }

  /** The run landed something and every landing is in the user's HEAD. */
  private allMerged(run: IsolationRun): boolean {
    return Object.values(run.tasks).some((r) => r.status === 'merged') && handoffOf(run).landed.length === 0;
  }

  /**
   * The tracked state of the workspace as an attempt whose tree is checked
   * starts (see `attemptKind.checksTree`), for {@link filesChangedSince}
   * (ADR-0020). Null where the check does not run: a run that shares the
   * workspace root, where every task's edits land in it, or a workspace git
   * cannot isolate at all.
   */
  async snapshotWorkspace(): Promise<TreeSnapshot | null> {
    if (this.mode === 'shared') return null;
    const root = this.workspaceRoot();
    if (!this.isolating) {
      const availability = await this.isolation.isActive(root).catch((): null => null);
      if (!availability || (!availability.active && availability.reason !== 'dirty')) return null;
    }
    return this.isolation.snapshotTree(root, this.run?.sharedRepos ?? []).catch((): null => null);
  }

  /** Tracked files changed since `snapshot`; none when the run has since gone on in the workspace root. */
  async filesChangedSince(snapshot: TreeSnapshot | null): Promise<string[]> {
    if (!snapshot || this.mode === 'shared') return [];
    return this.isolation.changedSince(this.workspaceRoot(), snapshot).catch((): string[] => []);
  }

  /**
   * Put `paths` back to what `snapshot` recorded, once their diff is saved
   * under the state directory as `name`.patch, so a revert that should not have
   * been loses nothing (ADR-0020). Nothing is reverted when the diff cannot
   * be read or kept. `patch` is the saved file's absolute path, which a change
   * task in a worktree can read too; `left` the paths that still differ.
   */
  async revertSince(snapshot: TreeSnapshot, paths: readonly string[], name: string): Promise<{ patch: string; left: string[] } | null> {
    const root = this.workspaceRoot();
    const diff = await this.isolation.diffSince(root, snapshot, paths).catch((): null => null);
    if (diff === null) return null;
    const base = this.stateRoot ?? root;
    const relative = path.join(STATE_DIR, 'reverted', `${name}.patch`);
    try {
      ensureStateDirIgnored(base);
      fs.mkdirSync(path.join(base, STATE_DIR, 'reverted'), { recursive: true });
      fs.writeFileSync(path.join(base, relative), diff);
    } catch {
      return null;
    }
    const left = await this.isolation.restoreSince(root, snapshot, paths).catch((): string[] => [...paths]);
    return { patch: path.join(base, relative), left };
  }

  /**
   * A stop or a plan load: the open run ends without a handoff and a parked
   * start is dropped. `keepOpen` spares a run the scheduler is still driving.
   */
  interrupt(opts: { keepOpen?: boolean } = {}): void {
    if (!opts.keepOpen) this.endActivation();
    this.blockedStart = null;
  }

  private endActivation(): void {
    this.mode = null;
    this.fromLastCommit = false;
    this.activations++;
    this.opening = null;
  }

  /**
   * Mark which added task resolves which conflict. The resolver merges the
   * conflicted task's branch by hand in its own worktree; once that lands, the
   * conflicted task can land in turn — through the same merge, so a resolver
   * that did not really bring it along conflicts again instead of being taken
   * at its word.
   */
  linkResolver(resolverId: string, conflictedId: string): void {
    this.resolvers[resolverId] = conflictedId;
    this.listener.changed();
  }

  /** The conflicted task a landed resolver was added for, forgotten as it is returned. */
  takeResolver(resolverId: string): string | undefined {
    const conflictedId = this.resolvers[resolverId];
    if (!conflictedId) return undefined;
    delete this.resolvers[resolverId];
    this.listener.changed();
    return conflictedId;
  }

  /** The tasks added to resolve this task's conflict: one, but for a plan saved before that was the rule (ADR-0015). */
  resolversOf(conflictedId: string): string[] {
    return Object.keys(this.resolvers).filter((id) => this.resolvers[id] === conflictedId);
  }

  /** The paths a task's branch changed since its base, as `changeNames` calls them, `both` asking for both names of each. Throws where they cannot be read: a verdict that rests on them fails closed (ADR-0055 D6). */
  async changedPaths(taskId: string, names: 'both' | true = true): Promise<string[]> {
    const read = await this.taskDiff(taskId, { names });
    if (!read.available) throw new Error(read.reason);
    return read.text.split('\0').filter(Boolean);
  }

  /** Where the task's unlanded work was last kept on a branch as a worktree of it was removed; undefined when none was. */
  keptWorkOf(taskId: string): readonly PreservedWork[] | undefined {
    return this.keptWork.get(taskId);
  }

  /** The branch this run's work lands on, which a board's files are compared with (ADR-0057 R9). */
  get integrationBranch(): string | undefined {
    const repos = this.run?.repos ?? [];
    return (repos.find((repo) => repo.path === SELF_REPO) ?? repos[0])?.integrationBranch;
  }

  /** See {@link IWorktreeIsolation.takenOut}: of the last landing in each repository, which holds those before it. `tasks`: in the order they ended. */
  async mergeTakenOut(tasks: readonly Readonly<Task>[]): Promise<boolean> {
    const last = new Map(tasks.flatMap(landingsKept).map((landing) => [landing.repo, landing]));
    return await this.isolation.takenOut?.(this.workspaceRoot(), [...last.values()]).catch(() => false) ?? false;
  }

  /** The tasks whose merge the person took back out, by id; see {@link IWorktreeIsolation.landingsOut}. Null where git cannot be asked. */
  async tasksTakenOut(tasks: readonly Readonly<Task>[]): Promise<ReadonlySet<string> | null> {
    const kept = tasks.map((task) => ({ id: task.id, landings: landingsKept(task) }));
    const out = await this.isolation.landingsOut?.(this.workspaceRoot(), kept.flatMap(({ landings }) => landings)).catch(() => null);
    if (!out) return null;
    const merges = new Set(out.map(({ repo, merge }) => `${repo} ${merge}`));
    return new Set(kept.filter(({ landings }) => landings.some(({ repo, merge }) => merges.has(`${repo} ${merge}`))).map(({ id }) => id));
  }

  /** See {@link IWorktreeIsolation.blobOn}. */
  async blobOn(branch: string, file: string): Promise<string | null | undefined> {
    return this.isolation.blobOn?.(this.workspaceRoot(), branch, file).catch(() => undefined);
  }

  /**
   * What a person or the planner is shown of a task's changes: {@link taskDiff},
   * and past it, where no record is left, the merges the task landed as. A
   * verdict reads {@link taskDiff} alone: its work is never a landed commit.
   */
  async shownDiff(task: Readonly<Task>, options: TaskDiffRead): Promise<TaskDiffResult> {
    const read = await this.taskDiff(task.id, options);
    if (read.available) return read;
    // A shared run holds no record of any task, but one landed before it still has its merges.
    const unrecorded = read.cause === 'no-run' || read.cause === 'no-record' || (read.cause === 'not-attributable' && landingsKept(task).length > 0);
    if (!unrecorded) return read;
    const landed = this.isolation.landedDiff;
    return diffWithoutRecord(task, { runOpen: this.run !== null, merged: this.mergedRun !== null }, landed && ((landings) => landed.call(this.isolation, this.workspaceRoot(), landings, options)));
  }

  async taskDiff(taskId: string, options: TaskDiffRead): Promise<TaskDiffResult> {
    // Only a run decided shared is said to be one: a task still preparing its worktree has no record yet either.
    if (this.mode === 'shared') return taskDiffUnavailable('not-attributable', TASK_DIFF_SHARED);
    if (!this.run) return taskDiffUnavailable('no-run', TASK_DIFF_NO_RUN);
    if (!this.run.tasks[taskId]) return taskDiffUnavailable('no-record', TASK_DIFF_NO_RECORD);
    if (!this.isolation.taskDiff) return taskDiffUnavailable('error', 'Task diff is not available: this run\'s isolation cannot read one.');
    return this.isolation.taskDiff(this.run, taskId, options);
  }

  async reviewDiff(): Promise<string> {
    return this.isolation.reviewDiff(this.requireRun());
  }

  /**
   * "Merge all": the run's integration branches into whatever the user has
   * checked out, in every repo or none. During a run it merges what has
   * landed so far and the run goes on (ADR-0020): its branches stay for the
   * tasks still to land. Once a settled run merged everything, it has nothing
   * left to hand over, so it is cleared up and forgotten; a branch the user's
   * HEAD somehow does not contain stays for the next run's sweep.
   * `says`: how much of how it went is said here, which is what whoever asked
   * does not say itself (ADR-0029): nothing, all of it, or only which work
   * landed through a repair. `follow`: what follows from how
   * git went, before it is said and a settled run is cleared up.
   */
  async merge(says: (result: IsolationMergeResult) => 'all' | 'repairs' | 'none' = () => 'all', follow: (result: IsolationMergeResult) => Promise<IsolationMergeResult> = (result) => Promise.resolve(result)): Promise<IsolationMergeResult> {
    const run = this.requireRun();
    const repaired = repairedLanded(handoffOf(run));
    const result = await follow(await this.isolation.mergeIntoCheckedOut(run, this.takeIn(run).takeIn));
    const branch = handoffBranchName(run);
    const group = run.repos.some((r) => r.path !== SELF_REPO);
    const { level, message } = describeMergeResult(result, branch, group, repaired, this.inChildPlan);
    const said = says(result);
    if (said === 'all') this.tell(level, message);
    else if (said === 'repairs' && repaired.length > 0) this.tell('info', repairedNotice({ landed: repaired }).trim());
    if (result.outcome !== 'merged') return result;
    await this.refreshInHead();
    if (!this.isOpen) await this.clearMerged(run);
    return result;
  }

  /** The words for a merge of the run in force; see {@link mergeWording}. */
  mergeWords(): MergeWording {
    const { run } = this;
    if (!run) return mergeWording('the run\'s branch', false, [], this.inChildPlan);
    return mergeWording(handoffBranchName(run), run.repos.some((r) => r.path !== SELF_REPO), repairedLanded(handoffOf(run)), this.inChildPlan);
  }

  /** What would keep Merge all back now, merging nothing; null where the isolation cannot tell without merging, or no run is isolated. */
  async mergeBlocks(): Promise<IsolationMergeBlock[] | null> {
    const { run } = this;
    if (!run || !this.isolation.mergeBlocks) return null;
    return this.isolation.mergeBlocks(run);
  }

  /** The commit each repo of the run has checked out; null where the isolation cannot read it, or no run is isolated. */
  async checkedOutHeads(): Promise<Record<string, string> | null> {
    const { run } = this;
    if (!run || !this.isolation.checkedOutHeads) return null;
    return this.isolation.checkedOutHeads(run);
  }

  /** What git says of landed work a revert would take; see {@link IWorktreeIsolation.readLanded}. */
  readLanded(taskIds: readonly string[]): Promise<LandedWork> {
    return this.isolation.readLanded(this.requireRun(), taskIds);
  }

  /**
   * Revert tasks' landings on the integration branches (ADR-0054). The record
   * is reported changed once the tips are set and before the first commit,
   * again as each commit is made, so a crash leaves it to tell them from
   * anyone's, and once it settles. Bound to the run it was
   * asked in: a plan loaded meanwhile has records of its own under these ids,
   * and is saved without what this would write to that run's branches, so it
   * stops the revert and leaves them as they were.
   */
  async revert(taskIds: readonly string[], watch: Omit<RevertWatch, 'persist'>): Promise<IsolationRevertResult> {
    const run = this.requireRun();
    const result = await this.isolation.revert(run, taskIds, {
      refusal: () => (run === this.run ? watch.refusal() : PLAN_REPLACED_REVERT),
      persist: () => this.listener.changed(run === this.run ? undefined : run),
      settled: (reverted) => { if (run === this.run) watch.settled(reverted); },
    });
    this.listener.changed(run === this.run ? undefined : run);
    return result;
  }

  /**
   * Worktrees and task branches go; the integration branch and the record stay
   * for review and merge. Refused while a task of the run is still live.
   */
  async cleanup(): Promise<void> {
    const run = this.requireRun();
    this.refuseWhileLive(run);
    this.report(await this.isolation.discard(run, { integration: 'keep' }));
    this.endResolvers();
    this.listener.ended();
    this.listener.changed();
  }

  /**
   * The run and everything it made go, and the plan forgets it; the next run
   * starts afresh. Refused while a task of the run is still live.
   */
  async discard(): Promise<void> {
    const run = this.requireRun();
    this.refuseWhileLive(run);
    const removal = await this.isolation.discard(run, { integration: 'delete' });
    this.report(removal);
    // The record is the only pointer to a worktree that was left in place, held open or refused for any other reason: the run stays recorded, and a second discard finishes it once that is dealt with.
    if (removal.refused.length > 0) {
      const kept = removal.preserved.map((p) => p.branch);
      this.tell('warn', `The run stays recorded, since a worktree could not be deleted now: discard it again once what left it in place is dealt with.${kept.length > 0 ? ` Its work is kept on ${kept.length === 1 ? 'branch' : 'branches'} ${kept.join(', ')}.` : ''}`);
      this.listener.changed();
      return;
    }
    this.forget(run);
  }

  /** The records of tasks still live, whose worktrees no clean-up of the whole run may take. */
  private liveRecords(run: IsolationRun): IsolationTaskRecord[] {
    const live = this.liveTasks();
    return Object.values(run.tasks).filter((r) => live.has(r.taskId));
  }

  private refuseWhileLive(run: IsolationRun): void {
    const live = this.liveRecords(run);
    if (live.length === 0) return;
    const one = live.length === 1;
    throw new PlanEditError(`${tasksNamed(live)} ${one ? 'is' : 'are'} still running or waiting on you, so ${one ? 'its worktree stays' : 'their worktrees stay'}. Let ${one ? 'it' : 'them'} finish, or retry or mark ${one ? 'it' : 'them'} complete, first.`);
  }

  /**
   * Clear a settled run up once everything it landed is merged — and only
   * when nothing else is left in it: a live task, a worktree holding work
   * the user's branch lacks, or one a start held at launch left, keeps the whole
   * run, worktrees and branches. A held start's worktree may hold nothing,
   * but cleared up, its run would give any start a new one from HEAD, which
   * {@link spentRun} leaves to a person's own start of a task in a worktree
   * (ADR-0028).
   */
  private async clearMerged(run: IsolationRun): Promise<void> {
    // A plan loaded, or a start opened, while the merge went decides about this run itself.
    if (this.run !== run || this.isOpen) return;
    const holdouts = await this.holdouts(run);
    if (this.run !== run || this.isOpen) return;
    const live = this.liveRecords(run);
    const left = holdouts.filter((r) => !live.includes(r));
    const held = left.filter((r) => r.status === 'active');
    const unlanded = left.filter((r) => r.status !== 'active');
    if (left.length > 0 || live.length > 0) {
      const why = [
        ...(live.length > 0 ? [`${tasksNamed(live)} ${live.length === 1 ? 'is' : 'are'} still running or waiting on you`] : []),
        ...(unlanded.length > 0 ? [`${tasksNamed(unlanded)} ${unlanded.length === 1 ? 'holds' : 'hold'} work that has not landed`] : []),
        ...(held.length > 0 ? [`${tasksNamed(held)} ${held.length === 1 ? 'was' : 'were'} held at ${held.length === 1 ? 'its' : 'their'} start`] : []),
      ];
      const one = live.length + left.length === 1;
      this.tell('info', `The run is not cleared up: ${why.join(', and ')}, so ${one ? 'its worktree stays' : 'their worktrees stay'}, and so do the run's branches.`);
      return;
    }
    // The record goes before git deletes the run's worktrees and branches, as
    // an adopted run's does: a start that comes in meanwhile mints a fresh run
    // from HEAD, which stays in force, instead of continuing this one.
    const adoption = this.adoptions;
    const resolvers = this.resolvers;
    this.run = null;
    this.closedRun = run;
    this.resolvers = {};
    this.merged = run.id;
    const discarded = await this.discardMerged(run);
    // A plan loaded meanwhile has a record of its own.
    if (this.adoptions !== adoption) return;
    if (this.run !== null) {
      // That start's run is the plan's now; only the links to this one's branches end.
      if (Object.keys(resolvers).length > 0) this.listener.resolversEnded(Object.keys(resolvers));
      this.endBranchRepair(run);
      return;
    }
    this.resolvers = resolvers;
    // Refused: the record is the one pointer to what could not be let go.
    if (!discarded) { this.run = run; this.merged = null; return; }
    this.forget(run, run.id);
  }

  /**
   * The records that keep a settled run from being cleared up: live, a held
   * start's, a child's code root, one with unrecovered work, or one that did
   * not land and still holds work the user's branch lacks. A stopped, failed
   * or cancelled attempt's kept worktree that is clean and merged is left over,
   * not held, whatever its status says.
   */
  private async holdouts(run: IsolationRun): Promise<IsolationTaskRecord[]> {
    const live = this.liveTasks();
    const held: IsolationTaskRecord[] = [];
    for (const record of Object.values(run.tasks)) {
      if (live.has(record.taskId)) held.push(record);
      else if (record.status === 'merged') continue;
      else if (record.status === 'active' || record.childSession || (record.continuationWork?.length ?? 0) > 0) held.push(record);
      else if (await this.isolation.holdsUnmergedWork(run, record).catch(() => true)) held.push(record);
    }
    return held;
  }

  /** The run's worktrees and merged branches go; false, said, when git would not let them. */
  private async discardMerged(run: IsolationRun): Promise<boolean> {
    try {
      this.report(await this.isolation.discard(run, { integration: 'delete-merged' }));
      return true;
    } catch (err) {
      this.tell('warn', `Merged, but could not clean up the run's worktrees and branches: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** Say what a removal kept back instead of deleting: where the work went, or which worktree stayed. */
  private report(removal: IsolationRemoval): void {
    const byOwner = new Map<string, PreservedWork[]>();
    for (const kept of removal.preserved) {
      const key = kept.task?.taskId ?? `${kept.repo}:${kept.branch}`;
      byOwner.set(key, [...(byOwner.get(key) ?? []), kept]);
    }
    for (const kept of byOwner.values()) {
      if (kept[0].task) this.keptWork.set(kept[0].task.taskId, kept);
      this.tell('warn', preservedNotice(kept));
    }
    for (const { worktree, reason, task, busy } of removal.refused) this.tell('warn', refusedNotice(worktree, reason, task, process.platform, busy === true));
  }

  /** The branches the links' resolvers would merge have gone: the links go, and the scheduler is told of the tasks left. */
  private endResolvers(): void {
    const ended = Object.keys(this.resolvers);
    this.resolvers = {};
    if (ended.length > 0) this.listener.resolversEnded(ended);
  }

  private endBranchRepair(run: IsolationRun): void {
    const last = run.branchRepairs?.at(-1);
    if (last) this.listener.branchRepairEnded(last.taskId);
  }

  /** The run goes from the plan; `merged` names it as {@link mergedRun} when everything it landed was merged. */
  private forget(run: IsolationRun, merged?: string): void {
    this.run = null;
    this.closedRun = run;
    this.endResolvers();
    this.endBranchRepair(run);
    this.merged = merged ?? null;
    this.listener.ended();
    this.listener.changed();
    this.listener.closed();
  }

  /** `spent` is the plan's run when {@link spentRun} found nothing left in it, which a new run replaces. */
  private async assess(root: string, spent: IsolationRun | null = null): Promise<RunDecision> {
    const availability = await this.isolation.isActive(root);
    const run = this.continuableRun(root);
    const continued = run === spent ? null : run;
    const continuing = continued !== null;
    // A continued run keeps the group it started with.
    if (availability.active) {
      const layout = continued ? layoutOf(continued) : { repos: availability.repos ?? [SELF_REPO], shared: availability.shared ?? [] };
      return { mode: 'isolated', continuing, layout };
    }
    // A continued run's base is already fixed, so edits the user has made in
    // their own tree since cannot change what its tasks start from.
    if (availability.reason === 'dirty') {
      if (continued) return { mode: 'isolated', continuing, layout: layoutOf(continued) };
      // At Act nobody is there to choose, and a run from committed HEAD touches nothing of theirs: landing
      // is in Ordewell's own worktrees, and Merge all will not merge over a file they are editing.
      const fromHead = availability.fromHead;
      // Below Act the same run is the user's to choose, where it shares no repo live that holds their edits.
      const offered = fromHead !== undefined && fromHead.live === undefined;
      // A retry of a run whose work is still unmerged is that run going on, though its records have gone: the choice holds.
      const chosen = this.fromLastCommit || (spent === null && this.run?.workspaceRoot === root && this.run.fromLastCommit === true);
      if (fromHead && offered && chosen) return { mode: 'isolated', continuing: false, layout: fromHead.layout, dirtyFiles: fromHead.dirtyFiles, fromLastCommit: true };
      if (fromHead && this.actsForUser()) return { mode: 'isolated', continuing: false, layout: fromHead.layout, dirtyFiles: fromHead.dirtyFiles };
      return { mode: 'blocked', repos: availability.repos ?? [], fromLastCommit: offered };
    }
    return { mode: 'shared', reason: availability.reason, repos: availability.repos ?? [] };
  }

  private async activate(resume: () => Promise<void>, activation: number, consent: boolean): Promise<IsolationStart> {
    const root = this.workspaceRoot();
    const decision = await this.assess(root, consent ? await this.spentRun(root) : null);
    const interrupted = () => activation !== this.activations;
    // Only a close with nothing after it: a stop or a plan load since has the last word.
    const ended = (): 'interrupted' | 'closed' => activation === this.closedActivation && this.activations === activation + 1 ? 'closed' : 'interrupted';
    if (interrupted()) return ended();
    if (decision.mode === 'blocked') {
      this.blockedStart = resume;
      this.turnedAway += 1;
      this.blockedRepos = decision.repos;
      this.lastCommitOffered = decision.fromLastCommit;
      this.listener.blocked(decision.repos);
      return 'blocked';
    }
    if (decision.mode === 'shared') {
      if (this.fromLastCommit) return this.refuseLastCommit(sharedReason(decision.reason));
      this.tell('info', sharedRootNotice(decision.reason, decision.repos));
      this.begin('shared');
      this.checkInstalls();
      return this.decision;
    }
    const refusal = await this.isolation.commitRefusal?.(root, decision.layout.repos);
    if (interrupted()) return ended();
    if (refusal) {
      this.fromLastCommit = false;
      return this.refuse(`No task was started, since Ordewell commits each task's work as it lands: ${refusal}. Start again once git can commit.`, 'git has no name and address to commit with here.');
    }
    if (!decision.continuing) {
      try {
        const edited = decision.fromLastCommit ? Object.keys(decision.dirtyFiles ?? {}) : undefined;
        if (!(await this.mint(root, interrupted, edited)) || interrupted()) return ended();
      } catch (err) {
        if (interrupted()) return ended();
        // Not git's refusal: another host holds this session, or a child's root (ADR-0049, ADR-0055 D13), and a run without worktrees would change what it holds.
        if (err instanceof SessionHeldError) throw err;
        // Git can still refuse every repo of the group once a run is minted — the one check `isActive` cannot make.
        const why = err instanceof Error ? err.message : String(err);
        if (this.fromLastCommit || decision.fromLastCommit) {
          this.listener.changed();
          return this.refuseLastCommit(why);
        }
        this.tell('info', `${why}: ${SHARED_ROOT_TAIL}`);
        this.listener.changed();
        this.begin('shared');
        this.checkInstalls();
        return this.decision;
      }
    }
    this.begin('isolated');
    this.checkInstalls();
    if (decision.dirtyFiles) this.tell('info', decision.fromLastCommit ? LAST_COMMIT_STARTED : dirtyStartNotice(decision.dirtyFiles));
    await this.sweep();
    if (interrupted()) return ended();
    await this.sayGitShortfall();
    if (interrupted()) return ended();
    return this.decision;
  }

  /** The choice goes with the start it was made for: the next one asks again. */
  private refuseLastCommit(why: string): IsolationRefused {
    this.fromLastCommit = false;
    return this.refuse(lastCommitRefused(why), 'the run cannot start from your last commit.');
  }

  /** The scheduler tells only the notifications of a start it is refused, which a daemon has none of. */
  private refuse(refused: string, brief: string): IsolationRefused {
    this.listener.notice('error', refused);
    return { refused, brief };
  }

  private begin(mode: 'isolated' | 'shared'): void {
    this.open();
    this.mode = mode;
    // This run's own merges are what count from here: a shared one has none to make.
    this.merged = null;
  }

  /** What earlier runs left merged in the group goes; a failure here is worth a word, never a stopped run. */
  private async sweep(): Promise<void> {
    if (!this.run) return;
    try {
      await this.isolation.sweep(this.run);
    } catch (err) {
      this.tell('warn', `Could not clear merged branches of earlier runs: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * The plan's run carries on while it still has any record: anything landed
   * means a resumed plan's dependents must start from a tip that holds their
   * predecessors' work, and anything held — a kept attempt, a conflict, a
   * repair — is work the user may still want, which a fresh run's mint would
   * delete. So does one whose ledger names a landing no record speaks for any
   * more, as a held start of the task that landed leaves it, since records
   * alone never say a run is spent ({@link spentRun}). Only a run with no
   * records but superseded attempts, and nothing landed, is superseded, and
   * not one that reverted the tasks it had: a retry starts from its tip
   * (ADR-0054). A record that names a child holds a code root, on a path that
   * child's own run is tied to, whether or not a Stop has yet taken it off
   * `active` (ADR-0055 D17). So does one of a task {@link interrupted}.
   */
  private continuableRun(root: string): IsolationRun | null {
    const run = this.run;
    return run && run.workspaceRoot === root && (hasReverted(run) || hasLedgeredLanding(run) || Object.values(run.tasks).some((r) => r.status !== 'active' || r.childSession || this.interrupted.has(r.taskId))) ? run : null;
  }

  /**
   * The plan's run, when nothing is left in it a new run would lose: no record
   * holds anything ({@link leavesNothing}), and git finds every repository's
   * integration tip in the user's branch, which records alone cannot say: a
   * retry drops a landed task's record, and its landing stays on the branch.
   * Asked by a person's own start as it decides the run, and by no other:
   * continued, the run keeps a base the user's branch has moved past, and a
   * start held for configuration one of its tasks landed is held again at
   * each start. A new run from a branch that holds the configuration, which a
   * person starts, is how they consent to it (ADR-0028), so the next run is
   * minted from HEAD, as after a reload (ADR-0013), and its base holds that
   * configuration. A start that does not ask continues a run that can be
   * continued, where the hold stands. A
   * run that reverted a task is spent the same way: its reverts are on the
   * integration branch git finds in HEAD, and the record of a later attempt
   * the revert left is a kept one, which keeps the run (ADR-0054). One whose
   * landing was cut short continues: its branch holds what HEAD may not.
   */
  private async spentRun(root: string): Promise<IsolationRun | null> {
    const run = this.continuableRun(root);
    if (!run || run.landing) return null;
    if (!(await this.leavesNothing(run)) || this.run !== run) return null;
    const held = await this.isolation.userBranchHolds(run).catch(() => false);
    return this.run === run && held ? run : null;
  }

  /**
   * Whether the run's records hold nothing a new run would lose: no task
   * live, no record off `active` but landed ones, none that seats a child,
   * whose code root its worktree is (ADR-0055 D17), or keeps branches a
   * conflict's fall-back left, and no `active` one whose branch or worktree
   * git finds work in. An `active` one with neither is an attempt that ended
   * with its worktree as it was cut, as a start held at launch leaves one
   * (ADR-0028). What the run landed is git's to say ({@link spentRun}).
   */
  private async leavesNothing(run: IsolationRun): Promise<boolean> {
    const live = this.liveTasks();
    for (const record of Object.values(run.tasks)) {
      if (live.has(record.taskId) || record.childSession || (record.continuationWork?.length ?? 0) > 0) return false;
      if (record.status === 'merged') continue;
      if (record.status !== 'active' || this.interrupted.has(record.taskId)) return false;
      if (await this.isolation.holdsUnlandedWork(run, record).catch(() => true)) return false;
    }
    return true;
  }

  /**
   * A run with no records at all holds only superseded attempts, so it goes —
   * but its integration branch only where the user's HEAD contains it, as does
   * that of a run that cannot be continued for another reason (it ran from a
   * different workspace path, or the user's branch holds all it landed): only
   * the user gives landed work up.
   *
   * False when `interrupted` came while git was minting: a newer activation
   * may be minting its own run, so this one is never installed over it, and
   * is discarded rather than left as branches no record names.
   *
   * `edited`, in a run the user started from their last commit, is the repos
   * that hold their edits: throws where git would share one of them live.
   */
  private async mint(root: string, interrupted: () => boolean, edited?: readonly string[]): Promise<boolean> {
    const previous = this.run;
    const live = previous ? this.liveRecords(previous) : [];
    if (previous && live.length > 0) {
      this.tell('warn', `The last run's worktrees are left in place: ${tasksNamed(live)} ${live.length === 1 ? 'is' : 'are'} still running or waiting on you there.`);
    } else if (previous) {
      // Not decided from the records: a retry drops a landed task's, and the branch then holds work no record names. A branch with nothing landed is behind HEAD, so this deletes it too.
      const removal = await this.isolation.discard(previous, { integration: 'delete-merged' }).catch(() => null);
      if (removal) this.report(removal);
    }
    if (this.run === previous) this.run = null;
    if (interrupted()) return false;
    const own = this.sessionId();
    const tree = this.treeId();
    const run = await this.isolation.startRun(root, this.stateRoot, own ? { session: tree, ...(tree !== own ? { child: own } : {}) } : undefined);
    if (own) run.session = own;
    if (interrupted()) {
      await this.isolation.discard(run, { integration: 'delete' }).catch(() => null);
      return false;
    }
    const refused = run.sharedRepos.filter((repo) => edited?.includes(repo));
    if (refused.length > 0) {
      await this.isolation.discard(run, { integration: 'delete' }).catch(() => null);
      throw new Error(`git refused a worktree in ${refused.join(', ')}`);
    }
    if (edited) run.fromLastCommit = true;
    this.run = run;
    this.resolvers = {};
    this.reportedCopies.clear();
    this.reportedSetupFailures.clear();
    this.listener.changed();
    const shared = sharedPathsNotice(run);
    if (shared) this.tell('info', shared);
    return true;
  }

  private reportCopies(copied: string[]): void {
    const fresh = copied.filter((p) => !this.reportedCopies.has(p));
    if (fresh.length === 0) return;
    for (const p of fresh) this.reportedCopies.add(p);
    const one = fresh.length === 1;
    this.tell(
      'warn',
      `${fresh.join(', ')} could not be linked into task workspaces (a hard link is impossible there), so each task gets ${one ? 'a copy' : 'copies'}: edits to ${one ? 'it' : 'them'} stay in the task.`,
    );
  }

  private reportSetupFailures(failures: SetupFailure[]): void {
    for (const { repo, detail } of failures) {
      if (this.reportedSetupFailures.has(repo)) continue;
      this.reportedSetupFailures.add(repo);
      const where = repo === SELF_REPO ? 'this repository' : `repository \`${repo}\``;
      // exec's message opens with "Command failed: <the command>"; the line after it is the cause.
      const cause = detail.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('Command failed:'))[0];
      this.tell(
        'warn',
        `The worktree setup command (ordewell.worktreeSetupCommand or ORDEWELL_WORKTREE_SETUP) failed in ${where}, so its task worktrees use the default links instead${cause ? `: ${cause}` : ''}`,
      );
    }
  }

  /** Said at the first isolated run, where Ordewell first leans on git and where `git-missing` is said; a child's parent has said it already. */
  private async sayGitShortfall(): Promise<void> {
    if (this.gitShortfallSaid || this.stateRoot) return;
    this.gitShortfallSaid = true;
    const shortfall = await this.isolation.gitShortfall().catch((): null => null);
    if (shortfall) this.tell('warn', shortfall);
  }

  /**
   * Check each repository's install as an attempt of `taskId` ends, and warn
   * of one that is no longer whole, naming every task running since it was
   * (ADR-0013). Synchronous file reads only; it holds nothing.
   */
  checkInstallsAfter(taskId: string): void {
    this.checkInstalls(taskId);
  }

  /**
   * `attempt` is about to run an agent where the repositories' own git config
   * is in its reach, in a worktree as in the shared root: what is there now is
   * held for its end ({@link settleGitConfig}).
   */
  watchGitConfig(attempt: object, title: string): void {
    const watch = this.isolation.configWatch;
    if (!watch) return;
    const run = this.isolating ? this.run : null;
    const repos = run ? [...this.repoRoots, ...run.shared.map((repo) => ({ path: repo, root: path.join(run.workspaceRoot, repo) })).filter((shared) => hasGitEntry(shared.root))] : this.reposByFiles();
    watch.begin(repos.map((repo) => repo.root), attempt);
    this.configWatched.set(attempt, { title, repos });
  }

  /** A call of the attempt's agent, whose arguments show what it set there itself. */
  noteConfigCall(attempt: object, args: unknown): void {
    if (this.configWatched.has(attempt)) this.isolation.configWatch?.noteCall(attempt, args);
  }

  /**
   * The attempt's agent is done: before its work lands, so Ordewell's own
   * commits carry the user's identity, one it changed is put back, and what
   * changed is told. Answers what its task's result says of it; null at once
   * where nothing changed, or for an attempt settled already.
   */
  settleGitConfig(attempt: object): Promise<string | null> | null {
    const watching = this.configWatched.get(attempt);
    const watch = this.isolation.configWatch;
    if (!watching || !watch) return null;
    this.configWatched.delete(attempt);
    const ended = watch.end(watching.repos.map((repo) => repo.root), attempt);
    return ended && ended.then((changes) => this.tellGitConfig(`While task "${watching.title}" ran`, watching.repos, changes));
  }

  /** The same for the tasks of a process that died before they ended, as a session opens here. */
  private recoverGitConfig(): Promise<unknown> | null {
    const repos = this.reposByFiles();
    const recovered = this.isolation.configWatch?.recover(repos.map((repo) => repo.root));
    return recovered ? recovered.then((changes) => this.tellGitConfig('Before this session opened', repos, changes)).catch(() => undefined) : null;
  }

  private tellGitConfig(when: string, repos: readonly { path: string; root: string }[], changes: readonly GitConfigChange[]): string | null {
    const notices = changes.map((change) => {
      const repo = repos.find(({ root }) => root === change.root)?.path ?? SELF_REPO;
      return gitConfigNotice(when, change, repo === SELF_REPO ? "your repository's git config" : `the git config of \`${repo}\``);
    });
    for (const notice of notices) this.tell('warn', notice);
    return notices.length > 0 ? notices.join('\n') : null;
  }

  private reposByFiles(): { path: string; root: string }[] {
    const root = this.workspaceRoot();
    return workspaceRepoGroup(root, this.listedRepos()).map((repo) => ({ path: repo, root: path.join(root, repo) }));
  }

  /** `workspaceRepos`; a host's hand-made config may leave it out, which names none, as when it is empty. */
  private listedRepos(): readonly string[] {
    const listed: readonly string[] | undefined = this.config.workspaceRepos;
    return listed ?? [];
  }

  /** At a run's start, without `ended`: every install is checked afresh. */
  private checkInstalls(ended?: string): void {
    // A child's checkout is its delegated task's worktree, whose install is the root's: the root's run checks that.
    if (this.stateRoot !== undefined) return;
    try {
      const root = this.workspaceRoot();
      const roots = this.isolating && this.run ? this.run.repos.map((r) => r.root) : workspaceRepoGroup(root, this.listedRepos()).map((p) => path.join(root, p));
      const labelOf = this.taskLabels();
      const running = [...this.liveTasks()].filter((id) => id !== ended).flatMap((id) => labelOf(id) ?? []);
      const label = ended === undefined ? undefined : labelOf(ended);
      const notices = ended ? this.installs.after(roots, running, label) : this.installs.start(roots, running);
      for (const notice of notices) this.tell('warn', notice);
    } catch (err) {
      // A probe that cannot read is no reason to stop a run.
      this.tell('info', `Could not check the installed dependencies: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private tell(level: IsolationNoticeLevel, message: string): void {
    this.notifications[level](message);
    this.listener.notice(level, message);
  }
}
