import { NO_TURN, beforeOpenTurn, closeTurn, everyTaskPassed, fromTranscript, holdPrompt, runNotice, taskLogCommands, type ChildPlanView, type DecisionRecordEntry, type PlannerTurnReplay, type ExecutionRecord, type SerializedPlan, type SettingsResponse } from '@ordewell/core';
import { bodyMode, chatEditorRoomFor } from './geometry';
import { SPINNER_CYCLE, chatScrollGrowth, chatScrollMax, lastGoalOffered } from './layout';
import { activeToken, argCompletions, argContext, canonicalCommandName, composerCompletions, findCommand, listingContext, parseRunnerCommand, parseSlash, runnerCommandFor, type ParsedCommand } from './slash';
import { applyKey, commit } from './editor';
import { endRunningCompactions, hear, say, sayPrompt, wiped } from './transcript';
import { announceMerge, askMergeHeld, blockedPicker, handoffArrived, showDiff } from './handoff';
import { continuesTask, findTask, isTaskRunning, offeredGoal, planPaneOpen, plannerInFlight, rootFrame, scriptTaskView, viewOnly, waitingApproval, waitingCheckpoint, taskUnderWay, type RunStatus, type TaskView, type TuiState, draftStarted, onStartScreen, startExamples } from './state';
import type { Key } from './keys';
import { askDeleteSession, handleOverlayKey } from './reducers/overlays';
import { syncApprovals } from './reducers/approvals';
import { handlePlanKey } from './reducers/planPane';
import { announceApprovals, announceCheckpoint, answerCheckpoint, continueTaskStep, handleTaskViewKey, openTaskView, takeBackNewest, taskMessageKept, taskLogAbandoned, taskLogArrived, taskLogLoaded } from './reducers/taskView';
import { newSession, pickRewindTarget, runCommand, STILL_OPENING, updatePlanned } from './reducers/commands';
import { refillAccounts } from './reducers/accounts';
import { revertPreviewed } from './reducers/revert';
import { adoptCompaction, followCompaction } from './reducers/compaction';
import { disarmStop, drainQueue, forceSendPlanner, giveBackRefused, giveBackToEditor, giveBackUnsent, plannerEscape, queueToEditor, restoreForced, shareHeld, takenBack, unqueueNewest } from './reducers/turnQueue';
import { applySettings, foldRun, followSession, leaveSession, planSnapshot, withRun } from './reducers/incoming';
import { pulseAfter } from './plannerPulse';
import { foldSavedFailure, reportTurnFailure } from './reducers/turnFailure';
import { refillPicker, refillSessionPicker, reseedRunnerChoice, SESSION_PICKERS } from './reducers/pickers';
import { openStepperAt, refreshStepper } from './reducers/stepper';
import { plannerStepper } from './reducers/plannerStepper';
import { namePlannerSession, pickAccepted, pickRefused, showPickedPlanner } from './reducers/plannerPick';
import { nameRunnerSession, runnerPickRefused, withPickedRunners } from './reducers/runnerPick';
import {
  handleMouseSelect, isMouseSelect, isScrollKey, isWheel, scrollChat, scrollDelta, scrollPointed, settlePanes, settlePlan, cursorOn, toggleDetail,
} from './reducers/pointer';
import { clamp, clampSelection, clearNotice, exit, fail, reportError, requestQuit, stale, staleFailure, step, type Action, type Effect, type RunMessage, type Step } from './reducers/shared';
import { belongsAbove, childFailed, childGone, childKey, childLost, childMessaged, treeMoved, aimed, childrenListed, commandInChild, confirmMoved, holdStopQuestion, leaveChild, onParent, readLanded, routeChild, sendAllToChild, speakToChild, takeBackHeld } from './reducers/children';
import { treeRead } from './reducers/planList';
import { oweSubplannerNote } from './reducers/subplannerNote';
import { rootId } from './reducers/children';
import { firstRow, keepCursor, planRows, planView } from './planView';
import { dropNewestFile, filesBack, filesTaken, overCap, pasteFiles } from './reducers/composerFiles';

export { initialState } from './state';
export { resolveTaskId } from './reducers/taskEdits';
export type { Action, Effect, RunMessage, Step, TaskAction } from './reducers/shared';

/** Only the planner part of a settings answer: who plans, its model and effort, and a passed-over key. */
function plannerOf(settings: Partial<SettingsResponse>): Partial<SettingsResponse> {
  const part: Partial<SettingsResponse> = {};
  if (settings.aiProvider !== undefined) part.aiProvider = settings.aiProvider;
  if (settings.orchestratorModel !== undefined) part.orchestratorModel = settings.orchestratorModel;
  if (settings.plannerThinkingEffort !== undefined) part.plannerThinkingEffort = settings.plannerThinkingEffort;
  if (settings.unusedPlanningKey !== undefined) part.unusedPlanningKey = settings.unusedPlanningKey;
  return part;
}

function withoutPlanner(settings: Partial<SettingsResponse>): Partial<SettingsResponse> {
  const rest = { ...settings };
  delete rest.aiProvider;
  delete rest.orchestratorModel;
  delete rest.plannerThinkingEffort;
  return rest;
}

/** The cause a lost-reply line carries, when the effect knew one. */
function because(reason: string | undefined): string {
  return reason ? ` (${reason})` : '';
}

/**
 * Live output never moves a reader who scrolled back: the offset counts lines
 * from the tail, so lines arriving below would otherwise slide what they are
 * reading upward. At the tail (scroll 0) the pane just follows.
 */
function holdReadingPlace(before: TuiState, after: TuiState): TuiState {
  if (before.scroll <= 0 || after.scroll !== before.scroll) return after;
  if (before.taskView?.taskId !== after.taskView?.taskId) return after;
  const grown = chatScrollGrowth(before, after);
  if (grown <= 0) return after;
  const held = { ...after, scroll: after.scroll + grown };
  return { ...held, scroll: clamp(held.scroll, chatScrollMax(held)) };
}

/**
 * Full detail while scrolled back moves the reader by what the whole
 * transcript grew or shrank (see `toggleDetail`), which only a whole layout
 * can say: the bound `chatScrollMax` gives is measured only as far as a scroll
 * needs. A key the reader pressed, so laying out what they scrolled past is
 * theirs to wait for; at the tail the pin holds and nothing more is drawn.
 */
function toggleDetailHeld(state: TuiState): Step {
  if (state.scroll === 0) return toggleDetail(state);
  const flipped = { ...state, detailAll: !state.detailAll };
  const bound = chatScrollMax(state, true);
  const expanded = chatScrollMax(flipped, true);
  return step({ ...flipped, scroll: clamp(flipped.scroll + expanded - bound, expanded) });
}

/**
 * Stacked, the plan's height follows what the transcript has to say, so a reply
 * landing in the chat can take rows from the plan — and a selection that was
 * just inside its viewport falls off the end. A viewport the user has not
 * positioned (`null`) follows the selection by itself and needs nothing.
 */
function holdPlanInView(after: TuiState): TuiState {
  return after.planScroll === null || bodyMode(after) !== 'stacked' ? after : settlePlan(after);
}

export function reduce(state: TuiState, action: Action): Step {
  if (belongsAbove(state, action)) return onParent(state, (parent) => reduce(parent, action), action.type === 'key');
  const routed = routeChild(state, action, heldInPlace(state, action, showHeldGoal(rememberMerge(nextTip(state, namePlanEdited(state, reduceAction(state, action)))))));
  return holdOvertaken(state, oweSubplannerNote(state, forgetTree(state, nameRunnerSession(namePlannerSession(holdStopQuestion(state, routed))))));
}

/**
 * Words written under one question must not answer the next: another surface
 * can answer it, and the task ask again, while this one types.
 */
function holdOvertaken(before: TuiState, result: Step): Step {
  const { taskView, editor, tasks } = result.state;
  if (!taskView) return result;
  const set = (overtaken: true | undefined): Step => ({ ...result, state: { ...result.state, taskView: { ...taskView, overtaken } } });
  if (!editor.text.trim()) return taskView.overtaken ? set(undefined) : result;
  if (taskView.overtaken || before.tasks === tasks || before.taskView?.taskId !== taskView.taskId || !before.editor.text.trim()) return result;
  const asks = (of: TaskView[]) => waitingCheckpoint(findTask(of, taskView.taskId));
  return asks(before.tasks) === asks(tasks) ? result : set(true);
}

/**
 * An edit names the plan its editor or picker was opened on, not the one on
 * screen by the time it is saved: another client may have changed it
 * meanwhile, and that edit must be refused (ADR-0084 M8).
 */
