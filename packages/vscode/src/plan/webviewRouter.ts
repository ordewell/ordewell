import type { RunnerId } from '@ordewell/core';
import type { WebviewToHost } from '@ordewell/ui/protocol';
import { ChatRouter, type ChatHostPort, type SessionPort } from '@ordewell/ui/host';
import { markWalkthroughStep } from '../firstRun';
import { showPickRefusal } from '../runnerPick';
import { inProcessWebviewSession } from './inProcessWebviewSession';
import { mergePort, openDiff } from './isolation';
import {
  handleAttachFiles, handleNewSession, handleSendMessage, handleSendMessageNow, settlePlan, showRefusal, taskControlPort, type PlanManagerDeps,
} from './PlanManager';

/** What the extension itself answers: the catalog, the pickers and what only it can open, none of it a plan action. */
export type ExtensionHandlers = Pick<ChatHostPort,
  | 'ready' | 'refreshModels' | 'lookForAgents' | 'readLastGoal' | 'openSession' | 'slashCommand' | 'loginPlanner'
  | 'setPlanner' | 'setPlannerModel' | 'setRunnerEnabled' | 'runnerOn' | 'runnersSettled'
  | 'runBlock' | 'saveRunBlock' | 'showRunBlock'
  | 'openTaskLog' | 'openFile' | 'lookAtAttachment' | 'openAttachment' | 'openLink' | 'setPlanDockHeight' | 'children'
>;

export interface WebviewRouterDeps extends PlanManagerDeps {
  extension: ExtensionHandlers;
  /** The runner set the webview last planned with, for the next plan started from chat. */
  getPendingRunners(): RunnerId[] | undefined;
  setPendingRunners(runners: RunnerId[] | undefined): void;
  /** Whether the webview was sent every runner once; before, the ones it names are those that answered, not the ones the user has on. */
  runnersListed(): boolean;
}

/**
 * Every message the chat webview sends, through the router both chat hosts
 * share. Nothing here decides anything about the plan: what a message does and
 * what is said of it is ui's `WebviewHandler`'s, over this window's Session.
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
  return new ChatRouter(deps.chatProvider.conversation, sessionPort(deps), hostPort(deps));
}

function sessionPort(deps: WebviewRouterDeps): SessionPort {
  return {
    ...taskControlPort(deps),
    ...mergePort(deps),
    // A pick refused for an agent that cannot run is said in the chat, with that agent's Sign in.
    refuse: (err) => { if (!showPickRefusal(err, deps.chatProvider)) showRefusal(err); },
    generating: () => deps.isGeneratingPlan(),
    // The Session's busy state is the turn itself, with no frame to trail it.
    answering: () => deps.isGeneratingPlan(),
    converse: async (text, turn) => {
      markWalkthroughStep('goalGiven');
      if (turn.now) return handleSendMessageNow(text, deps, turn.attachments);
      // A turn that started reported its own failure; one refused before it began is given back.
      return handleSendMessage(text, deps, turn.runners && deps.runnersListed() ? [...turn.runners] : deps.getPendingRunners(), deps.setPendingRunners, turn.attachments);
    },
    attach: (files) => handleAttachFiles(files, deps),
  };
}

function hostPort(deps: WebviewRouterDeps): ChatHostPort {
  const { extension } = deps;
  return {
    ...extension,
    get session() { return inProcessWebviewSession(deps.session, deps.refuseBlockedRunner); },
    post: (message) => deps.chatProvider.postMessage(message),
    refused: showRefusal,
    planMoved: () => settlePlan(deps),
    redraw: (saved) => {
      if (deps.session.planState) deps.setCurrentPlan(deps.session.planState);
      deps.chatProvider.conversation.reload(saved);
      deps.saveCurrentSession();
    },
    reviewDiff: async (read) => openDiff(await read()),
    newSession: () => handleNewSession(deps),
    failed: (what, err) => { if (!showPickRefusal(err, deps.chatProvider)) reportFailure(what, err, deps); },
  };
}
