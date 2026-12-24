import type { ApprovalDecision } from './interfaces/IApproval';
import type { Attachment } from './models/Attachment';
import type { SessionPlannerChoice, Task } from './models/Task';
import type { CardEdit } from './services/CardEdit';
import type { ExecutionCommand } from './services/ExecutionCommands';
import type { GlobalRunSettings } from './services/runSettingsDefaults';
import type { ClientSurface } from './services/surfaceControls';
import type { ContainerChange, ContainerStatus } from './services/container/containerSetup';
import type {
  AccountChangeResponse,
  AccountLoginResponse,
  AccountsResponse,
  AddAccountRequest,
  AddTaskResponse,
  AdoptSessionResponse,
  AnswerEscalationRequest,
  ApprovalAnswerResponse,
  ApprovalsResponse,
  ApproveReviewResponse,
  AttachmentUploadRequest,
  AttachmentUploadResponse,
  CancelPlanningResponse,
  CancelResumeResponse,
  ChildListResponse,
  ChildMessageResponse,
  ChildPlanResponse,
  ChildTaskControlResponse,
  ContainerChangeResponse,
  ConversationCompactResponse,
  ConversationForkResponse,
  ConversationRewindResponse,
  DisconnectRequest,
  DisconnectResponse,
  EscalationsResponse,
  ExecuteCommandResponse,
  ExecuteResponse,
  FileContentResponse,
  FileFindResponse,
  FileSaveRequest,
  FileTreeResponse,
  GeneratePlanResponse,
  PlanStartResponse,
  GitActionResponse,
  GitBranchCreateRequest,
  GitBranchDeleteRequest,
  GitBranchesResponse,
  GitChangesRequest,
  GitCommitRequest,
  GitCommitResponse,
  GitDiffResponse,
  GitDiscardRequest,
  GitLogResponse,
  GitRemoteRequest,
  GitReposResponse,
  GitStashRefRequest,
  GitStashRequest,
  GitStatusResponse,
  GitSwitchRequest,
  IsolationDiffResponse,
  IsolationMergeResponse,
  IsolationPreviewResponse,
  LeftoverDiscardResponse,
  LeftoverMergeResponse,
  LeftoversResponse,
  MergeGateResponse,
  MergePreflightResponse,
  MigratePinsRequest,
  MigratePinsResponse,
  ModelsResponse,
  OkResponse,
  EndInviteResponse,
  PairPhoneResponse,
  PhonesResponse,
  PlanEditResponse,
  QueueMessageResponse,
  PlanResponse,
  PrdResponse,
  ProjectsResponse,
  ResolveConflictResponse,
  ResumeRunResponse,
  RewindTargetsResponse,
  RunnersResponse,
  SkillsResponse,
  ServerInfoResponse,
  SessionListResponse,
  SessionOpenedResponse,
  SessionPinsResponse,
  SessionResponse,
  SettingsResponse,
  SettingsUpdateResponse,
  StopResponse,
  TaskDiffResponse,
  TaskLogAttemptsResponse,
  TaskLogResponse,
  TaskMessageResponse,
  TaskRevertPreviewResponse,
  UnqueueMessageResponse,
  UserGitTarget,
  WorkspacesResponse,
} from './daemonContract';

/**
 * The daemon's routes, one row per route id: what `daemonContract` says the
 * bodies are, this says where they go. The daemon's routers are checked
 * against it (packages/web's route table test), and each client derives its
 * calls from it rather than declaring the path again (ADR-0063 H4, ADR-0006
 * S3). Pure, and types only beside the rows: a renderer imports it through
 * `plan-utils`.
 */

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * Whether a paired phone may call a route (ADR-0084). A phone reaches the
 * daemon through the relay with the full control of a session, minus a short
 * list that only the computer's own user may do:
 *
 * - `allowed`: a phone may call it.
 * - `computer-only`: refused to a phone with a 403: keys, runner accounts,
 *   container settings, pairing and removing phones, stopping the daemon,
 *   installing updates.
 * - `in-project`: a phone may call it for a folder this computer has sessions in
 *   and no other, and only this daemon judges that. It is what starts a session.
 * - `by-key`: the route mixes the two, so its body decides (`phoneSettingsRefusal`):
 *   a phone's update carrying a credential key is refused whole, one with only
 *   run-setting keys passes.
 *
 * Every row says which, and a request no row names is refused to a phone like
 * a `computer-only` one: a route added later starts closed.
 */
