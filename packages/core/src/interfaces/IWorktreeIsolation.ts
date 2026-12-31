import type { GitConfigWatch } from '../services/gitConfigWatch';
import type { TaskDiffRead, TaskDiffResult } from '../services/taskDiffRead';
import type { Task } from '../models/Task';
import type { HandoffChange, HandoffCommit, HandoffLanding } from '../models/Handoff';

/**
 * Why isolated execution is unavailable for a workspace. The orchestrator needs
 * the reason, not just a boolean: `dirty` is offered a start from the
 * last commit or an explicit "run without isolation", while the others fall back to the shared
 * workspace root with a one-line notice.
 */
export type IsolationInactiveReason = 'disabled' | 'git-missing' | 'not-git' | 'no-commits' | 'dirty';

/**
 * `repos` names, relative to the workspace, the repositories behind the answer:
 * when active, the ones that will isolate, with `shared` the paths every task
 * will share live — loose entries of the workspace root, or, for a lone
 * repository, the repositories nested inside it; otherwise the dirty ones of a
 * `dirty` group, or the commitless ones of a `no-commits` group. A group of one
 * names none.
 */
export type IsolationAvailability =
  | { active: true; repos?: string[]; shared?: string[] }
  | { active: false; reason: IsolationInactiveReason; repos?: string[]; fromHead?: DirtyGroup };

/**
 * A `dirty` group as a run started from each repository's committed HEAD
 * would isolate it, which a run at Act does rather than wait on the user, and
 * one below Act where the user chooses to start from their last commit:
 * the layout, how many tracked files are uncommitted in each dirty repo,
 * by its path (`.` for the workspace's own), and the repos whose uncommitted
 * work every task would share live: one of the group with no commit, and one
 * nested in a lone repository with changes of its own. Absent when there is none.
 */
export interface DirtyGroup {
  layout: RepoGroupLayout;
  dirtyFiles: Record<string, number>;
  live?: string[];
}

/** The files a landing brought into one repo that the user's checkout there holds uncommitted edits to, by the repo's path. */
export interface UncommittedOverlap {
  repo: string;
  files: string[];
}

/**
 * What a repository's HEAD is. `unborn` is a repository with no commit yet,
 * on `branch`; `unknown` is one git could not be asked about.
 */
export type RepoHead =
  | { kind: 'branch'; branch: string; commit: string }
  | { kind: 'detached'; commit: string }
  | { kind: 'unborn'; branch?: string }
  | { kind: 'unknown' };

/** One repository of the group, as it is right now. */
export interface PreviewRepo {
  /** Relative to the workspace, as everywhere else: `.` for a workspace that is in one repository. */
  path: string;
  head: RepoHead;
  /** Whether tracked files differ from HEAD; absent when not inspected (isolation is off or git is missing). */
  dirty?: boolean;
  /** Only for the lone repository: the workspace-relative path of its top level when the workspace is below it, such as `..`. */
  top?: string;
}

/**
 * What a current look at a workspace says about isolation, for a surface that
 * shows it before any run (ADR-0013, ADR-0014). Every status but `failed`
 * answers as `isActive` would for the same workspace, so the two cannot
 * disagree; only `isActive` at run start is authoritative, and the base
 * branch a run forks from is read again then.
 *
 * - `ready`: code tasks get isolated worktrees from `repos`. A repo with no
 *   commit yet is listed with an `unborn` head and shared instead.
 * - `dirty`: as `ready` once the start-time decision (stash, or run without
 *   isolation) is made; `repos` marks the ones with `dirty`.
 * - `disabled`, `git-missing`, `no-commits`: code tasks run in the workspace.
 * - `no-repo`: nothing in the workspace is a repository (`repos` is empty).
 * - `failed`: git could not be read; says nothing about whether there is a
 *   repository. `error` is the reason.
 *
 * Ops and script tasks use the user's checkout whatever the status.
 */
export interface IsolationPreview {
  status: 'ready' | 'dirty' | 'disabled' | 'git-missing' | 'no-repo' | 'no-commits' | 'failed';
  repos: PreviewRepo[];
  /** What every task would share live, as `IsolationAvailability.shared` names it; empty unless `ready` or `dirty`. */
  shared: string[];
  error?: string;
  /** The folder holds nothing but names that start with a dot, so there is nothing yet to work on. */
  emptyFolder?: true;
  /** A source file was found in it: absent where none was, or where the look gave up. */
  code?: true;
}

/** The read-only look at a workspace's isolation: starts no run and changes nothing in any repository. */
export interface IIsolationPreview {
  /** Never rejects: a failed inspection is a `failed` preview. */
  preview(workspaceRoot: string): Promise<IsolationPreview>;
}

/**
 * Where a run's tasks work, as the planner is told it: the repos of the group
 * and the paths shared live between tasks. A lone repository is `['.']` with
 * nothing shared, unless it holds nested repositories, which are shared live
 * and named in `shared`.
 */
export interface RepoGroupLayout {
  repos: string[];
  shared: string[];
}

export type IsolationOutcome = 'merged' | 'conflict' | 'failed';

/**
 * `active` — worktree exists, a runner may be writing to it.
 * `kept` — released with its worktree and branch preserved for inspection.
 * `conflict` — integration stopped on a merge conflict; worktree and refs kept.
 * `repairing` — a conflict repair (ADR-0015) is working in the kept worktree;
 *   one that ends without landing leaves the task `conflict` again.
 * `failed` — integration hit a git error other than a conflict; refs kept.
 * `merged` — landed on the integration branch; worktree and task branch removed.
 */
export type IsolationTaskStatus = 'active' | 'kept' | 'conflict' | 'repairing' | 'failed' | 'merged';

/** One repo's share of a task: its worktree inside the task workspace. */
export interface IsolationTaskRepo {
  /** Integration tip when this task started; absent in older saved runs. */
  baseRef?: string;
  /** Task branch tip before integration removes it; excludes concurrent landings. */
  taskTip?: string;
  /** Absolute path of this repo's worktree: the task workspace joined with the repo's path. */
  worktree: string;
  /**
   * Paths linked from the real workspace and kept out of the task's commit:
   * the artifacts bootstrapped from the real repo, and a lone repository's
   * nested repositories (`run.shared`). Recorded because a symlink is not
   * matched by an ignore rule such as `node_modules/` and would otherwise be
   * committed.
   */
  linked: string[];
  /** Whether the task brought commits to this repo; unknown until it first integrates. */
  changed?: boolean;
  /**
   * The integration tip right after the task landed here: what the user's
   * HEAD must contain for the task's work to count as merged (ADR-0020).
   */
  landedTip?: string;
  /** What the task's latest landing brought onto this repo's integration branch, as git counts it; absent before it landed here, where git could not say, and in older saved runs. */
  change?: HandoffChange;
  /**
   * The repository runner configuration that landing added, changed or removed
   * here (ADR-0028), named as the launch check names it;
   * absent where it brought none, where git could not say, and in older saved runs.
   */
  config?: string[];
}

