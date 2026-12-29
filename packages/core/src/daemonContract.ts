import type { ApprovalDecision } from './interfaces/IApproval';
import type { Attachment, AttachmentErrorCode, AttachmentKind, AttachmentMime } from './models/Attachment';
import type { ConnectedMachine } from './models/Machine';
import type { AiProvider, PlannerBackendId } from './interfaces/IConfig';
import type { IsolationMergeResult, IsolationPreview } from './interfaces/IWorktreeIsolation';
import type { SessionMeta } from './models/Session';
import type { DiscoveredModel } from './models/Task';
import type { PlannerNotReady } from './services/plannerReadiness';
import type { SessionHeld } from './services/sessionLease';
import type { PendingApproval } from './services/PendingApprovals';
import type { AccountLimitsMessage, ChildMessageOutcome, ChildPlanEntry, ChildPlanView, PlannerTurnReplay, QueuedPlannerMessage, RunTask, RunView, SessionMessage, SessionNotice, SurfacePlan, SurfacePlanState, SurfaceTask } from './services/SessionMessage';
import type { ConversationCompaction, RewindTarget } from './services/PlannerConversation';
import type { PlannerModelRecall } from './services/PlannerModelMemory';
import type { OrchestratorOption } from './services/ProviderRouting';
import type { RunnerModeInfo } from './services/ModeResolver';
import type { GlobalRunSettings, UserSettings } from './services/SettingsService';
import type { TaskLogEvent } from './models/TaskLog';
import type { TaskLogPage, TaskLogTail } from './conversation/taskLogPages';
import type { TreeOverview } from './models/TreeOverview';
import type { CommandPayload } from './services/ExecutionCommands';
import type { ResumeRunResult } from './services/resumeRun';
import type { RunnerAuth } from './services/runnerAuth';
import type { RunnerAccountRef } from './services/runnerAccountIds';
import type { RunnerReadiness } from './services/runnerReadiness';
import type { RunnerSignIn } from './services/signInHint';
import type { Escalation } from './services/escalations';
import type { TaskRevertPreview } from './services/taskRevert';
import type { ContainerStatus } from './services/container/containerSetup';
import type { ContainerProblem } from './services/container/containerPreflight';
import type { TaskDiffResult } from './services/taskDiffRead';
import type { UnmergedLeftover, UnreadableLeftover } from './services/leftoverSweep';
export type { TaskDiffCause } from './services/taskDiffRead';

/**
 * The daemon contract: every HTTP body the local daemon sends, in one place.
 *
 * The daemon's routes build their bodies against these types and the CLI's
 * `ApiClient` reads them back, so a field added on one side is a compile error
 * on the other. Before this there were three hand-written copies — the routes'
 * inline `c.json`, the client's per-method generics, and the TUI's slice of the
 * client — and they had drifted (the client declared a `headless` field the
 * daemon never sent, and typed `GET /sessions/:id`'s plan as the wrong shape).
 *
 * Types only. Core is the one package both the daemon and its clients already
 * depend on; importing from the daemon would pull its runtime into the CLI.
 * An incompatible change here raises `DAEMON_CONTRACT` (utils/daemonProcess.ts).
 */

/**
 * Why a request was refused, as a stable code a client switches on instead of
 * reading the message. Absent on a refusal nobody needs to tell apart — a
 * missing field, say — where the message is all there is.
 */
export type DaemonErrorCode =
  | 'session_not_found'
  | 'task_not_found'
  | 'no_plan'
  | 'already_executing'
  | 'workspace_not_found'
  | 'conversation_busy'
  /** The user stopped the planner turn: the turn ended as asked, so a client stays quiet. */
  | 'planner_turn_stopped'
  /** A plan edit made on a plan that has changed since (ADR-0084 M8); `plan` is the newer one. */
  | 'plan_outdated'
  /** The planner turn settled after its plan was dropped; nothing it produced was kept. */
  | 'planner_turn_discarded'
  /** The selected planner cannot plan yet (no key, no base URL, no model); `plannerNotReady` says which. */
  | 'planner_not_ready'
  /**
   * A new planner pick, runner switched on or task assigned to it, refused:
   * the runner is signed out, needs a key or lists no model it can run
   * (ADR-0052); `runnerNotReady` says which, and the message names the way back.
   */
  | 'runner_not_ready'
  /** The planner's coding agent refused to start because its user is signed out; `signIn` names it and its ways in (ADR-0052). */
  | 'runner_signed_out'
  /** The request asked for something the plan, task or conversation does not allow. */
  | 'refused'
  | 'checkpoint_not_waiting'
  /** Merge all would merge work no check has passed; the message names the checks, and a surface asks before sending `pastChecks` (ADR-0055 D9). */
  | 'merge_past_check'
  /** Merge all would go beside ops tasks running in the user's checkout; the message names them, and a surface asks before sending `besideOps` (ADR-0020). */
  | 'merge_beside_ops'
  | 'approval_not_outstanding'
  /** Another live Ordewell host runs this session (ADR-0049); `sessionHeld` names it. */
  | 'session_held'
  /** A new conversation asked for under the id of a saved session: that session is loaded and continued instead. */
  | 'session_exists'
  /** The tree does not hold that child plan: one id is refused like any other outside it (ADR-0055 D20). */
  | 'child_not_found'
  /** A runner account (ADR-0082) this machine does not hold. */
  | 'account_not_found'
  /** No relay is set, or not one that can be used, so no phone can be paired (ADR-0088). */
  | 'relay_not_set'
  /** The invite has no code to type, and the message says why; its QR code works without one (ADR-0088). */
  | 'typed_code_unavailable'
  /** A paired phone this computer does not hold. */
  | 'phone_not_found'
  /** The child plan's attempt has ended: it reads, and Continue on its task is what speaks to it. */
  | 'child_view_only'
  /** That child plan holds no such task: a task's id, exactly. Nothing falls back to the root (ADR-0055 D20). */
  | 'child_task_not_found'
  /** The child plan is open, but its mandate, its grants, the tree's budget or the task's state refuses this now; the message says which. */
  | 'child_refused'
  /** A user read's view scope no longer exists, or cannot be read: the message says why. It never falls back to another scope (ADR-0064 R2). */
  | 'gone'
  /** A user read named a path outside its scope: absolute, `..`, `.git`, Ordewell's state, or a link out of the root (ADR-0064 R3). */
  | 'path_refused'
  /** A user read named a path, ref or commit its scope does not hold. */
  | 'path_not_found'
  /** A user git action would move a live run's repository off its landing branch, or delete it; `landingBranchHeld` names the run (ADR-0062 G7). */
  | 'landing_branch_held'
  /** A user git action's `confirm` no longer matches the repository; `confirmStale` names the difference (ADR-0062 G3). */
  | 'confirm_stale'
  /** A save's `baseHash` is not the file's content on disk now, or a named stash is gone (ADR-0062 G10). */
  | 'stale'
  /** A user git action named a task worktree or another tree that is not the user's checkout (ADR-0062 G1). */
  | 'not_checkout'
  /** A user git action named, or would act on, a branch Ordewell made (`ordewell/*`) (ADR-0062 G1). */
  | 'ordewell_branch'
  /** An amend of a commit a remote-tracking branch already holds (ADR-0062 G4). */
  | 'pushed'
  /** The user's own git refused the action; the message is git's text (ADR-0062 G5). */
  | 'git_failed'
  /** An attachment upload refused: its type, its bytes, its size or its pixels; the message says which. */
  | AttachmentErrorCode;