export type PhoneAccess = 'allowed' | 'computer-only' | 'by-key' | 'in-project';

export interface RouteSpec {
  method: HttpMethod;
  /** Whether a phone may call it; no default, so a new row cannot be added without the decision. */
  phone: PhoneAccess;
  /** `:name` marks a path parameter, filled from the same-named param as one segment. */
  path: string;
  /** Query parameters the route reads; a client sends no other. */
  query?: readonly string[];
  /**
   * A planner turn: the daemon answers when the turn ends, which can be long
   * after the socket last carried a byte, so a client sets it no idle bound.
   * The turn's progress reaches the view over the session socket meanwhile.
   */
  turn?: true;
  /**
   * The path param naming a session whose live host answers this route. For
   * a session a window joined, the desktop sends it to the holder's daemon
   * (ADR-0063 H8); anything else, and every route without it, stays on the
   * app's own daemon: files, git, the catalog, and opening, closing or
   * deleting a session there. Every such row takes `workspace`: the daemon keeps
   * one session per id, so a call naming another workspace than the one the id
   * is open for is refused, never served from another project's session.
   */
  live?: 'id' | 'sessionId';
  /**
   * Where a row that is not a session's own names the session it answers
   * for, as `sessionId`: in its query or its body. Such a row reads or
   * changes that session's planner choice (ADR-0085) or its enabled-runner
   * list (ADR-0086), with the settings and catalogs they are judged by,
   * which are its live host's: for a session a window joined, the desktop
   * sends it to the holder's daemon, as it does a `live` row (ADR-0063 H8). Without the id, or naming a session the window
   * did not join, it stays on the app's own daemon.
   */
  sessionIn?: 'query' | 'body';
}

// Never set at runtime: the row carries its body and response as types only.
declare const SHAPES: unique symbol;

export interface DaemonRoute<Body = unknown, Response = unknown> extends RouteSpec {
  readonly [SHAPES]?: { body: Body; response: Response };
}

/** A row that answers `Response` and takes `Body`, `undefined` for a route that reads none. */
function row<Response, Body = undefined>() {
  return <const S extends RouteSpec>(spec: S): S & DaemonRoute<Body, Response> => spec;
}

const WS = ['workspace'] as const;
/** `revision`: the plan the edit was made on; absent from a client with no view of it, whose edit lands as made. */
const EDIT = ['workspace', 'revision'] as const;
/** What the file and git reads take to pick the tree (ADR-0064 R2): the repo and the view scope. */
const AT = ['workspace', 'repo', 'scope', 'sessionId', 'taskId'] as const;

/**
 * `surface`: the client the user typed in, so the planner names its controls (ADR-0030); an older client sends none.
 * `planner`: the planner the new session starts with, a pick made in it (ADR-0085); absent, it starts with the default.
 */
/**
 * `planner`: the new session's planner (ADR-0085). `inheritedPlanner`: the
 * planner the client's environment names (`AI_PROVIDER` in its shell), with
 * the model and effort it names beside it, which are no pick: the new session
 * plans with them, the default does not follow them, and nothing in them is
 * remembered; `planner` wins where both are sent. `enabledRunners`: the new
 * session's runner list, as toggled before its first message (ADR-0086); an
 * id no manifest names is refused with a 400.
 */
interface GoalRequest { goal: string; runners?: string[]; workspace?: string; model?: string; surface?: ClientSurface; attachments?: Attachment[]; planner?: SessionPlannerChoice; inheritedPlanner?: SessionPlannerChoice; enabledRunners?: string[] }
/** `sessionId`: the held session whose own list changes, the default following; without one, or one not held, the default alone (ADR-0086). */
interface RunnerToggleRequest { enabled: boolean; sessionId?: string }
/** The caller's process chain (ADR-0083 S4): a runner's is refused. */
interface PlanStartRequest { goal: string; runners?: string[]; workspace?: string; ancestry?: { pid: number; pgid: number }[] }
interface MessageRequest { message: string }
/**
 * `client`: which client typed it, so a Stop on one leaves another's queued (ADR-0084 M8).
 * `attachments`: the files sent with it, as the upload route answered them; with any, `message` may be empty.
 */