export interface IsolationTaskRecord {
  taskId: string;
  order: number;
  title: string;
  /** One branch name, the same in every repo, so a task is one name to look up across the group. */
  branch: string;
  /**
   * Absolute path of the task workspace, holding one worktree per repo at the
   * repo's path. The Runner's cwd is inside it when the workspace is a repo
   * subdirectory; for a group of one it is the worktree.
   */
  workspace: string;
  /** For the task as a whole: landing is atomic across the repos it changed. */
  status: IsolationTaskStatus;
  /** Keyed by repo path. */
  repos: Record<string, IsolationTaskRepo>;
  /** The child session whose code root this worktree is (ADR-0055 D11): what stops a prune taking it from under that child (D17). */
  childSession?: string;
  /** Unrecovered branches from a conflict fallback, so a later continue cannot forget them. */
  continuationWork?: PreservedWork[];
  /**
   * The branches a Continue kept this task's work on while it put it back into
   * the new worktree. Each goes once the task has landed all that is on it;
   * one that did not land is named to the user, unless it was already (`told`).
   */
  continuedFrom?: ContinuedWork[];
  /** The repo whose merge stopped the task from landing, while `status` is `conflict` or `failed`. */
  conflictRepo?: string;
  /**
   * What a `failed` landing stopped on, in words a surface can repeat — a
   * missing worktree is the common one. Cleared by the next landing attempt,
   * so a stale reason cannot outlive the failure it explains.
   */
  landingError?: string;
  /**
   * The repos a `failed` landing stopped on because the task does not declare
   * them (ADR-0014), in the run's repo order; set only by that refusal, and
   * cleared with `landingError`.
   */
  undeclaredWrites?: string[];
  /**
   * Repos it did not declare whose run snapshot (ADR-0014) was found written
   * while it had that snapshot linked, in the run's repo order: its landing
   * refuses them as undeclared writes. Cleared when it lands.
   */
  snapshotWrites?: string[];
  /**
   * The repos of `snapshotWrites` a `failed` landing stopped on, in the run's
   * repo order. Unlike `undeclaredWrites` they hold no kept work: the
   * snapshot was taken again without the write, and which task that had it
   * wrote it no file says. Set only by that refusal, cleared with `landingError`.
   */
  lostSnapshotWrites?: string[];
  /**
   * By repo path, the integration tip of each repo it reads through a
   * snapshot of that tip rather than of the run's start: one a task it
   * depends on, directly or not, had landed in when it was cut (D20).
   * Absent where it read every repo as the run started.
   */
  snapshotTips?: Record<string, string>;
  /**
   * The commit the task's done handoff stated, kept from the landing that
   * first brought it: what Ordewell's own commits for the task are written
   * from (ADR-0013), a repair's merge and every later landing included,
   * though a repair's handoff states none.
   */
  commit?: HandoffCommit;
  /** Repo-relative paths, in `conflictRepo`, that conflicted; set only while `status` is `conflict` or `repairing`. */
  conflictFiles?: string[];
  /**
   * Conflict repairs started for this task (ADR-0015). Counted when one starts,
   * so a crash cannot hand the spent attempt back; absent reads as none.
   */
  repairs?: number;
  /**
   * Keyed by repo path: each changed repo's integration tip when the repair in
   * flight started — what the task branch must contain before it may land.
   * Set only while `status` is `repairing`.
   */
  repairBase?: Record<string, string>;
  /**
   * Every file a repair was started for, across all of them: as `conflictFiles`
   * names it in a group of one, prefixed with its repo's path in a group.
   */
  repairedFiles?: string[];
  /**
   * A read-only task's (ADR-0046): never integrated, and removed whole
   * whenever it is released, whatever its worktrees hold, with nothing kept
   * on a branch and no git run inside them.
   */
  readOnly?: true;
  /**
   * Read from a session file this machine did not write (see `distrustPlan`):
   * no Execute of the user's checked its worktrees out, so git reads them as
   * it does a read-only task's, with the repository's own filters emptied.
   */
  foreign?: true;
  /**
   * Set once the task's landed work is merged into the user's branch in every
   * repo it landed in, by Merge all or by hand — never by a checkout that only
   * stands on the integration branch (ADR-0054) — or can no longer be merged
   * there, its integration branch gone. What a merge gate waits for (ADR-0020).
   * Git's answer as last read, so it goes when the user takes the merge back
   * out; it goes with the record too, so a revert asks git of each merge instead.
   */
  inHead?: true;
  /** `inHead` for want of its integration branch alone: git finds the work in no branch of the user's, which a squash merge and a deleted branch both leave. */
  branchGone?: true;
}

/**
 * A task's landing in flight: each changed repo's integration tip from before
 * the task's merge. On the run rather than the task record because it must
 * outlive that record — a retry drops and recreates it — until every repo is
 * back at its tip or the task has landed.
 */
export interface IsolationLanding {
  taskId: string;
  /** Keyed by repo path. */
  tips: Record<string, string>;
  /**
   * Set when this is a revert rather than a landing (ADR-0054), by repo path:
   * what a rollback has to find on that repo's tip to take it off again.
   */
  reverts?: Record<string, IsolationRepoRevert>;
}

/** A revert's share of one repo, saved so that it can tell its own commits from anyone else's. */
export interface IsolationRepoRevert {
  /** The commits it has made, oldest first, each saved before the branch moves onto it. */
  commits: string[];
}

/**
 * One repository of the group (ADR-0014). Every git operation on it runs in
 * `root`, never in the workspace root.
 */
export interface IsolationRepo {
  /** Relative to the workspace root; `.` when the workspace is itself the repository. */
  path: string;
  /**
   * Absolute: the workspace root joined with `path`. For a group of one that is
   * the workspace root, which may be a subdirectory of the repository.
   */
  root: string;
  /** The commit checked out at run start. It never moves: what a run takes in from the base branch later is `baseTakeIns`. */
  baseRef: string;
  /** Branch name checked out at run start; absent on a detached HEAD, and on a record saved before this was noted. */
  baseBranch?: string;
  /** Set when the run started on a detached HEAD, so that is told from a record that never noted its branch. */
  startedDetached?: true;
  integrationBranch: string;
}