/** The body of every non-2xx answer a route gives. */
export interface ErrorBody {
  error: string;
  code?: DaemonErrorCode;
  /** Set with `plan_outdated`: the plan as it is now, for the client to show instead of the one it edited. */
  plan?: SurfacePlan;
  /** Set with `planner_not_ready`: the reason as data, so a client can word it in its own commands. */
  plannerNotReady?: PlannerNotReady;
  /** Set with `runner_not_ready`: the runner and its readiness, for a client to word and offer its recovery (`runnerChoice`). */
  runnerNotReady?: { runner: string; readiness: RunnerReadiness };
  /** Set with `runner_signed_out`: the agent that refused, with its ways in, so a client offers that agent's sign-in. */
  signIn?: RunnerSignIn;
  /** Set with `session_held`: the host that holds the session, and the runners a gone one left. */
  sessionHeld?: SessionHeld;
  /** Set on a command the seam refused after the act ran and stopped: the Merge all git would not take. */
  payload?: CommandPayload;
  /** Set with `landing_branch_held`: the live run that lands on the branch (ADR-0062 G7). */
  landingBranchHeld?: LandingBranchHeld;
  /** Set with `confirm_stale`: what the person was shown against what is there now (ADR-0062 G3). */
  confirmStale?: ConfirmDifference;
  /** Set where the refused path is a link: where it leads, `error` being the sentence that says so. */
  link?: FileLink;
  /** Set with `session_not_found` on a load: its first message is here and waits for the planner to be found, so there is nothing to show of it yet. */
  opening?: true;
}

/**
 * What the command seam said of a control the user pressed (ADR-0029), for the
 * surface to show as it is, so each words a control alike. Absent from a daemon
 * older than the field, and from a call that never reached the seam.
 */
export interface Worded {
  message?: string;
}

export interface OkResponse extends Worded {
  ok: boolean;
}

/** A plan edit's answer: `revision` is the plan this edit left, which the client's next edit is made on. */
export interface PlanEditResponse extends OkResponse {
  revision?: string;
}

/** What an add-task's answer adds: the task the edit put in the plan, so a client names it without reading the plan back. */
export interface AddTaskResponse extends PlanEditResponse {
  /** The created task's stable id and its order in the plan; absent from a daemon older than the field. */
  task?: { id: string; order: number };
}

/**
 * `GET /api/server`: which process owns the port, so a stop can be verified
 * before it signals one, and which daemon it is, so a client it did not start
 * can tell whether it speaks the same contract (ADR-0063 H3).
 */
export interface ServerInfoResponse {
  pid: number;
  port: number;
  /** The daemon's `@ordewell/web` package version. */
  version: string;
  /** `DAEMON_CONTRACT` as the daemon was built. */
  contract: number;
  /**
   * Work is under way in a session it holds: a run not yet settled, or a
   * planner turn answering. A newer CLI replaces an idle daemon it cannot
   * drive, and leaves a live one running (ADR-0048).
   */
  live: boolean;
  /**
   * A run is live in a session it holds, a planner turn not counted: what a
   * TUI asks before it quits (ADR-0084 M7).
   */
  runLive: boolean;
}

/**
 * `POST /api/plans/:id/execute-command`: the body is an `ExecutionCommand`, run
 * as the user (ADR-0029), and this is its answer. `message` is the seam's own
 * line, `payload` what a button needs beyond it (a queued message's id, a force
 * start's queued line). A refusal is the one `ErrorBody` every route gives, code
 * `refused`.
 */
export interface ExecuteCommandResponse {
  ok: true;
  message: string;
  payload?: CommandPayload;
}

/**
 * `POST /api/plans/:id/resume-run`: the user's Resume run for a host that came
 * back (ADR-0081), `resume_run` at the seam. `message` is its line; `result`
 * what it landed, continued and started, and what it left for the user with
 * why. A refusal is the one `ErrorBody`, `no_plan` for a session with no plan.
 */
export interface ResumeRunResponse extends Worded {
  result: ResumeRunResult;
}

/**
 * `GET /api/plans/:id/escalations`: what waits on a person now (ADR-0053). A
 * client holding a socket has the same list on every status update.
 */
export interface EscalationsResponse {
  escalations: Escalation[];
}

/**
 * The body of `POST /api/plans/:id/escalations/answer`, run as the user, and
 * answered as `execute-command` answers. `confirmed` is the user's yes to the
 * option's `confirm`.
 */
export interface AnswerEscalationRequest {
  id: string;
  option: string;
  note?: string;
  confirmed?: boolean;
}

/**
 * A plan as the planner routes return it: the session's plan state, not the
 * `SerializedPlan` a websocket `plan_generated` carries. The two differ —
 * this one holds raw tasks and the dialogue's bookkeeping — and a client that
 * reads either reads only the fields it needs. Skill bodies stay in the
 * session: loads and attempt snapshots arrive as notices.
 */
export interface PlanResponse {
  plan: SurfacePlan;
}

/** `POST /plans/:id/review/approve`: the plan the user signed off, as it now runs. */
export interface ApproveReviewResponse extends PlanResponse, Worded {}

/** `POST /plans/:id/resolve-conflict`: `null` when the session had no conflict to hand a resolver task. */
export interface ResolveConflictResponse {
  plan: SurfacePlan | null;
}

/** What `GET /api/models` returns, and what the pool's provider discovery produces. */
export interface ModelsResponse {
  models: DiscoveredModel[];
  modelsByRunner: Record<string, DiscoveredModel[]>;
  /** Each runner's manifest modes, so a surface can offer a per-task mode picker. */
  modesByRunner: Record<string, RunnerModeInfo[]>;
  orchestratorModel: string;
  providers: AiProvider[];
  /** Full cross-provider catalog for the orchestrator (planner) model picker. */
  orchestratorModels: OrchestratorOption[];
  /**
   * Per-provider catalog-fetch failures, keyed by provider id, each in plain
   * words for a sentence that names the provider: its cause, and the advice to
   * check the key or base URL only where they are the likely cause.
   */
  providerErrors: Record<string, string>;
  /**
   * For a provider in `providerErrors` whose last good list is offered in
   * `orchestratorModels` meanwhile, when that list was fetched (ms since the
   * epoch), so a surface says it is stale and since when. Absent when none is.
   */
  providerStale?: Record<string, number>;
  /**
   * Why a runner whose catalog is empty lists nothing, keyed by runner id, as
   * its resolver words it: a signed-out runner names its sign-in routes, which
   * a refresh alone cannot take. Every reason is here, an agent on its own
   * default and one still being asked included. Absent for a runner that said
   * nothing.
   */
  runnerErrors: Record<string, string>;
  /**
   * Why a runner's planner has no model to choose, where `runnerErrors` does
   * not say it: its tasks may run on a sign-in its planner cannot use. A
   * planner picker reads this first. Absent when none is.
   */
  plannerErrors?: Record<string, string>;
  /**
   * The runners still being asked when a `partial=1` read answered: their
   * lists are what the daemon held, and a later read has the rest. Absent when
   * none is.
   */
  pendingRunners?: string[];
}

/** One-shot planning answers in the phase-tagged shape a saved session is read back in. */
export interface GeneratePlanResponse extends Pick<ModelsResponse, 'models' | 'modelsByRunner'> {
  plan: SurfacePlanState;
  /** The host notes the plan's transcript records, a skill check's warnings among them, which the phase-tagged plan does not carry. */
  notes?: string[];
}

export interface ExecuteResponse extends Worded {
  status: 'running';
}

export interface StopResponse extends Worded {
  status: 'stopped';
}

/** `POST …/start` (ADR-0083): planning nobody watches has started; its session is read for what it comes to. */
export interface PlanStartResponse {
  sessionId: string;
}

export interface CancelPlanningResponse {
  cancelled: boolean;
  /** What the stopping client had queued, for its composer; absent from a daemon older than the queue. */
  returned?: string[];
  /** The files those messages were sent with, in the order sent, for the composer to send again; absent when none. */
  returnedAttachments?: Attachment[];
}

/** `POST …/converse/resend/cancel`: `cancelled` is false when nothing waited. */
export interface CancelResumeResponse extends Worded {
  cancelled: boolean;
}

export interface TaskMessageResponse {
  id: string;
}

export interface MergeGateEntry {
  id: string;
  order: number;
  title: string;
}

export interface MergeGateResponse {
  mergeGate: MergeGateEntry[];
}

/** A revert that would not go ahead is an answer, not a failure, so it comes back 200 with why (ADR-0054). */
export type TaskRevertPreviewResponse = TaskRevertPreview;

export interface IsolationDiffResponse {
  diff: string;
}

