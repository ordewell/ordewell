import { EMPTY_HOLD, aheadOfDraft, holdPrompt, parseCount, resumeLabel, taskRowView, unsendAll, unsendLatest, type ChildPlanEntry, type ChildPlanView, type DaemonErrorCode, type RunTask } from '@ordewell/core';
import { sanitize, truncate } from '../ansi';
import type { Key } from '../keys';
import { commit } from '../editor';
import { andBelow, findTask, initialState, livePlansBelow, plannerInFlight, questionAbove, refFor, rootFrame, taskUnderWay, viewOnly, type ConfirmOption, type StopBelow, type TaskView, type TuiState } from '../state';
import { say } from '../transcript';
import { cursorOn, scrollChat, scrollDelta, settlePanes } from './pointer';
import { openInbox, waitsOnPerson } from './inbox';
import { showSubplanners, treeReads } from './planList';
import { keepCursor, selectedPlanRow, selectedTaskRow } from '../planView';
import { answerCheckpoint, openTaskView } from './taskView';
import { answerWords, reportError, stale, step, type Action, type Effect, type Step } from './shared';

/**
 * What every plan on screen has in common: the terminal, the daemon's catalogue
 * and the person's settings. Everything else on `TuiState` belongs to the plan
 * being viewed, so a new field is scoped to its plan until it is listed here.
 */
const SHARED_FIELDS = [
  'composerTipSeq', 'accountLimits', 'detailAll', 'runners', 'sessions', 'models', 'modesByRunner', 'taskSkills',
  'orchestratorModels', 'providerErrors', 'providerStale', 'runnerErrors', 'plannerErrors', 'orchestratorModel', 'plannerProvider', 'plannerEffort', 'plannerModels',
  'maxParallel', 'traces', 'configuredProviders', 'customEndpoint', 'allowlist', 'autonomous', 'runSettings', 'runSettingsKnown', 'settingsRead',
  'runSettingsRead', 'plannerKnown', 'runnersKnown', 'providersKnown', 'isolationPreview', 'isolationPreviewRead', 'lastGoal', 'lastGoalHeld',
  'versionCheckNotice', 'knownUpdate', 'mouseCapture', 'selection', 'workspace', 'overlay', 'overlaysBehind', 'pendingApprovals', 'toast', 'rows', 'cols',
  'exiting', 'remoteHost', 'reachedAs', 'quitAsks', 'delegationOffered', 'keepRunOnExit', 'spinnerFrame', 'now', 'childTree', 'treeRows',
] as const satisfies ReadonlyArray<keyof TuiState>;

type SharedState = Pick<TuiState, (typeof SHARED_FIELDS)[number]>;

const shared = (state: TuiState): SharedState => Object.fromEntries(SHARED_FIELDS.map((field) => [field, state[field]])) as unknown as SharedState;

const VIEW_ONLY = 'This plan has ended: it can be read, not spoken to. Esc goes back to the plan above it.';
const BELONGS_ABOVE = 'A subplanner owns its plan: tell it what to change, or change it from the plan above.';
const NO_ROUTE = 'That has no route to a plan below the root: go back with Esc and act from the plan above.';
const RAISE_ABOVE = 'A raise is the plan above this one to give: answer without it here.';
const QUESTION_MOVED = 'That question has moved on: reading the plan again.';
const WORDS_KEPT = 'Your words are kept: Esc takes them to the composer of the plan above.';
const GONE = 'That plan is no longer in this session.';
const COMMANDS_HERE = new Set(['help', 'decisions', 'stop', 'quit']);
/** Whose stream a plan's frame came down: the root, whichever plan is viewed. */
export const rootId = (state: TuiState): string => rootFrame(state).sessionId ?? '';

/** The plan a task's child is read from. A fresh retry leaves the old child listed as ended, so one task can have two. */
function chosen(children: readonly ChildPlanEntry[], parent: string, taskId: string): ChildPlanEntry | null {
  const rows = children.filter((child) => child.parent === parent && child.taskId === taskId);
  return rows.filter((child) => child.state !== 'ended').at(-1) ?? rows.at(-1) ?? null;
}