/** One merge of the user's new commits into a repo's integration branch: Ordewell's own, and none of the run's work. */
export interface BaseTakeIn {
  /** The merge: the integration tip it was made on is its first parent. */
  merge: string;
  /** The tip of the user's branch it took in, its second parent. */
  theirs: string;
  /**
   * What the run's own work is read against from here on: the run's start with
   * all it took in and nothing it did. `theirs`, unless the user's branch held
   * work of this run by then; nothing refers to that commit, so git may
   * drop it in time, and `theirs` stands in.
   */
  base: string;
}

/** A repo whose integration branch conflicts with what is new on the user's branch: what a repair of it starts from (ADR-0015). */
export interface BranchConflict {
  repo: string;
  /** The user's branch, by name. */
  branch: string;
  /** The integration tip and the tip of the user's branch it was read at. */
  ours: string;
  theirs: string;
  /** From the repository's top. */
  files: string[];
  /** The tasks whose landings changed those files, newest first. */
  changedBy: string[];
  /** The subjects of the user's commits that changed them, newest first, a few at most. */
  commits: string[];
}

/**
 * One repair of a conflict with the user's branch: a task whose branch starts
 * at the user's tip and whose landing on the run conflicted, so all that
 * repairs a landing repairs it (ADR-0015).
 */
export interface BranchRepair {
  taskId: string;
  /** The repairs such conflicts had before this one, since a Merge all last went through: its own count goes on from there. */
  before: number;
  /** By repo path, the two tips it was started for. */
  sides: Record<string, { ours: string; theirs: string }>;
  /** It ended without landing, so nothing repeats it while both tips are what they were. */
  failed?: true;
  /** A Merge all went through since: it counts for nothing any more. */
  over?: true;
}

/** What one take-in brought from one repo's base branch, as a person is told it. */
export interface TookIn {
  repo: string;
  branch: string;
  /** The commits new to the run, merges not counted. */
  commits: number;
}

/** Given to a call that may take in what is new on the user's branch; without one it takes in nothing. */
export interface TakeInWatch {
  /** Saves the run's record, before a branch moves. */
  persist(): void;
  /** Once per call at most, after every repo had its turn. */
  took(took: readonly TookIn[]): void;
}

/** Whose run it is: the session whose lease speaks for it (ADR-0049), its tree's root's, and the child session it belongs to where it is one's. */
export interface RunOwner {
  session: string;
  child?: string;
}

/**
 * One Execute-Plan click or one manual task run over the workspace's repo
 * group. Plain JSON on purpose: the orchestrator persists it with the plan
 * state so a resumed session can find its integration branches again. The
 * module mutates `tasks` in place.
 */
export interface IsolationRun {
  id: string;
  /**
   * The session that made the run, and whose worktrees and branches it names
   * (ADR-0049): a copy of its plan under another id adopts none of them.
   * Absent on a record saved before runs named theirs.
   */
  session?: string;
  /** A child run's root's session, whose lease speaks for the whole tree (ADR-0049); absent on a root's run. */
  rootSession?: string;
  /** The code root: what git reads for the run's repos, branch and base (ADR-0055 D11). */
  workspaceRoot: string;
  /**
   * A child run's state root, the root Session's workspace: where its worktrees
   * and Ordewell's own files go. Absent on a flat run, whose workspace is both.
   */
  stateRoot?: string;
  /**
   * The user chose, below Act, to start it from their last commit with edits
   * left in their checkout (ADR-0013): a retry that needs a new run keeps the
   * choice, and tasks are linked no new file of theirs.
   */
  fromLastCommit?: true;
  repos: IsolationRepo[];
  /**
   * Workspace paths outside every isolated repo, linked live into each task
   * workspace: loose entries of the workspace root, the entries beside a deeper
   * repo, and `sharedRepos`. For a lone repository, the repositories nested
   * inside it, which cannot be isolated with it and so are linked live instead.
   * Empty when a group of one holds no nested repositories.
   */
  shared: string[];
  /** Repos of the group that could not be isolated — no commits, or git refused a worktree — and are among `shared`. */
  sharedRepos: string[];
  /** Keyed by task id — ids are unique within one plan and a run belongs to one plan. */
  tasks: Record<string, IsolationTaskRecord>;
  /**
   * Set before a task's first merge and cleared once it has landed or been
   * rolled back. One found set — after a crash, or a rollback git refused —
   * names exactly what to return each repo's integration branch to.
   */
  landing?: IsolationLanding;
  /**
   * Every merge that landed a task, by task id and repo, oldest first. A
   * continue or a retry lands a task again under a new record, so no record
   * holds them all, and a revert takes them all back (ADR-0054). A run saved
   * before these were kept has only each record's `landedTip`.
   */
  landings?: Record<string, Record<string, string[]>>;
  /**
   * Set on a run started with {@link landings} kept from its first merge. A
   * run saved before that can hold merges no record names, so a revert cannot
   * take the absence of a task's landings as proof it landed nothing.
   */
  keepsEveryLanding?: true;
  /**
   * Task branch tips another task's merge brought in, by task id and repo: a
   * resolver's merge carrying a conflicted task's work. No merge of that task
   * holds this work, and a later attempt's record says nothing of it, so
   * neither task can be reverted (ADR-0054). A tip git could not say of when
   * that merge landed is here too. Set on every run as it starts, empty
   * included: a run without it is older, what its merges carried is unknown,
   * and every revert of it is refused.
   */
  carried?: Record<string, Record<string, string[]>>;
  /**
   * What each task in {@link landings} or {@link carried} landed as: all a
   * revert has to name it by once a retry has dropped its record and left its
   * merges on the branch.
   */
  landedTasks?: Record<string, LandedTask>;
  /**
   * What each task depended on when its worktree was cut and when it landed,
   * directly or not, by task id, across every attempt. A plan edit takes a link
   * while a worktree stays cut from what it stood on, and leaving the plan takes
   * a task's dependencies with it, and those of the tasks that named it, while
   * its merges stay on the branch, so this is what finds a dependent the plan
   * has lost, at work or landed. A landed task the plan no longer has and this
   * does not name refuses every revert of the run (ADR-0054).
   */
  landedOn?: Record<string, string[]>;
  /**
   * A task's revert was committed on this run (ADR-0054): the integration
   * branch holds commits no record names, so the run carries on even with no
   * record left, and a retry starts from its tip.
   */
  reverted?: true;
  /**
   * The commits each revert made, by repo, oldest first. They are on the
   * integration branch beside the landings, so a task that takes the branch in
   * past one holds it, and its fork point has to know it: else what the revert
   * took out reads as that task's own deletion (ADR-0013). Absent on a run saved
   * before they were kept, and on one that reverted nothing.
   */
  revertCommits?: Record<string, string[]>;
  /**
   * What the run took in from the user's branch while it ran, by repo, oldest
   * first (ADR-0013). Each is saved before the branch moves onto its merge, so
   * one a crash cut short names a merge the branch does not hold, and counts
   * for nothing. Absent on a run that took in nothing.
   */
  baseTakeIns?: Record<string, BaseTakeIn[]>;
  /** The repairs of its conflicts with the user's branch, oldest first (ADR-0015); each is saved before its task has a worktree. Absent before the first. */
  branchRepairs?: BranchRepair[];
  /**
   * What the `.git` of each of the run's read-only snapshots held when the run
   * took it, as a digest, by repo path (ADR-0014). Kept here, where no task is
   * handed a path, and not beside the snapshot, where a task that wrote `.git`
   * could write a digest to match. A snapshot the run took that is gone, or
   * one there with no digest here, is held as written. Absent on a run that
   * took none.
   */
  snapshotDigests?: Record<string, string>;
  /**
   * The same for its snapshots of a later integration tip (D20), by repo path
   * and then commit. Absent on a run that took none.
   */
  tipSnapshotDigests?: Record<string, Record<string, string>>;
  /**
   * Task workspace paths whose directory removal hit a transient Windows busy
   * error after its links were cleared; later sweeps remove them without a
   * git-worktree check even if a partial delete already removed `.git`.
   */
  deferredRemovals?: string[];
}

