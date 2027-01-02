import { isDeepStrictEqual } from 'util';
import * as path from 'path';
import { rm } from 'fs/promises';
import { autonomyLevelLabel, launchMode, offeredForFull, resolveDefaultMode, taggedReadOnlyMode, unavailableTaskModeMessage } from './ModeResolver';
import { AgentRefusedStart, McpAttachError, McpAttachTimeout, RunnerStartupExit, SessionNotResumable } from './harness/ordewellBinding';
import { worksOutsideCheckout, type Parked, type RunnerId, type Task, type TaskOutputSummary, type TaskSkillSnapshot, type TurnAuthority, type Verdict } from '../models/Task';
import type { INotification } from '../interfaces/INotification';
import type { IRunner, IRunnerSession, QueuedTaskMessage, StructuredTurnEnd } from '../interfaces/IRunner';
import type { TaskShell, TaskShellSite } from '../interfaces/IFileSystem';
import type { LiveTail, LiveTailOptions, TaskOutputSource } from '../interfaces/TaskOutputSource';
import type { PreviousWork, TreeSnapshot } from '../interfaces/IWorktreeIsolation';
import { countedSessionCost, resumedContext, resumedSessionWindow, unsettledListCost, type UsageRecord } from '../models/Usage';
import { reportsTokens } from './runnerCatalog';
import { UsageEstimator } from './UsageEstimator';
import { bindingOf, BRIEF_REF, composeBinding, composeCompactionReminder, type Denial, situationOf, withoutStanding, type AttemptBinding } from './compactionReminder';
import { flattenTasksWithParents } from '../models/Task';
import { loopRoundOf } from '../models/Loop';
import { carriedHandoffs, collectDirectDependencyOutputs, delegatedWorkNote, withFiles, landsBeside, LOOP_VERDICT_REMINDER, summarizeOutput, withBoardPins, type CarriedHandoff, type LandingBeside } from './promptAugment';
import { endedByExit, reportedVerdict, VerdictEngine } from './VerdictEngine';
import type { ReachedVerdict, ReportedCompletion, VerdictOwes } from '../models/TaskLog';
import { runningLongThreshold, type RunningLongEvent } from './RunningLong';
import type { PlanStore } from './PlanStore';
import type { RunnerRegistry } from '../plugins/RunnerRegistry';
import type { IsolationDecision, IsolationRunController } from './IsolationRunController';
import type { Landing, LandingOutcome } from './Landing';
import { ACT_DECISION_MS, PLANNER_DECISION_MS } from './RunnerApprovals';
import { acceptedConfigNotice, checkoutConfigNotice, configHoldReason, namedInBriefs, restoredConfigReason, TaskStartConfig, unheldConfigNotice, type StartConfigFound } from './taskStartConfig';
import { taskRefOf } from './TaskRefs';
import { classifyRunnerStop, classifyTurnFailure, endedOnLimit, PROVIDER_RETRY_DELAYS_MS, withDeclaredLimit, type TurnFailure, type TurnFailureKind } from './runnerExit';
import type { ResearchTasks } from './ResearchTasks';
import { declaredWrites } from './plannerModes';
import {
  composeAttemptPrompt, standingRules, attemptWorkspace, checksConfig, checksTree, classifyAttempt, handoffKept, landsNothing, mergeExcludes, outsideCheckout, repairsChild, startedAfresh, takesSkills, writesCommit,
  type AttemptKind, type Continuation, type TaskWork,
} from './attemptKind';
import { checkoutGuard, delegatedGuard, installEnv, worktreeGuard, type InstallGuard } from './sharedInstall';
import { resolveTaskSkills, TaskSkillsError, type SkillLookup } from './taskSkills';
import { workspaceSkillRoots } from './SkillsService';
import type { WorkspaceEnv } from './workspaceEnv';
import { supportsTaskMode } from './harness/connectors';
import { quotedList } from '../utils/quotedList';
import { scriptBodyOf } from '../models/ScriptTask';
import { sortOpsChanges, type OpsChanges } from './opsFileChanges';
import { WriteLedger, type CallEvent } from './callWrites';
import { SCRIPT_RUNNER } from './ScriptRunner';
import { checkHandoff, heldHandoff, readableTaskIds, storedHandoff, withChange, withPatch, type HandoffPatch, type StoredHandoff } from '../models/Handoff';
import { applySavedPatch, capturePatch, patchArtifact, patchReply } from './PatchCapture';
import { handoffLogs, readTask, type TaskLogReader } from './readTask';
import type { Subtree } from './Subtree';
import { blobsIn, type NodeBoard, type WorkBlobs } from './Board';
import { isBoardRef } from '../models/Board';
import { defaultExecFile, type GitInvoker } from './gitExec';
import { augmentedPath } from '../utils/shellPath';
import { redactAgentText } from '../utils/redactSecrets';
import type { ApplyPatchArgs, McpToolReply, PostArgs, TaskCompleteArgs, WaitForArgs } from './mcp/tools';
import { parkDecision, parkResume } from './Parking';
import { sessionOwner } from './continuation';
import { TaskControlError } from './TaskControlError';
import { TaskWebReader } from './taskWebReads';
import { fileOnDisk, turnFiles } from './harness/turnFiles';
import { childEnv } from './harness/childEnv';
import { attachmentsDir, type AttachmentPlace } from '../utils/attachmentStore';
import { attemptLeaves, endKeeps, endSays, keptLate, type AttemptEnding } from './attemptEnd';
import type { IWebFetcher } from '../interfaces/IWebFetcher';
import type { OrchestratorObserver, StartAdmission } from './TaskOrchestrator';
import { KeptWorkError, type ExecutionBackend, type OpenLease, type ReservedLease } from './executionLease';
import type { BudgetHold, NodeBudget } from './TreeLedger';
import { builtinManifestOf, runnerLabel } from './RunnerAccounts';
import { recordRunnerAuth, signedOutAuth, signedOutFromFailure } from './runnerAuth';
import { describeSignIn, RunnerSignedOutError, TERMINAL_UI_SIGN_IN } from './signInHint';
import { compactionStartOf } from './compactionStart';
import { modeRefusalOf, modeRefusedReason } from './modeRefusal';
import { textHead } from '../utils/textCut';
import { scratchDir } from '../utils/privateTempDir';

class TaskStartConfigError extends Error {
  constructor(found: StartConfigFound, inChildPlan: boolean) {
    super(configHoldReason(found, inChildPlan));
  }
}

/** A launch at Act that found configuration no brief of its run names, put back what it could, and fails (ADR-0028). */
class ConfigRestoredError extends Error {}

/** A child's script past the effect rules: starting it again changes nothing until they do, so it fails rather than waits (ADR-0056 M9). */
class UnsealedScriptError extends Error {}

/** Where a start stands against the user's Stop (ADR-0029): no longer current once one comes. */
export type Admitted = Pick<StartAdmission, 'current'>;

export type AttemptPhase = 'starting' | 'running' | 'integrating';

/** What the scheduler reads of an attempt, live or ended. */
export interface EndedAttempt {
  readonly taskId: string;
  /** Its number in the task's ledger. */
  readonly attempt: number;
  readonly runner: string;
  /** What this attempt is, which decides where it runs, what it is told and what is checked; see {@link AttemptKind}. */
  readonly kind: AttemptKind;
  /** Whether it ran in a worktree prepared for it rather than the workspace root. */
  readonly worktree: boolean;
  /** The landing in flight, so a cancel waits for it before tearing the worktree down. */
  readonly integration: Promise<LandingOutcome> | null;
  /**
   * The start it was claimed for, as the user's Stop stands to it. The repair
   * its conflict is owed claims under it too, so a Stop since withdraws that
   * repair as it withdrew the attempt.
   */
  readonly admission: Admitted;
  /** Resumed after a usage limit, at its reset or by a Resume now, rather than started: one that hits the limit again at once is not resumed on its own again (`LimitPauses`). */
  readonly autoResumed: boolean;
  readonly startedAt: string;
}

/**
 * One run of one task, from the moment the scheduler claims it until its
 * verdict, cancel, stop or plan load. Everything that has to die with the run
 * lives on this record, so {@link Attempts.end} releases all of it at once and
 * nothing can be left behind for one exit path to forget.
 */
interface TaskAttempt extends EndedAttempt {
  /** Changes once at most, before it runs: a continue its runner cannot take up goes on as a fresh start. */
  kind: AttemptKind;
  readonly isolationDecision: IsolationDecision | null;
  /** 1-based count of spawns, continued from the persisted attempt ledgers. */
  readonly attempt: number;
  /**
   * `starting` while the async spawn is in flight; `session` is null until
   * `running`. `integrating` once its verdict is with {@link Landing} — still
   * live, so the task neither completes nor frees its dependents until the
   * landing says so.
   */
  phase: AttemptPhase;
  session: IRunnerSession | null;
  /** Null until its lease opens. */
  cwd: string | null;
  /** The scratch folder a script that works outside the checkout runs from (ADR-0020), removed as it ends; null for any other. */
  scratch: string | null;
  worktree: boolean;
  integration: Promise<LandingOutcome> | null;
  /** The workspace's tracked state as the attempt started, when its tree is checked; what that check compares with. */
  snapshot: TreeSnapshot | null;
  /** What it asked to run, when its tree is checked: each tool call's and request's arguments, which tell where it reached (ADR-0020). */
  calls: string[];
  /** What those calls are shown to write (`callWrites`), when its tree is checked: the files a revert may take as its own. */
  writes: string[];
  /** Its calls' writes until each settles: only a call that ran, or a request that was allowed, is shown to write. */
  readonly ledger: WriteLedger;
  /**
   * Set as its verdict arrives, before the verdict is applied: the turn that
   * called `task_complete` ends while the verdict is still settling, and must
   * not read as waiting for input.
   */
  decided: boolean;
  /** The task skills put in this attempt's prompt, as read from where it runs. */
  skills: readonly TaskSkillSnapshot[];
  /** What binds it, as it was told at its start; null until its runner is spawned (ADR-0018 C3). */
  binding: AttemptBinding | null;
  /** What a person or the planner sent it since, as its runner read it. */
  readonly told: string[];
  /** The handoffs its first message carried, which `read` leaves out; none once its context was compacted or cleared (ADR-0047). */
  carried: ReadonlyMap<string, CarriedHandoff>;
  /** The message it was spawned with, until its turn starts: its job, not something it was told since. */
  opening: string | null;
  /** Why the running turn failed, as the runner reported it, if it did. */
  turnError: TurnFailure | null;
  /** The workspace's variables the runner started with: the account its sign-in failure is judged against (ADR-0016). */
  env: Record<string, string>;
  /** Where the running turn's output starts in the session's. */
  turnOutputFrom: number;
  /** The completion reminder went out: once per attempt, so a second turn without `task_complete` waits for input. */
  reminded: boolean;
  /** Tries of a turn its provider failed spent in a row (ADR-0018 E1); a turn that ends any other way starts them over. */
  providerRetries: number;
  /** The try waiting out its backoff, until it goes or the attempt ends. */
  providerRetry: ReturnType<typeof setTimeout> | null;
  /**
   * Its runner was told to stop (ADR-0018, L1). What it reports as it winds
   * down is still this attempt's, though the attempt has ended.
   */
  runnerStopped: boolean;
  /**
   * The plan scope it was claimed in. A plan loaded after it ends the scope:
   * what the runner still reports belongs to the old plan's task, never to a
   * task of the new one that happens to reuse its id.
   */
  readonly planScope: number;
  /** A script task's attempt (ADR-0035): the script runner runs its body, with no model. */
  readonly script: boolean;
  /** A delegated task's attempt (ADR-0055 D3): a child plan, behind the runner seam. */
  readonly delegated: boolean;
  /** The mode its runner starts in, settled as it is claimed ({@link Attempts.launchModeOf}); none for a script or a delegated task. */
  readonly mode: string | undefined;
  /** A read-only attempt's `run_command` (ADR-0046), ended with the attempt. */
  shell: TaskShell | null;
  /** A read-only attempt's `fetch` and `web_search` (ADR-0046), ended with the attempt. */
  web: TaskWebReader | null;
  /** The patch it last saved (ADR-0050), which its handoff names. */
  patch: HandoffPatch | null;
  /** The handoff written into its log with the verdict it reached (ADR-0081), which its settling does not write again. */
  reachedHandoff: StoredHandoff | null;
  /**
   * What its runner's accepted `task_complete` call reported, while the report
   * still stands (ADR-0018, L1): a receipt for surfaces, never a verdict. A new
   * turn or a message the runner reads voids it, as it voids the report.
   */
  receipt: Verdict['reported'] | null;
  /**
   * Which spawn of its runner waits for Ordewell's tools to connect
   * (ADR-0025); null until its runner starts and once the tools connect.
   * Progress for surfaces: the wait itself is the runner's.
   */
  attaching: 1 | 2 | null;
  /** Its latest running-long flag (ADR-0018 W1), advisory: null until it runs long or compacts on its own. */
  runningLong: RunningLongEvent | null;
  /** The park its `wait_for` was granted (ADR-0074), which ends it as its turn ends; null otherwise. */
  parking: GrantedPark | null;
  /** Ends a granted park whose runner keeps its turn open past {@link PARK_GRACE_MS}. */
  parkTimer: ReturnType<typeof setTimeout> | null;
  /**
   * Aborted as the attempt ends, so a runner still starting — waiting for its
   * tools to attach, or respawning — is taken back then, not once it reports.
   */
  readonly spawning: AbortController;
  /** What the claim reserved; released as the attempt ends (ADR-0059 L1). */
  readonly lease: ReservedLease;
  /** What its node's ledger holds for it, below the root and never for a script (ADR-0056 M5). */
  readonly hold: BudgetHold | null;
  /** What its lease opened, which the attempt's result is read from (L2); null until then. */
  opened: OpenLease | null;
  /** The runner session last saved on its task while it runs; unset until its runner is seated. */
  noted?: string | null;
  /**
   * Whether what ended it keeps its worktree (ADR-0013): a cancel or a Stop
   * does. Its ender could not reach a workspace still being made, so the
   * attempt lets that one go late by the same decision.
   */
  endKeeps: boolean;
}

/**
 * Remove an attempt's scratch folder (ADR-0020), once: nothing in it is the
 * task's result, which is its exit and output. A folder a process still holds
 * on Windows is left to the system's temporary files.
 */
function dropScratch(attempt: TaskAttempt): void {
  const dir = attempt.scratch;
  if (!dir) return;
  attempt.scratch = null;
  void rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
}

/** What a checkpoint nobody answered at Act is rejected with: the runner reads it and goes on without that step. */
const CHECKPOINT_NO_DECISION = 'no decision in time: nobody answered this checkpoint while the run acts for the user, so do not take that step. Go on without it, or end the task blocked, saying what it needs a person for.';

const DEFAULT_GIT: GitInvoker = { exec: defaultExecFile, resolvePath: () => augmentedPath() };

/**
 * What a live attempt tells a task's status that the plan does not hold: each
 * fact ends with the attempt. A status update carries them as they are
 * (`TaskStatusFacts`), so a new one is added here, set in
 * {@link Attempts.liveAttempt}, and nothing between here and there names it.
 */
export interface LiveAttemptFacts {
  /** Since when its runner has been silent, advisory; null while it is not idle. */
  idleSince: string | null;
  /** Messages waiting for its turn to end, oldest first. */
  queued: readonly QueuedTaskMessage[];
  /** The whole question of the checkpoint it waits at; undefined once that settles or when none waits. */
  checkpoint: string | undefined;
  /** What its runner reported through `task_complete`, while the report stands (ADR-0018, L1); null otherwise. */
  completionReceived: Verdict['reported'] | null;
  /** Which spawn of its runner waits for Ordewell's tools to connect (ADR-0025): 1, or 2 after its one respawn; null when none does. */
  attaching: 1 | 2 | null;
  /** Its latest running-long flag (ADR-0018 W1); null when it has none. */
  runningLong: RunningLongEvent | null;
}

/** A task's live attempt as it stands when asked: starting, running or landing. */
export interface LiveAttempt {
  readonly taskId: string;
  readonly attempt: number;
  readonly phase: AttemptPhase;
  /** Null while its spawn is in flight. */
  readonly sessionId: string | null;
  readonly runner: string;
  readonly cwd: string | null;
  readonly startedAt: string;
  readonly skills: readonly TaskSkillSnapshot[];
  /** It holds a slot: every one does but a delegated task's (ADR-0055 D18). */
  readonly holdsSlot: boolean;
  /** A continue whose saved session its runner could not take up, so it runs in a new one (ADR-0018 K1). */
  readonly startedAfresh?: boolean;
  /** An answer to its checkpoint would reach it. */
  readonly awaitsCheckpoint: boolean;
  /** Why its last turn failed, in its runner's words; undefined when it did not. */
  readonly turnFailure: string | undefined;
  readonly facts: LiveAttemptFacts;
}

/** What the rest of the session reads of a plan's attempts: {@link Attempts} answers it, so nothing in between relays it. */
export interface AttemptReads {
  /** The task's live attempt; undefined when none is. */
  liveAttempt(taskId: string): LiveAttempt | undefined;
  /** The deadline of the checkpoint the task waits at: since when, however often it was put off, and whether half of it is over. Undefined while none runs. */
  checkpointDeadline(taskId: string): { readonly since: number; readonly halfOver: boolean } | undefined;
  /** The number of the task's latest attempt, live or ended; 0 before any ran. */
  latestAttempt(task: Readonly<Task>): number;
  /** Recent clean output of the task's latest attempt, running or ended; null if it never ran. */
  liveTail(taskId: string, opts: LiveTailOptions): LiveTail | null;
}

/** What the user is told of a start that failed. */
export interface AttemptNotice {
  level: 'warn' | 'error';
  text: string;
  /** Toasted only, as a failed verdict is; otherwise a surface that shows no toasts hears it too. */
  toastOnly?: true;
}

/**
 * How a start that never ran leaves its task. Nothing ran, so no verdict is
 * recorded, and the error it failed with decides:
 * - `failed`: it cannot run as the plan holds it — a skill it names is
 *   missing, its runner refused the Ordewell server or its saved session —
 *   so it blocks its dependents until a retry passes (ADR-0034).
 * - `held`: it may run if started again, so it stays not started, out of the
 *   scheduler with `hold` as the reason, and blocks nothing. `settles` when a
 *   supervisor is to hear of it, as of a runner that never connected (ADR-0022, S2).
 * - `conflict`: a repair that could not start leaves the task as its
 *   conflict did, waiting on the user (ADR-0015).
 */
