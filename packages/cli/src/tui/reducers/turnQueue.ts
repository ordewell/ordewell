import { aheadOfDraft, EMPTY_HOLD, sendNowGivesBack, unsendAll, unsendLatest as unsendNewest, type DaemonErrorCode } from '@ordewell/core';
import { commit } from '../editor';
import { plannerInFlight, planPaneOpen, type TuiState } from '../state';
import { cutTurn, say, unsay } from '../transcript';
import { reportError, step, type Effect, type Step } from './shared';
import { filesBack, overCap } from './composerFiles';
import type { ComposerFile } from '../attachFiles';

/**
 * A planner turn ending is the moment the queued prompts go out. The actions
 * that end a turn (`planUpdated`'s settle branch, `failed`) funnel through
 * here: everything held is spoken and sent as one message, in the order typed,
 * and the status says planning again only when there was something to send.
 *
 * Nothing is drained when no turn was in flight — a failure during execution,
 * or a plan refresh running alongside a run, is not a settling turn.
 */
export function drainQueue(state: TuiState, settled: TuiState): Step {
  const held = unsendAll(state.queuedPrompts);
  // The arm aimed at the turn that just ended lapses with it — the next turn
  // starts unarmed, and its first Esc has to earn the stop again.
  const ended = disarmStop({ ...settled, stopRequested: false, forceSendPending: null });
  if (!held) return step(ended);
  const spoken = say(ended, 'user', held.text);
  const effect: Effect | null = state.sessionId
    ? { type: 'sendMessage', sessionId: state.sessionId, message: held.text }
    : null;
  return step(
    { ...spoken, queuedPrompts: held.rest, planner: 'planning' },
    effect ? [effect] : [],
  );
}

/**
 * A force send that never started its turn gives its message back to the
 * composer, above what was typed since: the queued prompts it carried come
 * back with it, as one draft, rather than resending on their own. Whether it
 * gives back is the rule every surface reads (`sendNowGivesBack`, ADR-0017 Q2):
 * a turn discarded with its session left keeps nothing to give back.
 */
export function restoreForced(state: TuiState, code: DaemonErrorCode | undefined): TuiState {
  const { forceSendPending: forced } = state;
  if (!forced) return state;
  if (!sendNowGivesBack(code)) return { ...state, forceSendPending: null };
  const text = aheadOfDraft(forced.text, state.editor.text);
  return filesBack({ ...state, forceSendPending: null, editor: { ...state.editor, text, cursor: text.length } }, forced.files);
}

/**
 * A message refused before any turn started (409 planner_not_ready) was never
 * sent: it leaves the pane and goes back to the composer, ahead of the prompts
 * held behind it and of what was typed since, so none of them is sent into
 * the same refusal and nothing has to be typed again (ADR-0017 Q2).
 */
export function giveBackUnsent(state: TuiState, text: string): TuiState {
  const held = queueToEditor(unsay(state, text));
  const draft = aheadOfDraft(text, held.editor.text);
  return { ...held, editor: { ...held.editor, text: draft, cursor: text.length } };
}

/** The arm lapsed — through the scheduled effect or a different key. */
export function disarmStop(state: TuiState): TuiState {
  return state.stopArmed ? { ...state, stopArmed: false } : state;
}

/** How long a first Esc holds the stop armed before it lapses. */
export const STOP_ARM_MS = 2000;

/**
 * Call off the turn. An approval prompt on screen goes with it, and so does
 * the queue behind it: the prompts the user held back belong to a turn that no
 * longer exists, so they return to the editor to edit and resend rather than
 * firing off after the stop.
 */
export function stopPlanning(state: TuiState, sessionId: string): Step {
  const dismissed = state.overlay?.kind === 'approval'
    ? { ...state, overlay: null, pendingApprovals: [] }
    : state;
  return step(queueToEditor(cutTurn({ ...dismissed, stopArmed: false, stopRequested: true, forceSendPending: null })), [{ type: 'cancelPlanning', sessionId }]);
}

/**
 * The prompts parked behind a dead turn go back where they were typed, in the
 * order they were queued, above any draft. `/stop` arrives with the editor
 * already cleared (the command consumed it); a session let go mid-turn may
 * find something typed since.
 */
export function queueToEditor(state: TuiState): TuiState {
  const all = unsendAll(state.queuedPrompts);
  if (!all) return state;
  const text = aheadOfDraft(all.text, state.editor.text);
  return { ...state, queuedPrompts: all.rest, editor: { ...state.editor, text, cursor: all.text.length } };
}

/**
 * Takes the newest queued prompt back while the planner keeps running. Into
 * an empty composer it comes back to edit, the editor rebuilt wholesale since
 * the takeback is not part of its history; beside a draft it is dropped, as
 * the draft is what the user is writing now and must not be rearranged.
 */
function unsendLatest(state: TuiState): Step {
  const latest = unsendNewest(state.queuedPrompts);
  if (!latest) return step(state);
  const dropped = { ...state, queuedPrompts: latest.rest, stopArmed: false };
  if (state.editor.text.trim()) return step(dropped);
  const { text } = latest;
  return step({
    ...dropped,
    editor: { ...state.editor, text, cursor: text.length, historyIndex: state.editor.history.length, draft: '' },
  });
}

/**
 * Send now in the planner chat (ADR-0023, F5): stop the planner turn in flight
 * and answer, in the turn that replaces it, every queued prompt in the order
 * typed and then the composer's text, glued into one message — the hold is
 * one thought the user had not finished sending, never a backlog to replay
 * out of order. Turn-scoped: the run's tasks are never touched. Only reached
 * while a turn is in flight; with none it is a plain send (see `submit`).
 */
