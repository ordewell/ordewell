import type { RunnerId } from '@ordewell/core';
import type { WebviewToHost } from '@ordewell/ui/protocol';
import { ChatRouter, type ChatHostPort, type ConversationViewHost, type SessionPort, type TurnOutcome } from '@ordewell/ui/host';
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
  | 'setPlanner' | 'setPlannerModel' | 'setRunnerEnabled' | 'claimSubplannerNote' | 'runnerOn' | 'runnersSettled'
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
  await withRouter(deps, (router) => router.route(msg));
}

/**
 * A planner turn the chat did not send has returned (the Command Palette's
 * compaction): everything held goes now, as one message, unless the planner
 * is busy with another turn, whose end releases it instead.
 */
export function sendNextHeldPrompt(deps: WebviewRouterDeps): void {
  void withRouter(deps, (router) => router.release());
}

function reportFailure(what: string, err: unknown, deps: WebviewRouterDeps): void {
  const message = err instanceof Error ? err.message : String(err);
  deps.log(`[ERROR] webview message "${what}" failed: ${message}`);
  deps.notifications.error(`Ordewell: ${message}`);
}

/** A turn the chat asked for, kept until what came of it is on screen. */
interface SentTurn {
  /** It waits at the planner gate as a reply does, which the Session's busy state leaves out. */
  unseen: boolean;
  /** The chat is done with the message that asked for it. */
  readonly handled: Promise<void>;
}

/** By conversation, since a router lives for one message; oldest first. */
const sentTurns = new WeakMap<ConversationViewHost, SentTurn[]>();

const turnsOf = (deps: WebviewRouterDeps): SentTurn[] => sentTurns.get(deps.chatProvider.conversation) ?? [];

/** Whether a turn holds the session, or a reply waits to open one: a second message sent beside it would be refused on its own. */
const plannerTaken = (deps: WebviewRouterDeps): boolean => deps.isGeneratingPlan() || turnsOf(deps).some((turn) => turn.unseen);

/**
 * One turn, seen through the wait at the planner gate. Refused there, it is
 * answered after the ones sent behind it (a Send now is not held): each goes
 * back above what the composer holds, and only the newest message can be taken
 * off the chat, so newest first keeps the order typed.
 */
async function trackTurn(deps: WebviewRouterDeps, handled: Promise<void>, run: () => Promise<TurnOutcome>): Promise<TurnOutcome> {
  const { conversation } = deps.chatProvider;
  const turn: SentTurn = { unseen: false, handled };
  sentTurns.set(conversation, [...turnsOf(deps), turn]);
  void handled.then(() => sentTurns.set(conversation, turnsOf(deps).filter((t) => t !== turn)));
  try {
    const outcome = run();
    turn.unseen = !deps.isGeneratingPlan();
    const ended = await outcome;
    if (!ended.ok && ended.code === 'planner_not_ready') {
      const behind = turnsOf(deps);
      await Promise.all(behind.slice(behind.indexOf(turn) + 1).map((t) => t.handled));
    }
    return ended;
  } finally {
    turn.unseen = false;
  }
}

async function withRouter(deps: WebviewRouterDeps, use: (router: ChatRouter) => Promise<void>): Promise<void> {
  let done!: () => void;
  const handled = new Promise<void>((resolve) => { done = resolve; });
  try {
    await use(chatRouter(deps, handled));
  } finally {
    done();
  }
}

/**
 * The router over the in-process Session (ADR-0017 Q2). The hold lives in the
 * chat's conversation and the ports read `deps` when used, so one is built per
 * message.
 */
function chatRouter(deps: WebviewRouterDeps, handled: Promise<void>): ChatRouter {
  return new ChatRouter(deps.chatProvider.conversation, sessionPort(deps, handled), hostPort(deps));
}

function sessionPort(deps: WebviewRouterDeps, handled: Promise<void>): SessionPort {
  return {
    ...taskControlPort(deps),
    ...mergePort(deps),
    // A pick refused for an agent that cannot run is said in the chat, with that agent's Sign in.
    refuse: (err) => { if (!showPickRefusal(err, deps.chatProvider)) showRefusal(err); },
    generating: () => plannerTaken(deps),
    // The Session's busy state is the turn itself, with no frame to trail it.
    answering: () => plannerTaken(deps),
    converse: (text, turn) => trackTurn(deps, handled, async () => {
      markWalkthroughStep('goalGiven');
      if (turn.now) {
        const stopsOne = deps.session.plannerTurnId !== undefined;
        const outcome = await handleSendMessageNow(text, deps, turn.attachments);
        // Refused at the gate with no turn stopped for it, it leaves the chat as a plain send does.
        return !stopsOne && !outcome.ok && outcome.code === 'planner_not_ready' ? { ...outcome, unsent: true } : outcome;
      }
      // A turn that started reported its own failure; one refused before it began is given back.
      return handleSendMessage(text, deps, turn.runners && deps.runnersListed() ? [...turn.runners] : deps.getPendingRunners(), deps.setPendingRunners, turn.attachments);
    }),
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