/** A merge that conflicts or is blocked is an outcome, not a refusal, so it answers 200 with the result. */
/** A Merge all asked of a run that has nothing left to land: information in the daemon's words, not a merge result. */
export interface IsolationMergeNothing {
  outcome: 'nothing';
  message: string;
}
export type IsolationMergeResponse = IsolationMergeResult | IsolationMergeNothing;

/** A fork the daemon has already adopted. */
export interface ConversationForkResponse {
  sessionId: string;
  goal: string;
  plan: SurfacePlan;
}

/** A fork made by a rewind, with the full text of the message it was made just before. */
export interface ConversationRewindResponse extends ConversationForkResponse {
  rewoundMessage: string;
  /** The files the message was sent with, in the fork's attachments; absent when it had none. */
  rewoundAttachments?: Attachment[];
}

export interface RewindTargetsResponse {
  targets: RewindTarget[];
}

export interface ConversationCompactResponse extends ConversationCompaction, PlanResponse {}

export interface PrdResponse {
  prdMarkdown: string;
}

export interface RunnerEntry {
  id: string;
  name: string;
  /**
   * Whether it is on in the list the request named (ADR-0086): the session's
   * own for a `sessionId` the daemon holds, else the default a new session
   * starts with.
   */
  enabled: boolean;
  /**
   * False when the CLI is installed but Ordewell cannot start it — a Windows
   * `.cmd` shim with no direct-spawnable file, or an ACP agent below its
   * profile's minimum version — with `reason` saying why. Absent on a row from
   * a daemon that predates the field, and on every usable one.
   */
  usable?: boolean;
  /** Why `usable` is false, in core's words, for the surface to show beside the row. */
  reason?: string;
  /** The runner's own login verdict, beside `enabled`: a signed-out agent is still offered, flagged. */
  auth?: RunnerAuth;
  /** What the CLI's `--version` printed, as a number; absent when it printed none. */
  version?: string;
  /**
   * The runner's readiness in the requested workspace (ADR-0052): `auth` and
   * why its discovery lists nothing, read as one. A picker words a row and
   * decides whether a new pick is allowed with `runnerEntryChoice(row)`.
   * Absent on a row from a daemon that predates the field.
   */
  readiness?: RunnerReadiness;
  /**
   * Whether the runner can also be the planner (its connector's `plans`). A
   * surface building a planner list from runners offers only these: a runner
   * that cannot plan, a provider runner included, is no harness planner.
   * Absent on a row from a daemon that predates the field.
   */
  plans?: boolean;
  /** Set on a runner account's runner only (ADR-0082): which agent and account it is. */
  account?: RunnerAccountRef;
  /**
   * The provider the built-in runner runs on here, set only on a provider
   * runner, whose id is that provider's (ADR-0070). It is listed only while
   * its provider is configured, and always signed in: it has no Log in.
   */
  provider?: AiProvider;
  /** What it uses may be billed per token, as far as the daemon knows (`mayBillPerToken`, ADR-0055 D22); absent otherwise. */
  perToken?: true;
}

/** Whether the surface that asked shows the note on subplanners now: no other on this computer does after it (ADR-0055 D22). */
export interface SubplannerNoteResponse {
  show: boolean;
}

/** The line that names the `Planned-with` trailer, for the surface about to ask for a merge; absent where this computer has seen it, or the trailer is off (ADR-0030). */
export interface TrailerNoteResponse {
  line?: string;
}

/**
 * One runner account (ADR-0082) as the daemon lists it: a sign-in of its own
 * for one coding agent, run as the runner `runnerId` (`claude-code:work`).
 */
export interface RunnerAccountEntry extends RunnerAccountRef {
  /** The agent's name, such as `Claude Code`; `name` is the runner's, `Claude Code · Work`. */
  agentLabel: string;
  name: string;
  /** The folder the agent signs in under for this account. */
  home: string;
  /** {@link home} as a person reads it, the home as `~`; an older daemon sends none. */
  shownHome?: string;
  /** The variable that moves the agent's sign-in there, such as `CLAUDE_CONFIG_DIR`. */
  homeVariable: string;
  enabled: boolean;
  /** Whether the account's runner can also be the planner: its agent's connector plans. */
  plans: boolean;
  /** The account's own sign-in verdict in the requested workspace, as `RunnerEntry.auth`. Absent when its agent is not installed. */
  auth?: RunnerAuth;
  /** Why the account's runner cannot be used, as `RunnerEntry.reason`: its agent not installed, say. */
  reason?: string;
  /**
   * Set only where Ordewell has no login to run for the agent (Pi, Qwen Code):
   * how to sign the account's folder in by hand, as a sentence. A client
   * shows it in place of its Sign in action, which the daemon would refuse.
   */
  byHand?: string;
}

/** An agent that takes accounts, and how: what an Add form offers. */
export interface AccountAgent {
  runner: string;
  label: string;
  homeVariable: string;
  /** The agent's own default folder, the plain runner's sign-in, which no account may use. */
  defaultHome: string;
}

export interface AccountsResponse {
  accounts: RunnerAccountEntry[];
  /** Every agent an account can be added for, in picker order. */
  agents: AccountAgent[];
}

/** An account added, renamed or removed: the account as it is now (or was, removed), and the list after. */
export interface AccountChangeResponse extends AccountsResponse {
  account: RunnerAccountEntry;
}

export interface AddAccountRequest {
  runner: string;
  label: string;
  /** Derived from the label when absent. */
  id?: string;
  /** An existing folder, absolute or `~/`; absent creates `~/.ordewell/accounts/<runner>/<id>`. */
  home?: string;
  /** The session it was added from: its runner goes on there too, when the daemon holds it, as well as in the default (ADR-0086). */
  sessionId?: string;
}

/** Where the computer's connection to the relay stands (ADR-0088), whichever daemon holds it. */
export type RelayLinkState =
  /** No relay is set, no daemon holds the link yet, or nobody needs it: no phone is paired and no code is open. */
  | 'off'
  | 'connecting'
  | 'connected';

/** A phone paired with this computer. Its keys stay in the daemon's files. */
export interface PairedPhoneEntry {
  id: string;
  name: string;
  /** ISO time. */
  pairedAt: string;
  /** ISO time it was last connected, to about a minute; absent for one that has not connected since it was paired. */
  lastSeen?: string;
  /** That its notices do not arrive and why, as a sentence to show; absent while nothing is known to be wrong. */
  notices?: string;
}

/** The switch *Remote access* (ADR-0088): whether this computer connects to a relay, for its phones. */
export interface RemoteAccessState {
  on: boolean;
  /** Where `ORDEWELL_RELAY_URL` is set, in words, while it is: it decides then, and the switch changes nothing. */
  setIn?: string;
}

/** Only a person at the computer changes it: the route refuses a phone, and a task's or a planner's process. */
export interface RemoteAccessRequest {
  on: boolean;
}

export interface PhonesResponse {
  /** The relay phones reach this computer through; null while remote access is off, or its address cannot be used. */
  relay: string | null;
  /** Absent from a daemon of before the switch. */
  remote?: RemoteAccessState;
  link: RelayLinkState;
  /** Why the relay cannot be used now, as a sentence to show. */
  problem?: string;
  phones: PairedPhoneEntry[];
}

/** An invite for one phone: used once, and until `expires`. A newer one replaces it. */
export interface PairPhoneResponse {
  /** Names the invite, for whoever showed it to end it (`phones.endInvite`). No secret: the relay sees it too. */
  id: string;
  /** The `ordewell://pair` URI to show as a QR code. Whoever reads it can pair, so it is shown and never kept. */
  uri: string;
  /** Unix seconds. */
  expires: number;
  /** Whether the relay can be reached now: until it is `connected`, no phone can use the invite. */
  link: RelayLinkState;
  problem?: string;
}

/** The same invite as a code to type into the app, for a phone with no camera at hand. As secret as the `uri`. */
export interface TypedCodeResponse {
  /** Twelve characters, to be shown in groups (`groupTypedCode`). */
  code: string;
  /** The relay's address, to type beside the code. Absent for the relay the app asks by itself. */
  relay?: string;
}

/** A push credential, as the push endpoint gave it to the phone (`isPushCredential`). The computer keeps it with that phone alone. */
export interface PushCredentialRequest {
  credential: string;
}