function openChild(state: TuiState, entry: ChildPlanEntry, aim?: NonNullable<TuiState['child']>['aim']): Step {
  return step(
    { ...initialState(), ...shared(state), sessionId: entry.sessionId, goal: entry.title, focus: 'chat', child: { entry, parent: state, reading: true, lost: false, ...(aim ? { aim } : {}) } },
    [{ type: 'followChild', rootId: rootId(state), childId: entry.sessionId }],
  );
}

/** The plans from the first level down to `sessionId`, or null where the tree does not lead there. */
function pathTo(state: TuiState, sessionId: string): ChildPlanEntry[] | null {
  const path: ChildPlanEntry[] = [];
  for (let at = sessionId; at !== state.sessionId;) {
    const entry = state.childTree.find((child) => child.sessionId === at);
    if (!entry || path.includes(entry)) return null;
    path.unshift(entry);
    at = entry.parent;
  }
  return path;
}

/**
 * Any plan below the root, opened from the root: every level on the way is
 * opened too, its cursor on the task that leads down, so Esc comes back up
 * through them; opened from its own row, that is where it comes back to.
 * `taskId` is the task of that plan to land on.
 */
export function openPlan(root: TuiState, sessionId: string, taskId?: string): Step {
  const path = pathTo(root, sessionId);
  if (!path) return step(root, [{ type: 'listChildren', rootId: rootId(root), open: { plan: sessionId, ...(taskId ? { taskId } : {}) } }]);
  const [first] = path;
  const on = selectedPlanRow(root);
  const fromItsRow = on?.kind === 'plan' && on.plan.sessionId === sessionId;
  const from: TuiState = { ...(first?.taskId && !fromItsRow ? cursorOn(root, first.taskId) : root), taskView: null, focus: 'plan' };
  return path.reduce<Step>((above, entry, i) => {
    const next = path[i + 1]?.taskId;
    const opened = openChild(above.state, entry, next ? { taskId: next } : taskId ? { taskId, open: true } : undefined);
    return { state: opened.state, effects: [...above.effects, ...opened.effects] };
  }, step(from));
}

/** A plan opened from elsewhere, once it is read: on the task it was opened for, with that task's log where it has one. */
export function aimed(state: TuiState, aim: NonNullable<TuiState['child']>['aim']): Step {
  if (!aim || !state.sessionId) return step(state);
  const at = { ...cursorOn(state, aim.taskId), focus: 'plan' as const };
  const task = findTask(state.tasks, aim.taskId);
  return aim.open && task && taskRowView(task).chatAvailable ? openTaskView(at, state.sessionId, task.id) : step(at);
}

/** Enter on a delegated task: the tree names its child, and only a tree that does not is asked. */
export function openDelegated(state: TuiState, sessionId: string, taskId: string): Step {
  const child = chosen(state.childTree, sessionId, taskId);
  return child ? openChild(state, child) : step(state, [{ type: 'listChildren', rootId: rootId(state), open: { parent: sessionId, taskId } }]);
}

/**
 * Back to the plan this one was opened from, as it was left and as its socket
 * has kept it since. An ended plan draws no composer, so the words it holds go
 * up with the person, to the first one that shows them.
 */
export function leaveChild(state: TuiState): Step {
  if (!state.child || !state.sessionId) return step(state);
  const above = keepCursor(state.child.parent, { ...state.child.parent, ...shared(state) });
  return step(settlePanes(viewOnly(state) ? givenBack(above, state.editor.text) : above), [{ type: 'closeChild', childId: state.sessionId }]);
}

/** Every frame's row comes from the same list; a child it leaves out keeps its row, since its socket says if it is gone. */
function withTree(state: TuiState, children: ChildPlanEntry[]): TuiState {
  if (!state.child) return keepCursor(state, { ...state, childTree: children });
  const entry = children.find((child) => child.sessionId === state.sessionId) ?? state.child.entry;
  return keepCursor(state, { ...state, childTree: children, child: { ...state.child, entry, parent: withTree(state.child.parent, children) } });
}

function childTreeArrived(state: TuiState, sessionId: string, children: ChildPlanEntry[]): TuiState {
  return rootId(state) === sessionId ? withTree(state, children) : state;
}

const same = (a: ChildPlanEntry, b: ChildPlanEntry): boolean => a.state === b.state && a.refused === b.refused && a.node === b.node && String(a.leftToPerson) === String(b.leftToPerson) && String(a.checkpoints) === String(b.checkpoints);