export function forceSendPlanner(state: TuiState): Step {
  if (!state.sessionId) return step(state);
  const draft = state.editor.text.trim();
  const held = unsendAll(state.queuedPrompts);
  const text = held ? aheadOfDraft(held.text, draft) : draft;
  // The daemon glues what it queued ahead of this; a failure gives all of it back.
  const shared = state.sharedQueue.map((p) => p.text);
  const whole = [...shared, ...(text ? [text] : [])].join('\n');
  const files = state.composerFiles;
  if (!whole && files.length === 0) return step(say(state, 'system', 'Nothing to send now: type a message, or queue some with enter.'));
  const tooMany = overCap(files);
  if (tooMany) return step(reportError(state, tooMany));
  const editor = draft ? commit(state.editor) : state.editor;
  const carried = files.length > 0 ? { files } : {};
  // The daemon sends the queued messages' files itself; a refusal gives them back with their words.
  const taken = [...state.sharedQueue.flatMap((p) => p.files ?? []), ...files];
  const forced = { text: whole, ...(taken.length > 0 ? { files: taken } : {}) };
  return step({ ...state, editor, composerFiles: [], queuedPrompts: held?.rest ?? state.queuedPrompts, sharedQueue: [], stopRequested: false, forceSendPending: forced }, [
    { type: 'forceSendPlannerMessage', sessionId: state.sessionId, message: text, ...(shared.length > 0 ? { queued: true as const } : {}), ...carried },
  ]);
}

/** The message out of the daemon's queue, gone from the screen at once; what it said comes back with the answer. */
function unqueue(state: TuiState, id: string): Step {
  if (!state.sessionId) return step(state);
  return step({ ...state, sharedQueue: state.sharedQueue.filter((p) => p.id !== id), stopArmed: false }, [{ type: 'unqueuePrompt', sessionId: state.sessionId, id }]);
}

/** ctrl-r: the newest queued message, another client's included (ADR-0084 M8). */
export function unqueueNewest(state: TuiState): Step | null {
  const newest = state.sharedQueue[state.sharedQueue.length - 1];
  return newest ? unqueue(state, newest.id) : null;
}

/** Words a Stop or a failed send gives back go above what was typed since (ADR-0017 Q2). */
export function giveBackToEditor(state: TuiState, texts: readonly string[]): TuiState {
  if (texts.length === 0) return state;
  const text = aheadOfDraft(texts.join('\n'), state.editor.text);
  return { ...state, editor: { ...state.editor, text, cursor: text.length } };
}

/**
 * Refused words from a prompt editor or an inbox note, which are not the
 * composer's own. In another task's view the composer speaks to that task, so
 * there they only join its history.
 */
export function giveBackRefused(state: TuiState, text: string, taskId: string | undefined): TuiState {
  if (!state.taskView || state.taskView.taskId === taskId) return giveBackToEditor(state, [text]);
  const { history, historyIndex } = state.editor;
  const browsing = historyIndex < history.length;
  return { ...state, editor: { ...state.editor, history: [...history, text], historyIndex: browsing ? historyIndex : history.length + 1 } };
}

/** A message taken back one at a time refills an empty composer, its files with it, and is dropped beside a draft. */
export function takenBack(state: TuiState, text: string, files?: readonly ComposerFile[]): TuiState {
  return state.editor.text.trim() ? state : filesBack(giveBackToEditor(state, [text]), files);
}

/** What was held before the daemon's turn was seen joins the queue every client is shown. */
export function shareHeld(state: TuiState): Step {
  const { sessionId } = state;
  if (!sessionId || state.queuedPrompts.length === 0) return step(state);
  return step({ ...state, queuedPrompts: EMPTY_HOLD }, state.queuedPrompts.map(({ text }): Effect => ({ type: 'queuePrompt', sessionId, message: text })));
}

/**
 * Esc on an in-flight planner turn, in order of the user's intent:
 * 1. take back the newest queued prompt (the planner keeps running), one per press;
 * 2. arm a stop — a second Esc commits it, anything else disarms;
 * 3. commit the stop.
 *
 * Returns null when this is not one of those cases, so the key goes on to
 * whatever else owns it. An approval prompt is included: ESC there would
 * otherwise deny one tool call, which the planner answers by issuing the next
 * one. Every other overlay (help, pickers, confirm) keeps its own ESC, and so
 * does the plan pane while it has a task's prompt editor or revealed subtask
 * rows open — those are things the user opened and can close.
 */
export function plannerEscape(state: TuiState): Step | null {
  if (!state.sessionId
      || (state.overlay && state.overlay.kind !== 'approval')
      || planPaneOpen(state)) return null;
  const inFlight = plannerInFlight(state);
  if (inFlight && state.queuedPrompts.length > 0) return unsendLatest(state);
  // Only this client's: another's is never taken by a habit of pressing Esc (ADR-0084 M8). Its Stop leaves them too.
  const own = [...state.sharedQueue].reverse().find((p) => p.own);
  if (own) return unqueue(state, own.id);
  if (!inFlight) return null;
  if (state.stopArmed) return stopPlanning(state, state.sessionId);
  const arm = state.stopArmToken + 1;
  return step({ ...state, stopArmed: true, stopArmToken: arm }, [{ type: 'disarmStop', afterMs: STOP_ARM_MS, arm }]);
}
