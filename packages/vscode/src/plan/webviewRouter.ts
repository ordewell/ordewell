import { latestTaskCommands } from '../shared/taskCommands';
import type { RunnerId } from '@ordewell/core';
import type { ChildCheckpointAnswer, SettingsChange, WebviewToHost } from '@ordewell/ui/protocol';
import { ChatRouter, type ChatHostPort, type ChatSessionHost, type SessionPort, type TaskComposerMessage } from '@ordewell/ui/host';
import { markWalkthroughStep } from '../firstRun';
import { inProcessWebviewSession } from './inProcessWebviewSession';
import { handleIsolationAction, mergePort } from './isolation';
import {
  handleAddTask, handleAttachFiles, handleResolveApproval, handleNewSession, handleRemoveAttachments, handleRemoveTask,
  handleSendMessage, handleSendMessageNow, handleStopPlanning, handleTaskControl, handleTaskEdit, showRefusal, taskControlPort, type PlanManagerDeps,
} from './PlanManager';

/** What the extension itself answers: the catalog, the planner choice and the task skills — none of it a plan action. */
export interface ExtensionHandlers {
  ready(): void;
  /** A task's model dropdown opened (`false`: draw what is held) or a Retry, Refresh or Detect again (`true`: ask every agent afresh). */
  refreshModels(rediscover: boolean): void;
  runSlashCommand(text: string): Promise<void>;
  /** Switch who plans; the host answers `requestId` once the planner it holds has been sent, whether or not the switch lands. */
  setPlanner(provider: string, requestId: string): Promise<void>;
  /** `provider`: the planner the model was listed for, applied with it (ADR-0009). */
  setPlannerModel(modelId: string, effort?: string, provider?: string): Promise<void>;
  /** Open (or focus) the on-demand task-log tab for a structured task (ADR-0018, V1). */
  openTaskLog(taskId: string): void;
  openChild(childId: string): Promise<void>;
  refreshChildren(): Promise<void>;
  closeChild(): void;
  messageChild(childId: string, text: string): Promise<void>;
  answerChildCheckpoint(answer: ChildCheckpointAnswer): Promise<void>;
  openChildTaskLog(childId: string, taskId: string): Promise<void>;
  /** Open a workspace-relative file Ordewell kept, such as a handoff's saved patch (ADR-0050). */
  openFile(path: string): void;
  /** Open an https page, such as an agent's install guide, in the user's browser. */
  openLink(url: string): void;
  setPlanDockHeight(height: number): void;
  changeSettings(change: SettingsChange): Promise<void>;
  /** Sign a coding agent in with its own login in a terminal; no runner means the active planner. */
  loginPlanner(runner?: string): Promise<void>;
  /** Save a Runners pill's choice; the host answers `requestId` with what was saved, whether or not the save lands. */
  setRunnerEnabled(runnerId: RunnerId, enabled: boolean, requestId: string): Promise<void>;
}

export interface WebviewRouterDeps extends PlanManagerDeps {
  extension: ExtensionHandlers;
  /** The runner set the webview last planned with, for the next plan started from chat. */
  getPendingRunners(): RunnerId[] | undefined;
  setPendingRunners(runners: RunnerId[] | undefined): void;
}

/**
 * Every message the chat webview sends, through the router both chat hosts
 * share. Nothing here decides anything about the plan: the port names each
 * action's handler, and the handler goes through the Session.
 */
export async function routeWebviewMessage(msg: WebviewToHost, deps: WebviewRouterDeps): Promise<void> {
  await chatRouter(deps).route(msg);
}

/**
 * A planner turn the chat did not send has returned (the Command Palette's
 * compaction): everything held goes now, as one message, unless the planner
 * is busy with another turn, whose end releases it instead.
 */
export function sendNextHeldPrompt(deps: WebviewRouterDeps): void {
  void chatRouter(deps).release();
}

function reportFailure(what: string, err: unknown, deps: WebviewRouterDeps): void {
  const message = err instanceof Error ? err.message : String(err);
  deps.log(`[ERROR] webview message "${what}" failed: ${message}`);
  deps.notifications.error(`Ordewell: ${message}`);
}

/**
 * The router over the in-process Session (ADR-0017 Q2). The hold lives in the
 * chat's conversation and the ports read `deps` when used, so one is built per
 * message.
 */