/** The tree as it is now: what is on screen of it is read again where it moved. */
export function treeMoved(state: TuiState, sessionId: string, children: ChildPlanEntry[]): Step {
  const next = childTreeArrived(state, sessionId, children);
  if (next === state) return step(state);
  const moved = state.child?.row && next.child && !same(state.child.entry, next.child.entry);
  return step(next, [...treeReads(next), ...(moved ? rowRead(next) : [])]);
}

const rowRead = (state: TuiState): Effect[] => (state.child ? [{ type: 'readPlanRow', rootId: rootId(state), childId: state.child.entry.sessionId, node: state.child.entry.node }] : []);

export function childrenListed(state: TuiState, action: Extract<Action, { type: 'childrenListed' }>): Step {
  const known = childTreeArrived(state, action.sessionId, action.children);
  const { open } = action;
  if (open && 'plan' in open) {
    if (known.child) return step(known);
    return pathTo(known, open.plan) ? openPlan(known, open.plan, open.taskId) : step(reportError(known, GONE));
  }
  if (!open || known.sessionId !== open.parent) return step(known);
  const child = chosen(action.children, open.parent, open.taskId);
  return child ? openChild(known, child) : openTaskView(known, open.parent, open.taskId);
}

/** A read of the child is not the first any more: what it replaces is shown, and the socket's frames go on top of it. */
export function readLanded(state: TuiState, view: ChildPlanView): TuiState {
  return state.child ? keepCursor(state, { ...state, goal: view.goal ?? state.goal, child: { ...state.child, entry: view.child, row: view.row ?? state.child.row, reading: false, lost: false } }) : state;
}

const heldAbove = (state: TuiState, sessionId: string): boolean => {
  for (let frame = state.child?.parent; frame; frame = frame.child?.parent) {
    if (frame.sessionId === sessionId) return true;
  }
  return false;
};

/** What changes the root under every plan on screen, whichever is viewed. */
const SWITCHES = new Set<Action['type']>(['sessionStarted', 'sessionLoaded', 'sessionCleared', 'sessionDeleted', 'sessionForked']);

/**
 * The plans below the viewed one's parent keep following while it is on screen:
 * what arrives for one of them is reduced on that plan, not dropped as stale,
 * so Esc lands on a plan that is current. `childFailed` stays here: it is the
 * answer to something the viewed plan's person just did.
 */
export function belongsAbove(state: TuiState, action: Action): boolean {
  if (!state.child) return false;
  // The stop is asked on the plan being read, so its keys, the wheel's too, are that plan's.
  if (action.type === 'key') return state.overlay !== null && !stopQuestion(state);
  if (SWITCHES.has(action.type)) return true;
  if (action.type === 'childTree' || action.type === 'childrenListed' || action.type === 'childFailed') return false;
  const { sessionId } = action as { sessionId?: unknown };
  return typeof sessionId === 'string' && sessionId !== state.sessionId && heldAbove(state, sessionId);
}

/** Runs a step on the plan above the viewed one. If that plan leaves the screen, so does this one. */
export function onParent(state: TuiState, act: (parent: TuiState) => Step, byKey = false): Step {
  if (!state.child || !state.sessionId) return step(state);
  const { parent } = state.child;
  const out = act({ ...parent, ...shared(state) });
  // A task's log the person opened up there is to be seen, not left under this plan.
  const opened = byKey && out.state.taskView !== null && out.state.taskView !== parent.taskView;
  if (out.state.sessionId !== parent.sessionId || opened) {
    // Another session is another conversation; a plan going from under the person leaves their words theirs.
    const words = rootId(out.state) === rootId(state) ? ownWords(state) : '';
    const left = words ? { ...carried(out.state, words), movedUnasked: true } : out.state;
    // Closed first: the plan opened instead can be this same one again.
    return { state: left, effects: [{ type: 'closeChild', childId: state.sessionId }, ...out.effects] };
  }
  return { state: keepCursor(state, { ...state, ...shared(out.state), child: { ...state.child, parent: out.state } }), effects: out.effects };
}

function rawQuestion(tasks: readonly RunTask[], taskId: string): string | undefined {
  for (const task of tasks) {
    const found = task.id === taskId ? task.checkpoint : rawQuestion(task.subtasks, taskId);
    if (found) return found;
  }
  return undefined;
}

