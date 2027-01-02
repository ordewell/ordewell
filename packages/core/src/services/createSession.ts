import { createHash } from 'crypto';
import * as path from 'path';
import { resolveHandoffReferences } from './handoffReferences';
import { landingsKept, readSavedPatch } from './taskDiffRead';
import { traceRun } from '../telemetry/trace';
import { afterAllReader } from './AfterAll';
import { savedPatchOf } from '../models/Handoff';
import { createAiService, type IAiService } from './AiService';
import { resolveWorkspaceEnv, workspaceEnvOf } from './workspaceEnv';
import type { PlannerContextDeps } from './plannerContextBudget';
import { PlannerBackend } from './PlannerBackend';
import type { TaskOp } from './TaskOps';
import { PlanChangeCheck, type PlanChangeScope } from './PlanChangeCheck';
import { subplannerLimit } from './runSettingsDefaults';
import { ApprovalRecord } from './ApprovalRecord';
import type { TaskQueryCatalog } from './TaskQuery';
import { SessionCatalog } from './SessionCatalog';
import { plannerToolHandler, recordAloneWhile, runnersOf, PLANNER_TURN_ENDED, type PlanEditOutcome, type TaskHead } from './plannerTools';
import { sharedMcpServer, type McpCaller, type OrdewellMcpServer, type PlannerToolHandler } from './mcp';
import { ConversationBusyError, ConversationEditError, PlannerContextPausedError, PlannerConversation, PlannerTurnDiscardedError, PlannerTurnStoppedError, PlannerUsageLimitError, type ConversationCompaction, type ConversationOpening, type PlannerConversationHost, type RewindTarget, type WakeUpTurn } from './PlannerConversation';
import { forkPlanState, type ForkedDialogue } from './conversationFork';
import { PlanTurns, type PlanTurnInput } from './PlanTurns';
import { STOPPED_TOOL_RESULT } from './executeTool';
import { TurnGate } from './TurnGate';
import { recordedRunSettings, RunSupervision, runOrigin } from './RunSupervision';
import { Planner } from './Planner';
import { TaskControlError, TaskOrchestrator, type OrchestratorObserver, type RunOrigin, type TaskOrchestratorOptions } from './TaskOrchestrator';
import { ChildDirectory } from './ChildDirectory';
import { ChildPlanRunner, type ChildHost, type ChildNode, type SubplannerLink } from './ChildPlanRunner';
import { ScopeLines } from './ScopeLines';
import { defaultExecFile } from './gitExec';
import { augmentedPath } from '../utils/shellPath';
import { SessionOverlap, type OverlapLine } from './SessionOverlap';
import { delegationOffered, rememberDelegationBudget } from './runSettingsText';
import { WAITS_AT_THE_LIMIT } from './TreeLedger';
import { limitIsTheirs } from './limitQuestion';
import { discardedLanded, observeLanded, takenOutLanded, type LandedFates } from './landedFates';
import { SURFACE_CONTROLS, UserSurface, surfaceSettingsBlock, type ClientSurface, type SurfaceSettings } from './surfaceControls';
import { checksDelegatedTask, type DelegatedRow } from '../models/Delegation';
import type { SlotPool } from './SlotPool';
import type { OpenLease } from './executionLease';
import { PlanStore } from './PlanStore';
import { ApprovalPolicy, effectiveApprovalMode } from './ApprovalPolicy';
import { DEFAULT_PLANNER_ALLOWLIST } from './plannerAllowlist';
import { effectRuleFor, exclusionHold, heldByExclusion, parseEffectAllowlist, type EffectRules } from './effectAllowlist';
import { delegationStance, type DelegationStance, type Mandate, type MandateRequest, type NodeAuthority, type RootSettings } from './Mandate';
import type { Carved, NodeBudget, TreeLedger } from './TreeLedger';
import type { NodeFunding } from './NodeFunding';
import type { NodeSeat } from './NodeSeat';
import type { NodeReading } from './NodeReading';
import { BoundFromAbove } from './BoundFromAbove';
import { readTask } from './readTask';
import { priorOutputsAbove } from './promptAugment';
import { readableTaskIds } from '../models/Handoff';
import type { McpToolReply, ReadTaskArgs } from './mcp/tools';
import { childSessionDeps, nodePosition, type ChildSpec, type NodeHost, type NodePosition } from './NodePosition';
import type { EventStore } from './eventStore';
import { jsonlEventStore, treeEventLogFile } from '../utils/treeEventLog';
import { ensureStateDirIgnored } from '../utils/fsHelpers';
import { PendingApprovals, type PendingApproval } from './PendingApprovals';
import { ACT_DECISION_MS, requestWords, RunnerApprovals } from './RunnerApprovals';
import { redactAgentText } from '../utils/redactSecrets';
import { approvalScopes, isRunnerApproval, toApprovalDecision, type ApprovalAnswer, type ApprovalRequest } from '../interfaces/IApproval';
import { HttpWebFetcher, type WebTransport } from './HttpWebFetcher';
import type { ResolveAll } from './egressGuard';
import type { ISearchProvider } from '../interfaces/ISearchProvider';
import { WebReadPolicy } from './webReadPolicy';
import { PlannerReadLimit, plannerReadLimitOf } from './plannerReadLimit';
import { sharedWebResponseCache, type WebResponseCache } from './WebResponseCache';
import { sharedSearchBackends } from './searchBackend';
import { WEB_SEARCH_KEY_ENV } from './webSearchEnv';
import { PROVIDER_LABEL, PROVIDER_PRIORITY, runnerForProvider } from './ProviderRegistry';
import { RUNNER_LABELS } from './runnerCatalog';
import { VENDORS } from './apiProviders';
import type { HeldValue } from '../utils/redactSecrets';
import { ModelResolver } from './ModelResolver';
import { plannerModesFrom } from './plannerModes';
import { RUN_SETTINGS_DEFAULTS, runSettingsOf, type GlobalRunSettings, type UserSettings } from './SettingsService';
import { SkillsService } from './SkillsService';
import { resolveSkillInvocation, type SkillInvocation } from './skillInvocation';
import { plannedSkillLookup, type SkillCatalogLookup } from './taskSkills';
import { claimTrailerDisclosure, TRAILER_DISCLOSURE } from './TrailerDisclosure';
import { executionSummary, runLimitOf, surfacePlan, type LimitReset, type QueuedPlannerMessage, type RunActivity, type RunLimit, type RunMergeView, type RunView, type SessionBroadcaster, type PlannerTurnReplay, type SessionMessage, type SessionNotice } from './SessionMessage';
import { feedbackDue } from './FirstRunFeedback';
import { asksWhatNext, nextGoal } from './nextGoal';
import { OpenTurnRecord } from './OpenTurnRecord';
import { EMPTY_RUN, reduceRun } from './runView';
import { SessionEventRelay } from './SessionEventRelay';
import { SessionSaves, type RunControls } from './SessionSaves';
import { SubagentRuns } from './SubagentRuns';
import { listTaskLogAttempts, prepareTaskOutputFile, readTaskLog, readTaskPatch, saveTaskPatch, taskLogSize, type TaskLogFile, type TaskLogLocation } from '../utils/taskLogStore';
import { digestTaskLog, type TaskLogEvent } from '../models/TaskLog';
import { foundWanting, loopRoundOf } from '../models/Loop';
import { reachedIn } from '../models/settleFromLog';
import { TaskLogRecorder } from './TaskLogRecorder';
import { ScriptRunner, type ScriptRunnerDeps } from './ScriptRunner';
import { rewrittenScripts } from '../models/ScriptTask';
import { outgrownTasks } from './outgrownTasks';
import { taskRefOf } from './TaskRefs';
import type { SpendReading } from './SpendNews';
import { heldBehindRefusal } from './modeRefusal';
import { standingBlock, standingWords } from './runHolds';
import { SessionWindows, withContextWindows } from './ContextWindowFill';
import { withListCosts } from './ListCosts';
import type { ListPricer } from './ListPrice';
import { withTaskRunnerConfig } from './taskRunnerConfig';
import { containerExecution } from './container/dockerLease';
import type { TaskRunnerConfig } from './harness/AgentAdapter';
import { PlannerUsageLedger } from './PlannerUsage';
import { plannerContextFill } from '../models/Usage';
import { TurnBudgets, contextLine, taskReadsLine, webReadsLine } from './PlannerBudgets';
import { mintSessionId } from '../utils/sessionId';
import { attachedFiles, copyAttachments, removeAttachments, storeAttachment, type AttachmentPlace, type AttachmentUpload } from '../utils/attachmentStore';
import { hasSavedSession } from '../utils/sessionStore';
import { attachmentsRemoved } from './conversationSummary';
import { placeFiles, turnFiles } from './harness/turnFiles';
import { savePrdMarkdown, extractPrdBlock } from '../utils/prdStore';
import { takeUserActions } from '../utils/userActionLog';
import { mergeLabels, type MachineLabel } from '../models/Machine';
import { checkAttachmentCount, MAX_ATTACHMENTS_PER_MESSAGE, type Attachment } from '../models/Attachment';
import type { HeldPrompt } from '../conversation/promptHold';
import { NO_NUMBERS, type TaskNumbers } from './TaskNumbers';
import { approvalRecordOf, flattenTasks, migrateLoadedPlan, placedTasks, stampOrigin, closedWithNothingLeft, wakeUpReply, type LegacyPlanState, type SessionPlannerChoice, type PlanState, type Task, type TaskReportTo, type TaskSnapshot, type RunnerId, type RetryNote, type OpsReverted, type PlanSender } from '../models/Task';
import { sessionPlannerChoiceOf } from './sessionPlannerChoice';
import { sessionRunnerListOf } from './sessionRunnerList';
import { AlreadyExecutingError, NoPlanError } from './SessionErrors';
import { describeHeld, describeLost, finishDelete, SessionHeldError, type LeaseHost, type SessionHeld, type SessionLease } from './sessionLease';
import { PlannerNotReadyError, plannerNotReadyFor } from './plannerReadiness';
import { recordedRunnerAuth } from './runnerAuth';
import { installedPlannerAnswered, installedPlannerDetected } from './InstalledPlanner';
import type { IConfig, PlannerBackendId } from '../interfaces/IConfig';
import type { BashOptions, IFileSystem, ToolOutcome } from '../interfaces/IFileSystem';
import type { IWebFetcher } from '../interfaces/IWebFetcher';
import type { INotification } from '../interfaces/INotification';
import type { IRunner } from '../interfaces/IRunner';
import type { TaskOutputSource } from '../interfaces/TaskOutputSource';
import type { IsolationRun, IsolationHandoff, IsolationMergeResult, IsolationView, IWorktreeIsolation } from '../interfaces/IWorktreeIsolation';
import type { IsolationRunController } from './IsolationRunController';
import { PlanEditor, type PlanEditRevision, type TaskEditOptions } from './PlanEditor';
import { cardEditPatch, type CardEdit } from './CardEdit';
import { cardEditNeedsUnstarted, runHoldsEditors } from '../taskRow';
import { plannerRules, type PlannerDelegation, type PlannerRules, type SubplannerBrief } from './PlanPrompts';
import { PlanEditError } from './PlanEditError';
import type { RunnerRegistry } from '../plugins/RunnerRegistry';
import { ExecutionCommands, mergeStopped, type CommandOutcome, type ExecutionCommand, type ExecutionHost } from './ExecutionCommands';
import { escalations, type Escalation } from './escalations';
import { questionOf, type EscalationQuestion } from './escalationQuestion';
import { EscalationNotifier, runNotifyCommand, type NotifyRun } from './escalationNotifier';
import type { TaskRevertPreview } from './taskRevert';
import { REPORT_TAIL_LINES, reportEnded } from './taskReport';
import { ResearchTasks, researchReportTo } from './ResearchTasks';
import { actorAuthority, type ExecutionActor, type ExecutionRecord } from '../models/Execution';
import { TurnEffects } from './TurnEffects';
import { actsForUser } from './autonomy';
import { verifyRunnerSignIn, type RunnerSignInCheck } from './runnerReadiness';
import type { RunnerInstallation } from './RunnerInstallation';
import { silenceDetail } from './VerdictEngine';
import { SpendWatch } from './SpendWatch';

/**
 * Options for plan generation. Progress is not overridable: every planner
 * progress event is translated to a SessionMessage inside the Session and
 * emitted through the broadcast seam, so all surfaces consume one union.
 */
export interface GeneratePlanOptions {
  signal?: AbortSignal;
  /** The client the user sent this from; none from an older one (ADR-0030). */
  surface?: ClientSurface;
  /**
   * Nobody is at a surface to answer this goal's first turn (`ordewell mcp`'s
   * start_plan, ADR-0083): its approval prompts are denied at once, as
   * `ordewell plan --no-chat` denies them, and autorun does not start what it
   * submits, since no tool there may run a plan (S3).
   */
  unattended?: true;
  /** Told once the goal is admitted, past every refusal, while its first turn runs on. */
  admitted?: () => void;
  /** The client the user sent this from, where several share the session (ADR-0084 M8). */
  sender?: PlanSender;
  /** A Send now takes everything queued along, ahead of its own text, which may be empty. */
  takeQueued?: boolean;
  /** The machine the user sent this from (ADR-0084 M9). */
  from?: MachineLabel;
  /** The files the message was sent with, already in the session's attachments (`storeAttachment`). */
  attachments?: readonly Attachment[];
}

/** A message sent behind the conversation's opening while it waits at the planner gate. */
interface HeldFollowUp {
  input: PlanTurnInput;
  forced: boolean;
  /** Typed into the queue, so it joins it rather than waiting with a caller. */
  queued?: true;
  resolve(plan: LegacyPlanState): void;
  reject(err: unknown): void;
}

/** The conversation's opening: `held` until its turn holds the conversation, null after. */
interface PendingOpening {
  held: HeldFollowUp[] | null;
}

/** The slice of Planner the Session drives — the injection seam for tests. */
export type SessionPlanner = Pick<Planner, 'generate'>;

/** Runtime prefs read live — may toggle between operations. */
export interface SessionRuntimeSettings {
  modelAllowlist?: Record<string, string[]>;
  /** Absent means the user never chose, and `config.enabledRunners` (the host's defaults) decides. */
  enabledRunners?: RunnerId[];
  /** The user's saved run settings (ADR-0030), which seed a new session; absent means every default. */
  run?: GlobalRunSettings;
  /** Whether an API planner compacts its own context before a call that would not fit; absent means on. */
  plannerAutoCompaction?: boolean;
  /** The settings file's `plannerReadLimit`, as written; `plannerReadLimitOf` reads it with its variable. */
  plannerReadLimit?: UserSettings['plannerReadLimit'];
  /** What a task runner loads of the user's own setup; absent means all of it. */
  taskRunnerConfig?: TaskRunnerConfig;
  /** The `containers` setting, as written; absent means local worktrees (ADR-0059 L4). */
  containers?: unknown;
}

/** Calls an ops retry is told about; earlier ones are counted, not listed (ADR-0020). */
const OPS_RETRY_DIGEST_CALLS = 20;

/** What the task's newest saved attempt did, or null when it left nothing to report. */
function lastAttemptDigest(location: TaskLogLocation, taskId: string): string | null {
  const attempt = listTaskLogAttempts(location, taskId).pop();
  if (attempt === undefined) return null;
  const events = readTaskLog(location, taskId, attempt);
  return events.length > 0 ? digestTaskLog(events, OPS_RETRY_DIGEST_CALLS) : null;
}

export function sessionRuntimeSettings(settings: UserSettings): SessionRuntimeSettings {
  return {
    modelAllowlist: settings.modelAllowlist,
    enabledRunners: settings.enabledRunners,
    run: runSettingsOf(settings),
    ...(settings.plannerAutoCompaction !== undefined ? { plannerAutoCompaction: settings.plannerAutoCompaction } : {}),
    ...(settings.plannerReadLimit !== undefined ? { plannerReadLimit: settings.plannerReadLimit } : {}),
    ...(settings.taskRunnerConfig !== undefined ? { taskRunnerConfig: settings.taskRunnerConfig } : {}),
    ...(settings.containers !== undefined ? { containers: settings.containers } : {}),
  };
}

/** Where a fork landed: the new session's id, and what adopting it needs. */
export interface ConversationFork {
  sessionId: string;
  goal: string;
  workspace: string;
}

/** A fork made by a rewind, and the full text of the message it was made just before. */
export interface ConversationRewind extends ConversationFork {
  rewoundMessage: string;
  /** The files the message was sent with, already the fork's; absent when it had none. */
  rewoundAttachments?: Attachment[];
}

/** Writes one plan to the saved-session store: {@link saveSession}'s shape, injected so tests never touch disk. `workspace` is the state root. */
export type SaveSession = (plan: LegacyPlanState, goal: string, workspace: string, sessionId: string) => void;

/**
 * Where a child session sits in its tree, handed out by the parent's
 * {@link Session.hostChild}. Its code root is its `workspaceRoot`, a delegated
 * task's worktree, which goes with that task; what must outlive that goes here.
 */
export interface ChildPlacement {
  /** The id it saves under, which the parent's run record names. */
  sessionId: string;
  /** The root Session's workspace, at every depth (ADR-0055 D11). */
  stateRoot: string;
  /** The root Session's id: a child's state sits under that session's. */
  rootSessionId: string;
  /** Who holds the tree, as the root's lease says (D13). */
  held: () => SessionHeld | null;
  /** Its parent's, so one repository's worktree bookkeeping takes one lock across the tree (D11). */
  isolation: IWorktreeIsolation;
  /** The root's, so the tree shares one Parallel limit (D18). */
  pool: SlotPool;
  /** The root's, which a surface finds this child through (D20). */
  directory: ChildDirectory;
  /** Its side of the tree's ledger, once a carve gave it one (ADR-0056 M5). */
  budget?: NodeBudget;
}

/**
 * How a host lets the planner gate ask a planner's coding agent again before
 * a turn, while the record says it is signed out (ADR-0052): the workspace's
 * own installation, whose status probe, or the agent's ACP handshake through
 * its own resolver, else the session's, records what it hears.
 */
export interface SessionSignIn {
  /** Its `at`, when it has one, judges a child's worktree, as a {@link RunnerInstallation}'s does. */
  installation: RunnerSignInCheck['installation'] & Partial<Pick<RunnerInstallation, 'at'>>;
  /** The resolver whose handshake records under this ask's workspace; absent, the session's own. */
  resolver?: RunnerSignInCheck['resolver'];
  /** The ask found the agent signed in: a host whose surfaces flag it redraws them. */
  signedIn?: (runner: string) => void | Promise<void>;
  /**
   * The same ask for another workspace, a child's worktree, whose probe
   * records there, where that child's gate reads. Absent, a child scopes the
   * installation's own `at`, or has none.
   */
  at?: (workspace: string) => SessionSignIn;
  /**
   * Lets go of what this ask holds for its Session alone, a child's views of
   * its worktree, and stops any probe of theirs still out: called once, when
   * that Session is destroyed. A host's own ask has none.
   */
  release?: () => void;
}

/**
 * Everything a delivery surface constructs to host a session. Structural config
 * (orchestratorModel, providerModelLists) is snapshotted inside `config` at
 * construction and never re-read from the environment. Runtime settings
 * (enabled runners) are read live via the `settings` callback so a
 * toggle between operations takes effect.
 */
export interface SessionDeps {
  /** Below the root, the approvals of the plan above, which decide here too (ADR-0056 M8). */
  approvalAbove?: ApprovalPolicy;
  config: IConfig;
  notifications: INotification;
  runner: IRunner;
  /** What runs script tasks' bodies (ADR-0035); the real {@link ScriptRunner} unless a test supplies one. */
  scriptRunner?: IRunner;
  registry: RunnerRegistry;
  /** Resolves the workspace root for the orchestrator (lazy — VS Code can change it). */
  workspaceRoot: () => string;
  /** Filesystem adapter for planner research. */
  fsAdapter: IFileSystem;
  /** Emits plan-lifecycle events to the surface. Transport-agnostic. */
  broadcast: SessionBroadcaster;
  /** Where {@link SessionNotice}s go, for a host whose `notifications` are not seen by the user. */
  onNotice?: (notice: SessionNotice) => void;
  /** How the planner gate asks a signed-out planner's agent again; absent, the record alone judges. */
  signIn?: SessionSignIn;
  /** Whether who plans and the enabled runners are known without the installed-planner probe, so a turn need not wait for it; absent, every turn does. */
  choicesMade?: () => boolean;
  /** Shared across sessions — sole producer of model catalogs and routing lists. */
  modelResolver: ModelResolver;
  /**
   * Live runtime settings (enabled runners). Its run values seed a session
   * when it opens; a later change reaches an open session through
   * {@link Session.applyRunSettings}.
   */
  settings: () => SessionRuntimeSettings;
  /**
   * Host-assigned session id. When set, every persist writes under this id so
   * the host's REST/UI ids match the saved-session store. When omitted, the
   * Session mints a fresh id per plan (generatePlan/startPlanning).
   */
  sessionId?: string;
  /**
   * Planner-conversation seam. Defaults to the provider service for
   * `config.aiProvider`; inject a fake to test the conversation half without
   * an LLM.
   */
  aiService?: IAiService;
  /** Plan-generation seam. Defaults to a Planner over the session's aiService. */
  planner?: SessionPlanner;
  /**
   * Skill lookup for /skill-name interception. Defaults to a SkillsService
   * over the session's workspace root.
   */
  skillsService?: SkillsService;
  /** Where a task's output and final answer are read. */
  taskOutput?: TaskOutputSource;
  /**
   * Git worktree isolation (ADR-0013). Defaults to git itself, gated by
   * `config.worktreeIsolation`; tests inject `FakeWorktreeIsolation`.
   */
  isolation?: IWorktreeIsolation;
  /** Persistence seam. Defaults to the saved-session store under the workspace. */
  saveSession?: SaveSession;
  /**
   * The host whose lease the session holds while it is open (ADR-0049).
   * Defaults to this process's when saves go to the session store; a session
   * given its own `saveSession` owns nothing on disk, so it holds no lease
   * unless given a host too.
   */
  leaseHost?: LeaseHost;
  /** Another host deleted the session this one holds (ADR-0049 L9): the host drops it. Its run has been stopped, and nothing of it saves any more. */
  onDeletedElsewhere?: () => void;
  /** Where a structured task's log is saved (ADR-0018, P1). Defaults to a file per attempt beside the session's. */
  openTaskLog?: (location: TaskLogLocation, taskId: string, attempt?: number) => TaskLogFile;
  /** The Ordewell MCP server a harness planner's tools are served from (ADR-0022). Defaults to the process's one. */
  mcpServer?: OrdewellMcpServer;
  /**
   * What carries web reads (ADR-0027): the pinned transport, real DNS and the
   * process-wide cache and search provider unless a test fakes the network.
   */
  web?: { transport?: WebTransport; resolveHost?: ResolveAll; cache?: WebResponseCache; searchProvider?: ISearchProvider };
  /** What runs the user's notify command (ADR-0053); the real process unless a test supplies one. */
  runNotifyCommand?: NotifyRun;
  /** Where its sessions run (ADR-0059), given the local worktrees: those, unless a test supplies another. */
  execution?: TaskOrchestratorOptions['execution'];
  /** The node this session is, below the root (ADR-0056); absent, it is the root, whose mandate its settings hold. */
  child?: NodeAuthority;
  /** Where this session sits below the root (ADR-0055 D11, D13); absent, its workspace is both its code root and its state root. */
  placement?: ChildPlacement;
  /** Where a root's tree keeps its log (ADR-0058 S3): a file in that root's directory, unless a test supplies another. */
  eventLog?: (rootSessionId: string, stateRoot: string) => EventStore;
  /** How this session answers to its parent's attempt, as a subplanner (ADR-0055 D5); absent at the root. */
  subplanner?: SubplannerLink;
  /** What this child was given to do, for its prompt; read only with a `placement`, as `subplanner` is. */
  brief?: SubplannerBrief;
  /** Whether a planner may write a delegated task here at all: every build's, unless its kill switch is set (ADR-0055 D21), or a test's. The budget then grants it. */
  delegationOffered?: boolean;
  /** Told once a change of the Subplanners setting no longer waits to reach the open planner, for a host that shows {@link Session.delegationPending}. */
  onDelegationTold?: () => void;
  /** What a test puts in a child's deps, in place of what a real child is built with. */
  childDeps?: (task: Task) => Partial<SessionDeps>;
  /**
   * Variables every process this session and its children spawn starts with,
   * under the workspace's own (ADR-0016): a daemon's word for this session's
   * planner (ADR-0085), which a coding agent's key route reads to choose the
   * vendor whose key it hands, in place of the default its own environment
   * holds. Read at each spawn. Absent, the host's environment alone stands.
   */
  spawnEnv?: () => Readonly<Record<string, string>>;
}

/** What the supervisor reads on a refusal its own wake-up turn at Act asked for. */
const NOTHING_RUNS_UNATTENDED = 'Nothing runs in this turn: it was started from an MCP client, and a plan runs only when the person runs it from an Ordewell surface. Finish the plan and say it is ready.';
const NOBODY_AT_A_SURFACE = 'Nobody is asked in this turn: it was started from an MCP client with nobody at an Ordewell surface to answer, so this was denied at once and no card was raised. Continue without it, or say in your reply what it needs and why, for the user to allow later.';
const NOBODY_IN_A_WAKE_UP = 'Nobody is asked during a wake-up turn at Act: nobody is at the keyboard, so this was denied at once and no card was raised. Continue without it, or say in your reply what it needs and why, for the user to allow later.';

/** Withdrawn by either: the caller's own signal, or the end of the planner turn that raised it. */
function withTurnEnd(signal: AbortSignal | undefined, turnEnded: AbortSignal | undefined): AbortSignal | undefined {
  if (!signal || !turnEnded) return signal ?? turnEnded;
  return AbortSignal.any([signal, turnEnded]);
}

/**
 * The planner's own prompts. A turn's abort or a plan change settles these;
 * a task runner's request belongs to its attempt, and is denied when that
 * attempt's runner stops.
 */
function isPlannerApproval(request: ApprovalRequest): boolean {
  return !isRunnerApproval(request);
}

/**
 * The tasks a planner edit wrote: new, or held otherwise than before. Read on
 * what the task says, not where it stands, so a run moving a task on meanwhile
 * is not mistaken for the planner rewriting it.
 */
function writtenTasks(before: readonly Task[], after: readonly Task[]): Task[] {
  const said = ({ subtasks: _subtasks, status: _status, ...task }: Task): string => JSON.stringify(task);
  const prior = new Map(flattenTasks(before).map((t) => [t.id, said(t)]));
  return flattenTasks(after).filter((t) => prior.get(t.id) !== said(t));
}

/**
 * The composition root: builds every collaborator a Session drives and wires
 * them to each other, so the Session only receives them. Hosts create a
 * Session here; the optional {@link SessionDeps} are the seams tests fill.
 */