/**
 * What a plan persists of isolated execution (`LegacyPlanState.isolation`): its
 * run, and which added tasks resolve which conflicts. Belongs to that plan and
 * its branches alone, so a copy of the plan (a fork) must not carry it.
 */
export interface PlanIsolation {
  run: IsolationRun;
  /** Resolver task id → the conflicted task whose branch it merges. */
  resolvers: Record<string, string>;
}

/**
 * A task's isolation as a surface shows it. `kept` covers every record whose
 * worktree stays for inspection — a failed verdict, an interrupted attempt, an
 * integration git refused — because to the user they are one thing: work that
 * did not land and can be looked at. `none` is a task with no worktree in a plan
 * that has an isolation run.
 */
export type TaskIsolationState = 'none' | 'active' | 'integrated' | 'conflict' | 'repairing' | 'kept';

/** What a conflict repair that will start by itself waits for (ADR-0015). */
export type RepairWait = 'slot' | 'planner' | 'usage-limit';

export type TaskIsolation =
  /** `revertible`: no record, but merges of an earlier attempt are still on the branch. */
  | { state: 'none'; revertible?: true }
  | {
    state: Exclude<TaskIsolationState, 'none'>;
    branch: string;
    /** The task workspace; for a group of one, the task's worktree. */
    worktree: string;
    /** Paths of the repos the task changed. */
    repos: string[];
    conflictRepo?: string;
    /** Repo-relative paths, in `conflictRepo`, that conflicted. */
    conflictFiles?: string[];
    /** The conflict repair running or last run, of the most a task may have; absent before its first. */
    repair?: { attempt: number; limit: number };
    /** What {@link IsolationTaskRecord.repairedFiles} says. */
    repairedFiles?: string[];
    /** Its landing has a merge of its own and is not in the user's branch: what a surface offers a revert on (ADR-0054). */
    revertible?: true;
    /** A `conflict` whose repair starts by itself once this clears: progress, not a conflict to act on (ADR-0015). Said by the scheduler, not the record. */
    repairWaits?: RepairWait;
    /** A `conflict` a task was added to resolve, by id: its one worker (ADR-0015). */
    resolver?: string;
  };

export interface IsolationLandedTask {
  taskId: string;
  order: number;
  title: string;
  /** Set when the task landed only after a conflict repair (ADR-0015): the files it was started for. */
  repairedFiles?: string[];
  /** What its landing brought, as Ordewell counted it from git: in a repo's list that repo's share, in the run's the whole. Absent where it was not counted. */
  change?: HandoffChange;
}

export interface IsolationHandoffRepo {
  path: string;
  integrationBranch: string;
  baseRef: string;
  /** The branch the run started on in this repo; absent when it started on a detached HEAD or the record never noted one. */
  baseBranch?: string;
  /** Set when the run started on a detached HEAD. */
  startedDetached?: true;
  /** Tasks whose work landed in this repo, in plan order. */
  landed: IsolationLandedTask[];
}

export interface IsolationHandoff {
  repos: IsolationHandoffRepo[];
  /** Tasks that landed on the integration branches, in plan order. */
  landed: IsolationLandedTask[];
  /**
   * The run's end is an Act supervisor's to handle first (ADR-0029), so a
   * surface shows the handoff without popping it up. Sent again without this
   * once the supervisor's turn on it ends with the run still unmerged.
   */
  deferredTo?: 'supervisor';
}

/** A plan's isolation as a surface shows it: a mark for each task the run touched, and its handoff. */
export interface IsolationView {
  tasks: Record<string, TaskIsolation>;
  handoff: IsolationHandoff;
}

/**
 * Why "Merge all" would not touch a repo. `partial-landing`: a task's landing
 * was interrupted and could not be rolled back there, so its integration
 * branch holds part of a task. `wrong-branch`: the repo is not on the branch
 * the run started on, and the merge would land on some other one.
 * `index-locked`: git refused the merge because another git process held the
 * repo's index lock, before it touched anything. `integration-gone`: the
 * repo's integration branch is gone, and the run landed work there, which no
 * merge can bring in without it. `dropped-commits`: the user took commits off
 * their branch that the run had taken in from it, and the merge would bring
 * them back. `git-setting`: the user's own git setting for their branch would
 * refuse the merge, or leave it uncommitted.
 */
export type IsolationMergeBlockReason = 'merge-in-progress' | 'conflict' | 'uncommitted-changes' | 'partial-landing' | 'wrong-branch' | 'index-locked' | 'integration-gone' | 'dropped-commits' | 'git-setting' | 'git-error';

