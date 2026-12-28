import { DISCONNECT_NOTE, describeHolder } from '@ordewell/core';
import { endpointUrlProblem, isApiProvider, noModelListMessage, overrideNeedsConfirmation, runnerHasNoModelList } from '@ordewell/core';
import { bodyRows, explainScrollMax, helpScrollMax, recordScrollMax } from '../layout';
import { findTask, refFor, visibleItems, type PickerItem, type PickerState, type TuiState } from '../state';
import type { Key } from '../keys';
import { handleApprovalKey, scrollApproval } from './approvals';
import { endpointKeyPrompt, keyPrompt, newSession, pickRewindTarget, remoteGuide, saveCustom, updateRefusal, withIdlePlanner } from './commands';
import { chooseBlocked, confirmedHandoff, handleHandoffKey, type BlockedChoice } from '../handoff';
import { CONNECT_STEPS_ROW, DEFAULT_EFFORT, pickerItemsFor, SESSION_PICKERS } from './pickers';
import { WHEEL_NOTCH, isWheel, pageNotch, scrollPointed } from './pointer';
import { taskActionEffect } from './planPane';
import { assignTaskEffort, assignTaskSkills, assignTaskMode, assignTaskModel, assignTaskRunner } from './taskEdits';
import { say } from '../transcript';
import { clamp, digitRow, editText, exit, fail, step, type Step } from './shared';
import { answerSaveSettings } from './settings';
import { stopAnswered } from './children';
import { chooseAnswer, chooseEscalation, confirmedAnswer, noteEntered } from './inbox';
import { handleStepperKey } from './stepper';
import { accountHomePrompt, addAccount, chooseAccountAction, chooseAccountRow } from './accounts';

export function handleOverlayKey(state: TuiState, overlay: NonNullable<TuiState['overlay']>, key: Key): Step {
  if (overlay.kind === 'help' || overlay.kind === 'record') return handleSheetKey(state, overlay, key);
  if (overlay.kind === 'approval') {
    const scrolled = scrollApproval(state, overlay, key);
    if (scrolled) return scrolled;
  }
  // A sideways notch is not a keystroke, and every overlay below reads an
  // unhandled key as a cue to close or to hold still.
  if (key.name === 'wheelignored') return step(state);
  // Ahead of the wheel rule below: the diff is the one overlay with a list of
  // its own, so a notch scrolls it rather than the panes underneath.
  if (overlay.kind === 'handoff') return handleHandoffKey(state, overlay, key, bodyRows(state));
  // The pickers turn a notch into selection movement, which is what scrolls
  // their list. Everything else here floats over the panes with nothing of its
  // own to scroll, so the notch belongs to the pane underneath rather than in
  // the bin — an approval prompt used to freeze both panes solid.
  if (isWheel(key) && overlay.kind !== 'picker' && overlay.kind !== 'stepper') return scrollPointed(state, key);
  if (overlay.kind === 'approval') return handleApprovalKey(state, overlay, key);
  if (overlay.kind === 'confirm') return handleConfirmKey(state, overlay, key);
  if (overlay.kind === 'stepper') return handleStepperKey(state, overlay.stepper, key);
  // Cancelling is a choice here, not a dismissal: the run is parked in the
  // daemon until it hears one.
  if (key.name === 'escape' && overlay.kind === 'picker' && overlay.picker.action.kind === 'isolation-blocked') {
    return chooseBlocked(state, 'cancel');
  }
  // An open explanation is read, not answered: esc goes back to the choices it explains, and only the next esc closes them.
  if (overlay.kind === 'picker' && overlay.picker.explain?.open) return handleExplainKey(state, overlay.picker, key);
  if (key.name === 'escape') return step({ ...state, overlay: null });
  if (overlay.kind === 'prompt') return handlePromptKey(state, overlay, key);
  return handlePickerKey(state, overlay.picker, key);
}