/** `words`: what the person typed for an action refused here, which goes back to them with the `note`. */
type Routed = { effects: Effect[]; note?: string; words?: string };

/**
 * Where one effect of a child's frame goes. A child's id on a root route would
 * make the client adopt it as a session of its own, so nothing passes that is
 * not named here: an action this list does not know is refused, out loud.
 */
function routed(frame: TuiState, effect: Effect): Routed {
  const childId = frame.sessionId;
  if (!childId || !('sessionId' in effect) || effect.sessionId !== childId) return { effects: [effect] };
  const root = rootId(frame);
  switch (effect.type) {
    case 'sendMessage':
      return { effects: [{ type: 'messageChild', rootId: root, childId, text: effect.message }] };
    case 'openTaskLog':
    case 'loadTaskAttempt':
      return { effects: [{ ...effect, rootId: root }] };
    case 'sendTaskMessage':
      return { effects: [{ type: 'messageChildTask', rootId: root, childId, taskId: effect.taskId, text: effect.text }] };
    case 'answerTaskCheckpoint': {
      const words = answerWords(effect);
      if (effect.raiseTokens !== undefined) return { effects: [], note: RAISE_ABOVE, words };
      // The daemon compares it exactly, so it is the run's own word, not the row's cleaned one.
      const question = rawQuestion(frame.run.tasks, effect.taskId);
      if (!question) return { effects: [{ type: 'readChild', rootId: root, childId }], note: QUESTION_MOVED, words };
      const { taskId, answer, reason } = effect;
      return { effects: [{ type: 'answerChildCheckpoint', rootId: root, childId, taskId, answer, question, ...(reason ? { reason } : {}) }] };
    }
    case 'reconcileTurn':
      return { effects: [{ type: 'readChild', rootId: root, childId }] };
    case 'saveSettings':
    case 'loadScope':
    case 'refresh':
      return { effects: [{ ...effect, sessionId: root }] };
    default:
      return { effects: [], note: NO_ROUTE };
  }
}

/**
 * Routes by the frame that emitted the effects, which an open or a pop may just
 * have replaced. Only a key's refusal is spoken: the stream's own housekeeping
 * has no person waiting on it.
 */
export function routeChild(before: TuiState, action: Action, result: Step): Step {
  if (!before.child) return result;
  const routes = result.effects.map((effect) => routed(before, effect));
  return {
    state: action.type === 'key' ? routes.reduce((state, { note, words }) => (note ? refused(state, note, words) : state), result.state) : result.state,
    effects: [...routes.flatMap((route) => route.effects), ...(ownTasksMoved(before, result.state) ? rowRead(result.state) : [])],
  };
}

const statusesOf = (tasks: readonly RunTask[]): string => tasks.map((task) => `${task.status}${task.subtasks.length > 0 ? `(${statusesOf(task.subtasks)})` : ''}`).join();

/** The viewed plan's own tasks moved: its line names those it waits for, and its entry in the tree may stay as it was. */
function ownTasksMoved(before: TuiState, after: TuiState): boolean {
  if (!before.child?.row || !after.child || after.sessionId !== before.sessionId || after.run === before.run) return false;
  return statusesOf(after.run.tasks) !== statusesOf(before.run.tasks);
}

/**
 * The subplanner's question is its delegated task's, so it is answered on the
 * plan that holds that task: the root's route at depth one, a child's below,
 * where no raise exists to offer.
 */
function answerAbove(state: TuiState, answer: 'approve' | 'reject', reason: string, raiseTokens?: number): Step {
  const asked = questionAbove(state);
  if (!state.child || !asked) return step(state);
  const above = keepCursor(state.child.parent, { ...state.child.parent, ...shared(state) });
  const asking: Action = { type: 'key', key: { name: 'enter' } };
  const { effects } = answerCheckpoint(above, above.sessionId ?? '', asked.task.id, answer, reason, raiseTokens);
  // Routed as the plan that holds the task, and a refusal said on the plan the person is reading.
  return routeChild(above, asking, { effects: effects.map((effect) => (effect.type === 'answerTaskCheckpoint' ? { ...effect, below: true } : effect)), state });
}

const emptied = (state: TuiState): TuiState => ({ ...state, editor: { ...state.editor, text: '', cursor: 0 } });

