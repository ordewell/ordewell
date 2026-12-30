export { default as ChatApp, type ChatLayout, type TaskSelection } from './chat/App';
export { INITIAL_HOST_STATE, reduceHost, runnersOn, type HostAction, type HostState } from './chat/hostState';
export { planSummaryLabel } from './chat/planDock';
export { API_PROVIDER_LABELS } from './chat/components/ModelSelector';
export { default as TaskLogApp } from './tasklog/TaskLogApp';
export type { KeptDraft } from './chat/touch';
// A task's handoff and its verdict's checks, in the words the chat's cards use, for a host's own task view.
export { default as TaskHandoff } from './chat/components/TaskHandoff';
// A task's summary line, the same in every list, for a host that draws tasks its own way (the desktop's plan graph).
export { default as TaskSummary, type TaskSummaryDensity } from './chat/components/TaskSummary';
// A retried task's child plans told apart, for a host that opens one from a task drawn its own way.
export { useFocusAfter } from './chat/focusAfter';
export { escalationOrigin, escalationPlanTitle, noteLabel, taskLabel } from './chat/components/escalationAnswers';
// How a wait on the user is answered, for a host that lists them its own way and holds what is written outside the list.
export { AnswerNotes, AnswersInFlight, useAnswersInFlight, useRefusalTold, useWaitAnswers, type Refusal, type RefusalPlace, type RefusalsTold, type SharedTold, type WaitAnswers } from './chat/components/escalationAnswers';
export { Advice, GuideDetails, isRecommended, WITH_PLANNER } from './chat/components/EscalationGuideParts';
export { childNames, type ChildOwner } from './chat/childAttempts';
export { checkLabel, verdictSummary } from './chat/checkLabel';
export { runActions, type RunAction } from './chat/runActions';
export { taskScreenActions, type TaskScreenAction } from './chat/taskActions';
// A running time that ticks on its own timer, so a host's card counts without being rebuilt every second.
export { default as ElapsedTime } from './chat/components/ElapsedTime';
export {
  ChatBridgeContext, TaskLogBridgeContext, useChatBridge, useTaskLogBridge,
  type ChatBridge, type HostBridge, type TaskLogBridge,
} from './bridge';
// The plan list's filter: a host draws the bar where it has room for it and tells the list through the context.
export { LiftPlanFilterContext, OpenNeedsYouContext, PlanFilterContext, usePlanFilter } from './chat/planFilter';
export { PlanFilterBar } from './chat/components/PlanFilterBar';
export { SubplannerMark } from './chat/components/PlanBranch';
// A chat link's open (#444): a host that opens links itself (VS Code's webview
// shell does) supplies none, so a rendered link is left to that native handling.
export { OpenLinkContext } from './chat/openLink';
// Mermaid diagram rendering: hosts that bundle `@ordewell/ui/mermaid` provide
// the renderer; hosts without it leave this null so blocks stay plain code.
export { MermaidContext, type MermaidRenderer } from './chat/mermaid';
export { default as MermaidDiagram, type MermaidDiagramProps } from './chat/components/MermaidDiagram';
// A code block's copy and wrap tools, for a host's own rendered Markdown too.
export { addCodeTools, copyCodeBlock, watchCodeWidths } from './chat/codeTools';
// A saved patch's open: a host that offers none draws no Open patch button.
export { OpenPatchContext, type OpenPatch } from './chat/openPatch';
export { MergeHeldContext, MergeRunningContext, type MergeHeld } from './chat/mergeHeld';
export * from './protocol';