function handleConfirmKey(
  state: TuiState,
  overlay: Extract<NonNullable<TuiState['overlay']>, { kind: 'confirm' }>,
  key: Key,
): Step {
  if (key.name === 'escape') {
    return overlay.action.kind === 'save-settings' ? answerSaveSettings(state, overlay.action, false) : step({ ...state, overlay: null });
  }
  const { choice } = overlay;
  if (!choice) return key.name === 'enter' ? runConfirm(state, overlay) : step(state);

  if (key.name === 'up' || key.name === 'down') {
    const index = clamp(choice.index + (key.name === 'down' ? 1 : -1), choice.options.length - 1);
    return step({ ...state, overlay: { ...overlay, choice: { ...choice, index } } });
  }
  // Options are numbered from 1 on screen, so the digit names the row.
  const chosen = key.name === 'enter' ? choice.index : key.name === 'char' ? Number(key.char) - 1 : -1;
  const option = choice.options[chosen];
  if (!option) return step(state);
  return option.confirms ? runConfirm(state, { ...overlay, action: option.action ?? overlay.action }) : step({ ...state, overlay: null });
}

function runConfirm(
  state: TuiState,
  overlay: Extract<NonNullable<TuiState['overlay']>, { kind: 'confirm' }>,
): Step {
  const closed = { ...state, overlay: null };
  if (overlay.action.kind === 'quit') return exit({ ...closed, keepRunOnExit: overlay.action.keepRun });
  if (overlay.action.kind === 'new-session') return newSession(closed);
  if (overlay.action.kind === 'update') {
    // Events keep arriving while the question is open, a run's start among them.
    const refusal = updateRefusal(state);
    return refusal ? fail(closed, refusal) : step(closed, [{ type: 'selfUpdate' }]);
  }
  if (overlay.action.kind === 'stop-run') return step(say(closed, 'system', 'Stopping the whole run.'), [{ type: 'stopExecution', sessionId: overlay.action.rootId }]);
  if (overlay.action.kind === 'stop-below') {
    return stopAnswered(closed, overlay.action);
  }
  if (overlay.action.kind === 'remove-task') {
    if (!state.sessionId) return step(closed);
    return step(closed, [{ type: 'removeTask', sessionId: state.sessionId, taskId: overlay.action.taskId }]);
  }
  if (overlay.action.kind === 'disconnect-machine') {
    const { sessionId, machine, name } = overlay.action;
    return step(closed, [{ type: 'disconnectMachine', sessionId, machine, name }]);
  }
  if (overlay.action.kind === 'delete-session') {
    const { sessionId, discardUnmerged } = overlay.action;
    return step(closed, [{ type: 'deleteSession', sessionId, ...(discardUnmerged ? { discardUnmerged } : {}) }]);
  }
  if (overlay.action.kind === 'remove-account') return step(closed, [{ type: 'removeAccount', runner: overlay.action.runnerId }]);
  if (overlay.action.kind === 'force-start-gated') {
    if (!state.sessionId) return step(closed);
    return step(closed, [taskActionEffect(closed, state.sessionId, overlay.action.taskId, 'force-start')]);
  }
  if (overlay.action.kind === 'mark-override') {
    const { taskId, direction, seen } = overlay.action;
    const task = state.sessionId ? findTask(state.tasks, taskId) : undefined;
    // The popup was open for a while: a task that left the plan is not marked by its id.
    if (!state.sessionId || !task) return fail(closed, 'That task is no longer in the plan: nothing was changed.');
    return step(closed, [taskActionEffect(closed, state.sessionId, taskId, direction, overrideNeedsConfirmation(task) ? { seen } : undefined)]);
  }
  if (overlay.action.kind === 'revert-task') {
    if (!state.sessionId) return step(closed);
    return step(closed, [{ type: 'revertTask', sessionId: state.sessionId, taskId: overlay.action.taskId, seen: overlay.action.seen }]);
  }
  if (overlay.action.kind === 'save-settings') return answerSaveSettings(state, overlay.action, true);
  if (overlay.action.kind === 'answer-escalation') return confirmedAnswer(state, overlay.action.escalationId, overlay.action.option, overlay.action.note);
  if (overlay.action.kind === 'merge-run' || overlay.action.kind === 'discard-run') {
    const { kind, ...yes } = overlay.action;
    return confirmedHandoff(state, kind, yes);
  }
  // The planner may have started answering while the popup was open.
  const { index } = overlay.action;
  return withIdlePlanner(closed, (sessionId) => step(closed, [{ type: 'rewindConversation', sessionId, index }]));
}