export type SpawnFailure =
  | { leaves: 'failed'; summary: TaskOutputSummary; keepWorktree: boolean; notice: AttemptNotice }
  | { leaves: 'held'; hold: string; notice: AttemptNotice; settles: boolean; preserveWorktree?: boolean; keepWorktree?: boolean }
  | { leaves: 'conflict'; why: string };

/**
 * How an attempt ended on its own, for the scheduler to apply: it marks the
 * task, settles the run and starts what follows. By the time one is reported
 * the attempt is over — no longer live, its runner told to stop — and any
 * verdict and handoff are recorded on the task. Endings the scheduler causes
 * itself (cancel, retry, skip, Mark complete, stop, a plan load) are not
 * reported: the scheduler ends those through {@link Attempts.end}.
 *
 * - `passed`: its verdict passed and Landing settled its work.
 * - `files-changed`: an ops attempt passed but changed tracked files in the
 *   checkout (ADR-0020), so nothing of it is committed. At Act only the
 *   attempt's own files, whose revert did not happen whole; `patch` is the
 *   diff saved before it, if it was.
 * - `files-reverted`: at Act, an ops attempt passed having changed files of
 *   its own its brief does not name: those went back to what they held before
 *   it, their diff saved as `patch` (an absolute path). `named` were kept,
 *   `foreign` (made by something else) left alone. A `passed` one at Act
 *   carries in `ops` what it kept and what it left.
 * - `failed`: its verdict did not pass; `unresumed` when it was a continue
 *   whose runner never found the session it was told to resume.
 * - `repaired`: a conflict repair's verdict, settled by Landing; the task
 *   keeps the verdict its own work earned (ADR-0015).
 * - `usage-limited`: its runner's usage limit ended it — mid-turn, as a turn's
 *   error, or by refusing its start — which is a pause, not a verdict
 *   (ADR-0018, U1). `said` is what the runner reported; `output` what the
 *   attempt printed.
 * - `turn-failed`: at Act, its turn failed on what a wait fixes (`failed`: its
 *   provider, its account's funds, its login), and it retries from its saved
 *   session; no verdict either. `failure` is the turn's error.
 * - `parked`: its `wait_for` was granted and its turn ended (ADR-0074): no
 *   verdict, and `parked` is what the task saves for the start that goes on.
 * - `spawn-failed`: it never ran; see {@link SpawnFailure}.
 * - `unsettled`: applying its verdict threw. `attempt` when it was still live
 *   and has been ended for it; null when it had settled and what followed threw.
 */
export type AttemptEnded =
  | { kind: 'passed'; task: Task; attempt: EndedAttempt; verdict: Verdict; landing: LandingOutcome; ops?: { kept: string[]; foreign: string[] } }
  | { kind: 'files-changed'; task: Task; attempt: EndedAttempt; verdict: Verdict; files: string[]; patch?: string }
  | ({ kind: 'files-reverted'; task: Task; attempt: EndedAttempt; verdict: Verdict; patch: string } & OpsChanges)
  | { kind: 'failed'; task: Task; attempt: EndedAttempt; verdict: Verdict; unresumed: string | null; signedOut: string | null }
  | { kind: 'repaired'; task: Task; attempt: EndedAttempt; verdict: Verdict; landing: LandingOutcome }
  | { kind: 'usage-limited'; taskId: string; attempt: EndedAttempt; said: string | TurnFailure; output: string }
  | { kind: 'turn-failed'; taskId: string; attempt: EndedAttempt; failure: TurnFailure; failed: Exclude<TurnFailureKind, 'usage-limit' | 'other'>; output: string }
  | { kind: 'parked'; taskId: string; attempt: EndedAttempt; parked: Parked; reason: string }
  | { kind: 'spawn-failed'; task: Task; attempt: EndedAttempt; failure: SpawnFailure }
  | { kind: 'unsettled'; taskId: string; attempt: EndedAttempt | null; reason: string };

/** What became of an ops attempt's tracked changes at Act: see {@link Attempts.opsChangesAtAct}. */
type OpsSettled =
  | { kind: 'kept'; changes: OpsChanges }
  | { kind: 'reverted'; changes: OpsChanges; patch: string }
  | { kind: 'held'; files: string[]; patch?: string };

/** The claim a start took, as the scheduler granted it. */
export interface AttemptClaim {
  admission: Admitted;
  isolationDecision: IsolationDecision | null;
  /** A continue of the task's saved session (ADR-0018, K1); a fresh session when absent. */
  continuation?: Continuation | null;
  autoResumed?: boolean;
  /** Reserved in the claim's own synchronous step (ADR-0059 L1). */
  lease: ReservedLease;
}

/** What a control on a running task's turn is, as a refused {@link TaskControlError} names it: "no turn to …". */
export type TaskControl = keyof typeof CONTROL_WORDS;

/** The scheduler's side of an attempt: what it is told, and what it answers about the task across attempts. */
export interface AttemptsHost {
  /** Apply how an attempt ended. Awaited: the attempt's own path, a spawn or a verdict, goes on only once it has settled. */
  settle(ended: AttemptEnded): Promise<void>;
  /** Leave an attempt that has ended its own run as `ending` leaves it, the one way every attempt ends (`AttemptEnder`). */
  ended(taskId: string, ending: AttemptEnding, attempt: EndedAttempt): void;
  /** Mark complete is landing the task: in progress with no attempt for as long as that takes. */
  completing(taskId: string): boolean;
  /** The task has been retried since the session loaded, so an attempt before this one ran even when nothing of it is left. */
  retried(taskId: string): boolean;
  /** The round a loop's check ran before this one, and what it reported (ADR-0045). */
  previousRound(taskId: string): { round: number; report?: string } | undefined;
  emit<K extends keyof OrchestratorObserver>(event: K, ...args: Parameters<NonNullable<OrchestratorObserver[K]>>): void;
  tell(level: 'info' | 'warn' | 'error', message: string): void;
  /** Work nothing awaits: a rejection is said, not left unhandled. */
  unawaited(work: Promise<unknown>, failure: string): void;
  /** The run's supervisor acts for the user (Act): a turn that failed on what a wait fixes retries from its saved session by itself. */
  retriesFailedTurns?(): boolean;
  /** A turn of the task ended with no error: the delay before its next failed turn's retry starts over. */
  turnPassed?(taskId: string): void;
}

/**
 * Everything an attempt runs on but its host: built once by
 * {@link TaskOrchestrator.compose}, so a capability only attempts use is
 * declared here and in the options, not forwarded through the scheduler.
 */
export type AttemptEnvironment = Omit<AttemptsDeps, 'host'>;

export interface AttemptsDeps {
  notifications: INotification;
  runner: IRunner;
  /** Runs script tasks' bodies (ADR-0035), in place of a registered runner. */
  scriptRunner: IRunner;
  /** Runs delegated tasks' child plans (ADR-0055 D3). */
  childPlanRunner: IRunner;
  store: PlanStore;
  output: TaskOutputSource;
  /** The run an attempt works in. */
  runs: Pick<IsolationRunController, 'snapshotWorkspace' | 'filesChangedSince' | 'revertSince' | 'openWorktreesOf' | 'declaredWorktreesOf' | 'undeclaredWritesOf' | 'repoRoots' | 'skillLayout' | 'inRepoGroup' | 'taskRepos' | 'snapshotsOf' | 'workspaceOf' | 'epoch' | 'stillToLetGo' | 'inChildPlan' | 'userCheckout' | 'landedConfigOf' | 'watchGitConfig' | 'noteConfigCall' | 'settleGitConfig'>;
  /** What becomes of a workspace an attempt ended while opening, and how work kept elsewhere comes back to one. */
  leases: Pick<ExecutionBackend, 'letGo' | 'collect'>;
  /** This node's side of the tree's ledger; absent at the root, and on a flat run, which has none (ADR-0056 M5). */
  budget?: Pick<NodeBudget, 'hold' | 'spent'>;
  /** The child a delegated task's last attempt left goes, as its next attempt starts afresh (ADR-0055 D15). */
  discardChild?: (task: Readonly<Task>) => Promise<void>;
  /** A passed attempt's work, or a repair's, onto the integration branch, while the attempt stays live. */
  landing: Pick<Landing, 'landPassed' | 'settleRepair' | 'nextRepair' | 'repairPrompt' | 'takeInMessage'>;
  registry: RunnerRegistry | null;
  /**
   * The run's supervisor acts for the user (`actsForUser`): an ops attempt's tracked changes are then sorted, not held (ADR-0020),
   * each attempt's runner is told what a request decided with nobody asked allows (ADR-0029), and a launch's
   * configuration hold waits on nobody: what a brief names is kept, the rest put back (ADR-0028). Absent, it does not.
   */
  actsForUser?: () => boolean;
  /**
   * Until when the Act supervisor cannot answer, its wake-ups held by its
   * rate guard's pause or a failed turn's next try; undefined while it can.
   * A checkpoint's deadline runs from then.
   */
  supervisorAwayUntil?: () => number | undefined;
  /**
   * When the planner's turn that read the task's question began, `unread`
   * while that turn is still to come by itself, and undefined when neither is
   * known. A subplanner's question has its deadline from then (ADR-0056 M8).
   */
  questionRead?: (taskId: string) => number | 'unread' | undefined;
  /** The workspace root, read at call time — VS Code can change it. */
  workspaceRoot: () => string;
  /** The workspace's own variables for a task's cwd (ADR-0016). */
  workspaceEnv: (cwd: string) => Promise<WorkspaceEnv>;
  /** The skill catalog over workspace roots, as {@link workspaceSkillRoots} orders them — read at each spawn. */
  skillsAt: (roots: readonly string[]) => SkillLookup;
  /** What the task's last saved attempt did, or null when it left no log (ADR-0020). */
  previousAttemptFromLog: (taskId: string) => string | null;
  previousHandoffFromLog: (taskId: string) => StoredHandoff | undefined;
  /**
   * The newest attempt the task has a saved log for, 0 for none. An attempt's
   * log is saved under its number, so a new one is numbered past a log kept
   * from before the task had ledgers.
   */
  lastLoggedAttempt: (taskId: string) => number;
  /** A read-only attempt's shell (ADR-0046); absent, its runner is given no `run_command`. */
  taskShell?: (site: TaskShellSite) => TaskShell | undefined;
  /** Where the session keeps the files people sent, which a task's runner reads in place; absent, a task is told of none. */
  attachmentPlace?: () => AttachmentPlace | undefined;
  /**
   * The session's web fetcher for one read-only attempt, by its task's title
   * (ADR-0046, `IWebFetcher.forTask`), asked once per attempt so each has its
   * own web-read budget. Absent, its `fetch` and `web_search` are not available.
   */
  taskWebFetcher?: (task: string) => IWebFetcher | undefined;
  /**
   * Keep a read-only attempt's saved patch beside its log, in place of one it
   * kept before, and say where, relative to the workspace root (ADR-0050).
   * Absent, `save_patch` is not available.
   */
  keepPatch?: (taskId: string, attempt: number, patch: Buffer) => string;
  /** The git a change attempt's `apply_patch` runs; the system's by default. */
  git?: GitInvoker;
  /**
   * Write an attempt's whole handoff into the log of the attempt `sessionId`
   * ran (ADR-0047). A task that ran no session, a user task, gets a log of its own.
   */
  recordHandoff: (sessionId: string | undefined, taskId: string, handoff: StoredHandoff) => void;
  /**
   * Write the verdict an attempt reached into its log, with the handoff it
   * reached it with, in one append, at once and before anything acts on it:
   * what a reload settles the task by (ADR-0081). An accepted `task_complete`
   * report is written the same way, as the call returns.
   */
  /** False when the entry did not reach the attempt's log: a verdict a reload cannot settle by is landed by nobody unasked (ADR-0081). */
  recordVerdict?: (sessionId: string | undefined, taskId: string, reached: ReachedVerdict | ReportedCompletion, handoff?: StoredHandoff) => boolean;
  /** The session's saved task logs, which a task's `read` reads handoffs from (ADR-0047). */
  taskLog: TaskLogReader;
  /** The plans below this one (ADR-0057 R1); absent or null with nothing delegated. */
  subtree?: () => Promise<Subtree | null>;
  /** This plan's node in its tree, what a reference is pinned under. Absent, the root's. */
  planNode?: () => string;
  /** This plan's board; null for a flat plan, which has none (ADR-0057 R8). */
  board?: () => Promise<NodeBoard | null>;
  /** What starting a research task owes the planner (ADR-0037 R3). */
  research?: Pick<ResearchTasks, 'started'>;
  /** This node's autonomy, as its mandate reads it (ADR-0056 M6). */
  autonomous: () => boolean;
  /**
   * The user's level, the root's setting, read as a task launches: a child's
   * mandate keeps the autonomy it opened with, so a level lowered since must
   * still hold that child's launches for configuration (ADR-0028).
   */
  rootAutonomous: () => boolean;
  /** Where the run's first look at the checkout's configuration is kept on disk, so it outlives a restart; absent, in memory only. */
  configBaselineFile?: () => string | undefined;
  /** Why a script that would land its work may not run unsealed now; absent at a root, whose scripts ADR-0035 answers for. */
  startUnsealed?: (task: Readonly<Task>) => string | null;
  host: AttemptsHost;
}

/**
 * Task attempts (CONTEXT.md, "Task attempt"): every live attempt, from the
 * claim the scheduler grants through its spawn, its runner's turns and its
 * verdict to its end. This owns the attempt map, the runner sessions, the
 * VerdictEngine wiring and the attempt's output; the scheduler owns which
 * task starts and what follows. However an attempt ends on its own — a
 * verdict, its runner's usage limit, a spawn that failed — it is reported as
 * one {@link AttemptEnded} to the scheduler's `settle`, as Landing answers
 * with a LandingOutcome, so this never marks a task done, failed or held.
 */
export class Attempts implements AttemptReads {
  private readonly live = new Map<string, TaskAttempt>();
  /** What each task's session has been told, its continues included, for the attempt that goes on in it. Not saved: after a restart a continue knows its own message and the brief. */
  private readonly toldBefore = new Map<string, string[]>();
  /** Each task's refused requests with their reasons, kept as long as {@link toldBefore} is. */
  private readonly denials = new Map<string, Denial[]>();
  /**
   * Attempts ended from under their spawn while it was in flight, until it
   * lets their workspace go: an end that comes later still decides what it
   * keeps, so a task deleted after a cancel loses the worktree the cancel kept
   * (ADR-0013).
   */
  private readonly unspawned = new Map<string, TaskAttempt>();
  /** Bumped by every plan load: an ended attempt's wind-down belongs to the scope before it. */
  private planScope = 0;
  private readonly startConfig: TaskStartConfig;
  /** Each task's runners still winding down once stopped: a continue waits for them (ADR-0018, L1). */
  private readonly windDowns = new Map<string, Promise<void>>();
  /**
   * Each task's lease still opening, settled either way. Its prepare drops the
   * last attempt's record before it writes the new one, so a Mark complete
   * meanwhile would read nothing to land (ADR-0013).
   */
  private readonly openings = new Map<string, Promise<void>>();
  /**
   * How often each task has spawned, which numbers its next attempt. It
   * describes the task across attempts, so it lives outside the record:
   * ending an attempt must not forget how often the task has run.
   */
  private readonly spawnCounts = new Map<string, number>();
  // Read when a flag falls due, so a task that passed meanwhile raises the threshold (ADR-0018 W1).
  private readonly verifier = new VerdictEngine({ runningLongThreshold: (taskId) => runningLongThreshold(this.deps.store.planTasks, taskId) });
  /** What the workspace env has already warned about, so a run says it once, not per task. */
  private readonly envWarnings = new Set<string>();
  private readonly host: AttemptsHost;
  /** At Act, when each waiting checkpoint is rejected if nobody has answered it (ADR-0029); in memory only. */
  private readonly checkpointDeadlines = new Map<string, { since: number; halfOver: boolean; timer: ReturnType<typeof setTimeout>; half: ReturnType<typeof setTimeout> }>();
  /** This plan's own planner waits on the plan above, so no checkpoint here is on a deadline: see {@link holdQuestions}. */
  private questionsHeld = false;

  constructor(private readonly deps: AttemptsDeps) {
    this.host = deps.host;
    // Only what configDiffers puts back reads the copy, so only such a run keeps it on disk.
    this.startConfig = new TaskStartConfig(deps.configBaselineFile, () => !deps.runs.inChildPlan && deps.actsForUser?.() === true);
    this.verifier.onVerdict((taskId, verdict) => { void this.deliver(taskId, verdict); });
    this.verifier.onCheckpoint((taskId, summary, atLimit) => {
      const task = this.deps.store.get(taskId);
      if (!task) return;
      this.deps.store.markAwaitingUser(taskId, 'checkpoint');
      // A repair's too: a restart loses it the same way, and the child is what is left to Continue (ADR-0055 D17).
      if (task.type === 'delegated') this.deps.store.parkQuestion(taskId, summary);
      if (atLimit) this.deps.store.waitAtLimit(taskId);
      this.verifier.pauseIdle(taskId);
      this.armCheckpointDeadline(taskId);
      this.host.emit('onTaskSettled', { taskId });
      this.host.emit('onTaskChanged');
      this.host.emit('onCheckpoint', { taskId, taskTitle: task.title, summary });
    });
    this.verifier.onCheckpointWithdrawn((taskId) => {
      this.endCheckpointDeadline(taskId);
      if (!this.awaitsCheckpoint(taskId)) return;
      this.deps.store.markInProgress(taskId);
      this.host.emit('onTaskChanged');
    });
    // idleSince is advisory UI state, not a store mutation — broadcast it
    // through the same onTaskChanged seam without touching PlanStore. Null
    // comes as it speaks, waits for something else or ends, teardown included.
    this.verifier.onIdleChange((taskId, idleSince, longSilenceMs, waiting) => {
      if (idleSince) this.host.emit('onTaskIdle', { taskId, idleSince, ...(longSilenceMs !== undefined ? { longSilenceMs } : {}), ...(waiting ? { waiting } : {}) });
      else this.host.emit('onTaskQuietOver', { taskId, untold: () => this.verifier.silenceUntold(taskId) });
      this.host.emit('onTaskChanged');
    });
    // Advisory like going quiet: shown on the row, and the supervisor's to weigh (ADR-0018 W1, ADR-0057 R4).
    this.verifier.onRunningLong((taskId, facts) => {
      const attempt = this.live.get(taskId);
      if (!attempt) return;
      const runningLong = { ...facts, attempt: attempt.attempt };
      this.host.emit('onTaskRunningLong', { taskId, runningLong });
      // The supervisor's to weigh, and nothing its row says: a task that repeats itself may not have run long.
      if (facts.reason === 'repeated_failure') return;
      attempt.runningLong = runningLong;
      this.host.emit('onTaskChanged');
    });
  }