/** Whether the computer holds a credential of the phone that asks: false also once the push endpoint refused it, and the phone then gets a new one. */
export interface PushHeldResponse {
  held: boolean;
  /** For how many more seconds this phone is to expect no notice, because its last one was refused; absent while nothing is known to be wrong. */
  wait?: number;
}

export interface EndInviteResponse {
  /** False when there was no such invite left to end: a phone has just taken it, a newer one replaced it, or it expired. */
  ended: boolean;
}

/**
 * The agent's own login for one account, for the client to run in its login
 * terminal as it runs any runner's (ADR-0052): `argv` with the client's
 * environment, the workspace's on top, then `env` on top of both. The client
 * then asks `runners.list` with `recheck=<runnerId>` to read the outcome.
 */
export interface AccountLoginResponse {
  runner: string;
  label: string;
  argv: string[];
  env: Record<string, string>;
}

/**
 * Sent on every session socket when an account is added, renamed or removed,
 * whole each time and unstamped: a surface replaces what it holds and reads
 * `runners.list` again for the runners and planners it offers.
 */
export interface AccountsChangedFrame {
  type: 'accounts_changed';
  accounts: RunnerAccountRef[];
}

/**
 * Sent on every session socket after a settings write the daemon takes, and
 * when the settings file changes under it (ADR-0084 M8), unstamped: it only
 * says to read them again, since what a client reads depends on its session.
 * `changedKeys` names the env or setting keys that changed, without values; it
 * is optional so older daemons and clients retain their existing behaviour.
 */
export interface SettingsChangedFrame {
  type: 'settings_changed';
  changedKeys?: string[];
}

/**
 * Sent unstamped on every socket that hears the workspace when what its
 * session list says changed with no session's own frame to say it: a pin or
 * an unpin (`pins`), a session opened (`opened`, which moves its
 * `lastOpenedAt`), sessions' logs trimmed by the sweep (`trimmed`, which
 * sets their `trimmedAt` and shrinks their `dataBytes`), or sessions deleted
 * by it (`deleted`). A surface reads the list, or the pins, again: the frame
 * carries neither, as `settings_changed` carries no settings.
 */
export interface SessionsChangedFrame {
  type: 'sessions_changed';
  workspace: string;
  change: 'pins' | 'opened' | 'trimmed' | 'deleted';
}

/**
 * Sent unstamped on every socket that hears the workspace once the sweep of
 * what earlier runs left there has finished: the one the daemon starts when a
 * workspace's first socket opens, or a Merge, Discard or Remove the user asked
 * of one. `freed` is what the sweep removed on its own, nothing after an
 * action: whole runs, and with `worktrees` the worktrees of landed tasks in
 * runs it kept; `trimmed` the logs of sessions unopened for the configured
 * days it removed in the same pass; `deleted` the whole sessions it deleted,
 * unused for the days the user chose; `unmerged` and `unreadable` count what
 * waits for the user, which `workspaces.leftovers` lists.
 */
export interface LeftoversSweptFrame {
  type: 'leftovers_swept';
  workspace: string;
  /** `worktrees` is absent when none went, and from a daemon older than it. */
  freed: { bytes: number; runs: number; worktrees?: number };
  /** Absent from a daemon older than the trim; `days` is absent from one older than the setting. */
  trimmed?: { bytes: number; sessions: number; days?: number };
  /** Absent when no session was deleted. */
  deleted?: { sessions: number; days: number };
  unmerged: number;
  unreadable: number;
}

/** `workspaces.leftovers`: the runs nobody holds that keep work the user's branch lacks, and the folders git can no longer read. */
export interface LeftoversResponse {
  unmerged: UnmergedLeftover[];
  unreadable: UnreadableLeftover[];
}

/** `workspaces.leftoverMerge`: Merge all's outcome for the run, and whether the run went once merged. */
export interface LeftoverMergeResponse {
  result: IsolationMergeResult;
  freed: boolean;
}

/** `workspaces.leftoverDiscard`: the branches a task's work that never landed was kept on. */
export interface LeftoverDiscardResponse {
  preserved: string[];
}

/** The workspace's pinned session ids, the most recently pinned last (`sessions.pins`, `sessions.pin`, `sessions.unpin`). */
export interface SessionPinsResponse {
  pins: string[];
}

/**
 * `sessions.migratePins`: pins a surface kept on its own, offered once.
 * `source` names that store (the desktop sends `desktop:` and its window's
 * key); the daemon keeps it under the computer the request names (its machine
 * headers), refusing one that names none, so two computers' stores with the
 * same key are two sources. An offer of a source already taken in from that
 * computer adds nothing.
 */
export interface MigratePinsRequest {
  source: string;
  pins: string[];
}

/** `migrated` false: this computer's source was taken in before, so the surface may forget its own copy all the same. */
export interface MigratePinsResponse extends SessionPinsResponse {
  migrated: boolean;
}

/** `sessions.open`: the time recorded as the session's `lastOpenedAt`. */
export interface SessionOpenedResponse {
  lastOpenedAt: string;
}

/**
 * The messages waiting for the session's planner, whole each time and
 * unstamped, so it replaces what a client holds. Sent on every change, and on
 * join when any wait: a socket's `connected` starts from an empty queue.
 */
export interface PlannerQueueFrame {
  type: 'planner_queue';
  sessionId: string;
  queue: QueuedPlannerMessage[];
}

/**
 * The other machines with a socket open on a session (ADR-0084 M9), whole each
 * time and unstamped. Sent only to sockets of the machine doing the work, for
 * every session of the daemon: on each change, and on join where any are
 * connected, so a socket's `connected` starts from none.
 */
export interface PresenceFrame {
  type: 'presence';
  sessionId: string;
  machines: ConnectedMachine[];
}

/** `POST /api/sessions/:id/presence/disconnect`: the id of a machine in a {@link PresenceFrame}. */
export interface DisconnectRequest {
  machine: string;
}

/** How many of that machine's sockets were closed, on every session of this daemon. */
export interface DisconnectResponse {
  disconnected: number;
}

/** A queued message's id; absent while it waits behind an opening that has none to give yet. */
export interface QueueMessageResponse {
  id?: string;
}

/** `removed` is false when a turn already had the message, which then must not come back to a composer. */
export interface UnqueueMessageResponse {
  removed: boolean;
  text?: string;
  /** The files it was sent with, which the session keeps, for the composer to send again; absent when none. */
  attachments?: Attachment[];
}

/** One skill as a composer lists it: never its body (a task card shows the name, the planner reads the rest). */
export interface SkillEntry {
  name: string;
  description: string;
  appliesTo: 'planner' | 'task';
  userInvocable: boolean;
  /** Only a person may load it: a planner that reads its name cannot. Absent otherwise, and from an older daemon. */
  userOnly?: true;
}

export interface SkillsResponse {
  skills: SkillEntry[];
}

export interface RunnersResponse {
  runners: RunnerEntry[];
  orchestratorModel: string;
  /**
   * The daemon's `process.platform`: where the agents are installed and run,
   * which a surface on another machine cannot read for itself. Absent from a
   * daemon that predates it.
   */
  platform?: string;
  /**
   * The runners whose install or sign-in probe was still out when a
   * `partial=1` list answered: not listed yet, and a later `cached=1` read
   * has them. Absent when none is.
   */
  pendingRunners?: string[];
}

type PlannerCompactionMessage = Extract<SessionMessage, { type: 'planner_compaction' }>;

