import * as path from 'path';
import type {
  IsolationHandoff,
  IsolationLandedTask,
  IsolationRemoval,
  IsolationRepo,
  IsolationRun,
  IsolationTaskRecord,
  IsolationTaskStatus,
  IsolationView,
  PlanIsolation,
  PreservedWork,
  RepoGroupLayout,
  TaskIsolation,
} from '../interfaces/IWorktreeIsolation';
import { totalChange } from '../models/Handoff';
import { SELF_REPO } from './repoPath';
import { marksRevertible, mergedIn, recordlessRevertible } from './LandingLedger';

export { SELF_REPO };

/*
 * A run id is one plain path segment and one branch-name segment: the run
 * folder and every branch are named by it, and a saved record is a file in
 * the workspace anyone can edit. Minted ids are 8 hex digits; the wider set
 * keeps names tests and older records use.
 */
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Whether `id` is a run id Ordewell could have minted: a plain name, never a path. */
export function isRunId(id: unknown): id is string {
  return typeof id === 'string' && RUN_ID.test(id);
}

export function integrationBranchFor(runId: string): string {
  return `ordewell/${runId}/integration`;
}

export function repoRootOf(workspaceRoot: string, repoPath: string): string {
  return path.join(workspaceRoot, repoPath);
}

/** A removal that kept nothing back. */
export function noRemoval(): IsolationRemoval {
  return { preserved: [], refused: [] };
}

/**
 * A `prepare` that failed after it had already replaced the last attempt of
 * the task: that attempt's unlanded work was kept on `preserved` first, and no
 * record names it any more, so whoever tells the user about the failure has to
 * tell them where it went. Reads as the failure it wraps.
 */
export class PrepareFailedError extends Error {
  constructor(readonly failure: unknown, readonly preserved: PreservedWork[]) {
    super(failure instanceof Error ? failure.message : String(failure));
    this.name = failure instanceof Error ? failure.name : 'Error';
    this.cause = failure;
  }
}

/** Add what `from` kept back to `into`. */
export function absorbRemoval(into: IsolationRemoval, from: IsolationRemoval): IsolationRemoval {
  into.preserved.push(...from.preserved);
  into.refused.push(...from.refused);
  return into;
}

/** The group a run isolates, as the planner is told it. */
export function layoutOf(run: IsolationRun): RepoGroupLayout {
  return { repos: run.repos.map((r) => r.path), shared: [...run.shared] };
}

const ISOLATION_STATE: Record<IsolationTaskStatus, Exclude<TaskIsolation['state'], 'none'>> = {
  active: 'active',
  merged: 'integrated',
  conflict: 'conflict',
  repairing: 'repairing',
  kept: 'kept',
  failed: 'kept',
};

/** Whether a saved record's status is one this build knows; a newer daemon may have written one it does not. */
const isKnownStatus = (status: string): status is IsolationTaskStatus =>
  Object.prototype.hasOwnProperty.call(ISOLATION_STATE, status);

/** Paths of the repos a task brought commits to. */
export function changedReposOf(record: IsolationTaskRecord): string[] {
  return Object.entries(record.repos).filter(([, r]) => r.changed).map(([repoPath]) => repoPath);
}

/**
 * `repairLimit` is `conflictRepairAttempts` as it stands now, which is what the
 * next repair will be held to. Without one — a saved plan never carries server
 * config — the repair attempt is left out and a live status update fills it in.
 */
export function taskIsolationOf(record: IsolationTaskRecord, repairLimit?: number, run?: Pick<IsolationRun, 'landings' | 'carried' | 'baseTakeIns'>): TaskIsolation {
  return {
    state: ISOLATION_STATE[record.status],
    branch: record.branch,
    worktree: record.workspace,
    repos: changedReposOf(record),
    ...(record.conflictRepo ? { conflictRepo: record.conflictRepo } : {}),
    ...(record.conflictFiles?.length ? { conflictFiles: record.conflictFiles } : {}),
    ...(record.repairs && repairLimit !== undefined ? { repair: { attempt: record.repairs, limit: repairLimit } } : {}),
    ...(record.repairedFiles?.length ? { repairedFiles: record.repairedFiles } : {}),
    ...(marksRevertible(record, run) ? { revertible: true as const } : {}),
  };
}