export interface IsolationMergeBlock {
  repo: string;
  reason: IsolationMergeBlockReason;
  /** The files that would conflict, or the user's uncommitted ones the merge would change or stand in the way of; empty for the other reasons. */
  files: string[];
  /** `wrong-branch` only: the branch the run started on. */
  expected?: string;
  /** `wrong-branch` only: the branch checked out now; absent on a detached HEAD. */
  actual?: string;
  /** `wrong-branch` only: the repo is in the middle of a rebase, which is what detached its HEAD. */
  rebasing?: true;
  /** `integration-gone`: the integration branch that is gone. `dropped-commits`: the user's branch. */
  branch?: string;
  /** `dropped-commits` only: the subjects of the commits taken off it, newest first, a few at most. */
  commits?: string[];
  /** `git-setting` only: the setting, as `key=value`. */
  setting?: string;
  /** `git-setting` only: what git would do under it, as the end of "has git …". */
  effect?: string;
}

/**
 * How "Merge all" went.
 * - `merged`: every repo with work on its integration branch took it. `nothing`
 *   is set where none had any its branch lacked, so no branch moved.
 * - `blocked` names the repos that could not take their merge and why.
 *   If preflight blocks the group, nothing merges. A repo can also block
 *   the merge itself, even in a group of one.
 * - `conflict` and `failed` name the repo where merging stopped. A `failed`
 *   result includes the first line of git's error when available.
 *   A merge Ordewell started and that failed is aborted, leaving `repo` as it was.
 *
 * On `blocked`, `conflict` or `failed`, check `landed` for the repos already
 * merged. They stay merged. The field is absent if none merged (ADR-0014).
 */
export type IsolationMergeResult =
  | { outcome: 'merged'; nothing?: true }
  | ({ outcome: 'blocked'; blocked: IsolationMergeBlock[]; landed?: string[] } | { outcome: 'conflict' | 'failed'; repo: string; files?: string[]; landed?: string[]; error?: string }) & {
    /** The task that repairs the conflict it met, on the run's side (ADR-0015): a later merge goes through once it landed. */
    repairedBy?: { taskId: string; title: string };
  };

/**
 * What `discard` does with each repo's integration branch: `keep` it for review
 * or merge, `delete` it, or delete it only in the repos whose checked-out HEAD
 * already contains it (`delete-merged`) — the one way that can never give up
 * landed work the user has not merged.
 */
export type IntegrationDisposal = 'keep' | 'delete' | 'delete-merged';

/**
 * Whether a conflict repair's work may land. `not-merged`: the task branch in
 * `repo` does not contain the tip the repair started from. `conflict-markers`:
 * it adds leftover conflict markers to `files`. `failed`: git could not tell.
 */
export type RepairEvidence =
  | { ok: true }
  | { ok: false; reason: 'not-merged' | 'conflict-markers' | 'failed'; repo: string; files?: string[] };

export interface SetupFailure {
  /** Relative to the task workspace; `.` for a lone repository. */
  repo: string;
  detail: string;
}

export interface PreparedTask {
  cwd: string;
  branch: string;
  /**
   * Paths, relative to the task workspace, that are copies rather than links
   * because a hard link was impossible (Windows, another volume). Edits to them
   * stay in the task, so the user is told.
   */
  copied: string[];
  /** Repos whose setup command failed, so they got the default links instead; absent when none did. */
  setupFailed?: SetupFailure[];
  /** What the attempt this one replaces left unlanded, kept on a branch before its worktree went; absent when nothing was. */
  preserved?: PreservedWork[];
  /** Set for a `restore` prepare: whether the previous attempt's work was put back, or every repo fell back to its tip. */
  restoration?: 'restored' | 'fallback';
}

/**
 * How a task workspace starts: `fresh` from the integration tips, `restore`
 * with the previous attempt's preserved work merged on top of them — for a
 * continue (ADR-0018, K1) and for a carry-over to another runner.
 */
export type PrepareIntent = 'fresh' | 'restore';

/**
 * What a restoring attempt is told became of the previous attempt's work: in
 * its working tree, or kept on `preserved` branches because restoring it
 * conflicted with the integration tips.
 */
export type PreviousWork =
  | { outcome: 'restored' }
  | { outcome: 'fallback'; preserved: readonly PreservedWork[] };

/** A task as a removal names it. */
export type IsolationTaskRef = Pick<IsolationTaskRecord, 'taskId' | 'order' | 'title'>;

/** A task as its landings name it, and what the commit that reverts one is worded from. */
export type LandedTask = IsolationTaskRef & Pick<IsolationTaskRecord, 'commit'>;

/** A task a revert acts on, with the repos its landing changed. */
export interface IsolationRevertTask extends IsolationTaskRef {
  repos: string[];
}

/**
 * What undoes a task's landing once something of the user's holds it: a command
 * for them to run, which Ordewell shows and never runs (ADR-0054).
 */
export interface RevertCommand {
  task: IsolationTaskRef;
  repo: string;
  /** The task's merge commit, which `heldBy` holds. */
  commit: string;
  /** Ready to type at the workspace root. */
  command: string;
  /** What holds it and stops a revert: local branches by name, and 'HEAD' for a detached HEAD. */
  heldBy: string[];
  /** Whether the user's own branch is among them; if not, `heldBy` may be only a review. */
  merged: boolean;
}

/**
 * What git says of the landed work a revert would take, newest landing first.
 * `inBranch`: the part something of the user's holds, which no revert touches;
 * newest first too, the order to run the commands in. `no-own-merge`: a task's
 * work came in through another's merge, a conflict resolver's, so no merge of
 * its own can undo it. `git`: git could not read what the record names, or say
 * what holds it.
 */
export type LandedWork =
  | { ok: true; tasks: IsolationRevertTask[]; inBranch: RevertCommand[] }
  | { ok: false; reason: 'no-own-merge' | 'checked-out' | 'live-dependent' | 'git'; error: string };

/** What {@link IWorktreeIsolation.revert} asks of its caller, in its turn. */
export interface RevertWatch {
  /** Why the revert may no longer go ahead, read once it has its turn and again with its commits made, which it then rolls back; null when it may. */
  refusal: () => string | null;
  /** Called once the tips are recorded and before the first commit, as a landing's `persist` is, and again as each commit is made. */
  persist: () => void;
  /** Called in the one synchronous step that lets the records go, so a save never sees them gone with the tasks not yet back. */
  settled: (taskIds: readonly string[]) => void;
}