/** Sessions: a saved one comes off its file, a live one from the pool's store. */
export interface SessionResponse {
  meta: SessionMeta;
  plan: SurfacePlanState;
  /**
   * The planner transcript, which the phase-tagged `plan` does not keep: what
   * a client that joins the session or only reads it redraws its conversation
   * from. Absent from a daemon that predates it.
   */
  conversation?: Pick<SurfacePlan, 'conversationHistory' | 'researchLog' | 'plannerUsage' | 'pendingTurns'>;
  /**
   * The live session's run as `Session.runSnapshot()` holds it, isolation
   * marks and handoff included. Absent for a session nobody holds: the saved
   * file has no run to speak of, and a surface does not rebuild one from it.
   */
  run?: RunView;
  /**
   * The planner turn running now, as {@link AdoptSessionResponse.plannerTurnId}:
   * how a client that joined the session at its holder (ADR-0063 H8), and so
   * never loads it, tells a live turn from one whose end it missed.
   */
  plannerTurnId?: string;
  /** The planner compaction running now, as {@link AdoptSessionResponse.plannerCompaction}. */
  plannerCompaction?: PlannerCompactionMessage;
  /** What the planner turn running now has shown, as {@link AdoptSessionResponse.plannerTurn}. */
  plannerTurn?: PlannerTurnReplay;
  /**
   * The last broadcast of the session's socket this read accounts for, taken
   * in the same turn as the read. Only a live session's: the saved file is no
   * point in a stream. Absent from a daemon older than the field, when a
   * client can only apply every frame it held behind the read.
   */
  position?: StreamStamp;
}

export interface AdoptSessionResponse extends OkResponse {
  plan: SurfacePlan;
  goal: string;
  /** The adopted session's run, as {@link SessionResponse.run}. */
  run?: RunView;
  /**
   * The planner turn holding the session when it was adopted. Absent when none
   * is, which is what lets a surface that lost a turn end settle it.
   */
  plannerTurnId?: string;
  /**
   * The planner compaction running when the session was adopted, as its start
   * was announced (ADR-0017). It has no turn of its own, so `plannerTurnId`
   * cannot tell a surface that joins mid-compaction the planner is busy; this
   * can, and the id is the one its end will carry. Absent when none is.
   */
  plannerCompaction?: PlannerCompactionMessage;
  /**
   * What the conversation has shown since the planner turn running now
   * started (ADR-0017 R1): its start, then its frames in the order they went
   * out, folded. Read in the tick `plan` and `position` are, so a surface
   * draws the transcript as `beforeOpenTurn` cuts it, these, then the frames
   * past `position`, and has each once. Absent when no turn runs, and from a
   * daemon older than the field, where a surface opens the turn from
   * `plannerTurnId` alone.
   */
  plannerTurn?: PlannerTurnReplay;
  /** What of the adopted session's socket this answer accounts for, as {@link SessionResponse.position}. */
  position?: StreamStamp;
  /** When the sweep removed its raw logs, as `SessionMeta.trimmedAt`: the surface says so where they were. */
  trimmedAt?: string;
}

/** A conversation as a surface redraws it, whole or the newest part of one. */
export type ConversationPart = Pick<SurfacePlan, 'conversationHistory' | 'researchLog' | 'plannerUsage' | 'pendingTurns'>;

/**
 * What a client that draws the chat before the plan is answered by
 * `sessions.load?part=chat` (ADR-0090, "Opening a session"): small whatever
 * the session's size, and all that is needed to read the chat, to see what
 * waits for the person and to follow the socket from `position`. A daemon
 * older than the parts answers {@link AdoptSessionResponse}, which has no
 * `part`: the whole session, which says as much.
 */
export interface SessionChatPart extends OkResponse {
  part: 'chat';
  goal: string;
  /** What of the session's socket this answer accounts for. */
  position: StreamStamp;
  /** Nothing was told since the `since` that was asked with: what the client holds is how it stands, and the rest is left out. */
  unchanged?: true;
  conversation?: ConversationPart;
  /**
   * The moment (ISO) this part goes back to, when it follows on from what the
   * client said it holds (`after`): everything from then on is here, and what
   * is older stays as the client has it. Absent when the part stands alone.
   */
  joins?: string;
  /**
   * The moment (ISO) the oldest of this part began, when anything older was
   * left out: nothing of that moment is, so what is still to be read is
   * everything strictly before it, asked for with it as `before`.
   */
  earlier?: string;
  /**
   * Set on an older page: the `before` it was asked with. It has the newest of
   * what is older than that and nothing else of the session. A daemon older
   * than the pages answers the newest part again, without this.
   */
  before?: string;
  plannerTurnId?: string;
  plannerCompaction?: PlannerCompactionMessage;
  plannerTurn?: PlannerTurnReplay;
  /** The planner's approval requests still waiting at `position`. */
  approvals?: ApprovalRequestMessage[];
  /** What waits for the person and whether anything runs, ahead of the tasks themselves. */
  run?: Pick<RunView, 'activity' | 'escalations'>;
  /** The plan's progress, as a surface counts it. */
  progress?: { done: number; total: number };
  trimmedAt?: string;
}

/**
 * One task of the plan and of its run, told once (`planRows`): `run` is only
 * what the run says of it that the task itself does not, and `gone` names what
 * the task says and the run does not.
 */
export interface PlanRow extends RunRow {
  task: SurfaceTask;
  /**
   * The task is as a list draws it (`outlineTask`), and this names its long
   * fields as they are now: a {@link SessionTaskPart} with the same word has
   * them. Absent on a task that is whole.
   */
  long?: string;
}
export interface RunRow {
  run?: Record<string, unknown>;
  gone?: string[];
  /** The same of its subtasks, in their order; absent when none of them differs. */
  subtasks?: RunRow[];
}

/**
 * What `sessions.load?part=plan` answers: the plan and its run at `position`.
 * With `since` it is the difference from the reading so named, which the
 * client holds: only the tasks that changed. With `light` each task is as a
 * list draws it, and is read whole when it is opened ({@link SessionTaskPart}).
 */
export interface SessionPlanPart extends OkResponse {
  part: 'plan';
  position: StreamStamp;
  /** Names this reading, for the next to be asked as its difference. */
  reading: string;
  since?: string;
  /** The ids of the plan's tasks in its order; absent when it is that of `since`. */
  order?: string[];
  rows: PlanRow[];
  /** The plan without its tasks, and the run without its own; each absent when it is as it was in `since`. */
  plan?: Omit<SurfacePlan, 'tasks' | keyof ConversationPart>;
  run?: Omit<RunView, 'tasks'>;
  /** The run's tasks whole, when they are not the plan's one for one; `rows` then tell the plan's alone. */
  runTasks?: RunTask[];
}

/**
 * What `sessions.load?part=task&task=` answers, for a task a list was sent
 * without its long fields: it whole, and the word its row names those by.
 * Asked for a subtask, it is the plan's own task that holds it. Without `task`
 * when it left the plan.
 */
export interface SessionTaskPart extends OkResponse {
  part: 'task';
  position: StreamStamp;
  task?: SurfaceTask;
  long?: string;
}

export interface TaskLogAttemptsResponse {
  /** Captured with the synchronous listing, including an empty listing. */
  position?: StreamStamp;
  attempts: number[];
}

export interface TaskLogResponse {
  /** Captured with the synchronous log read; live batches after it are not in events. */
  position?: StreamStamp;
  attempt: number;
  /** Empty beside `tail` or `page`. */
  events: TaskLogEvent[];
  /** The log's end, for a client that asked with `blocks=1`. A daemon older than that answers every event. */
  tail?: TaskLogTail;
  /** What came before the block it was asked `before`. */
  page?: TaskLogPage;
}

/**
 * `POST /api/sessions/:id/attachments`: one file, its bytes in base64. An image
 * is shrunk before it is sent (`MAX_IMAGE_LONG_SIDE`, `MAX_IMAGE_BYTES`); a PDF
 * is sent as it is, up to `MAX_ATTACHMENT_ORIGINAL_BYTES`. This route's body
 * may be up to `MAX_ATTACHMENT_UPLOAD_BODY_BYTES`, over the daemon's 10 MiB
 * cap for every other one; a body over it is refused 413 with
 * `attachment_too_large`. Every refusal carries an `AttachmentErrorCode` as
 * its `code`.
 */
export interface AttachmentUploadRequest {
  name: string;
  mime: string;
  /** The file's bytes, standard base64 with its padding. */
  data: string;
}

/** The attachment as it was kept: a message refers to it by `id`. */
export type AttachmentUploadResponse = Attachment;

/**
 * `GET /api/sessions/:id/attachments/:hash`: a file one of the session's
 * messages was sent with, whole, or with `preview=1` a picture's small version,
 * whose type, size and sides are its own. Refused with 404: `attachment_missing`
 * for a hash no message of this session holds and for a file that is gone or
 * changed, `attachment_no_preview` where there is no small version.
 */