export function createSession(deps: SessionDeps): Session {
  // Chosen once, here: below it the Session never asks its depth for what this answers (ADR-0055 D11-D13).
  const position = nodePosition({ ...deps, eventLog: deps.eventLog ?? treeLog });
  const mcpServer = deps.mcpServer ?? sharedMcpServer();
  // Made by the Session (it is the conversation's host); an approval prompt
  // names the turn that raised it, and the backend waits for the turn on it,
  // so both read it once it exists.
  let conversation: PlannerConversation | undefined;
  // Hears every broadcast as it goes out, so what a read takes of the open turn is in step with the stream (ADR-0017 R1).
  // The transcript is read as a turn starts: a joining surface draws it to there, and the turn's frames after it.
  const turnRecord = new OpenTurnRecord(undefined, () => session.planState?.conversationHistory?.length ?? 0);
  const broadcast: SessionBroadcaster = (msg) => {
    turnRecord.observe(msg);
    deps.broadcast(msg);
  };
  const busy = () => conversation?.isTurnInFlight ?? false;
  // Each source is read when a turn's input is built; the ledger, the web
  // reads and the conversation are all made below.
  const turnBudgets: TurnBudgets = new TurnBudgets([
    () => contextLine(plannerContextFill(usage.snapshot())),
    () => taskReadsLine(conversation?.readsLeft),
    () => webReadsLine(webReads.remaining()),
    () => readLimit.line(),
  ]);
  // A window a runner or provider reports wins, and every later stream of the
  // session knows it; the catalogs the resolver already holds serve the rest.
  const windows = new SessionWindows((source, model) => deps.modelResolver.contextWindowFor?.(source, model));
  const listPrice: ListPricer = (call) => deps.modelResolver.listPriceOf?.(call);
  // An API planner reads these before each call: its model's limits from the
  // catalogs already held (a fetch is started, never awaited, for a model they
  // lack), and the config file's switch, so a change applies from the next call.
  // Its clients learn which models refuse an image into the session's record of them.
  const plannerContext: PlannerContextDeps = {
    modelLimits: (source, model) => {
      const contextWindow = windows.get(source, model) ?? deps.modelResolver.contextWindowFor?.(source, model);
      if (contextWindow === undefined) deps.modelResolver.warmPickerOptions?.();
      return { contextWindow, maxOutputTokens: deps.modelResolver.maxOutputTokensFor?.(source, model) };
    },
    autoCompaction: () => deps.settings().plannerAutoCompaction !== false,
    images: windows.images,
  };
  const spawnEnv = deps.spawnEnv;
  const backend = new PlannerBackend(deps.aiService
    ? { pinned: deps.aiService, busy }
    : { provider: () => deps.config.aiProvider, create: () => createAiService(deps.config, { workspaceRoot: deps.workspaceRoot, mcpServer, turnBudgets, openLease: (signal: AbortSignal): Promise<OpenLease> | undefined => session.openTurnLease(signal), ...plannerContext, ...(spawnEnv ? { workspaceEnv: async (cwd: string) => ({ ...spawnEnv(), ...(await workspaceEnvOf(cwd, { root: deps.workspaceRoot() })) }) } : {}) }), busy });
  const aiService = () => backend.current();
  const store = new PlanStore();
  // A caller that swaps the log's store keeps the disk untouched, so no output file is made either.
  const scriptRunnerDeps: ScriptRunnerDeps = deps.openTaskLog
    ? {}
    : { fullOutputFile: (taskId, attempt) => prepareTaskOutputFile(session.taskLogLocation, taskId, attempt) };
  const childHost: ChildHost = {
    openChild: (...open) => session.openChild(...open),
    changedPaths: (taskId, names) => session.changedPaths(taskId, names),
    given: (taskId) => session.taskNow(taskId),
    handoffsFor: (taskId) => session.handoffsFor(taskId),
    readFor: (taskId, args) => session.readFor(taskId, args),
    stopped: () => session.underStop || session.reported,
    passUp: (record) => {
      position.passUsageUp(record);
      session.spentBelow();
    },
    moved: () => events.rowsMoved(session.planState),
    alive: () => position.alive(),
    told: (line) => session.toldFromBelow(line),
    childPaused: (taskId, until, waits) => session.childPaused(taskId, until, waits),
  };
  const childPlans = new ChildPlanRunner(childHost);
  const taskLogs: TaskLogRecorder = new TaskLogRecorder({
    broadcast,
    // Read through the Session, whose id and workspace are the ones it saves
    // under and can change with a plan. Only read once a task spawns.
    location: () => session.taskLogLocation,
    open: deps.openTaskLog,
  });
  // The approval chain: the filesystem asks the policy, the policy asks the
  // registry, the registry announces on the same broadcast seam every other
  // planner event uses, and any surface answers through `resolveApproval`.
  // Nothing in core knows which UI is listening.
  //
  // A task runner's request (ADR-0018, A1) rides the task's log instead: it
  // is not the planner's, so it never becomes a card in the conversation.
  // What changes is the task's status, "waiting for approval".
  const approvals = new PendingApprovals({
    onRequest: ({ id, request }) => {
      if (isRunnerApproval(request)) {
        if (!position.mayAskAPerson) {
          approvals.resolve(id, { decision: 'deny', note: 'A person cannot be asked here: do it another way, or report that it needs one.' });
          return;
        }
        events.status(session.planState);
        return;
      }
      events.approvalRequested({
        type: 'approval_request',
        id,
        kind: request.kind,
        subject: request.subject,
        scope: approvalScopes(request).join(', '),
        detail: request.detail,
        ...(request.body ? { body: request.body } : {}),
        turnId: conversation?.currentTurnId,
      });
    },
    onSettled: (id, granted, { request, reason }) => {
      if (isRunnerApproval(request)) events.status(session.planState);
      else events.approvalSettled(id, granted, reason);
    },
  });
  // The level the user set for the run, not the one a failure lowered: a supervisor that is down is no person to wait for (ADR-0029).
  const runActsForUser = () => actsForUser(session.planState?.runSettings?.supervisorLevel ?? 'off');
  const runnerApprovals = new RunnerApprovals(approvals, {
    actsForUser: runActsForUser,
    worktreeOf: (taskId) => (orchestrator.runs.openWorktreesOf(taskId).length > 0 ? orchestrator.runs.workspaceOf(taskId) ?? null : null),
  });
  const containers = position.containers(deps.settings);
  const execution = deps.execution ?? (containers === undefined ? undefined : containerExecution(containers));
  const orchestrator = TaskOrchestrator.compose({
    config: deps.config,
    notifications: deps.notifications,
    runner: taskLogs.wrap(runnerApprovals.wrap(withListCosts(withContextWindows(withTaskRunnerConfig(deps.runner, () => deps.settings().taskRunnerConfig), windows), listPrice))),
    scriptRunner: taskLogs.wrap(deps.scriptRunner ?? new ScriptRunner(scriptRunnerDeps)),
    childPlanRunner: taskLogs.wrap(childPlans),
    store,
    output: deps.taskOutput,
    isolation: deps.isolation ?? position.isolation,
    registry: deps.registry,
    workspaceRoot: deps.workspaceRoot,
    ...(spawnEnv ? {
      workspaceEnv: async (cwd: string) => {
        const resolved = await resolveWorkspaceEnv(cwd, { root: deps.workspaceRoot() });
        return { ...resolved, env: { ...spawnEnv(), ...resolved.env } };
      },
    } : {}),
    ...position.run(),
    ...(execution ? { execution } : {}),
    startRefused: (why) => session.startRefused(why),
    addBranchRepair: (draft) => session.addBranchRepair(draft),
    autonomous: () => position.autonomous(deps.config.autonomousMode),
    inheritedProtectedPaths: () => position.inheritedProtectedPaths(),
    startUnsealed: (task) => position.startUnsealed(task),
    discardChild: (task) => session.discardChild(task),
    subtree: () => session.reading.subtree(),
    board: () => session.reading.board(),
    landed: (task) => session.reading.landed(task),
    sessionId: () => session.sessionId,
    treeId: () => session.rootSessionId,
    openTurn: () => session.turnRoomFreed(),
    skillsAt: (roots) => (deps.skillsService ?? new SkillsService(roots)).forRoot(roots),
    previousAttemptFromLog: (taskId) => lastAttemptDigest(session.taskLogLocation, taskId),
    previousHandoffFromLog: (taskId) => {
      // The newest attempt may be one a Stop or a restart cut, which reached
      // no verdict. Only a failed report starts a round (ADR-0045 L2), so the
      // newest attempt that reached one is the round before.
      const round = loopRoundOf(session.planTasks.find((t) => t.id === taskId) ?? {}) - 1;
      const attempts = session.taskLogAttempts(taskId);
      for (let i = attempts.length - 1; i >= 0; i--) {
        const ended = reachedIn(session.taskLog(taskId, attempts[i]));
        if (!ended || !foundWanting(ended.reached)) continue;
        // Another round's findings would mislead: its own log was lost. Logs
        // written before entries named their round are taken as they come.
        if ((ended.reached.round ?? round) !== round) return undefined;
        return ended.handoff;
      }
      return undefined;
    },
    lastLoggedAttempt: (taskId) => session.taskLogAttempts(taskId).at(-1) ?? 0,
    runSettings: () => session.planState?.runSettings,
    plannedWith: () => session.plannedWithTrailer(),
    isApproved: (taskId) => session.isApproved(taskId),
    research: {
      started: (task) => session.research.started(task),
    },
    mayMergeUnasked: () => position.mayMergeUnasked(),
    actsForUser: () => session.supervisorActs,
    supervisorAwayUntil: () => session.supervisorAwayUntil,
    questionRead: (taskId) => session.questionRead(taskId),
    // The planner's command rules, at the read-only task's own working directory (ADR-0046).
    taskShell: (site) => deps.fsAdapter.taskShell?.(site),
    // The planner's web-read policy with a budget per attempt, never prompting (ADR-0046).
    taskWebFetcher: (task) => fetcher.forTask(task),
    // Beside the attempt's log, as a script's whole output is, and by the same rule: a swapped log store keeps the disk untouched (ADR-0050).
    ...(deps.openTaskLog ? {} : {
      keepPatch: (taskId: string, attempt: number, patch: Buffer) => {
        const location = session.taskLogLocation;
        return path.relative(location.baseDir, saveTaskPatch(location, taskId, attempt, patch)).split(path.sep).join('/');
      },
    }),
    recordHandoff: (sessionId, taskId, handoff) => taskLogs.note(sessionId, taskId, { type: 'handoff', handoff }),
    recordVerdict: (sessionId, taskId, reached, handoff) => taskLogs.note(sessionId, taskId, ...(handoff ? [{ type: 'handoff' as const, handoff }] : []), reached),
    taskLog: { attempts: (taskId) => session.taskLogAttempts(taskId), events: (taskId, attempt) => session.taskLog(taskId, attempt), patch: (taskId, attempt) => readTaskPatch(session.taskLogLocation, taskId, attempt) },
    sessionHeld: () => session.heldElsewhere(),
  });
  const usage = new PlannerUsageLedger(windows, () => aiService().plannerContextStatus?.(), listPrice);
  const escalationNotifier = new EscalationNotifier({
    command: () => deps.config.notifyCommand,
    run: deps.runNotifyCommand ?? runNotifyCommand,
    log: (message) => console.warn(`[EscalationNotifier] ${message}`),
  });
  const events = new SessionEventRelay({
    broadcast, onNotice: deps.onNotice, store, orchestrator, attempts: orchestrator.attemptReads, usage,
    ...(position.budget ? { spent: position.budget.turnSpent } : {}),
    awaitingApproval: (taskId) => runnerApprovals.waiting(taskId),
    waitsForApproval: (taskId): boolean => session.waitsForApproval(taskId),
    delegation: (taskId) => session.delegatedRow(taskId),
    escalations: (): Escalation[] => session.escalations(),
    escalationsSent: (list) => escalationNotifier.changed(list),
    nextGoal: () => session.nextGoal(),
    whatNext: () => session.whatNext(),
    limited: () => session.limited,
  });

  const approvalPolicy = new ApprovalPolicy({
    ...(deps.approvalAbove ? { above: deps.approvalAbove } : {}),
    autonomous: () => deps.config.autonomousMode,
    // Read per request, so a change of autonomy level or allowlist applies to the next call.
    mode: (kind) => effectiveApprovalMode(deps.config.approvalMode, deps.config.autonomousMode, kind),
    preApproved: () => plannerAllowlistOf(deps.config),
    // A planner request raised during a turn is that turn's: once the turn is
    // over nothing waits on the answer, and a card left open would swallow
    // the user's next message, so it is withdrawn however the turn ends.
    ask: (req, signal) => approvals.ask(req, { signal: withTurnEnd(signal, conversation?.liveTurnEnded) }),
    unattended: () => session.unattendedNote(),
    // The interactive path (`asked`) already broadcasts approval_request +
    // approval_settled; only the silent sources need a signal, or a
    // remembered/pre-approved/mode grant is invisible to every surface.
    onDecision: (req, granted, source) => {
      if (source === 'asked') return;
      broadcast({
        type: 'approval_decided',
        kind: req.kind,
        subject: req.subject,
        scope: approvalScopes(req).join(', '),
        detail: req.detail,
        granted,
        source,
      });
    },
  });
  deps.fsAdapter.setApproval?.(approvalPolicy);
  const outboundSecrets = () => [...configSecrets(deps.config), ...mcpServer.heldTokens(), ...(aiService().heldSecrets?.() ?? [])];
  deps.fsAdapter.setOutboundSecrets?.(outboundSecrets);
  // Read per call, so a settings change or the variable applies from the next read.
  const readLimit = new PlannerReadLimit({
    limit: () => plannerReadLimitOf(deps.settings().plannerReadLimit, process.env.ORDEWELL_PLANNER_READ_LIMIT),
    turn: () => conversation?.currentTurnId,
  });
  const webReads = new WebReadPolicy({
    approval: approvalPolicy,
    secrets: outboundSecrets,
    budget: () => deps.config.webReadBudget,
    turn: () => conversation?.currentTurnId,
    ...(deps.web?.resolveHost ? { resolveHost: deps.web.resolveHost } : {}),
  });
  // Every planner's web reads, carried here or natively, and every read-only
  // task's, are decided by the one policy, which asks through the same channel
  // as paths and commands. A task's decisions go to its attempt's log, never
  // to this channel (ADR-0046). The response cache and search backends are
  // process-wide, so parallel sessions, their subagents and their tasks share
  // bytes and the search cooldown. The backend is chosen at each search, from
  // the user's setting and the planner then in use (ADR-0027).
  const fetcher = new HttpWebFetcher({
    policy: webReads,
    cache: deps.web?.cache ?? sharedWebResponseCache,
    searchProvider: deps.web?.searchProvider ?? (() => sharedSearchBackends.providerFor(deps.config, process.env)),
    ...(deps.web?.transport ? { fetchImpl: deps.web.transport } : {}),
    ...(deps.web?.resolveHost ? { resolveHost: deps.web.resolveHost } : {}),
  });

  // The session's own runner list stands over the host's default wherever
  // what it may assign is read, and its child plans read it as their root's
  // (ADR-0086). Read through a holder: the Session is built below.
  const built: { session?: Session } = {};
  const settings = (): SessionRuntimeSettings => {
    const own = built.session?.enabledRunnerList();
    const host = deps.settings();
    return own ? { ...host, enabledRunners: own } : host;
  };
  const catalog = new SessionCatalog({
    config: deps.config,
    autonomous: () => position.autonomous(deps.config.autonomousMode),
    held: () => position.heldLimits(),
    registry: deps.registry,
    modelResolver: deps.modelResolver,
    settings,
    // Read through the Session, which holds the plan; the catalog is built first.
    planRunners: (): RunnerId[] => session.planState?.runners ?? [],
    // Read at each call, so an agent the runner list finds signed in again is offered again (ADR-0052).
    withheld: (runner) => (recordedRunnerAuth(runner, deps.workspaceRoot())?.state === 'signed-out' ? 'signed out' : undefined),
    liveRunner: (taskId) => orchestrator.attemptReads.liveAttempt(taskId) !== undefined,
  });

  const session: Session = new Session({
    config: deps.config,
    catalog,
    workspace: deps.workspaceRoot(),
    fsAdapter: deps.fsAdapter,
    broadcast,
    turnRecord,
    notifications: deps.notifications,
    onNotice: deps.onNotice,
    onDeletedElsewhere: deps.onDeletedElsewhere,
    ...(deps.signIn ? { signIn: { ...deps.signIn, manifests: deps.registry } } : {}),
    choicesMade: deps.choicesMade,
    modelResolver: deps.modelResolver,
    settings,
    hostSessionId: position.sessionId(deps.sessionId),
    backend,
    planner: deps.planner ?? new Planner(deps.config, aiService),
    store,
    orchestrator,
    runs: orchestrator.runs,
    events,
    escalationNotifier,
    usage,
    windows,
    approvals,
    runnerApprovals,
    approvalPolicy,
    taskLogs,
    fetcher,
    readLimit,
    skillsService: deps.skillsService ?? new SkillsService(deps.workspaceRoot()),
    position,
    conversation: (host) => (conversation = new PlannerConversation(host, {
      heldSecrets: () => [...namedConfigSecrets(deps.config), ...outboundSecrets().map((value) => ({ value }))],
    })),
    runnerConfig: () => deps.settings().taskRunnerConfig,
    delegationOffered: deps.delegationOffered ?? delegationOffered(),
    onDelegationTold: deps.onDelegationTold,
    childPlans,
    childSession: (spec) => createSession(childSessionDeps({ ...deps, approvalAbove: approvalPolicy, ...(execution ? { execution } : {}), settings }, spec)),
  });
  built.session = session;
  return session;
}

/** A root's tree log: a file in its state directory (ADR-0058 S3). */
function treeLog(rootSessionId: string, stateRoot: string): EventStore {
  ensureStateDirIgnored(stateRoot);
  return jsonlEventStore(treeEventLogFile(rootSessionId, stateRoot));
}

/** The planner allowlist in force: the built-in reads unless turned off, then the user's entries. */
function plannerAllowlistOf(config: IConfig): string[] {
  return [...(config.approvalDefaults ? DEFAULT_PLANNER_ALLOWLIST : []), ...config.approvalPreApproved];
}

/** Every credential the config holds, read afresh so a key set mid-session is covered. */
function configSecrets(config: IConfig): string[] {
  return [
    config.apiKey, config.openAiApiKey, config.openrouterKey, config.geminiKey, config.openaiCompatibleApiKey,
    ...PROVIDER_PRIORITY.map((provider) => config.getProviderApiKey(provider)),
    process.env[WEB_SEARCH_KEY_ENV] ?? '',
  ];
}

/** The vendor keys the config holds, by the variable each is handed over as: what a summary names in a key's place. */
function namedConfigSecrets(config: IConfig): HeldValue[] {
  return PROVIDER_PRIORITY.map((provider) => ({ name: VENDORS[provider].apiKeyEnvVar, value: config.getProviderApiKey(provider) }));
}

/** What {@link createSession} hands a Session: every collaborator, already built and wired. */
export interface SessionParts {
  config: IConfig;
  catalog: SessionCatalog;
  workspace: string;
  fsAdapter: IFileSystem;
  broadcast: SessionBroadcaster;
  notifications: INotification;
  onNotice?: (notice: SessionNotice) => void;
  onDeletedElsewhere?: () => void;
  signIn?: SessionSignIn & Pick<RunnerSignInCheck, 'manifests'>;
  choicesMade?: () => boolean;
  modelResolver: ModelResolver;
  settings: () => SessionRuntimeSettings;
  hostSessionId?: string;
  backend: PlannerBackend;
  planner: SessionPlanner;
  store: PlanStore;
  orchestrator: TaskOrchestrator;
  /** The orchestrator's own: Session reads the run and acts on it there, Merge all aside. */
  runs: IsolationRunController;
  events: SessionEventRelay;
  /** What the open planner turn has shown, which the Session's `broadcast` feeds. */
  turnRecord: OpenTurnRecord;
  /** Told by the Session when a plan changes hands; what it sees comes from the relay. */
  escalationNotifier: Pick<EscalationNotifier, 'hush' | 'baseline' | 'announce'>;
  usage: PlannerUsageLedger;
  /** The windows every stream of the session reports, saved with the plan. */
  windows: SessionWindows;
  approvals: PendingApprovals;
  /** Decides what a runner's request at Act waits for, and how long (ADR-0029). */
  runnerApprovals: Pick<RunnerApprovals, 'shapeOf' | 'delegationChanged'>;
  approvalPolicy: ApprovalPolicy;
  /** Where the Session writes what it made of a task's event into that attempt's log. */
  taskLogs: Pick<TaskLogRecorder, 'note' | 'leave'>;
  fetcher: IWebFetcher;
  /** The planner's own reads per turn (ADR-0068): handed to its backend, and charged here for `run_command`. */
  readLimit: PlannerReadLimit;
  skillsService: Pick<SkillsService, 'findSkill' | 'listSkills' | 'searchedDirs' | 'forRoot'>;
  /** Its place in its tree, which it binds once its own state exists: what it saves and leases through, and everything a node is at its depth. */
  position: NodePosition;
  /** The conversation's host is the Session itself, so only the Session can make it. */
  conversation: (host: PlannerConversationHost) => PlannerConversation;
  runnerConfig: () => TaskRunnerConfig | undefined;
  delegationOffered: boolean;
  onDelegationTold: (() => void) | undefined;
  childPlans: Pick<ChildPlanRunner, 'stopEvery' | 'leaveEvery' | 'activeCount' | 'progressOf' | 'liveIn'>;
  childSession: (spec: ChildSpec) => Session;
}

/**
 * The per-session execution stack — the lifecycle owner. Owns plan
 * generation, execution, mutation and persistence; built by
 * {@link createSession}, which wires its collaborators. The orchestrator's
 * observer is subscribed once for the session's lifetime (not per-operation),
 * which kills the double-subscribe class of bug. Persistence is an internal
 * seam: every save routes through {@link SessionSaves}.
 *
 * What surfaces see is produced by the {@link SessionEventRelay}: the
 * {@link SessionMessage} plan-lifecycle events. Catalog/config messages
 * (setModels, setRunnerList, …) stay on the host; Session never emits them.
 */
export class Session {
  readonly research = new ResearchTasks({
    plan: () => this.plan,
    owe: (id, to) => { this.store.update(id, { reportTo: to, researchOrigin: to }); },
  });

  private readonly backend: PlannerBackend;
  /** The planner conversations opened so far, each a fresh model context. */
  private openings = 0;
  private readonly usage: PlannerUsageLedger;
  private readonly windows: SessionWindows;
  private readonly events: SessionEventRelay;
  private readonly turnRecord: OpenTurnRecord;
  private readonly escalationNotifier: SessionParts['escalationNotifier'];
  private readonly planner: SessionPlanner;
  private readonly orchestrator: TaskOrchestrator;
  private readonly runs: IsolationRunController;
  private readonly store: PlanStore;
  private readonly config: IConfig;
  private readonly catalog: SessionCatalog;
  private plan: LegacyPlanState | null = null;
  private trace: ReturnType<typeof traceRun>;
  private parentTask?: import('../telemetry/protobuf').Ref;
  private goal = '';
  /** The code root: what its planner and runners read and git works in. See {@link stateRoot} for Ordewell's own files. */
  private workspace: string;
  private readonly broadcast: SessionBroadcaster;
  /**
   * The handoff the surfaces hold, folded from what this Session sent them as
   * they fold it, for one that joins late: the run record's own would also
   * show a handoff after a stop, which hands nothing over, and miss what the
   * supervisor has first.
   */
  private sentHandoff: IsolationHandoff | null = null;
  /** The effect allowlist rules already warned about as ignored, so each is said once, not on every script. */
  private readonly ignoredEffectRules = new Set<string>();
  /** The run was forgotten and no surface has been told yet; see {@link announceClosed}. */
  private closedUnannounced = false;
  /** The run, and what of its landed work no branch of the user's held, when it was last looked for there. */
  private landedLookedAt: string | null = null;
  private readonly notifications: INotification;
  private readonly onNotice?: (notice: SessionNotice) => void;
  private readonly onDeletedElsewhere?: () => void;
  private readonly signIn?: SessionSignIn & Pick<RunnerSignInCheck, 'manifests'>;
  private readonly modelResolver: ModelResolver;
  private readonly fsAdapter: IFileSystem;
  private readonly approvals: PendingApprovals;
  private readonly runnerApprovals: SessionParts['runnerApprovals'];
  /** What the user, and the planner for research, approved to run; kept by {@link ApprovalRecord}, saved on the plan. */
  private readonly record: ApprovalRecord;
  /** Approval was withdrawn and no plan broadcast has carried it to the surfaces yet; see {@link withdrawalOwed}. */
  private withdrawalUnannounced = false;
  private readonly approvalPolicy: ApprovalPolicy;
  private readonly taskLogs: SessionParts['taskLogs'];
  private readonly fetcher: IWebFetcher;
  private readonly readLimit: PlannerReadLimit;
  private readonly settingsFn: () => SessionRuntimeSettings;
  /**
   * This session's copy of the user's run settings (ADR-0030), seeded when it
   * opens. Another session's change writes the file but does not move this one.
   */
  private runSettingsValue: GlobalRunSettings;
  /**
   * This session's own planner choice (ADR-0085), which its host seeds as it
   * opens and changes only through {@link choosePlanner}; undefined until
   * then, while the host's default stands in. Saved with the plan.
   */
  private plannerValue: SessionPlannerChoice | undefined;
  /**
   * This session's own enabled-runner list (ADR-0086), which its host seeds
   * and changes only through {@link chooseRunners}; undefined while the host's
   * default stands in. Saved with the plan.
   */
  private runnerListValue: RunnerId[] | undefined;
  private readonly save: SaveSession;
  /** One live host per session (ADR-0049): no save, and no run, without it. */
  private readonly lease: SessionLease;
  /** What this planner was told of a plan below spending ahead of its work (ADR-0057 R4). */
  private readonly spendWatch = new SpendWatch();
  /** Where the user who spoke last is, so the planner names the controls they have (ADR-0030). */
  private readonly userSurface = new UserSurface(() => this.lease.host?.());
  private readonly saves: SessionSaves;
  /** The orchestrator's run controls, each saved before what it changed is announced. */
  private readonly controls: RunControls;
  /** A whole-plan start opening; a second Execute joins it rather than resetting the run under it. */
  private runOpening: Promise<void> | null = null;
  private unsubObserver: (() => void) | null;
  /** What this node may do, as its position holds it: given from above, or the root's settings (ADR-0056 M1). */
  private readonly authority: NodeAuthority;
  private readonly runnerConfig: () => TaskRunnerConfig | undefined;
  private readonly delegationOffered: boolean;
  private readonly childPlans: SessionParts['childPlans'];
  private readonly childSession: SessionParts['childSession'];
  /** Where this node sits in its tree, chosen once by {@link createSession}: its funding, seat and reading are held there. */
  private readonly position: NodePosition;
  /** What binds this node from the plans above it, and what its planner was told of that; undefined at the root. */
  private readonly above: BoundFromAbove | undefined;
  /** The lines this plan's landings owe its running tasks (ADR-0057 R6). */
  private readonly scopeLines = new ScopeLines({
    running: () => this.store.planTasks.filter((task) => task.type === 'delegated' && task.scope && (task.status === 'in_progress' || task.status === 'awaiting_user')),
    changedPaths: (taskId) => this.changedPaths(taskId),
    send: (taskId, line) => this.orchestrator.addressTask(taskId, line),
  });
  /** What the root's planner is told of other sessions' runs in its repositories (ADR-0057 R7). */
  private readonly sessionOverlap = new SessionOverlap({ exec: defaultExecFile, resolvePath: () => augmentedPath() });
  private readonly hostSessionId?: string;
  private currentSessionId: string;
  private readonly skillsService: Pick<SkillsService, 'findSkill' | 'listSkills' | 'searchedDirs' | 'forRoot'>;
  private readonly conversation: PlannerConversation;
  private readonly turns: PlanTurns;
  /** Planner-turn admission: the probe's wait, a child's wait for a place, and the turn's lease. */
  private readonly gate: TurnGate;
  /** Destroyed: a turn that waited for the planner to be found must not open on it. */
  private closed = false;
  /** Destroyed and let go of its lease for good: whatever settles later neither saves nor holds the session. */
  private leaseReleased = false;
  /** Settles once a destroyed Session's lease has gone. */
  private departed: Promise<void> = Promise.resolve();
  /** The conversation's opening, from admission until its turn settles; see {@link behindOpening}. */
  private opening: PendingOpening | null = null;
  /** The opening turn nobody watches, whose requests ask nobody (ADR-0083). */
  private unattendedTurn: string | undefined;
  /** The goal that opening sent, until a person's own message: a turn that sends it again at a usage limit's reset is as unattended. */
  private unattendedGoal = false;
  /** Who is told when the planner queue changes (ADR-0084 M8). */
  private readonly queueListeners = new Set<() => void>();
  /** The turn in flight sends {@link unattendedGoal} again. */
  private resendingUnattended = false;
  private readonly editor: PlanEditor;
  private readonly commands: ExecutionCommands;
  private readonly supervision: RunSupervision;
  /** The open planner turn's, or the last one's once it settled; see {@link openTurn}. */
  private turnEffects = new TurnEffects();
  private unlistenApprovals: (() => void) | null;
  /** The one check of a planner's change to the plan; an Act supervisor's edits meet its guard. */
  private readonly planChanges = new PlanChangeCheck({ ...this.changeScope(() => this.guardedEditor()), child: () => this.position.heldAuthority() });
  private readonly plannerTools: PlannerToolHandler = plannerToolHandler({
    skills: () => this.workspaceSkills().listSkills(),
    rules: () => this.ownRules(),
    turnId: () => this.conversation.currentTurnId,
    recordSkillLoad: (skill) => this.conversation.recordPlannerSkill(skill),
    liveCatalog: (runners) => this.liveCatalog(runners),
    checkPlan: async (tasks) => {
      // Discovered first: a model is resolved against what the runner was found to offer.
      await this.liveCatalog();
      return this.planChanges.check({ kind: 'plan', tasks }, 'submit');
    },
    planRefused: (turn) => this.conversation.toolWakeUpRefusal(turn, 'plan'),
    submitPlan: (tasks, turn) => this.submitPlanFromTool(tasks, turn),
    unread: () => this.position.answersToParent,
    firstInAnswer: (text) => this.conversation.firstInAnswer(text),
    editPlan: (ops, turn) => this.editPlanFromTool(ops, turn),
    record: (change, turn) => this.conversation.recordFromTool(change, turn),
    decisionRecord: () => this.planState?.decisionRecord ?? [],
    tasks: () => this.store.planTasks,
    numbers: () => this.store.numbers,
    landed: () => this.landedFates(),
    read: (signature, answer) => this.conversation.read(signature, answer),
    liveOutput: (taskId, opts) => this.orchestrator.attemptReads.liveTail(taskId, opts),
    lastAttempt: (taskId) => lastAttemptDigest(this.taskLogLocation, taskId),
    taskLogAttempts: (taskId) => this.taskLogAttempts(taskId),
    taskLog: (taskId, attempt) => this.taskLog(taskId, attempt),
    readHandoff: (args) => this.reading.read(args),
    checkpointQuestion: (taskId) => this.questionAsked(taskId),
    waitAsked: (taskId) => this.waitAsked(taskId),
    questionsSaid: (asked) => this.turns.shown.answered(asked),
    below: () => this.reading.subtree(),
    post: (args) => this.reading.post(args),
    taskDiff: (taskId, options) => {
      // A read-only task lands nothing and its worktree is gone: the patch it saved is what it changed (ADR-0050).
      const task = this.store.get(taskId);
      const patch = savedPatchOf(task?.handoff);
      if (patch) return Promise.resolve(readSavedPatch(readTaskPatch(this.taskLogLocation, taskId, patch.attempt), patch, options));
      return task ? this.runs.shownDiff(task, options) : this.runs.taskDiff(taskId, options);
    },
    runCommand: (command, signal, opts, caller) => this.ownCommand(command, signal, opts, caller),
    fetchUrl: (url) => this.fetcher.fetch(url),
    webSearch: async (query) => this.fetcher.search?.(query),
    // The turn an MCP client opened runs nothing (ADR-0083 S3), whatever the settings, and waits on no card nobody sees.
    execute: async (command, signal) => (this.inUnattendedTurn()
      ? { ok: false, outcome: 'refused', message: NOTHING_RUNS_UNATTENDED }
      : this.commands.run(command, this.turnActor(), signal)),
  });