/**
 * How a revert ended (ADR-0054). Anything but `reverted` left every integration
 * branch where it was, except a `failed` that says so: tips git would not put
 * back stay recorded on the run, which holds landings and Merge all off them.
 *
 * - `reverted`: `tasks`, newest landing first, in every repo each changed.
 * - `in-branch`: something of the user's holds part of it: `commands` undo it there.
 * - `refused`: {@link RevertWatch.refusal} said no, or git found work with no
 *   merge of its own, or the integration branch checked out where a revert
 *   cannot commit to it.
 * - `conflict`: reverting `task` conflicted in `repo`, over `files`.
 * - `failed`: git stopped it; `error` says on what.
 */
export type IsolationRevertResult =
  | { outcome: 'reverted'; tasks: IsolationRevertTask[] }
  | { outcome: 'in-branch'; commands: RevertCommand[] }
  | { outcome: 'refused'; reason: string }
  | { outcome: 'conflict'; task: IsolationTaskRef; repo: string; files: string[] }
  | { outcome: 'failed'; error: string; task?: IsolationTaskRef; repo?: string };

/**
 * Work a removal found that had not landed — edits never committed, or
 * commits only the task's branch carried — committed and kept on `branch`,
 * a branch of its own under `ordewell-preserved/`, before the worktree went.
 */
export interface PreservedWork {
  /** Absent for a leftover directory no task record owned. */
  task?: IsolationTaskRef;
  repo: string;
  branch: string;
  /** The commit `branch` points at. */
  commit: string;
}

/** Kept work a Continue went on with; `told` where the user was given its branch, since it could not be put back. */
export interface ContinuedWork extends PreservedWork {
  told?: true;
}

/** A worktree a removal left in place, because the work in it could not be kept any other way. */
export interface RefusedRemoval {
  /** Absent for a leftover directory no task record owned. */
  task?: IsolationTaskRef;
  worktree: string;
  /** What stopped git keeping it, in words a surface can repeat. */
  reason: string;
  /**
   * Set when nothing of its work is at risk: Windows held it open, so removing
   * it failed. It was kept on a branch first; only the directory is left.
   */
  busy?: true;
}

/**
 * What removing task worktrees did in place of deleting work. A removal never
 * deletes work that has not landed: it keeps it on a branch first
 * (`preserved`), and where it cannot, it leaves that worktree alone
 * (`refused`) — so the record of a refused task stays too.
 */
export interface IsolationRemoval {
  preserved: PreservedWork[];
  refused: RefusedRemoval[];
}

/**
 * What a crash-recovery prune found and left alone: task records that were
 * `active` yet still held unlanded work, so the prune kept them as `kept`
 * rather than deleting work no one else has.
 */
export interface IsolationPruneResult extends IsolationRemoval {
  kept: IsolationTaskRef[];
}

/**
 * The tracked changes of a workspace's repos at one moment, against each
 * repo's HEAD: repo path → file path → the content it held then. What an ops
 * task's tree check compares against (ADR-0020).
 */
export type TreeSnapshot = Record<string, Record<string, string>>;

export interface IWorktreeIsolation {
  /**
   * A repo group with at least one repo to isolate, a clean tracked tree in
   * each, and the config enabled; otherwise the reason it is not. A `dirty`
   * group says how a run from committed HEAD would isolate it (`fromHead`).
   */
  isActive(workspaceRoot: string): Promise<IsolationAvailability>;

  /** What the git on this machine holds back, as the line the user is told; null when it does everything, or there is no git to speak of. */
  gitShortfall(): Promise<string | null>;

  /**
   * Why git could not commit in a repo of the group, asked before an isolated
   * run claims its first task, since landing commits each task's work; null
   * when it can in every one. Optional: an isolation that never commits has
   * nothing to ask.
   */
  commitRefusal?(workspaceRoot: string, repos: readonly string[]): Promise<string | null>;

  /** The config each repository's worktrees share with the user's checkout, over the time tasks run there. Optional: a fake has no git config. */
  readonly configWatch?: Pick<GitConfigWatch, 'begin' | 'noteCall' | 'end' | 'recover'>;

  /**
   * Mint a run: resolve each repo's base ref to a commit now, and share the
   * repos that cannot be isolated. Only meaningful after `isActive` said yes;
   * throws when no repo of the group can be isolated after all. `stateRoot`
   * makes it a child's run (ADR-0055 D11), and it throws for a `workspaceRoot`
   * that is not a task's workspace under that root (D12). `owner` is written
   * on each integration branch as git makes it, for every other session's
   * {@link sweep} to ask after; without one, nobody is known to need the run.
   */
  startRun(workspaceRoot: string, stateRoot?: string, owner?: RunOwner): Promise<IsolationRun>;

  /**
   * Create the task workspace — one worktree per isolated repo from its
   * integration tip, the shared paths linked in — and return the cwd to spawn
   * the Runner into. Fresh attempts start clean from the tips. A `restore`
   * puts the previous attempt's preserved work on top of them, falling back
   * to the tips in every repo when any restoration conflicts (ADR-0018).
   * `readOnly` marks the record as a read-only task's (ADR-0046). A failure
   * after the last attempt was replaced throws `PrepareFailedError`, naming
   * the work that was kept on branches as that attempt's record went.
   * With `takeIn`, a fresh attempt's worktrees are cut after the run took in
   * what is new on the user's branch (ADR-0013), wherever that merges cleanly;
   * nothing of it ever fails the call.
   */
  prepare(task: Task, run: IsolationRun, intent?: PrepareIntent, opts?: { readOnly?: boolean; takeIn?: TakeInWatch; holds?: readonly BranchConflict[] }): Promise<PreparedTask>;

  /**
   * Hand a conflicted task's kept workspace to a conflict repair (ADR-0015)
   * as it is — nothing is re-cut — and return the same cwd. Records each
   * changed repo's integration tip as `repairBase`, counts the repair, and
   * moves the task to `repairing`. Throws for a task that is not `conflict`.
   */
  reopen(task: Task, run: IsolationRun): Promise<PreparedTask>;

  /**
   * The evidence a repair must show before it lands: its work committed, and
   * in each repo of `repairBase` the task branch containing that tip
   * (`git merge-base --is-ancestor`) and adding no leftover conflict markers
   * (`git diff --check`; whitespace warnings do not count). Changes nothing
   * else: a task that fails stays `repairing` until released.
   */
  verifyRepair(task: Task, run: IsolationRun): Promise<RepairEvidence>;