  has(taskId: string): boolean {
    return this.live.has(taskId);
  }

  /** How many attempts are live. */
  get size(): number {
    return this.live.size;
  }

  /** How many of them hold a slot: what this Session's readiness counts, the pool being the tree's (ADR-0055 D18). */
  get slotsHeld(): number {
    return [...this.live.values()].filter((a) => a.lease.holdsSlot).length;
  }

  /** How many are scripts that work outside the checkout, which hold no slot (ADR-0059 L1). */
  get waits(): number {
    return [...this.live.values()].filter((a) => outsideCheckout(a.kind)).length;
  }

  taskIds(): string[] {
    return [...this.live.keys()];
  }

  /** The task of a live attempt that no Merge all may run beside ({@link mergeExcludes}), if any. */
  excludingMerge(): string | undefined {
    return this.excludingMergeAll()[0];
  }

  /** Every such task, for the user to be asked about by name (ADR-0020). */
  excludingMergeAll(): string[] {
    return [...this.live.values()].filter((a) => mergeExcludes(a.kind)).map((a) => a.taskId);
  }

  checkpointDeadline(taskId: string): { readonly since: number; readonly halfOver: boolean } | undefined { return this.checkpointDeadlines.get(taskId); }

  liveAttempt(taskId: string): LiveAttempt | undefined {
    const live = this.live.get(taskId);
    if (!live) return undefined;
    return {
      taskId: live.taskId,
      attempt: live.attempt,
      phase: live.phase,
      sessionId: live.session?.id ?? null,
      runner: live.runner,
      cwd: live.cwd,
      startedAt: live.startedAt,
      skills: live.skills,
      holdsSlot: live.lease.holdsSlot,
      startedAfresh: ('asked' in live.kind && live.kind.asked !== undefined) || ('afresh' in live.kind && live.kind.afresh !== undefined),
      awaitsCheckpoint: this.awaitsCheckpoint(taskId),
      turnFailure: live.turnError?.message,
      facts: {
        idleSince: this.verifier.getIdleSince(taskId),
        queued: live.session?.queued() ?? [],
        checkpoint: this.verifier.getCheckpointQuestion(taskId),
        completionReceived: live.receipt,
        attaching: live.attaching,
        runningLong: live.runningLong,
      },
    };
  }

  /** Recent clean output of a task's latest attempt, running or ended; null if it never ran. */
  liveTail(taskId: string, opts: LiveTailOptions): LiveTail | null {
    return this.deps.output.liveTail(taskId, opts);
  }

  /** The kind a task's next attempt starts as, short of a repair or a continue: what is weighed before one exists. */
  nextKind(taskId: string): AttemptKind {
    const task = this.deps.store.get(taskId);
    return classifyAttempt(task ? this.workOf(task) : 'change', { carriedFrom: task?.carriedFrom });
  }

  /**
   * Take the claim the scheduler granted for `task`, as the plan holds it
   * now. The attempt is live, numbered and in progress before this returns,
   * so no other start can take the same task or slot; its spawn goes on in
   * the promise returned, and a spawn that fails is reported, not thrown.
   */
  start(task: Task, claim: AttemptClaim): Promise<void> {
    const { store } = this.deps;
    const work = this.workOf(task);
    // A parked task goes on from its park: in its session where its runner left one, else afresh from its files (ADR-0074).
    const resume = claim.continuation || work !== 'change' ? null : parkResume(task, store.planTasks);
    const continuation = claim.continuation ?? (resume?.resumeSessionId ? { message: resume.message, resumeSessionId: resume.resumeSessionId } : null);
    const parked = resume && !resume.resumeSessionId ? { from: sessionOwner(task) ?? store.resolveTaskRunner(task), message: resume.message } : null;
    const script = task.type === 'script';
    // A retry going on from work that landed nowhere for the repos it did not declare is told so (ADR-0014): its record still names them until it opens.
    const undeclared = task.carriedFrom ? this.deps.runs.undeclaredWritesOf(task.id) : undefined;
    // A move to another runner carries that work over too, whether or not its repos now include those repos.
    const declared = undeclared ? declaredWrites(task, this.deps.runs.repoRoots.map((repo) => repo.path)) : undefined;
    const stillUndeclared = undeclared && declared ? undeclared.filter((repo) => !declared.includes(repo)) : undefined;
    const kind = classifyAttempt(work, { repair: this.deps.landing.nextRepair(task.id), continuation, carriedFrom: task.carriedFrom, parked, undeclared, stillUndeclared });
    // A repair edits files, which a subplanner never does: it is a plain runner's (ADR-0055 D14).
    const delegated = task.type === 'delegated' && kind.kind !== 'repair';
    const runner = script ? SCRIPT_RUNNER : store.resolveTaskRunner(task);
    const mode = script || task.type === 'delegated' ? undefined : this.launchModeOf(task, runner);
    const attempt: TaskAttempt = {
      taskId: task.id,
      attempt: Math.max(this.spawnCounts.get(task.id) ?? 0, this.deps.lastLoggedAttempt(task.id), ...task.attemptUsage?.map((u) => u.attempt) ?? []) + 1,
      phase: 'starting',
      session: null,
      runner,
      mode,
      cwd: null,
      worktree: false,
      integration: null,
      kind,
      // Its own copy, even of a decision another claim was handed: it is what tells its workspace's record from a newer start's.
      isolationDecision: claim.isolationDecision && { ...claim.isolationDecision },
      snapshot: null,
      calls: [],
      writes: [],
      ledger: new WriteLedger(),
      startedAt: new Date().toISOString(),
      decided: false,
      skills: [],
      admission: claim.admission,
      autoResumed: claim.autoResumed === true,
      binding: null,
      told: [],
      carried: new Map(),
      opening: null,
      turnError: null,
      env: {},
      turnOutputFrom: 0,
      reminded: false,
      providerRetries: 0,
      providerRetry: null,
      runnerStopped: false,
      planScope: this.planScope,
      script,
      delegated,
      shell: null,
      web: null,
      scratch: null,
      patch: null,
      reachedHandoff: null,
      receipt: null,
      attaching: null,
      runningLong: null,
      parking: null,
      parkTimer: null,
      spawning: new AbortController(),
      lease: claim.lease,
      // A child plan's sessions hold their own; this one is no session (ADR-0056 M5).
      hold: script || delegated ? null : this.deps.budget?.hold() ?? null,
      opened: null,
      endKeeps: false,
    };
    this.spawnCounts.set(task.id, attempt.attempt);
    this.live.set(task.id, attempt);
    this.host.emit('onAttemptStep', { taskId: task.id, attempt: attempt.attempt });
    if (task.type === 'ai' && mode !== undefined && mode !== task.taskMode) this.relaunchedMode(task, runner, mode);
    this.deps.research?.started(task);
    // Before the status leaves: a surface may show its chat from the first
    // status of the attempt, with no output or usage required yet.
    store.markAttempted(task.id);
    // A script spends nothing a ledger counts: no model, no tokens (ADR-0035).
    if (!script) store.startAttemptUsage(task.id, attempt.attempt, attempt.runner, attempt.startedAt);
    // Saved with the claim, before its log opens: a reload must not take the last attempt's log for its (ADR-0081).
    else store.startScriptAttempt(task.id, attempt.attempt);
    store.setTaskOutputSummary(task.id, undefined, handoffKept(task, kind));
    store.markAttemptStarted(task.id);
    if (script) this.host.emit('onScriptClaimed');
    this.host.emit('onTaskChanged');
    return this.run(task, attempt);
  }

  /**
   * The one way an attempt ends. Dropping the record is itself what
   * invalidates a spawn still in flight ({@link run} kills the session it
   * receives for an attempt that is no longer current), and its cancel takes
   * back a runner still starting meanwhile.
   *
   * A user interruption also bumps the verifier's generation *before* stopping
   * the runner: a runner may fire onExit synchronously from
   * stop(), and if that exit reaches VerdictEngine under the still-valid
   * generation it delivers a verdict that marks the task 'completed' for one
   * tick — long enough for the scheduler to start a dependent task. Stop and
   * load reset the whole verifier themselves.
   *
   * What `ending` does with the worktree ({@link endKeeps}) is what a
   * workspace still being made as it ends is let go by too. An end that says
   * anything of the worktree ({@link endSays}) also reaches an attempt an
   * earlier end left still being made: its say is the later one. An end that
   * leaves the worktree to a landing or the next run leaves that attempt's as
   * it was. `runningMs` is the attempt's running time when the verifier that
   * kept it has already been reset.
   */
  end(taskId: string, ending: AttemptEnding, runningMs?: number): EndedAttempt | undefined {
    const { store } = this.deps;
    const attempt = this.live.get(taskId);
    this.live.delete(taskId);
    // Its question goes with it: left running, this deadline would cut short what the next attempt asks.
    this.endCheckpointDeadline(taskId);
    const session = attempt?.session ?? null;
    const nativeSessionId = session?.nativeSessionId() ?? null;
    // A spawn that ended its own attempt has left already, so nothing would take it off the list.
    if (attempt?.phase === 'starting' && ending !== 'spawn-failed') this.unspawned.set(taskId, attempt);
    else if (!attempt && endSays(ending)) {
      const unspawned = this.unspawned.get(taskId);
      if (unspawned) unspawned.endKeeps = endKeeps(ending);
    }
    // A runner that never started wrote nothing; a plan load takes the baselines with it.
    if (attempt && session && ending !== 'loaded') this.tellCheckoutConfig(taskId, attempt);
    const leaves = attemptLeaves(ending, attempt?.kind ?? null);
    if (attempt) {
      attempt.endKeeps = endKeeps(ending);
      attempt.spawning.abort();
      dropProviderRetry(attempt);
      dropParkTimer(attempt);
      store.endAttemptUsage(taskId, attempt.attempt, new Date().toISOString(), session?.sessionCost?.() ?? undefined, nativeSessionId ?? undefined, runningMs ?? this.verifier.runningMs(taskId));
      if (leaves.recordsStopped) store.setAttemptOutcome(taskId, attempt.attempt, 'stopped');
      this.deps.output.detach(taskId);
      attempt.shell?.end();
      attempt.web?.end();
      dropScratch(attempt);
    }
    // A branch is not the whole result: this is what a Continue resumes (ADR-0059 L2).
    const result = attempt && session ? attempt.opened?.exportResult({ runner: attempt.runner, nativeSessionId }) : undefined;
    if (attempt && result && !repairsChild(store.get(taskId), attempt.kind)) this.saveNativeSession(taskId, result.sessionState.nativeSessionId, attempt.runner);
    if (leaves.stopsRunner) {
      const task = store.get(taskId);
      if (task) this.verifier.clear(task);
      if (attempt) this.stopRunner(attempt);
    }
    if (attempt) this.letGoOfGitConfig(attempt);
    attempt?.lease.release(ending);
    attempt?.hold?.release();
    if (attempt) this.host.emit('onAttemptStep', { taskId, attempt: attempt.attempt, ending });
    return attempt;
  }

  /**
   * The user's Stop: every attempt ends, each runner let go as any ended
   * attempt's is, so what it reports meanwhile is still counted; whatever is
   * still starting goes too.
   */
  stopAll(): EndedAttempt[] {
    // Let the verifier go before the runners: a killed session fires its exit
    // synchronously, and under a still-valid generation that exit is a verdict
    // — for a conflict repair, one that lands work the stop just cancelled.
    // Its clocks go with it, so each attempt's running time is read first: a
    // wait for input left in would time the next start (ADR-0018 W1).
    const ran = new Map([...this.live.keys()].map((taskId) => [taskId, this.verifier.runningMs(taskId)]));
    this.verifier.reset();
    for (const attempt of this.live.values()) this.stopRunner(attempt);
    this.deps.runner.stopAll();
    this.deps.scriptRunner.stopAll();
    this.deps.childPlanRunner.stopAll();
    return this.endAll('stopped', ran);
  }

  /**
   * End what belongs to a plan being replaced, before it is swapped: its
   * ledgers are its tasks', and a task of the next plan that reuses an id
   * must not inherit them. The scope then closes, so a runner still winding
   * down reports into nothing rather than into the next plan.
   */
  unload(): EndedAttempt[] {
    const ended = this.endAll('loaded');
    this.planScope += 1;
    this.spawnCounts.clear();
    this.startConfig.clear();
    return ended;
  }

  /** The run ended, closed or stopped by the user: the next run takes its own configuration baseline (ADR-0028). */
  runEnded(): void {
    this.startConfig.runEnded();
  }

  /** A task leaving the plan: no later attempt of it is numbered from its runs. */
  forget(taskId: string): void {
    this.spawnCounts.delete(taskId);
  }

  /** Mark complete: the user vouches for the work, which is the verdict, and the task's verification ends. */
  markComplete(task: Task): Verdict {
    return this.verifier.markComplete(task);
  }

  /** Forget what the task's verification held, so nothing an earlier attempt left settles it. */
  clear(task: Task): void {
    this.verifier.clear(task);
  }

  /**
   * How a task's latest attempt ended and the handoff it left (ADR-0047): the
   * plan keeps the digest and the attempt's log the whole of it. One path for
   * an attempt a runner or a script ran, and for the completion a user marked.
   */
  handOver(taskId: string, summary: Task['outputSummary'], handoff: StoredHandoff | undefined, from?: Pick<TaskAttempt, 'attempt' | 'session' | 'kind'> & Partial<Pick<TaskAttempt, 'reachedHandoff'>>): void {
    const task = this.deps.store.get(taskId);
    const told = toldHandoff(task, handoff, from);
    // A repair's own goes to its attempt's log, where a read of that attempt finds it; the plan keeps the report (ADR-0057 R2).
    this.deps.store.setTaskOutputSummary(taskId, summary, from && repairsChild(task, from.kind) ? task?.handoff : told);
    if (told && !isDeepStrictEqual(told, from?.reachedHandoff)) this.deps.recordHandoff(from?.session?.id, taskId, told);
  }

  /**
   * The number of the task's latest attempt, live or ended; 0 before any ran.
   * A script's attempt has no ledger, so after a reload only its log says.
   */
  latestAttempt(task: Readonly<Task>): number {
    const known = Math.max(this.spawnCounts.get(task.id) ?? 0, ...task.attemptUsage?.map((u) => u.attempt) ?? []);
    return known > 0 || task.type === 'user' ? known : this.deps.lastLoggedAttempt(task.id);
  }

  /*
   * The saved reason says what the task waits on. The live attempt stays a
   * guard: a checkpoint reloaded from disk has no runner left to answer it,
   * and putting it back to in_progress would strand it with nothing behind it.
   */
  private awaitsCheckpoint(taskId: string): boolean {
    return this.deps.store.get(taskId)?.awaitingReason === 'checkpoint' && this.live.has(taskId);
  }

  approveCheckpoint(taskId: string, note?: string, by?: TurnAuthority): void {
    this.endCheckpointDeadline(taskId);
    if (!this.awaitsCheckpoint(taskId)) return;
    this.verifier.approveCheckpoint(taskId, note, by);
    this.deps.store.markInProgress(taskId);
    this.host.emit('onTaskChanged');
  }

  rejectCheckpoint(taskId: string, reason?: string, by?: TurnAuthority): void {
    this.endCheckpointDeadline(taskId);
    if (!this.awaitsCheckpoint(taskId)) return;
    this.verifier.rejectCheckpoint(taskId, reason ?? 'they gave no reason', by);
    this.deps.store.markInProgress(taskId);
    this.host.emit('onTaskChanged');
  }

  replyToCheckpoint(taskId: string, words: string): void {
    this.endCheckpointDeadline(taskId);
    if (!this.awaitsCheckpoint(taskId)) return;
    this.verifier.replyToCheckpoint(taskId, words);
    this.deps.store.markInProgress(taskId);
    this.host.emit('onTaskChanged');
  }

  /** The run was just delegated to Act: a checkpoint already waiting is held to the same deadline from now. */
  delegationChanged(): void {
    for (const taskId of this.live.keys()) if (this.awaitsCheckpoint(taskId)) this.armCheckpointDeadline(taskId);
  }

  /**
   * The planner that must answer this plan's checkpoints waits on the plan
   * above, or no longer does (ADR-0056 M8). While it waits a deadline would
   * reject a question a person still has in front of them, asked again one
   * level up; once it does not, each one waiting has its whole time again. Only
   * the planner right above a question counts: its own question is held in the
   * same way while the one above it asks, so this holds at any depth.
   */
  holdQuestions(held: boolean): void {
    this.questionsHeld = held;
    if (held) for (const taskId of [...this.checkpointDeadlines.keys()]) this.endCheckpointDeadline(taskId);
    else this.delegationChanged();
  }

  /**
   * The wake-up guard's pause is over: a question it held back from the planner
   * has its whole time from now, its half for the planner alone included.
   */
  restartQuestionTime(held: (taskId: string) => boolean): void {
    for (const taskId of [...this.checkpointDeadlines.keys()].filter(held)) {
      this.endCheckpointDeadline(taskId);
      this.armCheckpointDeadline(taskId);
    }
  }

  /**
   * At Act nobody may come to answer a checkpoint: one the supervisor left
   * is rejected after {@link ACT_DECISION_MS}, as a runner's request is
   * denied, so the runner goes on without that step or ends the task blocked.
   */
  private armCheckpointDeadline(taskId: string): void {
    if (!this.deps.actsForUser?.() || this.questionsHeld || this.checkpointDeadlines.has(taskId)) return;
    // The person's alone, so no silence of a planner's answers it (ADR-0056 M5).
    if (this.deps.store.get(taskId)?.atLimit) return;
    // Nothing else moves as it becomes a person's too, and the list is told of what moves. The timer
    // decides: a clock set back meanwhile would have the one telling come too soon to say it.
    const half = setTimeout(() => {
      const deadline = this.checkpointDeadlines.get(taskId);
      if (deadline) deadline.halfOver = true;
      this.host.emit('onTaskChanged');
    }, PLANNER_DECISION_MS);
    (half as unknown as { unref?: () => void }).unref?.();
    this.checkpointDeadlines.set(taskId, { since: Date.now(), halfOver: false, timer: this.checkpointTimer(taskId, ACT_DECISION_MS), half });
  }