function namePlanEdited(before: TuiState, result: Step): Step {
  const seen = before.editBase ?? before.run.revision;
  const editing = !!(result.state.overlay || result.state.taskEditor);
  const editBase = editing ? before.editBase ?? result.state.run.revision ?? null : null;
  const effects = seen === undefined ? result.effects : result.effects.map((effect) =>
    effect.type === 'updateTask' || effect.type === 'removeTask' || effect.type === 'addTask' ? { ...effect, revision: seen } : effect);
  const state = editBase === result.state.editBase ? result.state : { ...result.state, editBase };
  return { state, effects };
}

/** A session with no child plan sends no tree, so the last session's must not outlive it. */
function forgetTree(before: TuiState, result: Step): Step {
  if (before.child || result.state.child || result.state.sessionId === before.sessionId || before.childTree.length === 0) return result;
  return { ...result, state: { ...result.state, childTree: [], treeRows: {} } };
}

function heldInPlace(state: TuiState, action: Action, result: Step): Step {
  // A notice normally sets `scroll` to 0, which `holdReadingPlace` leaves
  // alone; one that holds the reader's place grows the content below them
  // exactly as live output does.
  if (action.type !== 'sessionMessage' && action.type !== 'compacted' && action.type !== 'taskLog' && action.type !== 'notice') return result;
  // Nothing moved, so nothing needs holding: re-settling would only copy the state and cost a frame.
  if (result.state === state) return result;
  return { ...result, state: holdPlanInView(holdReadingPlace(state, result.state)) };
}

/**
 * An emptied editor brings the next composer tip (#137). Moving it on here,
 * once per emptying, keeps a tip still while the user reads it and leaves
 * `render` a function of state (ADR-0006).
 */
function nextTip(before: TuiState, result: Step): Step {
  if (before.editor.text === '' || result.state.editor.text !== '') return result;
  return { ...result, state: { ...result.state, composerTipSeq: result.state.composerTipSeq + 1 } };
}

/** Tips wait for a first merged run, and the last session is let go of once a new one starts. */
function rememberMerge(result: Step): Step {
  const { state } = result;
  if (state.mergedBefore || !(state.run.whatNext || state.lastGoal?.merge === 'merged')) return result;
  return { ...result, state: { ...state, mergedBefore: true } };
}

/** An answer held back while the user typed shows once the composer holds nothing of theirs. */
function showHeldGoal(result: Step): Step {
  const { state } = result;
  if (state.lastGoalHeld === undefined || draftStarted(state)) return result;
  return { ...result, state: { ...state, lastGoal: state.lastGoalHeld, lastGoalHeld: undefined } };
}