export interface AttachmentContentResponse {
  /** The name the message gives it, for display only. */
  name: string;
  kind: AttachmentKind;
  mime: AttachmentMime;
  /** How many bytes `data` holds. */
  bytes: number;
  width?: number;
  height?: number;
  /** Standard base64 with its padding. */
  data: string;
}

/** `GET /api/sessions/:id/children`: every plan below the root, parents before their children. */
export interface ChildListResponse {
  children: ChildPlanEntry[];
}

/**
 * `GET /api/sessions/:id/tree`, with `under` a node's path for one plan of it
 * and `from` for a later page: how the plans below the root are doing (ADR-0055
 * D20). Derived as it is asked for and never pushed: `child_tree` frames say
 * when to ask again. An older daemon has no such route and answers 404 with no
 * `code`; a client then draws the list alone.
 */
export type PlanTreeResponse = TreeOverview;

/**
 * `GET /api/sessions/:id/children/:childId`. Taken with `position`, which is
 * the last frame of the child's socket it accounts for. The numbering counts
 * only what a socket was watching, so a surface opens the socket first and
 * reads this and the child's logs after it.
 */
export type ChildPlanResponse = ChildPlanView & { position: StreamStamp };

/** `POST /api/sessions/:id/children/:childId/message`: `woken` opened a turn, `queued` goes with the next one the slots allow. */
export interface ChildMessageResponse {
  status: Extract<ChildMessageOutcome, { ok: true }>['status'];
}

/**
 * `POST /api/sessions/:id/children/:childId/tasks/:taskId/message`, body
 * `{ message }`, and `.../checkpoint/approve|reject`, body `{ question, reason? }`:
 * what the child's runner was told. `question` is the words the person read
 * (`ChildPlanEntry.checkpoints` names the tasks, `tasks[].checkpoint` of the view
 * holds them), so an answer can never reach a later question. `id` is the message
 * delivered, which a watching surface sees again on the child's socket; absent
 * for an answer, and for a message that resumed a paused task rather than reach
 * a running one.
 */
export interface ChildTaskControlResponse {
  message: string;
  id?: string;
}

/**
 * A session's run as the daemon finds it when it answers the list: at work
 * now, which the saved `status` cannot say (it reads `approved` for as long
 * as a run lasts). `done`/`total` count as `planProgressCount` does and come
 * only from a session this daemon holds; another host's run (ADR-0049) is
 * known only by its lease's `runLive`, so it carries no counts and may lag
 * its settling by a heartbeat.
 */
export interface SessionRunActivity {
  live: true;
  done?: number;
  total?: number;
}

/**
 * A session's planner as the daemon finds it when it answers the list: a turn
 * or a compaction in flight, which neither the saved `status` nor `run` says.
 * Only a session this daemon holds carries it.
 */
export interface SessionPlannerActivity {
  live: true;
}

/**
 * What waits on the user in a listed session (ADR-0053), which neither the
 * saved `status` nor `run` says: how many escalations it has, and `failed`
 * when one of them is a failure (`failed`, `out-of-rounds` or `blocked-run`). Only a session
 * this daemon holds carries it: another host's lease says nothing of its waits.
 */
export interface SessionNeedsYou {
  count: number;
  failed?: true;
}

/** Another live host that has a listed session open (ADR-0049): its lease's process and what kind of host it is. */
export type SessionHolder = Pick<SessionHeld['holder'], 'pid' | 'host'>;

/**
 * A listed session: its saved record, and `run` while it is at work. No `run` means none, or a daemon that predates it.
 * `planner` is set while its planner is at work, apart from `run`, which means a live run.
 * `needsYou` is set while something in it waits on the user, live run or not:
 * for one no host holds, its run's work that is `unmerged`.
 * `connected` is the other machines on it, told only to a caller on the machine doing the work.
 * `heldBy` is the live host that has it open, when that is not this daemon.
 * `dataBytes` is what its data dir holds on disk, its logs and its children's:
 * absent from a daemon older than it.
 */
export type SessionListEntry = SessionMeta & { run?: SessionRunActivity; planner?: SessionPlannerActivity; needsYou?: SessionNeedsYou; connected?: ConnectedMachine[]; heldBy?: SessionHolder; dataBytes?: number };

export type SessionListResponse = SessionListEntry[];

/** The session a workspace's user changed last, as a start screen names it (`sessions.last`). */
export interface LastGoal {
  sessionId: string;
  /** On one line and cut short, control characters removed. */
  goal: string;
  /** Tasks and subtasks completed, of `total`. */
  done: number;
  total: number;
  /** An attempt of some task has started, so a plan with nothing done is not one never run. */
  ran?: true;
  /** Every completed task has a passing verdict: none was marked complete by hand. */
  passed?: true;
  failed?: number;
  /** Tasks waiting on the user; in a live run whose host says, whatever else waits on them too. */
  waiting?: number;
  skipped?: number;
  /** At work now, or cut off when its host went with a task at work. */
  run?: 'running' | 'interrupted';
  /** Whether the last run's work is in the user's branch; absent where there was none to merge. */
  merge?: 'unmerged' | 'merged';
}

/** `last` is null where the workspace has no session this machine saved. */
export interface LastGoalResponse {
  last: LastGoal | null;
}

export interface SettingsResponse {
  orchestratorModel: string;
  /** Who plans (ADR-0009) — a vendor id, or a runner serving as a harness planner. */
  aiProvider: PlannerBackendId;
  plannerThinkingEffort: string;
  /**
   * The vendor whose key was found but is not used for planning, because the
   * coding agent detection found plans (ADR-0076): a surface's first screen
   * says so once. Absent when the user named the planner or no key was found.
   */
  unusedPlanningKey?: AiProvider;
  /** Full (true) or Guarded (false), ADR-0001; the user's saved level (ADR-0030). */
  autonomousMode: boolean;
  maxParallel: number;
  traces?: import('./telemetry/otlp').TraceSettings;
  modelAllowlist: UserSettings['modelAllowlist'];
  plannerModels: UserSettings['plannerModels'];
  /**
   * The run settings (ADR-0030): the named open session's own copy when one is
   * asked about, else the file's values, each at its default until set.
   */
  run: GlobalRunSettings;
  /**
   * Whether this daemon offers delegation (ADR-0055 D21): true unless it runs
   * under the kill switch `ORDEWELL_DELEGATION=0`, so a surface that cannot
   * read the daemon's environment, a webview or the desktop's renderer, asks
   * here. Offered is not on: `run.delegationTokens` says that. Absent from a
   * daemon older than the field, which offered delegation only in a checkout.
   */
  delegationOffered?: boolean;
  /**
   * Set while a change of Subplanners made in the named open session has not
   * reached its planner, which takes it with the user's next message
   * (ADR-0055 D21). Absent once it has, and where no session is named.
   */
  delegationPending?: boolean;
}

/** What `PATCH /api/settings/containers` answers: why the change was refused, if it was, and where the setting stands. */
export interface ContainerChangeResponse {
  refused: ContainerProblem[];
  status: ContainerStatus;
}

/** What `PATCH /api/settings` answers: the settings as they now stand, plus what the write itself decided. */
export interface SettingsUpdateResponse extends SettingsResponse {
  /**
   * Which model a planner switch landed on and why — remembered for that
   * backend, its catalog default, or none. Present only when the write changed
   * the planner; absent for every other write, where nothing was recalled.
   */
  switchRecall?: PlannerModelRecall;
  /** Env keys the daemon refused to apply, so a client does not persist what the daemon would not. */
  rejectedEnvKeys?: string[];
  /**
   * Keys the daemon applied but could not save to `~/.ordewell/.env` (a
   * credential, the default planner choice, Parallel tasks):
   * each holds for this daemon's life only. The default planner choice and
   * Parallel tasks keys whose last save failed are held by the daemon and
   * named here, and on a settings read too, until a save of that key
   * succeeds. The desktop app, which has no file of its own, says in the chat
   * that the next start will not have them: the entered key or endpoint, and
   * once per failure the default planner or Parallel tasks.
   */
  unsavedEnvKeys?: string[];
}

