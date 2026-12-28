import type { Escalation, EscalationOption } from '@ordewell/core';
import { waitWords } from '@ordewell/core';
import { sanitize, truncate, visibleQuestion } from '../ansi';
import type { PickerExplain, PickerItem, PickerState, PromptAction, TuiState } from '../state';
import { say } from '../transcript';
import { fail, step, type Effect, type Step } from './shared';
import { openPlan } from './children';
import { openTaskView } from './taskView';

/** The answers that start a runner, so the run's stream is held open around them as for `taskAction` (see `taskActionEffect`). */
const SPAWNS_RUNNER = new Set(['retry', 'resume', 'continue', 'force-start', 'run']);

/** Not an option id: the row that opens the escalation's task, as `/open` does. */
const OPEN_TASK = '__open-task';

const NOTHING = 'Nothing is waiting on you.';
const GONE = 'That is no longer waiting on you: the list changed. Run /inbox to see what is.';

/** Absent from an older daemon's snapshot. */
const listOf = (state: TuiState): readonly Escalation[] => state.run.escalations ?? [];

const find = (state: TuiState, id: string): Escalation | undefined => listOf(state).find((e) => e.id === id);

/**
 * Titles, reasons and request text come from a model or a runner, so they are
 * sanitized where they are drawn and held to one line the width of the
 * terminal, as the tool rows are.
 */
const oneLine = (state: TuiState, text: string): string => truncate(sanitize(text).replace(/\s+/g, ' ').trim(), Math.max(1, state.cols));

const labelOf = (state: TuiState, e: Escalation): string =>
  e.task ? oneLine(state, `${refIn(e)} ${e.task.title}`) : 'The run';

/** A task below the root by its own plan's number: where that plan is stands beside it. */
const refIn = ({ task, plan }: Escalation): string => (plan ? task?.ref.replace(/^[^:]*:/, '') : task?.ref) ?? '';

/** Which plan below the root a wait is in, and nothing for the root's own. */
const whereOf = ({ plan }: Escalation, cols = 40): string => (plan ? `In plan ${plan.node} "${truncate(clean(plan.titles.at(-1) ?? ''), cols)}": ` : '');

/** Whether anything waits on the person, wherever below the root it is. */
export const waitsOnPerson = (root: TuiState): boolean => listOf(root).length > 0;

/** A guide's words are the daemon's and a task's title is a model's: sanitized, and one paragraph, where they are drawn. */
const clean = (text: string): string => sanitize(text).replace(/\s+/g, ' ').trim();

/** Said after the line of a failure the planner is on: its answers are there for whoever opens it, and none is asked for. */
const withPlanner = (e: Escalation): string => (e.withPlanner ? ' The planner is on it.' : '');

/** A checkpoint's words hold its question, which is answered here, so they are shown whole. */
const asWritten = (e: Escalation, text: string): string => (e.kind === 'checkpoint' ? visibleQuestion(text) : text);

/** What a row says of an escalation: its one line. What `?` holds is not repeated here. */
const detailOf = (state: TuiState, e: Escalation): string => {
  const text = `${whereOf(e, e.guide ? 40 : 24)}${asWritten(e, waitWords(e).line)}${withPlanner(e)}`;
  return e.guide ? truncate(clean(text), Math.max(1, 3 * state.cols)) : oneLine(state, text);
};

export function inboxItems(state: TuiState): PickerItem[] {
  return listOf(state).map((e) => ({ id: e.id, label: labelOf(state, e), detail: detailOf(state, e) }));
}

function optionDetail(option: EscalationOption): string | undefined {
  if (option.confirm) return 'asks first';
  if (option.note === 'required') return 'needs a note';
  if (option.note === 'optional') return 'takes a note';
  return undefined;
}

/** The advised option's row says so in a word, where a screen fills its button: `?` reads the reason. */
function optionRow(e: Escalation, o: EscalationOption): PickerItem {
  const detail = [e.guide?.recommended.option === o.id ? 'advised' : undefined, optionDetail(o)].filter((d) => d !== undefined).join(' · ');
  return { id: o.id, label: o.label, ...(detail ? { detail } : {}) };
}