function reduceAction(state: TuiState, action: Action): Step {
  switch (action.type) {
    case 'accountLimits':
      return stale(state, action.sessionId) ? step(state) : step({ ...state, accountLimits: action.limits });

    case 'key':
      return handleKey(state, action.key);

    // A run belongs to one session's plan, and task ids repeat across sessions
    // (`task-1`), so nothing of the last one's — a merge gate, a checkpoint, its
    // tasks — may carry over into this.
    case 'sessionStarted':
      // Entered from the welcome, as its own turn begins (`startConversation`
      // dispatches it): the turn's conversation, gate and stop are the ones
      // `submit` just set, and the run settings read at launch still stand.
      return step({
        ...leaveSession(state, ['conversation', 'scroll', 'planner', 'turnGate', 'queuedPrompts', 'stopArmed', 'stopRequested', 'forceSendPending', 'runSettingsKnown', 'pickedPlanner', 'pickedRunners']),
        sessionId: action.sessionId,
        openingSessionId: action.sessionId,
        goal: action.goal,
      });

    // A loaded session is a different one: the turn the old one had out, the
    // prompts held behind it and a stop armed against it are not this one's.
    // Nor is an open prompt editor: task ids repeat across plans, so the
    // loaded plan's `task-1` would keep it, and Enter save the old draft there.
    // Its transcript arrives next (`chatRestored`).
    case 'sessionLoaded':
      return step({ ...leaveSession(state), sessionId: action.sessionId, goal: action.goal });

    // The daemon registers a session before its opening turn runs, and drops it
    // itself when it refuses the turn or the goal is discarded; any other
    // failure it answered leaves no conversation a reply could continue, so the
    // id is let go rather than guessed at. A reply that was merely lost is not
    // this: the session is the daemon's and the turn may be running (`turnLost`).
    case 'sessionCleared':
      if (stale(state, action.sessionId)) return step(state);
      // Approvals belong to the session that raised them; the old planner is
      // gone, and the turn gate it held with it. The prompts typed behind its
      // turn were never sent and are not echoed until they are, so they go back
      // to the editor rather than vanishing with the session. What the user
      // typed stays on screen with the failure that follows it, which ends the
      // turn (`planner`) and is reported against the opening kept for it.
      return step({
        ...leaveSession(queueToEditor(state), ['conversation', 'scroll', 'planner', 'openingSessionId', 'pickedPlanner', 'pickedRunners', ...(action.unreached ? ['runSettingsKnown' as const] : [])]),
        sessionId: null,
      });

    // Deleting the session on screen stops it in the daemon; a view left on it
    // would answer every next message with a session-not-found.
    case 'sessionDeleted':
      if (action.sessionId === state.sessionId) return newSession(state);
      if (action.sessionId !== (state.lastGoalHeld ?? state.lastGoal)?.sessionId) return step(state);
      // Under a draft the line stays until the new answer can take its place.
      return step(draftStarted(state) ? state : { ...state, lastGoal: undefined, lastGoalHeld: undefined }, [{ type: 'loadLastGoal' }]);

    case 'deleteSessionResolved': {
      const asked = askDeleteSession(state, action.id, state.sessions.find((s) => s.id === action.id)?.goal || action.id, action.discardUnmerged);
      // It comes after a read, so another prompt may be open by now: that one keeps the screen and this waits behind it.
      const question = asked.state.overlay;
      if (!state.overlay || !question || question === state.overlay) return asked;
      return { ...asked, state: { ...asked.state, overlay: state.overlay, overlaysBehind: [...state.overlaysBehind, question] } };
    }

    case 'chatRestored':
      if (stale(state, action.sessionId)) return step(state);
      return step({ ...state, conversation: fromTranscript(action.history, action.researchLog, action.plannerUsage, action.pendingTurns), scroll: 0 });

    case 'planRefreshed':
      if (stale(state, action.sessionId)) return step(state);
      return step(showPlan(state, action.plan));

    case 'compacted': {
      if (stale(state, action.sessionId)) return step(state);
      // The summary and its marker are in the plan's transcript; folding them is
      // a no-op when the socket delivered them first, and the only copy when it did not.
      const synced = hear(state, { type: 'plan_generated', plan: action.plan as SerializedPlan, goal: state.goal, runners: [] });
      return reduceAction(synced, { type: 'planUpdated', plan: action.plan, sessionId: action.sessionId });
    }

    // The queue as the daemon holds it now, every client's (ADR-0084 M8).
    case 'queueChanged':
      return stale(state, action.sessionId) ? step(state) : step({ ...state, sharedQueue: action.queue });

    case 'presenceChanged': {
      // A session nobody else is on has no entry: `/remote` reads one as machines to list.
      const others = Object.entries(state.presence).filter(([id]) => id !== action.sessionId);
      const presence = Object.fromEntries(action.machines.length > 0 ? [...others, [action.sessionId, action.machines]] : others);
      return step(refillPicker({ ...state, presence }, ['connected']));
    }

    case 'presenceCleared':
      return step(refillPicker({ ...state, presence: {} }, ['connected']));

    case 'disconnected':
      return stale(state, action.sessionId)
        ? step(state)
        : step(say(state, 'system', `${action.reason ?? 'Disconnected'}. It connects again when you send a message or open the session.`));

    case 'promptsReturned':
      return stale(state, action.sessionId) ? step(state) : step(filesBack(giveBackToEditor(state, action.texts), action.files));

    case 'filesTaken':
      return filesTaken(state, action);

    case 'promptTakenBack':
      return stale(state, action.sessionId) ? step(state) : step(takenBack(state, action.text, action.files));

    case 'planUpdated': {
      if (stale(state, action.sessionId)) return step(state);
      // The answer to this surface's call can arrive after the daemon opened the next turn from the queue, which it does not end.
      if (state.planner === 'joined' && state.turnGate.open !== null) return step(showPlan(state, action.plan));
      const settled: TuiState = { ...showPlan(state, action.plan), planner: 'idle' };
      // A plan refresh mid-run (a run in flight) is not a turn ending — only
      // leaving the planning statuses is the moment the queue may drain.
      if (!plannerInFlight(state)) {
        return step({ ...settled, forceSendPending: null });
      }
      // The turn a force send stopped can settle with what it had said rather
      // than fail as stopped (see `failed`); the forced turn is still running,
      // and the held prompts wait for it.
      if (state.forceSendPending) return step({ ...settled, planner: 'planning', forceSendPending: null });
      // The turn's own end follows this on the stream; until it does, the gate
      // would hand the next turn this one's start and read as a turn in flight.
      return drainQueue(state, { ...settled, turnGate: closeTurn(settled.turnGate) });
    }

    // The call that carried the turn's reply died, so nothing will say the turn
    // is over but the daemon. The prompts held behind it, and the turn itself,
    // wait for that; a send-now in doubt is not given back, as the daemon may
    // have taken it.
    case 'turnLost': {
      if (stale(state, action.sessionId) || !plannerInFlight(state)) return step(state);
      const awaiting: TuiState = { ...state, planner: 'awaiting', forceSendPending: null };
      return step(say(awaiting, 'system', `The reply was lost on the way${because(action.reason)}: the planner may still be running this turn or may have finished it. Showing what the server holds.`));
    }

    // The daemon's own word on the session. A turn it still runs is live, and
    // ends through `sessionMessage` below; otherwise the gate's turn is over,
    // and settles as any turn that returned its plan.
    case 'turnReconciled': {
      if (stale(state, action.sessionId)) return step(state);
      if (action.plannerTurnId === undefined && action.plannerCompaction) {
        // Mid-compaction there is nothing to redraw: the view folds the compaction
        // in by its id, and its end, when it comes, frees the planner.
        return step(adoptCompaction(showPlan(state, action.plan), action.plannerCompaction));
      }
      if (action.plannerTurnId === undefined && state.planner === 'compacting') {
        // Its end went with the connection. The plan says whether it committed;
        // otherwise nothing is known to have happened, so no outcome is claimed.
        const synced = hear(state, { type: 'plan_generated', plan: action.plan as SerializedPlan, goal: state.goal, runners: [] });
        return reduceAction(endRunningCompactions(synced, 'unchanged'), { type: 'planUpdated', plan: action.plan, sessionId: action.sessionId });
      }
      if (action.plannerTurnId !== undefined) {
        // The gate follows the turn actually running: its own end is what
        // releases the queue, a stranger's output is not dropped as a stale one's.
        const gate = action.plannerTurnId === state.turnGate.open
          ? state.turnGate
          : { open: action.plannerTurnId, stopped: null };
        return step(showPlan({ ...state, turnGate: gate }, action.plan));
      }
      const redrawn = reduceAction({ ...state, turnGate: NO_TURN }, action.chat).state;
      const settled = reduceAction(redrawn, { type: 'planUpdated', plan: action.plan, sessionId: action.sessionId });
      // A joined turn's end went with the socket: no reply of this surface's was lost.
      if (state.planner === 'joined') return settled;
      // The redraw replaced the line `turnLost` spoke, and with it the reason a message may be missing.
      return { ...settled, state: say(settled.state, 'system', `The reply to your last message was lost on the way${because(action.reason)}; this is what the server holds.`) };
    }

    // Dispatched after the load's `planUpdated`, which reads the planner as
    // free: the turn is the daemon's, and its end is what frees it.
    case 'turnJoined':
      if (stale(state, action.sessionId)) return step(state);
      return step(replayTurn({ ...state, planner: 'joined', turnGate: { open: action.turnId, stopped: null } }, action.replay));

    // A message never ends a turn: `planUpdated` does (see `converse`), so a
    // queued prompt drains onto a settled state. Until then the status only
    // says whether a call is out. The exceptions are turns with no call here:
    // a joined turn's end settles it, as a compaction's end does; the end of a
    // turn whose call was lost sends for the session to be read back.
    case 'sessionMessage': {
      if (stale(state, action.sessionId)) return step(state);
      if (action.message.type === 'planner_compaction') return followCompaction(state, action.message);
      if (action.message.type === 'planner_detection') return step({ ...state, plannerDetecting: action.message.waiting });
      // The merge's own notice ("Merged … into your checked-out branch.") is the
      // line a user's Merge all earns here; the timeline's "You merged …" would
      // announce the same merge a second time.
      if (action.message.type === 'execution_action' && isOwnMerge(action.message.record)) return step(state);
      const heard = followSession(state, action.message);
      const followed = action.message.type === 'plan_generated' ? foldSavedFailure(state, heard) : heard;
      const plannerPulse = pulseAfter(state.plannerPulse, followed.conversation, action.message, action.at);
      const next = plannerPulse === followed.plannerPulse ? followed : { ...followed, plannerPulse };
      // A child's turns start on the daemon, so no call here has told the status.
      if (state.child && action.message.type === 'planner_turn_started') return step({ ...next, planner: 'joined' });
      if (action.message.type === 'planner_turn_started') {
        // No call here answers a turn taken from the queue, so the stream's end of it is what frees the planner.
        const started: TuiState = action.message.queued ? { ...next, planner: 'joined', stopRequested: false } : next;
        // Only the daemon's own start of a turn names its prompt: a surface adopting a running one does not.
        return action.message.prompt === undefined ? step(started) : shareHeld(started);
      }
      const { sessionId } = state;
      const gateClosed = action.message.type === 'planner_turn_ended' && next.turnGate.open === null;
      if (gateClosed && state.planner === 'joined') {
        // A send-now interrupted the joined turn: its own call is out now, and its reply settles it.
        return state.forceSendPending
          ? step({ ...next, planner: 'planning', forceSendPending: null })
          : drainQueue(state, { ...next, planner: 'idle' });
      }
      const lostTurnEnded = gateClosed && state.planner === 'awaiting' && !state.forceSendPending;
      return step(next, lostTurnEnded && sessionId ? [{ type: 'reconcileTurn', sessionId }] : []);
    }

    // The run as the daemon sends it when a socket connects: the whole view is
    // adopted, so a surface joining mid-run has it before the next update — and
    // its status line with it, as a status update would have set it.
    case 'runSnapshot': {
      if (stale(state, action.sessionId)) return step(state);
      const run = withRun(state, action.view);
      const next = action.approvals ? syncApprovals(run, action.approvals) : run;
      const status = runStatus(next, next.tasks);
      return step({ ...next, status });
    }

    case 'taskLog':
      if (stale(state, action.sessionId)) return step(state);
      return step(announceApprovals(taskLogArrived(state, action), action));

    case 'taskMessageKept':
      if (stale(state, action.sessionId)) return step(state);
      return step(taskMessageKept(state, action));

    case 'taskViewRequested':
      if (stale(state, action.sessionId)) return step(state);
      return openTaskView(state, action.sessionId, action.taskId);

    case 'taskLogLoaded':
      if (stale(state, action.sessionId)) return step(state);
      return step(taskLogLoaded(state, action));

    // Core folds the message into the run and words its notice; the pane keeps
    // only what is its own (below).
    case 'runMessage':
      if (stale(state, action.sessionId)) return step(state);
      return step(runMessage(state, action.message), mergeEffects(action.message));

    case 'taskCheckpoint':
      if (stale(state, action.sessionId)) return step(state);
      return step(announceCheckpoint(state, action));

    case 'isolationBlocked': {
      if (stale(state, action.sessionId)) return step(state);
      if (state.child) return step(reportError(state, action.message));
      return step(blockedPicker(state, action.message, action.fromLastCommit));
    }

    case 'handoffDiff': {
      if (stale(state, action.sessionId)) return step(state);
      return step(showDiff(state, action.diff));
    }

    case 'mergeAbandoned': {
      if (stale(state, action.sessionId)) return step(state);
      return step({ ...state, mergeAsked: false });
    }

    // The daemon named what holds a Merge all for the user's say: the user is asked, and the yes goes with the next request.
    case 'mergeHeld': {
      if (stale(state, action.sessionId)) return step(state);
      return step(askMergeHeld({ ...state, mergeAsked: false }, action.message, action.asked, action.given));
    }

    // Its own turn's plan comes back on the call `converse` awaits; the copy
    // broadcast meanwhile would settle the turn before its reply is spoken.
    // It still goes on the pane: autorun and the planner's run tools start
    // its tasks inside that turn, and their updates need tasks to land on.
    case 'planBroadcast':
      if (stale(state, action.sessionId)) return step(state);
      if (plannerInFlight(state)) return step(showPlan(state, action.plan));
      return reduceAction(state, { type: 'planUpdated', plan: action.plan, sessionId: action.sessionId });

    // The follow is the only subscription open while nothing runs, so losing
    // it stops live updates entirely: say so, and let the effects side retry
    // without sending this notice again until a reconnect opens.
    case 'followLost': {
      if (stale(state, action.sessionId)) return step(state);
      if (state.child) return step(childLost(state));
      if (state.status === 'executing' || state.status === 'starting') return reduceAction(state, { type: 'executionLost', sessionId: action.sessionId });
      return step(say(state, 'system', 'Lost the connection to the daemon; reconnecting to follow this session.'));
    }

    // A follow that opens again may be the only way a lost reply's turn end
    // arrives, or a joined turn's: its socket was gone when the daemon broadcast it.
    case 'followRestored':
      if (stale(state, action.sessionId) || (state.planner !== 'awaiting' && state.planner !== 'compacting' && state.planner !== 'joined')) return step(state);
      return step(state, [{ type: 'reconcileTurn', sessionId: action.sessionId }]);

    // Frames are not enough once one is missed. With a turn of this surface's
    // out, its own reply and `followRestored` settle what the gap hid; a child
    // on screen is read through its own route, not the root's stream.
    case 'streamGap':
      if (stale(state, action.sessionId) || state.child || plannerInFlight(state)) return step(state);
      return step(state, [{ type: 'resyncConversation', sessionId: action.sessionId }]);

    // The read may have come back after a turn began: its text is then the turn's to draw.
    case 'conversationResynced': {
      if (stale(state, action.sessionId) || state.child || plannerInFlight(state)) return step(state);
      const { history, researchLog, plannerUsage, pendingTurns } = action.chat;
      return step({ ...state, conversation: fromTranscript(history, researchLog, plannerUsage, pendingTurns) });
    }

    case 'executionLost': {
      if (stale(state, action.sessionId)) return step(state);
      // Statuses stay as last reported: the daemon still serves the live store
      // and may be running these, so 'pending' would be a guess against a run
      // that is still going.
      return step({
        ...say(state, 'error', 'Lost the connection to the daemon: this view is no longer following the run, but the daemon may still be running it. open /sessions and pick this session again to see where it stands.'),
        status: 'idle',
      });
    }

    case 'settingsLoaded': {
      // An open /settings or /planner marks the current value from what the daemon now holds.
      const { read } = action;
      // A read names the session it answers for. One for a session the user
      // has left, or a write's answer, still carries the workspace's settings,
      // but must not paint its run values over this session's, nor advance
      // this session's run watermark and drop a read on its way (ADR-0030).
      const forThisSession = action.sessionId === undefined
        ? read === undefined || state.sessionId === null
        : action.sessionId === state.sessionId;
      const workspaceFresh = read === undefined || read >= state.settingsRead;
      const runFresh = forThisSession && (read === undefined || read >= state.runSettingsRead);
      // The planner is a session's own (ADR-0085), so an answer for another
      // says nothing of the one shown, unless none has been named yet; and an
      // answer for no session, newer or not, never drops this session's own.
      const ownPlanner = forThisSession && (read === undefined || read >= state.plannerRead);
      const plannerFresh = ownPlanner || !state.plannerKnown;
      if (!workspaceFresh && !runFresh && !plannerFresh) return step(state);
      // Whether the daemon offers delegation is its process's word, not the
      // workspace's, so it rides with the run values: an answer with `run` and
      // without it reads as a daemon too old to offer it.
      const { delegationOffered } = action.settings;
      const answer = {
        ...(workspaceFresh ? withoutPlanner(action.settings) : {}),
        ...(plannerFresh ? plannerOf(action.settings) : {}),
        ...(runFresh ? { run: action.settings.run, ...(delegationOffered === undefined ? {} : { delegationOffered }), delegationPending: action.settings.delegationPending === true } : {}),
      };
      const applied = applySettings(state, answer, runFresh);
      const next = workspaceFresh || plannerFresh ? showPickedPlanner(applied) : applied;
      return step(refreshStepper({
        ...next,
        settingsRead: read !== undefined && workspaceFresh ? Math.max(state.settingsRead, read) : state.settingsRead,
        runSettingsRead: read !== undefined && runFresh ? Math.max(state.runSettingsRead, read) : state.runSettingsRead,
        plannerRead: read !== undefined && ownPlanner ? Math.max(state.plannerRead, read) : state.plannerRead,
      }));
    }

    case 'plannerUnread':
      if (stale(state, action.sessionId)) return step(state);
      return step(say(
        { ...state, plannerProvider: '', orchestratorModel: '', plannerEffort: '' },
        'error',
        `Could not read this session's planner (${action.reason}): it plans with its own, which /refresh reads again.`,
      ));

    case 'plannerAccepted':
      return step(showPickedPlanner(pickAccepted(state, action.pick, action.planner)));

    case 'plannerRefused':
      return step(pickRefused(state, action.pick));

    case 'modelsLoaded':
      return step(refreshStepper(
        refillPicker(
          {
            ...state,
            models: action.models,
            orchestratorModels: action.orchestratorModels ?? state.orchestratorModels,
            configuredProviders: action.providers ?? state.configuredProviders,
            providersKnown: state.providersKnown || action.providers !== undefined,
            providerErrors: action.providerErrors ?? state.providerErrors,
            // Set with the errors it qualifies, so an error the daemon no longer calls stale is not left marked stale.
            providerStale: action.providerStale ?? (action.providerErrors ? {} : state.providerStale),
            runnerErrors: action.runnerErrors ?? state.runnerErrors,
            plannerErrors: action.plannerErrors ?? state.plannerErrors,
            modesByRunner: action.modesByRunner ?? state.modesByRunner,
          },
          ['set-task-model', 'set-task-effort', 'set-task-mode'],
        ),
      ));

    case 'sessionsLoaded':
      return step(refillSessionPicker({ ...state, sessions: action.sessions, sessionPins: action.pins ?? state.sessionPins }));

    case 'sessionPinsLoaded':
      return step(refillSessionPicker({ ...state, sessionPins: action.pins }));

    // A list on screen reads again; a closed one is read afresh when it opens.
    case 'sessionsChanged': {
      const open = state.overlay?.kind === 'picker' && SESSION_PICKERS.includes(state.overlay.picker.action.kind);
      return step(state, open ? [{ type: 'loadSessions' }] : []);
    }

    case 'revertPreviewed':
      return stale(state, action.sessionId) ? step(state) : revertPreviewed(state, action.taskId, action.preview);

    case 'rewindTargetsLoaded':
      if (stale(state, action.sessionId)) return step(state);
      if (action.pick !== undefined) return pickRewindTarget({ ...state, rewindTargets: action.targets }, action.pick);
      return step(refillPicker({ ...state, rewindTargets: action.targets }, ['rewind']));

    // A fork holds no run and no turn, whatever the session it came from was
    // doing — the original keeps both, and its events are stale from here on.
    // Its plan arrives next, onto an empty run view. Nor does it keep an open
    // prompt editor: the fork copies the task ids, so Enter would save the
    // original's draft into the fork.
    case 'sessionForked':
      return step({ ...leaveSession(state), sessionId: action.sessionId, goal: action.goal });

    // The rewound message comes back as a draft to edit and resend, so it lands
    // as if just typed: history is not being browsed, and nothing is parked.
    // Its files come back on the composer with it.
    case 'inputPrefilled':
      if (stale(state, action.sessionId)) return step(state);
      return step(filesBack({
        ...state,
        focus: 'chat',
        editor: { ...state.editor, text: action.text, cursor: action.text.length, historyIndex: state.editor.history.length, draft: '' },
      }, action.files));

    case 'sharedSettingsChanged':
      return step(state, [{ type: 'loadScope', ...(state.sessionId ? { sessionId: state.sessionId } : {}) }]);

    case 'pickPlannerModel': {
      if (state.overlay) return step(state);
      return openStepperAt(state, plannerStepper, { harness: action.provider }, 'model') ?? step(state);
    }

    case 'accountsLoaded':
      return step(refillAccounts(state, action.accounts));

    case 'accountsChanged': {
      const listing = state.overlay?.kind === 'picker' && state.overlay.picker.action.kind === 'accounts';
      return step(state, [{ type: 'loadRunners' }, { type: 'loadModels' }, ...(listing ? [{ type: 'loadAccounts' as const }] : [])]);
    }

    case 'runnerPickTaken':
      return stale(state, action.sessionId) ? step(state) : step({ ...state, pickedRunners: null });

    case 'runnerPickRefused':
      return step(runnerPickRefused(state, action.changes));

    case 'runnersLoaded': {
      // Its `enabled` is one session's list, or the default's: nothing else on screen takes it.
      const shown = rootFrame(state).sessionId;
      if (action.sessionId !== undefined && action.sessionId !== shown) return step(state);
      // Installed runners are `/planner`'s preflight signal, so a stepper
      // opened before discovery landed fills in rather than sitting there
      // claiming every agent is missing.
      return step(refreshStepper(reseedRunnerChoice(state, refillPicker({
        ...state,
        runners: shown ? action.runners : withPickedRunners(action.runners, state.pickedRunners),
        runnersKnown: true,
        daemonPlatform: action.platform ?? state.daemonPlatform,
        // The runner list names the default's model: not a session's, nor a held pick's (ADR-0085).
        orchestratorModel: state.sessionId || state.pickedPlanner ? state.orchestratorModel : action.orchestratorModel ?? state.orchestratorModel,
      // `/accounts` marks each one by these rows, so it is redrawn too.
      }, ['set-task-runner', 'accounts']))));
    }

    // The preview's reads can overlap: a launch refresh and a settings change
    // both ask, and the daemon may answer the first one last. Only an answer
    // from the newest read may touch the welcome.
    case 'isolationPreviewLoading':
      return action.read < state.isolationPreviewRead
        ? step(state)
        : step({ ...state, isolationPreview: null, isolationPreviewRead: action.read });

    case 'isolationPreviewLoaded':
      return action.read < state.isolationPreviewRead
        ? step(state)
        : step({ ...state, isolationPreview: action.preview, isolationPreviewRead: action.read });

    case 'isolationPreviewFailed':
      return action.read < state.isolationPreviewRead
        ? step(state)
        : step({
          ...state,
          isolationPreview: { status: 'failed', repos: [], shared: [], error: action.message },
          isolationPreviewRead: action.read,
        });

    // Committed, switched or edited in another window: the welcome names the checkout of now.
    case 'windowFocused':
      return step(state, onStartScreen(state) ? [{ type: 'loadIsolationPreview', quiet: true }] : []);

    case 'lastGoalLoaded':
      return step(draftStarted(state) ? { ...state, lastGoalHeld: action.last } : { ...state, lastGoal: action.last, lastGoalHeld: undefined });

    case 'loadAbandoned':
      return step(state.openingLast ? { ...state, openingLast: false } : state);

    // A replacement daemon may serve another configuration and another
    // workspace tree; the welcome asks again rather than keeping the old one.
    case 'daemonReconnected':
      return step(state, [{ type: 'loadIsolationPreview' }]);

    case 'failed': {
      // A session that let itself go (`sessionCleared`) reports why onto the
      // welcome it left; any other session's failure is not this screen's.
      if (staleFailure(state, action.sessionId)) return step(state);
      // A failed call may have been the task view's log read; the view falls
      // back to whatever the live stream sent rather than waiting forever.
      if (!action.turn) {
        const abandoned = reportError(taskLogAbandoned({ ...state, openingLast: false }), action.message);
        // A whole-plan start answered nothing but this failure: no run is on
        // its way, so the start indicator must not outlive it.
        return step(state.status === 'starting' ? { ...abandoned, status: 'idle' } : abandoned);
      }
      // A force send stopped the turn in flight; the forced turn is already on
      // its way, so the stop is not news and the prompts held behind it keep
      // their order rather than draining into the turn replacing it. Only the
      // stop is that: any other failure is the forced send's own, and its
      // prompt is already out of the composer or the queue, so it goes back
      // as `restoreForced` rules.
      if (state.forceSendPending) {
        if (action.code === 'planner_turn_stopped') return step({ ...state, forceSendPending: null, planner: plannerInFlight(state) ? 'planning' : 'idle' });
        state = restoreForced(state, action.code);
      }
      if (action.unsent !== undefined) state = giveBackUnsent(state, action.unsent);
      state = filesBack(state, action.unsentFiles);
      // As in `planUpdated`: this failure is an ended turn's, and the daemon's next one is still running.
      if (state.planner === 'joined' && state.turnGate.open !== null) return step(reportTurnFailure(state, action.message));
      const quiet = plannerInFlight(state) && state.stopRequested;
      // The daemon's own end for a compaction may have been lost with the call.
      const settled = state.planner === 'condensing' ? endRunningCompactions(state, quiet || action.code === 'planner_turn_stopped' ? 'stopped' : 'failed') : state;
      const reported = {
        // A turn the daemon kept may have drawn its saved failure already, or will.
        ...(quiet ? settled : action.unsent === undefined ? reportTurnFailure(settled, action.message) : reportError(settled, action.message)),
        planner: 'idle' as const,
        // A start that never reached the daemon has no run to wait for: the
        // spinner must not outlive the failure that answered it.
        status: state.status === 'starting' ? 'idle' as const : state.status,
      };
      // A planner turn dying IS a turn ending — the queue would otherwise wait
      // on a next one that never comes.
      if (!plannerInFlight(state)) return step(reported);
      return drainQueue(state, { ...reported, turnGate: closeTurn(reported.turnGate) });
    }

    // A refused opening stays on screen while the daemon is revived; the
    // user may have moved to another session or a fresh welcome since, and
    // that view, its queue and its planner are not the opening's to take.
    case 'openingRevived': {
      const restarted = 'The server had stopped; started a new one';
      if (stale(state, action.sessionId)) {
        return step(say(state, 'system', `${restarted}. "${action.goal}" was not sent again, as it is no longer the session on screen.`));
      }
      // Stopped, or ended, while the daemon was down: the opening reached no
      // server, so there is no turn to wait on, no session to keep, and no run
      // settings of its own that the welcome's would have to be read back over.
      if (!plannerInFlight(state) || state.stopRequested) {
        const cleared = reduceAction(state, { type: 'sessionCleared', sessionId: action.sessionId, unreached: true }).state;
        return step(say({ ...cleared, planner: 'idle' }, 'system', `${restarted}. The goal was not sent again, as planning was stopped.`));
      }
      const retry: Effect = { type: 'startConversation', goal: action.goal, sessionId: action.sessionId, ...(action.files?.length ? { files: action.files } : {}) };
      return step(say(state, 'system', `${restarted} and retried.`), [retry]);
    }

    case 'quitChecked':
      return quitChecked(state, action.live);

    case 'rejoin':
      return step(state, [{ type: 'loadSession', sessionId: action.sessionId, rejoined: true }]);

    case 'updateKnown':
      return step({ ...state, knownUpdate: { latest: action.latest, line: action.line } });

    case 'updatePlanned':
      return updatePlanned(state, action.plan);

    case 'notice':
      if (stale(state, action.sessionId)) return step(state);
      return step(say(state, action.level === 'error' ? 'error' : 'system', action.message, !action.holdPlace));

    // Only the plan at the top ends a run: a child plan's end on screen is one
    // task of a run still going. Whether this machine still owes the notice is
    // the runtime's to ask, since it reads a file.
    case 'runConcluded':
      // An older daemon says nothing of it: then as before, when every task passed.
      if (stale(state, action.sessionId) || state.child || !(action.feedbackDue ?? everyTaskPassed(action.summary))) return step(state);
      return step(state, [{ type: 'firstRunFeedback' }]);

    case 'childTree':
      return treeMoved(state, action.sessionId, action.children);

    case 'treeRead':
      return rootId(state) === action.sessionId ? treeRead(state, action.view) : step(state);

    case 'planRow':
      return stale(state, action.sessionId) || !state.child ? step(state) : step({ ...state, child: { ...state.child, row: action.row } });

    case 'childrenListed':
      return childrenListed(state, action);

    case 'childOpened':
      if (stale(state, action.sessionId)) return step(state);
      return aimed(childRead(state, action.view), state.child?.reading ? state.child.aim : undefined);

    case 'childMessaged':
      if (stale(state, action.sessionId)) return step(state);
      return step(childMessaged(state, action.status));

    // Another session's composer is no place for them.
    case 'wordsRefused':
      return step(stale(state, action.sessionId) ? state : giveBackRefused(state, action.text, action.taskId));

    case 'childFailed':
      return childFailed(state, action);

    case 'childGone':
      if (stale(state, action.sessionId)) return step(state);
      return childGone(state, action.message);

    case 'resize': {
      // A grown pane can leave both offsets pointing past the end of content
      // that now fits; re-clamping here keeps "the offset is always reachable"
      // true for the keys handled next, not just for the ones handled last.
      // The selection goes rather than moves: it names screen cells, and a
      // resize both re-wraps what is under them and shifts the divider — so a
      // span anchored where the plan pane used to begin would end up straddling
      // the new one, which is exactly the splice pinning a pane prevents.
      const resized = { ...state, rows: action.rows, cols: action.cols, selection: null };
      return step(settlePanes(resized));
    }

    // Whether there is anything to animate is the app loop's call (it owns the
    // timer); a tick that arrives simply advances the frame.
    case 'spinnerTick':
      return step({ ...state, spinnerFrame: (state.spinnerFrame + 1) % SPINNER_CYCLE });

    // The scheduled expiry of an armed stop; a token that is no longer the live
    // arm is a stale timer (the user disarmed and re-armed in between) and is
    // ignored, so it cannot cut a newer arm short.
    case 'stopDisarmed':
      if (!state.stopArmed || action.arm !== state.stopArmToken) return step(state);
      return step(disarmStop(state));
  }
}