  constructor(parts: SessionParts) {
    this.config = parts.config;
    this.catalog = parts.catalog;
    this.workspace = parts.workspace;
    this.fsAdapter = parts.fsAdapter;
    this.broadcast = (msg) => {
      if (msg.type === 'isolation_handoff' || msg.type === 'isolation_merge' || msg.type === 'run_closed') {
        this.sentHandoff = reduceRun({ ...EMPTY_RUN, handoff: this.sentHandoff }, msg).handoff;
      }
      parts.broadcast(msg);
    };
    this.notifications = parts.notifications;
    this.onNotice = parts.onNotice;
    this.onDeletedElsewhere = parts.onDeletedElsewhere;
    this.signIn = parts.signIn;
    // A planner shell without an OS sandbox is said once, here, rather than in every command's output (ADR-0011 B5).
    this.fsAdapter.setNotice?.((message) => this.notice('warn', message));
    // The planner's sealed header is said once per context: per conversation opened, and again once compacted (ADR-0046).
    this.fsAdapter.setPlannerContext?.(() => `${this.openings}.${this.backend.current().compactions?.() ?? 0}`);
    this.modelResolver = parts.modelResolver;
    this.authority = parts.position.authority(() => this.rootSettings());
    this.runnerConfig = parts.runnerConfig;
    this.delegationOffered = parts.delegationOffered;
    this.childPlans = parts.childPlans;
    this.childSession = parts.childSession;
    this.position = parts.position;
    this.position.bind(this.nodeHost());
    this.settingsFn = parts.settings;
    this.runSettingsValue = { ...RUN_SETTINGS_DEFAULTS, ...(parts.settings().run ?? {}) };
    this.hostSessionId = parts.hostSessionId;
    this.currentSessionId = parts.hostSessionId ?? mintSessionId();
    this.backend = parts.backend;
    this.planner = parts.planner;
    this.store = parts.store;
    this.record = new ApprovalRecord({
      plan: () => this.plan,
      store: this.store,
      runnerModes: (runner) => this.catalog.edit().runnerModes?.[runner],
      onWithdrawn: (taskIds) => {
        // What the task would run now is not what was approved, so waiting on that is another wait (ADR-0053).
        for (const id of taskIds) this.store.endWait(id);
        this.withdrawalOwed();
      },
    });
    this.store.onTree = (ids) => this.record.reconcile(ids);
    this.orchestrator = parts.orchestrator;
    this.runs = parts.runs;
    this.events = parts.events;
    this.turnRecord = parts.turnRecord;
    this.escalationNotifier = parts.escalationNotifier;
    this.usage = parts.usage;
    this.windows = parts.windows;
    this.approvals = parts.approvals;
    this.runnerApprovals = parts.runnerApprovals;
    this.approvalPolicy = parts.approvalPolicy;
    this.taskLogs = parts.taskLogs;
    this.fetcher = parts.fetcher;
    this.readLimit = parts.readLimit;
    this.skillsService = parts.skillsService;
    this.save = parts.position.save;
    this.lease = parts.position.lease((held) => this.leaseLost(held), () => this.runIsLive);
    this.saves = new SessionSaves({
      plan: () => (this.leaseReleased ? null : this.plan),
      write: (plan) => this.write(plan),
      heldElsewhere: () => this.heldElsewhere(),
      store: this.store,
      status: this.events,
      notice: (message) => this.notice('error', message),
      publishRun: () => this.lease.publish(),
    });
    this.controls = this.saves.controls(this.orchestrator);

    this.above = !this.position.answersToParent ? undefined : new BoundFromAbove({
      board: () => this.reading.above(),
      given: () => this.position.taskAbove(),
      goal: () => this.goal,
      goalTold: (goal) => {
        this.goal = goal;
        this.saves.after();
      },
      handoffs: () => this.position.handoffsAbove(),
      tasks: () => this.store.planTasks,
    }, this.position.brief?.scope, () => this.backend.current().compactions?.() ?? 0);
    this.conversation = parts.conversation({
      plan: () => this.plan,
      goal: () => this.goal,
      aiService: () => this.backend.current(),
      onProgress: (p) => this.events.progress(p),
      opening: (runners) => this.conversationOpening(runners),
      catalog: () => this.catalog.current(),
      subplanner: () => this.position.answersToParent,
      above: () => this.above,
      recordChanged: () => this.reading.holdUserWords(),
      assignmentScope: () => this.catalog.scope(),
      autorun: () => this.userRunSettings().autorun,
      surfaceFacts: () => {
        const facts = this.surfaceSettings();
        return facts ? surfaceSettingsBlock(facts) : null;
      },
      landed: () => ({ fates: this.landedFates(), into: this.position.mergeTarget() }),
      lookAtLanded: () => this.lookAtLanded(),
      delegationSetting: () => this.delegationSetting(),
      delegationTold: parts.onDelegationTold,
      rules: () => this.ownRules().map(({ name }) => name),
      tasks: () => this.store.planTasks,
      numbers: () => this.store.numbers,
      // Before plan approval, only research has start rules to explain (ADR-0037 R4).
      startWaits: (task) => (this.record.planApproved || task.research ? this.orchestrator.startWaits(task) : []),
      roomWait: (taskId) => this.orchestrator.roomWait(taskId),
      liveOutput: (taskId, opts) => this.orchestrator.attemptReads.liveTail(taskId, opts),
      isExecuting: () => this.isExecuting,
      changeRefusal: () => this.position.changeRefusal(),
      mutate: (op, notify) => this.mutatePlan(op, notify),
      broadcast: (msg) => this.broadcast(msg),
      broadcastPlan: (turnId) => this.announcePlan(turnId),
      updatesSent: (updates) => this.turns.updatesSent(updates),
      overlapLine: (fresh) => this.overlapLine(fresh),
      turnLanded: (turnId, settled) => this.turnRecord.landed(turnId, settled),
      planChanges: this.planChanges,
      notice: (level, message) => this.notice(level, message),
      adoptTasks: (tasks, how, numbers) => this.adoptPlannerTasks(tasks, how, numbers),
      capturePrd: (text) => this.capturePrd(text),
      // Where the user's files are kept, so a planner turn hands each to the planner in place.
      attachmentPlace: () => this.attachmentPlace,
      // A prompt raised by a turn nobody is waiting on has no one left to
      // serve; denying it at once unblocks the research loop, which otherwise
      // sat out the approval's five-minute timeout before seeing the stop.
      turnAborted: () => this.approvals.clear(isPlannerApproval),
      // A planner switch or settings change made while no turn ran is made
      // before the next one takes the backend, and one made during a turn as
      // soon as it is over. The turn holds its lease by now: the gate admitted it.
      turnClaiming: () => { this.backend.settle(); },
      // After the turn has announced its end, so the next one never starts
      // ahead of it on a surface.
      turnReleased: () => {
        this.gate.released();
        this.backend.settle();
        queueMicrotask(() => this.turns.pump());
        this.position.changed();
      },
      turnDropped: () => {
        this.gate.released();
        this.position.changed();
      },
      usageLimit: (said, answered) => {
        const limit = this.turns.usageLimit(said, answered);
        const runner = runnerForProvider(this.config.aiProvider);
        if (this.position.turnsPlaced && limit.resendAt && runner) this.orchestrator.plannerLimited(runner, limit.resendAt);
        return limit;
      },
      contextPaused: (details, committed) => this.turns.contextPaused(details, committed),
    });

    this.gate = new TurnGate({
      // A turn at the person's limit waits for them as one waits for a place, and is let through the same way (ADR-0056 M5).
      reserve: () => (this.funds.paused() ? { refused: WAITS_AT_THE_LIMIT } : this.orchestrator.reserveTurn()),
      placed: () => this.position.turnsPlaced,
      plannerAnswered: () => installedPlannerAnswered() || parts.choicesMade?.() === true,
      plannerDetected: installedPlannerDetected,
      detecting: (waiting) => this.broadcast({ type: 'planner_detection', waiting }),
      refuseHeld: () => this.refuseHeld(),
      assertReady: () => this.assertPlannerReady(),
      signedOutPlanner: () => this.signedOutPlanner(),
      askSignIn: (runner) => this.askSignIn(runner),
      queuedTurnRunning: () => this.turns.turnRunning,
      conversationBusy: () => this.conversation.isTurnInFlight,
      parked: () => {
        if (this.position.turnsPlaced) this.backend.current().restart?.();
      },
      pump: () => this.turns.pump(),
    });

    this.turns = new PlanTurns({
      // A planner turn's start and end move no task, yet a wake-up's reply waiting on the user comes and goes with them.
      turnStarting: (inputs) => {
        this.turns.shown.turnStarts(inputs.flatMap((t) => t.stood ?? []));
        this.saves.after();
        this.events.waitsMayHaveChanged(this.plan);
      },
      waitsNow: () => this.waitsNow(),
      plan: () => (this.closed ? null : this.plan),
      conversationBusy: () => this.conversation.isTurnInFlight,
      mayWake: () => this.supervision.mayWake(),
      mayReport: () => this.supervision.mayReport(),
      // A subplanner's limit is its parent's to answer, as its failed turns are (ADR-0056 M8).
      actsForUser: () => this.supervision.level === 'act' && !this.position.answersToParent,
      stoppedByUser: (tasks) => this.supervision.stoppedByUser(tasks),
      // Every change to the waiting inputs is saved or announced, or ends a turn: each may be what a run's conclusion waited on (ADR-0029).
      persist: () => {
        this.saves.after();
        this.supervision.settle();
      },
      announce: () => {
        this.saves.after();
        this.announcePlan();
        // A resend the user cancelled leaves its question to them, and no task moved to say so.
        this.events.waitsMayHaveChanged(this.plan);
        this.supervision.settle();
      },
      queueChanged: () => { for (const listener of this.queueListeners) listener(); },
      interrupt: () => { this.conversation.stopTurn('force_send'); },
      holdStarts: () => this.orchestrator.holdStarts(),
      tryAdmit: (request) => this.gate.tryAdmit(request),
      turnSettled: () => {
        this.gate.settled();
        this.events.waitsMayHaveChanged(this.plan);
        this.supervision.settle();
        this.supervision.turnEnded();
      },
      // A start queued behind its dependencies waited for the turn too, with or without a run.
      resumeStarts: async () => {
        if (this.orchestrator.isRunning || this.orchestrator.startsPending) await this.saves.control(() => this.orchestrator.tick());
      },
      run: async (prompt, { taken, signal }) => {
        const reply = (turnSignal: AbortSignal | undefined, wakeUp?: WakeUpTurn) => this.conversation.reply(prompt, {
          signal: turnSignal, onCommit: taken, wakeUps: prompt.wakeUps, asides: prompt.asides, forced: prompt.forced, queued: prompt.queued, ...(wakeUp ? { wakeUp } : {}), ...(prompt.recovery ? { recovery: prompt.recovery } : {}),
        });
        // Wake-ups that ride with a user's message are context for the user's turn, which answers them, a failed one's retry included.
        const carries = prompt.wakeUps.length > (prompt.asides?.length ?? 0);
        // Nobody has spoken since start_plan: what this turn sends is its goal again, which runs nothing (ADR-0083 S3).
        const unattended = prompt.source === 'user' && this.unattendedGoal;
        this.resendingUnattended = unattended;
        let turn: { landed: LegacyPlanState; effects: TurnEffects };
        try {
          turn = await this.openTurn(() => (prompt.source === 'supervisor'
            ? this.supervision.wakeUp(reply, signal, prompt.authority)
            : carries ? this.supervision.carry(reply(signal)) : reply(signal)));
        } finally {
          this.resendingUnattended = false;
        }
        const { landed, effects } = turn;
        // Below the root every turn starts what it planned, a wake-up's too: nobody else would. It left what failed as it stands, or retried it: a start of the rest is no word on that, whatever opened the turn.
        if (this.position.answersToParent) {
          if (!this.position.reported) this.autorunSubmitted(effects, new Set(this.failedTasks().keys()));
        // A report turn for a task the user's turn started acts as their turns do, autorun included (ADR-0037, R3).
        } else if (!unattended && (prompt.source !== 'supervisor' || prompt.authority === 'user')) this.autorunSubmitted(effects);
        return landed;
      },
      notice: (message) => this.notice('error', message),
      wakeUpsRefused: (err) => this.supervision.wakeUpsRefused(err),
      plannerRunner: () => runnerForProvider(this.config.aiProvider),
      plannerName: () => PROVIDER_LABEL[this.config.aiProvider] ?? 'Planner',
    });

    this.supervision = new RunSupervision({
      plan: () => this.plan,
      wakeUpsParked: () => this.turns.parked,
      subplanner: () => this.position.answersToParent,
      askedAt: () => this.position.askedAt,
      userSettings: () => this.userRunSettings(),
      tasks: () => this.store.planTasks,
      startWaits: () => this.orchestrator.planStartWaits(),
      workStopped: () => this.funds.workStopped() !== null,
      paused: () => this.funds.paused(),
      spending: () => this.spending(),
      plannerCache: () => ({ ttlMs: this.backend.current().promptCacheTtlMs?.(), seenTtlMs: this.backend.current().promptCacheSeenMs?.(), requestAt: this.conversation.lastRequestAt }),
      checkpointQuestion: (taskId) => this.questionAsked(taskId),
      waitAsked: (taskId) => this.waitAsked(taskId)?.asked,
      latestAttempt: (task) => this.orchestrator.attemptReads.latestAttempt(task),
      landedWork: () => (this.runMergeView() ? 'pending' : this.runs.mergedRun ? 'merged' : null),
      landingError: (taskId) => this.runs.landingErrorOf(taskId),
      recentOutput: (taskId) => this.lastSaid(taskId),
      reportTail: (taskId) => this.reportTail(taskId),
      reported: (taskId, to) => {
        this.store.update(taskId, { reportTo: undefined });
        if (!to.research) this.commands.scriptEnded(taskId, to);
      },
      reportOwed: (taskId, to) => { this.store.update(taskId, { reportTo: to }); },
      checksOf: (task) => this.store.checksOf(task),
      systemNote: (text) => this.systemNote(text),
      supervisorNote: (text) => this.supervisorNote(text),
      changed: () => {
        this.mutatePlan(() => true);
        // A pause of the wake-up guard begins or ends with no task moving, and decides whose a question is.
        this.events.waitsMayHaveChanged(this.plan);
      },
      save: () => this.saves.after(),
      resendHandoff: () => {
        const handoff = this.owedHandoff();
        if (handoff) this.broadcast({ type: 'isolation_handoff', ...handoff });
      },
      // An end that stands only because the planner cannot go on is not the moment: it may be waiting for the person.
      runConcluded: (held) => {
        this.events.runConcluded(held === undefined && this.feedbackDue(), held);
        // The end standing moves no task, and is what going on waited for.
        if (this.whatNext()) this.events.waitsMayHaveChanged(this.plan);
      },
      landedPaths: (taskId) => this.runs.changedPaths(taskId),
      nodes: () => this.funds.tree?.openingsOf(this.funds.path) ?? [this.funds.path],
      // Async so a failed save rejects, as a turn's failure does: the input already waits on the plan, and a Stop that took must not throw.
      deliver: async (digest, report, idle, tasks, asks, shows, reminds) => this.turns.enqueue({ source: 'supervisor', text: digest, ...(report ? { report } : {}), ...(idle ? { idle } : {}), ...(tasks ? { tasks } : {}), ...(asks ? { asks } : {}), ...(shows ? { shows } : {}), ...(reminds ? { reminds } : {}), ...(this.funds.workStopped() && !asks && !report ? { rides: true } : {}) }),
      pauseEnded: () => this.orchestrator.restartQuestionTime((taskId) => this.supervision.gatheredToTell(taskId)),
      pump: () => this.turns.pump(),
      restartPlanner: () => this.backend.current().restart?.(),
      abandonTurn: () => this.conversation.abandonHungTurn(),
      notice: (level, message) => this.notice(level, message),
      tellPaused: (until, waits) => this.position.tellPaused(until, waits),
      notify: (id, reason) => this.escalationNotifier.announce({ id, kind: 'supervisor-paused', reason }),
    });
    this.unlistenApprovals = this.approvals.listen(({ id, request }) => {
      if (isRunnerApproval(request) && request.taskId) {
        // Denied by the time this hears of it, below the root (ADR-0056 M8).
        this.supervision.observe({ kind: this.position.mayAskAPerson ? 'waiting_approval' : 'approval_denied', taskId: request.taskId, detail: requestWords(request), asked: id });
      }
    });

    this.editor = new PlanEditor({
      store: this.store,
      plan: () => this.plan,
      catalog: this.catalog,
      mutate: (op, notify) => this.mutatePlan(() => {
        if (!op()) return false;
        // Inside the mutation: a report it sends is saved as sent with it.
        this.supervision.planEdited();
        return true;
      }, notify),
      scheduler: this.orchestrator,
      runs: this.runs,
      broadcast: (msg) => this.broadcast(msg),
      taskSkills: () => this.workspaceSkills(),
      notice: (level, message) => this.notice(level, message),
      approve: (taskIds) => this.record.approve(taskIds),
      plannedWith: () => this.plannedWithTrailer(),
    });

    this.commands = new ExecutionCommands({
      orchestrator: this.orchestrator,
      attempts: this.orchestrator.attemptReads,
      controls: this.controls,
      approvals: this.record,
      host: this.executionHost(),
      // A Guarded start asks on the card the planner's other requests use.
      consent: { request: (request) => this.approvals.ask(request) },
      guards: [this.supervision.guard],
      runPlanGuard: this.supervision.runPlanGuard,
      authority: this.authority,
      // Read per request, like the planner allowlist, so an edited rule applies to the next script (ADR-0035).
      effects: (body) => {
        const rules = this.effectRules();
        for (const { rule, warning } of rules.ignored) {
          if (this.ignoredEffectRules.has(rule)) continue;
          this.ignoredEffectRules.add(rule);
          this.notice('warn', warning);
        }
        return effectRuleFor(rules, body);
      },
      holds: (task) => exclusionHold(this.effectRules(), task),
    });

    this.unsubObserver = this.orchestrator.subscribe(this.observer());
  }

  /**
   * The command seam (ADR-0029): an execution action asked for by `actor`,
   * checked, consented to and recorded in one place. The planner's execution
   * tools come here; see {@link ExecutionCommands}.
   */
  async execute(command: ExecutionCommand, actor: ExecutionActor): Promise<CommandOutcome> {
    return this.commands.run(command, actor);
  }

  /** What will not move without a person, derived afresh from the plan, the run and the pending approvals (ADR-0053). */
  escalations(): Escalation[] {
    return this.orchestrator.judgingOnce(() => this.judgedEscalations());
  }

  private judgedEscalations(): Escalation[] {
    if (!this.plan) return [];
    const { scheduled, resumable, advancesOnItsOwn } = this.orchestrator.activity;
    const carried = this.orchestrator.carriedTasks();
    const answers = this.supervision.standing();
    const own = escalations({
      tasks: this.store.planTasks,
      waits: this.orchestrator.planStartWaits(),
      approvals: this.approvals.outstanding(),
      attempt: (task) => this.orchestrator.attemptReads.latestAttempt(task),
      live: (taskId) => this.orchestrator.attemptReads.liveAttempt(taskId) !== undefined,
      checkpoint: (taskId) => this.questionAsked(taskId),
      plannerAnswers: (taskId) => answers.running && answers.level === 'act' && this.questionWithPlanner(taskId),
      withPlanner: (taskId) => this.supervisorActs && this.turns.wokenFor(taskId) && !this.supervision.gathered(taskId),
      turnFailure: (taskId) => this.orchestrator.attemptReads.liveAttempt(taskId)?.turnFailure,
      question: (taskId) => this.questionNow(taskId),
      waitsForApproval: (taskId) => this.record.waitsForApproval(taskId),
      // The root planner's alone, as the seam holds them: a child's script is held as it is written (ADR-0056 M9).
      exclusion: (task) => (this.authority.depth === 0 ? heldByExclusion(this.effectRules(), task) : undefined),
      startQueued: (taskId) => this.orchestrator.startQueuedFor(taskId),
      resolvable: (taskId) => this.orchestrator.canResolveConflict(taskId),
      holdReason: (taskId) => this.orchestrator.holdReason(taskId),
      loopRunsOn: (taskId) => this.orchestrator.loopRunsOn(taskId),
      carried: (taskId) => carried.has(taskId),
      run: {
        open: scheduled || resumable,
        advancing: advancesOnItsOwn,
        merging: this.orchestrator.isMerging,
        autoMerges: this.orchestrator.gatesMergeByThemselves,
        mergesAtClose: this.orchestrator.mergesAtClose,
        mergeWait: this.orchestrator.autoMergeWait,
        inChildPlan: this.runs.inChildPlan,
        merge: this.runMergeView(),
        mergeHold: this.mergeHold(),
        opsInCheckout: this.opsInCheckout(),
        id: this.runs.planIsolation?.run.id ?? null,
        blocked: this.runs.blocked ? { start: this.runs.blockedStarts, repos: this.runs.blockedIn, fromLastCommit: this.runs.offersLastCommit } : null,
        ...this.plannerWaits(),
      },
    });
    return this.position.answersToParent ? own : [...own, ...this.children.waitsOnPerson()];
  }

  /**
   * Below Act a wake-up's turn can only talk to the user, so its reply is the
   * run's last word once no turn, input or wake-up is left to follow it. At
   * Act the supervisor carries the run, and a subplanner answers its parent
   * (ADR-0029). A run that ended with everything passed and nothing left to
   * decide is closed by that reply, whatever it says (ADR-0053).
   */
  private plannerWaits(): { plannerWaits?: string } {
    if (!this.plan || this.position.answersToParent || this.supervision.standing().level === 'act') return {};
    if (this.isPlannerBusy || this.turns.turnRunning || (this.plan.pendingTurns?.length ?? 0) > 0) return {};
    if (this.supervision.wakeOwed || this.plan.plannerResend?.at !== undefined) return {};
    const { scheduled, resumable } = this.orchestrator.activity;
    if (!scheduled && !resumable && !this.orchestrator.autoMergeWait && closedWithNothingLeft(this.store.planTasks)) return {};
    const at = wakeUpReply(this.plan.conversationHistory ?? []);
    return at === undefined ? {} : { plannerWaits: at };
  }

  /** What a merge says of the first-run feedback notice: nothing while the run goes on, whose end says it (ADR-0075). */
  private mergeFeedback(result: IsolationMergeResult, endFollows = false): { feedbackDue?: true } {
    const over = !endFollows && !this.orchestrator.activity.advancesOnItsOwn && !this.supervision.endUnsettled;
    return result.outcome === 'merged' && !result.nothing && over && this.feedbackDue() ? { feedbackDue: true } : {};
  }

  /** Whether the run as it stands, ended, is one to show the first-run feedback notice at (ADR-0075). */
  private feedbackDue(): boolean {
    // A child plan's merge goes into its delegated task's branch, never the user's (ADR-0055 D12).
    if (this.position.answersToParent) return false;
    return feedbackDue({
      summary: executionSummary(this.store.allTasks),
      merged: this.runs.mergedIntoCheckout,
      waiting: this.runMergeView() !== null || this.escalations().length > 0 || this.approvals.outstanding().length > 0
        || this.plan?.plannerResend !== undefined || this.plan?.plannerContextPause !== undefined,
    });
  }

  /** The merged run whose work git no longer finds in a branch of the person's, as it was when the plan was loaded: what it left open is nothing to go on with. */
  private takenOutRun: string | undefined;

  /**
   * What the merged run left open, to go on with (`nextGoal.ts`): only once
   * the run is over and merged, and nothing is under way or waiting that
   * could still take it up. A child's plan answers its parent, not a person.
   */
  nextGoal(): string | undefined {
    const plan = this.mergedAndQuiet();
    if (!plan || this.runs.mergedRun === this.takenOutRun) return undefined;
    return nextGoal(this.store.planTasks, plan.conversationHistory ?? []);
  }

  /** Whether the merge is the last thing that happened here, so the composer asks what is next; see {@link nextGoal} for when. */
  whatNext(): boolean {
    const plan = this.mergedAndQuiet();
    return plan !== undefined && asksWhatNext(this.store.planTasks, plan.conversationHistory ?? []);
  }

  /** The plan, once its run is over and merged and nothing is under way or waiting. */
  private mergedAndQuiet(): LegacyPlanState | undefined {
    const plan = this.plan;
    if (!plan || this.position.answersToParent || !this.runs.mergedRun) return undefined;
    const { scheduled, resumable } = this.orchestrator.activity;
    if (scheduled || resumable || this.plannerAtWork || this.supervision.endUnsettled || this.supervision.standing().running) return undefined;
    if ((plan.pendingTurns?.length ?? 0) > 0 || plan.plannerResend || plan.plannerContextPause || this.approvals.outstanding().length > 0) return undefined;
    return plan;
  }

  /** What holds a merge nobody asked for here, as a list or a refusal names it (ADR-0055 D9). */
  private mergeHold(): string[] {
    return this.orchestrator.mergeHold.map((check) => this.namedRow(check));
  }

  /** The ops tasks running in the user's checkout, named as {@link mergeHold} names its checks (ADR-0020). None to ask about without a run to merge, which Merge all refuses on its own. */
  private opsInCheckout(): string[] {
    if (!this.runs.planIsolation) return [];
    return this.orchestrator.opsInCheckout.map((task) => this.namedRow(task));
  }

  private namedRow(task: Task): string {
    return `${taskRefOf(this.store.planTasks, task.id) ?? `#${task.order}`} "${task.title}"`;
  }

  /** The user's answer to an escalation; see {@link ExecutionCommands.answerEscalation}. `raiseTokens` goes with an Approve of a delegated task (ADR-0056 M5). */
  async answerEscalation(id: string, option: string, note?: string, confirmed?: boolean, raiseTokens?: number, from?: MachineLabel): Promise<CommandOutcome> {
    return this.commands.answerEscalation(id, option, note, confirmed, raiseTokens, from);
  }

  /** Run one planner turn with its own {@link TurnEffects}, which only a turn that lands hands back. */
  private async openTurn<T>(turn: () => Promise<T>): Promise<{ landed: T; effects: TurnEffects }> {
    const effects = new TurnEffects(this.failedTasks());
    this.turnEffects = effects;
    try {
      return { landed: await turn(), effects };
    } finally {
      effects.closed();
    }
  }

  /** Each failed task, with the attempt that failed. */
  private failedTasks(): Map<string, number> {
    return new Map(this.store.allTasks.filter((t) => t.status === 'failed').map((t) => [t.id, this.orchestrator.attemptReads.latestAttempt(t)]));
  }