/**
 * The sheet is taller than most terminals, so it scrolls; anything else closes
 * it. The offsets here run the other way to the panes' — the sheet is
 * top-anchored, so a positive delta moves *down* it.
 */
function handleSheetKey(state: TuiState, overlay: Extract<NonNullable<TuiState['overlay']>, { kind: 'help' | 'record' }>, key: Key): Step {
  const page = pageNotch(bodyRows(state));
  const move: Record<string, number> = {
    down: 1,
    up: -1,
    pagedown: page,
    pageup: -page,
    scrolldown: WHEEL_NOTCH,
    scrollup: -WHEEL_NOTCH,
  };
  const delta = move[key.name];
  if (delta === undefined) return step({ ...state, overlay: null });
  return step({ ...state, overlay: { ...overlay, scroll: clamp((overlay.scroll ?? 0) + delta, overlay.kind === 'help' ? helpScrollMax(state) : recordScrollMax(state)) } });
}

function handlePromptKey(
  state: TuiState,
  overlay: Extract<NonNullable<TuiState['overlay']>, { kind: 'prompt' }>,
  key: Key,
): Step {
  if (key.name === 'enter') {
    const value = overlay.value.trim();
    const closed = { ...state, overlay: null };
    // An optional note may be empty, which is an answer, not a cancel.
    if (overlay.action.kind === 'escalation-note') return noteEntered(state, overlay.action, value);
    // So is Custom's key, after its endpoint: a local server takes none.
    if (overlay.action.kind === 'api-key' && overlay.action.baseUrl !== undefined) return saveCustom(closed, value, overlay.action.baseUrl);
    // And a new account's folder: none means a new one.
    if (overlay.action.kind === 'account-home') return addAccount(closed, overlay.action, value);
    if (!value) return step(closed);

    if (overlay.action.kind === 'account-name') return step({ ...state, overlay: accountHomePrompt(overlay.action.runner, value) });
    if (overlay.action.kind === 'account-rename') return step(closed, [{ type: 'renameAccount', runner: overlay.action.runnerId, label: value }]);
    if (overlay.action.kind === 'api-base-url') {
      // Kept open on a mistyped URL, so what was typed can be fixed rather than retyped.
      const problem = endpointUrlProblem(value);
      if (problem) return step({ ...state, overlay: { ...overlay, hint: problem } });
      return isApiProvider(overlay.action.provider) ? step({ ...state, overlay: endpointKeyPrompt(overlay.action.provider, value) }) : step(closed);
    }
    if (overlay.action.kind === 'api-key') {
      return step(closed, [{ type: 'setApiKey', provider: overlay.action.provider, key: value }]);
    }
    if (overlay.action.kind === 'search-key') return step(closed, [{ type: 'setSearchBackend', backend: overlay.action.backend, key: value }]);
    if (!state.sessionId) return fail(closed, 'No active plan to add a task to: describe a goal first, then /add-task <title>.');
    return step(closed, [{ type: 'addTask', sessionId: state.sessionId, title: value }]);
  }

  const value = editText(overlay.value, key);
  return step({ ...state, overlay: { ...overlay, value } });
}

