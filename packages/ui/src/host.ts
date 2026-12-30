/*
 * The view a host assembles for the surfaces, from a session that runs in its
 * own process or behind a daemon's socket, with no React in it: the extension
 * host bundles it into its CommonJS file, and a desktop renderer folds a
 * daemon's frames with it, so a surface draws the same view in either.
 */
export { ConversationViewHost, type SavedConversation } from './host/ConversationViewHost';
export { RunViewHost } from './host/RunViewHost';
export { ChatSessionHost, type ChatTurn, type SessionPort, type TurnOutcome } from './host/ChatSessionHost';
export { ChatRouter, type ChatHostPort } from './host/ChatRouter';
export { isolationFailed, latestTaskCommands, WebviewHandler, type CheckpointAnswerMessage, type ChildPlanPort, type EscalationAnswerMessage, type RunBlock, type WebviewHandlerPort, type WebviewSession } from './host/WebviewHandler';
export { MergeAll, type MergeAnswer, type MergeCall, type MergePort, type MergeYes } from './host/MergeAll';
export { TaskActions, TaskControls, type TaskActionPort, type TaskControlPort } from './host/TaskControls';
export { SessionView, type SessionCue, type SessionSnapshot } from './host/SessionView';
export { ChildView } from './host/ChildView';
export { questionForBox } from './host/taskMessages';
export { childTaskSilence, childTaskStoppable, RESUMES_ITSELF, taskRefBelow } from './host/childTask';
export { FollowedChild, type FollowedChildPorts, type FollowedChildState } from './host/FollowedChild';
export { DaemonChildHost, type DaemonChildPorts } from './host/DaemonChildHost';
export { TaskLogViewHost, type TaskLogListing, type TaskLogRead, type TaskLogSubject, type TaskLogTask, type TaskLogViewPort } from './host/TaskLogViewHost';
export { DaemonSessionStream, type DaemonSessionHooks, type DaemonSessionState } from './host/DaemonStream';
export type { ConnectedFrame, DaemonFrame } from '@ordewell/core/plan-utils';
export * from './host/confirmations';
export { vendorListingWarning } from './chat/vendorListing';
// One workspace's session over a daemon, the same in every host that supplies these two seams.
export {
  DaemonSessionHost, type DaemonSessionHostOptions, type HeldLink, type Reviewer, type SessionNavigator, type SessionSnapshotView, type TakeOverOutcome,
} from './host/DaemonSessionHost';
export {
  daemonCall, messageOf,
  type DaemonCallResult, type DaemonConnection, type DaemonRouteParams, type DaemonTransport, type HolderView, type JoinRefusal, type JoinResult, type StreamEvent,
} from './host/daemonTransport';
export type { Confirm, HostEnv, HostStorage, LoginSession } from './host/hostEnv';
export { withinDaemonTime } from './host/daemonLimit';
export { AgentDetection, DETECTION_TIMEOUT_MS, VENDOR_REREAD_CAP_MS, VENDOR_REREAD_MS } from './host/AgentDetection';
export { HeldPlannerChoice, plannerBody, splitPlannerChange, type PlannerChange } from './host/plannerChoice';
export { HeldRunnerList, type RunnerSwitch } from './host/runnerChoice';
export { plannerBackendsFor, plannerRunnerFor, type PlannerAccount } from './host/plannerBackends';
export { CATALOG_POLL_MS, followPendingModels, modelsQuery } from './host/modelCatalog';
export {
  keyEntryEnv, keyEntryRefusal, unsavedChoiceWarning, unsavedKeyWarning, vendorNowPlansNote, type KeyEntryAnswer, type KeyEntryRequest,
} from './host/keyEntry';
export { takeOverRefusal } from './host/holding';
export { parseMachines } from './host/presence';