function isOwnMerge({ command, actor, outcome }: ExecutionRecord): boolean {
  return command === 'merge_all' && actor === 'user' && outcome === 'done';
}

/**
 * The overlay a merge or discard was confirmed from is closed with the handoff
 * it showed; one opened since (a picker, help) has nothing to do with the run.
 */
function withoutHandoffOverlay(state: TuiState): TuiState {
  return state.handoff || state.overlay?.kind !== 'handoff' ? state : { ...state, overlay: null };
}

/**
 * What a landed merge asks of the runtime. It moves the commit the welcome
 * says runs fork from; the hint is asked for ahead of the notice, so that one
 * merge never brings both (ADR-0075).
 */
function mergeEffects(message: RunMessage): Effect[] {
  if (message.type !== 'isolation_merge' || message.result.outcome !== 'merged') return [];
  return [{ type: 'loadIsolationPreview' }, { type: 'shareHint' }, ...(message.feedbackDue ? [{ type: 'firstRunFeedback' as const }] : [])];
}

/**
 * A run message into the pane: core folds it into the run and words its
 * notice (`runNotice`, shared with VS Code and the desktop app, ADR-0017); what
 * follows is only what the terminal has of its own: the status indicator, the
 * handoff announcement and the overlay a merge closes.
 */
function runMessage(state: TuiState, message: RunMessage): TuiState {
  const notice = runNotice(message, state.run, { runWith: '/run' });
  const heard = notice === null ? state : say(state, 'system', notice);
  switch (message.type) {
    // A start the run already shows is a duplicate: it changes nothing here.
    case 'task_started':
      return notice === null ? state : { ...foldRun(heard, message), status: 'executing' };
    case 'status_update': {
      const next = foldRun(state, message);
      // The indicator follows the run's own activity first, then the tasks:
      // beginning a run is "starting" until it claims, and once none is
      // running the run is over, whatever the scheduler still holds armed.
      return { ...next, status: runStatus(next, next.tasks) };
    }
    case 'isolation_handoff': {
      // Announce against the handoff the pane already held (a deferred one for
      // the same run words the follow-up as the supervisor leaving it), then
      // fold the fresh handoff into the run view. A child's branch is not the
      // person's to land: it comes in through its task in the plan above, and
      // `/merge` here would act on the root.
      const { repos, landed, deferredTo } = message;
      const announced = state.child ? state : handoffArrived(state, { repos, landed, ...(deferredTo ? { deferredTo } : {}) });
      return foldRun(announced, message);
    }
    // What Merge all did, folded the way the Session says it: a merge that
    // leaves the run going keeps the marks (ADR-0020), and only `run_closed`
    // takes them.
    case 'isolation_merge':
      return withoutHandoffOverlay(foldRun(announceMerge(state, message.result, message.trigger !== undefined), message));
    case 'run_closed':
      return withoutHandoffOverlay(foldRun(state, message));
    case 'execution_complete':
    case 'execution_stopped':
      return { ...foldRun(heard, message), status: 'idle' };
    // An edit from another surface or the supervisor: the plan itself is not
    // re-read, so the patch is all there is to show it by.
    case 'task_updated':
    case 'review_needed':
    case 'review_approved':
      return foldRun(heard, message);
  }
}