export interface WorkspacesResponse {
  workspaces: string[];
}

/** A folder this computer has a saved session in. */
export interface KnownProject {
  path: string;
  /** When a session in it last changed (ISO). */
  lastUsedAt: string;
}

/** What `workspaces.projects` answers: the last used first. */
export interface ProjectsResponse {
  projects: KnownProject[];
}

/**
 * The repositories and branches a run would isolate, as a surface shows them
 * before there is a run. Read-only: nothing about it is authoritative once a
 * run starts, which reads the base branch again.
 */
export interface IsolationPreviewResponse {
  preview: IsolationPreview;
}

export interface ApprovalsResponse {
  pending: PendingApproval[];
  approvedScopes: string[];
}

export interface ApprovalAnswerResponse extends OkResponse {
  granted: boolean;
  decision: ApprovalDecision['decision'];
}

/**
 * Where a frame stands in its session's broadcast stream. A client holding
 * several sockets on one session gets every broadcast on each, and a frame's
 * content is no identity: two identical status frames are the same JSON. `seq`
 * rises by one per broadcast of the session for as long as the daemon runs,
 * whichever Session object holds the id; `stream` names the daemon process,
 * so a restarted daemon's numbering is never compared with the last one's.
 */
export interface StreamStamp {
  stream: string;
  seq: number;
}

/** A broadcast as the session's socket carries it. Unstamped from a daemon older than the stamp. */
export type SessionFrame = (SessionMessage | SessionNotice) & Partial<StreamStamp>;

export type ApprovalRequestMessage = Extract<SessionMessage, { type: 'approval_request' }>;

/**
 * What a session's socket sends right after `connected`: its run as it stands,
 * so a client that joins mid-run has the run view before the next update,
 * and the planner's approval requests
 * still waiting, which no later frame would announce again. `seq` is the last
 * broadcast it accounts for. Session broadcasts are {@link SessionFrame}s;
 * host-owned account limits have their own snapshot and revision.
 */
export interface RunSnapshotFrame extends Partial<StreamStamp> {
  type: 'run_snapshot';
  sessionId: string;
  view: RunView;
  /** Absent from a daemon older than the field: nothing is known, not "none waiting". */
  approvals?: ApprovalRequestMessage[];
}

/**
 * The tree below a root, on the root's socket, whole each time: unstamped, so
 * it replaces what a surface holds. Sent after the greeting and whenever a
 * child opens, ends or changes state; a session with no child plan sends none.
 *
 * A child's own socket is `/ws/session/:root/child/:childId`: `connected`, then
 * a `run_snapshot` under the child's id and frames numbered on its own count,
 * with no approvals (ADR-0056 M8) and no account limits. It closes with 4404
 * for what this root does not hold, or a root no longer loaded; 1012 when the
 * root is replaced, so reconnect; 1001 when the root is closed.
 */
export interface ChildTreeFrame {
  type: 'child_tree';
  sessionId: string;
  children: ChildPlanEntry[];
}

/** Independent of run snapshot stamps: quota reads have their own revision. */
export interface AccountLimitsFrame extends AccountLimitsMessage {
  sessionId: string;
  stream: string;
  revision: number;
}

/**
 * Which tree a user read looks at, per repository (ADR-0064 R2): the user's
 * checkout on disk, a run's integration branch from git objects, or a task's
 * worktree on disk while it exists and its branch after.
 */
export type ViewScopeKind = 'checkout' | 'integration' | 'task';

/**
 * The query every file and git read takes. `repo` is a repository of the
 * workspace relative to it, `.` for the root; `scope` defaults to the checkout.
 * An integration scope names its session, a task scope its session and task.
 */
export interface ReadTarget {
  workspace: string;
  repo?: string;
  scope?: ViewScopeKind;
  sessionId?: string;
  taskId?: string;
}

/**
 * What an answer was read at (ADR-0064 R5), so a later write can say what it
 * saw: the files on disk over `commit` (null for a repository with none yet),
 * or the tree of `commit` alone. `branch` is the scope's branch, for the
 * breadcrumb: the checkout's, the integration branch or the task's.
 */
export interface ReadAt {
  repo: string;
  scope: ViewScopeKind;
  source: 'disk' | 'commit';
  commit: string | null;
  branch: string | null;
}

/**
 * A path's change in its scope: against HEAD in the checkout, against the
 * run's base on the integration branch, against the task's start in a task.
 * `?` untracked, `U` conflicted.
 */
export type FileChangeStatus = 'M' | 'A' | 'D' | '?' | 'U';

/**
 * Where a symbolic link leads, as the daemon follows it (ADR-0064 R3): `text` is what the link holds. A place inside is
 * named by the repository of the workspace that holds it, which may not be the one listed. A link that leads out of the
 * scope, to a path never shown, or nowhere, says so in `why`, one sentence for the person.
 */
export type FileLink =
  | { to: 'file' | 'directory'; text: string; repo: string; path: string }
  | { to: 'outside' | 'refused' | 'missing'; text: string; why: string };

export interface FileTreeEntry {
  name: string;
  /** From the repository's scope root, `/`-separated: what every other read takes. */
  path: string;
  /** A link is listed as one, never opened in place, and says where it leads in `link`; a nested repository is a `repository`. */
  kind: 'file' | 'directory' | 'symlink' | 'repository';
  /** Set on a `symlink`, by a daemon that says where one leads. */
  link?: FileLink;
  ignored: boolean;
  /** A directory's is `M` when anything below it changed, or `?` when all of it is untracked. */
  status?: FileChangeStatus;
  /** The task whose work changed it: the task itself in its own scope, the task that landed it on an integration branch. */
  taskId?: string;
}

/** `GET /api/files/tree`: one directory's entries, `dir` `''` for the root. */
export interface FileTreeResponse {
  at: ReadAt;
  dir: string;
  entries: FileTreeEntry[];
}

/**
 * `GET /api/files/content`: a file's text and the sha256 of its bytes, or why there is none (ADR-0064 R5).
 * With `encoding=base64`, its bytes whatever they hold, typed by its extension, under a cap of their own:
 * a daemon older than the value ignores it and answers as without, which a client takes for "no bytes here".
 * With `unlessHash` too, `unchanged` when the file's sha256 is still that one, so a client that shows a file
 * asks whether it changed without the bytes crossing again.
 * `link` is set where the path is itself a link, whose file this then is. A refusal of such a path carries it too, beside
 * its `code`.
 */
export type FileContentResponse =
  | { at: ReadAt; path: string; kind: 'text'; text: string; hash: string; size: number; link?: FileLink }
  | { at: ReadAt; path: string; kind: 'binary'; size: number; link?: FileLink }
  | { at: ReadAt; path: string; kind: 'too-large'; size: number; limit: number; link?: FileLink }
  | FileBytesAnswer
  | FileUnchangedAnswer;

/**
 * `encoding=base64`'s answer: `base64` decodes to the file's `size` bytes; `contentType` is read from its extension
 * alone; `hash` is their sha256, as a text read's is.
 */
export interface FileBytesAnswer { at: ReadAt; path: string; kind: 'bytes'; base64: string; contentType: string; hash: string; size: number; link?: FileLink }

/** `unlessHash`'s answer when the file is still the one with that hash: no bytes. */
export interface FileUnchangedAnswer { at: ReadAt; path: string; kind: 'unchanged'; hash: string; size: number }

/** What `encoding=base64` answers: the bytes, `unchanged` against `unlessHash`, or `too-large` against the bytes cap. */
export type FileBytesResponse = FileBytesAnswer | FileUnchangedAnswer | Extract<FileContentResponse, { kind: 'too-large' }>;

export interface FileFindMatch {
  path: string;
  /** Set on a text match: its 1-based line and the line itself, trimmed to a preview. */
  line?: number;
  preview?: string;
  /** Set on a name match that is a link. */
  link?: FileLink;
}

/** `GET /api/files/find`: paths whose name holds `query`, or lines holding it with `text`; `truncated` once the cap is hit. */
export interface FileFindResponse {
  at: ReadAt;
  query: string;
  mode: 'name' | 'text';
  matches: FileFindMatch[];
  truncated: boolean;
}