/** The explanation a picker carries (an escalation's guide, #505): `?` or esc puts the choices back, the arrows scroll it, and nothing is answered meanwhile. */
function handleExplainKey(state: TuiState, picker: PickerState, key: Key): Step {
  const explain = picker.explain;
  if (!explain) return step(state);
  const show = (next: PickerState['explain']): Step => step({ ...state, overlay: { kind: 'picker', picker: { ...picker, explain: next } } });
  if (key.name === 'escape' || (key.name === 'char' && key.char === '?')) return show({ lines: explain.lines, open: false });
  const delta = ({ up: -1, scrollup: -WHEEL_NOTCH, down: 1, scrolldown: WHEEL_NOTCH, pageup: -bodyRows(state), pagedown: bodyRows(state) } as Record<string, number | undefined>)[key.name];
  if (delta === undefined) return step(state);
  return show({ ...explain, scroll: clamp((explain.scroll ?? 0) + delta, explainScrollMax(state)) });
}

function handlePickerKey(state: TuiState, picker: PickerState, key: Key): Step {
  const items = visibleItems(picker);
  const reopen = (next: PickerState): Step => step({ ...state, overlay: { kind: 'picker', picker: next } });
  // Only a picker with something to explain takes the key: elsewhere a ? is filter text, as it was.
  if (key.name === 'char' && key.char === '?' && picker.explain) return reopen({ ...picker, explain: { lines: picker.explain.lines, open: true } });

  if (key.name === 'up' || key.name === 'scrollup') return reopen({ ...picker, index: Math.max(0, picker.index - 1) });
  if (key.name === 'down' || key.name === 'scrolldown') {
    return reopen({ ...picker, index: Math.min(items.length - 1, picker.index + 1) });
  }

  // Space toggles membership in a multi-select; elsewhere it is filter text.
  // Ticking on a row whose new pick is refused says why and leaves the ticks.
  const toggle = (next: PickerState, item: PickerItem): Step => {
    if (next.chosen.includes(item.id)) return reopen({ ...next, chosen: next.chosen.filter((id) => id !== item.id) });
    if (item.refusal) return step({ ...say(state, 'error', item.refusal), overlay: { kind: 'picker', picker: next } });
    // A typed id becomes a row of its own, so it stays on screen once the filter is cleared.
    if (item.typed) {
      const row = { id: item.id, label: item.id, detail: 'typed by hand' };
      return reopen({ ...next, items: [...next.items, row], filter: '', index: next.items.length, chosen: [...next.chosen, item.id] });
    }
    return reopen({ ...next, chosen: [...next.chosen, item.id] });
  };
  if (picker.multi && key.name === 'char' && key.char === ' ') {
    const item = items[picker.index];
    if (!item) return reopen(picker);
    return toggle(picker, item);
  }

  if (key.name === 'enter') return choose(state, picker, items[picker.index]);

  // Pins the highlighted session, or unpins it, in the list every surface shares; the row moves once the daemon answers.
  if (key.name === 'ctrl-p' && SESSION_PICKERS.includes(picker.action.kind)) {
    const item = items[picker.index];
    if (!item) return reopen(picker);
    return step(state, [{ type: 'setSessionPin', sessionId: item.id, pinned: !state.sessionPins.includes(item.id) }]);
  }

  if (!picker.filterable) {
    // A row that starts with a plan's own number is chosen with the arrows alone.
    const row = digitRow(key);
    if (row === null || !items[row]) return reopen(picker);
    if (!picker.multi) return choose(state, { ...picker, index: row }, items[row]);
    return toggle({ ...picker, index: row }, items[row]);
  }

  const filter = editText(picker.filter, key);
  if (filter === picker.filter) return reopen(picker);
  return reopen({ ...picker, filter, index: 0 });
}