/** ctrl-y and ctrl-g on the question above, spoken for as a task view's are. */
function answerKey(state: TuiState, key: Key): Step | null {
  const asked = questionAbove(state);
  if (state.taskView || !asked) return null;
  if (asked.task.atLimit && (key.name === 'ctrl-y' || key.name === 'ctrl-g')) return answerAbove(state, key.name === 'ctrl-y' ? 'approve' : 'reject', '');
  const draft = state.editor.text.trim();
  if (key.name === 'ctrl-g') return answerAbove(draft ? emptied(state) : state, 'reject', draft);
  if (key.name !== 'ctrl-y') return null;
  const raiseTokens = state.child?.parent.child ? undefined : parseCount(draft, 1) ?? undefined;
  return answerAbove(raiseTokens === undefined ? state : emptied(state), 'approve', '', raiseTokens);
}

const PLAN_LETTERS = new Set(['?', 'l', 'v']);
const NO_ROUTE_KEYS = new Set<Key['name']>(['ctrl-s', 'ctrl-x', 'ctrl-r', 'ctrl-t']);
const ATTEMPT_KEYS = new Set<Key['name']>(['alt-left', 'alt-right']);

/**
 * A key the viewed child takes differently from a root: its plan is read here,
 * not edited, an ended one takes nothing but reading, and a task's force and
 * interrupt keys have no route. Null lets the key on to what it does anywhere.
 */
export function childKey(state: TuiState, key: Key): Step | null {
  if (!state.child) return null;
  if (state.focus === 'plan') {
    if (key.name === 'char' && key.char === 'S') return askStopRun(state);
    if (key.name === 'char' && key.char === 'c') return stopTaskHere(state);
    return key.name === 'char' && !PLAN_LETTERS.has(key.char ?? '') ? step(reportError(state, BELONGS_ABOVE)) : null;
  }
  if (!viewOnly(state)) {
    if (state.taskView && NO_ROUTE_KEYS.has(key.name)) return step(reportError(state, NO_ROUTE));
    return answerKey(state, key);
  }
  if (state.taskView && ATTEMPT_KEYS.has(key.name)) return null;
  const scroll = scrollDelta(key, state, 'chat');
  if (scroll !== null) return scrollChat(state, scroll);
  return key.name === 'enter' || key.name === 'char' ? step(reportError(state, VIEW_ONLY)) : step(state);
}

/**
 * The composer of a viewed child: it answers the question above first, and
 * otherwise speaks to the subplanner. While the subplanner's turn runs the
 * words are held on screen, as the planner chat holds them, and go when that
 * turn ends (`drainQueue`); the daemon would queue them too, but out of sight
 * of the Esc that takes them back.
 */
export function speakToChild(state: TuiState, cleared: TuiState, text: string): Step {
  // Not at the person's token limit: words are none of its two answers, and this one would spend.
  const asked = questionAbove(state);
  if (asked && !asked.task.atLimit) return answerAbove(cleared, 'approve', text);
  if (plannerInFlight(state)) return step({ ...cleared, queuedPrompts: holdPrompt(state.queuedPrompts, text) });
  return sendToChild(cleared, text);
}

function sendToChild(state: TuiState, text: string): Step {
  if (!state.sessionId) return step(state);
  return step(say(state, 'user', text), [{ type: 'sendMessage', sessionId: state.sessionId, message: text }]);
}

/**
 * ctrl-s in a subplanner's chat: everything held goes now, one message in the
 * order typed with the composer's text last. No route interrupts a
 * subplanner's turn (ADR-0055), so a busy one reads it when that turn ends,
 * from the daemon's queue rather than this screen's.
 */
export function sendAllToChild(state: TuiState): Step {
  const typed = state.editor.text.trim();
  const held = unsendAll(state.queuedPrompts);
  const text = held ? aheadOfDraft(held.text, typed) : typed;
  if (!text) return step(state);
  return sendToChild({ ...state, editor: typed ? commit(state.editor) : state.editor, queuedPrompts: EMPTY_HOLD }, text);
}

/**
 * Esc in a subplanner's chat, ahead of the draft and the way back up: the
 * newest held message comes out, into the composer only when it is empty,
 * since heaping it on words being typed would leave two to untangle.
 */