/** A plan onto the pane, whether or not it ends a planner turn. */
function showPlan(state: TuiState, plan: unknown): TuiState {
  // The plan folds into the run view, which keeps every status-only field
  // the stream last reported — a checkpoint, continuable, a merge gate. A
  // saved plan's isolation record is read on top, since a load had no live
  // stream to tell it; a planner reply carries none and leaves it as it was.
  const folded = foldRun(state, planSnapshot(plan));
  const { tasks } = folded;
  // A plan refresh can supersede the task whose prompt is open; the editor
  // survives only while its task does. The cursor is clamped against the
  // visible rows afterwards, so an expanded parent's subtasks count.
  // `findTask` walks subtasks too — the expanded id is a subtask's as often
  // as a top-level task's.
  const expandedTaskId =
    state.expandedTaskId && (findTask(tasks, state.expandedTaskId) || state.childTree.some(({ sessionId }) => sessionId === state.expandedTaskId)) ? state.expandedTaskId : null;
  const next: TuiState = {
    ...folded,
    plannerResend: plannerResendOf(plan),
    decisionRecord: recordOf(plan),
    plannerPause: plannerPauseOf(plan),
    expandedTaskId,
    taskEditor: expandedTaskId !== null ? state.taskEditor : null,
  };
  const kept = keepCursor(state, next);
  return settlePlan({
    ...kept,
    selectedTask: clampSelection(kept.selectedTask, planRows(kept).length),
    focus: tasks.length === 0 ? 'chat' : state.focus,
  });
}