interface PlannerMessageRequest { message: string; surface?: ClientSurface; client?: string; attachments?: Attachment[] }
/** `queued`: everything in the planner queue goes along, ahead of `message`, which may then be empty. */
interface SendNowRequest extends PlannerMessageRequest { queued?: boolean }
interface StopPlanningRequest { client?: string }
interface ChildCheckpointRequest { question: string; reason?: string }
interface CheckpointRequest { reason?: string; raiseTokens?: number }
/** A runner request's whole answer (ADR-0018 A1), or the planner prompt's yes or no. */
type ApprovalDecideRequest = ApprovalDecision | { granted: boolean };
/** Any setting by name, with the run settings under `run` (ADR-0030) and where the change was made. */
interface SettingsUpdateRequest { run?: Partial<GlobalRunSettings>; sessionId?: string; workspace?: string; [setting: string]: unknown }

// Ids are `area.verb`, as the design's Daemon routes table names them.
export const DAEMON_ROUTES = {
  'server.info': row<ServerInfoResponse>()({ method: 'GET', path: '/api/server', phone: 'allowed' }),
  // What a stop the OS refused a signal falls back to: a daemon started elevated may still end itself.
  'server.shutdown': row<OkResponse>()({ method: 'POST', path: '/api/server/shutdown', phone: 'computer-only' }),

  'workspaces.list': row<WorkspacesResponse>()({ method: 'GET', path: '/api/workspaces', phone: 'allowed' }),
  // The folders a phone may start a session in (`in-project`), the last used first.
  'workspaces.projects': row<ProjectsResponse>()({ method: 'GET', path: '/api/workspaces/projects', phone: 'allowed' }),
  'workspaces.isolationPreview': row<IsolationPreviewResponse>()({ method: 'GET', path: '/api/workspaces/isolation-preview', query: WS, phone: 'allowed' }),
  // What earlier runs left that waits for the user; the sweep that frees the rest says `leftovers_swept`, as each of these actions does.
  'workspaces.leftovers': row<LeftoversResponse>()({ method: 'GET', path: '/api/workspaces/leftovers', query: WS, phone: 'allowed' }),
  'workspaces.leftoverMerge': row<LeftoverMergeResponse, { pastChecks?: true } | undefined>()({ method: 'POST', path: '/api/workspaces/leftovers/:sessionId/merge', query: WS, phone: 'allowed' }),
  'workspaces.leftoverDiscard': row<LeftoverDiscardResponse>()({ method: 'POST', path: '/api/workspaces/leftovers/:sessionId/discard', query: WS, phone: 'allowed' }),
  'workspaces.leftoverRemove': row<OkResponse, { path: string }>()({ method: 'POST', path: '/api/workspaces/leftovers/remove', query: WS, phone: 'allowed' }),

  'sessions.list': row<SessionListResponse>()({ method: 'GET', path: '/api/sessions', query: WS, phone: 'allowed' }),
  // The workspace's one pin list, every surface's: only these routes write it, and each change says `sessions_changed`.
  'sessions.pins': row<SessionPinsResponse>()({ method: 'GET', path: '/api/sessions/pins', query: WS, phone: 'allowed' }),
  'sessions.migratePins': row<MigratePinsResponse, MigratePinsRequest>()({ method: 'POST', path: '/api/sessions/pins/migrate', query: WS, phone: 'allowed' }),
  'sessions.pin': row<SessionPinsResponse>()({ method: 'PUT', path: '/api/sessions/:id/pin', query: WS, phone: 'allowed' }),
  'sessions.unpin': row<SessionPinsResponse>()({ method: 'DELETE', path: '/api/sessions/:id/pin', query: WS, phone: 'allowed' }),
  // The user opened it: the one thing that moves its `lastOpenedAt`. A load does not, since a surface loads for other reasons.
  'sessions.open': row<SessionOpenedResponse>()({ method: 'POST', path: '/api/sessions/:id/open', query: WS, phone: 'allowed' }),
  'sessions.get': row<SessionResponse>()({ method: 'GET', path: '/api/sessions/:id', query: WS, live: 'id', phone: 'allowed' }),
  'sessions.load': row<AdoptSessionResponse>()({ method: 'POST', path: '/api/sessions/:id/load', query: WS, phone: 'allowed' }),
  'sessions.close': row<OkResponse>()({ method: 'POST', path: '/api/sessions/:id/close', query: WS, phone: 'allowed' }),
  'sessions.delete': row<OkResponse>()({ method: 'DELETE', path: '/api/sessions/:id', query: [...WS, 'discardUnmerged'], phone: 'allowed' }),
  'sessions.taskLog': row<TaskLogAttemptsResponse>()({ method: 'GET', path: '/api/sessions/:id/tasks/:taskId/log', query: WS, live: 'id', phone: 'allowed' }),
  'sessions.taskLogAttempt': row<TaskLogResponse>()({ method: 'GET', path: '/api/sessions/:id/tasks/:taskId/log/:attempt', query: WS, live: 'id', phone: 'allowed' }),
  // Under a session, so it reaches the daemon that holds it; it closes that machine's sockets on every session there.
  'sessions.disconnect': row<DisconnectResponse, DisconnectRequest>()({ method: 'POST', path: '/api/sessions/:id/presence/disconnect', query: WS, live: 'id', phone: 'allowed' }),
  // One attachment, kept in the session's attachments by its content; a message refers to it by the id this answers.
  'sessions.uploadAttachment': row<AttachmentUploadResponse, AttachmentUploadRequest>()({ method: 'POST', path: '/api/sessions/:id/attachments', query: WS, live: 'id', phone: 'allowed' }),
  // Every file the session's messages were sent with, deleted; each message then names what it was sent with.
  'sessions.removeAttachments': row<PlanResponse>()({ method: 'DELETE', path: '/api/sessions/:id/attachments', query: WS, live: 'id', phone: 'allowed' }),

  'children.list': row<ChildListResponse>()({ method: 'GET', path: '/api/sessions/:id/children', query: WS, live: 'id', phone: 'allowed' }),
  'children.get': row<ChildPlanResponse>()({ method: 'GET', path: '/api/sessions/:id/children/:childId', query: WS, live: 'id', phone: 'allowed' }),
  'children.taskLog': row<TaskLogAttemptsResponse>()({ method: 'GET', path: '/api/sessions/:id/children/:childId/tasks/:taskId/log', query: WS, live: 'id', phone: 'allowed' }),
  'children.taskLogAttempt': row<TaskLogResponse>()({ method: 'GET', path: '/api/sessions/:id/children/:childId/tasks/:taskId/log/:attempt', query: WS, live: 'id', phone: 'allowed' }),
  'children.message': row<ChildMessageResponse, MessageRequest>()({ method: 'POST', path: '/api/sessions/:id/children/:childId/message', query: WS, live: 'id', phone: 'allowed' }),
  'children.taskMessage': row<ChildTaskControlResponse, MessageRequest>()({ method: 'POST', path: '/api/sessions/:id/children/:childId/tasks/:taskId/message', query: WS, live: 'id', phone: 'allowed' }),
  'children.checkpointApprove': row<ChildTaskControlResponse, ChildCheckpointRequest>()({ method: 'POST', path: '/api/sessions/:id/children/:childId/tasks/:taskId/checkpoint/approve', query: WS, live: 'id', phone: 'allowed' }),
  'children.checkpointReject': row<ChildTaskControlResponse, ChildCheckpointRequest>()({ method: 'POST', path: '/api/sessions/:id/children/:childId/tasks/:taskId/checkpoint/reject', query: WS, live: 'id', phone: 'allowed' }),

  'plans.generate': row<GeneratePlanResponse, GoalRequest>()({ method: 'POST', path: '/api/plans/:sessionId/generate', query: ['workspace', 'runners'], turn: true, live: 'sessionId', phone: 'in-project' }),
  // Planning `ordewell mcp` starts (ADR-0083): answered once the goal is admitted, its first turn asking nobody.
  'plans.start': row<PlanStartResponse, PlanStartRequest>()({ method: 'POST', path: '/api/plans/:sessionId/start', query: WS, live: 'sessionId', phone: 'in-project' }),
  'plans.execute': row<ExecuteResponse>()({ method: 'POST', path: '/api/plans/:sessionId/execute', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.stop': row<StopResponse>()({ method: 'POST', path: '/api/plans/:sessionId/stop', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.stopPlanning': row<CancelPlanningResponse, StopPlanningRequest | undefined>()({ method: 'POST', path: '/api/plans/:sessionId/planning/stop', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.executeCommand': row<ExecuteCommandResponse, ExecutionCommand>()({ method: 'POST', path: '/api/plans/:sessionId/execute-command', query: WS, live: 'sessionId', phone: 'allowed' }),
  // The user's Resume run for a host that came back (ADR-0081): what it did comes back typed, beside its line.
  'plans.resumeRun': row<ResumeRunResponse>()({ method: 'POST', path: '/api/plans/:sessionId/resume-run', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.escalations': row<EscalationsResponse>()({ method: 'GET', path: '/api/plans/:sessionId/escalations', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.answerEscalation': row<ExecuteCommandResponse, AnswerEscalationRequest>()({ method: 'POST', path: '/api/plans/:sessionId/escalations/answer', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.taskCommands': row<TaskMessageResponse, { name: string; args?: string }>()({ method: 'POST', path: '/api/plans/:sessionId/tasks/:taskId/commands', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.mergeGate': row<MergeGateResponse>()({ method: 'GET', path: '/api/plans/:sessionId/tasks/:taskId/merge-gate', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.revertPreview': row<TaskRevertPreviewResponse>()({ method: 'GET', path: '/api/plans/:sessionId/tasks/:taskId/revert-preview', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.isolationDiff': row<IsolationDiffResponse>()({ method: 'GET', path: '/api/plans/:sessionId/isolation/diff', query: WS, live: 'sessionId', phone: 'allowed' }),
  // Reads of the saved run (ADR-0064, ADR-0062 G8): neither needs the session open here.
  'plans.taskDiff': row<TaskDiffResponse>()({ method: 'GET', path: '/api/plans/:sessionId/tasks/:taskId/diff', query: ['workspace', 'repo', 'path', 'names'], live: 'sessionId', phone: 'allowed' }),
  'plans.mergePreflight': row<MergePreflightResponse>()({ method: 'GET', path: '/api/plans/:sessionId/isolation/merge-preflight', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.isolationMerge': row<IsolationMergeResponse, { pastChecks?: true; besideOps?: true } | undefined>()({ method: 'POST', path: '/api/plans/:sessionId/isolation/merge', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.isolationDiscard': row<OkResponse>()({ method: 'POST', path: '/api/plans/:sessionId/isolation/discard', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.isolationCleanup': row<OkResponse>()({ method: 'POST', path: '/api/plans/:sessionId/isolation/cleanup', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.isolationStash': row<OkResponse>()({ method: 'POST', path: '/api/plans/:sessionId/isolation/stash-and-continue', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.isolationRunWithout': row<OkResponse>()({ method: 'POST', path: '/api/plans/:sessionId/isolation/run-without', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.checkpointApprove': row<OkResponse, CheckpointRequest | undefined>()({ method: 'POST', path: '/api/plans/:sessionId/tasks/:taskId/checkpoint/approve', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.checkpointReject': row<OkResponse, CheckpointRequest | undefined>()({ method: 'POST', path: '/api/plans/:sessionId/tasks/:taskId/checkpoint/reject', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.resolveConflict': row<ResolveConflictResponse>()({ method: 'POST', path: '/api/plans/:sessionId/tasks/:taskId/resolve-conflict', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.addTask': row<AddTaskResponse, Partial<Task>>()({ method: 'POST', path: '/api/plans/:sessionId/tasks', query: EDIT, live: 'sessionId', phone: 'allowed' }),
  'plans.cardEdit': row<PlanEditResponse, CardEdit>()({ method: 'POST', path: '/api/plans/:sessionId/tasks/:taskId/card-edit', query: EDIT, live: 'sessionId', phone: 'allowed' }),
  'plans.updateTask': row<PlanEditResponse, Partial<Task>>()({ method: 'PUT', path: '/api/plans/:sessionId/tasks/:taskId', query: EDIT, live: 'sessionId', phone: 'allowed' }),
  'plans.deleteTask': row<PlanEditResponse>()({ method: 'DELETE', path: '/api/plans/:sessionId/tasks/:taskId', query: EDIT, live: 'sessionId', phone: 'allowed' }),
  'plans.approveReview': row<ApproveReviewResponse>()({ method: 'POST', path: '/api/plans/:sessionId/review/approve', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.converseStart': row<PlanResponse, GoalRequest>()({ method: 'POST', path: '/api/plans/:sessionId/converse/start', query: WS, turn: true, live: 'sessionId', phone: 'in-project' }),
  'plans.converseMessage': row<PlanResponse, PlannerMessageRequest>()({ method: 'POST', path: '/api/plans/:sessionId/converse/message', query: WS, turn: true, live: 'sessionId', phone: 'allowed' }),
  'plans.converseMessageNow': row<PlanResponse, SendNowRequest>()({ method: 'POST', path: '/api/plans/:sessionId/converse/message/now', query: WS, turn: true, live: 'sessionId', phone: 'allowed' }),
  'plans.queueMessage': row<QueueMessageResponse, PlannerMessageRequest>()({ method: 'POST', path: '/api/plans/:sessionId/converse/queue', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.unqueueMessage': row<UnqueueMessageResponse>()({ method: 'DELETE', path: '/api/plans/:sessionId/converse/queue/:queueId', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.cancelResend': row<CancelResumeResponse>()({ method: 'POST', path: '/api/plans/:sessionId/converse/resend/cancel', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.fork': row<ConversationForkResponse>()({ method: 'POST', path: '/api/plans/:sessionId/conversation/fork', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.rewindTargets': row<RewindTargetsResponse>()({ method: 'GET', path: '/api/plans/:sessionId/conversation/rewind-targets', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.rewind': row<ConversationRewindResponse, { index: number }>()({ method: 'POST', path: '/api/plans/:sessionId/conversation/rewind', query: WS, live: 'sessionId', phone: 'allowed' }),
  'plans.compact': row<ConversationCompactResponse>()({ method: 'POST', path: '/api/plans/:sessionId/conversation/compact', query: WS, turn: true, live: 'sessionId', phone: 'allowed' }),
  'plans.retryCompact': row<PlanResponse>()({ method: 'POST', path: '/api/plans/:sessionId/conversation/compact/retry', query: WS, turn: true, live: 'sessionId', phone: 'allowed' }),
  'plans.prd': row<PrdResponse>()({ method: 'GET', path: '/api/plans/:sessionId/prd', query: WS, live: 'sessionId', phone: 'allowed' }),

  'approvals.list': row<ApprovalsResponse>()({ method: 'GET', path: '/api/approvals/:sessionId', query: WS, live: 'sessionId', phone: 'allowed' }),
  'approvals.decide': row<ApprovalAnswerResponse, ApprovalDecideRequest>()({ method: 'POST', path: '/api/approvals/:sessionId/:approvalId', query: WS, live: 'sessionId', phone: 'allowed' }),

  // `cached=1` reads only what discovery holds, starting none. `refresh=1` is
  // the user's Refresh: every runner is asked again. `partial=1` answers within
  // a client's patience with what it has, naming the runners still being asked.
  // `sessionId`: an open session's planner model, else the default's (ADR-0085).
  'models.list': row<ModelsResponse>()({ method: 'GET', path: '/api/models', query: [...WS, 'cached', 'refresh', 'partial', 'sessionId'], sessionIn: 'query', phone: 'allowed' }),

  // `recheck`: the runner whose sign-in its user asked to look at again (ADR-0052).
  // `cached=1` answers from what the probes hold, asking no CLI again.
  // `enabled` is the named session's own list, else the default (ADR-0086).
  'runners.list': row<RunnersResponse>()({ method: 'GET', path: '/api/runners', query: ['workspace', 'recheck', 'cached', 'partial', 'sessionId'] as const, sessionIn: 'query', phone: 'allowed' }),
  'skills.list': row<SkillsResponse>()({ method: 'GET', path: '/api/skills', query: WS, phone: 'allowed' }),
  'runners.setEnabled': row<OkResponse, RunnerToggleRequest>()({ method: 'PUT', path: '/api/runners/:id', query: WS, sessionIn: 'body', phone: 'allowed' }),
  // The judgment `runners.setEnabled` makes of a switch-on, with nothing written:
  // `:id` alone is asked, so no other agent's probe holds it up. A 409
  // `runner_not_ready` when it is blocked in `workspace` (ADR-0052, ADR-0086).
  'runners.judgePick': row<OkResponse>()({ method: 'GET', path: '/api/runners/:id/pick', query: WS, phone: 'allowed' }),

  // Runner accounts (ADR-0082). `:id` is the account's runner id, `claude-code:work`; `workspace` is
  // the one whose sign-in verdicts the list reads and whose directory a login runs in.
  'accounts.list': row<AccountsResponse>()({ method: 'GET', path: '/api/accounts', query: WS, phone: 'computer-only' }),
  // All of it is the computer's own user: an account is a sign-in, and a phone never lists, adds, renames, removes or signs one in.
  'accounts.add': row<AccountChangeResponse, AddAccountRequest>()({ method: 'POST', path: '/api/accounts', query: WS, phone: 'computer-only' }),
  'accounts.rename': row<AccountChangeResponse, { label: string }>()({ method: 'PATCH', path: '/api/accounts/:id', query: WS, phone: 'computer-only' }),
  'accounts.remove': row<AccountChangeResponse>()({ method: 'DELETE', path: '/api/accounts/:id', query: WS, phone: 'computer-only' }),
  'accounts.login': row<AccountLoginResponse>()({ method: 'POST', path: '/api/accounts/:id/login', query: WS, phone: 'computer-only' }),

  // Phones (ADR-0088): the computer's own user alone, so no phone invites, lists or removes another. The relay itself is no route: only the computer's environment names it.
  'phones.list': row<PhonesResponse>()({ method: 'GET', path: '/api/phones', phone: 'computer-only' }),
  // Answers the pairing code, which is a secret: to be shown, never kept or logged.
  'phones.pair': row<PairPhoneResponse>()({ method: 'POST', path: '/api/phones/pair', phone: 'computer-only' }),
  // Whoever showed the code puts it away once nobody watches for the phone that takes it.
  'phones.endInvite': row<EndInviteResponse>()({ method: 'DELETE', path: '/api/phones/pair/:id', phone: 'computer-only' }),
  'phones.remove': row<OkResponse>()({ method: 'DELETE', path: '/api/phones/:id', phone: 'computer-only' }),

  'files.tree': row<FileTreeResponse>()({ method: 'GET', path: '/api/files/tree', query: [...AT, 'dir'], phone: 'allowed' }),
  // `encoding=base64` asks for the bytes, for a preview: added without a contract raise (ADR-0063 H3), since an
  // older daemon ignores it and answers the text or `binary`, which a client tells from `bytes` by its kind.
  // `unlessHash`, with it, answers `unchanged` for a file still at that hash: an older daemon sends the bytes anyway.
  'files.content': row<FileContentResponse>()({ method: 'GET', path: '/api/files/content', query: [...AT, 'path', 'encoding', 'unlessHash'], phone: 'allowed' }),
  'files.find': row<FileFindResponse>()({ method: 'GET', path: '/api/files/find', query: [...AT, 'query', 'text', 'limit'], phone: 'allowed' }),
  'files.save': row<GitActionResponse, FileSaveRequest>()({ method: 'PUT', path: '/api/files/content', phone: 'allowed' }),

  'git.repos': row<GitReposResponse>()({ method: 'GET', path: '/api/git/repos', query: WS, phone: 'allowed' }),
  'git.status': row<GitStatusResponse>()({ method: 'GET', path: '/api/git/status', query: AT, phone: 'allowed' }),
  'git.branches': row<GitBranchesResponse>()({ method: 'GET', path: '/api/git/branches', query: AT, phone: 'allowed' }),
  'git.diff': row<GitDiffResponse>()({ method: 'GET', path: '/api/git/diff', query: [...AT, 'kind', 'from', 'to', 'path'], phone: 'allowed' }),
  'git.log': row<GitLogResponse>()({ method: 'GET', path: '/api/git/log', query: [...AT, 'ref', 'cursor', 'limit'], phone: 'allowed' }),
  // `git.show` reads a commit, leaving `git.commit` free for the POST that makes one.
  'git.show': row<GitCommitResponse>()({ method: 'GET', path: '/api/git/commit', query: [...AT, 'sha', 'path'], phone: 'allowed' }),
  // The user's own actions on their checkout (ADR-0062 G1-G5): each names its workspace in the body.
  'git.stage': row<GitActionResponse, GitChangesRequest>()({ method: 'POST', path: '/api/git/stage', phone: 'allowed' }),
  'git.unstage': row<GitActionResponse, GitChangesRequest>()({ method: 'POST', path: '/api/git/unstage', phone: 'allowed' }),
  'git.commit': row<GitActionResponse, GitCommitRequest>()({ method: 'POST', path: '/api/git/commit', phone: 'allowed' }),
  'git.discard': row<GitActionResponse, GitDiscardRequest>()({ method: 'POST', path: '/api/git/discard', phone: 'allowed' }),
  'git.branch': row<GitActionResponse, GitBranchCreateRequest>()({ method: 'POST', path: '/api/git/branch', phone: 'allowed' }),
  'git.switch': row<GitActionResponse, GitSwitchRequest>()({ method: 'POST', path: '/api/git/switch', phone: 'allowed' }),
  'git.branchDelete': row<GitActionResponse, GitBranchDeleteRequest>()({ method: 'POST', path: '/api/git/branch-delete', phone: 'allowed' }),
  'git.stash': row<GitActionResponse, GitStashRequest>()({ method: 'POST', path: '/api/git/stash', phone: 'allowed' }),
  'git.stashPop': row<GitActionResponse, GitStashRefRequest>()({ method: 'POST', path: '/api/git/stash-pop', phone: 'allowed' }),
  'git.stashDrop': row<GitActionResponse, GitStashRefRequest>()({ method: 'POST', path: '/api/git/stash-drop', phone: 'allowed' }),
  'git.fetch': row<GitActionResponse, UserGitTarget>()({ method: 'POST', path: '/api/git/fetch', phone: 'allowed' }),
  'git.pull': row<GitActionResponse, GitRemoteRequest>()({ method: 'POST', path: '/api/git/pull', phone: 'allowed' }),
  'git.push': row<GitActionResponse, GitRemoteRequest>()({ method: 'POST', path: '/api/git/push', phone: 'allowed' }),

  'settings.get': row<SettingsResponse>()({ method: 'GET', path: '/api/settings', query: ['workspace', 'sessionId'], sessionIn: 'query', phone: 'allowed' }),
  // Run settings and credentials ride one body: a phone's update is judged by its keys (`phoneSettingsRefusal`).
  'settings.update': row<SettingsUpdateResponse, SettingsUpdateRequest>()({ method: 'PATCH', path: '/api/settings', sessionIn: 'body', phone: 'by-key' }),
  'settings.containers': row<ContainerStatus>()({ method: 'GET', path: '/api/settings/containers', query: ['workspace', 'prove'], phone: 'computer-only' }),
  // Its workspace rides in the body beside the one change, as `settings.update`'s does. The image is what the computer pulls and runs, and a login is a credential.
  'settings.updateContainers': row<ContainerChangeResponse, ContainerChange & { workspace?: string }>()({ method: 'PATCH', path: '/api/settings/containers', phone: 'computer-only' }),
} as const;

export type DaemonRouteId = keyof typeof DAEMON_ROUTES;

type ShapesOf<Id extends DaemonRouteId> = NonNullable<(typeof DAEMON_ROUTES)[Id][typeof SHAPES]>;

/** What the route answers with a 200. */
export type RouteResponse<Id extends DaemonRouteId> = ShapesOf<Id>['response'];

/** The JSON body the route reads; `undefined` for one that reads none. */
export type RouteBody<Id extends DaemonRouteId> = ShapesOf<Id>['body'];
