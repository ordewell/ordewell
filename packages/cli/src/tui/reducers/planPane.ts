import { manualOverrideConfirmation, manualOverrideStopFirst, markAction, overrideNeedsConfirmation, resumeLabel, taskRowActions, type OverrideDirection, type TaskStatus } from '@ordewell/core';
import { applyKey, emptyEditor, type EditorState } from '../editor';
import { taskEditorRoom } from '../geometry';
import { closeRow, cursorBy, keepCursor, selectedPlanRow, type PlanRow } from '../planView';
import { findTask, refFor, titledRefFor, type TaskView, type TuiState } from '../state';
import type { Key } from '../keys';
import { scrollDelta, scrollPlan, settlePlan } from './pointer';
import { askStopDelegated, openDelegated, openPlan } from './children';
import { chooseEscalation } from './inbox';
import { nextFilter, treeReads } from './planList';
import { openTaskView } from './taskView';
import {
  addTask, confirmForceStartPastGate, confirmRemoveTask, openTaskDepsPicker, openTaskEffortPicker, openTaskModePicker, openTaskModelPicker,
  openTaskRunnerPicker, openTaskSkillsPicker, toggleTaskOps,
} from './taskEdits';
import { fail, step, type Effect, type Step, type TaskAction } from './shared';

const PLAN_SHORTCUTS: Record<string, TaskAction> = {
  c: 'cancel',
  f: 'force-start',
  s: 'skip',
};

/** Task actions that spawn a runner, so the pane only learns their fate from the execution stream. */
const SPAWNS_RUNNER: TaskAction[] = ['force-start', 'retry', 'resume-now'];

/**
 * A spawn's progress reaches the TUI over the session's execution stream, and
 * nothing else opens one: without it a force-started task sat frozen on its
 * first spinner frame and never settled. A plan run already holds that stream,
 * so a second subscription would report the run finishing twice.
 */
export function taskActionEffect(state: TuiState, sessionId: string, taskId: string, action: TaskAction, confirmed?: { seen: TaskStatus }): Effect {
  const watch = SPAWNS_RUNNER.includes(action) && state.status !== 'executing';
  return {
    type: 'taskAction', sessionId, taskId, action,
    ...(watch ? { watch: true } : {}),
    ...(confirmed ? { confirmed } : {}),
  };
}

/**
 * Mark complete or Mark not done on `task`, asked first (ADR-0029). An AI or
 * script task's override is explained in the core's words and the daemon gets
 * the user's yes on the command; it is not asked at all while the run could
 * still advance the task — starting, running, scheduled, a queued force start
 * or a usage-limit hold — since the daemon would refuse it. A manual
 * task's is the user's own sign-off: asked on a shortcut, which is one
 * accidental key away, and sent as typed from a slash command. The status the
 * user was asked about travels with the yes, so a task that moved on while the
 * popup was open is refused rather than overridden.
 */
export function confirmMark(state: TuiState, task: TaskView, direction: OverrideDirection, shortcut: boolean): Step {
  const needsYes = overrideNeedsConfirmation(task);
  if (!state.sessionId) return fail(state, 'No active plan.');
  if (!needsYes && !shortcut) return step(state, [taskActionEffect(state, state.sessionId, task.id, direction)]);
  const activity = state.run.activity;
  if (needsYes && activity?.advancesOnItsOwn) {
    return fail(state, manualOverrideStopFirst(direction, `task ${titledRefFor(state, task)}`));
  }
  const label = `task ${titledRefFor(state, task)}`;
  const message = needsYes
    ? manualOverrideConfirmation(direction, label)
    : direction === 'complete'
      ? `Mark ${label} done? It is your own sign-off: what depends on it can start.`
      : `Mark ${label} not done? Your sign-off is taken back and it waits until you retry or start it.`;
  return step({
    ...state,
    overlay: {
      kind: 'confirm',
      title: direction === 'complete' ? `Mark ${titledRefFor(state, task)} complete?` : `Mark ${titledRefFor(state, task)} not done?`,
      message,
      action: { kind: 'mark-override', taskId: task.id, direction, seen: task.status as TaskStatus },
    },
  });
}

/**
 * The whole-plan start, shown as starting at once: the daemon opens the run
 * asynchronously, and until its first task claims there is nothing yet to call
 * executing. A second press while that is under way is the same start.
 */
export function startPlan(state: TuiState, sessionId: string): Step {
  if (state.status === 'starting') return step(state);
  // A run already under way takes Execute as its join: nothing is starting, so
  // the indicator stays executing and the call goes through as before.
  if (state.status === 'executing') return step(state, [{ type: 'execute', sessionId }]);
  return step({ ...state, status: 'starting' }, [{ type: 'execute', sessionId }]);
}