  /**
   * What a subplanner's question still has of its ten minutes, counted from
   * when the turn that reads it runs: a busy tree or a usage limit can hold
   * that turn back for longer than the deadline (ADR-0056 M8). Unread, it has
   * them all, and is looked at again once they are over; a turn that has begun
   * since says when it did. A task runner's checkpoint has nothing left.
   */
  private questionTimeLeft(taskId: string): number {
    if (this.deps.store.get(taskId)?.type !== 'delegated') return 0;
    const read = this.deps.questionRead?.(taskId);
    if (read === undefined) return 0;
    return read === 'unread' ? ACT_DECISION_MS : read + ACT_DECISION_MS - Date.now();
  }

  private checkpointTimer(taskId: string, ms: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      const deadline = this.checkpointDeadlines.get(taskId);
      this.endCheckpointDeadline(taskId);
      const putOff = (by: number) => { if (deadline) this.checkpointDeadlines.set(taskId, { ...deadline, timer: this.checkpointTimer(taskId, by) }); };
      // The user took the run back meanwhile: a person answers it.
      if (!this.deps.actsForUser?.()) return;
      // What happens while the supervisor is away waits for it, and the deadline runs from its return.
      const away = this.deps.supervisorAwayUntil?.();
      if (away !== undefined && away > Date.now()) {
        putOff(away - Date.now() + ACT_DECISION_MS);
        return;
      }
      if (!this.awaitsCheckpoint(taskId)) return;
      const left = this.questionTimeLeft(taskId);
      if (left > 0) {
        putOff(left);
        return;
      }
      this.verifier.expireCheckpoint(taskId, CHECKPOINT_NO_DECISION);
      this.deps.store.markInProgress(taskId);
      this.host.emit('onTaskChanged');
    }, ms);
    // Never hold the process open on it.
    (timer as unknown as { unref?: () => void }).unref?.();
    return timer;
  }

  private endCheckpointDeadline(taskId: string): void {
    const deadline = this.checkpointDeadlines.get(taskId);
    if (!deadline) return;
    clearTimeout(deadline.timer);
    clearTimeout(deadline.half);
    this.checkpointDeadlines.delete(taskId);
  }

  /**
   * Hand the running task's runner `text` through `send`. A task waiting for
   * input is back in progress; one at a checkpoint is answered there instead.
   */
  message(taskId: string, text: string, control: TaskControl, send: (session: IRunnerSession, message: string) => string): string {
    const message = text.trim();
    if (!message) throw new TaskControlError('A message to a task cannot be empty.');
    const task = this.deps.store.get(taskId);
    const session = this.runningSession(taskId, control);
    // The command seam words this refusal for who asked (ADR-0029), so a model is told the tool or the card; this is for a caller past the seam.
    // A subplanner parks between turns, so it can hear one with its question still open; a runner is inside the call that asks.
    const parked = task?.type === 'delegated' && task.status === 'awaiting_user' && task.awaitingReason === 'checkpoint';
    if (task?.status === 'awaiting_user' && task.awaitingReason !== 'input' && !parked) {
      throw new TaskControlError(`Task "${task.title}" is at a checkpoint: approve or reject it instead.`);
    }
    const id = send(session, message);
    if (task?.status === 'awaiting_user' && !parked) this.deps.store.markInProgress(taskId);
    this.host.emit('onTaskChanged');
    return id;
  }

  forceSendQueued(taskId: string, id: string): boolean {
    const sent = this.runningSession(taskId, 'force').forceSendQueued(id);
    if (sent) this.host.emit('onTaskChanged');
    return sent;
  }

  removeQueued(taskId: string, id: string): boolean {
    const removed = this.runningSession(taskId, 'message').removeQueued(id);
    if (removed) this.host.emit('onTaskChanged');
    return removed;
  }

  async interrupt(taskId: string): Promise<void> {
    await this.runningSession(taskId, 'interrupt').interrupt();
  }

  private runningSession(taskId: string, control: TaskControl): IRunnerSession {
    const task = this.deps.store.get(taskId);
    if (!task) throw new TaskControlError(`No task ${taskId} in this plan.`);
    if (task.type === 'script') throw new TaskControlError(`Task "${task.title}" is a script task: it runs no model, so there is no turn to ${CONTROL_WORDS[control]}. Stop it, or edit its body and retry it.`);
    const attempt = this.live.get(taskId);
    const session = attempt?.session;
    if (!attempt || !session || attempt.phase !== 'running' || attempt.decided) {
      throw new TaskControlError(`Task "${task.title}" is not running, so there is no turn to ${CONTROL_WORDS[control]}.`);
    }
    return session;
  }

  /**
   * What a task's work is. A read-only task is one on the mode its runner's
   * manifest tags read-only (ADR-0001), which is what lands nothing (ADR-0046).
   */
  private workOf(task: Task): TaskWork {
    if (this.deps.store.isOps(task.id)) return worksOutsideCheckout(task) ? 'outside' : 'ops';
    if (task.type === 'delegated') return task.readOnly ? 'delegatedReadOnly' : 'delegated';
    if (task.type === 'script') return task.readOnly ? 'readOnly' : 'change';
    const modes = this.deps.registry?.get(this.deps.store.resolveTaskRunner(task))?.manifest.modes;
    return task.type === 'ai' && task.taskMode !== undefined && task.taskMode === taggedReadOnlyMode(modes) ? 'readOnly' : 'change';
  }

  private async run(task: Task, attempt: TaskAttempt): Promise<void> {
    if (!(await this.spawn(task, attempt))) return;

    // Committed as running: notify observers only now, outside the fallible
    // spawn path above, so an observer throwing here is never mistaken for a
    // failed spawn (which would tear down the attempt it just announced).
    if (attempt.worktree) this.host.emit('onIsolationChanged');
    this.host.emit('onTaskChanged');
    if (attempt.kind.kind === 'repair') {
      const group = this.deps.runs.inRepoGroup;
      const { n, limit } = attempt.kind.repair;
      this.host.tell('info', `Repairing the conflict of task "${task.title}" in its own ${group ? 'worktrees' : 'worktree'} (repair ${n} of ${limit}).`);
    } else {
      this.deps.notifications.info(`Task "${task.title}" ${attempt.kind.kind === 'continuation' ? 'continued' : 'started'} (${runnerLabel(attempt.runner)})`);
    }
  }

  /**
   * The fallible half of starting a task: resolving its cwd/worktree and
   * spawning the runner. Resolves false when the attempt never committed —
   * abandoned because it was ended from under it, or a failed spawn already
   * reported and settled (both leave {@link run} with nothing to announce).
   */
  private async spawn(task: Task, attempt: TaskAttempt): Promise<boolean> {
    const { store, runs } = this.deps;
    try {
      const { kind } = attempt;
      if (!attempt.script) {
        // Nothing can drive a runner without a structured connector, so it is
        // refused before a worktree is made for it.
        if (!supportsTaskMode(attempt.runner)) {
          const name = this.deps.registry?.get(attempt.runner)?.manifest.displayName ?? attempt.runner;
          throw new Error(`${name} has no structured connector, so Ordewell cannot run its tasks. Assign the task to another runner.`);
        }
        // The mode was settled as the attempt was claimed, and ADR-0001
        // forbids swapping it for another, so a host that cannot run it ends
        // the attempt before a worktree is made for it.
        const manifest = this.deps.registry?.get(attempt.runner)?.manifest;
        const unavailable = manifest && unavailableTaskModeMessage(manifest, this.modeOf(task, attempt));
        if (unavailable) throw new Error(unavailable);
      }
      // Resumed beside a runner still winding it down, a session would run in
      // two processes, and count from before what the first one still reports.
      // A child still stopping is one neither a Continue nor a discard can reach.
      if (kind.kind === 'continuation' || attempt.delegated) await this.windDowns.get(task.id);
      // A fresh attempt by any route starts its child over; a Continue, which is another kind, reopens it.
      if (kind.kind === 'delegated') await this.deps.discardChild?.(task);
      if (kind.kind === 'repair' && checksConfig(kind, attempt.script)) {
        const paths = await this.startConfig.check(runs, task.id, { epoch: runs.epoch, root: this.deps.workspaceRoot(), cwd: null, worktree: true });
        if (paths.length) await this.configDiffers(task, attempt, paths);
      }
      const intent = attemptWorkspace(kind);
      if (intent.kind === 'worktree' && !attempt.isolationDecision) throw new Error('No isolation decision was taken for this attempt.');
      const workspace = intent.kind === 'checkout' ? intent : { ...intent, decision: attempt.isolationDecision! };
      const opening = attempt.lease.open({ task, workspace, required: [] }, attempt.spawning.signal);
      const settled = opening.then(() => undefined, () => undefined);
      this.openings.set(task.id, settled);
      try {
        attempt.opened = await opening;
      } finally {
        if (this.openings.get(task.id) === settled) this.openings.delete(task.id);
      }
      const { cwd, worktree, previousWork, writable } = attempt.opened.workspace;
      // A container already runs it in a copy of the checkout; on this host it is given a folder of its own.
      if (outsideCheckout(kind) && !attempt.opened.placement) attempt.scratch = scratchDir('script');
      attempt.cwd = attempt.scratch ?? cwd;
      attempt.worktree = worktree;
      if (kind.kind !== 'repair' && checksConfig(kind, attempt.script)) {
        const paths = await this.startConfig.check(runs, task.id, { epoch: runs.epoch, root: this.deps.workspaceRoot(), cwd, worktree });
        if (paths.length) await this.configDiffers(task, attempt, paths);
      }
      if (checksTree(kind)) attempt.snapshot = await runs.snapshotWorkspace();
      // An ops or script task's effects on the checkout are what it was asked for, a child's tasks are watched themselves, and a container holds a copy.
      if (intent.kind === 'worktree' && !attempt.script && !attempt.delegated && !attempt.opened.placement) runs.watchGitConfig(attempt, task.title);
      if (this.live.get(task.id) !== attempt) return await this.leaveEnded(task, attempt);
      this.verifier.starting(task.id);
      // A silence saved before a restart was the attempt's before this one, and no output of it will end it.
      this.host.emit('onTaskQuietOver', { taskId: task.id, untold: () => {} });
      let session: IRunnerSession;
      if (attempt.script) session = await this.spawnScript(task, attempt, cwd, writable, attempt.scratch ?? cwd);
      else if (attempt.delegated) session = await this.spawnChildPlan(task, attempt, cwd, previousWork);
      else {
        try {
          session = await this.spawnRunner(task, attempt, cwd, writable, previousWork);
        } catch (err) {
          if (!this.startsAfresh(task, attempt, err)) throw err;
          session = await this.spawnRunner(task, attempt, cwd, writable, previousWork);
        }
      }

      // Stop/load/cancel can end the attempt while the async adapter is
      // starting. Do not resurrect that execution after the surface already
      // went idle — and compare identity, not presence, because a newer
      // attempt of the same task may have been claimed in the meantime.
      if (this.live.get(task.id) !== attempt) return await this.leaveEnded(task, attempt, session);
      attempt.phase = 'running';
      attempt.attaching = null;
      attempt.session = session;
      // A child's id is written as it is seated, and is what a crash leaves to reopen or discard it by, a repair or no (ADR-0055 D17).
      if (task.type !== 'delegated') this.noteNativeSession(task, attempt, session);
      store.clearCarriedFrom(task.id);
      const ran = attempt.kind;
      if (ran.kind === 'carryOver' && previousWork?.outcome === 'fallback') {
        this.host.tell('warn', `Task "${task.title}" starts fresh on ${runnerLabel(attempt.runner)}: the work its ${ran.undeclared || ran.asked ? 'earlier' : 'paused'} attempt on ${runnerLabel(ran.from)} left conflicts with the integration tip, so it was not carried over. It is kept on branch ${quotedList([...new Set(previousWork.preserved.map((kept) => kept.branch))])}.`);
      }
      if (takesSkills(ran)) store.setTaskAttemptSkills(task.id, [...attempt.skills]);
      this.watch(task, attempt, session);
      return true;
    } catch (err) {
      if (this.live.get(task.id) !== attempt) return await this.leaveEnded(task, attempt);
      this.end(task.id, 'spawn-failed');
      await this.host.settle(this.spawnFailed(task, attempt, err));
      return false;
    }
  }

  /**
   * A launch whose runner would read configuration that differs from where its
   * run started (ADR-0028). It goes ahead where it {@link launchesUnasked},
   * and the user is told, once per path in the run, through the channel a
   * hold's notice takes. Otherwise it is held, as the check's own rule says,
   * unless the run's supervisor acts for the user, outside a child plan: then
   * nobody is left to wait on. What a brief of the run names becomes the run's baseline, and
   * the launch goes on; anything else is put back as the run found it and
   * the launch fails, saying what and why, for the supervisor to replan.
   */
  private async configDiffers(task: Task, attempt: TaskAttempt, paths: string[]): Promise<void> {
    const { runs } = this.deps;
    if (this.launchesUnasked(task, attempt)) {
      const untold = this.startConfig.untold(runs.epoch, 'launch', paths);
      if (untold.length) this.host.tell('warn', unheldConfigNotice(task.title, untold));
      return;
    }
    const found = this.startConfig.found(paths);
    // In a child plan the hold is the subplanner's own to release (ADR-0055 D20), so it stays a hold there.
    if (runs.inChildPlan || !this.deps.actsForUser?.()) throw new TaskStartConfigError(found, runs.inChildPlan);
    const named = namedInBriefs(this.deps.store.allTasks, paths);
    if (named.size) {
      this.startConfig.accept(paths, [...named.keys()]);
      this.host.tell('info', acceptedConfigNotice(task.title, named));
    }
    const unnamed = paths.filter((name) => !named.has(name));
    if (!unnamed.length) return;
    const restored = await this.startConfig.restore(paths, unnamed);
    const tree = unnamed.filter((name) => found.base.includes(name));
    const landedBy = tree.length ? this.deps.store.allTasks.filter((t) => runs.landedConfigOf(t.id).some((name) => tree.includes(name))).map((t) => t.title) : [];
    throw new ConfigRestoredError(restoredConfigReason(restored, found.base, landedBy, restored.displacedTo));
  }

  /**
   * Whether the launch's runner does not ask before a command, so a hold for
   * configuration keeps no question in place (ADR-0028): the user's level and
   * this node's autonomy are both Full as it launches, and the mode its runner
   * starts in is one that runner's manifest tags for Full. A delegated task's
   * own start is a child plan, whose tasks have no mode yet, and a fact that
   * cannot be read is not taken as proof, so either launch is held as the
   * check says.
   */
  private launchesUnasked(task: Task, attempt: TaskAttempt): boolean {
    if (attempt.delegated || attempt.script) return false;
    try {
      if (this.deps.rootAutonomous() !== true || this.deps.autonomous() !== true) return false;
      return offeredForFull(this.deps.registry?.get(attempt.runner)?.manifest.modes, this.modeOf(task, attempt));
    } catch {
      return false;
    }
  }

  /**
   * What the checkout's configuration holds as an attempt that ran ends
   * (ADR-0028): a write there, or through the `.claude` or `.opencode` a
   * worktree links from it, which a landing does not carry. Compared with the
   * run's first look, as a later start's check compares it, and said once per
   * path in the run, unless a launch said it already. Whoever wrote it, this
   * attempt, another, a script or the user, the first end after it says it.
   */
  private tellCheckoutConfig(taskId: string, attempt: TaskAttempt): void {
    if (!checksConfig(attempt.kind, attempt.script)) return;
    const { runs } = this.deps;
    try {
      const untold = this.startConfig.untold(runs.epoch, 'end', this.startConfig.checkoutChanges(runs.epoch, this.deps.workspaceRoot()));
      if (untold.length) this.host.tell('warn', checkoutConfigNotice(this.deps.store.get(taskId)?.title ?? taskId, untold));
    } catch { /* a notice that cannot be read leaves the end as it was */ }
  }

  /** What stands in for the tokens its runner does not report (ADR-0056 M5), going on from the context of a session it resumes. */
  private estimatorFor(task: Task, attempt: TaskAttempt): UsageEstimator {
    const context = attempt.kind.kind === 'continuation' ? resumedContext(this.deps.store.get(task.id)?.attemptUsage, attempt.attempt, attempt.kind.resumeSessionId) : undefined;
    return new UsageEstimator({ source: attempt.runner, silent: !reportsTokens(attempt.runner), ...(context !== undefined ? { context } : {}) });
  }

  /** Follow a running attempt's session: its usage, its verdict, its turns and what its runner switches to. */
  private watch(task: Task, attempt: TaskAttempt, session: IRunnerSession): void {
    // Where its runner compacts, for the context meter to read against (ADR-0018 W1).
    // A runner may move it as it runs (a request shrunk to fit, a window its
    // harness names, a setting it turns out not to apply), so each reading
    // and compaction looks again (ADR-0018 C4).
    let point: string | undefined;
    const notePoint = (): void => {
      const window = session.compactWindowTokens;
      const now = window === undefined ? undefined : { windowTokens: window, startsAtTokens: session.compactStartTokens ?? compactionStartOf(window) };
      const key = now && `${now.windowTokens}/${now.startsAtTokens}`;
      if (key === point) return;
      point = key;
      this.deps.store.setAttemptCompaction(task.id, attempt.attempt, now);
    };
    notePoint();
    // Attached before the verifier, so the summary of the call that settles
    // the attempt is captured before its verdict asks for the final text.
    const record = (used: UsageRecord): void => {
      this.deps.store.recordAttemptUsage(task.id, attempt.attempt, used, new Date().toISOString());
      // A delegated task's usage rolled up from its child, whose node was charged as it arrived (ADR-0055 D20, ADR-0056 M5).
      if (!attempt.delegated) this.deps.budget?.spent(used, { taskId: task.id, attempt: attempt.attempt });
      this.host.emit('onUsageChanged');
    };
    const spends = (): boolean => attempt.planScope === this.planScope && (this.live.get(task.id) === attempt || attempt.runnerStopped);
    const estimator = task.type === 'ai' ? this.estimatorFor(task, attempt) : undefined;
    const estimated = (used: UsageRecord | null | undefined): void => { if (used && spends()) record(used); };
    session.onEvent((event) => {
      if (event.type === 'compaction' || event.type === 'context_cleared') attempt.carried = new Map();
      if (event.type === 'compaction' && attempt.planScope === this.planScope) notePoint();
      // Ahead of what the runner says itself, which stands in the place of what was estimated for it.
      estimated(estimator?.observe(event));
      if (event.type === 'usage' && spends()) {
        notePoint();
        record(event.record);
      }
    });
    session.onExit(() => {
      estimated(estimator?.finish());
      this.woundDown(attempt, session);
    });
    this.deps.output.attach(task.id, session);
    this.verifier.watch(task, session, { continues: attempt.kind.kind === 'continuation' });
    session.onEvent((event) => {
      // A reminder voids no report (ADR-0018 C3), so the receipt stands too.
      if (event.type === 'completion_received' || event.type === 'turn_start' || (event.type === 'message_delivered' && !event.reminder)) {
        this.noteReceipt(task.id, attempt, event.type === 'completion_received' ? event.status : null);
      }
      if (event.type === 'completion_received' && event.report) this.recordReported(task, attempt, event.report);
      if (event.type === 'turn_start') {
        // A turn the user opened while a try waited is the try: one more would land on top of it.
        dropProviderRetry(attempt);
        attempt.turnError = null;
        attempt.turnOutputFrom = session.getOutput().length;
      } else if (event.type === 'error') attempt.turnError = withDeclaredLimit(attempt.runner, event);
      else if (event.type === 'tool_call' || event.type === 'tool_result' || event.type === 'permission_request' || event.type === 'permission_decided' || event.type === 'permission_withdrawn') this.noteCall(attempt, event);
      else if (event.type === 'model_switched' || event.type === 'model_drifted') {
        this.host.emit('onModelSwitched', {
          taskId: task.id, sessionId: session.id, from: event.from, model: event.to,
          ...(event.type === 'model_switched' && event.effort ? { effort: event.effort } : {}),
          asked: event.type === 'model_switched', attemptEnded: this.live.get(task.id) !== attempt,
        });
      }
    });
    if (task.type === 'ai') session.onEvent((event) => {
      if (event.type === 'compaction' && !event.reminded) this.remindAfterCompaction(task.id, attempt, session, event.trigger);
      else if (event.type === 'turn_start') {
        if (attempt.opening !== null && event.text === attempt.opening) attempt.opening = null;
        else if (event.text && !event.from && !event.command) this.noteTold(task.id, attempt, event.text);
      } else if (event.type === 'message_delivered' && !event.from) this.noteTold(task.id, attempt, event.text);
    });
    session.onTurnEnd((reason) => this.turnEnded(task.id, attempt, session, reason));
    // The runner names its session once it has begun, and no event says when.
    if (task.type !== 'delegated') session.onEvent(() => this.noteNativeSession(task, attempt, session));
  }

  /**
   * What a call of the attempt reaches and writes: the run's configuration
   * check puts back what a task wrote in the user's folder or checkout
   * (ADR-0028), an attempt whose tree is checked keeps each call for the
   * ops rule (ADR-0020), and one that sets a git identity is what puts it back.
   */
  private noteCall(attempt: TaskAttempt, event: CallEvent): void {
    const tree = checksTree(attempt.kind);
    if (event.type === 'tool_call') this.deps.runs.noteConfigCall(attempt, event.args);
    if (tree && event.type === 'tool_call') attempt.calls.push(JSON.stringify(event.args));
    else if (tree && event.type === 'permission_request') attempt.calls.push(event.detail);
    const writes = attempt.ledger.note(event, attempt.cwd);
    if (!writes.length) return;
    this.startConfig.noteWritten(this.deps.runs.epoch, writes);
    if (tree) attempt.writes.push(...writes);
  }

  /**
   * What binds the attempt, for a runner that compacted its own context
   * (ADR-0018 C3): null once the attempt ended or decided, so a finished task
   * is never told to go on.
   */
  private afterCompaction(taskId: string, attempt: TaskAttempt, withRules: boolean): string | null {
    if (!attempt.binding || this.live.get(taskId) !== attempt || attempt.phase !== 'running' || attempt.decided || attempt.parking || attempt.receipt !== null) return null;
    return composeCompactionReminder(attempt.binding, attempt.told, { withRules, denied: this.denials.get(taskId) });
  }

  /**
   * A person or the planner refused a request of the task's and said why
   * (ADR-0018 C3). A denial no one worded, as one for want of an answer in
   * time, is not noted here.
   */
  noteDenial(taskId: string, refused: string, note: string): void {
    this.denials.set(taskId, [...this.denials.get(taskId) ?? [], { refused, note }]);
  }

  private noteTold(taskId: string, attempt: TaskAttempt, text: string): void {
    attempt.told.push(text);
    this.toldBefore.get(taskId)?.push(text);
  }

  /**
   * A runner its own hook did not remind is reminded here. After a compaction
   * the user asked for, or while the task waits for the user, it opens no
   * turn: a message of Ordewell's would put the runner back to work.
   */
  private remindAfterCompaction(taskId: string, attempt: TaskAttempt, session: IRunnerSession, trigger: 'manual' | 'auto'): void {
    const text = this.afterCompaction(taskId, attempt, session.holdsRules !== true);
    if (text === null) return;
    const hold = trigger === 'manual' || this.deps.store.get(taskId)?.status !== 'in_progress';
    session.remind(text, hold ? { hold } : {});
  }

  /**
   * The runner's session is saved on the task as soon as it reports one, not
   * only as the attempt ends: an Ordewell that dies unasked ends no attempt,
   * and a restart reads only what was saved (ADR-0018 K1). What is saved is
   * what the lease exports, as at the end (ADR-0059 L2), and it is written as
   * a changed status is, though no status changed (ADR-0081).
   */
  private noteNativeSession(task: Task, attempt: TaskAttempt, session: IRunnerSession): void {
    if (attempt.planScope !== this.planScope || this.live.get(task.id) !== attempt) return;
    const reported = session.nativeSessionId();
    if (attempt.noted !== undefined && attempt.noted === reported) return;
    attempt.noted = reported;
    const nativeSessionId = reported && attempt.opened ? attempt.opened.exportResult({ runner: attempt.runner, nativeSessionId: reported }).sessionState.nativeSessionId : reported;
    this.deps.store.setTaskRunnerSessionId(task.id, nativeSessionId ?? undefined, attempt.runner);
    this.host.emit('onRunnerSessionNoted');
    this.host.emit('onTaskChanged');
  }

  /** Only the task's current attempt shows a receipt: a runner from an earlier one, still winding down, changes nothing. */
  private noteReceipt(taskId: string, attempt: TaskAttempt, receipt: TaskAttempt['receipt']): void {
    if (this.live.get(taskId) !== attempt || attempt.receipt === receipt) return;
    attempt.receipt = receipt;
    this.host.emit('onTaskChanged');
  }

  /**
   * The way back in, worded for the terminal as the daemon words everything,
   * when the runner's own words are its signed-out line; recorded, so the
   * agent shows signed out wherever its login is read (ADR-0052). Only the
   * phrase its manifest declares counts, so no other failure becomes a login.
   */
  private signedOut(attempt: TaskAttempt, said: string, err?: unknown): string | null {
    if (attempt.script || attempt.delegated || !said) return null;
    const manifest = this.deps.registry?.get(attempt.runner)?.manifest ?? builtinManifestOf(attempt.runner);
    if (!manifest) return null;
    // An agent's protocol refusal (#49 F2) is typed; only a turn's words are read,
    // under what the runner was given: the environment it was spawned with, or
    // where it never was, the one it would have been.
    const given = attempt.session?.spawnedEnv?.() ?? childEnv('sign-out check', { host: process.env, workspace: attempt.env });
    const auth = err instanceof RunnerSignedOutError ? signedOutAuth(err.signIn) : signedOutFromFailure(manifest, said, given);
    if (!auth) return null;
    recordRunnerAuth(attempt.runner, auth, this.deps.workspaceRoot());
    return describeSignIn(auth.signIn, TERMINAL_UI_SIGN_IN);
  }

  /**
   * An attempt its runner started in another mode than the task's (ADR-0018
   * B2) ended with nothing done: its verdict says so in the user's words
   * rather than as a missing report, and names the mode to offer, which only
   * the user may switch the task to (ADR-0001).
   */
  private modeRefusedVerdict(task: Task, attempt: TaskAttempt, verdict: Verdict): Verdict | null {
    const failure = attempt.turnError;
    if (!failure?.modeRefused || !endedByExit(verdict) || !task.taskMode) return null;
    const manifest = this.deps.registry?.get(attempt.runner)?.manifest ?? builtinManifestOf(attempt.runner);
    const refusal = modeRefusalOf(manifest ?? { name: attempt.runner, displayName: attempt.runner }, task.taskMode, failure.modeRefused);
    return { ...verdict, reason: modeRefusedReason(failure.message, refusal), modeRefusal: refusal };
  }

  /**
   * A continue whose runner cannot take the saved session up (ADR-0018 K1):
   * it no longer has it, keeps it for another folder, or offers no way back
   * into one. Nothing ran, so the attempt goes on as a fresh start where it
   * is, and the user is told. False for any other failure, a usage limit's
   * included, whose session is still there once the limit resets. The refused
   * session stays on the task until the fresh one takes its place: should that
   * start fail as well, or be cut, the next Continue is what brings the task
   * back with its files.
   */
  private startsAfresh(task: Task, attempt: TaskAttempt, err: unknown): boolean {
    if (!(err instanceof SessionNotResumable || err instanceof RunnerStartupExit) || this.live.get(task.id) !== attempt) return false;
    if (endedOnLimit(attempt.runner, withDeclaredLimit(attempt.runner, { message: err.message }))) return false;
    const kind = startedAfresh(attempt.kind, attempt.runner);
    if (!kind) return false;
    attempt.kind = kind;
    attempt.shell?.end();
    attempt.web?.end();
    console.error(`[Attempts] ${attempt.runner} could not resume the session of task ${task.id}: ${err.message}`);
    this.host.tell('info', `${runnerLabel(attempt.runner)} could not continue task "${task.title}" in its saved session, so it starts afresh${kind.kind === 'carryOver' ? '; files it had written are kept' : ''}.`);
    return true;
  }

  /**
   * How a spawn that threw leaves its task ({@link SpawnFailure}), the
   * attempt already ended; a usage limit that refused the start is a pause.
   */
  private spawnFailed(task: Task, attempt: TaskAttempt, err: unknown): AttemptEnded {
    const message = err instanceof Error ? err.message : String(err);
    // A missed attach is a hold for a start or a continue: nothing ran, so
    // the task is not failed and its saved session stays for a retry.
    const attachTimeout = err instanceof McpAttachTimeout;
    // A script has no runner whose account a limit could stop (ADR-0035).
    const refusal = withDeclaredLimit(attempt.runner, { message });
    if (attempt.kind.kind !== 'repair' && !attempt.script && endedOnLimit(attempt.runner, refusal)) {
      // The limit refused the turn Ordewell was starting: a pause, as one
      // mid-turn is, and the saved session stays for the resume to continue.
      return { kind: 'usage-limited', taskId: task.id, attempt, said: refusal, output: '' };
    }
    const failed = (failure: SpawnFailure): AttemptEnded => ({ kind: 'spawn-failed', task, attempt, failure });
    // It holds an earlier attempt's work, which the next Continue or carry-over restores from there and from nowhere else.
    const restored = attempt.kind.kind === 'continuation' || attempt.kind.kind === 'carryOver';
    // A repair that cannot start stays its conflict's, as below.
    if (err instanceof ConfigRestoredError && attempt.kind.kind !== 'repair') {
      const reason = `Task "${task.title}" did not start: ${message}`;
      return failed({ leaves: 'failed', summary: summarizeOutput(reason, ''), keepWorktree: restored, notice: { level: 'warn', text: reason } });
    }
    if (err instanceof TaskStartConfigError) {
      return failed({ leaves: 'held', hold: err.message, preserveWorktree: true, settles: false, notice: { level: 'warn', text: `Task "${task.title}" is on hold: ${err.message}` } });
    }
    // Failed, not held: a Retry is what gives that work up, and a failed task's dependents wait with it (ADR-0059 L2).
    if (err instanceof KeptWorkError && attempt.kind.kind !== 'repair') {
      return failed({ leaves: 'failed', summary: summarizeOutput(message, ''), keepWorktree: true, notice: { level: 'error', text: message } });
    }
    if (attempt.kind.kind === 'continuation' && !attachTimeout) {
      // One its runner refused has gone on as a fresh start ({@link startsAfresh}): this is a runner that could not start at all.
      const reason = unresumedMessage(task, `could not start: ${message.replace(/\.$/, '')}`);
      return failed({ leaves: 'failed', summary: summarizeOutput(reason, ''), keepWorktree: restored, notice: { level: 'error', text: reason, toastOnly: true } });
    }
    if (attempt.kind.kind === 'repair') return failed({ leaves: 'conflict', why: `could not start: ${message}` });
    if (attachTimeout) {
      // The runner stayed up but never connected, so no verdict exists, and
      // a task sent to it as the attach check goes with the worktree
      // (ADR-0060, R5). The task is held with a reason rather than failed:
      // its dependents stay on the plan, and a later start can still run it
      // (ADR-0022, S2).
      return failed({ leaves: 'held', hold: 'could not connect to Ordewell\'s tools; start it again', settles: true, keepWorktree: restored, notice: { level: 'warn', text: `Task "${task.title}" is on hold: could not connect to Ordewell's tools. Start it again.` } });
    }
    if (err instanceof TaskSkillsError) {
      // Running without a skill the plan attached would be a silent rewrite
      // of the plan (ADR-0001): the task fails, saying what was missing.
      // An earlier attempt's snapshot would read as what this one was given.
      this.deps.store.setTaskAttemptSkills(task.id, undefined);
      return failed({ leaves: 'failed', summary: summarizeOutput(message, ''), keepWorktree: restored, notice: { level: 'error', text: message } });
    }
    if (err instanceof UnsealedScriptError) {
      return failed({ leaves: 'failed', summary: summarizeOutput(message, ''), keepWorktree: false, notice: { level: 'error', text: message } });
    }
    const signedOut = this.signedOut(attempt, message, err);
    // A refusal the agent answered is its word on this plan, kept as why the
    // task failed: held as "to do", it read as a start that never happened.
    if (err instanceof McpAttachError || err instanceof RunnerStartupExit || err instanceof AgentRefusedStart) {
      const said = signedOut ? withSignIn(signedOut, message) : message;
      return failed({ leaves: 'failed', summary: summarizeOutput(said, message), keepWorktree: true, notice: { level: 'error', text: said } });
    }
    if (signedOut) {
      // Held as any start that threw is, and worded as the way back in: a
      // login is all this start lacks (ADR-0052).
      const said = withSignIn(signedOut, message);
      return failed({ leaves: 'held', hold: `${said} Then start it again.`, settles: false, keepWorktree: restored, notice: { level: 'error', text: `Failed to start task "${task.title}": ${said}` } });
    }
    // Couldn't spawn — the task was never executed, so it stays "to do".
    // Held out of auto-scheduling to avoid a spawn-throw retry loop.
    return failed({ leaves: 'held', hold: `could not start: ${message}; start it again`, settles: false, keepWorktree: restored, notice: { level: 'error', text: `Failed to start task "${task.title}": ${String(err)}` } });
  }

  /**
   * Where a change in an isolated run takes in what its siblings land while it
   * runs (ADR-0013): nothing when nothing of the plan can land beside it. A
   * sibling's work lands as its own attempt's would: a person's task has none,
   * and what is read-only or ops is its work's, read as `workOf` reads it.
   */
  private landingBeside(task: Task): { beside?: LandingBeside } {
    const repos = this.deps.runs.taskRepos(task.id);
    const landsWork = (sibling: Task): boolean => {
      if (sibling.type === 'user') return false;
      const work = this.workOf(sibling);
      return work === 'change' || work === 'delegated';
    };
    if (repos.length === 0 || !landsBeside(task, this.deps.store.planTasks, landsWork)) return {};
    return { beside: { integrationBranch: repos[0].integrationBranch, message: this.deps.landing.takeInMessage(task), repos: repos.map((r) => r.path) } };
  }

  /**
   * What the attempt is told of the installed dependencies it can reach, the
   * user's and every task's (ADR-0013): in a worktree, what was linked in; in
   * the checkout, what each repository there has installed. In a child plan
   * the checkout is its delegated task's worktree, whose installs are links
   * into the user's (ADR-0055 D11), so it names the user's.
   */
  private installGuard(task: Task, cwd: string, worktree: boolean): { installs?: InstallGuard } {
    try {
      const { runs } = this.deps;
      const user = runs.userCheckout;
      const installs = worktree
        ? worktreeGuard(runs.taskRepos(task.id).map((repo) => (user === undefined ? repo : { ...repo, root: path.join(user, repo.path) })))
        : user === undefined ? checkoutGuard(cwd, runs.skillLayout().repos) : delegatedGuard(cwd, runs.skillLayout().repos, user);
      return installs ? { installs } : {};
    } catch {
      // Advice only: an attempt is never held for what it could not be told.
      return {};
    }
  }

  /**
   * The runner's half of a start: the skills read where the attempt runs, the
   * prompt its kind is told, and the runner spawned on its model and mode. A
   * read-only attempt is given its shell, which may write its task workspace,
   * `writable`, and nothing of the user's (ADR-0046).
   */
  private async spawnRunner(task: Task, attempt: TaskAttempt, cwd: string, writable: string | undefined, previousWork: PreviousWork | undefined): Promise<IRunnerSession> {
    const { store, runs } = this.deps;
    const worktree = attempt.worktree;
    const { kind } = attempt;
    // Read where the attempt runs: a skill an earlier task committed is in
    // this worktree only once that task's work has landed.
    if (takesSkills(kind) && task.skills?.length) {
      attempt.skills = resolveTaskSkills(task, this.deps.skillsAt(this.skillRoots(cwd)), worktree ? (name) => this.uncommittedSkillFolder(name) : undefined);
    }
    const board = await this.deps.board?.() ?? null;
    // Named to every attempt, handed a file or not: a person may send it one while it runs (`plans.taskMessage`).
    const place = this.deps.attachmentPlace?.();
    // Remove attachments and a trim take the files and leave the task naming them.
    const handed = place && task.attachments ? turnFiles(place, task.attachments) : [];
    const files = handed.filter(fileOnDisk);
    const removedFiles = handed.filter((file) => !files.includes(file));
    const guard = this.installGuard(task, cwd, worktree);
    const acts = this.deps.actsForUser?.() ? { actsForUser: true } : {};
    const beside = worktree && writesCommit(kind) ? this.landingBeside(task) : {};
    const snapshots = worktree ? runs.snapshotsOf(task.id) : [];
    const reads = snapshots.length > 0 ? { snapshots } : {};
    const composed = composeAttemptPrompt(kind, {
      task,
      plan: store.planTasks,
      previousWork,
      skills: attempt.skills,
      repairPrompt: (t) => this.deps.landing.repairPrompt(t),
      previousAttempt: (taskId) => this.opsPreviousAttempt(taskId),
      previousHandoff: this.deps.previousHandoffFromLog,
      previousRound: this.host.previousRound(task.id),
      ...beside,
      ...acts,
      ...guard,
      ...reads,
      ...(files.length ? { files } : {}),
      ...(removedFiles.length ? { removedFiles } : {}),
    });
    // The one push down a tree, and only to an attempt its plan's prompt starts: a continuing one was told at its start (ADR-0057 R10).
    const { prompt, parts } = withBoardPins(composed, board && takesSkills(kind) ? board.pins() : []);
    const rules = standingRules(kind, { task, ...acts, ...beside, ...guard, ...reads });
    // A continue goes on in a session that was told more than its own message: kept while Ordewell runs, as the session's is.
    const earlier = kind.kind === 'continuation' ? this.toldBefore.get(task.id) ?? [] : [];
    this.toldBefore.set(task.id, kind.kind === 'continuation' ? [...earlier, kind.message] : []);
    if (kind.kind !== 'continuation') this.denials.delete(task.id);
    attempt.opening = prompt;
    attempt.carried = carriedHandoffs(task, store.planTasks, prompt);
    attempt.binding = kind.kind === 'delegated' ? null : bindingOf(task, {
      job: kind.kind === 'continuation' ? { kind: 'continued', message: composed.prompt, earlier }
        : kind.kind === 'repair' ? { kind: 'repair', prompt: parts?.find((part) => part.kind === 'brief')?.text ?? '' }
          : { kind: 'brief' },
      situation: situationOf(parts ?? [], flattenTasksWithParents(store.planTasks).find(({ task: t }) => t.id === task.id)?.label ?? String(task.order)),
      brief: withFiles(task.prompt ?? '', files, removedFiles),
      lands: writesCommit(kind),
      rules,
      // A continue's session was given them at its start, so they are named from what it was given.
      skills: kind.kind === 'continuation' ? task.attemptSkills ?? [] : attempt.skills,
      priorTasks: collectDirectDependencyOutputs(task, store.planTasks).filter((output) => output.handoff).map((output) => output.label),
      pinned: parts?.some((part) => part.kind === 'boardPins') ?? false,
    });
    const env = { ...installEnv(guard.installs, cwd), ...await this.envForTask(cwd) };
    attempt.env = env;
    if (landsNothing(kind)) {
      // Each repo worktree's `.git` must stay the repository's, so a sealed run
      // cannot plant one for the runner's own git to load (ADR-0046).
      const worktrees = writable ? runs.openWorktreesOf(task.id).map((r) => r.worktree) : [];
      // And it writes only the repos its task declares (ADR-0014).
      const writes = writable ? runs.declaredWorktreesOf(task) : undefined;
      // Attachments are read in place, never copied into the worktree, and never writable (the sealed profile's `attachments`).
      attempt.shell = this.deps.taskShell?.({ cwd, ...(writable ? { writable } : {}), ...(worktrees.length ? { worktrees } : {}), ...(writes ? { writes } : {}), ...(place ? { attachments: attachmentsDir(place) } : {}) }) ?? null;
      const fetcher = this.deps.taskWebFetcher?.(task.title);
      attempt.web = fetcher ? new TaskWebReader(fetcher) : null;
    }
    const { shell, web } = attempt;
    return this.deps.runner.spawn({
      taskId: task.id,
      runner: attempt.runner,
      prompt,
      modelId: task.assignedModel?.modelId,
      thinkingEffort: task.assignedModel?.thinkingEffort,
      modelVariants: task.assignedModel?.availableVariants,
      mode: this.modeOf(task, attempt) ?? 'build',
      cwd,
      registry: this.deps.registry ?? undefined,
      order: task.order,
      title: task.title,
      env,
      resumeSessionId: kind.kind === 'continuation' ? kind.resumeSessionId : undefined,
      resumeCost: kind.kind === 'continuation' ? countedSessionCost(task.attemptUsage, kind.resumeSessionId) : undefined,
      resumeWindow: kind.kind === 'continuation' ? resumedSessionWindow(task.attemptUsage, attempt.runner, attempt.attempt, kind.resumeSessionId) : undefined,
      resumeListCost: kind.kind === 'continuation' ? unsettledListCost(task.attemptUsage, kind.resumeSessionId) : undefined,
      attempt: attempt.attempt,
      ...(attempt.skills.length > 0 ? { skills: attempt.skills } : {}),
      ...(parts ? { promptParts: parts } : {}),
      ...(shell ? { shell } : {}),
      ...(attempt.opened?.placement ? { placement: attempt.opened.placement } : {}),
      ...(writesCommit(kind) ? { commits: true } : {}),
      ...(rules ? { standing: { rules, prompt: parts ? withoutStanding(parts) : prompt } } : {}),
      ...(attempt.binding?.check ? { check: true } : {}),
      // Only a runner that asks as it compacts is answered here, and its instructions hold the rules.
      afterCompaction: () => {
        attempt.carried = new Map();
        return this.afterCompaction(task.id, attempt, false);
      },
      onCheckpointAnswer: (text) => this.noteTold(task.id, attempt, text),
      checkHandoff: async (completion) => {
        const below = await this.reachOf(task.id);
        return checkHandoff(completion, task.id, store.planTasks, { attempt: attempt.attempt, numbers: () => store.numbers, logs: handoffLogs(this.deps.taskLog), ...(this.deps.planNode ? { node: this.deps.planNode() } : {}), ...(below ? { below: below.below } : {}) });
      },
      readTask: async (args) => String(args.task).trim().toLowerCase() === BRIEF_REF && attempt.binding && !flattenTasksWithParents(store.planTasks).some(({ task: t }) => t.title.trim().toLowerCase() === BRIEF_REF)
        ? { text: composeBinding(attempt.binding, attempt.told, { withRules: true, denied: this.denials.get(task.id) }) }
        : (board && isBoardRef(String(args.task)) ? board.read(String(args.task)) : readTask(args, task.id, store.planTasks, this.deps.taskLog, await this.reachOf(task.id), store.numbers, attempt.session?.tellsCompactions === true ? attempt.carried : undefined)),
      ...(board ? { post: (args: PostArgs) => board.post(args, { task: taskRefOf(store.planTasks, task.id) ?? task.id, attempt: attempt.attempt }, this.blobsOf(attempt, cwd)) } : {}),
      ...(shell ? { savePatch: (signal: AbortSignal) => this.savePatch(task, attempt, signal) } : {}),
      ...(web ? { webReads: web } : {}),
      applyPatch: (args) => this.applyPatch(task, attempt, args),
      // A read-only attempt, the one given a shell, lands nothing to wait beside, and its token lists no `wait_for`.
      ...(shell ? {} : { waitFor: (args: WaitForArgs) => Promise.resolve(this.waitFor(task.id, attempt, args)) }),
      workspaceRoot: this.deps.workspaceRoot(),
      ...(place ? { attachments: attachmentsDir(place) } : {}),
      onNotice: (message) => this.host.tell('warn', `Task "${task.title}": ${message}`),
      cancelled: attempt.spawning.signal,
      onAttaching: (spawn) => {
        if (this.live.get(task.id) !== attempt) return;
        attempt.attaching = spawn;
        this.host.emit('onTaskChanged');
      },
    });
  }

  /** Where a pin of this attempt reads its author's files: through a lease that runs it elsewhere, since its worktree here holds what it was seeded with. */
  private blobsOf(attempt: TaskAttempt, cwd: string): WorkBlobs {
    const placement = attempt.opened?.placement;
    return placement ? (file) => placement.blob(file) : blobsIn(cwd);
  }

  /**
   * A line from Ordewell to a running attempt (ADR-0057 R6), at its next step
   * boundary. No person sent it, so a task at a checkpoint takes it too and
   * nothing about the task changes. False where nothing is running.
   */
  address(taskId: string, line: string): boolean {
    const live = this.live.get(taskId)?.session;
    if (!live) return false;
    live.sendMessage(line, 'ordewell');
    return true;
  }

  /** What a task may read below its plan: the subtree of each delegated task its readable set holds (ADR-0057 R1). */
  private async reachOf(taskId: string): Promise<Subtree | null> {
    const subtree = await this.deps.subtree?.();
    return subtree?.reachedBy(readableTaskIds(this.deps.store.planTasks, taskId)) ?? null;
  }

  /**
   * A read-only attempt's `save_patch` (ADR-0050): its shell captures what
   * the attempt changed, sealed, and the attempt keeps the patch beside its
   * log for its handoff to name. What Ordewell linked into the worktree stays
   * out, as it stays out of a landing commit.
   */
  private async savePatch(task: Task, attempt: TaskAttempt, signal: AbortSignal): Promise<McpToolReply> {
    const { shell } = attempt;
    const keep = this.deps.keepPatch;
    if (!shell || !keep) return { text: 'save_patch is not available in this session.', isError: true };
    const result = await capturePatch(shell, { linked: this.linkedPaths(task.id, attempt.cwd) }, signal);
    if (result.kind !== 'saved') return patchReply(result, undefined, attempt.patch ?? undefined);
    if (this.live.get(task.id) !== attempt) return patchReply({ kind: 'refused', reason: 'the attempt ended while its changes were being captured.' }, undefined, undefined);
    let where: string;
    try {
      where = keep(task.id, attempt.attempt, result.patch);
    } catch (err) {
      return patchReply({ kind: 'refused', reason: `Ordewell could not keep the patch (${err instanceof Error ? err.message : String(err)}).` }, undefined, attempt.patch ?? undefined);
    }
    attempt.patch = patchArtifact(result.stats, { path: where, attempt: attempt.attempt });
    return patchReply(result, attempt.patch, undefined);
  }

  /**
   * A change attempt's `apply_patch` (ADR-0050): a saved patch of a task it
   * may read, merged into its own worktree. A read-only attempt has no
   * worktree it keeps, so it is refused here as well as by its tool list.
   * What Ordewell linked into the worktree leads into the user's checkout,
   * so the patch may not write there.
   */
  private applyPatch(task: Task, attempt: TaskAttempt, args: ApplyPatchArgs): Promise<McpToolReply> {
    if (attempt.opened?.placement) return Promise.resolve({ text: 'apply_patch is not available in a container: the patch would merge into a worktree this attempt does not work in.', isError: true });
    const repos = this.deps.runs.openWorktreesOf(task.id);
    return applySavedPatch(args, {
      callerId: task.id,
      plan: this.deps.store.planTasks,
      numbers: this.deps.store.numbers,
      log: this.deps.taskLog,
      worktrees: repos.map((repo) => repo.worktree),
      readOnly: landsNothing(attempt.kind),
      git: this.deps.git ?? DEFAULT_GIT,
      linked: this.linkedPaths(task.id, attempt.cwd),
    });
  }

  /**
   * What Ordewell linked into a lone repository's worktree, relative to its
   * root: its record names them relative to the task's working directory,
   * which sits below the root when the workspace is a folder of the repo.
   */
  private linkedPaths(taskId: string, cwd: string | null): string[] {
    const repos = this.deps.runs.openWorktreesOf(taskId);
    if (repos.length !== 1 || cwd === null) return [];
    const [{ worktree, linked }] = repos;
    const prefix = path.relative(worktree, cwd).split(path.sep).join('/');
    if (prefix.startsWith('..') || path.isAbsolute(prefix)) return [];
    return linked.map((name) => (prefix ? `${prefix}/${name}` : name).split(path.sep).join('/'));
  }

  /**
   * A script task's start (ADR-0035): its body as the plan holds it now, run
   * by the script runner from `runIn` with the variables of `cwd`, the
   * workspace its lease opened, as a task's runner gets them (ADR-0016):
   * `runIn` is that workspace, or the scratch folder of a script that works
   * outside the checkout (ADR-0020). There is no prompt, so no skills and no
   * account of an earlier attempt: a retry runs the body again as written.
   */
  private async spawnScript(task: Task, attempt: TaskAttempt, cwd: string, writable: string | undefined, runIn: string): Promise<IRunnerSession> {
    const body = scriptBodyOf(task);
    if (!body) throw new Error(`Task "${task.title}" has no script to run: give it "commands" or a "script".`);
    const placement = attempt.opened?.placement;
    // A container holds it in a seal's place, and the workspace's variables stay on this host (ADR-0059 L5).
    const env = placement ? {} : { ...installEnv(this.installGuard(task, cwd, attempt.worktree).installs, cwd), ...await this.envForTask(cwd) };
    if (landsNothing(attempt.kind) && !placement) attempt.shell = this.sealedShell(task, cwd, writable);
    // The rules it landed under may be gone: read with nothing awaited between this and the start, whoever started it (ADR-0056 M9).
    const refused = landsNothing(attempt.kind) ? null : this.deps.startUnsealed?.(task);
    if (refused) throw new UnsealedScriptError(refused);
    return this.deps.scriptRunner.spawn({
      taskId: task.id,
      runner: attempt.runner,
      prompt: '',
      cwd: runIn,
      order: task.order,
      title: task.title,
      env,
      attempt: attempt.attempt,
      script: body,
      ...(attempt.shell ? { sealed: attempt.shell } : {}),
      ...(placement ? { placement } : {}),
    });
  }

  /**
   * A read-only script's shell (ADR-0055 D8): it runs sealed or not at all, so
   * a host that cannot seal fails it at its start, and it never sits ready with
   * nothing to start it.
   */
  private sealedShell(task: Task, cwd: string, writable: string | undefined): TaskShell {
    const worktrees = writable ? this.deps.runs.openWorktreesOf(task.id).map((r) => r.worktree) : [];
    const writes = writable ? this.deps.runs.declaredWorktreesOf(task) : undefined;
    const shell = this.deps.taskShell?.({ cwd, ...(writable ? { writable } : {}), ...(worktrees.length ? { worktrees } : {}), ...(writes ? { writes } : {}) });
    if (!shell?.hold) throw new Error(`Task "${task.title}" must run sealed, and this host has no sealed shell to run it in: make it a read-only AI task.`);
    return shell;
  }

  /** A delegated task's start (ADR-0055 D3): its child plan, in the worktree this attempt opened. A subplanner reads its goal, or a Continue's message. */
  private spawnChildPlan(task: Task, attempt: TaskAttempt, cwd: string, previousWork: PreviousWork | undefined): Promise<IRunnerSession> {
    const moved = delegatedWorkNote(task.title, previousWork);
    return this.deps.childPlanRunner.spawn({
      taskId: task.id,
      runner: attempt.runner,
      prompt: attempt.kind.kind === 'continuation' ? [attempt.kind.message, ...(moved ? [moved] : [])].join('\n\n') : task.goal ?? '',
      cwd,
      order: task.order,
      title: task.title,
      attempt: attempt.attempt,
      delegated: task,
      ...(attempt.kind.kind === 'continuation' ? { resumeSessionId: attempt.kind.resumeSessionId } : {}),
    });
  }

  /**
   * The mode a task's runner starts in, read under this node's autonomy as
   * the attempt is claimed: a child's mandate holds the autonomy it opened
   * with (ADR-0056), a root's is the user's level now. A mode the level chose
   * is that level's mode now, one set on purpose stays ({@link launchMode}).
   * A level that cannot be read changes nothing: the mode stays as planned,
   * and the configuration check holds the launch on the same unread level.
   */
  private launchModeOf(task: Task, runner: RunnerId): string | undefined {
    let autonomous: boolean;
    try {
      autonomous = this.deps.autonomous();
    } catch {
      return task.taskMode;
    }
    return launchMode(task, this.deps.registry?.get(runner)?.manifest.modes, autonomous);
  }

  /**
   * The mode a runner of `task` runs in: what the attempt settled as it was
   * claimed, so a level switched mid-spawn reaches the next launch. A
   * delegated task has none on the plan, so its repair, the one runner it
   * ever has, takes the mode its node's autonomy resolves to, for that one
   * use: a child's mandate holds its parent's, and the spawn's `build` is
   * wider than a Guarded run's mode on one runner and no mode at all on
   * another (ADR-0055 D14).
   */
  private modeOf(task: Task, attempt: TaskAttempt): string | undefined {
    if (task.type !== 'delegated') return attempt.mode;
    return resolveDefaultMode(this.deps.registry?.get(attempt.runner)?.manifest.modes, this.deps.autonomous());
  }

  /**
   * A mode the level chose, changed since by a switch of level: the plan
   * takes the mode the task launches in, so it says what ran, and what a
   * refusal of that mode names (ADR-0018 B2), and the user is told.
   */
  private relaunchedMode(task: Task, runner: RunnerId, mode: string): void {
    this.deps.store.update(task.id, { taskMode: mode, taskModeSource: 'default' });
    const label = this.deps.registry?.get(runner)?.manifest.modes?.find((m) => m.id === mode)?.label ?? mode;
    this.host.tell('info', `Task "${task.title}" starts in ${label} mode, its runner's mode for ${autonomyLevelLabel(this.deps.autonomous())} autonomy now.`);
  }

  /**
   * The variables a task's agent gets from its workspace. What cannot be
   * applied is said once — silently starting without them is how agents ran
   * under the wrong account when an edited `.envrc` was left unallowed.
   */
  private async envForTask(cwd: string): Promise<Record<string, string>> {
    const resolved = await this.deps.workspaceEnv(cwd);
    const warn = (key: string, message: string) => {
      if (this.envWarnings.has(key)) return;
      this.envWarnings.add(key);
      this.deps.notifications.warn(message);
    };
    if (resolved.blockedEnvrc) {
      warn(`blocked:${resolved.blockedEnvrc}`, `direnv has blocked ${resolved.blockedEnvrc}, so tasks start without its variables. Run \`direnv allow\` in ${path.dirname(resolved.blockedEnvrc)} to use them.`);
    }
    if (resolved.trackedEnvFile) {
      warn(`tracked:${resolved.trackedEnvFile}`, `Ignored ${resolved.trackedEnvFile}: git tracks it, and a committed file must not choose the environment agents run in. Untrack it to use it.`);
    }
    if (resolved.unverifiedEnvFile) {
      const { file, reason } = resolved.unverifiedEnvFile;
      warn(`unverified:${file}`, `Ignored ${file}: git could not say whether it tracks it (${reason}), and a file of unknown origin must not choose the environment agents run in. Run \`git status\` in ${path.dirname(path.dirname(file))} to see why.`);
    }
    // Each key once per file that set it, whichever task's start meets it first.
    const fresh = new Map<string, string[]>();
    for (const { key, source, why } of resolved.refused) {
      if (this.envWarnings.has(`refused:${source}:${key}`)) continue;
      this.envWarnings.add(`refused:${source}:${key}`);
      const group = `${why}\0${source}`;
      fresh.set(group, [...(fresh.get(group) ?? []), key]);
    }
    for (const [group, keys] of fresh) {
      const [why, source] = group.split('\0');
      this.deps.notifications.warn(why === 'outside-repo'
        ? `Ignored ${keys.join(', ')} from ${source}: outside a git repository, a workspace env file may not move where agents read their configuration, their home, their endpoint or their proxy. Choose the account with a named runner account (\`ordewell accounts\`) or set it in an .envrc you allow with direnv.`
        : `Ignored ${keys.join(', ')} from ${source}: Ordewell never passes these to agents.`);
    }
    return resolved.env;
  }

  /**
   * What an ops retry is told about the attempt before. The saved log is read
   * whether or not the session was reloaded, so both behave alike; the output
   * buffer is the fallback for a runner that has no log. A reload clears the
   * attempt count along with the buffer, so a retry made since is what says
   * there was an attempt to report on.
   */
  private opsPreviousAttempt(taskId: string): string | undefined {
    const saved = this.deps.previousAttemptFromLog(taskId) ?? this.deps.output.liveTail(taskId, { maxLines: OPS_RETRY_TAIL_LINES })?.text;
    if (saved !== undefined) return saved;
    return this.host.retried(taskId) ? 'Its output is not available: this session was reloaded since it ran.' : undefined;
  }

  /** For a skill the main checkout has, the folder a worktree only gets once it is committed. */
  private uncommittedSkillFolder(name: string): string | undefined {
    const root = this.deps.workspaceRoot();
    const skill = this.deps.skillsAt(this.skillRoots(root)).findSkill(name);
    return skill?.source === 'workspace' ? path.relative(root, path.dirname(skill.path)).split(path.sep).join('/') : undefined;
  }

  /**
   * The roots whose `.ordewell/skills/` an attempt at `cwd` reads: in a repo
   * group, `cwd` holds each repo — a worktree of it when isolated, the
   * workspace's own checkout when not — and no folder of its own (ADR-0014).
   */
  private skillRoots(cwd: string): string[] {
    return workspaceSkillRoots(this.deps.workspaceRoot(), this.deps.runs.skillLayout().repos, cwd);
  }

  /**
   * Where a spawn leaves once its attempt was ended from under it, at any
   * point from its claim to its runner's start. Its ender could not reach a
   * workspace still being made, so the attempt lets that one go late, by what
   * the end decided (ADR-0013, ADR-0059 L1): a cancel or a Stop keeps it, a
   * delete or a plan load removes it, and a repair's, which holds work that
   * passed, is only handed back. What its open made is the run's to say,
   * whether or not the open returned it; a backend whose workspace the run did
   * not make made one once its open returned. A newer attempt's own prepare
   * replaces it, and a Mark complete lands what is in it. One a start made
   * since, running, kept or landed, is not this one's either, nor one its
   * ender's release or a landing reached: that end let it go already. A later
   * end that decided otherwise, a delete after a cancel, has the last say,
   * and when its own release failed this is that release's retry. A runner it
   * started is killed first, so nothing writes to what goes.
   */
  private async leaveEnded(task: Task, attempt: TaskAttempt, session?: IRunnerSession): Promise<false> {
    session?.kill();
    this.letGoOfGitConfig(attempt);
    const keep = () => keptLate(attempt.kind, attempt.endKeeps);
    const made = (await this.deps.runs.stillToLetGo(task.id, attempt.isolationDecision, keep)) ?? attempt.worktree;
    if (made && !this.live.has(task.id) && !this.host.completing(task.id)) {
      await this.deps.leases.letGo(task.id, { keep: keep(), reason: 'ended while opening' });
    }
    this.abandonSpawn(task, attempt);
    return false;
  }

  /**
   * A spawn whose attempt ended while it was in flight: end what it produced
   * and take back the claim it made. Only the claim — whatever ended the
   * attempt may have decided the task since (mark complete, cancel, retry).
   * A task Mark complete is landing stays in progress until that lands:
   * back to not started, the scheduler would start it again under the landing.
   */
  private abandonSpawn(task: Task, attempt: TaskAttempt): void {
    const { store } = this.deps;
    if (this.unspawned.get(task.id) === attempt) this.unspawned.delete(task.id);
    attempt.shell?.end();
    attempt.web?.end();
    dropScratch(attempt);
    if (this.live.has(task.id) || this.host.completing(task.id) || store.get(task.id)?.status !== 'in_progress') return;
    this.host.ended(task.id, 'abandoned', attempt);
    this.host.emit('onTaskChanged');
  }

  /**
   * A structured turn that ended without a `task_complete` call (ADR-0018, W1). No
   * verdict is guessed: the task waits for input, unless a checkpoint in the
   * same turn already has it waiting, or a queued message went straight out —
   * the session never passes through idle then, so nothing flickers. The first
   * turn of an attempt to end that way, cleanly, gets the completion reminder
   * instead: weaker models often finish the work and report in prose.
   */
  private turnEnded(taskId: string, attempt: TaskAttempt, session: IRunnerSession, reason: StructuredTurnEnd): void {
    const { store } = this.deps;
    if (attempt.parking && this.live.get(taskId) === attempt) {
      if (session.turnState() !== 'working') this.endParked(taskId, attempt);
      return;
    }
    if (this.live.get(taskId) !== attempt || attempt.phase !== 'running' || attempt.decided) return;
    if (session.turnState() === 'working') {
      this.host.emit('onTaskChanged');
      return;
    }
    if (store.get(taskId)?.status !== 'in_progress') return;
    if (this.unresumed(attempt)) {
      // There is no session to wait in. Ending the runner hands the attempt to
      // its verdict, which fails it for want of a `task_complete` call.
      session.kill();
      return;
    }
    if (attempt.turnError?.modeRefused) {
      // Nothing ran, and a reply cannot change the mode the runner started in
      // (ADR-0018 B2): its verdict says so, and offers the user the mode it did start in.
      session.kill();
      return;
    }
    const stop = reason === 'failed' && attempt.turnError !== null ? classifyRunnerStop(attempt.turnError) : null;
    if (stop === 'usage-limit') {
      // The runner is still up, but no turn can run until the limit resets.
      this.host.unawaited(this.stopOnLimit(taskId, attempt), `Could not pause task "${store.get(taskId)?.title ?? taskId}" on its usage limit`);
      return;
    }
    if (reason === 'completed') this.host.turnPassed?.(taskId);
    const failed = reason === 'failed' && attempt.turnError !== null && this.host.retriesFailedTurns?.() ? this.waitFixes(attempt, attempt.turnError) : null;
    if (failed) {
      // At Act a person is not waited for: the attempt ends, its slot goes to other work, and a later try continues its session.
      this.host.unawaited(this.stopOnFailedTurn(taskId, attempt, attempt.turnError!, failed), `Could not set task "${store.get(taskId)?.title ?? taskId}" to retry its failed turn`);
      return;
    }
    if (stop !== 'transient') attempt.providerRetries = 0;
    else if (attempt.providerRetries < PROVIDER_RETRY_DELAYS_MS.length) {
      this.retryTurn(taskId, attempt, session);
      return;
    }
    if (reason === 'completed' && !attempt.reminded) {
      attempt.reminded = true;
      // The generic reminder offers only `done` and `blocked`: a check that finished its review with problems would call `done`, and the round would pass.
      const task = store.get(taskId);
      const text = task?.type === 'ai' && task.loop ? `${COMPLETION_REMINDER} ${LOOP_VERDICT_REMINDER}` : COMPLETION_REMINDER;
      this.message(taskId, text, 'message', (live, message) => live.sendMessage(message, 'ordewell'));
      return;
    }
    // The task waits for the person either way; flagging the agent is what
    // puts a Log in beside it (ADR-0052).
    if (reason === 'failed' && attempt.turnError !== null) this.signedOut(attempt, attempt.turnError.message);
    store.markAwaitingUser(taskId, 'input');
    this.verifier.pauseIdle(taskId);
    this.host.emit('onTaskSettled', { taskId });
    this.host.emit('onTaskChanged');
  }

  /**
   * Try a turn its provider failed again, in the same session, once its
   * backoff has passed (ADR-0018 E1). The task stays in progress meanwhile, so
   * nothing asks the user; its silence is not watched, as no turn runs.
   */
  private retryTurn(taskId: string, attempt: TaskAttempt, session: IRunnerSession): void {
    const delay = PROVIDER_RETRY_DELAYS_MS[attempt.providerRetries];
    attempt.providerRetries += 1;
    // The runner's words go to the user and back to it, redacted as all its text is.
    const error = clip(redactAgentText(attempt.turnError?.message ?? ''));
    const title = this.deps.store.get(taskId)?.title ?? taskId;
    this.verifier.pauseIdle(taskId);
    this.host.tell('info', `Task "${title}": its turn failed on a provider error (${error}). Trying again in ${delay / 1000} s (try ${attempt.providerRetries} of ${PROVIDER_RETRY_DELAYS_MS.length}).`);
    attempt.providerRetry = setTimeout(() => {
      attempt.providerRetry = null;
      if (this.live.get(taskId) !== attempt || attempt.phase !== 'running' || attempt.decided || session.turnState() === 'working') return;
      if (this.deps.store.get(taskId)?.status !== 'in_progress') return;
      try {
        this.message(taskId, providerRetryMessage(error), 'message', (live, message) => live.sendMessage(message, 'ordewell'));
      } catch (err) {
        this.host.tell('warn', `Could not try task "${title}" again after its provider error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, delay);
    this.host.emit('onTaskChanged');
  }

  /**
   * A change attempt's `wait_for` (ADR-0074). Granted, the attempt is decided:
   * nothing it reports from here counts, and it ends as parked once its turn
   * does, so the runner's session holds the reply it goes on from, or past
   * {@link PARK_GRACE_MS} if the runner keeps the turn open. A first call
   * refused changes nothing and says what to do instead. The reply names what it
   * waits for, and until the attempt ends another call takes the wait's place,
   * so a runner that reads it named the wrong task can put it right: that call
   * refused, the wait is let go and the attempt goes on.
   */
  private waitFor(taskId: string, attempt: TaskAttempt, args: WaitForArgs): McpToolReply {
    const { store } = this.deps;
    const task = store.get(taskId);
    const earlier = attempt.parking;
    if (!task || this.live.get(taskId) !== attempt || (attempt.decided && !earlier) || attempt.phase !== 'running') {
      return { text: 'This attempt is not running, so it cannot wait: end your turn.', isError: true };
    }
    if (!parks(attempt.kind)) {
      return { text: 'wait_for is for a change task, whose work lands when it passes. This attempt\'s is not, so finish it as your brief says.', isError: true };
    }
    const before = task.parked?.count ?? 0;
    const granted = new Map([...this.live].flatMap(([id, other]) => (other.parking && id !== taskId ? [[id, other.parking.added] as const] : [])));
    const decision = parkDecision(store.planTasks, taskId, args.tasks, { parkedBefore: before, granted, numbers: store.numbers });
    const named = (ids: readonly string[]) => ids.map((id) => `${taskRefOf(store.planTasks, id) ?? id} "${store.get(id)?.title ?? id}"`).join(', ');
    if (!decision.ok) {
      if (!earlier) return { text: decision.refusal, isError: true };
      attempt.decided = false;
      attempt.parking = null;
      dropParkTimer(attempt);
      // A checkpoint open beside it still waits on a person.
      if (this.verifier.getCheckpointQuestion(taskId) === undefined) this.verifier.resumeIdle(taskId);
      return { text: `${decision.refusal}\nThis task no longer waits for ${named(earlier.waitsOn)} either, and this attempt goes on. Call wait_for again if you still need that work.`, isError: true };
    }
    attempt.decided = true;
    attempt.parking = { waitsOn: decision.waitsOn, added: decision.added, count: before + 1, reason: args.reason };
    dropParkTimer(attempt);
    attempt.parkTimer = setTimeout(() => this.endParked(taskId, attempt), PARK_GRACE_MS);
    attempt.parkTimer.unref?.();
    this.verifier.pauseIdle(taskId);
    const dropped = earlier?.waitsOn.filter((id) => !decision.waitsOn.includes(id)) ?? [];
    const instead = dropped.length > 0 ? `, and no longer for ${named(dropped)}: each call replaces the one before it` : '';
    return { text: `Waiting for ${named(decision.waitsOn)}${instead}. This attempt ends with your turn and its slot goes to other work; Ordewell continues this session once that work has landed. If that is not the work you meant, call wait_for again now with every task you do mean, by title. Otherwise end your turn now.` };
  }

  /** A granted park, ended: no verdict, and the task saves what it waits for (ADR-0074). */
  private endParked(taskId: string, attempt: TaskAttempt): void {
    const parking = attempt.parking;
    if (!parking || this.live.get(taskId) !== attempt) return;
    const { reason, ...waits } = parking;
    this.end(taskId, 'parked');
    this.host.unawaited(this.host.settle({ kind: 'parked', taskId, attempt, parked: { attempt: attempt.attempt, ...waits }, reason }), `Could not park task "${this.deps.store.get(taskId)?.title ?? taskId}"`);
  }

  /**
   * The limit arrived as the turn's error with the runner still up: the
   * attempt ends here, as its verdict would have ended it, so a resume is a
   * continue in a fresh process (ADR-0018, L1/K1).
   */
  private async stopOnLimit(taskId: string, attempt: TaskAttempt): Promise<void> {
    if (!this.deps.store.get(taskId)) return;
    attempt.decided = true;
    const output = this.deps.output.finalText(taskId);
    this.end(taskId, 'usage-limit');
    await this.host.settle({ kind: 'usage-limited', taskId, attempt, said: attempt.turnError ?? '', output });
  }

  /** What a failed turn's retry waits out, or null for a failure no wait fixes, which waits for input as before. */
  private waitFixes(attempt: TaskAttempt, failure: TurnFailure): Exclude<TurnFailureKind, 'usage-limit' | 'other'> | null {
    // A repair's wait is its conflict's, which a retry wait would hide; a child plan's turn is its subplanner's.
    if (attempt.kind.kind === 'repair' || attempt.delegated) return null;
    // A login is the manifest's to judge first, as its sign-in hint is; recorded, so the agent shows signed out meanwhile (ADR-0052).
    const kind = classifyTurnFailure(failure, this.signedOut(attempt, failure.message) !== null);
    return kind === 'usage-limit' || kind === 'other' ? null : kind;
  }

  /** A failed turn's attempt ends as a usage limit's does, its runner up but with nothing to run until the try. */
  private async stopOnFailedTurn(taskId: string, attempt: TaskAttempt, failure: TurnFailure, failed: Exclude<TurnFailureKind, 'usage-limit' | 'other'>): Promise<void> {
    if (!this.deps.store.get(taskId)) return;
    attempt.decided = true;
    const output = this.deps.output.finalText(taskId);
    this.end(taskId, 'turn-failed');
    await this.host.settle({ kind: 'turn-failed', taskId, attempt, failure, failed, output });
  }

  /**
   * The boundary a verdict crosses: nothing awaits the verifier's listener, so
   * a throw from reading the output, landing, releasing a worktree or what the
   * scheduler does after would be an unhandled rejection — and an attempt left
   * integrating is live work forever. One that never settled is ended and
   * reported `unsettled`, as is a settled one whose aftermath threw, so the
   * run says why and goes on.
   */
  private async deliver(taskId: string, verdict: Verdict): Promise<void> {
    const attempt = this.live.get(taskId);
    try {
      await this.decide(taskId, verdict);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      try {
        const unsettled = attempt !== undefined && this.live.get(taskId) === attempt;
        if (unsettled) this.end(taskId, 'unsettled');
        await this.host.settle({ kind: 'unsettled', taskId, attempt: unsettled ? attempt : null, reason });
      } catch (cleanupErr) {
        // Nothing awaits a verdict, so this is the last place its failure can surface.
        console.error(`[Attempts] verdict for ${taskId} failed (${reason}) and so did handling it:`, cleanupErr);
      }
    }
  }

  /**
   * The attempt's half of its verdict: decided, its runner stopped, its work
   * with Landing while it stays live, its evidence read, and only then ended,
   * with the verdict and handoff recorded on the task, and how it ended
   * reported. Nothing is reported once it is no longer the task's attempt:
   * whatever ended it has settled the task.
   */
  private async decide(taskId: string, decided: Verdict): Promise<void> {
    const { store, output, runs } = this.deps;
    const task = store.get(taskId);
    const attempt = this.live.get(taskId);
    if (!task || !attempt) return;
    const verdict = this.modeRefusedVerdict(task, attempt, decided) ?? decided;
    // Its runner exited, or reported, after its park was granted: the park stands, and nothing it said since counts.
    if (attempt.parking) return this.endParked(taskId, attempt);
    attempt.decided = true;
    // Read before anything is awaited: the turn an exit cut short ends a moment later.
    const stoppedMidTurn = endedByExit(verdict) ? saidInFlight(attempt) : null;
    // Not after the landing: whatever the runner did meanwhile would go unverified (ADR-0018, L1).
    this.stopRunner(attempt);

    console.error(`[Attempts] Task ${taskRefOf(store.planTasks, task.id) ?? `#${task.order}`} "${task.title}" verdict=${verdict.outcome}`);
    if (attempt.script) {
      console.error(`[Attempts] Script body: ${JSON.stringify(scriptBodyOf(task)).slice(0, 200)}`);
    } else {
      console.error(`[Attempts] Runner: ${task.assignedRunner}, Model: ${task.assignedModel?.modelId ?? 'default'}`);
      console.error(`[Attempts] Prompt preview: ${(task.prompt ?? '').slice(0, 200)}`);
    }
    if (attempt.kind.kind === 'repair') return this.decideRepair(task, attempt, verdict);

    // A verdict can arrive inside whatever ended the runner: a stop kills every
    // session before it ends their attempts. Applied a tick later, it finds
    // such an attempt ended and leaves the task as that left it.
    await Promise.resolve();
    if (this.live.get(taskId) !== attempt) return;
    // Ahead of the landing, whose commits would carry an identity the agent made up.
    const settling = runs.settleGitConfig(attempt);
    const gitConfig = settling ? await settling : null;
    if (this.live.get(taskId) !== attempt) return;
    const summary = output.finalText(taskId);
    const authored = output.handoff(taskId);
    // Whatever the verdict: a prototype is worth reading even from a task that failed (ADR-0050).
    const handoff = attempt.patch ? withPatch(authored, attempt.patch) : authored;
    const recorded = this.recordReached(task, attempt, verdict, handoff, summarizeOutput(withNote(verdict.reason, gitConfig), authored ? '' : summary));
    const landing = verdict.outcome !== 'pass' ? null
      : recorded || owedAfter(attempt) !== 'landing' ? await this.land(attempt, () => this.deps.landing.landPassed(task, attempt, handoff?.commit))
        : unrecordedLanding();
    const changedFiles = landing && checksTree(attempt.kind) ? await runs.filesChangedSince(attempt.snapshot) : [];
    const opsChanges = changedFiles.length > 0 && attempt.snapshot && this.deps.actsForUser?.() ? await this.opsChangesAtAct(task, attempt, attempt.snapshot, changedFiles) : null;
    const unresumed = this.unresumed(attempt) ? unresumedMessage(task, `${runnerLabel(attempt.runner)} could not find its saved session`) : null;
    const signedOut = landing ? null : this.signedOut(attempt, lastWords(attempt, verdict, summary));
    if (this.live.get(taskId) !== attempt) return;
    // A pause is no verdict, however the limit arrived (ADR-0018, U1).
    const limited = !landing && stoppedMidTurn !== null && endedOnLimit(attempt.runner, stoppedMidTurn) ? stoppedMidTurn : null;
    this.end(taskId, landing ? 'passed' : limited !== null ? 'usage-limit' : 'failed');
    if (limited !== null) return this.host.settle({ kind: 'usage-limited', taskId, attempt, said: limited, output: summary });
    store.setTaskVerdict(taskId, verdict);
    const reason = unresumed ?? (signedOut ? `${signedOut}\n\n${verdict.reason}` : verdict.reason);
    // What landed is counted by Ordewell from git, beside the runner's own words of it.
    this.handOver(taskId, summarizeOutput(withNote(reason, gitConfig), authored ? '' : summary), withChange(handoff, landing?.kind === 'landed' ? landing.change : undefined), attempt);
    console.error(`[Attempts] Output summary:\n${summary || '(empty: no output captured)'}`);
    // The evidence the ops rule rests on: a runner cannot be kept from
    // writing, only caught.
    if (opsChanges?.kind === 'reverted') return this.host.settle({ kind: 'files-reverted', task, attempt, verdict, ...opsChanges.changes, patch: opsChanges.patch });
    if (opsChanges?.kind === 'held') return this.host.settle({ kind: 'files-changed', task, attempt, verdict, files: opsChanges.files, ...(opsChanges.patch ? { patch: opsChanges.patch } : {}) });
    if (changedFiles.length > 0 && !opsChanges) return this.host.settle({ kind: 'files-changed', task, attempt, verdict, files: changedFiles });
    if (landing) return this.host.settle({ kind: 'passed', task, attempt, verdict, landing, ...(opsChanges ? { ops: { kept: opsChanges.changes.named, foreign: opsChanges.changes.foreign } } : {}) });
    store.setAttemptOutcome(taskId, attempt.attempt, 'failed');
    return this.host.settle({ kind: 'failed', task, attempt, verdict, unresumed, signedOut });
  }

  /**
   * An ops attempt's tracked changes at Act, where nobody is there to look at
   * them (ADR-0020): what it cannot have made is foreign and left alone, what
   * its brief names is kept, and the rest goes back to what it held when the
   * attempt started, its diff kept first. Held for the user only when that
   * revert did not happen whole.
   */
  private async opsChangesAtAct(task: Task, attempt: TaskAttempt, snapshot: TreeSnapshot, files: string[]): Promise<OpsSettled> {
    const script = task.type === 'script' ? scriptBodyOf(task) : '';
    const changes = sortOpsChanges({
      changed: files,
      repos: Object.keys(snapshot),
      workspaceRoot: this.deps.workspaceRoot(),
      cwd: attempt.cwd,
      brief: { title: task.title, description: task.description ?? '', prompt: [task.prompt ?? '', script].join('\n') },
      calls: attempt.calls,
      writes: attempt.writes,
    });
    if (changes.unrequested.length === 0) return { kind: 'kept', changes };
    const reverted = await this.deps.runs.revertSince(snapshot, changes.unrequested, `${task.id.replace(/[^\w.-]/g, '_')}-${attempt.attempt}`);
    const own = [...changes.named, ...changes.unrequested].sort();
    if (!reverted || reverted.left.length > 0) return { kind: 'held', files: own, ...(reverted ? { patch: reverted.patch } : {}) };
    return { kind: 'reverted', changes, patch: reverted.patch };
  }

  /**
   * The verdict in the attempt's log, with its handoff, before Landing or the
   * plan's save acts on it: a host that dies from here on leaves them to
   * settle the task by on reload, so a passed verdict is never lost and never
   * earned twice (ADR-0081). Each line is appended as it is noted.
   */
  private recordReached(task: Task, attempt: TaskAttempt, verdict: Verdict, handoff: StoredHandoff | undefined, summary: TaskOutputSummary): boolean {
    const sessionId = attempt.session?.id;
    const told = toldHandoff(task, handoff, attempt);
    attempt.reachedHandoff = told ?? null;
    const reached: ReachedVerdict = { type: 'verdict', verdict, owes: owedAfter(attempt), summary, ...roundOf(task) };
    // One append: a host that dies between two would keep the handoff and lose the verdict.
    if (this.deps.recordVerdict) return this.deps.recordVerdict(sessionId, task.id, reached, told);
    if (told) this.deps.recordHandoff(sessionId, task.id, told);
    return true;
  }

  /**
   * An accepted `task_complete` report, in the attempt's log as its call
   * returns "Recorded": its turn may not close before the host dies, and the
   * runner was told its report stands. A reload settles the task by it unless
   * a turn or message voided it first (ADR-0081). A repair's report decides
   * no task's verdict (ADR-0015), and is left out.
   */
  private recordReported(task: Task, attempt: TaskAttempt, report: TaskCompleteArgs): void {
    if (this.live.get(task.id) !== attempt || attempt.planScope !== this.planScope || attempt.decided || attempt.kind.kind === 'repair') return;
    const verdict = reportedVerdict(report);
    const { output } = this.deps;
    const authored = output.reportedHandoff ? output.reportedHandoff(task.id, report) : storedHandoff(report);
    const handoff = toldHandoff(task, attempt.patch ? withPatch(authored, attempt.patch) : authored, attempt);
    this.deps.recordVerdict?.(attempt.session?.id, task.id, {
      type: 'reported', verdict, owes: owedAfter(attempt), summary: summarizeOutput(verdict.reason, ''), ...(handoff ? { handoff } : {}), ...roundOf(task),
    });
  }

  /**
   * A repair's verdict decides only whether its work may land, through
   * Landing's own check; it never replaces the verdict the task's own work
   * earned, so none is recorded here.
   */
  private async decideRepair(task: Task, attempt: TaskAttempt, verdict: Verdict): Promise<void> {
    const settling = this.deps.runs.settleGitConfig(attempt);
    const gitConfig = settling ? await settling : null;
    const summary = this.deps.output.finalText(task.id);
    const handoff = this.deps.output.handoff(task.id);
    const landing = await this.land(attempt, () => this.deps.landing.settleRepair(task, verdict, () => this.live.get(task.id) === attempt));
    if (this.live.get(task.id) !== attempt) return;
    this.end(task.id, verdict.outcome === 'pass' ? 'passed' : 'failed');
    this.handOver(task.id, summarizeOutput(withNote(verdict.reason, gitConfig), handoff ? '' : summary), handoff, attempt);
    return this.host.settle({ kind: 'repaired', task, attempt, verdict, landing });
  }

  /** What a verdict settles before its landing, for an attempt none ended: a stop, a cancel, a limit, a start given up. */
  private letGoOfGitConfig(attempt: TaskAttempt): void {
    const settling = this.deps.runs.settleGitConfig(attempt);
    if (settling) this.host.unawaited(settling, 'Could not check the git config a task shares with your checkout');
  }

  /**
   * Hand an attempt's verdict to Landing. The attempt stays live while that
   * settles — it may wait on the module's merge queue — so a cancel, retry or
   * stop in that window still wins, and waits for the merge before tearing the
   * worktree down; nothing counts the task as done before its work is on the
   * integration branch.
   */
  private land(attempt: TaskAttempt, settle: () => Promise<LandingOutcome>): Promise<LandingOutcome> {
    attempt.phase = 'integrating';
    attempt.integration = this.afterCollecting(attempt.taskId, settle);
    return attempt.integration;
  }

  /**
   * `settle`, once what a backend keeps elsewhere has come back: after the
   * task's runner has gone, or Landing would land less than it did (ADR-0059 L2).
   * Work a backend would not bring back lands nothing and waits on the user with
   * the reason, as a merge git refused does. The door for a landing no verdict
   * started, a Mark complete's, as for one that did, so it also waits for a
   * start ended while its lease was opening: what it lands is in the record that
   * opening writes.
   */
  afterCollecting(taskId: string, settle: () => Promise<LandingOutcome>): Promise<LandingOutcome> {
    const opening = this.openings.get(taskId);
    return opening ? opening.then(() => this.collected(taskId, settle)) : this.collected(taskId, settle);
  }

  private collected(taskId: string, settle: () => Promise<LandingOutcome>): Promise<LandingOutcome> {
    const { leases } = this.deps;
    if (!leases.collect) return settle();
    return Promise.resolve(this.windDowns.get(taskId)).then(() => leases.collect!(taskId)).then(settle, (err: unknown): LandingOutcome => ({
      kind: 'awaiting_user',
      reason: 'landing-failed',
      messages: [{ level: 'error', text: err instanceof Error ? err.message : String(err) }],
    }));
  }

  /**
   * A continue whose runner never announced the session it was told to
   * resume. Nothing was continued, and nothing fresh was started in its place.
   */
  private unresumed(attempt: TaskAttempt): boolean {
    const session = attempt.session;
    return attempt.kind.kind === 'continuation' && session !== null && !session.nativeSessionId();
  }

  /** A runner let go for this task has not gone yet: what a delegated task's row shows as stopping (ADR-0055 D16). */
  windingDown(taskId: string): boolean {
    return this.windDowns.has(taskId);
  }

  get anyWindingDown(): boolean {
    return this.windDowns.size > 0;
  }

  /** Every runner let go has gone: what a subtree's stop waits on (ADR-0055 D16). */
  async allWoundDown(): Promise<void> {
    await Promise.all(this.windDowns.values());
  }

  /**
   * Let the attempt's runner go the way it ends a turn (ADR-0018, L1): it
   * winds down on its own time, bounded by its interrupt grace, and nothing
   * here waits on it but a continue of the same task.
   */
  private stopRunner(attempt: TaskAttempt): void {
    const session = attempt.session;
    if (!session || attempt.runnerStopped) return;
    attempt.runnerStopped = true;
    const { taskId } = attempt;
    // A stop that failed leaves nothing to wait for, and nothing awaits this but a continue.
    const runner = attempt.script ? this.deps.scriptRunner : attempt.delegated ? this.deps.childPlanRunner : this.deps.runner;
    const windDown = Promise.all([this.windDowns.get(taskId), runner.stop(session.id)]).catch(() => undefined).then(() => {
      if (this.windDowns.get(taskId) !== windDown) return;
      this.windDowns.delete(taskId);
      if (attempt.delegated) this.host.emit('onTaskChanged');
    });
    this.windDowns.set(taskId, windDown);
  }

  /**
   * An ended attempt's runner is gone: the count its session ended on is the
   * one a continue of that session counts from. One still current is ended
   * with that count instead.
   */
  private woundDown(attempt: TaskAttempt, session: IRunnerSession): void {
    if (attempt.planScope !== this.planScope || !attempt.runnerStopped || this.live.get(attempt.taskId) === attempt) return;
    this.deps.store.endAttemptUsage(attempt.taskId, attempt.attempt, new Date().toISOString(), session.sessionCost?.() ?? undefined, session.nativeSessionId() ?? undefined);
    this.host.emit('onUsageChanged');
  }

  /** Kept on the task once the attempt ends, so a continue can resume it after a reload (ADR-0018, K1). */
  private saveNativeSession(taskId: string, nativeSessionId: string | null, runner: RunnerId): void {
    if (nativeSessionId) this.deps.store.setTaskRunnerSessionId(taskId, nativeSessionId, runner);
  }

  private endAll(ending: 'stopped' | 'loaded', ran?: ReadonlyMap<string, number | undefined>): TaskAttempt[] {
    const ended = [...this.live.values()];
    for (const { taskId } of ended) this.end(taskId, ending, ran?.get(taskId));
    this.verifier.reset();
    if (ending === 'loaded') this.deps.output.reset();
    return ended;
  }
}

/** A verdict's reason, with what Ordewell found beside it. */
const withNote = (reason: string, note: string | null): string => (note ? `${reason}\n\n${note}` : reason);

/** How a refused {@link TaskControlError} names what was asked: "no turn to …". */
const CONTROL_WORDS = {
  message: 'send a message to',
  interrupt: 'interrupt',
  force: 'send a message to',
  command: 'run a command in',
} as const;

/** What Ordewell tells a runner whose turn ended without a `task_complete` call (ADR-0018, W1). */
const COMPLETION_REMINDER = 'Your turn ended without calling `task_complete`. If the task is done, call `task_complete` with status `done` and a summary of at most 1,500 characters for the next reader. Put atomic findings in findings and the long form in report (at most 20,000 characters). If you are blocked, call it with status `blocked` and the reason. If you need something from the user, say exactly what and end your turn.';

/** How much of a provider's error a notice or the retry repeats: some carry a whole response body. */
const PROVIDER_ERROR_CLIP = 300;

const clip = (text: string): string => (text.length > PROVIDER_ERROR_CLIP ? `${textHead(text, PROVIDER_ERROR_CLIP)}…` : text);

function providerRetryMessage(error: string): string {
  return `Your last turn failed on a provider error, not on the task: ${error}. Continue the task from where you left off.`;
}

/** The handoff as the plan and the log keep it: held where a delegated task's is, and pinned to its attempt (ADR-0057 R1). */
function toldHandoff(task: Readonly<Task> | undefined, handoff: StoredHandoff | undefined, from?: Pick<TaskAttempt, 'attempt'>): StoredHandoff | undefined {
  const held = handoff && task ? heldHandoff(task, handoff) : handoff;
  return held && from ? { ...held, attempt: from.attempt } : held;
}

/** The round a loop's check is in, for the entry that says how it ended (ADR-0045). */
function roundOf(task: Readonly<Task>): { round?: number } {
  return task.loop ? { round: loopRoundOf(task) } : {};
}

/** What follows a verdict this attempt reaches, before the task is settled (ADR-0081). */
/**
 * A passed verdict owed a landing that its log could not keep: landed now, a
 * host that died during the landing would leave nothing to settle the task by
 * on reload. Its work is kept and waits on the user, as one git refused does.
 */
function unrecordedLanding(): LandingOutcome {
  return {
    kind: 'awaiting_user',
    reason: 'landing-failed',
    messages: [{ level: 'error', text: 'Ordewell could not save this verdict to the task\'s log, so it did not land the work, which is kept: once its log can be written again, land it.' }],
  };
}

function owedAfter(attempt: Pick<TaskAttempt, 'kind' | 'worktree'>): VerdictOwes {
  if (landsNothing(attempt.kind)) return 'nothing';
  if (checksTree(attempt.kind)) return 'check';
  return attempt.worktree ? 'landing' : 'nothing';
}

function dropParkTimer(attempt: TaskAttempt): void {
  if (attempt.parkTimer) clearTimeout(attempt.parkTimer);
  attempt.parkTimer = null;
}

/** What an attempt waits for once its park is granted, until it ends. */
type GrantedPark = Omit<Parked, 'attempt'> & { reason: string };

/** How long a runner whose park was granted may keep its turn open before the attempt ends under it. */
const PARK_GRACE_MS = 30_000;

/** Only a change task's work lands, and so only it may wait for another's (ADR-0074). */
function parks(kind: AttemptKind): boolean {
  return kind.kind === 'change' || kind.kind === 'carryOver' || (kind.kind === 'continuation' && kind.work === 'change');
}

function dropProviderRetry(attempt: TaskAttempt): void {
  if (attempt.providerRetry) clearTimeout(attempt.providerRetry);
  attempt.providerRetry = null;
}

/** How much of an ops task's last attempt the next one is shown. */
const OPS_RETRY_TAIL_LINES = 60;

function unresumedMessage(task: Task, why: string): string {
  return `Could not continue task "${task.title}": ${why}. Retry starts it afresh.`;
}

/**
 * What the runner said in the turn its exit cut short, or null when no turn
 * was in flight. A limit is acted on only when it ended a turn Ordewell
 * started (ADR-0018, U1): limit words in a turn that had already ended did
 * not stop the runner. The turn's error, where the runner said in a field
 * whether it is the limit, outranks the words (ADR-0044).
 */
function saidInFlight(attempt: TaskAttempt): string | TurnFailure | null {
  const session = attempt.session;
  if (!session || session.turnState() !== 'working') return null;
  if (attempt.turnError?.usageLimit !== undefined) return attempt.turnError;
  return session.getOutput().slice(attempt.turnOutputFrom);
}

/** The failure with the sign-in hint ahead of it, once: an ACP agent's refusal already is the hint. */
function withSignIn(hint: string, said: string): string {
  return said.includes(hint) ? said : `${hint}\n\n${said}`;
}

/**
 * What a runner said as it failed: its turn's error, or the last line it
 * printed before an exit. Not the whole log: work that prints "not signed in"
 * is not the runner refusing to work.
 */
function lastWords(attempt: TaskAttempt, verdict: Verdict, output: string): string {
  if (attempt.turnError) return attempt.turnError.message;
  if (verdict.outcome === 'pass' || !endedByExit(verdict)) return '';
  return output.trimEnd().split('\n').pop() ?? '';
}