/** The record rides every plan broadcast and is left off an empty one, so a plan without it has none. */
function recordOf(plan: unknown): DecisionRecordEntry[] {
  const saved = (plan as { decisionRecord?: unknown } | null | undefined)?.decisionRecord;
  return Array.isArray(saved) ? (saved as DecisionRecordEntry[]) : [];
}

/** What the plan says waits on the planner's usage limit; a hold with no time goes with the next message, so there is nothing to show. */
function plannerResendOf(plan: unknown): TuiState['plannerResend'] {
  const saved = (plan as { plannerResend?: { runner?: unknown; at?: unknown } } | null | undefined)?.plannerResend;
  if (typeof saved?.at !== 'string') return null;
  return { ...(typeof saved.runner === 'string' ? { runner: saved.runner } : {}), at: saved.at };
}

/** What the plan says of a planner paused on its context: why is in the transcript, so only the model is kept. */
function plannerPauseOf(plan: unknown): TuiState['plannerPause'] {
  const saved = (plan as { plannerContextPause?: { model?: unknown } } | null | undefined)?.plannerContextPause;
  return saved ? { model: typeof saved.model === 'string' ? saved.model : 'the planner model' } : null;
}

/**
 * The turn the gate holds open, drawn as far as it has gone: what the
 * conversation has shown since it started, onto the transcript as
 * `beforeOpenTurn` cut it, folded as each frame was when it streamed. A record
 * of another turn, or none (an older daemon), leaves the turn bare.
 */
function replayTurn(state: TuiState, replay: PlannerTurnReplay | undefined): TuiState {
  if (!replay || replay.turnId !== state.turnGate.open) return state;
  return replay.frames.reduce<TuiState>((next, frame) => hear(next, frame), state);
}

/** A child plan as the daemon holds it: the chat is the plan's own transcript, since a child's stream starts with the socket. */
function childRead(state: TuiState, view: ChildPlanView): TuiState {
  const { plan } = view;
  const back = state.child?.lost;
  const turn = view.plannerTurnId && view.plannerTurn?.turnId === view.plannerTurnId ? view.plannerTurn : undefined;
  // Up to where the open turn's replay draws on from (ADR-0017 R1).
  const drawn = plan ? beforeOpenTurn(plan, turn) : plan;
  const read: TuiState = {
    ...readLanded(state, view),
    conversation: fromTranscript(drawn?.conversationHistory, drawn?.researchLog, drawn?.plannerUsage, drawn?.pendingTurns),
    planner: view.plannerTurnId ? 'joined' : 'idle',
    turnGate: view.plannerTurnId ? { open: view.plannerTurnId, stopped: null } : NO_TURN,
  };
  const replayed = replayTurn(read, turn);
  // Folded, not replaced: a read has no status-only fields, and the question a task waits on is one.
  const run = plan ? showPlan(replayed, plan) : withRun(replayed, view.run);
  const status = { ...run, status: runStatus(run, run.tasks) };
  const shown = view.plannerCompaction ? adoptCompaction(status, view.plannerCompaction) : status;
  // A plan under way has what needs an eye at its top.
  const placed = !state.child?.reading ? shown : planView(shown).grouped ? settlePlan({ ...shown, selectedTask: firstRow(shown), cursorLost: false, heldTask: null, planUsed: true, planScroll: 0 }) : settlePlan({ ...shown, selectedTask: firstToSee(shown), planScroll: PAST_THE_END });
  return back ? say(placed, 'system', 'Reconnected to this plan.') : placed;
}

const NOT_RUNNING_BELOW = 'This task is not running, and only its subplanner can go on with it: esc twice, then ask its subplanner.';

/** Settled from below, the pane comes up only as far as its row, which leaves what follows it in view. */
const PAST_THE_END = Number.MAX_SAFE_INTEGER;

const NEEDS_EYES = new Set(['awaiting_user', 'failed']);

/** The row a plan just opened starts on: the first task that runs, waits or failed, a subtask's by its parent. */
function firstToSee(state: TuiState): number {
  const shows = (task: TaskView): boolean => isTaskRunning(task) || NEEDS_EYES.has(task.status) || (task.subtasks ?? []).some(shows);
  return Math.max(0, planRows(state).findIndex((row) => row.kind === 'task' && shows(row.task)));
}