/**
 * Every task's mark in a run. A task with merges on the branch and no record
 * left, a retry having dropped it, has no state to show and can still be
 * reverted. A status this build does not know is its own mark-less task, not a
 * crash: a newer daemon may have written one.
 */
export function taskIsolationsOf(run: IsolationRun, repairLimit?: number): Record<string, TaskIsolation> {
  const tasks: Record<string, TaskIsolation> = {};
  for (const taskId of recordlessRevertible(run)) tasks[taskId] = { state: 'none', revertible: true };
  for (const [taskId, record] of Object.entries(run.tasks)) {
    if (isKnownStatus(record.status)) tasks[taskId] = taskIsolationOf(record, repairLimit, run);
  }
  return tasks;
}

/**
 * What a run hands over: each repo's integration branch and base, and what
 * landed, in plan order. Work the user has merged already, at a merge gate
 * (ADR-0020), is not handed over again.
 */
export function handoffOf(run: IsolationRun): IsolationHandoff {
  const merged = Object.values(run.tasks)
    .filter((r) => r.status === 'merged' && !r.inHead)
    .sort((a, b) => a.order - b.order);
  const entry = (r: IsolationTaskRecord, repoPath?: string): IsolationLandedTask => {
    const change = repoPath === undefined ? totalChange(Object.values(r.repos).map((e) => e.change)) : r.repos[repoPath]?.change;
    return {
      taskId: r.taskId, order: r.order, title: r.title,
      ...(r.repairedFiles?.length ? { repairedFiles: r.repairedFiles } : {}),
      ...(change && change.files > 0 ? { change } : {}),
    };
  };
  return {
    repos: run.repos.map((repo) => ({
      path: repo.path,
      integrationBranch: repo.integrationBranch,
      baseRef: repo.baseRef,
      ...(repo.baseBranch ? { baseBranch: repo.baseBranch } : {}),
      ...(repo.startedDetached ? { startedDetached: true as const } : {}),
      landed: merged.filter((r) => mergedIn(run, r, repo.path)).map((r) => entry(r, repo.path)),
    })),
    landed: merged.map((r) => entry(r)),
  };
}

/** A task record as ADR-0013 persisted it, for one repository. */
export interface Adr0013TaskRecord {
  taskId: string;
  order: number;
  title: string;
  branch: string;
  worktree: string;
  status: IsolationTaskStatus;
  linked: string[];
  /** As `IsolationTaskRecord.foreign`, set by a load before the record is migrated. */
  foreign?: true;
}

/** A run as ADR-0013 persisted it (0.4.23): one repository, its refs on the run itself. */
export interface Adr0013IsolationRun {
  id: string;
  workspaceRoot: string;
  baseRef: string;
  baseBranch?: string;
  integrationBranch: string;
  tasks: Record<string, Adr0013TaskRecord>;
}

export interface Adr0013PlanIsolation {
  run: Adr0013IsolationRun;
  resolvers: Record<string, string>;
}

function isAdr0013(run: IsolationRun | Adr0013IsolationRun): run is Adr0013IsolationRun {
  return 'integrationBranch' in run && typeof run.integrationBranch === 'string';
}

function fromAdr0013Task(r: Adr0013TaskRecord): IsolationTaskRecord {
  return {
    taskId: r.taskId,
    order: r.order,
    title: r.title,
    branch: r.branch,
    workspace: r.worktree,
    status: r.status,
    // A merged task's branch was merged into the one repo there was; what it
    // changed was never recorded, and landing is what `changed` stands for.
    repos: { [SELF_REPO]: { worktree: r.worktree, linked: r.linked ?? [], ...(r.status === 'merged' ? { changed: true } : {}) } },
    ...(r.status === 'conflict' ? { conflictRepo: SELF_REPO } : {}),
    ...(r.foreign ? { foreign: true } : {}),
  };
}