export function takeBackHeld(state: TuiState): TuiState | null {
  const newest = unsendLatest(state.queuedPrompts);
  if (!newest) return null;
  const editor = state.editor.text.trim() ? state.editor : { ...state.editor, text: newest.text, cursor: newest.text.length };
  return { ...state, queuedPrompts: newest.rest, editor };
}

/** The widest a plan's title gets in a question, so a long one never pushes the answers off a small terminal. */
const ASKED_TITLE_COLS = 40;

/** A title as a question or a one-line answer names it. */
const named = (title: string, cols = ASKED_TITLE_COLS): string => `"${truncate(sanitize(title).replace(/\s+/g, ' ').trim(), cols)}"`;

const planNamed = ({ node, title }: ChildPlanEntry): string => `plan ${node.replace(/^root\//, '')} ${named(title)}`;

const KEEP: ConfirmOption = { label: 'Keep it running', confirms: false };

/**
 * A stop below the root ends work the person is not looking at, so it is asked
 * first, and starts on the answer that keeps the run: the same Enter that sent
 * `/stop` must not also say yes. A plan is stopped by the task it works for, in
 * the plan above, so one that has ended has nothing of its own to stop.
 */
function askStopRun(state: TuiState): Step {
  const { child } = state;
  const run: ConfirmOption = { label: 'Stop the whole run', confirms: true };
  const only = child && !viewOnly(state) && child.entry.taskId && child.parent.sessionId && state.sessionId
    ? { taskId: child.entry.taskId, planId: child.parent.sessionId, viewedId: state.sessionId, stops: state.sessionId, below: andBelow(livePlansBelow(state.childTree, state.sessionId)) }
    : null;
  if (!child || !only) return askStop(state, 'Stop the whole run?', `Every plan and task of the run stops, not only ${named(child?.entry.title ?? '')}.`, [KEEP, run]);
  const { below, ...task } = only;
  const room = Math.min(ASKED_TITLE_COLS, state.cols - 32);
  return askStop(state, 'Stop this plan, or the whole run?', `This plan only: its own tasks${below} stop, and the rest goes on. The whole run: every plan and task stops, not only ${named(child.entry.title)}.`, [
    KEEP,
    { label: `Stop this plan only${room < 8 ? '' : `: ${named(child.entry.title, room)}`}`, confirms: true, action: { kind: 'stop-below', rootId: rootId(state), ...task, done: `Stopped ${planNamed(child.entry)}${below}.` } },
    run,
  ]);
}

function askStop(state: TuiState, title: string, message: string, options: ConfirmOption[]): Step {
  return step({ ...state, overlay: { kind: 'confirm', title, message, action: { kind: 'stop-run', rootId: rootId(state) }, choice: { options, index: 0 } } });
}

/** `c` on a task of the viewed plan: it stops there, a delegated one once it is asked about. */
function stopTaskHere(state: TuiState): Step {
  const task = selectedTaskRow(state)?.task;
  if (!state.child || !state.sessionId || !task) return step(state);
  if (viewOnly(state)) return step(reportError(state, VIEW_ONLY));
  const ref = refFor(state, task);
  if (!taskUnderWay(task)) return step(reportError(state, `Task ${ref} is not running: there is nothing to stop.`));
  // Ending a scheduled resume is the root's to do, on the root's own tasks.
  if (resumeLabel(task)) return step(reportError(state, `Task ${ref} resumes by itself, and that cannot be called off here. Stopping this plan ends it: S.`));
  return askStopDelegated(state, task)
    ?? step(state, [{ type: 'stopTaskBelow', rootId: rootId(state), planId: state.sessionId, taskId: task.id, viewedId: state.sessionId, done: `Stopped task ${ref} ${named(task.title)} in ${planNamed(state.child.entry)}.` }]);
}

/**
 * The question before a delegated task stops, on whichever plan holds it: the
 * plans below it stop too, and none of them is on screen. Null where no plan
 * runs below it, which leaves an ordinary stop.
 */