  /**
   * What a run this actor begins leaves failed. The fresh chance is the user's
   * to ask for (ADR-0053), and a supervisor's `run_plan` is a retry its guards
   * count (ADR-0029), so only autorun and a planner leave any; autorun only what
   * failed in the reply it follows (ADR-0030).
   */
  private failuresLeftBy(actor: ExecutionActor): ReadonlySet<string> | undefined {
    if (actor.kind === 'autorun') return actor.leavesFailed;
    return actor.kind === 'planner-turn' ? new Set(this.failedTasks().keys()) : undefined;
  }

  /**
   * Autorun (ADR-0030): a plan the planner submitted in the turn that just
   * ended starts as if the user had pressed Execute, through the seam, so the
   * timeline says autorun started it. Read now, not when the turn opened: the
   * switch is the user's to flip at any time. Work already live, a task the
   * planner started with `run_task` in that turn, joins it as one scheduled
   * run, in Full; the seam keeps it out of live work in Guarded. A scheduled
   * run has the plan's tasks, waiting on a person or a reset or not, so autorun
   * skips it, and starts nothing over what a usage limit holds: a restart
   * would take back that run's pause and failures (ADR-0053).
   * A plan it could not start says why, and a Stop since the plan was submitted
   * withdraws the start as it withdraws any (ADR-0029), unless a run opened
   * after that Stop has the plan already. What failed in that turn stays
   * failed: the fresh chance is the user's to ask for (ADR-0053).
   */
  private autorunSubmitted(effects: TurnEffects, leavesFailed: ReadonlySet<string> = effects.failedSince(this.failedTasks())): void {
    if (!effects.planSubmitted || !this.userRunSettings().autorun) return;
    if (effects.submissionStopped) {
      if (!effects.ranSinceStop) this.notice('info', 'Autorun did not start the plan: the run was stopped after the planner submitted it. Execute it to start it.');
      return;
    }
    if (this.orchestrator.scheduledRun) return;
    void this.execute({ command: 'run_plan' }, { kind: 'autorun', leavesFailed })
      .then((outcome) => { if (!outcome.ok) this.notice('warn', `Autorun could not start the plan: ${outcome.message}`); })
      .catch((err: unknown) => this.notice('error', `Autorun could not start the plan: ${err instanceof Error ? err.message : String(err)}`));
  }

  /**
   * What only the Session answers at the seam: the orchestrator's reads, its
   * saved controls and the approval record go to the seam as they are.
   */
  private executionHost(): ExecutionHost {
    return {
      tasks: () => (this.plan ? this.store.planTasks : null),
      numbers: () => this.store.numbers,
      autonomous: () => this.autonomous(),
      userControls: () => SURFACE_CONTROLS[this.userSurface.current()],
      mergesByThemselves: () => this.automaticMerging() === 'on',
      autorun: () => this.userRunSettings().autorun,
      submittedStartWaits: () => this.turnEffects.startWaits && this.userRunSettings().autorun,
      wakeUp: () => this.conversation.currentWakeUp !== undefined,
      maxParallel: () => this.config.maxParallelSessions,
      runBlocked: () => this.runs.blocked,
      offersLastCommit: () => this.runs.offersLastCommit,
      heldRefusal: () => {
        const held = this.heldElsewhere();
        return held && describeHeld(held);
      },
      waitingRequests: (taskId) => this.approvals.outstanding()
        .filter(({ request }) => isRunnerApproval(request) && request.taskId === taskId)
        .map(({ id, request }) => ({ id, subject: request.subject, words: requestWords(request) })),
      waitAsked: (taskId) => this.waitAsked(taskId),
      // The user speaks of what they saw waiting as they wrote.
      unread: (asked, actor) => !this.turns.shown.read(asked) && !(actor.kind === 'planner-turn' && this.turns.shown.stoodAsWritten(asked)),
      runPlan: (actor, keep) => {
        const left = this.failuresLeftBy(actor);
        return this.runWholePlan(runOrigin(actor), keep ? new Set([...(left ?? []), ...keep]) : left);
      },
      joinRun: (approved, left, actor) => this.joinRun(approved, left, actor),
      startTask: (taskId, actor, note) => this.startOneTask(taskId, runOrigin(actor), note),
      stopTask: (taskId, actor) => {
        // Before it ends: its release can outlast a held event's timer, which must find the stop.
        if (actorAuthority(actor.kind) === 'user') this.supervision.taskStoppedByUser(taskId);
        if (actor.kind === 'subplanner' && (actor.person || actor.above)) this.supervision.stoppingFromAbove(taskId, actor.person ? 'person' : 'above');
        return this.controls.cancelTask(taskId);
      },
      stopRun: (actor) => this.stopExecution(actor),
      stopAsked: () => {
        this.supervision.userStopped();
        this.orchestrator.stopAsked();
        this.saves.after();
      },
      startAsked: (actor) => { if (actorAuthority(actor.kind) === 'user') this.supervision.userStarting(); },
      checksDelegatedTask: (taskId) => {
        const task = this.store.get(taskId);
        return task !== undefined && checksDelegatedTask(this.store.planTasks, task, { runnerModes: this.catalog.edit().runnerModes });
      },
      raiseChild: (task, tokens, person) => this.raising(this.funds.raise(task, tokens, person)),
      raiseEndedChild: (task, tokens, person) => this.raising(this.funds.raiseEnded(task, tokens, person)),
      answerLimit: (taskId, answer) => this.funds.answerLimit(taskId, answer),
      mergeHold: () => this.mergeHold(),
      requestShape: (requestId) => this.runnerApprovals.shapeOf(requestId),
      answerRequest: (requestId, decision) => this.resolveApproval(requestId, decision),
      noteDenial: (taskId, refused, note) => this.orchestrator.noteDenial(taskId, refused, note),
      opsInCheckout: () => this.opsInCheckout(),
      unaskedLandedConfig: () => this.orchestrator.unaskedLandedConfig(),
      mergeAll: (besideOps) => this.mergeAll(besideOps),
      runMerged: () => this.runs.mergedRun !== null,
      record: (record, text) => this.recordExecution(record, text),
      guardTripped: (trip) => this.supervision.guardTripped(trip),
      turnHandle: (name) => this.conversation.turnHandle(name),
      draftScript: (call, actor) => this.draftScript(call, actor),
      addScript: (task) => this.addScript(task),
      awaitEnd: (taskId, ms, signal) => this.awaitEnd(taskId, ms, signal),
      owe: (taskId, to) => this.oweReport(taskId, to),
      reportTail: (taskId) => this.reportTail(taskId),
      escalations: () => this.escalations(),
      resolveConflict: async (taskId) => (await this.resolveConflictAsTask(taskId)) !== null,
      continueRun: (how) => {
        switch (how) {
          case 'last-commit': return this.continueFromLastCommit();
          case 'shared': return this.continueWithoutIsolation();
        }
      },
      switchMode: (taskId) => this.switchRefusedMode(taskId),
      moveOpsChange: (taskId) => this.moveOpsChange(taskId),
      stopBelow: (written, by) => this.children.stopTask(written, this.funds.path, by),
      answerBelow: (id, answer, reason) => this.children.answerWait(id, answer, reason),
    };
  }

  /**
   * The one wait the task is in, as its escalation tells it from the next
   * (ADR-0053), and what it waits with. The words are in the id too: a plan
   * taken over may use a task's id and count again, and a runner that went on
   * by itself can stop on another question with the task waiting all along.
   */
  private waitAsked(taskId: string): { asked: string; words: string } | undefined {
    const task = this.store.get(taskId);
    if (task?.status !== 'awaiting_user' || (task.awaitingReason !== 'checkpoint' && task.awaitingReason !== 'input')) return undefined;
    const { attemptReads } = this.orchestrator;
    const attempt = attemptReads.latestAttempt(task);
    const question = this.questionAsked(taskId) ?? this.lastMessage(taskId, attempt);
    const asked = [task.awaitingReason, task.id, attempt, task.waitsEnded ?? 0, createHash('sha256').update(question ?? '').digest('hex').slice(0, 12)].join(':');
    return { asked, words: question ?? this.lastSaid(taskId) ?? '' };
  }

  /** What a task's checkpoint asks: a live attempt's, or the person's limit, whose question a restart keeps (ADR-0056 M5). */
  private questionAsked(taskId: string): string | undefined {
    const task = this.store.get(taskId);
    return this.orchestrator.attemptReads.liveAttempt(taskId)?.facts.checkpoint ?? (task?.atLimit ? task.parkedQuestion : undefined);
  }

  /** Every wait and runner request open now, by its id. */
  private waitsNow(): string[] {
    return [...this.store.allTasks.flatMap((task) => this.waitAsked(task.id)?.asked ?? []), ...this.approvals.outstanding().map(({ id }) => id)];
  }

  /** What a task that stopped for an answer said last: its runner's own message, or without a log the end of its output. */
  private lastSaid(taskId: string): string | undefined {
    const task = this.store.get(taskId);
    return (task && this.lastMessage(taskId, this.orchestrator.attemptReads.latestAttempt(task)))
      ?? this.orchestrator.attemptReads.liveTail(taskId, { maxLines: 3 })?.text.trim();
  }

  /**
   * What the attempt's agent ended on, whole: its log has that apart from the
   * tools' output around it. Each turn Ordewell opened since the last person or
   * planner spoke is one more ending, since a question asked before its
   * reminder is not always asked again after it.
   */
  private lastMessage(taskId: string, attempt: number): string | undefined {
    const said = this.endings(taskId, attempt).join('\n\n');
    return said ? redactAgentText(said) : undefined;
  }

  /** The endings {@link lastMessage} joins, as they were written. */
  private endings(taskId: string, attempt: number): string[] {
    let endings: string[] = [''];
    for (const event of this.taskLog(taskId, attempt)) {
      if (event.type === 'turn_start') endings = event.from ? [...endings, ''] : [''];
      // Spoken to inside a turn, it has its answer: what it asked before is over.
      else if (event.type === 'message_delivered' && event.from !== 'ordewell') endings = [''];
      else if (event.type === 'text') endings[endings.length - 1] = event.text.trim();
    }
    return endings.filter(Boolean);
  }

  private readonly questions = new Map<string, { at: string; question: EscalationQuestion | undefined }>();

  /**
   * What the task's latest attempt asks in what it said last. Its log is read
   * again only once it grew: the list that asks is derived on every status update.
   */
  private questionNow(taskId: string): EscalationQuestion | undefined {
    const task = this.store.get(taskId);
    if (!task) return undefined;
    const attempt = this.orchestrator.attemptReads.latestAttempt(task);
    const location = this.taskLogLocation;
    const at = `${location.sessionId}:${attempt}:${taskLogSize(location, taskId, attempt)}`;
    const held = this.questions.get(taskId);
    if (held?.at === at) return held.question;
    // As it was written, not redacted yet: `questionOf` cleans it first. One asked again after a reminder is asked once.
    const question = questionOf([...new Set(this.endings(taskId, attempt))].join('\n\n'));
    this.questions.set(taskId, { at, question });
    return question;
  }

  /** The change task an ops task's put-back change moves into, as the user's own add; see {@link opsChangeTask}. */
  private async moveOpsChange(taskId: string): Promise<string | null> {
    this.refuseHeld();
    const task = this.store.get(taskId);
    const reverted = task?.status === 'awaiting_user' && task.awaitingReason === 'files-changed' ? task.opsReverted : undefined;
    if (!task || !reverted) return null;
    const known = new Set(this.store.allTasks.map((t) => t.id));
    await this.editor.addTask(opsChangeTask(task, reverted));
    const change = this.store.allTasks.find((t) => !known.has(t.id));
    if (!change) return null;
    await this.editor.setTaskDependencies(taskId, [...task.dependencies, change.id]);
    return change.title;
  }

  /**
   * The user's switch of a task its runner started in another mode to the
   * mode it did start in, and of the tasks held behind the same refusal
   * (ADR-0018 B2): a hand edit of each, which no level rewrites (ADR-0001),
   * then those held are let go. The retry is the caller's.
   */
  private async switchRefusedMode(taskId: string): Promise<{ label: string; count: number } | null> {
    const failed = this.store.get(taskId);
    const refusal = failed?.status === 'failed' ? failed.verdict?.modeRefusal : undefined;
    if (!failed || !refusal?.offered) return null;
    const ref = taskRefOf(this.store.planTasks, taskId) ?? `#${failed.order}`;
    const held = heldBehindRefusal({ ...failed, refusal }, ref, this.store.allTasks, (id) => this.orchestrator.holdReason(id));
    for (const task of [failed, ...held]) await this.editor.updateTask(task.id, { taskMode: refusal.offered.mode });
    this.orchestrator.releaseSwitched(held.map((t) => t.id));
    return { label: refusal.offered.label, count: held.length + 1 };
  }

  /**
   * The script task a `run_script` call would add (ADR-0035), checked as the
   * planner's own add is, against the plan as it stands, the turn's committed
   * edits included. A supervisor's is held to the oscillation guard its edits
   * are held to, not to the count of work added again, since a check it runs
   * again to look once more is no retry; and it is marked as its own.
   */
  private draftScript(call: Extract<ExecutionCommand, { command: 'run_script' }>, actor: ExecutionActor): { ok: true; task: Task } | { ok: false; errors: string[] } {
    const spec: Partial<Task> = {
      title: call.title, type: 'script', sliceType: 'AFK',
      ...(call.commands !== undefined ? { commands: call.commands } : {}),
      ...(call.script !== undefined ? { script: call.script } : {}),
      ...(call.timeoutMs !== undefined ? { timeoutMs: call.timeoutMs } : {}),
      ...(call.outsideCheckout !== undefined ? { outsideCheckout: call.outsideCheckout } : {}),
      ...(call.dependencies !== undefined ? { dependencies: call.dependencies } : {}),
    };
    // A script attaches no skill, so nothing waits between the check and the start that follows it.
    const checked = new PlanChangeCheck(this.changeScope(() => (actor.kind === 'supervisor' ? 'supervisor' : undefined), false)).checkNow({ kind: 'ops', ops: [{ op: 'add', task: spec }] }, 'land');
    if (!checked.ok) return { ok: false, errors: checked.errors.map((e) => e.message) };
    const known = new Set(this.store.allTasks.map((t) => t.id));
    const task = flattenTasks(checked.tasks).find((t) => !known.has(t.id));
    if (!task) return { ok: false, errors: ['the plan did not take it'] };
    return { ok: true, task: actor.kind === 'supervisor' ? { ...task, addedBy: 'supervisor' } : task };
  }

  /** A drafted script task into the plan now, unapproved: the seam approves it once its start is consented to. */
  private addScript(task: Task): void {
    this.mutatePlan(() => {
      this.store.add(task);
      return true;
    });
  }