/**
 * A persisted plan isolation in today's shape. A run saved in the ADR-0013
 * format — recognised by its own `integrationBranch` — becomes a group of one
 * at `.`, keeping its branches, so a session saved by 0.4.23 resumes and hands
 * off exactly as it would have.
 */
export function migratePlanIsolation(state: PlanIsolation | Adr0013PlanIsolation): PlanIsolation {
  const { run, resolvers } = state;
  if (!isAdr0013(run)) return { run, resolvers: resolvers ?? {} };
  const repo: IsolationRepo = {
    path: SELF_REPO,
    root: repoRootOf(run.workspaceRoot, SELF_REPO),
    baseRef: run.baseRef,
    ...(run.baseBranch ? { baseBranch: run.baseBranch } : {}),
    integrationBranch: run.integrationBranch,
  };
  const tasks = Object.fromEntries(Object.entries(run.tasks ?? {}).map(([id, r]) => [id, fromAdr0013Task(r)]));
  return { run: { id: run.id, workspaceRoot: run.workspaceRoot, repos: [repo], shared: [], sharedRepos: [], tasks }, resolvers: resolvers ?? {} };
}

/**
 * Bring a loaded plan's isolation record, if any, to today's shape in place.
 * `savedBy` is the session a record saved before runs named their session is
 * shown to be, as the loader judged it (`ownerOfSavedRun`, ADR-0013). Without
 * it nothing shows whose the record is, and it stays unnamed.
 */
export function migratePlanStateIsolation(plan: { isolation?: PlanIsolation | Adr0013PlanIsolation }, savedBy?: string): void {
  if (!plan.isolation?.run) return;
  plan.isolation = migratePlanIsolation(plan.isolation);
  if (savedBy && plan.isolation.run.session === undefined) plan.isolation.run.session = savedBy;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isArray = (value: unknown): value is readonly unknown[] => Array.isArray(value);

/**
 * Whether a payload carries a run this module can read. The check tells today's
 * record from an ADR-0013 one and stops at the fields both shapes need; the
 * record's own fields are trusted from there, as `stateStore` trusts the JSON it
 * loaded. An older daemon still sends the ADR-0013 shape, so the migration runs
 * on the way in rather than being assumed.
 */
function carriesIsolation(plan: unknown): plan is { isolation: PlanIsolation | Adr0013PlanIsolation } {
  if (!isRecord(plan) || !isRecord(plan.isolation)) return false;
  const { run } = plan.isolation;
  if (!isRecord(run) || !isRecord(run.tasks)) return false;
  if (isArray(run.repos)) {
    return run.repos.some((repo) => isRecord(repo)
      && typeof repo.path === 'string'
      && typeof repo.integrationBranch === 'string'
      && typeof repo.baseRef === 'string');
  }
  return typeof run.integrationBranch === 'string' && typeof run.baseRef === 'string';
}

/**
 * What a persisted plan says about its isolated run, as a surface shows it: the
 * handoff and each task's mark. `null` when the payload carries no record — a
 * planner reply, or a plan that never isolated — which says nothing either way.
 *
 * This is the one reading of a saved record outside the daemon: the migration
 * from the ADR-0013 shape happens here, so no surface grows its own parser.
 * `repairLimit` is server config a saved plan never carries; without it the
 * repair attempt is left for a live status update to fill in.
 */
export function isolationViewOfPlan(plan: unknown, repairLimit?: number): IsolationView | null {
  if (!carriesIsolation(plan)) return null;
  const { run } = migratePlanIsolation(plan.isolation);
  return { tasks: taskIsolationsOf(run, repairLimit), handoff: handoffOf(run) };
}