  /**
   * The paths a repair brings onto the integration tip, each under every name a
   * protected path may give it (`changeNames`), since nothing else reads them:
   * `repairBase` to the branch where the landing changed a repo, and
   * the task's tip to it where it did not, since a repair can still edit that
   * repo. Read after {@link verifyRepair} commits, before `integrate` moves the tip.
   */
  repairPaths?(task: Task, run: IsolationRun): Promise<string[]>;

  /**
   * Land the task atomically across the repos it changed: commit each
   * worktree, then `git merge --no-ff` the task branch into each changed
   * repo's integration branch. If any merge conflicts or fails, it is aborted
   * and the merges already made for the task are reset away, so `merged`
   * always means the whole task landed. Serialized inside the module; among
   * tasks waiting at once the first in the plan's list, by `place`, goes
   * first. On anything but
   * `merged` the worktrees and refs stay, and nothing is resolved here: a
   * conflict is repaired, if at all, by a new attempt of the task in its own
   * worktree (ADR-0015), never inside this queue. A read-only task's record
   * is never merged: it is `failed` (ADR-0046).
   *
   * `persist` is called once `run.landing` is set and before the first
   * merge; the caller saves the run there, synchronously, which is what
   * lets `pruneOrphans` finish a landing a crash interrupted.
   *
   * `commit`, the one the task's done handoff stated, is kept on the record,
   * and what Ordewell commits and merges for the task is written from it;
   * without one, the record's earlier commit, else the task title. A commit
   * the runner made is never rewritten.
   */
  integrate(task: Task, run: IsolationRun, persist?: () => void, commit?: HandoffCommit, place?: number): Promise<IsolationOutcome>;

  /**
   * What git says of the tasks' landed work now. Reads only and takes no turn:
   * it answers a confirmation, and {@link revert} reads it all again in its own.
   */
  readLanded(run: IsolationRun, taskIds: readonly string[]): Promise<LandedWork>;

  /**
   * Revert the tasks' landings on the integration branches (ADR-0054): one
   * revert commit per landing, newest first, in every repo each changed or in
   * none. Takes its turn on the landing queue, so it never reads
   * a branch mid-landing, judges what it is asked again there, and writes only
   * to Ordewell's own branches. Each reverted task's record goes: its landing
   * no longer counts for anything. A record of a later attempt that did not
   * land stays for the worktree it holds, kept like a stopped one's. What
   * stops it puts every tip back.
   */
  revert(run: IsolationRun, taskIds: readonly string[], watch: RevertWatch): Promise<IsolationRevertResult>;

  /**
   * `keep: false` removes the task's worktree, branch and record (retry, task
   * removal), keeping whatever had not landed on a branch first; a record
   * whose work cannot be kept stays, off `active`. `keep: true` leaves the
   * worktree and branch exactly as they are
   * for inspection — a failed verdict, a stop, a cancel — and only moves the task off `active`,
   * so a crash-recovery prune does not sweep it away; a repair it ends leaves
   * the task `conflict`, as it was before the repair. A read-only task's
   * record goes whole either way, with nothing kept (ADR-0046). Takes the run
   * rather than a bare task id: ids are only unique within one plan, and one
   * daemon serves many (ADR-0025 D2). `record`, when given, is the one the
   * release was decided for: a record a newer start made in its place while
   * the release waited its turn is that start's, and is left as it is.
   */
  release(run: IsolationRun, taskId: string, opts: { keep: boolean; record?: IsolationTaskRecord }): Promise<IsolationRemoval>;

  /** End of run: park the integration branch for review and report what landed. */
  handoff(run: IsolationRun): Promise<IsolationHandoff>;

  /**
   * Drop what a crash left behind: a landing it interrupted is rolled back in
   * every repo, a repair it interrupted leaves its task `conflict`, then stale
   * active worktrees and directories no record owns go. An `active` record
   * that still holds unlanded work — commits its branch alone carries, or
   * edits in its worktree — is not a crash orphan: it may belong to a runner
   * another host is still driving, so it is kept as `kept` and named in the
   * result. A leftover directory holding work is kept on a branch before it
   * goes, as {@link release} does. A worktree of a `continuable` task stays
   * even with nothing in it: some runners tie a saved session to its folder.
   */
  pruneOrphans(run: IsolationRun, continuable?: ReadonlySet<string>): Promise<IsolationPruneResult>;

  /**
   * Whether a task's record holds work nobody else has, as {@link pruneOrphans}
   * judges an `active` one: commits its branch carries that the integration
   * branch does not, or edits in its worktree. A worktree git cannot read
   * holds work.
   */
  holdsUnlandedWork(run: IsolationRun, record: IsolationTaskRecord): Promise<boolean>;

  /**
   * Whether anything of the run is work the user's branch lacks, judged as
   * a leftover may be removed: a worktree with uncommitted edits holds work,
   * and a tip is merged when HEAD, on a branch, contains it, or when a trial
   * merge of it into HEAD (`git merge-tree --write-tree`) changes nothing,
   * which a squash merge leaves. With `record`, that record's worktree and
   * branch alone; without, every integration branch the run still has and
   * every record that did not land. Where git cannot say, it holds work.
   */
  holdsUnmergedWork(run: IsolationRun, record?: IsolationTaskRecord): Promise<boolean>;

  /**
   * The run's worktree folders that are there but that git can no longer
   * read: no `.git` entry, or one naming no repository git can open. Each
   * holds work as far as anything can tell, so nothing removes one but the
   * user (ADR-0013).
   */
  unreadableWorktrees(run: IsolationRun): Promise<string[]>;

  /**
   * Free the disk a landed task's worktree still takes (ADR-0013): of the
   * records of `taskIds`, tasks the caller found passed, each that landed
   * (`merged`), is no child's code root and has a worktree left, in every
   * repo with no uncommitted edit, no untracked file but ignored output, and
   * its worktree's and task branch's tips on the integration branch. Only the
   * worktree and git's link to it go: the task branch, its commits, the
   * integration branch and the record stay, so a revert, a retry or a later
   * discard finds them as a landing that removed its worktree leaves them.
   * Where git cannot say, the worktree stays. The ids of the tasks whose
   * worktree went.
   */
  removeLandedWorktrees(run: IsolationRun, taskIds: readonly string[]): Promise<string[]>;