  /** Settles once the task's attempt is over — it ended, was stopped or left the plan — or after `ms`, or as `signal` aborts. */
  private awaitEnd(taskId: string, ms: number, signal?: AbortSignal): Promise<void> {
    const over = () => {
      const task = this.store.get(taskId);
      return !task || reportEnded(task) || (task.status !== 'in_progress' && !this.orchestrator.attemptReads.liveAttempt(taskId));
    };
    if (over() || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        unsubscribe();
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      const check = () => { if (over()) done(); };
      const unsubscribe = this.orchestrator.subscribe({ onTaskChanged: check, onTaskSettled: check });
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  /** A task's result is owed to the planner (ADR-0037, R2): saved on the task, so a restart still owes it. */
  private oweReport(taskId: string, to: TaskReportTo): void {
    this.mutatePlan(() => !!this.store.update(taskId, { reportTo: to }), () => {});
  }

  /** The end of a task's output as a report carries it: the live capture while it lasts, else the tail its verdict kept. */
  private reportTail(taskId: string): string | undefined {
    const live = this.orchestrator.attemptReads.liveTail(taskId, { maxLines: REPORT_TAIL_LINES })?.text;
    return live?.trim() ? live : this.store.get(taskId)?.outputSummary?.logTail;
  }

  /** The open planner turn is the supervisor's, acting at Act: its edits and added tasks are its own (ADR-0029). */
  private supervisorEditing(): boolean {
    const actor = this.turnActor();
    return actor.kind === 'supervisor' && actor.level === 'act';
  }

  /** Whose edits the loop guards hold in the open turn: an Act supervisor's, and every one of a subplanner's (ADR-0056 M10). */
  private guardedEditor(): 'supervisor' | 'subplanner' | undefined {
    if (this.supervisorEditing()) return 'supervisor';
    return this.turnActor().kind === 'subplanner' ? 'subplanner' : undefined;
  }

  /**
   * What every planner change is checked against (`PlanChangeCheck`), as it
   * is submitted and as it commits: the live catalog and plan, and the
   * handles the open turn's committed edits gave. A change may put a task
   * only on the runners enabled now (`assignableRunners`), one set at both
   * ends, so what was accepted cannot be refused at commit unless the catalog
   * moved; the plan's own runners' modes are read too, for a task left on one
   * switched off since. `guardedBy`: whose loop guards the
   * change meets, if any.
   */
  private changeScope(guardedBy: () => 'supervisor' | 'subplanner' | undefined, countsAgain = true): PlanChangeScope {
    return {
      tasks: () => this.store.planTasks,
      numbers: () => this.store.numbers,
      runners: (kind) => this.catalog.runnersFor(kind === 'plan' ? 'plan' : 'edit') ?? [],
      catalog: (runners) => this.catalog.edit([...new Set([...(this.plan?.runners ?? []), ...runners])]),
      skills: () => this.workspaceSkills(),
      handles: () => this.conversation.turnHandles(),
      guard: (before, after) => {
        // Taken out, its work would go on under another id with the person's question gone (ADR-0056 M5).
        const kept = new Set(flattenTasks([...after]).filter(({ type }) => type === 'delegated').map(({ id }) => id));
        const theirs = flattenTasks([...before]).find((task) => task.atLimit && !kept.has(task.id));
        if (theirs) return limitIsTheirs(`"${theirs.title}"`);
        const by = guardedBy();
        return by && this.supervision.checkEdit(before, after, by === 'subplanner', countsAgain)?.refusal;
      },
      // A flat root's change still meets what it always met, since its refusal and limits are a delegated task's alone (ADR-0055 D21).
      node: () => {
        return { mandate: this.mandate(), level: this.authority.depth, offered: this.delegationOffered };
      },
      canSeal: async () => (await this.fsAdapter.canSeal?.()) ?? false,
      // The group the planner was told, so a task's `repos` are held to the repos it could name.
      repos: () => this.runs.plannerRepos(),
      // The files the user sent, which a task's `attachments` names by the ids the planner was told.
      attachments: () => this.conversation.filesSent(),
    };
  }

  /** Whether this node may delegate, as it stands now. */
  private get stance(): DelegationStance {
    return delegationStance(this.mandate(), { offered: this.delegationOffered, level: this.authority.depth });
  }

  /**
   * Whether its planner is offered delegation and taught it (ADR-0055 D19). Read
   * as a conversation opens, so its tools never change under it: a change of the
   * user's setting opens it again ({@link delegationSetting}).
   */
  private get delegates(): boolean {
    return this.stance.taught;
  }

  private get holdsDelegated(): boolean {
    return this.store.planTasks.some((task) => task.type === 'delegated');
  }

  /**
   * Turned off with a delegated task in the plan: its planner is taught no more
   * of them, and keeps the tools that read, answer and raise the one it has.
   */
  private get delegatesNoMore(): boolean {
    return this.delegationOffered && this.authority.depth === 0 && this.userRunSettings().delegationTokens === 0 && this.holdsDelegated;
  }

  /** Ordewell's own rules its planner may load: also the one that keeps a delegated task it may write no more of. */
  private ownRules(): PlannerRules[] {
    return plannerRules({ below: this.position.brief !== undefined, delegates: this.delegates || this.delegatesNoMore });
  }

  /**
   * The user's Subplanners setting as a planner is told it when its
   * conversation opens (ADR-0055 D21): the switch, and while it is on the
   * depth its prompt states. The limit is left out: no planner is told it, so a
   * change of it holds at once and opens nothing again. A child's mandate was narrowed as it was
   * carved, so no change of the setting reaches its planner.
   */
  private delegationSetting(): string {
    const { delegationTokens, delegationDepth } = this.userRunSettings();
    if (!this.delegationOffered || this.authority.depth > 0 || delegationTokens === 0) return 'off';
    return String(delegationDepth);
  }

  /** Whether a change of the Subplanners setting waits for the user's next message to reach the open planner. */
  get delegationPending(): boolean {
    return this.conversation.delegationPending;
  }

  /** A line from Ordewell itself, kept in the transcript where it happened. */
  private systemNote(text: string): void {
    this.mutatePlan(() => {
      // Surfaces take from the transcript only entries newer than the last they synced, so a note in that entry's millisecond would never show.
      const newest = (this.plan?.conversationHistory ?? []).reduce((latest, e) => Math.max(latest, Date.parse(e.timestamp) || 0), 0);
      this.conversation.append('assistant', text, { kind: 'system', timestamp: new Date(Math.max(Date.now(), newest + 1)).toISOString() });
      return true;
    });
  }

  /** A message to the user in the supervisor's voice, kept in the transcript where it happened. */
  private supervisorNote(text: string): void {
    const timestamp = new Date().toISOString();
    this.mutatePlan(() => {
      this.conversation.append('assistant', text, { timestamp, kind: 'supervisor' });
      return true;
    }, () => this.broadcast({ type: 'planner_message', content: text, timestamp, supervisor: true }));
  }

  /**
   * Why the open turn's own requests ask nobody: a wake-up turn whose
   * supervisor acts for the user has nobody at the keyboard, and a card would
   * hold the turn until it timed out. Undefined in the user's turn and below
   * Act, which ask on the card as before.
   */
  unattendedNote(): string | undefined {
    if (this.inUnattendedTurn()) return NOBODY_AT_A_SURFACE;
    if (!this.conversation.currentWakeUp) return undefined;
    const actor = this.turnActor();
    return actor.kind === 'supervisor' && actsForUser(actor.level) ? NOBODY_IN_A_WAKE_UP : undefined;
  }

  /** The open turn is the one `ordewell mcp`'s start_plan opened (ADR-0083). */
  private inUnattendedTurn(): boolean {
    const turn = this.conversation.currentTurnId;
    return turn !== undefined && (turn === this.unattendedTurn || this.resendingUnattended);
  }

  /**
   * Who the open planner turn speaks for at the seam: the supervisor in a
   * wake-up turn, at its level as of this call, else the user's turn — which a
   * report turn for a task that turn started acts as (ADR-0037, R3).
   */
  private turnActor(): ExecutionActor {
    const placed = this.position.plannerActor();
    if (placed) return placed;
    const wakeUp = this.conversation.currentWakeUp;
    if (!wakeUp) return { kind: 'planner-turn' };
    return wakeUp.actor?.() ?? { kind: 'supervisor', level: this.supervision.level };
  }

  /** Whether the commits Ordewell writes carry the Planned-with trailer now; the user's setting, not the run's copy, so a change reaches the next landing. */
  plannedWithTrailer(): boolean {
    return this.settingsFn().run?.plannedWithTrailer ?? this.runSettingsValue.plannedWithTrailer;
  }

  /** The run settings this session shows and starts its runs with (ADR-0030): its own copy, not the file's. */
  runSettings(): GlobalRunSettings {
    // The Planned-with line and the connectors choice keep no copy: every landing, and every task as it starts, reads the user's saved setting (ADR-0030).
    const tasksUseClaudeAiConnectors = this.settingsFn().run?.tasksUseClaudeAiConnectors ?? this.runSettingsValue.tasksUseClaudeAiConnectors;
    return { ...this.runSettingsValue, plannedWithTrailer: this.plannedWithTrailer(), tasksUseClaudeAiConnectors };
  }

  /**
   * Where this session's user is and how its run is set, for the planner and
   * the refusals that tell it what the user does (ADR-0030). The surface is
   * the one the user last spoke from, the live host's (ADR-0049) when their
   * client did not say. None for a subplanner: its asker is a planner,
   * which presses no control.
   */
  private surfaceSettings(): SurfaceSettings | null {
    if (this.position.answersToParent) return null;
    const stopped = this.plan?.runSettings?.unsupervised;
    const pausedUntil = this.supervision.pausedUntil;
    return {
      surface: this.userSurface.current(),
      automaticMerging: this.automaticMerging(),
      autorun: this.userRunSettings().autorun,
      // A stopped supervisor acts at Off; the block names the level the user chose, and why it stopped.
      ...(stopped === undefined
        ? { supervisorLevel: this.supervision.standing().level }
        : { supervisorLevel: this.userRunSettings().supervisorLevel, supervisorStopped: stopped }),
      ...(pausedUntil === undefined ? {} : { supervisorPausedUntil: pausedUntil }),
      parallelLimit: this.config.maxParallelSessions,
      ...(this.delegatesNoMore ? { subplannersOff: true } : {}),
    };
  }

  /** The run's automatic merging as it stands: the run's own setting while one runs, the user's otherwise (ADR-0030). */
  private automaticMerging(): SurfaceSettings['automaticMerging'] {
    const standing = this.supervision.standing();
    if (!standing.mergeAtGatesAutomatically) return 'off';
    // On, yet not merging now (a landing override, a delegated task's check): the user's merge is what lands the work.
    return standing.running && !this.orchestrator.mergesAtGates ? 'held' : 'on';
  }

  /** The user's run settings as they stand for this session (ADR-0030). */
  private userRunSettings(): GlobalRunSettings {
    return this.runSettingsValue;
  }

  /** What this node may do without a person, as it stands now (ADR-0056 M1): derived at the root, and never saved. */
  mandate(): Mandate {
    return this.authority.mandate(this.supervision.level);
  }

  /** Each value where it lives today; the level is the caller's to name (ADR-0056 M1). */
  private rootSettings(): Omit<RootSettings, 'level'> {
    const { autorun, delegationTokens, delegationUnlimited, delegationDepth } = this.userRunSettings();
    return {
      autorun,
      autonomous: this.config.autonomousMode,
      delegationTokens,
      delegationUnlimited,
      depth: delegationDepth,
      effects: this.effectRules(),
      runners: this.catalog.runnersFor('plan') ?? [],
      models: this.catalog.allowlist(),
    };
  }

  private effectRules(): EffectRules {
    return parseEffectAllowlist(this.config.effectAllowlist, plannerAllowlistOf(this.config), process.platform, this.config.approvalPreApproved);
  }

  /** Whether this node's tasks default to their runner's autonomous mode. */
  private autonomous(): boolean {
    return this.position.autonomous(this.config.autonomousMode);
  }

  /**
   * A call at the seam, in the transcript where it happened and on every
   * surface at once. The call has happened by now, so a failed save is said
   * rather than thrown: a Stop that took must not answer as refused.
   */
  private recordExecution(record: ExecutionRecord, text: string): void {
    // The user's own act on the run answers a reply that waits on them (ADR-0053), and may move nothing else the list reads:
    // with no such reply there is nothing for it to clear, and no update is owed.
    const answers = record.actor === 'user' && this.plannerWaits().plannerWaits !== undefined;
    this.supervision.executed(record);
    this.mutatePlan(() => {
      this.conversation.recordExecution(record, text);
      return true;
    }, () => this.broadcast({ type: 'execution_action', record, text }), 'after');
    // A merge's own status went out before this line of it was written, which going on is read from.
    if (answers || (record.command === 'merge_all' && this.whatNext())) this.events.waitsMayHaveChanged(this.plan);
  }

  /** Whether the user approved this task to run; see {@link ApprovalRecord.isApproved}. */
  isApproved(taskId: string): boolean {
    return this.record.isApproved(taskId);
  }

  /** A task the scheduler leaves for the user to approve; see {@link ApprovalRecord.waitsForApproval}. */
  waitsForApproval(taskId: string): boolean {
    return this.record.waitsForApproval(taskId);
  }

  /**
   * Answer an outstanding approval. Every surface funnels here — the web
   * server's HTTP route, the VS Code webview, the TUI prompt — so the decision
   * path is identical regardless of who is looking.
   */
  resolveApproval(id: string, answer: ApprovalAnswer, from?: MachineLabel): boolean {
    const request = from && this.approvals.outstanding().find((pending) => pending.id === id)?.request;
    if (!this.approvals.resolve(id, answer)) return false;
    if (from && request) {
      const denied = toApprovalDecision(answer).decision === 'deny';
      this.recordMachineAction(`${denied ? 'Denied' : 'Allowed'} from ${from.machine}: ${request.subject}`, from);
    }
    return true;
  }

  /** A user's act that nothing else records, kept and announced with its machine (ADR-0084 M9). */
  private recordMachineAction(text: string, from: MachineLabel): void {
    if (!this.plan) return;
    this.mutatePlan(() => {
      this.conversation.recordMachineAction(text, from, new Date().toISOString());
      return true;
    }, () => this.broadcast({ type: 'machine_action', text, from }), 'after');
  }

  /**
   * A plan edit that names its machine is recorded once it lands, and only
   * then: one refused, or that changed nothing, leaves no line.
   */
  private labelledEdit<T extends PlanEditRevision>(options: T | undefined, done: () => string): T | undefined {
    const from = options?.from;
    if (!options || !from) return options;
    return {
      ...options,
      landed: (revision: string) => {
        options.landed?.(revision);
        this.recordMachineAction(`${done()} from ${from.machine}.`, from);
      },
    };
  }

  /** How a line about one task names it: its number in the plan and its title. */
  private editedTask(taskId: string): string {
    const task = this.store.get(taskId);
    if (!task) return 'Task';
    return `Task ${taskRefOf(this.store.planTasks, taskId) ?? `#${task.order}`} "${task.title}"`;
  }

  /** Requests still waiting for an answer, replayed to a surface that connects mid-prompt. */
  outstandingApprovals(): PendingApproval[] {
    return this.approvals.outstanding();
  }

  /** The planner's requests still waiting, as their cards were announced — what a surface (re)joining replays. */
  announcedApprovals(): Extract<SessionMessage, { type: 'approval_request' }>[] {
    return this.events.announcedApprovals();
  }

  /**
   * The planner compaction in flight, as its start was announced, for a
   * surface that joins or reconnects while it runs; undefined when none is.
   */
  plannerCompaction(): Extract<SessionMessage, { type: 'planner_compaction' }> | undefined {
    return this.events.currentCompaction();
  }

  /**
   * What the planner turn running now has shown that the transcript does not
   * hold yet, for a surface that joins or reconnects meanwhile (ADR-0017 R1);
   * undefined when none runs. Read in the tick the transcript and the stream's
   * position are read, so each of its frames is in exactly one of the three.
   */
  plannerTurn(): PlannerTurnReplay | undefined {
    const turn = this.turnRecord.current();
    return turn && turn.turnId === this.plannerTurnId ? turn : undefined;
  }

  /** Whether a planner turn waits on the installed-planner probe, for a surface that joins or reconnects meanwhile. */
  plannerDetection(): Extract<SessionMessage, { type: 'planner_detection' }> {
    return { type: 'planner_detection', waiting: this.gate.detecting };
  }

  /** Scopes the user granted this session — surfaced so a UI can show what is already allowed. */
  approvedScopes(): string[] {
    return this.approvalPolicy.grantedScopes();
  }

  /** The stable id this session persists under — matches the host's id when one was provided. */
  get sessionId(): string { return this.currentSessionId; }
  /**
   * The workspace whose account this session's planner gate judges, so a host
   * can re-probe it before a turn without keeping a second copy.
   */
  get workspaceRoot(): string { return this.workspace; }
  /**
   * Where this session's own files live: its workspace, unless it is a child,
   * whose code root goes with a worktree (ADR-0055 D11). Git and the planner
   * read {@link workspaceRoot}; a save, a log and the lease read this.
   */
  private get stateRoot(): string { return this.position.stateRoot(this.workspace); }
  /** The planner this session's own gate reads — not whatever the host's config says now. */
  get plannerProvider(): PlannerBackendId { return this.config.aiProvider; }
  /** Where this session's structured task logs are saved (ADR-0018, P1). */
  get taskLogLocation(): TaskLogLocation {
    return this.position.logLocation(this.workspace, this.currentSessionId);
  }

  /** Seat a child session in a task's worktree (ADR-0055 D11, D17): see {@link NodePosition.hostChild}. */
  hostChild(taskId: string): ChildPlacement {
    return this.position.hostChild(taskId);
  }

  /** The tree's plans as a surface reaches them, one directory at every depth (ADR-0055 D20). */
  get children(): ChildDirectory {
    return this.position.children;
  }

  /** The root Session's id, under which a tree's state sits (ADR-0055 D11). */
  get rootSessionId(): string {
    return this.position.rootSessionId(this.currentSessionId);
  }

  /** The pool has a place for the turn it refused: the opening waiting for one, or else the next of the queue. */
  turnRoomFreed(): void {
    this.gate.freed();
  }

  /** Where a planner's process starts, opened around its adapter (ADR-0059 L1). No lease: nothing has a turn to start it for. */
  openTurnLease(signal: AbortSignal): Promise<OpenLease> | undefined {
    return this.gate.open(signal);
  }

  /**
   * The tree's ledger, opened from the log if nothing has yet. A Continue asks
   * before {@link hostChild}, whose placement names a child's node only once
   * this has answered. A flat run has no reason to ask.
   */
  ledger(): Promise<TreeLedger> {
    return this.funds.ledger();
  }

  /** This node's side of the tree's ledger (ADR-0056 M5). */
  private get funds(): NodeFunding { return this.position.funds; }
  /** Where this node sits under its parent (ADR-0055 D20). */
  private get seat(): NodeSeat { return this.position.seat; }
  /** What this node reads of its plan, the plans below it and its board (ADR-0057 R1, R8). */
  get reading(): NodeReading { return this.position.reading; }

  /** What its position reads of this Session, bound once: everything here is read afresh, since a load moves the plan, the id and the workspace under it. */
  private nodeHost(): NodeHost {
    return {
      depth: this.authority.depth,
      mandate: () => this.mandate(),
      sessionId: () => this.currentSessionId,
      workspace: () => this.workspace,
      closed: () => this.closed,
      delegationOffered: this.delegationOffered,
      runs: () => this.runs,
      pool: () => this.orchestrator.slotPool,
      store: () => this.store,
      saved: () => this.saves.after(),
      heldElsewhere: () => this.heldElsewhere(),
      delegationLimit: () => {
        const run = this.userRunSettings();
        // Off limits nothing: it withdraws what a child may start, and what is in flight finishes (ADR-0056 M10).
        return run.delegationTokens > 0 ? subplannerLimit(run) : null;
      },
      notice: (level, message) => this.notice(level, message),
      childrenStopped: () => this.childPlans.stopEvery(),
      waitsBelowMoved: () => this.events.waitsMayHaveChanged(this.plan),
      stopSubtree: () => this.stopSubtree(),
      // A raise only moves numbers: what its room lets start is this run's to start (ADR-0056 M5).
      raised: () => this.saves.control(() => this.orchestrator.budgetRaised()).catch((err: unknown) => this.notice('error', `What was saved could not start again: ${err instanceof Error ? err.message : String(err)}`)),
      roomFreed: () => { void this.saves.control(() => this.orchestrator.tick()).catch((err: unknown) => this.notice('error', `The room that came free could not start work: ${err instanceof Error ? err.message : String(err)}`)); },
      turnsFreed: () => this.gate.freed(),
      stopWork: async (how) => {
        // A turn under way does not know its tasks stopped, and one that hangs would hold the last turn for good; what waits behind it stays.
        if (!this.position.reported) this.conversation.stopTurn();
        if (this.funds.workStopped()) {
          this.gate.endAll(() => new PlannerTurnStoppedError());
          this.turns.oneTurnLeft();
        }
        // Saved as it is cut, and not as something next moves: a restart meanwhile goes on in those sessions (ADR-0056 M5).
        await this.saves.control(() => this.orchestrator.stopSpending(how));
      },
      child: (spec) => {
        const child = this.childSession(spec);
        child.parentTask = this.trace?.task(spec.task.id);
        return {
          load: (plan, goal) => child.loadPlan(plan, goal, spec.cwd, { sessionId: spec.placement.sessionId }),
          asNode: (task, mandate) => child.seat.asNode(task, mandate),
          destroy: () => child.destroy(),
        };
      },
      seat: {
        node: () => this.funds.path,
        sessionId: () => this.sessionId,
        goal: () => this.goal,
        plan: () => this.plan,
        tasks: () => this.store.planTasks,
        numbers: () => this.store.numbers,
        snapshot: () => this.store.snapshot(),
        run: () => this.runSnapshot(),
        plannerTurnId: () => this.plannerTurnId,
        plannerCompaction: () => this.plannerCompaction(),
        plannerTurn: () => this.plannerTurn(),
        working: () => this.isPlannerBusy || this.turns.turnRunning,
        turnUnderWay: () => this.conversation.isTurnInFlight || this.turns.turnRunning,
        limitWaits: () => this.plan?.plannerResend?.at !== undefined,
        limitsStoodOn: () => this.limitsStoodOn(),
        opened: () => this.plan !== null || this.opening !== null,
        stopperAbove: (taskId) => this.supervision.stopperAbove(taskId),
        continuedFromAbove: () => this.supervision.continuedFromAbove(),
        turns: () => this.turns,
        follow: (input) => this.behindOpening(input) ?? this.turns.follow(input),
        startPlanning: (goal) => this.startPlanning(goal),
        continueConversation: (text) => this.continueConversation(text),
        execute: (command, actor) => this.execute(command, actor),
        actor: () => this.turnActor(),
        awaitsCheckpoint: (taskId) => this.awaitsCheckpoint(taskId),
        checkpointQuestion: (taskId) => this.questionAsked(taskId),
        questionWithPlanner: (taskId) => this.questionWithPlanner(taskId),
        holdQuestions: (held) => {
          this.orchestrator.holdQuestions(held);
          this.supervision.questionsWaitAbove(held);
        },
        owesChildren: (text) => this.orchestrator.owesChildren(text),
        atWork: () => this.orchestrator.hasLiveWork || this.orchestrator.isMerging,
        runIsLive: () => this.runIsLive,
        unmerged: () => this.runMergeView() !== null,
        wakeOwed: () => this.supervision.wakeOwed || this.plan?.plannerResend?.at !== undefined,
        supervisorLevel: () => this.supervision.level,
        takeReport: (report) => this.reading.report(report),
        unread: () => this.above?.unread() ?? null,
        notice: (level, message) => this.notice(level, message),
        stopSubtree: () => this.stopSubtree(),
        leaveAsItStands: () => this.leaveAsItStands(),
        destroy: async () => {
          this.destroy();
          await this.departed;
        },
      },
      reading: {
        tasks: () => this.store.planTasks,
        numbers: () => this.store.numbers,
        record: () => this.conversation.bindingRecord(),
        logs: { attempts: (taskId) => this.taskLogAttempts(taskId), events: (taskId, attempt) => this.taskLog(taskId, attempt) },
        workspaceRoot: () => this.workspaceRoot,
        git: { branch: () => this.runs.integrationBranch, blob: (branch, file) => this.runs.blobOn(branch, file) },
        childSession: (taskId) => this.runs.childSession(taskId),
        addressed: (task) => this.scopeLines.landed(task),
      },
    };
  }

  /** A child's mandate and budget, carved from what this node has left (ADR-0056 M4, M5). */
  carveChild(taskId: string, request: Omit<MandateRequest, 'level'>, reopening?: string): Promise<Carved> {
    return this.funds.carve(taskId, request, reopening);
  }

  /** A raise of the budget the child in `taskId` was given (M5). Null when it took; otherwise why not. */
  raiseChild(taskId: string, tokens: number): Promise<string | null> {
    const task = this.store.get(taskId);
    return task ? this.funds.raise(task, tokens) : Promise.resolve('That task has no child to raise.');
  }

  /** A raise asked for at the seam, which the wake-up rate guard hears of once it took. */
  private async raising(raise: Promise<string | null>): Promise<string | null> {
    const refused = await raise;
    if (refused === null) this.supervision.raised();
    return refused;
  }

  /** What a quiet child still has running, for the flag that says it is quiet: a long call below reads as silence here. */
  private liveBelow(taskId: string): string {
    const live = this.childPlans.liveIn(taskId);
    return live === undefined ? '' : live.length > 0 ? `; still running below it: ${live.slice(0, 3).join(', ')}${live.length > 3 ? ` and ${live.length - 3} more` : ''}` : '; nothing is running below it';
  }

  /** What each delegated task spent of a budget the main planner wrote for it (ADR-0056 M5). A subplanner is told no number, its own or a child's (ADR-0055 D19). */
  private spending(): SpendReading[] {
    if (this.position.answersToParent) return [];
    return this.store.allTasks.flatMap((task): SpendReading[] => {
      const spend = task.type === 'delegated' ? this.funds.childSpend(task) : undefined;
      return spend ? [{ id: task.id, name: taskRefOf(this.store.planTasks, task.id) ?? task.id, ...spend }] : [];
    });
  }

  /** A delegated task's row (ADR-0055 D20), read afresh each time a status goes out: nothing of it is kept. */
  delegatedRow(taskId: string): DelegatedRow | undefined {
    const task = this.store.get(taskId);
    if (task?.type !== 'delegated') return undefined;
    const tasks = this.childPlans.progressOf(taskId);
    const used = this.funds.rowUsed(task);
    const { limit: budget, estimated } = used ?? {};
    const row: DelegatedRow = {
      ...(tasks ? { tasks } : {}),
      ...(used ? { used } : {}),
      ...(used && budget !== undefined ? { tokens: { budget, left: Math.max(0, budget - used.tokens), ...(estimated ? { estimated } : {}) } } : {}),
      ...(this.orchestrator.windingDown(taskId) ? { stopping: true as const } : {}),
    };
    return Object.keys(row).length > 0 ? row : undefined;
  }

  /** A child plan's start (ADR-0055 D3, D17): see {@link NodePosition.openChild}. */
  openChild(task: Task, cwd: string, link: SubplannerLink, reopening?: string): Promise<ChildNode> {
    return this.position.openChild(task, cwd, link, reopening);
  }

  /** A task of this plan as it stands, for the child that plans it. */
  taskNow(taskId: string): Readonly<Task> | undefined {
    return this.store.get(taskId);
  }

  /** What the child in `taskId` is handed of the tasks that one depends on (ADR-0057 R12). */
  handoffsFor(taskId: string): string {
    const task = this.store.get(taskId);
    return task ? priorOutputsAbove(task, this.store.planTasks) : '';
  }

  /** `read` by that child, within what its delegated task may read, as a runner's is (ADR-0047). */
  async readFor(taskId: string, args: ReadTaskArgs): Promise<McpToolReply> {
    const subtree = await this.reading.subtree();
    return readTask(args, taskId, this.store.planTasks, { attempts: (id) => this.taskLogAttempts(id), events: (id, attempt) => this.taskLog(id, attempt) }, subtree?.reachedBy(readableTaskIds(this.store.planTasks, taskId)) ?? null, this.store.numbers);
  }

  /** A delegated task's next attempt is fresh: the child its last one left goes (ADR-0055 D15). */
  discardChild(task: Readonly<Task>): Promise<void> {
    return this.position.discardChild(task);
  }

  /** The run's own discard reaches no child: each is named only by what this run forgets (ADR-0055 D11). */
  private async discardChildren(): Promise<void> {
    for (const task of this.store.allTasks) if (task.type === 'delegated') await this.discardChild(task);
  }

  /** A Stop stands at this node or above it, or its budget has stopped it (ADR-0055 D16, ADR-0056 M5). */
  get underStop(): boolean {
    return this.position.underStop;
  }

  /** Why no claim and no planner turn may start at this node (ADR-0055 D16). */
  nodeRefusal(): string | null {
    return this.position.nodeRefusal();
  }

  /** Its report is what its verdict and landing go by (ADR-0055 D7). */
  get reported(): boolean {
    return this.position.reported;
  }

  /** Nothing below the root, whose planner hears it, and nothing while no run has a branch of its own. */
  private overlapLine(fresh: boolean): Promise<OverlapLine | undefined> | undefined {
    const run = this.plan?.isolation?.run;
    if (!run || this.position.answersToParent) return undefined;
    return this.sessionOverlap.line(this.currentSessionId, run, fresh);
  }

  /** A plan below was charged: one whose spending has run away from its work is news here, at every level of the tree (ADR-0057 R4). */
  spentBelow(): void {
    if (this.supervision.level === 'off') return;
    for (const task of this.store.allTasks) {
      if (task.type !== 'delegated' || task.status !== 'in_progress') continue;
      const detail = this.spendWatch.trouble(task.id, this.funds.childSpend(task), this.childPlans.progressOf(task.id));
      if (detail) this.supervision.observe({ kind: 'spending_ahead', taskId: task.id, detail });
    }
  }

  /** A line from the plan below, on this planner's next turn: it opens none (ADR-0057 R4). */
  toldFromBelow(line: string): void {
    void this.turns.enqueue({ source: 'supervisor', text: line, rides: true }).catch(() => undefined);
  }

  /** The planner of the plan below in `taskId` is paused by its wake-up guard: this one hears of it at once (ADR-0029). */
  childPaused(taskId: string, until: string, waits: string): void {
    this.supervision.observe({ kind: 'plan_paused', taskId, resumeAt: until, detail: waits });
  }

  /** {@link nodeRefusal}, and a report: a turn can still read a person's message, but no task may start from it. */
  startRefusal(): string | null {
    return this.position.startRefusal();
  }

  /**
   * Everything under this node stops, leaves first, its planner turn and any
   * turn waiting included, and this resolves once it has all gone: with no
   * timeout of its own, since a runner's grace is the runner's (ADR-0055 D16).
   */
  async stopSubtree(): Promise<void> {
    try {
      this.abortPlannerTurn();
    } finally {
      // A turn that failed to stop leaves no runner, and no child, working on.
      if (this.stopOwed || this.orchestrator.movesUnasked) this.stopRun();
      await this.childPlans.stopEvery();
      await this.orchestrator.woundDown();
    }
    await this.conversation.idle();
  }

  /** What is ready cannot start and nothing live will free room for it (ADR-0056 M5). */
  startRefused(why: string): void {
    this.position.startRefused(why);
  }

  /** What a delegated task's branch changed since its base. */
  changedPaths(taskId: string, names?: 'both'): Promise<string[]> {
    return this.runs.changedPaths(taskId, names);
  }

  /** Why this node stopped for its budget, or null: a parent's reason for ending it `blocked`. */
  get outOfBudget(): string | null {
    return this.funds.stoppedFor();
  }

  /** The attempts of a task that have a saved log, oldest first. */
  taskLogAttempts(taskId: string): number[] {
    return listTaskLogAttempts(this.taskLogLocation, taskId);
  }

  /**
   * Mark tasks a saved plan has no attempted flag for but whose logs prove an
   * attempt ran. Only AI and script tasks: a manual task's completion wrote a
   * handoff log, which is not a chat.
   */
  private creditLoggedAttempts(tasks: readonly Task[]): void {
    for (const task of flattenTasks(tasks)) {
      if (task.attempted || task.type === 'user') continue;
      if (this.taskLogAttempts(task.id).length > 0) task.attempted = true;
    }
  }

  /** One attempt's saved log, for `replayTaskLog` — what a reopened task view shows. */
  taskLog(taskId: string, attempt: number): TaskLogEvent[] {
    return readTaskLog(this.taskLogLocation, taskId, attempt).map((event) => (event.type === 'handoff' || event.type === 'reported') && event.handoff
      ? { ...event, handoff: resolveHandoffReferences(event.handoff, this.workspace) } : event);
  }

  get executionLog(): ReadonlyArray<TaskSnapshot> { return this.store.getExecutionLog(); }
  /** Tasks always read from PlanStore — the single source of truth. */
  get planTasks(): ReadonlyArray<Readonly<Task>> { return this.store.planTasks; }

  /**
   * The relay announces most orchestrator events; this adds the ones the
   * Session announces itself, and the saves give each the save it owes before
   * its announcement (`SessionSaves.observe`), so no surface sees a decision
   * the disk lacks.
   */
  private observer(): OrchestratorObserver {
    const relay = this.events.observer(() => this.plan);
    return this.saves.observe({
      ...relay,
      onAttemptStep: step => this.trace?.step(step),
      onRunEnded: ({ stopped, woundDown }) => {
        void this.trace?.end(stopped, woundDown);
        this.trace = undefined;
      },
      onRunStarted: () => {
        if (this.plan) this.announcePlan();
      },
      onAutoMerge: ({ trigger, result, waitedOut, endFollows }) => {
        if (!this.plan) return;
        const taskId = trigger.kind === 'gate' ? trigger.taskId : undefined;
        // Saved either way: the run record changed with the merge.
        this.mutatePlan(() => {
          if (result.outcome === 'merged' && !result.nothing) {
            this.conversation.append('assistant', taskId === undefined
              ? 'Ordewell setting: auto-merged at the end of the run'
              : `Ordewell setting: auto-merged for task ${this.store.get(taskId)?.order ?? taskId}`, { kind: 'system', actor: 'Ordewell setting' });
          }
          return true;
        });
        this.broadcast({ type: 'isolation_merge', result, trigger, ...this.mergeFeedback(result, endFollows) });
        this.discloseTrailer(result);
        this.announceClosed();
        // One the user's checkout alone stopped is looked at again by itself: nothing for the supervisor to do.
        if (result.outcome !== 'merged' && !waitedOut) this.supervision.observe({ kind: 'auto_merge_stopped', ...(taskId === undefined ? {} : { taskId }), detail: mergeStopped(result) });
      },
      onTookIn: (took) => this.conversation.tellTookIn(took),
      onAutoMergeHeld: ({ taskId, holders }) => {
        this.supervision.observe({ kind: 'auto_merge_held', taskId, taskIds: [...holders] });
      },
      onUsageLimitWait: ({ taskId, runner, resumeAt, cancelled, retried }) => {
        // A later try of a wait the supervisor heard of as it began is no news to it.
        if (!cancelled && !retried) this.supervision.observe({ kind: 'usage_limit', taskId, runner, resumeAt });
      },
      onRetryWait: ({ taskId, kind, resumeAt, why }) => {
        // Nobody may be watching, so the notify command hears of the wait once, however many tries follow.
        const task = this.store.get(taskId);
        const ref = task ? taskRefOf(this.store.planTasks, taskId) ?? `#${task.order}` : undefined;
        const reason = `It stopped: ${why}. It retries on its own from its saved session, first at ${resumeAt}, and goes on retrying until it gets through.`;
        this.escalationNotifier.announce({ id: `turn-retry:${taskId}:${resumeAt}`, kind: 'turn-retrying', reason, ...(task && ref ? { task: { id: taskId, ref, title: task.title } } : {}) });
        // The limit's own wait tells the supervisor of a usage limit.
        if (kind !== 'usage-limit') this.supervision.observe({ kind: 'turn_retry', taskId, resumeAt, detail: why });
      },
      onModelSwitched: (switched) => { void this.followRunnerModel(switched); },
      onTaskIdle: ({ taskId, idleSince, longSilenceMs, waiting }) => {
        this.supervision.observe({ kind: 'task_idle', taskId, detail: `${silenceDetail(idleSince, longSilenceMs)}${this.liveBelow(taskId)}`, ...(waiting ? { working: true as const } : {}) });
      },
      onTaskQuietOver: ({ taskId, untold }) => {
        if (this.supervision.quietOver(taskId)) untold();
      },
      // Advisory, as a quiet task's flag is (ADR-0018 W1): the supervisor weighs it, nothing stops.
      onTaskRunningLong: ({ taskId, runningLong }) => {
        this.supervision.observe({ kind: 'running_long', taskId, runningLong });
      },
      onRunClosed: () => { this.closedUnannounced = true; },
      onStartHeld: ({ taskId }) => this.supervision.startHeld(taskId),
      onWaitingOnUser: () => this.supervision.runIdle(),
      onIsolationHandoff: (handoff) => this.broadcast({ type: 'isolation_handoff', ...this.supervision.handoff(handoff) }),
      onExecutionComplete: () => {
        // What waited goes ahead of the run's close, as ahead of its end.
        this.events.flushStatus(this.plan);
        this.announceClosed();
        this.events.executionComplete(this.plan);
        this.supervision.runFinished();
      },
    }, {
      onRunStarted: ({ origin }) => {
        if (this.plan) this.trace = traceRun(this.config.traces, this.sessionId, this.store, this.parentTask);
        if (this.plan) this.supervision.runStarted(origin);
      },
      onTaskSettled: ({ taskId }) => {
        const task = this.store.get(taskId);
        if (task) this.supervision.taskSettled(task);
      },
    });
  }

  /**
   * Refresh the plan's task list from the store. LegacyPlanState.tasks is only
   * ever written from the store (here and by the relay before it announces),
   * and always as a detached copy: sharing the store's live
   * tree let a host that edits `plan.tasks` rewrite task state behind the
   * store's back.
   */
  private syncPlanTasks(): void {
    if (this.plan) this.store.writeTo(this.plan);
  }

  /** What became of the work the plan's tasks landed, read off its run as it stands now; see {@link observeLanded}. */
  private landedFates(): LandedFates {
    const { plan } = this;
    if (!plan) return {};
    const seen = observeLanded(plan.landed, this.runs.planIsolation?.run ?? null, this.runs.mergedRun, this.runs.lastClosed);
    if (seen) plan.landed = seen;
    return seen?.tasks ?? {};
  }

  /**
   * Work merged by hand is git's to tell, and nothing says when. Asked before a
   * planner turn only where a branch of the user's took landed work in, or let
   * it go, since the last look, which is one call: each landed task costs git a
   * few. What a closed run
   * merged is one call for all of it, since a merge can be reset away.
   * Undefined with nothing landed, so such a turn waits for nothing.
   */
  private lookAtLanded(): Promise<void> | undefined {
    const { plan } = this;
    if (!plan) return undefined;
    const run = this.runs.planIsolation?.run;
    const fates = this.landedFates();
    const merged = this.store.allTasks.filter(({ id }) => (fates[id] === 'merged' || fates[id] === 'undone') && !run?.tasks[id]);
    const looks = [
      ...(run && Object.values(run.tasks).some((record) => record.status === 'merged') ? [this.lookInUserBranch(run)] : []),
      ...(merged.length > 0 ? [this.lookForTakenOut(plan, merged)] : []),
    ];
    return looks.length > 0 ? Promise.all(looks).then(() => undefined) : undefined;
  }

  private async lookForTakenOut(plan: LegacyPlanState, merged: readonly Readonly<Task>[]): Promise<void> {
    const out = await this.runs.tasksTakenOut(merged);
    if (!out || !plan.landed) return;
    // One that ran again while git was asked is its new run's to say.
    const asked = merged.map(({ id }) => id).filter((id) => plan.landed?.tasks[id] === 'merged' || plan.landed?.tasks[id] === 'undone');
    plan.landed = takenOutLanded(plan.landed, asked, out);
  }

  private async lookInUserBranch(run: IsolationRun): Promise<void> {
    const landed = this.store.allTasks.filter(({ id }) => run.tasks[id]?.status === 'merged');
    const out = landed.every((task) => landingsKept(task).length > 0) ? await this.runs.tasksTakenOut(landed) : null;
    // One that any branch of the user's holds may leave the one its run started on, or reach it, unseen by that call.
    const outside = out && landed.every(({ id }) => out.has(id));
    const heads = outside ? {} : await this.runs.checkedOutHeads().catch((): null => null);
    const at = heads && JSON.stringify([run.id, landed.map(({ id }) => id), out && [...out], heads]);
    if (at !== null && at === this.landedLookedAt) return;
    await this.orchestrator.lookAtLanded();
    this.landedLookedAt = at;
  }

  /** Persists PlanStore state to disk, through {@link SessionSaves}: PlanStore is the single authority. */
  private write(plan: LegacyPlanState): void {
    this.syncPlanTasks();
    plan.isolation = this.runs.planIsolation ?? undefined;
    plan.mergedRun = this.runs.mergedRun ?? undefined;
    this.landedFates();
    plan.plannerUsage = this.usage.snapshot();
    plan.contextWindows = this.windows.snapshot();
    // What supervision remembers is read here, at the one save seam, so it is
    // written in the same save as the action that changed it (ADR-0029).
    plan.supervision = this.supervision.snapshot();
    if (this.plannerValue) plan.planner = { ...this.plannerValue };
    if (this.runnerListValue) plan.enabledRunners = [...this.runnerListValue];
    plan.lastUpdated = new Date().toISOString();
    this.save(plan, this.goal, this.stateRoot, this.currentSessionId);
  }

  /** A new plan on a long-lived Session gets its own persisted identity (unless the host fixed one). */
  /**
   * A goal's files were uploaded to the session id the surface knew, which the
   * goal may have just replaced with a fresh one: they go with it. The id left
   * behind was never saved, so nothing else names its copies.
   */
  private carryGoalAttachments(uploadedTo: string, attachments: readonly Attachment[]): void {
    if (uploadedTo === this.currentSessionId) return;
    const from = { baseDir: this.stateRoot, sessionId: uploadedTo };
    copyAttachments(from, { baseDir: this.stateRoot, sessionId: this.currentSessionId }, attachments);
    if (!hasSavedSession(uploadedTo, this.stateRoot)) removeAttachments(from);
  }

  private remintSessionId(): void {
    if (this.hostSessionId) return;
    this.currentSessionId = mintSessionId();
    // The session left is no longer open here; the new one is claimed at its first save.
    this.lease.release();
  }

  /**
   * Null while this Session may save its session and run in its isolation
   * run; otherwise the host that holds it (ADR-0049). Claims the lease when
   * no live host holds it, as a new session's first save does.
   */
  heldElsewhere(): SessionHeld | null {
    if (this.leaseReleased) return null;
    return this.lease.hold(this.currentSessionId, this.stateRoot);
  }

  /** Work on the session this Session has open is refused while another host holds it (ADR-0049 L5). */
  private refuseHeld(): void {
    const held = this.heldElsewhere();
    if (held) throw new SessionHeldError(held);
  }

  /**
   * A new plan under the host's fixed id writes that session's file: refused
   * before any planner turn while another host has it open (ADR-0049). A
   * minted id is new, and is claimed at its first save.
   */
  private claimHostSession(): void {
    if (this.hostSessionId) this.lease.claim(this.hostSessionId, this.stateRoot);
  }

  /**
   * Another host took the session over, judging this one gone (ADR-0049). Its
   * runners must not work on beside that host's, in the worktrees that host
   * now prepares, so the run here stops. The planner turn is abandoned, not
   * only stopped: a backend can still answer past a stop, and that reply would
   * write a PRD into the checkout that host now holds. What waits behind it
   * stays, for the gate to refuse with the hold's own reason (L5).
   */
  private leaseLost(held: SessionHeld): void {
    this.saves.heldBy(held);
    this.notice('error', describeLost(held));
    if (this.stopOwed) this.stopRun();
    this.conversation.abandonTurn();
    if (held.holder.deleted) this.closeDeleted(this.currentSessionId);
  }

  /** Told apart from the save or heartbeat that found it, which a host dropping this Session would pull the ground from under. */
  private closeDeleted(sessionId: string): void {
    const { stateRoot } = this;
    setImmediate(() => {
      // The user may have moved this Session on to another by now.
      if (!this.closed && this.currentSessionId === sessionId) this.onDeletedElsewhere?.();
      void this.childPlans.stopEvery().then(() => this.orchestrator.allGone()).catch(() => undefined).then(() => finishDelete(sessionId, stateRoot));
    });
  }

  /** Something of the run would go on if left: work, a resume, a start on its way, or a loop a retry would carry on (ADR-0045 L5). */
  private get stopOwed(): boolean {
    return this.isExecuting || this.orchestrator.isRunning || this.orchestrator.awaitsResume || this.orchestrator.startsPending || this.orchestrator.loopCarried;
  }

  /**
   * The plan scope ends: everything that belongs to the plan this Session
   * holds goes, so nothing of it reaches the next one — a new plan, another
   * session adopted, or the Session closed. Its run is stopped, the planner
   * turn in flight is abandoned with everything it held, and the
   * conversation, supervision, usage ledger, execution log and planner
   * prompts are cleared. A new plan on the same
   * Session keeps the scopes the user granted (`keepGrants`); a session
   * boundary does not (ADR-0008).
   */
  private dropPlanScope({ keepGrants = false }: { keepGrants?: boolean } = {}): void {
    this.saves.settle();
    this.escalationNotifier.hush();
    // A turn waiting at the planner gate belongs to this scope too: let open
    // later, it would plan the old goal in whatever scope is held by then.
    this.gate.endAll(() => new PlannerTurnDiscardedError());
    // A start still opening its run belongs to this plan: let through, it would claim a task of the next one that shares its id.
    if (this.stopOwed) this.stopRun();
    this.conversation.abandonTurn();
    this.turns.abandon();
    this.supervision.reset();
    this.conversation.reset();
    // A tree is its root session's: the next one reads its own log, if it has one.
    this.funds.letGo();
    // Totals belong to the plan they were recorded under; a fresh plan starts
    // its ledger from zero so the previous session's line never lingers.
    this.usage.clear();
    this.windows.clear();
    // A prompt raised by the turn we are abandoning has nobody left to serve;
    // denying it unblocks the old research loop instead of stranding it.
    this.approvals.clear(isPlannerApproval);
    if (!keepGrants) this.approvalPolicy.reset();
    this.store.clearLog();
    this.sentHandoff = null;
    this.closedUnannounced = false;
  }

  /** The handoff a settled run with landed work owes the user, unmarked; null while a run is open or nothing landed. */
  private owedHandoff(): IsolationHandoff | null {
    const handoff = this.runs.view()?.handoff;
    return !this.runs.isOpen && handoff?.landed.length ? handoff : null;
  }

  /**
   * A new plan starts from zero. Without this, a long-lived Session (VS Code
   * hosts exactly one) leaks the previous session's tasks into the per-turn
   * plan block — the model is told they are the CURRENT plan and re-presents
   * them as its draft.
   */
  private beginFreshPlan(opts: { keepGrants?: boolean } = {}): void {
    this.dropPlanScope(opts);
    this.orchestrator.loadPlan([], undefined, false, NO_NUMBERS);
    void this.runs.adopt(null);
    this.escalationNotifier.baseline([]);
  }

  /** The fresh plan of a goal its gate let in, which keeps the lease that gate took (ADR-0055 D18). */
  private beginFreshPlanForTurn(): void {
    this.gate.carry(() => this.beginFreshPlan({ keepGrants: true }));
  }

  /**
   * Return the Session to a blank slate — hosts call this on "new session".
   * Everything scoped to the old session goes: the live AI conversation, plan,
   * goal, tasks, execution log, pending turns, approved scopes, model cache,
   * and (unless the host fixed one) the persisted identity, so nothing can
   * bleed into the next session.
   */
  reset(): void {
    this.saves.settle();
    // Null the plan first so orchestrator-stop observer callbacks
    // (onTaskChanged → status_update) no-op instead of broadcasting the
    // dying session's tasks.
    this.plan = null;
    this.goal = '';
    this.beginFreshPlan();
    this.catalog.reset();
    this.remintSessionId();
    this.fsAdapter.endSession?.();
  }

  /** What a planner may assign right now; see {@link SessionCatalog.live}. */
  liveCatalog(runners?: readonly RunnerId[]): Promise<TaskQueryCatalog> {
    return this.catalog.live(runners);
  }

  get planState(): LegacyPlanState | null { return this.plan; }

  /**
   * The live plan in the shape a saved session is read back as. The disk
   * boundary fails an `in_progress` task — nothing is running when a session
   * comes off a file — so a surface that re-reads the plan mid-run must come
   * here instead, or every task it is watching reads as interrupted.
   * An archived snapshot carries the task as it is now: a retry or continue
   * keeps the archive while the live task runs on and spends more.
   */
  get currentPlanState(): PlanState | null {
    if (!this.plan) return null;
    // An entry whose task left the plan, or whose id another task has now, is no row of the list.
    const executionLog = this.store.getExecutionLog().flatMap((s) => {
      const task = this.store.get(s.id);
      return task?.order === s.order ? [{ ...s, ...task, position: this.store.placeOf(s.id) }] : [];
    });
    const logged = new Set(executionLog.map((s) => s.id));
    const placed = placedTasks(this.store.planTasks as readonly Task[]);
    const pendingTasks = placed.filter((t) => !logged.has(t.id));
    const record = { ...approvalRecordOf(this.plan), taskNumbers: this.store.numbers };
    if (executionLog.length === 0 && !this.orchestrator.isRunning) {
      return { phase: 'planning', history: [], message: '', pendingTasks, ...record };
    }
    return {
      phase: 'executing',
      history: [],
      message: '',
      executionLog,
      pendingTasks,
      goal: this.goal,
      runners: this.plan.runners,
      status: this.plan.status,
      ...record,
    };
  }

  get currentGoal(): string { return this.goal; }
  /**
   * A task is running right now. Deliberately live work, not the scheduler's
   * armed flag: a run paused on a user task, a hold or a cancellation has
   * nothing executing, and reporting it as executing is what left the plan
   * unstartable after its last live task was cancelled. See
   * {@link TaskOrchestrator.hasLiveWork}: a spawned runner, not merely an armed scheduler.
   */
  get isExecuting(): boolean { return this.orchestrator.hasLiveWork; }

  /**
   * The run has not settled: an attempt at work, a start pending, or a landing
   * or Merge all under way. While it holds, so does its landing branch (ADR-0062 G7).
   */
  get runIsLive(): boolean { return this.runOpening !== null || this.orchestrator.startsAdmitted || this.orchestrator.movesUnasked || this.orchestrator.isMerging; }

  /**
   * Nothing goes on before a person acts: no task is at work, one whose runner
   * waits for them not counted, none can start, and no planner turn answers or
   * comes by itself. What only holds up a part of the plan is told to a phone
   * once this holds (ADR-0088). A child plan at work counts as its task's work.
   */
  get waitsForPerson(): boolean {
    if (this.plannerGoesOn || this.runOpening !== null || this.orchestrator.startsAdmitted || this.orchestrator.isMerging) return false;
    const asking = this.escalations().flatMap(({ task, plan }) => (task && !plan ? [task.id] : []));
    return this.orchestrator.standsBut(new Set(asking));
  }

  /** The usage limits this run stands still on, those of the plans below it too; see {@link RunLimit}. */
  get limited(): RunLimit | undefined { return this.plan ? runLimitOf(this.limitsStoodOn() ?? []) : undefined; }

  /**
   * As {@link limited}, one by one, and null while something is at work here or
   * below. The planner's own limit counts where the run is its to carry: at the
   * root's Act and in a child plan. Below Act nothing waits on what it answers.
   */
  private limitsStoodOn(): readonly LimitReset[] | null {
    if (this.isPlannerBusy || this.turns.turnRunning || this.runOpening !== null) return null;
    const planner = this.supervisorActs || this.position.answersToParent ? this.turns.limitWait() : undefined;
    // A wake about to open a turn may change what runs; one held by the guard, a retry or a context pause is no work.
    if (!planner && this.supervision.wakeOwed && this.supervisorAwayUntil === undefined && !this.plan?.plannerContextPause) return null;
    const tasks = this.orchestrator.limitsStoodOn((taskId) => {
      const child = this.store.get(taskId)?.runnerSessionId;
      return child === undefined ? null : this.children.limitsOf(child);
    });
    return tasks && planner ? [...tasks, planner] : tasks;
  }

  /** Unlike {@link plannerAtWork}, a wake no turn will carry before a person acts is none, and a turn that a reset or a retry brings back is one. */
  private get plannerGoesOn(): boolean {
    if (this.isPlannerBusy || this.turns.turnRunning) return true;
    if (this.plan?.plannerContextPause) return false;
    if (this.plan?.plannerResend) return this.plan.plannerResend.at !== undefined;
    return this.supervision.wakeOwed || this.supervision.retryAt !== undefined;
  }

  /**
   * A person's git action on this run's landing branch, as one line of the
   * timeline (ADR-0062 G6). The action has happened by now, so a failed save
   * is said rather than thrown.
   */
  recordUserAction(text: string, at: string = new Date().toISOString()): void {
    this.mutatePlan(() => {
      this.conversation.recordUserAction(text, at);
      return true;
    }, undefined, 'after');
  }

  /** The lines a host that does not hold this session left for it, folded into the timeline (ADR-0062 G6). */
  foldUserActions(): void {
    if (!this.plan) return;
    for (const line of takeUserActions(this.currentSessionId, this.stateRoot)) this.recordUserAction(line.text, line.at);
  }
  get status(): 'approved' | 'running' | 'completed' { return this.orchestrator.status; }

  /**
   * Ask a planner recorded signed out again, as a turn's admission asks it,
   * for a host that judges {@link assertPlannerReady} before it replaces a
   * live session (ADR-0052). Null when there is nothing to ask, so that
   * judgment stays in the tick it was made.
   */
  askPlannerSignIn(): Promise<void> | null {
    return this.gate.ask();
  }

  /** The planner's agent while this workspace's record says it is signed out and the host can ask it; null otherwise. */
  private signedOutPlanner(): string | null {
    if (!this.signIn) return null;
    const runner = runnerForProvider(this.config.aiProvider);
    return runner && recordedRunnerAuth(runner, this.workspace)?.state === 'signed-out' ? runner : null;
  }

  /**
   * Ask the agent for current evidence, which its probe records: a status
   * command answers for itself, a status-less ACP agent by its handshake, and
   * an ask that gets no answer leaves the record as it was (ADR-0052).
   */
  private async askSignIn(runner: string): Promise<void> {
    const signIn = this.signIn;
    if (!signIn) return;
    await verifyRunnerSignIn(runner, { installation: signIn.installation, resolver: signIn.resolver ?? this.modelResolver, ...(signIn.manifests ? { manifests: signIn.manifests } : {}) });
    if (recordedRunnerAuth(runner, this.workspace)?.state !== 'signed-out') await signIn.signedIn?.(runner);
  }

  /**
   * Throws {@link PlannerNotReadyError} when the planner this session's config
   * selects cannot plan. Judged on the session's own config, so a model
   * override sent with the request is the one judged; every planner turn
   * passes it, and a host may call it first to refuse before it builds on
   * the session.
   */
  assertPlannerReady(): void {
    // Read the record for this session's workspace: a daemon may serve several,
    // and another one's runner list must not decide this planner's login.
    const reason = plannerNotReadyFor(this.config, (runner) => recordedRunnerAuth(runner, this.workspace));
    if (reason) throw new PlannerNotReadyError(reason);
    // A node with no turn left cannot say so itself (ADR-0056 M5).
    const stopped = this.nodeRefusal();
    if (stopped) throw new Error(stopped);
    const refused = this.funds.admitTurn();
    if (refused) throw new Error(refused);
  }

  /**
   * Whether a planner turn — a reply, a compaction, plan generation — holds
   * the conversation, or one admitted waits at the planner gate to: a host
   * that read the wait as idle sent a follow-up as a new goal.
   */
  get isPlannerBusy(): boolean { return this.conversation.isTurnInFlight || this.gate.waiting; }

  /** A planner turn is answering, or one the run's news woke is about to: what it says may change what the run waits for. */
  get plannerAtWork(): boolean { return this.isPlannerBusy || this.turns.turnRunning || this.supervision.wakeOwed; }

  /**
   * The planner turn answering right now, if one is: a surface whose stream
   * lost that turn's end reads this back to tell a stale gate from a live one.
   */
  get plannerTurnId(): string | undefined { return this.conversation.currentTurnId; }

  /**
   * Stop the planner turn in flight. It still settles — a backend hands back
   * what it had — and ends as stopped. A turn still waiting at the planner
   * gate is stopped too, before it opens, and so is every message sent behind
   * either: the user stopped the planner, not one turn of it. False when
   * there was neither.
   */
  abortPlannerTurn(by?: PlanSender): boolean {
    // Before any turn it stops ends: its end must find the closing turn answered.
    this.supervision.plannerStopping();
    // The queue first, while the stopped turn still holds the conversation: its release must find nothing of the user's to open.
    const queued = this.turns.stopQueued(by);
    const inFlight = this.conversation.stopTurn();
    const waiting = this.gate.endAll(() => new PlannerTurnStoppedError());
    return inFlight || queued || waiting;
  }

  /**
   * One client's Stop (ADR-0084 M8): the planner stops, what that client had
   * queued comes back for its composer, and other clients' messages stay queued.
   */
  stopPlanner(by?: PlanSender): { cancelled: boolean; returned: string[]; returnedAttachments?: Attachment[] } {
    // Ahead of the stop, which drops the rest of this client's waiting messages without giving them back.
    const back = by ? this.turns.removeOf(by) : [];
    // Their files come back with their words, in the order sent, for the composer to send again.
    const files = back.flatMap((b) => b.attachments ?? []);
    return {
      cancelled: this.abortPlannerTurn(by) || back.length > 0,
      returned: back.map((b) => b.text),
      ...(files.length > 0 ? { returnedAttachments: files } : {}),
    };
  }

  /**
   * A message typed behind a turn: queued where every client sees it, and sent
   * with what else waits once the turn is over. It answers no one: the stream
   * says what becomes of it. Its id, unless it waits behind an opening that has
   * none to give yet.
   */
  queuePrompt(text: string, options?: GeneratePlanOptions): string | undefined {
    this.userSurface.heard(options?.surface);
    const input = this.userInput(text, options);
    this.unattendedGoal = false;
    const held = this.opening?.held;
    if (held) {
      held.push({ input, forced: false, queued: true, resolve: () => {}, reject: () => {} });
      return undefined;
    }
    if (!this.plan) throw new Error('No planning conversation to continue');
    return this.turns.queue(input);
  }

  /** Take a message out of the queue, whoever queued it; what it said with its files, or undefined once a turn has it. */
  unqueuePrompt(id: string): HeldPrompt | undefined {
    return this.turns.remove(id);
  }

  /** What waits in the queue every client is shown. */
  queuedPrompts(): QueuedPlannerMessage[] {
    return this.turns.waitingMessages();
  }

  /** Hear each change of {@link queuedPrompts}. */
  onQueueChange(listener: () => void): { dispose(): void } {
    this.queueListeners.add(listener);
    return { dispose: () => { this.queueListeners.delete(listener); } };
  }

  private userInput(text: string, options: GeneratePlanOptions | undefined): PlanTurnInput {
    // Checked here too, not only at the daemon's routes: a surface that holds the session itself passes none.
    checkAttachmentCount(options?.attachments?.length ?? 0);
    return {
      source: 'user', ...this.resolveSkillInvocation(text), signal: options?.signal,
      ...(options?.sender ? { sender: options.sender, typed: text } : {}),
      ...(options?.from ? { from: options.from } : {}),
      ...(options?.attachments?.length ? { attachments: [...options.attachments] } : {}),
    };
  }

  /**
   * The runners a first turn may plan for. None requested means every offered
   * one, read here, after the planner gate: until the installed-agent probe
   * answers, the enabled default is a stale guess a request must not freeze.
   */
  private chosenRunners(requested: RunnerId[] | undefined): RunnerId[] {
    const offered = this.catalog.offeredRunners();
    const chosen = requested ? requested.filter((r) => offered.includes(r)) : offered;
    if (chosen.length === 0) throw new Error(noRunnerEnabled(offered, this.catalog.withheld().map((w) => w.reason)));
    return chosen;
  }

  /**
   * What a new goal passes once its gate admitted it: a runner to plan for,
   * and under a host's fixed id that session's hold, which the gate leaves
   * to the goal (ADR-0049 L5).
   */
  private goalRunners(requested: RunnerId[] | undefined): RunnerId[] {
    const chosen = this.chosenRunners(requested);
    this.claimHostSession();
    return chosen;
  }

  /** Whether a first turn for `requested` would be refused for want of an enabled runner: a host calls it before it replaces a live session. */
  assertRunnersEnabled(requested: RunnerId[] | undefined): void {
    this.chosenRunners(requested);
  }

  async generatePlan(goal: string, runners?: RunnerId[], options?: GeneratePlanOptions): Promise<LegacyPlanState> {
    // A new goal replaces whatever still waits to open: the latest intent wins.
    this.gate.endAll(() => new PlannerTurnDiscardedError());
    const generated = await this.gate.admit('goal', options?.signal, () => {
      // Before the plan scope is dropped, so a refusal leaves the plan held now as it was.
      const chosenRunners = this.goalRunners(runners);
      this.plan = null;
      this.goal = goal;
      this.remintSessionId();
      this.beginFreshPlanForTurn();
      this.unattendedGoal = false;
      return this.generateFor(goal, chosenRunners, options?.signal);
    });
    if (this.orchestrator.startsPending) await this.saves.control(() => this.orchestrator.tick());
    return generated;
  }

  /** The planner's one-shot generation of a plan for `goal`, adopted as the session's plan. */
  private generateFor(goal: string, chosenRunners: RunnerId[], signal: AbortSignal | undefined): Promise<LegacyPlanState> {
    return this.conversation.hold(signal, async (turn) => {
      const { modelsByRunner, runnerModes } = await this.catalog.planning(chosenRunners);
      const modes = { ...plannerModesFrom(this.autonomous()), isolatedExecution: await this.runs.plannerLayout(), taskSkills: this.workspaceSkills(), parallelLimit: this.config.maxParallelSessions };
      const subagents = new SubagentRuns();

      const { skillWarnings = [], ...plan } = await this.planner.generate({
        goal,
        runners: chosenRunners,
        modelsByRunner,
        runnerModes,
        autonomousDefault: this.autonomous(),
        fs: this.fsAdapter,
        fetcher: this.fetcher,
        onProgress: (p) => {
          subagents.observe(p);
          this.events.progress(p);
        },
        signal: turn.signal,
        perRunnerAllowlist: this.catalog.allowlist(),
        modes,
      });
      if (turn.abandoned) throw new PlannerTurnDiscardedError();

      // Part of the plan as it is adopted, like the research the planner returned.
      plan.researchLog = subagents.foldInto(plan.researchLog ?? []);
      this.plan = plan;
      this.mutatePlan(() => {
        this.conversation.recordSkillWarnings(skillWarnings, plan.generatedAt);
        this.orchestrator.loadPlan(plan.tasks, plan.runners);
        this.store.resetForRun({ preserveCompleted: false });
        this.adoptResearch([]);
        return true;
      });
      for (const warning of skillWarnings) this.notice('warn', warning);
      return plan;
    });
  }

  /**
   * Kick off the planner conversation (ADR-0002): research + the first planner
   * message. The conversation itself — transcript, live model context, turn
   * settlement — is {@link PlannerConversation}'s; the Session hosts it.
   */
  async startPlanning(goal: string, runners?: RunnerId[], options?: GeneratePlanOptions): Promise<LegacyPlanState> {
    checkAttachmentCount(options?.attachments?.length ?? 0);
    this.userSurface.heard(options?.surface);
    // A new goal replaces whatever still waits to open: the latest intent wins.
    this.gate.endAll(() => new PlannerTurnDiscardedError());
    const pending: PendingOpening = { held: [] };
    this.opening = pending;
    let opened: Promise<{ landed: LegacyPlanState; effects: TurnEffects }>;
    let draft: LegacyPlanState | null = null;
    const attachments = options?.attachments ?? [];
    const sent = {
      ...this.resolveSkillInvocation(goal), ...(options?.from ? { from: options.from } : {}),
      ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
    };
    try {
      // Wrapped: what this waits on is the opening's admission, not the opening.
      ({ opened } = await this.gate.admit('goal', options?.signal, () => {
        const chosenRunners = this.goalRunners(runners);
        this.plan = null;
        this.goal = goal;
        const uploadedTo = this.currentSessionId;
        this.remintSessionId();
        if (attachments.length > 0) this.carryGoalAttachments(uploadedTo, attachments);
        this.beginFreshPlanForTurn();
        this.unattendedGoal = options?.unattended === true;

        const now = new Date().toISOString();
        draft = { tasks: [], generatedAt: now, status: 'draft', runners: chosenRunners, lastUpdated: now };
        this.plan = draft;
        // Admitted, the goal is sent: saved now, so every surface lists the session while its first turn runs (ADR-0029).
        this.turns.opened({ source: 'user', ...sent });
        const opening = () => {
          // Read inside the turn, the one this goal opens: no other turn of the session is unattended.
          this.unattendedTurn = options?.unattended ? this.conversation.currentTurnId : undefined;
          return this.conversationOpening(chosenRunners, { autorun: !options?.unattended });
        };
        return { opened: this.openTurn(() => this.conversation.start(sent, opening, options?.signal, () => this.turns.openingTaken())) };
      }));
      options?.admitted?.();
    } catch (err) {
      // What was sent behind an opening that never opened shares its end: a
      // stop, a newer goal, a refusal its sender must hear as the goal's.
      if (this.opening === pending) this.opening = null;
      for (const held of pending.held ?? []) held.reject(err);
      throw err;
    }
    // The opening holds the conversation now, so what waited for it queues behind it, in order.
    const held = pending.held ?? [];
    pending.held = null;
    for (const h of held) {
      if (h.queued) this.turns.queue(h.input);
      else this.turns.follow(h.input, h.forced).then(h.resolve, h.reject);
    }
    try {
      const { landed, effects } = await opened;
      if (!options?.unattended) this.autorunSubmitted(effects);
      if (this.orchestrator.startsPending) await this.saves.control(() => this.orchestrator.tick());
      return landed;
    } catch (err) {
      // A newer goal or another session replaced this one's plan: what this opening sent is not that plan's.
      const plan = this.plan;
      if (!plan || plan !== draft || this.opening !== pending) throw err;
      if (err instanceof PlannerContextPausedError) {
        this.turns.waitOnPause();
        return plan;
      }
      if (err instanceof PlannerUsageLimitError) {
        this.turns.waitOnLimit(err.answered === true);
        return plan;
      }
      this.keepUnansweredOpening(err);
      throw err;
    } finally {
      if (this.opening === pending) this.opening = null;
    }
  }

  /**
   * The opening failed, or was stopped, after its goal was admitted: the
   * session it was saved in stays, its goal the first message and the
   * failure after it, for the user to read and answer (a reply replays the
   * goal), on every surface and on reload.
   */
  private keepUnansweredOpening(err: unknown): void {
    const goal = this.turns.openingEnded();
    if (!goal) return;
    const failure = err instanceof PlannerTurnStoppedError ? undefined : (err instanceof Error ? err.message : String(err)) || 'The planner\'s first turn failed.';
    this.mutatePlan(() => {
      this.conversation.recordUnansweredOpening({ text: goal.text, skills: goal.skills ?? [], ...(goal.from ? { from: goal.from } : {}) }, goal.timestamp, failure);
      return true;
    });
  }

  /**
   * A message sent while the conversation's opening is pending answers it, so
   * it goes after it rather than replacing the goal or being refused: held
   * while the opening waits at the planner gate — there is no conversation
   * yet to queue it on — and queued behind it once it holds the conversation.
   * Null with no opening pending.
   */
  private behindOpening(input: PlanTurnInput, forced = false): Promise<LegacyPlanState> | null {
    const pending = this.opening;
    if (!pending) return null;
    const held = pending.held;
    if (!held) return this.turns.follow(input, forced);
    return new Promise((resolve, reject) => {
      held.push({ input, forced, resolve, reject });
    });
  }

  /**
   * Every subsequent user reply in the planning conversation — clarifying
   * answers, outline confirm, a message during a run. One branch, no phase
   * ladder: each is a live planner turn (ADR-0029), taken at once, or with
   * whatever else arrives during the turn in flight by the next one.
   */
  async continueConversation(userMessage: string, options?: GeneratePlanOptions): Promise<LegacyPlanState> {
    this.userSurface.heard(options?.surface);
    const input = this.userInput(userMessage, options);
    this.unattendedGoal = false;
    const behind = this.behindOpening(input);
    if (behind) return behind;
    if (!this.plan) throw new Error('No planning conversation to continue');
    return this.turns.enqueue(input);
  }

  /**
   * Send now in the planner chat (ADR-0023): stop the planner turn in flight
   * and answer `text` in the turn that replaces it, ahead of anything waiting.
   * Turn-scoped — the run's tasks carry on untouched, and what the stopped
   * turn deferred is settled as for any stop. With no turn in flight it is a
   * plain {@link continueConversation}.
   */
  async forceSendPrompt(text: string, options?: GeneratePlanOptions): Promise<LegacyPlanState> {
    this.userSurface.heard(options?.surface);
    const own = options?.attachments ?? [];
    // Before the queue is taken: a refused message leaves it as it was.
    checkAttachmentCount(own.length);
    this.unattendedGoal = false;
    // As much of the queue as the message's files leave room for; the rest waits behind it.
    const taken = options?.takeQueued ? this.turns.takeAll(MAX_ATTACHMENTS_PER_MESSAGE - own.length) : undefined;
    const said = text.trim() !== '' || own.length > 0;
    // Everything queued, a line each in the order sent, then what this client typed (ADR-0017 Q2).
    const whole = [...(taken?.texts ?? []), ...(text.trim() ? [text] : [])].join('\n');
    const attachments = [...(taken?.attachments ?? []), ...own];
    // Files with no words are a message too.
    if (!whole.trim() && attachments.length === 0) {
      if (!this.plan) throw new Error('No planning conversation to continue');
      return this.plan;
    }
    const from = mergeLabels([...(taken?.from ?? []), ...(said ? [options?.from] : [])]);
    const input = this.userInput(whole, { ...options, ...(from ? { from } : {}), attachments });
    // Before the opening opens there is no turn to stop: it goes first behind it.
    if (!this.opening?.held && !this.plan) throw new Error('No planning conversation to continue');
    const sent = this.opening?.held ? this.behindOpening(input, true)! : this.turns.forceSend(input);
    taken?.answer(sent);
    return sent;
  }

  /**
   * Copy this conversation and its task list into a new persisted session and
   * answer its id. This session is untouched — not even its live planner
   * context, so the original carries on exactly where it was. The fork holds
   * no run (see {@link forkPlanState}); a host adopts it like any saved
   * session, and its first message replays the copied transcript.
   */
  forkConversation(): ConversationFork {
    if (!this.plan) throw new ConversationEditError('No planning conversation to fork');
    return this.saveFork(this.conversation.clone());
  }

  /**
   * Fork the conversation from just before a user message (a transcript
   * position from {@link rewindTargets}): the fork holds everything said
   * before it and the current task list, like {@link forkConversation}, and
   * this session keeps its whole history. The message's full text comes back
   * so a surface can offer it for resending.
   */
  rewindConversation(userMessageIndex: number): ConversationRewind {
    if (!this.plan) throw new ConversationEditError('No planning conversation to rewind');
    const { dialogue, rewoundMessage, rewoundAttachments } = this.conversation.cloneBefore(userMessageIndex);
    // The rewound message's files go too: the fork is where it is sent again.
    return { ...this.saveFork(dialogue, rewoundAttachments), rewoundMessage, ...(rewoundAttachments ? { rewoundAttachments } : {}) };
  }

  private saveFork(dialogue: ForkedDialogue, alsoAttached: readonly Attachment[] = []): ConversationFork {
    const sessionId = mintSessionId();
    const plan = forkPlanState(this.plan!, this.store.planTasks, dialogue, new Date().toISOString(), { planner: this.plannerValue, enabledRunners: this.runnerListValue, taskNumbers: this.store.numbers });
    // Before the save: a fork is listed only once the files its transcript and its tasks name are its own.
    // A rewind keeps the tasks as they are, so a task may hold a file sent after the message it rewound to.
    const attachments = [
      ...dialogue.conversationHistory.flatMap((m) => m.attachments ?? []),
      ...alsoAttached,
      ...flattenTasks(plan.tasks).flatMap((t) => t.attachments ?? []),
    ];
    if (attachments.length > 0) {
      copyAttachments({ baseDir: this.stateRoot, sessionId: this.currentSessionId }, { baseDir: this.stateRoot, sessionId }, attachments);
    }
    this.save(plan, this.goal, this.stateRoot, sessionId);
    return { sessionId, goal: this.goal, workspace: this.workspace };
  }

  /**
   * Condense the conversation on the user's say-so: a hidden planner turn
   * summarises it, and the summary stands in for everything but the last two
   * exchanges in the planner's context, the transcript keeping every message.
   * Conversation only — the tasks, and any run
   * executing them, are untouched. Atomic: a failed or stopped turn changes
   * nothing.
   */
  async compactConversation(signal?: AbortSignal): Promise<ConversationCompaction> {
    if (!this.plan) throw new ConversationEditError('No planning conversation to condense');
    const compaction = await this.gate.admit('session', signal, () => this.conversation.compact(signal));
    // The backend's live context is gone: the next prompt replays the
    // condensed context, so the size of the last call before it says
    // nothing of how full that prompt is. It is a reset with no size stated,
    // like a runner's compaction that reports none.
    const usage = this.usage.snapshot();
    if (usage.lastPromptTokens !== undefined) {
      this.usage.record({
        source: usage.source ?? this.config.aiProvider,
        ...(usage.model ? { model: usage.model } : {}),
        compacted: true,
      });
      // The compaction has landed and is saved: what fails now is only the meter's save.
      this.saves.after();
      this.broadcast(this.usage.message());
    }
    return compaction;
  }

  /**
   * Keep a file a person attached in this session's attachments, checked as
   * the daemon's upload route checks it; a message then names what this answers.
   */
  attach(upload: AttachmentUpload): Attachment {
    return storeAttachment(this.attachmentPlace, upload);
  }

  /** The files a message names (as a client sent them), as this session holds them; see `attachedFiles`. */
  attachedFiles(refs: unknown): Attachment[] {
    return attachedFiles(this.attachmentPlace, refs);
  }

  /** `text` as a running task reads it with the files it was sent with: each named after it by its path, since a runner takes words alone mid-turn. */
  withFiles(text: string, refs: unknown): string {
    return placeFiles(text, turnFiles(this.attachmentPlace, this.attachedFiles(refs))).text;
  }

  private get attachmentPlace(): AttachmentPlace {
    return { baseDir: this.stateRoot, sessionId: this.currentSessionId };
  }

  /**
   * Delete every file the session's messages were sent with. Each message
   * keeps its words and says what it was sent with, `[image removed: <name>]`;
   * the planner's live context, which may hold what it read, is left as it is.
   * A task handed one keeps naming it, as after a trim: its runner is told the
   * file was removed, never its path, and no other task can be handed it.
   * Refused while a turn may be reading them.
   */
  removeAttachments(): LegacyPlanState {
    if (!this.plan) throw new ConversationEditError('No planning conversation to remove attachments from');
    if (this.conversation.isTurnInFlight) throw new ConversationBusyError('remove attachments');
    this.plan.conversationHistory = attachmentsRemoved(this.plan.conversationHistory ?? []);
    // Saved before the files go: a transcript never names one that is not there.
    this.saves.after();
    removeAttachments(this.attachmentPlace);
    return this.plan;
  }

  rewindTargets(): RewindTarget[] {
    return this.conversation.rewindTargets();
  }

  /**
   * A plan the planner submitted through its tool, already checked against
   * the live catalog: committed now, in the turn the call was made in
   * (ADR-0022 P2), and answered with the tasks it holds.
   */
  private async submitPlanFromTool(tasks: Task[], turn: string | undefined): Promise<PlanEditOutcome> {
    if (!this.plan) return { ok: false, errors: [{ field: 'tasks', message: 'No planning turn is open to take the plan.' }] };
    const committed = await this.conversation.commitFromTool({ kind: 'plan', tasks }, turn);
    if (!committed.ok) return committed;
    const { adjustments, landedAs } = committed.passed;
    const otherIds = [...landedAs ?? []].map(([wrote, id]) => `"${wrote}" is "${id}"`);
    const warnings = [
      ...committed.passed.warnings ?? [],
      ...(otherIds.length > 0 ? [`An id that was used before, or reads as a task's number, is not given to a new task: ${otherIds.join(', ')}.`] : []),
    ];
    return { ok: true, summary: [], coerced: adjustments, warnings, tasks: this.taskHeads(flattenTasks(this.store.planTasks)) };
  }

  /**
   * A task edit the planner made through its tool, checked against the live
   * catalog and committed now, in the turn the call was made in, as a batch
   * of its own: whole or not at all, against the plan as it stands
   * (ADR-0022 P2). An edit to a running or completed task is refused, with
   * what would be accepted. Answered with the tasks it added and the task
   * each handle it gave names, for a later call to read or start them by.
   */
  private async editPlanFromTool(ops: TaskOp[], turn: string | undefined): Promise<PlanEditOutcome> {
    const refuse = (message: string): PlanEditOutcome => ({ ok: false, errors: [{ message }] });
    await this.liveCatalog();
    if (this.conversation.currentTurnId !== turn) return refuse(PLANNER_TURN_ENDED);
    if (!this.plan || this.store.planTasks.length === 0) return refuse('There is no plan to edit yet: submit one with submit_plan.');
    const committed = await this.conversation.commitFromTool({ kind: 'task_ops', ops }, turn);
    if (!committed.ok) return committed;
    const { summary, adjustments, warnings, handles } = committed.passed;
    const known = new Set(flattenTasks(committed.before).map((t) => t.id));
    const added = flattenTasks(this.store.planTasks).filter((t) => !known.has(t.id));
    const named = [...handles].flatMap(([name, id]) => {
      const task = this.store.get(id);
      return task ? [[name, this.taskHeads([task])[0]] as const] : [];
    });
    const stillStanding = this.editedWhileStanding(committed.before);
    return {
      ok: true, summary, coerced: adjustments, warnings: stillStanding.length > 0 ? [...(warnings ?? []), ...stillStanding] : warnings, tasks: this.taskHeads(added),
      ...(named.length > 0 ? { handles: Object.fromEntries(named) } : {}),
    };
  }

  /**
   * A prompt edit to a failed or held task starts nothing, which a model can
   * read the other way and end its turn on (ADR-0029): the edit's answer says
   * the task still stands as it did, and what runs it as edited.
   */
  private editedWhileStanding(before: readonly Task[]): string[] {
    const was = new Map(flattenTasks([...before]).map((t) => [t.id, t.prompt]));
    const plan = this.store.planTasks;
    const waits = this.orchestrator.planStartWaits();
    return flattenTasks(plan).flatMap((task) => {
      if (!was.has(task.id) || was.get(task.id) === task.prompt) return [];
      const standing = standingBlock(plan, waits, task.id);
      return standing ? [`Task ${this.namedRow(task)} is still ${standingWords(standing.block)}: an edit starts nothing, so call retry_task to run it as edited.`] : [];
    });
  }

  /** Tasks as a planner tool's answer names them: by id and by the reference the plan gives each now. */
  private taskHeads(tasks: readonly Task[]): TaskHead[] {
    return tasks.map((t) => ({ id: t.id, ref: taskRefOf(this.store.planTasks, t.id) ?? `#${t.order}`, title: t.title }));
  }

  /** Whether the planner conversation is live (started and not yet committed to a plan). */
  get isConversationActive(): boolean {
    return this.conversation.isActive;
  }

  /**
   * The skills a message's `/skill-name` tokens load, snapshotted here so the
   * planner gets Ordewell's skill rather than a runner (Claude Code, OpenCode)
   * resolving the token in its own skills directory. The message stays as
   * typed.
   */
  private resolveSkillInvocation(text: string): SkillInvocation {
    return resolveSkillInvocation(text, this.workspaceSkills());
  }

  /**
   * The one catalog every planner path reads — its skill catalogs, `/name`,
   * and the check of what a plan or an edit attaches — over the folders the
   * workspace's tasks will read at spawn.
   */
  private workspaceSkills(): SkillCatalogLookup {
    return plannedSkillLookup((roots) => this.skillsAt(roots), this.workspace, this.runs.skillLayout());
  }

  /** The catalog over workspace `roots`; the workspace root alone is the session's own. */
  private skillsAt(roots: readonly string[]): SkillCatalogLookup {
    return roots.length === 1 && roots[0] === this.workspace ? this.skillsService : this.skillsService.forRoot(roots);
  }

  private async conversationOpening(runners: RunnerId[], { autorun = true }: { autorun?: boolean } = {}): Promise<ConversationOpening> {
    this.openings++;
    const { filteredModels, runnerModes } = await this.catalog.planning(runners);
    return {
      runners,
      modelsByRunner: filteredModels,
      runnerModes,
      // An envelope's plan is parsed against what submit_plan checks a plan against.
      liveScope: () => this.planChanges.intake(),
      autonomousDefault: this.autonomous(),
      autorun: autorun && this.userRunSettings().autorun,
      isolatedExecution: await this.runs.plannerLayout(),
      fs: this.fsAdapter,
      fetcher: this.fetcher,
      readLimit: this.readLimit,
      approval: this.approvalPolicy,
      notice: (level, message) => this.notice(level, message),
      holdsPlan: () => this.store.planTasks.length > 0,
      // No turn's stream: the agent spent it after the turn ended, so it is the session's.
      onUsage: (record) => this.events.progress({ type: 'usage', record }),
      plannerTools: {
        sessionId: this.sessionId,
        handler: recordAloneWhile(() => this.conversation.cleaningRecord, this.position.offeredTools(this.plannerTools)),
        ...(this.delegates || this.delegatesNoMore ? { delegates: true } : {}),
        ...this.position.plannerTools(this.runnerConfig()),
      },
      ...(this.delegates ? { delegation: this.delegationBrief() } : {}),
      ...(this.position.brief ? { subplanner: this.position.brief } : {}),
      skills: this.workspaceSkills().listSkills(),
    };
  }

  /**
   * A harness planner's `run_command`, charged to its read limit (ADR-0068).
   * The planner's MCP token is its runner's own subagents' too: a command the
   * runner says one of them made is the delegation the limit asks for, so it
   * runs uncounted, still decided by the envelope (ADR-0068 R2, ADR-0008).
   */
  private async ownCommand(command: string, signal?: AbortSignal, opts?: BashOptions, caller?: McpCaller): Promise<ToolOutcome> {
    if (!this.readLimit.owns(caller)) return this.runOwn(command, signal, { ...opts, reader: {} });
    const admission = this.readLimit.admit();
    if (!admission.allowed) return { success: false, output: admission.reason, truncated: false };
    const outcome = await this.runOwn(command, signal, opts);
    // A refused command read nothing, so it costs no call (ADR-0068 R1).
    if (outcome.refused) this.readLimit.refund();
    else this.readLimit.charge(Buffer.byteLength(outcome.output));
    return outcome;
  }

  /** A subplanner's commands take no slot, so the tree runs only so many at once (ADR-0055 D18). */
  private runOwn(command: string, signal: AbortSignal | undefined, opts: BashOptions | undefined): Promise<ToolOutcome> {
    const run = () => this.fsAdapter.bash(command, signal, opts);
    if (!this.position.turnsPlaced) return run();
    return this.orchestrator.slotPool.command(signal, run, () => ({ success: false, output: STOPPED_TOOL_RESULT, truncated: false }));
  }

  /** What the prompt says of this node's limits, as it stands when the planner starts (ADR-0055 D19). */
  private delegationBrief(): PlannerDelegation {
    const { limits } = this.mandate();
    const { grantable } = this.stance;
    return { depth: limits.depth, grantable };
  }

  private addsTasks(before: readonly Task[], after: readonly Task[]): boolean {
    const stood = new Set(flattenTasks(before).map(({ id }) => id));
    return flattenTasks(after).some(({ id }) => !stood.has(id));
  }

  /**
   * Load planner-produced tasks, as the check they landed through resolved
   * them against the catalog read live: it may have changed since planning
   * started. The scheduler adopts them into the run under way, or as the plan
   * the next run starts from (`adoptEdit`).
   *
   * They are stored as the check passed them: a whole-plan commit was laid
   * over the plan's execution state there, before its rules judged what lands
   * (ADR-0022 P2), so a planner that answers "add a task" with the full plan
   * cannot undo the work already done.
   */
  private adoptPlannerTasks(tasks: readonly Task[], how: 'edit' | 'commit', numbers?: TaskNumbers): number {
    this.turnEffects.landed(how, this.orchestrator.admittedNow());
    // A runner the planner was allowed to use joins the plan as its tasks land (#69).
    for (const runner of runnersOf(tasks)) this.editor.admitRunner(runner, this.catalog.known(runner));
    const runners = this.plan!.runners;
    const before = this.store.planTasks;
    let coerced = [...tasks];
    // Tasks an Act supervisor adds are approved to run, ops tasks included (ADR-0029): choosing Act was the consent.
    const bySupervisor = this.supervisorEditing();
    const { tasks: stamped, added } = stampOrigin(before, coerced, bySupervisor);
    coerced = this.preparePlannerTaskUpdates(stamped);
    // Below the root nobody presses Execute on what an edit adds, so it starts as a submitted plan does (ADR-0056 M7).
    if (how === 'edit' && this.position.answersToParent && this.addsTasks(before, coerced)) this.turnEffects.landed('commit', this.orchestrator.admittedNow());
    this.supervision.edited(before, coerced, this.guardedEditor() !== undefined);
    // Consent is to a task as it would have run (ADR-0035): a script that will run
    // something else, or a task that may now do more, waits for approval again,
    // read before any rule below approves what this edit wrote.
    const past = [...rewrittenScripts(before, coerced), ...outgrownTasks(before, coerced, this.catalog.edit().runnerModes)];
    this.orchestrator.adoptEdit(coerced, runners, numbers);
    this.record.withdraw([...past, ...this.commands.newlyHeld(before, coerced)]);
    // Once they are in the plan: approval is only ever of a task the plan holds.
    if (bySupervisor) this.record.approve(this.commands.unheld(added));
    // With autorun on the user said they need not approve what the planner writes; read as it lands, so turning it off first holds the task.
    this.record.approve(this.commands.autorunApproves(this.turnActor(), writtenTasks(before, coerced)));
    this.adoptResearch(before);
    // After the approvals above: a check this edit added in place of another is not one waiting on a person.
    this.supervision.planEdited();
    return coerced.length;
  }

  private adoptResearch(before: readonly Task[]): void {
    const known = new Map(flattenTasks(before).map((t) => [t.id, t]));
    for (const task of this.store.planTasks) {
      if (!task.research || known.get(task.id)?.research) continue;
      // A generated plan meets no change check, so a child's grant is read here too (ADR-0056 M6).
      if (!this.mandate().grants.has('research')) continue;
      const to = researchReportTo(this.turnActor());
      this.store.update(task.id, { reportTo: to, researchOrigin: to });
      this.record.approveResearch(task.id);
      // Behind work only the plan's approval starts, a queued start would hold the session as advancing,
      // Stop in place of Approve, while nothing can move: the run that approval opens starts it instead.
      if (!this.startsUnapproved(task.id)) continue;
      if (actorAuthority(this.turnActor().kind) === 'user') this.supervision.userStarting();
      // Queue only as it lands: re-queuing on each turn would undo the user's Stop (ADR-0037 R4).
      this.orchestrator.startAtGate(task.id);
    }
  }

  /** Whether a task, and the unfinished work it builds on, may start before anyone approves the plan. */
  private startsUnapproved(taskId: string, seen = new Set<string>(), depsOf = afterAllReader(this.store.planTasks)): boolean {
    const task = this.store.get(taskId);
    if (!task || task.status === 'completed' || task.status === 'skipped' || this.record.planApproved) return true;
    if (seen.has(taskId) || !this.record.isApproved(taskId)) return false;
    seen.add(taskId);
    return depsOf(task).every((dep) => this.startsUnapproved(dep, seen, depsOf));
  }

  private preparePlannerTaskUpdates(tasks: Task[]): Task[] {
    return tasks.map((t) => ({
      ...t,
      ...this.orchestrator.releaseMovedResume(t.id, t),
      subtasks: this.preparePlannerTaskUpdates(t.subtasks ?? []),
    }));
  }

  /**
   * PRD mode: when the planner writes the full markdown PRD, save it to
   * .scratch/<slug>/PRD.md (Matt Pocock to-prd convention) and keep it on the plan.
   */
  private capturePrd(text: string): void {
    if (!this.plan) return;
    const prd = extractPrdBlock(text);
    if (!prd) return;
    this.plan.prdMarkdown = prd.markdown;
    try {
      // Not a child's code root: an untracked file there is swept into its landing, and a subplanner writes no repository files (ADR-0055 D4).
      savePrdMarkdown(this.stateRoot, prd.slug, prd.markdown);
    } catch {
      // Saving the PRD file is best-effort; the markdown stays on the plan state.
    }
  }

  /** Merge the run settings this session owns, ignoring a field it does not know from a client's body. */
  private mergeRunSettings(given: Partial<GlobalRunSettings>): void {
    const changes = rememberDelegationBudget(given, this.runSettingsValue);
    const next: GlobalRunSettings = { ...this.runSettingsValue };
    for (const key of Object.keys(next) as (keyof GlobalRunSettings)[]) {
      const value = (changes as Partial<Record<keyof GlobalRunSettings, unknown>>)[key];
      if (value !== undefined) (next as Record<keyof GlobalRunSettings, unknown>)[key] = value;
    }
    this.runSettingsValue = next;
  }

  /**
   * The user changed run settings in this session (ADR-0030), which the host
   * has already saved: the run under way takes them at once, in either
   * direction — the wake-up turn under way too, since the seam reads the run's
   * level at each call. Other sessions keep the values they opened with.
   */
  applyRunSettings(changes: Partial<GlobalRunSettings>): void {
    // This session's copy first: with no run yet, it is what the next run starts from.
    this.mergeRunSettings(changes);
    this.supervision.apply(changes);
    if (changes.supervisorLevel !== undefined) {
      this.runnerApprovals.delegationChanged();
      this.orchestrator.delegationChanged();
      // A failure the planner was on at Act is the person's below it, and no task moves to say so.
      this.events.waitsMayHaveChanged(this.plan);
    }
    // The limit is read afresh by all that meets it, but one that already waits at it has to be told.
    if (changes.delegationTokens !== undefined || changes.delegationUnlimited !== undefined) this.funds.limitChanged();
    // The scheduler reads the setting as it decides; a gate already reached merges now, not at the next event.
    if (changes.mergeAtGatesAutomatically !== undefined) this.orchestrator.runSettingsChanged();
  }

  private idlePlan(): LegacyPlanState {
    if (!this.plan || !this.store.planTasks.length) throw new NoPlanError('execute');
    if (this.orchestrator.hasLiveWork) throw new AlreadyExecutingError();
    return this.plan;
  }

  private runWholePlan(origin: RunOrigin, keepFailed?: ReadonlySet<string>): Promise<void> {
    // Before the first await: two Executes can arrive while the run is still
    // opening, and the second must join the one under way rather than load the
    // plan over it and spawn its tasks a second time.
    if (this.runOpening) return this.runOpening;
    const plan = this.idlePlan();
    this.turnEffects.ran(this.orchestrator.admittedNow());
    const opening = this.saves.control(async () => {
      // Approved first: the scheduler reads the record at each start.
      this.record.approvePlan();
      plan.status = 'approved';
      await this.orchestrator.beginRun(origin, keepFailed);
    });
    this.runOpening = opening;
    // Another host's interlock reads the start in the lease record (ADR-0062 G7),
    // and a start that came to nothing there too, not a heartbeat later.
    this.lease.publish();
    return opening.finally(() => {
      if (this.runOpening !== opening) return;
      this.runOpening = null;
      this.lease.publish();
    });
  }

  /**
   * Execute while a run is under way (#95): the seam has approved every task,
   * as executing does, and the run takes them in. A run the scheduler was not
   * driving, one task started on its own, becomes the plan's run, as Execute
   * would make it. The planner's run_plan joins with `approved` 0: the
   * scheduler starts only approved tasks, so `left` tasks still wait. A run a
   * usage limit holds stays held, and the line says so, since nothing it names
   * starts before the reset.
   */
  private async joinRun(approved: number, left: number, actor: ExecutionActor): Promise<string> {
    const scheduling = this.orchestrator.scheduledRun;
    this.turnEffects.ran(this.orchestrator.admittedNow());
    await this.saves.control(async () => {
      this.record.approvePlan();
      // Any other join opens a run as the user's, as it always has; only theirs is a person's, whose starts as it ticks may take on configuration (ADR-0028).
      await this.orchestrator.joinRun(actor.kind === 'user' ? 'person' : 'user');
    });
    const line = approved === 0
      ? left > 0 ? `The plan is ${scheduling ? 'already ' : ''}running; ${left} ${left === 1 ? 'task waits' : 'tasks wait'} for your approval.`
        : scheduling ? 'The plan is already running, and no task waits for your approval.' : 'The plan is running: each task starts once its dependencies finish.'
      : approved === 1 ? 'Approved 1 task; it starts once its dependencies finish.' : `Approved ${approved} tasks; each starts once its dependencies finish.`;
    const said = this.orchestrator.runHeld ? `${line} A usage limit holds the run, so nothing starts before its reset.` : line;
    // A checkout that turned the start away again has said so itself, and nothing the line names starts.
    if (!this.runs.blocked) this.notice('info', said);
    return said;
  }

  private async startOneTask(taskId: string, origin: RunOrigin, note?: RetryNote): Promise<void> {
    if (!this.plan) return;
    this.requireTask(taskId);
    if (note) this.store.setRetryNote(taskId, note);
    await this.controls.forceStartTask(taskId, origin);
  }

  /**
   * A stale id — a task removed since the surface last drew it — is refused.
   * Reloading the plan to find it never could, and reset the verifier under
   * the agents still running, whose verdicts were then lost.
   */
  private requireTask(taskId: string): void {
    if (!this.store.get(taskId)) throw new TaskControlError(`There is no task "${taskId}" in this plan.`);
  }

  /** Start whatever the scheduler can now fit — after the parallel limit was raised mid-run, say. */
  async reschedule(): Promise<void> {
    await this.saves.control(() => this.orchestrator.tick());
  }

  /**
   * The user's Retry compaction of a planner paused on its context (ADR-0002):
   * the paused turn opens again on the inputs it kept. On the live context it
   * condenses what it can, then sends the held input once; with the live
   * context gone — a reload, another provider — a turn that only read starts
   * again from the transcript. One whose calls changed something is refused,
   * the pause kept, since no note could stop an effect running twice. Settles
   * with the plan the turn lands, or paused again on; a Stop ends the pause.
   */
  async retryPlannerCompaction(signal?: AbortSignal): Promise<LegacyPlanState> {
    const pause = this.plan?.plannerContextPause;
    if (!pause) throw new ConversationEditError('The planner is not paused on its context: there is nothing to retry.');
    const retry = this.conversation.retryPlan(pause);
    if ('refused' in retry) throw new ConversationEditError(retry.refused);
    return this.turns.retryCompaction(signal);
  }

  /**
   * Keep what waits on the planner's usage limit from being sent at the reset:
   * it goes with the user's next message instead. False when nothing waits on
   * a reset.
   */
  cancelPlannerResend(): boolean {
    return this.turns.cancelResend();
  }

  /**
   * The plan follows a model switch the user made in the runner (#106), and
   * the task's log says what the plan holds once that settled: a write-back
   * not made — no model command asked for the change, or the edit failed — is
   * stated, never shown as made. Once the switch's attempt has ended, the plan
   * may be another one, so nothing of it is said.
   */
  private async followRunnerModel({ taskId, sessionId, from, model, effort, asked, attemptEnded }: Parameters<NonNullable<OrchestratorObserver['onModelSwitched']>>[0]): Promise<void> {
    let kept: string | undefined = asked ? undefined : 'no model command in the chat asked for it';
    const live = () => this.orchestrator.attemptReads.liveAttempt(taskId)?.sessionId === sessionId;
    const ended = (): void => { this.taskLogs.note(sessionId, taskId, { type: 'model_switched', from, to: model, kept: kept ?? 'its attempt had already ended' }); };
    if (attemptEnded) return ended();
    if (asked) {
      try {
        if (!(await this.editor.followRunnerModel(taskId, model, effort, live)) && !live()) return ended();
      } catch (err: unknown) {
        kept = `the plan could not follow it: ${err instanceof Error ? err.message : String(err)}`;
        this.notice('warn', `The plan could not follow the model switch of task ${this.store.get(taskId)?.order ?? taskId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const assigned = this.store.get(taskId)?.assignedModel;
    if (!kept && assigned?.modelId !== model.model) kept = 'the plan did not take the edit';
    this.taskLogs.note(sessionId, taskId, {
      type: 'model_switched', from, to: model,
      plan: {
        ...(assigned ? { model: { model: assigned.modelId, label: assigned.modelLabel } } : {}),
        ...(assigned?.thinkingEffort ? { effort: assigned.thinkingEffort } : {}),
      },
      ...(kept ? { kept } : {}),
    });
  }

  /** Said through both channels: a host shows one or the other, never both (the daemon's toasts are no-ops). */
  private notice(level: SessionNotice['level'], message: string): void {
    this.notifications[level](message);
    this.onNotice?.({ type: 'notice', level, message });
  }

  /** Whether an answer would reach the task: it waits at a checkpoint and a runner is left to hear it, or at the person's limit, where their answer starts one. */
  awaitsCheckpoint(taskId: string): boolean {
    return this.orchestrator.attemptReads.liveAttempt(taskId)?.awaitsCheckpoint ?? this.store.get(taskId)?.atLimit === true;
  }

  /**
   * The task runner's own command `/name args` (#66), as a turn of its own;
   * not an execution control, so it carries no command at the seam and the
   * daemon hands it straight to the runner. Throws `TaskControlError` where a
   * plain message would.
   */
  invokeTaskCommand(taskId: string, name: string, args = ''): string {
    return this.saves.sync(() => this.orchestrator.invokeTaskCommand(taskId, name, args));
  }

  /** Replay a run a dirty tree blocked, from each repository's last commit, leaving the user's changes as they are, for this run only. */
  async continueFromLastCommit(): Promise<void> {
    // Refused here, with the choice still parked, as without isolation.
    this.refuseHeld();
    await this.saves.control(() => this.orchestrator.continueBlockedRun('last-commit'));
  }

  /** Replay a run a dirty tree blocked, in the workspace root, for this run only. */
  async continueWithoutIsolation(): Promise<void> {
    // Refused here, with the choice still parked: a shared run asks the leased isolation nothing (ADR-0049).
    this.refuseHeld();
    await this.saves.control(() => this.orchestrator.continueBlockedRun('shared'));
  }

  /**
   * Each task's isolation mark and the run's handoff, read from the run record.
   * The stream reports changes only; a surface that (re)connects or loads a
   * session asks here instead.
   */
  isolationView(): IsolationView | null {
    return this.orchestrator.isolationView();
  }

  /**
   * The run as a surface that has folded every message so far would hold it,
   * for one that joins now: the stream reports changes only. What Merge all
   * last did is not kept, so it is not here.
   */
  runSnapshot(): RunView {
    if (!this.plan) return EMPTY_RUN;
    // Without the transcript: the fold reads the tasks and the run settings, so a long conversation and its research log are not copied to be dropped.
    const planned = reduceRun(EMPTY_RUN, { type: 'plan_snapshot', plan: surfacePlan({ ...this.plan, tasks: this.store.snapshot(), taskNumbers: this.store.numbers, conversationHistory: undefined, researchLog: undefined, pendingTurns: undefined }) });
    // The status last, as the stream's newest word: it drops what of the handoff git has found merged since it was sent.
    const handed = this.sentHandoff ? reduceRun(planned, { type: 'isolation_handoff', ...this.sentHandoff }) : planned;
    return reduceRun(handed, this.events.statusMessage());
  }

  /** The ancestors a task waits on at its merge gate (ADR-0020); empty when it waits for no Merge all. */
  mergeGate(taskId: string): string[] {
    return this.orchestrator.getMergeGate(taskId);
  }

  /** What reverting the task would do now, for a surface to confirm before `revert_task` (ADR-0054). Reads only. */
  revertPreview(taskId: string): Promise<TaskRevertPreview> {
    return this.orchestrator.revertPreview(taskId);
  }

  /** What Merge all would merge now; null once everything landed is merged. */
  runMergeView(): RunMergeView | null {
    return this.orchestrator.runMergeView();
  }

  /** The run's integration branch against its base ref, as a unified diff. */
  async reviewRunDiff(): Promise<string> {
    return this.runs.reviewDiff();
  }

  /**
   * "Merge all": each repo's integration branch into whatever the user has
   * checked out there — every repo, or none if any cannot take it. The one
   * irreversible step of isolated execution. The user's Merge all and the
   * supervisor's merge_all reach it through the seam; automatic gate merging
   * shares the scheduler's half of it. During a run it merges what has landed
   * so far, which is what opens a merge gate (ADR-0020); it waits for no ops
   * task, and refuses while one runs unless the user said yes to merging
   * beside it (`besideOps`).
   */
  private async mergeAll(besideOps = false): Promise<IsolationMergeResult> {
    // Ahead of the ops refusal: with no run there is nothing to merge once the ops task ends either.
    this.runs.requireRun();
    const result = await this.saves.control(() => this.orchestrator.mergeRun({ besideOps }));
    this.broadcast({ type: 'isolation_merge', result, ...this.mergeFeedback(result) });
    this.discloseTrailer(result);
    this.announceClosed();
    return result;
  }

  /** The trailer named beside a merge no confirmation named it for: an automatic one, or one the user asked for where nothing more is asked (ADR-0030). */
  private discloseTrailer(result: IsolationMergeResult): void {
    if (result.outcome === 'merged' && !result.nothing && claimTrailerDisclosure({ trailerOn: this.plannedWithTrailer() })) this.notice('info', TRAILER_DISCLOSURE);
  }

  /**
   * Say so when the isolated run is gone: a merge that left nothing to hand
   * over clears it up (ADR-0013), and so does a discard. Surfaces fold this
   * instead of reading the merge result, which cannot tell a merge that ended
   * the run from one that only opened a gate (ADR-0020).
   */
  private announceClosed(): void {
    if (!this.closedUnannounced) return;
    this.closedUnannounced = false;
    this.broadcast({ type: 'run_closed' });
  }

  /** Remove the run's worktrees and task branches; keep its integration branch to review or merge. */
  async cleanupRun(): Promise<void> {
    // Before its children: closing a child's node writes to the holder's tree log, ahead of the isolation's own refusal.
    this.refuseHeld();
    this.requireSettledRun();
    await this.saves.control(async () => {
      await this.discardChildren();
      await this.runs.cleanup();
      await this.orchestrator.reclaimLeases();
    });
  }

  /**
   * Give the whole run up, integration branch included. The plan is not
   * rewritten: a task that landed there stays completed until the user says
   * otherwise (Mark not done), because only they know whether they kept the work.
   */
  async discardRun(): Promise<void> {
    // As in cleanupRun.
    this.refuseHeld();
    this.requireSettledRun();
    await this.saves.control(async () => {
      await this.discardChildren();
      const { plan } = this;
      const waited = this.landedFates();
      await this.runs.discard();
      if (this.runs.planIsolation) await this.runs.refreshInHead();
      if (plan?.landed) plan.landed = discardedLanded(plan.landed, waited, this.runs.planIsolation?.run ?? null);
      await this.orchestrator.reclaimLeases();
    });
    this.announceClosed();
  }

  /**
   * Narrower than {@link stopOwed}: a run that ended on a failure, or whose
   * loop a body task stopped, is what these are for. Such a loop ends with the
   * run, once git has let it go, so a refused discard leaves it standing.
   */
  private requireSettledRun(): void {
    this.runs.requireRun();
    if (this.orchestrator.isRunning) throw new PlanEditError('The run is still running: stop it first');
  }

  /** See {@link PlanEditor.addBranchRepair}. */
  addBranchRepair(draft: Partial<Task>): Readonly<Task> | null {
    return this.editor.addBranchRepair(draft);
  }

  /** Add the task that merges a conflicted task's branch by hand; see {@link PlanEditor.addConflictResolver}. */
  async resolveConflictAsTask(taskId: string): Promise<LegacyPlanState | null> {
    // It adds an approved task and starts it, which the seam's refusal never sees (ADR-0049 L5).
    this.refuseHeld();
    return this.editor.addConflictResolver(taskId);
  }

  /**
   * The user's Stop (ADR-0029): the run, and every start admitted before it —
   * one queued behind a planner turn's edit, one waiting on its card, one
   * still opening its run. A card still asking is cleared, so its start
   * answers as stopped rather than waiting on a question that no longer stands.
   * The user's stands the supervisor down too; a supervisor's own, for a change
   * it means to run, does not.
   */
  stopExecution(actor: ExecutionActor = { kind: 'user' }): void {
    // A Stop is answered whatever the saves before it already said.
    this.saves.sayNextFailure();
    // First: what the run's stop reports waits with the rest.
    if (actorAuthority(actor.kind) === 'user') this.supervision.userStopped();
    this.stopRun();
  }

  private stopRun(): void {
    // The opening stopped here may still be awaiting a spawn; an Execute after
    // this Stop starts afresh instead of joining a run that no longer stands.
    this.runOpening = null;
    this.saves.sync(() => this.orchestrator.stop(this.leaving ? 'leaving' : 'user'));
    this.approvals.clear((request) => request.kind === 'task_start');
    this.broadcast({ type: 'execution_stopped' });
  }

  /** The supervisor acts for the user now: at Act, neither lowered nor failed since the run began. */
  get supervisorActs(): boolean { return actsForUser(this.supervision.level); }

  /** Until when the Act supervisor's wake-ups are held, by its rate guard's pause or a failed turn's next try. */
  get supervisorAwayUntil(): number | undefined { return this.supervision.pausedUntil ?? this.supervision.retryAt; }

  /** What this plan's planner has seen of a task's question; see {@link AttemptsDeps.questionRead}. */
  questionRead(taskId: string): number | 'unread' | undefined {
    return this.supervision.questionGathered(taskId) || this.turns.questionUnread(taskId) ? 'unread' : this.turns.questionTakenAt(taskId);
  }

  /**
   * This plan's planner answers the task's question, or will. Read off the
   * question and never off how busy the planner is, nor off when it read it:
   * one a turn read and left is a person's through its later turns, once
   * nothing tells the planner of it again, and one still to be told is the
   * planner's only if a turn will tell it before its deadline. Half-way there
   * it is a person's too, whatever keeps the planner from it: a full tree, a
   * long turn, a sign-in. None may end with nobody having seen it. Only what the
   * wake-up guard's pause itself holds waits for its end, and has its time from there.
   */
  private questionWithPlanner(taskId: string): boolean {
    const gathered = this.supervision.gatheredToTell(taskId);
    const stands = this.supervision.questionGathered(taskId) ? 'queued' : this.turns.questionStands(taskId);
    const deadline = this.orchestrator.attemptReads.checkpointDeadline(taskId);
    // The pause ends by itself and what it holds goes out then, which nothing else that keeps a planner from a question does.
    const pauseEnds = gathered ? this.supervision.pausedUntil : undefined;
    if (pauseEnds === undefined && deadline?.halfOver) return false;
    // Left once, it is told of once more, and only then is it a person's.
    if (stands === 'left' && !gathered && !this.turns.remindsOf(taskId) && !this.supervision.reminderDue(taskId)) return false;
    if (stands === 'reading') return true;
    if (this.turns.heldOnContext) return false;
    const reset = this.plan?.plannerResend;
    const opensAt = reset ? (reset.at === undefined ? Infinity : Date.parse(reset.at)) : gathered ? this.supervisorAwayUntil : this.supervision.retryAt;
    if (opensAt !== undefined) return opensAt <= (pauseEnds ?? deadline?.since ?? Date.now()) + ACT_DECISION_MS;
    return this.turns.turnRunning || this.isPlannerBusy || this.supervision.mayWake();
  }

  /** Something will start without being asked again; see {@link TaskOrchestrator.startsPending}. */
  get startsPending(): boolean { return this.orchestrator.startsPending; }

  /**
   * What the run is doing — starting, running, scheduled, resumable, and
   * whether it advances on its own — for a surface or a guard that must tell a
   * start on its way from real execution.
   * See {@link TaskOrchestrator.activity}.
   */
  get activity(): RunActivity { return this.orchestrator.activity; }

  /**
   * The one mutation seam: every structural plan mutation runs the same
   * ritual — store op → persist (which snapshots tasks from PlanStore) →
   * broadcast — in that order, once. A store op returning false aborts
   * before anything is persisted. PlanStore is the single authority for
   * task state; LegacyPlanState.tasks is populated only at persist time.
   * Direct edits reach it through the {@link PlanEditor}, which adds the
   * reschedule they owe.
   */
  private mutatePlan(op: () => boolean, notify: () => void = () => this.announcePlan(), save: 'first' | 'after' = 'first'): LegacyPlanState | null {
    if (!this.plan) return null;
    if (!this.saves.mutation(op, save)) return null;
    notify();
    // A notify of another kind (a timeline entry) does not carry the plan's approvals.
    if (this.withdrawalUnannounced) this.announcePlan();
    return this.plan;
  }

  /** The plan to every surface, with the approvals it holds now. */
  private announcePlan(turnId?: string): void {
    const withdrew = this.withdrawalUnannounced;
    this.withdrawalUnannounced = false;
    this.events.planGenerated(this.plan, this.goal, turnId);
    // The plan does not carry who waits for approval; the status does.
    if (withdrew) this.events.status(this.plan);
  }

  /**
   * Approval was taken from a task, by a rule that runs wherever the tree
   * changes (ADR-0029). A mutation that is under way announces the plan as it
   * ends, and that broadcast carries this; one that is not, a load or a route
   * that announces nothing of the plan, is followed by one of its own as soon
   * as the synchronous work is done, so no surface keeps showing the task
   * approved.
   */
  private withdrawalOwed(): void {
    if (this.withdrawalUnannounced) return;
    this.withdrawalUnannounced = true;
    queueMicrotask(() => {
      if (this.withdrawalUnannounced && this.plan) this.announcePlan();
    });
  }

  /** Patch one task's fields, checked as the planner's task ops are; see {@link PlanEditor.updateTask}. */
  async updateTask(taskId: string, changes: Partial<Task>, options?: TaskEditOptions): Promise<LegacyPlanState | null> {
    return this.editor.updateTask(taskId, changes, this.labelledEdit(options, () => `${this.editedTask(taskId)} edited`));
  }

  /**
   * A field edit from a task card, with the card's own precondition derived
   * here from the run's facts instead of by each host: a run that could still
   * move a task on holds its editors to a task that has not started, and a task
   * that has not started is held to it in an idle plan too, since a start can
   * claim it while the edit waits on discovery or a skills check. The editor
   * checks it again after those waits, so a task claimed meanwhile is left
   * untouched and the edit is refused. A settled task of an idle plan, a failed
   * one a run ended on included, keeps the wider direct-edit contract.
   */
  async cardEdit(taskId: string, edit: CardEdit, revision: PlanEditRevision = {}): Promise<LegacyPlanState | null> {
    const target = flattenTasks(this.store.planTasks as Task[]).find((t) => t.id === taskId);
    const held = runHoldsEditors(this.isExecuting, this.activity);
    const requireUnstarted = target ? cardEditNeedsUnstarted(held, target) : held;
    return this.editor.updateTask(taskId, cardEditPatch(edit), this.labelledEdit({ ...revision, requireUnstarted }, () => `${this.editedTask(taskId)} edited`));
  }

  /** Move one task onto a different runner, re-deriving what is scoped to it; see {@link PlanEditor.setTaskRunner}. */
  async setTaskRunner(taskId: string, runner: RunnerId, options?: TaskEditOptions): Promise<LegacyPlanState | null> {
    return this.editor.setTaskRunner(taskId, runner, options);
  }

  /** Replace one task's dependency list, under the same guard as a field patch; see {@link PlanEditor.setTaskDependencies}. */
  async setTaskDependencies(taskId: string, dependencies: string[], options?: TaskEditOptions): Promise<LegacyPlanState | null> {
    return this.editor.setTaskDependencies(taskId, dependencies, options);
  }

  /** Delete one task, cancelling its runner first if it runs; see {@link PlanEditor.removeTask}. */
  async removeTask(taskId: string, revision?: PlanEditRevision): Promise<LegacyPlanState | null> {
    // Named before it goes.
    const removed = this.editedTask(taskId);
    return this.editor.removeTask(taskId, this.labelledEdit(revision, () => `${removed} removed`));
  }

  /** Add one task, deriving what the caller left unset; see {@link PlanEditor.addTask}. */
  async addTask(draft: Partial<Task>, revision?: PlanEditRevision): Promise<LegacyPlanState | null> {
    const title = typeof draft.title === 'string' && draft.title ? ` "${draft.title}"` : '';
    return this.editor.addTask(draft, this.labelledEdit(revision, () => `Task${title} added`));
  }

  loadPlan(plan: LegacyPlanState, goal: string, workspace: string, opts?: { sessionId?: string; persist?: boolean }): void {
    // `workspace` becomes the code root: as where a child is built (ADR-0055 D12).
    this.position.refuseCheckout(workspace);
    // A live planner conversation belongs to the plan it was started for.
    // Adopting a different plan (session load/switch) must drop it — otherwise
    // the next user message continues the OLD session's LLM thread and the
    // planner re-emits that session's plan here. The same-object case (e.g.
    // re-adopting the current plan on approval) keeps the conversation; after
    // a drop, the first user send reseeds it from this plan's own transcript.
    const adopting = plan !== this.plan;
    // Every plan-shape migration lives in one place (models/Task.ts); this load
    // only calls it. Before the refusal check, so the check reads the tasks the
    // orchestrator will be handed: a stored type no kind owns becomes "ai" and
    // is held to the runner set like any other. A saved pause is reset before
    // the orchestrator clones the tasks, so its copy is idle too.
    migrateLoadedPlan(plan, { adopting });
    // First, so a plan the orchestrator would refuse is neither saved over the
    // picked session nor half adopted: past the claim a load is not undone.
    this.orchestrator.assertLoadable(plan.tasks, plan.runners);
    // Before anything of the plan held now is dropped, so a refusal leaves it
    // as it was: another live host has this session open (ADR-0049), or the
    // disk will not take it. A run stopped below cannot be started again, so
    // the load's save is tried here, on the plan as it came (migrated to this
    // build's shape), not undone after.
    // The plan held now goes inside the claim too: what it saves as it goes
    // needs its own lease, and taking that back after the claim would let the
    // picked one go.
    if (adopting) {
      const stateRoot = this.position.stateRoot(workspace);
      this.lease.claim(opts?.sessionId ?? this.currentSessionId, stateRoot, () => {
        this.writeLoaded(plan, goal, stateRoot, opts);
        this.dropPlanScope();
      });
    }
    this.plan = plan;
    // A plan adopted off disk carries what supervision remembered: the loop
    // guards' memory and any batch inside its debounce window (ADR-0029). The
    // same-object load keeps the live run's, which is fresher than the save.
    if (adopting) this.supervision.restore(plan.supervision);
    // Loading is not consent to spend tokens: saved inputs wait for a new
    // input, and saved reset times never restart work (ADR-0044).
    if (adopting) this.turns.restoreResend();
    this.goal = goal;
    this.workspace = workspace;
    // A saved session is reopened after closing: it starts from the file, not
    // the copy this window's previous session left behind (ADR-0030).
    if (adopting && opts?.sessionId) {
      this.runSettingsValue = { ...RUN_SETTINGS_DEFAULTS, ...(this.settingsFn().run ?? {}) };
    }
    // A plan with a run keeps that run's settings: the session shows what its
    // supervisor and scheduler read, never the file's over it (ADR-0030).
    if (adopting && plan.runSettings) this.runSettingsValue = { ...this.runSettingsValue, ...recordedRunSettings(plan.runSettings) };
    // The saved ledger is the session's own history: adopt it before the
    // persist below writes the plan back, so a load does not zero the totals.
    // The same-object load keeps the live ledger, which holds what the turn in
    // flight spent and the save does not yet.
    if (adopting) {
      this.usage.restore(plan.plannerUsage);
      this.windows.restore(plan.contextWindows);
    }
    // A saved session plans with its own choice; one saved before it had one
    // keeps what its host seeded it with, and another session's plan never
    // takes this one's (ADR-0085).
    if (adopting) {
      const sameSession = (opts?.sessionId ?? this.currentSessionId) === this.currentSessionId;
      this.plannerValue = sessionPlannerChoiceOf(plan.planner) ?? (sameSession ? this.plannerValue : undefined);
      // Its runners the same way (ADR-0086).
      this.runnerListValue = sessionRunnerListOf(plan.enabledRunners) ?? (sameSession ? this.runnerListValue : undefined);
    }
    // Adopting the saved session's id keeps subsequent persists writing to the
    // same file instead of forking the session under a fresh identity.
    if (opts?.sessionId) this.currentSessionId = opts.sessionId;
    // A plan saved before a task kept its attempted mark is read against the
    // attempt logs it left, so upgrading keeps the chats it already had. A
    // manual task's handoff log is not an attempt, and stays no chat.
    if (adopting) this.creditLoggedAttempts(plan.tasks);
    this.saves.load(() => this.orchestrator.loadPlan(plan.tasks, plan.runners, false, plan.taskNumbers), () => {
      // Loading normalizes statuses (a stored `blocked` goes) on the store's
      // copy; the adopted plan shows that result, not the caller's input.
      this.syncPlanTasks();
      // The run record is taken synchronously; the orphan prune and the look at
      // what the user has merged since are awaited in the background, and git
      // serializes them ahead of any worktree a run adds.
      if (adopting) {
        void this.adoptRun(plan, opts?.persist !== false || opts?.sessionId !== undefined);
        // What the surfaces were last sent is not saved; a settled run is handed
        // over again as its resend would, until git says what of it is merged.
        this.sentHandoff = this.owedHandoff();
        // Last, once the run is taken over: what waits now was there before this load (ADR-0053).
        this.escalationNotifier.baseline(this.escalations());
      }
    }, opts?.persist !== false);
    // A reopened session shows its token line again without waiting for the
    // next turn: announce the totals the moment the plan is adopted.
    if (this.usage.hasUsage) this.broadcast(this.usage.message());
  }

  /** The plan a load adopts goes to disk first; whoever asked hears that nothing here changed if it cannot. */
  private writeLoaded(plan: LegacyPlanState, goal: string, stateRoot: string, opts?: { sessionId?: string; persist?: boolean }): void {
    if (opts?.persist === false) return;
    try {
      this.save(plan, goal, stateRoot, opts?.sessionId ?? this.currentSessionId);
    } catch (err) {
      throw new Error(`The session could not be saved (${err instanceof Error ? err.message : String(err)}), so it was not opened. What was open here stays as it was.`, { cause: err });
    }
  }

  /**
   * Take the loaded plan's run over, then correct what the surfaces were told
   * by what git found: the saved record cannot know what the user merged
   * since, and its handoff would offer Merge all for work already in their
   * branch. The status update says what landed work is still unmerged, which
   * a handoff folds to (see `reduceRun`), and `run_closed` that the run was
   * cleared up. Saved only where the load itself may save (`persists`), so a
   * restore with no session file to write keeps the correction in memory for
   * its next save. A plan loaded meanwhile is not this one's to correct.
   * Starts nothing (ADR-0044).
   */
  private async adoptRun(plan: LegacyPlanState, persists: boolean): Promise<void> {
    const saved = plan.isolation !== undefined;
    const outcome = await this.runs.adopt(plan.isolation ?? null, plan.mergedRun);
    if (this.closed || this.plan !== plan) return;
    // Another session's run was left to it, so what waits there is not this plan's to call discarded.
    if (saved && !this.runs.planIsolation && !this.runs.mergedRun) delete plan.landed;
    if (outcome !== 'unchanged') {
      plan.isolation = this.runs.planIsolation ?? undefined;
      plan.mergedRun = this.runs.mergedRun ?? undefined;
      if (persists) this.saves.after();
      this.events.status(plan);
      if (outcome === 'cleared') this.broadcast({ type: 'run_closed' });
    }
    await this.lookForMerge(plan);
  }

  /** Ask git whether the merge still stands, where something is offered on it: the plan cannot know what the person did with git since. */
  private async lookForMerge(plan: LegacyPlanState): Promise<void> {
    this.takenOutRun = undefined;
    const run = this.runs.mergedRun;
    if (!run || this.nextGoal() === undefined) return;
    const ended = [...this.store.allTasks].sort((a, b) => (a.verdict?.decidedAt ?? '').localeCompare(b.verdict?.decidedAt ?? ''));
    if (!await this.runs.mergeTakenOut(ended) || this.closed || this.plan !== plan) return;
    this.takenOutRun = run;
    this.events.status(plan);
  }

  /**
   * The host is going (an app that quits or updates, a daemon that is shut
   * down, a window that closes): this plan, its task logs and every child
   * plan's are saved as they stand, and nothing of them is written after.
   * `destroy` follows, and the stop it makes is then the host's, not the
   * user's: a load finds what ran as a crash leaves it, interrupted, so Resume
   * run goes on with it, and never runs a script or an ops task twice
   * (ADR-0081). A close the user asked for, which says it stops what runs,
   * calls `destroy` alone.
   */
  leaveAsItStands(): void {
    this.leaving = true;
    // Ahead of the plan: a verdict in a log settles a task the plan still has running, never the reverse.
    this.taskLogs.leave();
    this.saves.leave();
    this.childPlans.leaveEvery();
  }

  /** See {@link leaveAsItStands}. */
  private leaving = false;

  destroy(): void {
    this.scopeLines.dispose();
    // Planning research runs on a separate conduit from task execution — a
    // live spawn_research_agent/bash tool call would otherwise keep running
    // server-side after the client has already moved on to a new session.
    this.closed = true;
    this.dropPlanScope();
    this.unlistenApprovals?.();
    this.unlistenApprovals = null;
    // Deny any still-pending approval prompts so their timers and awaited
    // continuations settle before the Session goes away.
    this.approvals.clear();
    this.unsubObserver?.();
    this.unsubObserver = null;
    this.fsAdapter.endSession?.();
    this.saves.settle();
    this.events.closeStatus(this.plan);
    this.orchestrator.leaveTree();
    this.releaseSignIn();
    // Last: stopping the run above saves what it changed, which needs the lease.
    // A child reads the lease through this Session (ADR-0055 D13), so with one
    // still stopping it goes only once that child has: read as free, the tree
    // could be taken from under what it still writes. So with what this run
    // started: a runner winding down, a container and all it holds open, or a
    // release or a merge still changing git.
    if (this.childPlans.activeCount === 0 && this.orchestrator.leftNothing) this.letLeaseGo();
    else this.departed = this.childPlans.stopEvery().then(() => this.orchestrator.allGone()).catch(() => undefined).then(() => this.letLeaseGo());
  }

  private signInReleased = false;

  /** A child's sign-in views go with it, once, however often it is destroyed. */
  private releaseSignIn(): void {
    if (this.signInReleased) return;
    this.signInReleased = true;
    this.signIn?.release?.();
  }

  private letLeaseGo(): void {
    this.lease.release();
    this.leaseReleased = true;
  }

  /** Destroyed, with everything under it gone and its lease let go. */
  get gone(): Promise<void> {
    return this.departed;
  }

  /**
   * The planner's settings or credentials changed: its backend is let go and
   * built afresh from them, once no planner turn is running on it (see
   * {@link PlannerBackend}).
   */
  plannerSettingsChanged(): void {
    this.backend.settingsChanged();
  }

  /** This session's own planner choice (ADR-0085); undefined while its host's default stands in. */
  plannerChoice(): SessionPlannerChoice | undefined {
    return this.plannerValue ? { ...this.plannerValue } : undefined;
  }

  /**
   * The planner this session plans with from its next turn on (ADR-0085): a
   * turn in flight keeps the one it started with, as the backend lets a
   * planner go only between turns. Saved with the plan when there is one;
   * otherwise the first save writes it.
   */
  choosePlanner(choice: SessionPlannerChoice): void {
    // A seed its host made once the installed-planner probe answered can land
    // after the session went: a save then would claim its lease again.
    if (this.closed) return;
    this.plannerValue = { ...choice };
    this.saves.after();
  }

  /** This session's own enabled-runner list (ADR-0086); undefined while its host's default stands in. */
  enabledRunnerList(): RunnerId[] | undefined {
    return this.runnerListValue ? [...this.runnerListValue] : undefined;
  }

  /**
   * The runners this session offers its planner and holds its plan to, from
   * the next read on (ADR-0086): a turn in flight reads it at its next call,
   * and its next turn is told what changed (`<runners_changed>`). Saved with
   * the plan when there is one; otherwise the first save writes it.
   * Undefined drops the list, so the session follows its host's default again:
   * a host with no default saved yet starts a session that way.
   */
  chooseRunners(list: readonly RunnerId[] | undefined): void {
    if (this.closed) return;
    this.runnerListValue = list && [...new Set(list)];
    // The save writes only a list it holds, so a dropped one leaves the plan here.
    if (!list && this.plan) delete this.plan.enabledRunners;
    this.saves.after();
  }
}

/**
 * The refusal of a goal with no enabled runner to plan for, with the way on:
 * the runners that are enabled when the request named others, else where to
 * turn one on or how to get one. An enabled agent left out for its sign-in
 * is named with why, and signing it in is a way on (ADR-0052). Every surface
 * shows it as it is.
 */
function noRunnerEnabled(enabled: readonly RunnerId[], withheld: readonly string[] = []): string {
  const lead = withheld.length > 0
    ? `None of the requested runners can be planned for. ${withheld.join('; ')}.`
    : 'None of the requested runners are enabled.';
  const switchOn = 'under Runners (/runners in the terminal UI)';
  if (enabled.length === 0) {
    if (withheld.length > 0) return `${lead} Sign in to one and send the goal again, or turn on another ${switchOn}.`;
    return `${lead} Turn one on ${switchOn}, or install a coding agent such as Claude Code or Codex and run /refresh.`;
  }
  const names = enabled.map((id) => RUNNER_LABELS[id] ?? id);
  const listed = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${lead} Send the goal again to plan for the enabled ${names.length === 1 ? 'one' : 'ones'} (${listed}), or turn on another ${switchOn}.`;
}

/**
 * The change task for what an ops task changed and had put back (ADR-0020):
 * on the ops task's runner and model where it has one, after what it waited
 * on, with the kept diff to start from.
 */
export function opsChangeTask(task: Readonly<Task>, reverted: OpsReverted): Partial<Task> {
  return {
    title: `Change for ${task.title}`,
    type: 'ai',
    prompt: [
      `Ops task "${task.title}" changed tracked files its brief does not name: ${reverted.files.join(', ')}.`,
      `An ops task changes no repository files, so Ordewell put them back and kept the diff in ${reverted.patch}.`,
      'Make that change here, where it is committed and reviewed: read the diff, apply what the change needs (git apply works where it still applies), and change nothing else.',
    ].join(' '),
    ...(task.type === 'ai' ? { assignedRunner: task.assignedRunner, ...(task.assignedModel ? { assignedModel: task.assignedModel } : {}) } : {}),
    dependencies: [...task.dependencies],
  };
}