function answerItems(state: TuiState, e: Escalation): PickerItem[] {
  const options = e.options.map((o) => optionRow(e, o));
  if (e.plan) return [...options, { id: OPEN_TASK, label: 'Open in its plan', detail: oneLine(state, `plan ${[e.plan.node, ...e.plan.titles].join(' › ')}`) }];
  return e.task ? [...options, { id: OPEN_TASK, label: 'Open the task' }] : options;
}

function inboxPicker(state: TuiState, index = 0): PickerState {
  return {
    title: 'Waiting on you', items: inboxItems(state), filter: '', index, multi: false, chosen: [], filterable: false, action: { kind: 'inbox' },
  };
}

/** What an unapproved script runs, a line each as written. */
const scriptOf = ({ script }: Escalation): string[] => (script ? script.split('\n').map((line) => sanitize(line)) : []);

/** Under the title: the same one line, a question or a request whole, and what a script the answers would start runs. The picker cuts it short only where the terminal has no room. */
function hintOf(state: TuiState, e: Escalation): string {
  if (!e.guide && !e.plan) return oneLine(state, asWritten(e, e.reason));
  return [clean(`${whereOf(e)}${asWritten(e, waitWords(e).line)}${withPlanner(e)}`), ...scriptOf(e)].join('\n');
}

/** What `?` reads, the Details of a card: the reason whole, since this takes the place of the line above it, what each offered option does, and what happens after. */
function explanationOf(e: Escalation, open: boolean, scroll?: number): PickerExplain | undefined {
  const guide = e.guide;
  if (!guide) return undefined;
  const { line, more } = waitWords(e);
  const advised = (id: string): string => (guide.recommended.option === id ? ` Advised: ${clean(guide.recommended.reason)}` : '');
  const effects = e.options.flatMap((o) => (guide.effects[o.id] ? [{ lead: `${sanitize(o.label)}:`, text: `${clean(guide.effects[o.id] ?? '')}${advised(o.id)}` }] : []));
  return {
    open,
    ...(scroll ? { scroll } : {}),
    lines: [
      // A question's whole text opens with, or holds, the line that stands for it.
      ...asWritten(e, e.question && more ? more : `${line}\n${more ?? ''}`).split(/\n+/).map(clean).filter(Boolean).map((text) => ({ text })),
      ...scriptOf(e).filter((line) => line.trim()).map((text) => ({ text })),
      ...(effects.length > 0 ? [{ text: 'What each choice does:' }, ...effects] : []),
      { text: clean(guide.afterwards.text) },
    ],
  };
}

function answerPicker(state: TuiState, e: Escalation, explain?: PickerExplain): PickerState {
  const explanation = explanationOf(e, explain?.open ?? false, explain?.scroll);
  return {
    title: labelOf(state, e), hint: hintOf(state, e), items: answerItems(state, e), filter: '', index: 0, multi: false, chosen: [], filterable: false,
    ...(explanation ? { explain: explanation } : {}),
    action: { kind: 'inbox-answer', escalationId: e.id },
  };
}

/** `/inbox`: what waits on the person, numbered; one line when nothing does. */
export function openInbox(state: TuiState): Step {
  if (listOf(state).length === 0) return step(say(state, 'system', NOTHING));
  return step({ ...state, overlay: { kind: 'picker', picker: inboxPicker(state) } });
}

/** Choosing an entry shows its options, and the task it belongs to. */
export function chooseEscalation(state: TuiState, id: string): Step {
  const e = find(state, id);
  if (!e) return gone(state);
  return step({ ...state, overlay: { kind: 'picker', picker: answerPicker(state, e) } });
}

export function chooseAnswer(state: TuiState, escalationId: string, itemId: string): Step {
  const e = find(state, escalationId);
  if (!e) return gone(state);
  const closed: TuiState = { ...state, overlay: null };
  if (itemId === OPEN_TASK) {
    if (e.plan) return openPlan(closed, e.plan.sessionId, e.task?.id);
    return e.task && state.sessionId ? openTaskView(closed, state.sessionId, e.task.id) : step(closed);
  }
  const option = e.options.find((o) => o.id === itemId);
  if (!option) return gone(state);

  if (option.note) {
    return step({
      ...state,
      overlay: {
        kind: 'prompt',
        title: `${option.label}: ${oneLine(state, asWritten(e, e.question ? waitWords(e).line : e.reason))}`,
        hint: option.note === 'required' ? 'A note is required. Enter sends it, esc cancels.' : 'A note is optional: enter alone sends none, esc cancels.',
        value: '',
        action: { kind: 'escalation-note', escalationId, option: option.id, required: option.note === 'required', ...(option.confirm ? { confirm: option.confirm } : {}) },
      },
    });
  }
  return option.confirm ? askFirst(state, escalationId, option) : submit(closed, escalationId, option.id);
}