export function askStopDelegated(state: TuiState, task: TaskView): Step | null {
  const plan = state.sessionId && task.type === 'delegated' ? chosen(state.childTree, state.sessionId, task.id) : null;
  if (!state.sessionId || !plan || plan.state === 'ended') return null;
  const below = andBelow(livePlansBelow(state.childTree, plan.sessionId));
  const here = state.child ? planNamed(state.child.entry) : '';
  const action: StopBelow = { rootId: rootId(state), planId: state.sessionId, taskId: task.id, viewedId: state.sessionId, stops: plan.sessionId, done: `Stopped ${planNamed(plan)}${below}${here ? `, in ${here}` : ''}.` };
  return askStop(state, `Stop ${named(task.title)}?`, `This task is a plan of its own: its own tasks${below} stop with it. The rest of ${here || 'the run'} goes on.`, [
    KEEP,
    { label: 'Stop it', confirms: true, action: { kind: 'stop-below', ...action } },
  ]);
}

/** The yes to a plan's stop, for the plan that was asked about: another may have taken its task while the question stood. */
export function stopAnswered(state: TuiState, { rootId: root, planId, taskId, viewedId, stops, done }: StopBelow): Step {
  if (stops) {
    const now = chosen(state.childTree, planId, taskId);
    if (!now || now.state === 'ended') return step(reportError(state, 'That plan has already ended: nothing was stopped.'));
    if (now.sessionId !== stops) return step(reportError(state, 'That plan is over and its task started over as another plan: nothing was stopped.'));
  }
  // The root's own command says what it did in the root's chat.
  return step(state, [viewedId === root ? { type: 'taskAction', sessionId: root, taskId, action: 'cancel' } : { type: 'stopTaskBelow', rootId: root, planId, taskId, viewedId, done }]);
}

/** Any question a stop below the root asks: the whole run's, a plan's own, or a delegated task's. */
const stopQuestion = ({ overlay }: TuiState) => (overlay?.kind === 'confirm' && (overlay.action.kind === 'stop-run' || overlay.action.kind === 'stop-below') ? { overlay, rootId: overlay.action.rootId } : null);

/**
 * The stop's question keeps the screen until it is answered: an Enter meant to
 * keep the run must not approve a command, or stash the user's changes, that
 * came up in its place. What did is shown next. It goes with its session.
 */
export function holdStopQuestion(before: TuiState, result: Step): Step {
  const asked = stopQuestion(before);
  if (!asked) return before.overlay && !result.state.overlay ? { ...result, state: showWaiting(result.state) } : result;
  const { state } = result;
  if (rootId(state) !== asked.rootId) return stopQuestion(state) ? { ...result, state: { ...state, overlay: null } } : result;
  if (state.overlay === asked.overlay || stopQuestion(state)) return result;
  if (state.overlay === null) {
    // A start held on uncommitted changes went with the run.
    const stopped = result.effects.some((effect) => effect.type === 'stopExecution');
    const kept = stopped ? state.overlaysBehind.filter((one) => !(one.kind === 'picker' && one.picker.action.kind === 'isolation-blocked')) : state.overlaysBehind;
    return { ...result, state: showWaiting({ ...state, overlaysBehind: kept }) };
  }
  if (state.overlay.kind === 'approval') {
    return { ...result, state: { ...state, overlay: asked.overlay, pendingApprovals: [...state.pendingApprovals, state.overlay.request] } };
  }
  return { ...result, state: { ...state, overlay: asked.overlay, overlaysBehind: [...state.overlaysBehind, state.overlay] } };
}

/** The next of what waits behind the question, once nothing is open: the planner blocks on an approval, so none may be left unseen. */
export function showWaiting(state: TuiState): TuiState {
  if (state.overlay !== null) return state;
  const [behind, ...overlaysBehind] = state.overlaysBehind;
  if (behind) return { ...state, overlay: behind, overlaysBehind };
  const [request, ...pendingApprovals] = state.pendingApprovals;
  return request ? { ...state, overlay: { kind: 'approval', request }, pendingApprovals } : state;
}

/** Enter on words that came along from a plan that went: they were written to that plan, so sending them here is asked for again. */
export function confirmMoved(state: TuiState, key: Key): Step | null {
  if (!state.movedUnasked || state.overlay || state.focus !== 'chat' || key.name !== 'enter') return null;
  const settled = { ...state, movedUnasked: false };
  return state.editor.text.trim() ? step(say(settled, 'system', 'These words were written to another plan. Enter again sends them to this one.')) : null;
}