export function handlePlanKey(state: TuiState, key: Key): Step {
  if (state.planUsed) return planKey(state, key);
  const used = { ...state, planUsed: true };
  const out = planKey(used, key);
  return out.state === used ? { ...out, state } : out;
}

function planKey(state: TuiState, key: Key): Step {
  // While a task's prompt editor is open, every key edits its draft instead of
  // moving the list cursor — otherwise up/down would collapse it out from
  // under the caret. `findTask` walks subtasks too: the editor opens on a
  // subtask as often as a top-level task.
  const editingTask = state.expandedTaskId ? findTask(state.tasks, state.expandedTaskId) : undefined;
  if (editingTask && state.taskEditor) return handleTaskEditKey(state, editingTask, state.taskEditor, key);

  // The focused side backs out first: Escape collapses what the plan pane has
  // open — a parent's revealed subtask rows here, the prompt editor above —
  // before it means anything to the task chat or hands focus to it.
  if (key.name === 'escape') {
    if (state.expandedTaskId) return step(folded(state));
    return step({ ...state, focus: 'chat' });
  }
  // The cursor walks the visible rows, subtasks included, and an expanded
  // parent stays open so its rows do not vanish under the step. The viewport
  // only follows once the cursor would leave it.
  if (key.name === 'up') {
    return step(settlePlan(cursorBy(state, -1)));
  }
  if (key.name === 'down') {
    return step(settlePlan(cursorBy(state, 1)));
  }

  // pageup/pagedown only — a wheel notch is routed by the pointer well above
  // this, and never reaches the focused pane's handler.
  const scroll = scrollDelta(key, state, 'plan');
  if (scroll !== null) return scrollPlan(state, scroll, true);

  // Before the row guard: with no tasks there is no row, and this is the way in.
  if (key.name === 'char' && key.char === 'a') return addTask(state, '');
  // The footer names only the keys that fit the selected task; this lists them all.
  if (key.name === 'char' && key.char === '?') return step({ ...state, overlay: { kind: 'help', scroll: 0, sheet: 'keys' } });
  // `f` starts the task, so the filter is `v`: what to view.
  if (key.name === 'char' && key.char === 'v') return nextFilter(state);

  const row = selectedPlanRow(state);
  if (!row) return (state.sessionId && key.name === 'char' ? runKey(state, state.sessionId, key) : null) ?? step(state);
  if (row.kind !== 'task') return rowKey(state, row, key);
  const task = row.task;
  if (key.name === 'enter' && state.sessionId) {
    return task.type === 'delegated' ? openDelegated(state, state.sessionId, task.id) : openTaskView(state, state.sessionId, task.id);
  }
  // Enter goes down into a delegated task's plan, so the task's own log, where
  // it is continued or its budget raised, needs a key of its own.
  if (key.name === 'char' && key.char === 'l' && state.sessionId && task.type === 'delegated') return openTaskView(state, state.sessionId, task.id);
  if (key.name === 'right') {
    // A parent's first right arrow only reveals its subtask rows — jumping straight
    // to the editor would trap the cursor before it ever reaches them. Right
    // again on the still-selected parent, or on any row without subtasks,
    // opens the editor as before.
    // A subplanner's row reveals the ones inside it the same way, unless the
    // filter shows them all already.
    if (row.fold !== 'none' && state.expandedTaskId !== task.id && !(task.type === 'delegated' && row.fold === 'open')) return unfolded(state, task.id);
    // A script's body and a delegated task's goal are the planner's to write: the row opens to show it, and nothing in it edits.
    if (task.type === 'script' || task.type === 'delegated' || state.child) return step(opened(state, { expandedTaskId: task.id, taskDetail: true, taskEditor: null }));
    const text = task.prompt ?? task.description ?? task.title;
    return step(opened(state, { expandedTaskId: task.id, taskDetail: true, taskEditor: { ...emptyEditor(), text, cursor: text.length } }));
  }
  if (!state.sessionId || key.name !== 'char') return step(state);
  const ofRun = runKey(state, state.sessionId, key);
  if (ofRun) return ofRun;

  // A task paused on a usage limit has no runner to cancel; `c` cancels its resume instead.
  const shortcut = key.char === 'c' && resumeLabel(task) ? 'cancel-resume' : PLAN_SHORTCUTS[key.char ?? ''];
  if (key.char === 'r') {
    return taskRowActions(task).includes('resume-now') ? step(state, [taskActionEffect(state, state.sessionId, task.id, 'resume-now')]) : step(state);
  }
  // A mark is never one keystroke: it asks first, whatever the task (ADR-0029).
  if (key.char === 'm') return confirmMark(state, task, markAction(task), true);
  const action = shortcut;
  if (action === 'force-start' && task.mergeGate?.length) return confirmForceStartPastGate(state, task);
  const asked = action === 'cancel' ? askStopDelegated(state, task) : null;
  if (asked) return asked;
  if (action) {
    return step(state, [taskActionEffect(state, state.sessionId, task.id, action)]);
  }
  if (key.char === 'O') return toggleTaskOps(state, task, row.parent !== null);
  if (key.char === 'd') return confirmRemoveTask(state, task);
  // Adds a task, so it is asked for by name — and only where a conflict exists.
  if (key.char === 'x' && task.isolation?.state === 'conflict') {
    return step(state, [{ type: 'resolveConflict', sessionId: state.sessionId, taskId: task.id, ...(state.status === 'executing' ? {} : { watch: true as const }) }]);
  }
  if (key.char === 'R') return openTaskRunnerPicker(state, task);
  if (key.char === 'o') return openTaskModelPicker(state, task);
  if (key.char === 'e') return openTaskEffortPicker(state, task);
  if (key.char === 'M') return openTaskModePicker(state, task);
  if (key.char === 'D') return openTaskDepsPicker(state, task);
  if (key.char === 'K') return openTaskSkillsPicker(state, task);
  return step(state);
}