export interface GitRepoInfo {
  repo: string;
  /** Null on a detached HEAD. */
  branch: string | null;
  detached: boolean;
  /** Null in a repository with no commit yet. */
  head: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
}

/** `GET /api/git/repos`: the workspace's repositories (ADR-0014), as the checkout has them. */
export interface GitReposResponse {
  repos: GitRepoInfo[];
}

export interface GitStatusChange {
  path: string;
  /** git's letter: `M`, `A`, `D`, `R`, `C` or `T`. */
  status: string;
  /** A rename's or copy's old path. */
  from?: string;
}

/** `GET /api/git/status`: the checkout's own changes, as `git status` sorts them. */
export interface GitStatusResponse {
  at: ReadAt;
  staged: GitStatusChange[];
  unstaged: GitStatusChange[];
  untracked: string[];
  conflicted: string[];
}

export interface GitDiffFile {
  path: string;
  status: string;
  /** Null for a binary change. */
  added: number | null;
  removed: number | null;
}

/**
 * `GET /api/git/diff`: the changed files first, and with `path` that one file's
 * patch (ADR-0064 R5). `from` and `to` name what was compared, null for the
 * index or the working tree.
 */
export interface GitDiffResponse {
  at: ReadAt;
  from: string | null;
  to: string | null;
  files: GitDiffFile[];
  patch?: string;
}

export interface GitCommitSummary {
  sha: string;
  parents: string[];
  /** The refs pointing at it, as `git log --decorate` names them (`HEAD -> main`, `tag: v1`, `origin/main`). */
  refs: string[];
  subject: string;
  author: string;
  email: string;
  /** ISO 8601, the author date. */
  date: string;
}

/** `GET /api/git/log`: one page of commits, newest first, with parents for the graph; `cursor` fetches the next, null at the end. */
export interface GitLogResponse {
  repo: string;
  ref: string;
  commits: GitCommitSummary[];
  cursor: string | null;
}

/** `GET /api/git/commit`: one commit and the files it changed against its first parent; with `path`, that file's patch. */
export interface GitCommitResponse {
  repo: string;
  commit: GitCommitSummary & { body: string };
  files: GitDiffFile[];
  patch?: string;
}

/** The session, run and task a branch or worktree of Ordewell's belongs to, as the saved isolation records name them. */
export interface OrdewellRefOwner {
  sessionId: string;
  runId: string;
  /** Absent on a run's integration branch. */
  taskId?: string;
}

export interface GitBranchInfo {
  name: string;
  sha: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  current: boolean;
  /** The tip commit's committer date, ISO 8601 with its offset; empty if git gave none. */
  date: string;
  /** The tip commit's subject line. */
  subject: string;
  /** Set on a branch Ordewell made, when a saved run still names it. */
  owner?: OrdewellRefOwner;
  /** The saved runs that land on this branch at Merge all: their landing branch (ADR-0062 G7). */
  landingFor?: Array<{ sessionId: string; runId: string }>;
}

export interface GitWorktreeInfo {
  /** Absolute, as git lists it. */
  path: string;
  branch: string | null;
  head: string | null;
  /** The user's own checkout, which every linked worktree hangs off. */
  main: boolean;
  owner?: OrdewellRefOwner;
}

/**
 * `GET /api/git/branches`: the repository's local branches, Ordewell's in their
 * own group (`ordewell/` and `ordewell-preserved/`), remote-tracking branches as
 * of the last fetch, its stashes and its worktrees.
 */
export interface GitBranchesResponse {
  repo: string;
  current: string | null;
  detached: boolean;
  local: GitBranchInfo[];
  ordewell: GitBranchInfo[];
  remote: GitBranchInfo[];
  stashes: Array<{ ref: string; sha: string; message: string }>;
  worktrees: GitWorktreeInfo[];
}

/** `GET /api/plans/:sessionId/tasks/:taskId/diff`: a task's diff as `readTaskDiff` reads it for VS Code, from the saved run. */
export type TaskDiffResponse = TaskDiffResult;

/*
 * The user's git actions on their checkout (ADR-0062). Every request names its
 * workspace and repository in the body, and every answer is the repository's
 * new state as `GET /api/git/repos` rows it.
 */

/** The run that holds a repository on its landing branch while it is live (ADR-0062 G7). */
export interface LandingBranchHeld {
  sessionId: string;
  runId: string;
  repo: string;
  branch: string;
}

export type ConfirmValue = string | boolean | string[] | null;

/** One field of a `confirm` that no longer matches: what the person was shown, and what is there now. */
export interface ConfirmDifference {
  field: string;
  shown: ConfirmValue;
  now: ConfirmValue;
}

export interface UserGitTarget {
  /** The daemon's working directory when absent, as for a read. */
  workspace?: string;
  /** Required when the workspace holds more than one repository. */
  repo?: string;
}

/** `PUT /api/files/content`: `baseHash` is the `hash` the file was read at, or null for a file that must not exist yet (ADR-0062 G10). */
export interface FileSaveRequest extends UserGitTarget {
  path: string;
  text: string;
  baseHash: string | null;
}

/**
 * Stage, unstage and discard name whole files in `paths`, or hunks in `hunks`:
 * a unified diff holding only the chosen hunks, cut from what `GET /api/git/diff`
 * showed (staged hunks to unstage, unstaged hunks otherwise).
 */
export interface GitChangesRequest extends UserGitTarget {
  paths?: string[];
  hunks?: string;
}

export interface GitDiscardRequest extends GitChangesRequest {
  /** The files the person was shown as discarded. */
  confirm: { files: string[] };
}

export interface GitCommitRequest extends UserGitTarget {
  message: string;
  amend?: boolean;
  /** Required with `amend`: the commit the person saw as the one amended. */
  confirm?: { head: string };
}

export interface GitBranchCreateRequest extends UserGitTarget {
  name: string;
  /** The commit or branch it starts at; `HEAD` when absent. */
  from?: string;
  switch?: boolean;
}

export interface GitSwitchRequest extends UserGitTarget {
  branch: string;
}

export interface GitBranchDeleteRequest extends UserGitTarget {
  branch: string;
  /** `unmerged`: whether the person was told the branch holds commits its upstream, or else `HEAD`, does not. */
  confirm: { branch: string; unmerged: boolean };
}

export interface GitStashRequest extends UserGitTarget {
  /** Only these paths; every change, untracked files included, when absent. */
  paths?: string[];
  message?: string;
}

/** `stash-pop` and `stash-drop`: a stash by the commit `stash` answered with or the branches read listed, never by its place in the stack. */
export interface GitStashRefRequest extends UserGitTarget {
  stash: string;
}

/** `pull` and `push`: always the checked-out branch's tracking remote and branch, as the person was shown them. */
export interface GitRemoteRequest extends UserGitTarget {
  confirm: { remote: string; branch: string };
}

export interface GitActionResponse {
  repo: GitRepoInfo;
  /** Said with an action that is allowed but has a cost: a switch away from a settled run's landing branch (ADR-0062 G7). */
  warning?: string;
  /** Set by `stash`: the stash it made, by the name `stash-pop` takes. */
  stash?: { sha: string; message: string };
}

/** One repository a run lands in, as Merge all would find it now (ADR-0062 G8). */
export interface MergePreflightRepo {
  repo: string;
  /** The branch Merge all lands on; null for a run that started detached. */
  branch: string | null;
  /** The user's uncommitted files that the incoming work also changes. */
  overlap: string[];
  /** Whether other uncommitted files exist beside the overlap. */
  otherDirty: boolean;
  /** What is checked out where that is not `branch`, null for no branch: Merge all is refused until `branch` is back. Absent where nothing is wrong, or from an older daemon. */
  checkedOut?: string | null;
}

/** `GET /api/plans/:sessionId/isolation/merge-preflight`. */
export interface MergePreflightResponse {
  runId: string;
  repos: MergePreflightRepo[];
  /** The message a Stash choice gives `POST /api/git/stash` with the overlapping paths. */
  stashMessage: string;
}
