import { spendCount, type TreeOverview, type TreePlanRow } from '@ordewell/core';
import { sanitize, truncate, width } from '../ansi';
import type { PickerItem, PickerState, TuiState } from '../state';
import { say } from '../transcript';
import { openPlan } from './children';
import { reportError, step, type Effect, type Step } from './shared';

/*
 * `/plans`: every plan below the root, a page at a time (ADR-0055 D20). The
 * list is read when it is asked for and again as the tree moves, only while it
 * is open.
 */

const NEXT = '__next-page';
const PREVIOUS = '__previous-page';

/** What a row's marker and the gap before its detail take. */
const ROW_CHROME = 6;

const NONE = 'No subplanner has started in this session yet.';

const readTree = (state: TuiState, from: number): Effect[] => (state.sessionId ? [{ type: 'readTree', rootId: state.sessionId, from }] : []);

function plansPicker(over: Partial<PickerState> & { from: number }): PickerState {
  const { from, ...rest } = over;
  return { title: 'Every plan of this session', items: [], filter: '', index: 0, multi: false, chosen: [], filterable: false, oneLine: true, action: { kind: 'plans', from }, ...rest };
}

/** Where the list on screen starts, when it is the one open. */
export function plansOpen({ overlay }: Pick<TuiState, 'overlay'>): { from: number } | null {
  return overlay?.kind === 'picker' && overlay.picker.action.kind === 'plans' ? { from: overlay.picker.action.from } : null;
}

export function openPlans(state: TuiState, from = 1): Step {
  if (!state.sessionId) return step(say(state, 'system', NONE));
  return step({ ...state, overlay: { kind: 'picker', picker: plansPicker({ from, hint: 'Reading the plans…' }) } }, readTree(state, from));
}

/** The tree moved: the open list is read again, its rows staying until the answer. */
export function plansMoved(state: TuiState, rootId: string): Effect[] {
  const open = plansOpen(state);
  return open ? [{ type: 'readTree', rootId, from: open.from }] : [];
}

const forPerson = (state: TuiState, row: TreePlanRow): boolean => row.state !== 'ended' && (state.childTree.find((child) => child.sessionId === row.sessionId)?.leftToPerson?.length ?? 0) > 0;

/** What needs an eye first: a question left to the person, then what runs, waits or failed, then what is over. */
function rank(state: TuiState, row: TreePlanRow): number {
  if (forPerson(state, row)) return 0;
  return row.state !== 'ended' || row.status === 'failed' ? 1 : 2;
}

const COUNTS = [['running', 'running'], ['waiting', 'waiting'], ['failed', 'failed'], ['skipped', 'skipped']] as const;

function countsOf({ tasks, state, status }: TreePlanRow): string {
  if (!tasks) return '';
  const total = Object.values(tasks).reduce((sum: number, n: number) => sum + n, 0);
  // A plan that is over with all of it done has said so already.
  if (state === 'ended' && status === 'completed' && tasks.completed === total) return `${total} task${total === 1 ? '' : 's'}`;
  return [`${tasks.completed}/${total} done`, ...COUNTS.flatMap(([key, word]) => (tasks[key] > 0 ? [`${tasks[key]} ${word}`] : []))].join(', ');
}

const ENDED: Partial<Record<TreePlanRow['status'], string>> = { completed: 'done', failed: 'failed', skipped: 'skipped' };

/** The least of a wait worth starting on a line that cuts it. */
const WAIT_COLS = 20;

/** The row's words: where the line is short the spend gives way first, then a wait too cut to read. */
function detailOf(state: TuiState, row: TreePlanRow, room: number): string {
  const mine = forPerson(state, row);
  const over = row.state === 'ended';
  const lead = mine ? 'waits for you' : over ? ENDED[row.status] ?? 'ended' : '';
  const waits = !mine && row.waitsFor ? `waits for ${row.waitsFor}` : '';
  const spent = row.tokens ? `${spendCount(row.tokens.spent, row.tokens.estimated)} spent` : '';
  const left = row.tokens && !over ? `${spendCount(row.tokens.left, row.tokens.estimated)} left` : '';
  const said = (wait: string, ...spend: string[]): string => sanitize([lead, countsOf(row), spend.filter(Boolean).join(', '), wait].filter(Boolean).join(' · ')).replace(/\s+/g, ' ');
  const whole = [said(waits, spent, left), said(waits, left), said(waits)].find((line) => width(line) <= room);
  if (whole !== undefined) return whole;
  return room - width(said('')) >= WAIT_COLS ? said(waits) : [said('', left), said('')].find((line) => width(line) <= room) ?? said('');
}

/** A title leaves the larger part of the line to how the plan is doing. */
function rowItems(state: TuiState, rows: readonly TreePlanRow[]): PickerItem[] {
  const labels = rows.map((row) => truncate(`${row.node.replace(/^root\//, '')} ${sanitize(row.title).replace(/\s+/g, ' ').trim()}`, Math.max(12, Math.floor(state.cols * 0.36))));
  const room = state.cols - Math.max(0, ...labels.map(width)) - ROW_CHROME;
  return rows.map((row, i) => ({ id: row.sessionId, label: labels[i] ?? '', detail: detailOf(state, row, room) }));
}

const PAGE = 30;

function itemsOf(state: TuiState, view: TreeOverview): PickerItem[] {
  const rows = [...view.plans].sort((a, b) => rank(state, a) - rank(state, b));
  const span = (from: number, to: number): string => `plans ${from} to ${to} of ${view.total}`;
  return [
    ...rowItems(state, rows),
    ...(view.next ? [{ id: NEXT, label: 'Next page', detail: span(view.next, Math.min(view.total, view.next + PAGE - 1)) }] : []),
    ...(view.from > 1 ? [{ id: PREVIOUS, label: 'Previous page', detail: span(Math.max(1, view.from - PAGE), view.from - 1) }] : []),
  ];
}

/** A page of the tree, onto the list that asked for it and no other. */
export function treeRead(state: TuiState, view: TreeOverview): TuiState {
  const { overlay } = state;
  if (overlay?.kind !== 'picker' || plansOpen(state)?.from !== view.from) return state;
  if (view.total === 0) return say({ ...state, overlay: null }, 'system', NONE);
  const { picker } = overlay;
  const items = itemsOf(state, view);
  const kept = items.findIndex(({ id }) => id === picker.items[picker.index]?.id);
  const { working, parked, ended } = view.states;
  const hint = `${view.total} plan${view.total === 1 ? '' : 's'} below: ${([[working, 'working'], [parked, 'parked'], [ended, 'ended']] as const).filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`).join(', ')}`;
  return { ...state, overlay: { kind: 'picker', picker: plansPicker({ from: view.from, items, index: Math.max(0, kept), hint }) } };
}

export function treeFailed(state: TuiState, message: string): TuiState {
  return plansOpen(state) ? reportError({ ...state, overlay: null }, message) : state;
}

export function choosePlan(state: TuiState, id: string, from: number): Step {
  if (id === NEXT) return openPlans(state, from + PAGE);
  if (id === PREVIOUS) return openPlans(state, Math.max(1, from - PAGE));
  return openPlan({ ...state, overlay: null }, id);
}