/** The inbox opens on the root, whose it is; what it says instead of opening is said here. */
function sessionInbox(state: TuiState): Step {
  if (!waitsOnPerson(rootFrame(state))) return openInbox(state);
  const open = (at: TuiState): Step => (at.child ? onParent(at, open) : openInbox(at));
  return open(state);
}

/** Whether a built-in command means anything on a plan below the root. */
export function commandInChild(state: TuiState, name: string): Step | null {
  if (!state.child || !state.sessionId) return null;
  // Not `stopPlanning`: a subplanner's turn is not this surface's to cancel, and the run's stop reaches it.
  if (name === 'stop') return askStopRun(state);
  if (name === 'inbox') return sessionInbox(state);
  if (name === 'plans') return showSubplanners(state);
  return COMMANDS_HERE.has(name) ? null : step(reportError(state, `/${name} acts on a whole session: Esc goes back to the root to run it.`));
}

/** The daemon's word on a message, which the stream only says when the subplanner reads it. */
export function childMessaged(state: TuiState, status: 'woken' | 'queued'): TuiState {
  return status === 'queued' ? say(state, 'system', 'The subplanner is busy: it reads this after its current turn.') : state;
}

function givenBack(state: TuiState, text: string | undefined): TuiState {
  if (!text) return state;
  const draft = aheadOfDraft(text, state.editor.text);
  return { ...state, editor: { ...state.editor, text: draft, cursor: draft.length } };
}

/** Words the person did not leave behind, on a plan they were moved to. Where no composer shows them, they are told where they are. */
function carried(state: TuiState, text: string): TuiState {
  const back = givenBack(state, text);
  return text && viewOnly(back) ? reportError(back, WORDS_KEPT) : back;
}

/** A refusal, and the words it sends back. Where no composer shows them, the person is told where they are. */
function refused(state: TuiState, message: string, text: string | undefined): TuiState {
  const back = givenBack(state, text);
  return reportError(back, back.editor.text && viewOnly(back) ? `${message} ${WORDS_KEPT}` : message);
}

function endedRow(state: TuiState): TuiState {
  return state.child ? keepCursor(state, { ...state, child: { ...state.child, entry: { ...state.child.entry, state: 'ended' } } }) : state;
}

/** Never `executionLost`'s advice: a child is not loaded, its socket is what comes back. Any read under way went with it. */
export function childLost(state: TuiState): TuiState {
  if (!state.child || state.child.lost) return state;
  return say({ ...state, child: { ...state.child, reading: false, lost: true } }, 'system', 'Lost the connection to this plan; reconnecting.');
}

/** Leaves a plan the daemon no longer serves, saying so on the plan it lands on. A draft it held was not given up: `leaveChild` carries only an ended plan's. */
export function childGone(state: TuiState, message: string, text?: string): Step {
  const left = leaveChild(state);
  const landed = viewOnly(state) ? left.state : givenBack(left.state, ownWords(state));
  // Not back on the plan's keys: the person did not choose to be here, and `S` stops the run at once at the root.
  return { ...left, state: refused({ ...landed, focus: 'chat', taskView: null, movedUnasked: true }, message, text) };
}

/** What the person typed on this plan and has not sent: what it holds, in the order typed, then the draft. */
function ownWords(state: TuiState): string {
  const held = unsendAll(state.queuedPrompts);
  return held ? aheadOfDraft(held.text, state.editor.text) : state.editor.text;
}

/**
 * A child route's refusal. An answer on the plan above comes back here too,
 * with that plan's id, and is shown where it was given. The person's words
 * land wherever the person is now, whatever became of the plan they were for.
 */
export function childFailed(state: TuiState, action: { sessionId: string; message: string; code?: DaemonErrorCode; text?: string }): Step {
  const { sessionId, message, code, text } = action;
  // No child route reads a root, and its own stream says what moved on it.
  const reread = (childId: string): Effect[] => (code === 'checkpoint_not_waiting' && childId !== rootId(state) ? [{ type: 'readChild', rootId: rootId(state), childId }] : []);
  if (stale(state, sessionId)) return step(refused(state, message, text), heldAbove(state, sessionId) ? reread(sessionId) : []);
  if (code === 'child_not_found') return childGone(state, message, text);
  if (code === 'checkpoint_not_waiting') return step(refused(state, message, text), reread(sessionId));
  return step(refused(code === 'child_view_only' ? endedRow(state) : state, message, text));
}