  /**
   * Whether the user's branch holds everything the run's integration branches
   * do, git asked of every repository now: HEAD on a branch, the integration
   * branch there, and its tip in HEAD and on the user's own branch, as a merge
   * is judged. False where git cannot say. Records never answer this: a retry
   * drops a landed task's, and its landing stays on the branch.
   */
  userBranchHolds(run: IsolationRun): Promise<boolean>;

  /** Unified diff of each repo's integration branch against its base ref. */
  reviewDiff(run: IsolationRun): Promise<string>;
  taskDiff?(run: IsolationRun, taskId: string, options: TaskDiffRead): Promise<TaskDiffResult>;
  /** What a task changed, read from the merges that landed it under `root`, for one whose record is gone with its run. */
  landedDiff?(root: string, landings: readonly HandoffLanding[], options: TaskDiffRead): Promise<TaskDiffResult>;
  /**
   * Whether the person took one of these landings back out after it was merged:
   * no branch of theirs holds it any more, whichever is checked out. False
   * where git cannot say. A `git revert` keeps it in the branch, and is not seen.
   */
  takenOut?(root: string, landings: readonly HandoffLanding[]): Promise<boolean>;
  /** Which of these landings {@link takenOut} is true of, each on its own, asked of git at once per repository. */
  landingsOut?(root: string, landings: readonly HandoffLanding[]): Promise<readonly HandoffLanding[]>;

  /**
   * The blob `file` holds on `branch`, relative to `root`, the workspace
   * (ADR-0057 R9): null where it holds none, undefined where nothing can be read.
   * Refs are shared across worktrees, so a child reads an ancestor's branch too.
   * A branch gone with its merged run reads as what `root` has checked out, which
   * is where it merged.
   */
  blobOn?(root: string, branch: string, file: string): Promise<string | null | undefined>;

  /**
   * Read each landed task's mark again from git: on where the user's branch
   * contains its work in every repo it changed (`git merge-base --is-ancestor`),
   * off where it no longer does. Returns the ids whose mark changed. A review
   * checkout of the integration branch, detached or not, contains nothing
   * merged (ADR-0054). A repo whose integration branch is gone counts as
   * containing it: no Merge all could bring that work in.
   */
  findInHead(run: IsolationRun): Promise<string[]>;

  /**
   * The tracked changes of each committed repo of the workspace's group,
   * except those in `exclude`; null when there is no repo to snapshot.
   * Untracked and ignored files never count.
   */
  snapshotTree(workspaceRoot: string, exclude: readonly string[]): Promise<TreeSnapshot | null>;

  /**
   * Tracked files whose content differs from what `snapshot` recorded: new
   * changes, and further changes to files already changed then. Paths are
   * from the workspace root. A repo git cannot read now is left out.
   */
  changedSince(workspaceRoot: string, snapshot: TreeSnapshot): Promise<string[]>;

  /**
   * The patch from what `snapshot` recorded of `paths` (from the workspace
   * root, as {@link changedSince} lists them) to what they hold now: what
   * {@link restoreSince} would undo, so it can be kept first. Null when git
   * cannot say.
   */
  diffSince(workspaceRoot: string, snapshot: TreeSnapshot, paths: readonly string[]): Promise<string | null>;

  /**
   * Put `paths` back in the working tree to what `snapshot` recorded: a file
   * clean then goes back to HEAD, index too, and one changed then to the
   * content it had, its index left as it is. Every other file is left alone.
   * Answers the paths that still differ from the snapshot after.
   */
  restoreSince(workspaceRoot: string, snapshot: TreeSnapshot, paths: readonly string[]): Promise<string[]>;

  /**
   * "Merge all" merges each repo's integration branch into the user's
   * checkout. On git 2.38 or newer a multi-repo run first preflights
   * every repo with work. A block there stops the group before any merge.
   * If a later merge stops the group, {@link IsolationMergeResult} names
   * any repos already merged. Ordewell only aborts a merge it started
   * and never resets a user's branch.
   * Waits for a landing in flight and holds the next back, so a merge during
   * a run takes the integration branches between two landings, never part of one.
   * With `takeIn`, each repo it would merge first takes in what is new on the
   * user's branch, as `prepare` does.
   */
  mergeIntoCheckedOut(run: IsolationRun, takeIn?: TakeInWatch): Promise<IsolationMergeResult>;

  /**
   * What a repair of the conflicts a Merge all met in `repos` starts from
   * (ADR-0015); null where the run cannot take the user's commits in at all,
   * whoever resolves them: another branch checked out, history rewritten,
   * or runner configuration among them (ADR-0028). Changes nothing.
   */
  branchConflicts?(run: IsolationRun, repos: readonly string[]): Promise<BranchConflict[] | null>;

  /**
   * What would keep {@link mergeIntoCheckedOut} back now, found as it finds
   * it but merging nothing and changing no checkout, branch or index: empty
   * when the merge would go ahead. What an automatic merge that stopped looks
   * at again, to start once the user's checkout lets it.
   */
  mergeBlocks?(run: IsolationRun): Promise<IsolationMergeBlock[]>;

  /**
   * The commit each repo of the run has checked out, keyed by its path, read
   * with nothing changed; a repo git cannot read is left out. What a merge
   * that stopped for the user watches, to try again once they act there.
   */
  checkedOutHeads?(run: IsolationRun): Promise<Record<string, string>>;

  /**
   * The files the task's last landing brought that the user's checkout holds
   * uncommitted tracked edits to now, read without touching it: what a run
   * started over a dirty tree says at each landing, and never acts on.
   * Empty when there are none or git cannot say.
   */
  uncommittedOverlap?(run: IsolationRun, taskId: string): Promise<UncommittedOverlap[]>;

  /**
   * Remove every worktree and task branch of the run, and settle each repo's
   * integration branch as `integration` says. Anything but `keep` also clears
   * the run's task records, except those of worktrees it refused to remove.
   * Work that had not landed is kept on a branch first, as {@link release} does.
   */
  discard(run: IsolationRun, opts: { integration: IntegrationDisposal }): Promise<IsolationRemoval>;

  /**
   * Clear what other runs left in each repo of `run`'s group: every
   * `ordewell/<run-id>/…` branch the repo's checked-out HEAD already contains.
   * Never a branch of `run` itself, one a worktree has checked out, or any
   * branch of a run that still has a worktree or whose session is open and has
   * not let it go: that run may be live in another plan. Tries every repo, then
   * throws naming those where git failed.
   * A child's run sweeps nothing (ADR-0055 D11).
   */
  sweep(run: IsolationRun): Promise<void>;
}
