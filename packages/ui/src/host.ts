/*
 * The view a host assembles for the surfaces, from a session that runs in its
 * own process or behind a daemon's socket, with no React in it: the extension
 * host bundles it into its CommonJS file, and a desktop renderer folds a
 * daemon's frames with it, so a surface draws the same view in either.
 */
export { ConversationViewHost, type SavedConversation } from './host/ConversationViewHost';
export { RunViewHost } from './host/RunViewHost';
export { ChatSessionHost, type ChatTurn, type SessionPort, type TurnOutcome } from './host/ChatSessionHost';
export { ChatRouter, type ChatHostPort, type CheckpointAnswerMessage, type ChildPlanPort, type EscalationAnswerMessage, type TaskComposerMessage } from './host/ChatRouter';
export { MergeAll, type MergeAnswer, type MergeCall, type MergePort, type MergeYes } from './host/MergeAll';
export { TaskActions, TaskControls, type TaskActionPort, type TaskControlPort } from './host/TaskControls';
export { SessionView, type SessionCue, type SessionSnapshot } from './host/SessionView';
export { ChildView } from './host/ChildView';
export { TaskLogViewHost, type TaskLogListing, type TaskLogRead, type TaskLogSubject, type TaskLogTask, type TaskLogViewPort } from './host/TaskLogViewHost';
export { DaemonSessionStream, type DaemonSessionHooks, type DaemonSessionState } from './host/DaemonStream';
export type { ConnectedFrame, DaemonFrame } from '@ordewell/core/plan-utils';
export * from './host/confirmations';
export { vendorListingWarning } from './chat/vendorListing';