function runStatus(state: TuiState, tasks: TaskView[]): RunStatus {
  // The run's own authoritative word first: an admitted start that has not
  // claimed is "starting", never "executing", and a claimed one is running
  // even if the first status tick has not caught up yet.
  const activity = state.run.activity;
  if (activity?.starting) return 'starting';
  if (activity?.running) return 'executing';
  if (tasks.some(isTaskRunning)) return 'executing';
  // A task waiting on the user is not executing, but the run is not over
  // either — the indicator says it waits rather than going idle. A run paused
  // at a merge gate waits on the user the same way.
  if (tasks.some((t) => t.status === 'awaiting_user') || state.runMerge?.paused) return 'executing';
  return 'idle';
}

/** What a key may clear. An ended plan draws no composer, so what it holds is not cleared unseen: leaving takes it up. */
const draftOnScreen = (state: TuiState): boolean => !!state.editor.text && !viewOnly(state);

function quitChecked(state: TuiState, live: boolean): Step {
  if (!live) return exit({ ...state, keepRunOnExit: false });
  // A request that arrived while the daemon was asked waits on an answer: its card stays.
  if (state.overlay?.kind === 'approval') return step(state);
  if (state.quitAsks === 'stop') {
    return step({
      ...state,
      overlay: {
        kind: 'confirm',
        title: 'Quit during a run',
        message: 'Quitting stops the run. Open this plan again and /resume-run picks up what was cut off.',
        action: { kind: 'quit', keepRun: false },
        choice: { index: 0, options: [{ label: 'Stay', confirms: false }, { label: 'Stop the run', confirms: true }] },
      },
    });
  }
  return step({
    ...state,
    overlay: {
      kind: 'confirm',
      title: 'Quit during a run',
      message: 'Keep running in the background, or stop the run?',
      action: { kind: 'quit', keepRun: true },
      choice: {
        index: 0,
        options: [
          { label: 'Keep running in the background', confirms: true },
          { label: 'Stop the run', confirms: true, action: { kind: 'quit', keepRun: false } },
        ],
      },
    },
  });
}

/** Ctrl-C backs out one layer at a time; it only quits when there is nothing to back out of. */
function interrupt(state: TuiState): Step {
  if (state.overlay) return step({ ...state, overlay: null });
  if (draftOnScreen(state)) return step({ ...state, editor: { ...state.editor, text: '', cursor: 0 } });
  // Held messages are this plan's alone: leaving would drop them unseen, so they come out into the composer first.
  if (state.child && state.queuedPrompts.length > 0 && !viewOnly(state)) return step(queueToEditor(state));
  if (state.child) return leaveChild(state);
  return requestQuit(state);
}

/**
 * Key routing, outermost first: global quit keys, then whatever overlay is
 * open, then the focused pane. Only the chat pane feeds the line editor, so
 * plan-pane shortcuts and picker filters never leak into the prompt.
 */
function handleKey(state: TuiState, key: Key): Step {
  // Any key that is not the Esc being asked about disarms a standing stop. The
  // arm is dropped and the key goes on to whatever it normally does — a press
  // that arrives after the arm must not be swallowed by the arming itself.
  if (state.stopArmed && key.name !== 'escape') state = disarmStop(state);
  // A notice answers the key that was refused: the next key that is not a
  // scroll dismisses it, so the view's key hints come back.
  if (state.taskView?.notice && !isScrollKey(key)) state = clearNotice(state);
  if (key.name === 'ctrl-c') return interrupt(state);
  if (key.name === 'ctrl-d' && !state.editor.text && !state.overlay) return requestQuit(state);
  if (key.name === 'ctrl-l') return step({ ...state, conversation: wiped(state.conversation), scroll: 0 });
  // A chat-pane switch: the plan pane's rows are never truncated, so there is
  // nothing there to expand. It is open mid-turn on purpose — reading the
  // stream in full as it lands is where full detail matters most.
  if (key.name === 'ctrl-o' && state.focus === 'chat' && !state.overlay) return toggleDetailHeld(state);

  // ESC backs out of whichever side the TAB selection is on. While the plan
  // pane has something of its own open, Esc collapses that first and the task
  // view is left as it was; otherwise a task-chat Esc takes back the newest
  // queued message, then clears the draft, then closes the view onto the plan
  // with the cursor on that task. An open overlay still owns Esc ahead of
  // both, so /help closes before either.
  if (key.name === 'escape' && state.taskView && !state.overlay && !planPaneOpen(state)) {
    const taken = takeBackNewest(state);
    if (taken) return taken;
    if (draftOnScreen(state)) return step({ ...state, editor: { ...state.editor, text: '', cursor: 0 } });
    return step(returnToPlan(state, state.taskView.taskId));
  }

  // Esc during a planner turn is the turn queue's (take back a prompt, arm a
  // stop, commit it); every other Esc belongs to the overlay or pane below.
  if (key.name === 'escape' && !state.child) {
    const stopped = plannerEscape(state);
    if (stopped) return stopped;
  }
  if (state.overlay) return handleOverlayKey(state, state.overlay, key);
  const moved = confirmMoved(state, key);
  if (moved) return moved;
  // Below the root, Esc is the way back up from either pane: a held message
  // and then a draft go first, as queued ones do in a task view, and an open
  // row stays the pane's own.
  if (key.name === 'escape' && state.child && !planPaneOpen(state)) {
    const taken = takeBackHeld(state);
    if (taken) return step(taken);
    return draftOnScreen(state) ? step({ ...state, editor: { ...state.editor, text: '', cursor: 0 } }) : leaveChild(state);
  }
  // Above the focus split, because a wheel notch is aimed, not focused. A drag
  // is aimed too, and for the same reason it never reaches the line editor or
  // the plan pane's letter shortcuts below.
  if (isWheel(key)) return scrollPointed(state, key);
  if (isMouseSelect(key)) return handleMouseSelect(state, key);
  if (key.name === 'wheelignored') return step(state);
  if (key.name === 'tab' && state.focus === 'chat') {
    const token = activeToken(state.editor.text, state.editor.cursor);
    const matches = token ? composerCompletions(token, state.taskView ? taskLogCommands(state.taskView.view) : null, listingContext(state)) : [];
    if (token && matches.length > 0) {
      const { text: full } = state.editor;
      const completed = `/${matches[0]} `;
      const text = full.slice(0, token.start) + completed + full.slice(token.end);
      return step({ ...state, editor: { ...state.editor, text, cursor: token.start + completed.length } });
    }
    // A task view's slash namespace is its runner's, so only the planner chat completes arguments.
    const arg = state.taskView ? null : argCompletions(state.editor.text, state.editor.cursor, argContext(state));
    if (arg) {
      const { text: full, cursor } = state.editor;
      const completed = `${arg.values[0]}${/\s/.test(full[cursor] ?? '') ? '' : ' '}`;
      const text = full.slice(0, arg.start) + completed + full.slice(cursor);
      return step({ ...state, editor: { ...state.editor, text, cursor: arg.start + completed.length } });
    }
  }
  if (key.name === 'tab') {
    // The pane is hidden while the plan is empty, so there is nothing to focus.
    if (state.focus === 'chat' && state.tasks.length === 0) return step(nextExample(state));
    return step(settlePanes({ ...state, focus: state.focus === 'chat' ? 'plan' : 'chat' }));
  }
  const inChild = childKey(state, key);
  if (inChild) return inChild;
  if (state.focus === 'plan') return handlePlanKey(state, key);

  // The task view's own keys (attempts, queued messages, interrupt) sit ahead
  // of the editor; anything they decline still types into the composer.
  if (state.taskView) {
    const handled = handleTaskViewKey(state, key);
    if (handled) return handled;
    // A script's log is read-only output (ADR-0035): attempts and scrolling
    // still read it, but nothing types, sends, interrupts or answers there.
    if (scriptTaskView(state)) {
      const scroll = scrollDelta(key, state, 'chat');
      return scroll !== null ? scrollChat(state, scroll) : step(state);
    }
  }

  const pasted = pasteFiles(state, key) ?? dropNewestFile(state, key);
  if (pasted) return pasted;
  if (key.name === 'enter' && state.lastGoal && lastGoalOffered(state)) {
    return step({ ...state, openingLast: true }, [{ type: 'loadSession', sessionId: state.lastGoal.sessionId }]);
  }
  if (key.name === 'enter') return submit(state);
  // At the end of an empty line → moves nothing, so it takes what is offered there, as a shell's own suggestion.
  const goal = key.name === 'right' ? offeredGoal(state) : undefined;
  if (goal) return step({ ...state, editor: { ...state.editor, text: goal, cursor: goal.length, historyIndex: state.editor.history.length, draft: '' } });
  // Esc takes back only this terminal's queued messages, so another client's have a key of their own, a task chat's.
  if (key.name === 'ctrl-r' && !state.child && !state.taskView) {
    const removed = unqueueNewest(state);
    if (removed) return removed;
  }
  // Send now in the planner chat (ADR-0023, F5): mid-turn it interrupts the
  // turn and sends every queued prompt and the composer text, glued, next; with
  // no turn in flight it is the plain send enter is. A TUI command in the
  // composer is not a message to send, so it runs as it does on enter.
  if (key.name === 'ctrl-s') {
    // A subplanner's turn has no interrupt, so this sends what is held now and
    // its turn reads it next; with nothing held or running it is enter.
    if (state.child) {
      const plain = builtInCommand(state.editor.text) || (state.queuedPrompts.length === 0 && !plannerInFlight(state));
      return plain ? submit(state) : sendAllToChild(state);
    }
    const behind = plannerInFlight(state) || state.turnGate.open !== null || state.sharedQueue.length > 0;
    return behind && !builtInCommand(state.editor.text) ? forceSendPlanner(state) : submit(state);
  }
  // The files on the composer are part of the draft it clears.
  if (key.name === 'escape') return step({ ...state, editor: { ...state.editor, text: '', cursor: 0 }, ...(state.taskView || state.child ? {} : { composerFiles: [] }) });
  // Page keys and the wheel scroll the transcript. Up/down always go to the
  // editor: single-line drafts get history recall, multi-line drafts get cursor
  // movement between wrapped lines.
  const scroll = scrollDelta(key, state, 'chat');
  if (scroll !== null) return scrollChat(state, scroll);

  const multilineEditor = state.editor.text.includes('\n');
  // Keys only reach the editor while it has focus, which is exactly when the
  // renderer reserves the caret column.
  const room = chatEditorRoomFor(state, true);
  return step({ ...state, editor: applyKey(state.editor, key, multilineEditor ? room : undefined) });
}