function chatRouter(deps: WebviewRouterDeps): ChatRouter {
  const router: ChatRouter = new ChatRouter(deps.chatProvider.conversation, sessionPort(deps), hostPort(deps, () => router.chat));
  return router;
}

function sessionPort(deps: WebviewRouterDeps): SessionPort {
  return {
    ...taskControlPort(deps),
    ...mergePort(deps),
    generating: () => deps.isGeneratingPlan(),
    // The Session's busy state is the turn itself, with no frame to trail it.
    answering: () => deps.isGeneratingPlan(),
    converse: async (text, turn) => {
      markWalkthroughStep('goalGiven');
      if (turn.now) return handleSendMessageNow(text, deps, turn.attachments);
      // A turn that started reported its own failure; one refused before it began is given back.
      return handleSendMessage(text, deps, turn.runners ? [...turn.runners] : deps.getPendingRunners(), deps.setPendingRunners, turn.attachments);
    },
    attach: (files) => handleAttachFiles(files, deps),
  };
}

function hostPort(deps: WebviewRouterDeps, chat: () => ChatSessionHost): ChatHostPort {
  const { extension } = deps;
  return {
    session: inProcessWebviewSession(deps.session),
    post: (message) => deps.chatProvider.postMessage(message),
    refused: showRefusal,
    ready: () => extension.ready(),
    refreshModels: (rediscover) => extension.refreshModels(rediscover),
    slashCommand: (text) => extension.runSlashCommand(text),
    stopPlanning: () => handleStopPlanning(deps),
    removeAttachments: () => handleRemoveAttachments(deps),
    newSession: () => handleNewSession(deps),
    setPlanner: (provider, requestId) => extension.setPlanner(provider, requestId),
    setPlannerModel: (modelId, effort, provider) => extension.setPlannerModel(modelId, effort, provider),
    setRunnerEnabled: (runnerId, enabled, requestId) => extension.setRunnerEnabled(runnerId, enabled, requestId),
    changeSettings: (change) => extension.changeSettings(change),
    // Awaited on purpose: the flow waits on the user's own terminal, and a
    // poll that throws must still reach the user instead of vanishing.
    loginPlanner: (runner) => extension.loginPlanner(runner),
    // A failed resolution is logged, not shown: the card redraws from the
    // session's `approval_settled`, whichever surface settled it.
    resolveApproval: async (id, granted) => {
      try {
        await handleResolveApproval(id, granted, deps);
      } catch (err) {
        deps.log(`Approval ${id} could not be resolved: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    editTask: (taskId, edit) => handleTaskEdit(taskId, edit, deps),
    removeTask: (taskId) => handleRemoveTask(taskId, deps),
    addTask: (draft) => handleAddTask(draft, deps),
    taskMessage: (message) => handleTaskControl(taskControlOf(message), message.taskId, deps),
    taskCommands: (taskId) => {
      deps.chatProvider.postMessage({ type: 'taskCommands', taskId, commands: latestTaskCommands(deps.session, taskId) });
    },
    invokeTaskCommand: (taskId, name, args) => { deps.session.invokeTaskCommand(taskId, name, args); },
    isolationAction: (action, taskId) => handleIsolationAction(action, taskId, deps, chat()),
    openTaskLog: (taskId) => extension.openTaskLog(taskId),
    openFile: (path) => extension.openFile(path),
    openLink: (url) => extension.openLink(url),
    setPlanDockHeight: (height) => extension.setPlanDockHeight(height),
    children: {
      refresh: () => extension.refreshChildren(),
      open: (childId) => extension.openChild(childId),
      close: () => extension.closeChild(),
      message: (childId, text) => extension.messageChild(childId, text),
      answer: (answer) => extension.answerChildCheckpoint(answer),
      openTaskLog: (childId, taskId) => extension.openChildTaskLog(childId, taskId),
    },
    failed: (what, err) => reportFailure(what, err, deps),
  };
}

function taskControlOf(message: TaskComposerMessage): Parameters<typeof handleTaskControl>[0] {
  switch (message.type) {
    case 'sendTaskMessage': return { kind: 'message', text: message.text };
    case 'sendTaskMessageNow': return { kind: 'messageNow', text: message.text };
    case 'removeQueuedTaskMessage': return { kind: 'removeQueued', id: message.id };
    case 'sendQueuedTaskMessageNow': return { kind: 'queuedNow', id: message.id };
    case 'interruptTask': return { kind: 'interrupt' };
  }
}