/** The note typed for an option; empty is refused only where the note is required. */
export function noteEntered(
  state: TuiState,
  action: Extract<PromptAction, { kind: 'escalation-note' }>,
  note: string,
): Step {
  if (!note && action.required) return step(state);
  const closed: TuiState = { ...state, overlay: null };
  const option = find(state, action.escalationId)?.options.find((o) => o.id === action.option);
  if (!option) {
    const left = gone(closed);
    return note ? { ...left, state: say(left.state, 'system', `Not sent: ${note}`) } : left;
  }
  return option.confirm ? askFirst(state, action.escalationId, option, note) : submit(closed, action.escalationId, option.id, note);
}

/** The card's own question first: choosing the option does not count as the yes (ADR-0053). */
function askFirst(state: TuiState, escalationId: string, option: EscalationOption, note?: string): Step {
  return step({
    ...state,
    overlay: {
      kind: 'confirm',
      title: `${option.label}?`,
      message: sanitize(option.confirm ?? ''),
      action: { kind: 'answer-escalation', escalationId, option: option.id, ...(note ? { note } : {}) },
    },
  });
}

/** The yes given: the answer goes out with it. */
export function confirmedAnswer(state: TuiState, escalationId: string, option: string, note?: string): Step {
  return submit({ ...state, overlay: null }, escalationId, option, note, true);
}

function submit(state: TuiState, escalationId: string, option: string, note?: string, confirmed?: true): Step {
  if (!state.sessionId) return fail(state, 'No active plan.');
  // The daemon refuses a stale id too, in the same words; saying so here costs no round trip.
  if (!find(state, escalationId)) return fail(state, GONE);
  const effect: Effect = {
    type: 'answerEscalation',
    sessionId: state.sessionId,
    id: escalationId,
    option,
    ...(note ? { note } : {}),
    ...(confirmed ? { confirmed } : {}),
    ...(SPAWNS_RUNNER.has(option) && state.status !== 'executing' ? { watch: true as const } : {}),
  };
  return step(state, [effect]);
}

/** Says so plainly, and leaves the person on the list as it is now. */
function gone(state: TuiState): Step {
  const refused = fail(state, GONE).state;
  return step(listOf(state).length === 0 ? { ...refused, overlay: null } : { ...refused, overlay: { kind: 'picker', picker: inboxPicker(state) } });
}

/**
 * The list changed under an open inbox: the rows follow it in place, with the
 * highlight kept on the same escalation. One that was answered elsewhere takes
 * its answers with it, back to the list.
 */
export function refillInbox(state: TuiState): TuiState {
  const overlay = state.overlay;
  if (overlay?.kind !== 'picker') return state;
  const { action } = overlay.picker;
  if (action.kind !== 'inbox' && action.kind !== 'inbox-answer') return state;

  if (action.kind === 'inbox') {
    if (listOf(state).length === 0) return say({ ...state, overlay: null }, 'system', NOTHING);
    const kept = overlay.picker.items[overlay.picker.index]?.id;
    const index = Math.max(0, listOf(state).findIndex((e) => e.id === kept));
    return { ...state, overlay: { kind: 'picker', picker: { ...inboxPicker(state, index) } } };
  }

  const e = find(state, action.escalationId);
  if (!e) return gone(state).state;
  const kept = overlay.picker.items[overlay.picker.index]?.id;
  const items = answerItems(state, e);
  const index = Math.max(0, items.findIndex((i) => i.id === kept));
  return { ...state, overlay: { kind: 'picker', picker: { ...answerPicker(state, e, overlay.picker.explain), index } } };
}