/** The keys that act on the whole plan, whatever row the cursor is on. */
function runKey(state: TuiState, sessionId: string, key: Key): Step | null {
  // `E` is the plan pane's equivalent of /run: it starts the whole plan, not
  // the selected task, hence the uppercase.
  if (key.char === 'E') return startPlan(state, sessionId);
  // The run's explicit stop, matching /stop and the uppercase of `E`.
  return key.char === 'S' ? step(state, [{ type: 'stopExecution', sessionId }]) : null;
}

/** One row open, which closes any other: the cursor stays on its own as the rows above it go. */
const opened = (state: TuiState, open: Pick<TuiState, 'expandedTaskId' | 'taskDetail' | 'taskEditor'>): TuiState => settlePlan(keepCursor(state, { ...state, ...open }));

/** The rows inside one, shown under it; what is read of the plans among them is asked for as they come up. */
function unfolded(state: TuiState, id: string): Step {
  const open = opened(state, { expandedTaskId: id, taskDetail: false, taskEditor: null });
  return step(open, treeReads(open));
}

const folded = (state: TuiState): TuiState => settlePlan(closeRow(state, { ...state, expandedTaskId: null, taskEditor: null }));

/** A key on a row that is no task's: it opens, and no task's shortcut means anything there. */
function rowKey(state: TuiState, row: Exclude<PlanRow, { kind: 'task' }>, key: Key): Step {
  const opens = key.name === 'enter';
  if (row.kind === 'fold' && (opens || key.name === 'right')) return step(settlePlan({ ...state, doneOpen: opens ? !row.open : true }));
  if (row.kind === 'plan') {
    if (opens) return openPlan(state, row.plan.sessionId);
    if (key.name === 'right') return row.fold === 'closed' ? unfolded(state, row.plan.sessionId) : step(state);
  }
  if (row.kind === 'wait' && opens) return chooseEscalation(state, row.wait.id);
  return (state.sessionId && key.name === 'char' ? runKey(state, state.sessionId, key) : null) ?? step(state);
}

/** Enter commits the prompt edit and collapses; escape discards it and collapses. */
function handleTaskEditKey(state: TuiState, task: TaskView, editor: EditorState, key: Key): Step {
  if (key.name === 'enter') return commitTaskEdit(state, task, editor);
  if (key.name === 'escape') return step(folded(state));
  // The page keys still scroll the pane rather than move through the text,
  // same as when nothing is expanded.
  const scroll = scrollDelta(key, state, 'plan');
  if (scroll !== null) return scrollPlan(state, scroll, true);
  return step(settlePlan({ ...state, taskEditor: applyKey(editor, key, taskEditorRoom(state)) }));
}

function commitTaskEdit(state: TuiState, task: TaskView, editor: EditorState): Step {
  const collapsed = folded(state);
  const prompt = editor.text.trim();
  const original = task.prompt ?? task.description ?? task.title;
  if (!prompt || prompt === original || !state.sessionId) return step(collapsed);
  return step(collapsed, [{
    type: 'updateTask',
    sessionId: state.sessionId,
    taskId: task.id,
    changes: { prompt },
    message: `Task ${refFor(state, task)} prompt updated.`,
  }]);
}

/**
 * Act is the one level that acts on the user's behalf, ops tasks included,
 * so choosing it says what it allows (ADR-0029).
 */