function choose(state: TuiState, picker: PickerState, item: PickerItem | undefined): Step {
  const closed: TuiState = { ...state, overlay: null };

  if (picker.action.kind === 'isolation-blocked') return chooseBlocked(state, (item?.id ?? 'cancel') as BlockedChoice);
  if (picker.action.kind === 'set-allowlist') {
    // Enter on the row an id typed in the filter becomes allows it with the ticks (#483).
    const modelIds = item?.typed && !picker.chosen.includes(item.id) ? [...picker.chosen, item.id] : picker.chosen;
    return step(closed, [{ type: 'setAllowlist', runner: picker.action.runner, modelIds }]);
  }
  // Multi-select pickers commit `chosen` on enter, so they resolve before the
  // "nothing highlighted" guard: clearing every dependency is a real edit.
  if (picker.action.kind === 'set-runners') {
    const changes = state.runners
      .filter((runner) => runner.enabled !== picker.chosen.includes(runner.id))
      .map((runner) => ({ runner: runner.id, enabled: !runner.enabled }));
    if (changes.length === 0) return step(closed);
    const names = state.runners.filter((r) => picker.chosen.includes(r.id)).map((r) => r.name);
    return step(closed, [{
      type: 'setRunners',
      changes,
      message: names.length > 0
        ? `Runners enabled: ${names.join(', ')}.`
        : 'No runners enabled: the planner has nothing to assign work to.',
    }]);
  }
  if (picker.action.kind === 'set-task-deps') {
    const taskId = picker.action.taskId;
    const task = findTask(state.tasks, taskId);
    if (!task || !state.sessionId) return step(closed);
    return step(closed, [{
      type: 'updateTask',
      sessionId: state.sessionId,
      taskId: task.id,
      changes: { dependencies: picker.chosen },
      message: picker.chosen.length > 0
        ? `Task ${refFor(state, task)} now depends on ${picker.chosen.length} task${picker.chosen.length === 1 ? '' : 's'}.`
        : `Task ${refFor(state, task)} no longer depends on anything.`,
    }]);
  }
  if (picker.action.kind === 'set-task-skills') {
    const task = findTask(state.tasks, picker.action.taskId);
    if (!task || !state.sessionId) return step(closed);
    return assignTaskSkills(closed, state.sessionId, task, picker.chosen);
  }
  if (!item) return step(state);

  // Placeholder and unavailable rows are on screen to explain themselves, not
  // to be chosen. Keep the picker open so the reason stays readable.
  if (item.disabled) {
    return step(say(state, 'error', item.refusal ?? (item.detail ? `${item.label}: ${item.detail}` : `${item.label} is not available.`)));
  }

  switch (picker.action.kind) {
    case 'load-session':
      return step(closed, [{ type: 'loadSession', sessionId: item.id }]);
    case 'inbox':
      return chooseEscalation(state, item.id);
    case 'inbox-answer':
      return chooseAnswer(state, picker.action.escalationId, item.id);
    case 'rewind':
      return pickRewindTarget(state, Number(item.id));
    case 'delete-session':
      return askDeleteSession(state, item.id, item.label);
    case 'connected':
      if (item.id === CONNECT_STEPS_ROW) return remoteGuide(closed, undefined);
      if (!state.sessionId) return step(closed);
      return step({
        ...state,
        overlay: {
          kind: 'confirm',
          title: `Disconnect ${item.label}?`,
          message: `Its connection closes now. ${DISCONNECT_NOTE}`,
          action: { kind: 'disconnect-machine', sessionId: state.sessionId, machine: item.id, name: item.label },
        },
      });
    case 'accounts':
      return chooseAccountRow(state, item.id);
    case 'account':
      return chooseAccountAction(state, picker.action.runnerId, item.id);
    case 'set-key':
      return isApiProvider(item.id) ? step({ ...state, overlay: keyPrompt(item.id, state.customEndpoint) }) : step(closed);
    case 'choose-allowlist-runner': {
      const action = { kind: 'set-allowlist' as const, runner: item.id };
      const listed = pickerItemsFor(state, action);
      // An id allowed by hand stays a row of its own, ticked, though no list holds it (#483).
      const saved = state.allowlist[item.id] ?? [];
      const items = [...listed, ...saved.filter((id) => !listed.some((i) => i.id === id)).map((id) => ({ id, label: id, detail: 'typed by hand' }))];
      // An empty catalog is not an empty allowlist. Confirming a picker with no
      // rows would store `[]` — "no restriction" — so refuse to open it rather
      // than let a cold discovery quietly lift the user's limit. A runner that
      // said why it lists nothing is not helped by a refresh, so it is told why.
      if (listed.length === 0) {
        const reason = state.runnerErrors[item.id];
        // A provider whose API has no list has none to pick from: its picker opens for an id typed by hand (#483).
        if (!runnerHasNoModelList(item.id)) return step(say(state, 'error', reason
          ? `No models discovered for ${item.label}: ${reason}`
          : `No models discovered for ${item.label}. Run /refresh, then try again.`));
      }
      return step({
        ...state,
        overlay: {
          kind: 'picker',
          picker: {
            title: `Models allowed for ${item.label}`,
            hint: runnerHasNoModelList(item.id) && listed.length === 0
              ? `${noModelListMessage(item.label)} An empty selection lifts the restriction.`
              : 'An empty selection lifts the restriction. Type a model id to allow one the list lacks.',
            items,
            filter: '',
            index: 0,
            multi: true,
            filterable: true,
            typed: true,
            typedRunner: item.id,
            // An id the user allowed by hand is theirs, listed or not (#483).
            chosen: saved,
            action,
          },
        },
      });
    }
    case 'set-task-runner': {
      const taskId = picker.action.taskId;
      const task = findTask(state.tasks, taskId);
      if (!task || !state.sessionId) return step(closed);
      return assignTaskRunner(closed, state.sessionId, task, item.id, item.label);
    }
    case 'set-task-mode': {
      const taskId = picker.action.taskId;
      const task = findTask(state.tasks, taskId);
      if (!task || !state.sessionId) return step(closed);
      return assignTaskMode(closed, state.sessionId, task, item.id, item.label);
    }
    case 'set-task-model': {
      const taskId = picker.action.taskId;
      const task = findTask(state.tasks, taskId);
      // An id typed in the filter is no model of the catalog: it is the task's as typed, and the runner checks it when the task starts (#483).
      const model = state.models.find((candidate) => candidate.id === item.id) ?? (item.typed ? { id: item.id, label: item.id, provider: '' } : undefined);
      if (!task || !model || !state.sessionId) return step(closed);
      return assignTaskModel(closed, state.sessionId, task, model);
    }
    case 'set-task-effort': {
      const taskId = picker.action.taskId;
      const task = findTask(state.tasks, taskId);
      if (!task || !state.sessionId) return step(closed);
      return assignTaskEffort(closed, state.sessionId, task, item.id === DEFAULT_EFFORT ? undefined : item.id);
    }
  }
}