/**
 * Only a built-in is dispatched by the TUI. In planner chat a skill-backed or
 * unregistered /name goes to the planner like any other message, literal
 * /name and all, so the daemon's own skill resolution (see
 * resolveSkillInvocation) loads Ordewell's skill before a coding-agent
 * planner ever sees the token and tries to resolve it itself.
 */
function builtInCommand(text: string): ParsedCommand | null {
  const command = parseSlash(text);
  const known = command && findCommand(command.name);
  return command && known && known.source !== 'skill' ? command : null;
}

/** What to say when words follow a command whose usage takes none; null when it may run. `/quit` quits anyway, `/accounts` refuses with its own words, and `/settings subplanners` is what the note on subplanners says to type. */
function extraWordsRefusal({ name, args }: ParsedCommand): string | null {
  const command = canonicalCommandName(name);
  const usage = findCommand(command)?.usage;
  if (args.length === 0 || !usage || usage.includes(' ') || command === 'quit' || command === 'accounts') return null;
  if (command === 'settings' && args.length === 1 && args[0] === 'subplanners') return null;
  if (command === 'stop') return 'Usage: /stop. To stop one task, use /cancel <id>.';
  if (command === 'new') return 'Usage: /new. Type your goal after it.';
  return `Usage: /${command}`;
}

/** Tab on the start screen: the next example goal in the composer, over nothing the user typed. */
function nextExample(state: TuiState): TuiState {
  const goals = startExamples(state);
  if (goals.length === 0 || draftStarted(state)) return state;
  const text = goals[(goals.indexOf(state.editor.text) + 1) % goals.length];
  return { ...state, editor: { ...state.editor, text, cursor: text.length, historyIndex: state.editor.history.length, draft: '' } };
}

function submit(state: TuiState): Step {
  const text = state.editor.text.trim();
  // Files alone are a message only on the planner composer, the one that sends them.
  const files = state.taskView || state.child ? [] : state.composerFiles;
  if (!text && files.length === 0) return step(state);

  const cleared: TuiState = { ...state, editor: commit(state.editor) };

  // The task view's composer talks to the runner, not the planner: the daemon
  // queues the message (or delivers it to a waiting task) and the log shows it.
  // A finished task has no turn to message; its composer continues it instead.
  // Its slash namespace is the runner's alone (#66), ahead of Ordewell's.
  if (state.taskView) {
    if (!state.sessionId) return step(state);
    const taskId = state.taskView.taskId;
    const task = findTask(state.tasks, taskId);
    if (state.taskView.overtaken) {
      const notice = waitingCheckpoint(task) ? 'Not sent: the task asks this only since you began to write. Read it, then enter answers it.' : 'Not sent: the task no longer asks what you were answering. enter sends your words as a message.';
      return step({ ...state, taskView: { ...state.taskView, overtaken: undefined, notice } });
    }
    const command = parseRunnerCommand(text);
    const offered = taskLogCommands(state.taskView.view);
    if (command && offered.length > 0 && !runnerCommandFor(offered, command.name)) {
      const notice = `/${command.name} is not a command ${task?.assignedRunner ?? 'the runner'} offers this task: type / to see them.`;
      return step({ ...cleared, taskView: { ...state.taskView, notice } });
    }
    if (state.taskView.notice) cleared.taskView = { ...state.taskView, notice: undefined };
    // Neither has a route below the root, so the draft stays. A task paused on a usage limit goes on with a plain message.
    if (state.child && !waitingCheckpoint(task)) {
      if (command && offered.length > 0) return step(reportError(state, 'A runner\'s own commands have no route below the root: send plain words.'));
      return taskUnderWay(task) ? step(cleared, [{ type: 'sendTaskMessage', sessionId: state.sessionId, taskId, text }]) : step(reportError(state, NOT_RUNNING_BELOW));
    }
    // At a checkpoint a plain message is refused by the daemon, so enter is the
    // answer: the text reaches the runner as the person's own words, neither a
    // yes nor a no, and it goes on in the same session following it. A tool request ahead of it is
    // answered first, and the draft stays for after.
    if (!command && waitingCheckpoint(task) && !task?.atLimit) {
      if (waitingApproval(state.taskView)) {
        return step(say(state, 'system', 'A tool request is waiting ahead of the checkpoint: answer it first (ctrl-y to allow, ctrl-g to deny), then enter replies to the checkpoint.'));
      }
      return answerCheckpoint(cleared, state.sessionId, taskId, 'reply', text);
    }
    // A resumed runner reads a command that opens its first turn as it would any.
    if (continuesTask(task)) return continueTaskStep(cleared, state.sessionId, taskId, text);
    if (command && offered.length > 0) return step(cleared, [{ type: 'invokeTaskCommand', sessionId: state.sessionId, taskId, ...command }]);
    return step(cleared, [{ type: 'sendTaskMessage', sessionId: state.sessionId, taskId, text }]);
  }

  const builtIn = builtInCommand(text);
  if (builtIn) {
    const refusal = extraWordsRefusal(builtIn);
    return refusal ? fail(cleared, refusal) : commandInChild(cleared, builtIn.name) ?? runCommand(cleared, builtIn);
  }
  if (state.child) return speakToChild(state, cleared, text);

  // Files given back past the cap on a message stay, draft and all, until enough are removed.
  const tooMany = overCap(files);
  if (tooMany) return step(reportError(state, tooMany));

  // Behind a turn the daemon is running, the prompt waits in the daemon's
  // queue, where every client sees it (ADR-0084 M8).
  const sent: TuiState = { ...cleared, composerFiles: [] };
  const carried = files.length > 0 ? { files } : {};
  if (state.turnGate.open !== null && state.sessionId) {
    return step(sent, [{ type: 'queuePrompt', sessionId: state.sessionId, message: text, ...carried }]);
  }
  // A prompt while a turn of this surface's is on its way is held, not sent:
  // the transcript would otherwise show a message the daemon has not even
  // received yet, and the first turn's registration race turns a second prompt
  // into a 404. It joins the queue once the turn is seen.
  if (plannerInFlight(state)) {
    // The hold is text glued into one message: files wait on the composer, draft and all, for a send that takes them.
    if (files.length > 0) return step(reportError(state, 'Files go with a message the planner can take now: press enter once its turn shows, or ctrl-s to send now.'));
    return step({ ...cleared, queuedPrompts: holdPrompt(state.queuedPrompts, text) });
  }

  if (state.openingLast) return step(reportError(state, STILL_OPENING));

  // A plan opens on a goal, which files alone are not: they stay on the composer for one.
  if (!state.sessionId && !text) return step(reportError(state, 'A plan opens with a goal: type what to do with these files, then press enter.'));

  const spoken = sayPrompt(sent, text, files);
  const effect: Effect = state.sessionId
    ? { type: 'sendMessage', sessionId: state.sessionId, message: text, ...carried }
    : { type: 'startConversation', goal: text, ...carried };

  return step({ ...spoken, planner: 'planning', stopRequested: false, forceSendPending: null }, [effect]);
}

/** Close the task view onto the plan pane, the cursor on the task that was open. */
function returnToPlan(state: TuiState, taskId: string): TuiState {
  const closed: TuiState = { ...state, taskView: null, scroll: 0, focus: 'plan' };
  return cursorOn(closed, taskId);
}