/** The question before a saved session is deleted, for a row picked off the list and for a short id typed. */
export function askDeleteSession(state: TuiState, sessionId: string, quote: string, discardUnmerged?: true): Step {
  const session = state.sessions.find((s) => s.id === sessionId);
  // The daemon refuses to delete a run another process has at work (ADR-0049 L8), so there is nothing to ask.
  const elsewhere = session?.run !== undefined ? session.heldBy : undefined;
  if (elsewhere) return step(say(state, 'error', `Session ${sessionId.slice(-8)} is running in ${describeHolder(elsewhere)}. Stop it there first, then delete it.`));
  // Two sessions can share a goal, so the question names the short id that
  // `ordewell status` prints; a running one or an answering planner says
  // deleting stops it.
  const running = session?.run !== undefined;
  const planning = session?.planner !== undefined;
  return step({
    ...state,
    overlay: {
      kind: 'confirm',
      title: `Delete session ${sessionId.slice(-8)}?`,
      message: running
        ? 'It is running now. Deleting stops the run and removes its plan and conversation for good.'
        : planning
          ? 'The planner is answering now. Deleting stops it and removes its plan and conversation for good.'
          : 'Its plan and conversation are removed for good.',
      quote,
      action: { kind: 'delete-session', sessionId, ...(discardUnmerged ? { discardUnmerged } : {}) },
    },
  });
}
