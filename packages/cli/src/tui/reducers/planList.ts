import { planListFilters, type PlanListFilter, type TreeOverview } from '@ordewell/core';
import type { TuiState } from '../state';
import { filterOf, keepCursor, planRows, planView } from '../planView';
import { say } from '../transcript';
import { rootId } from './children';
import { settlePlan } from './pointer';
import { step, type Effect, type Step } from './shared';

/*
 * What the plan's list is narrowed to, and what is read of the plans below it:
 * how each is doing, a page at a time, only while the pane shows one
 * (ADR-0055 D20).
 */

const NONE = 'No subplanner has started in this plan yet.';
const NOT_STARTED = 'Nothing of this plan has started: it is shown in its own order.';

/** As many pages are read for one look at the tree: past 300 plans a row says its name and state alone. */
const PAGES = 10;
const PAGE = 30;

/** Reads how the plans on screen are doing, where the pane shows one. */
export function treeReads(state: TuiState): Effect[] {
  return planRows(state).some(({ kind }) => kind === 'plan') ? [{ type: 'readTree', rootId: rootId(state), from: 1 }] : [];
}

function narrowed(state: TuiState, planFilter: PlanListFilter | null): Step {
  const to = { ...state, planFilter, heldTask: null, expandedTaskId: null, taskEditor: null, planScroll: null };
  const next = keepCursor(state, to);
  // What the choice leaves out is not held on to, and the cursor is on none of what it shows until it is moved there.
  const at = next.heldTask === null && !next.cursorLost ? next : { ...to, cursorLost: true, selectedTask: 0 };
  return step(settlePlan(at), treeReads(at));
}

/** The next of All, the four groups and Subplanners. */
export function nextFilter(state: TuiState): Step {
  const { list } = planView(state);
  if (!list.started) return step(say(state, 'system', NOT_STARTED));
  const on = filterOf(state);
  const offered = planListFilters(list.counts, on ?? undefined);
  return narrowed(state, offered[on === null ? 0 : offered.indexOf(on) + 1] ?? null);
}

/** `/plans`: the plan pane, on its subplanners. */
export function showSubplanners(state: TuiState): Step {
  if (!state.sessionId || planView(state).list.counts.subplanners === 0) return step(say(state, 'system', NONE));
  return narrowed({ ...state, focus: 'plan' }, 'subplanners');
}

/** One page of the tree, onto what is known of its plans, and the next one while there is more to show. */
export function treeRead(state: TuiState, view: TreeOverview): Step {
  const treeRows = { ...state.treeRows, ...Object.fromEntries(view.plans.map((row) => [row.sessionId, row])) };
  const next = settlePlan({ ...state, treeRows });
  return step(next, view.next !== undefined && view.next <= PAGES * PAGE && treeReads(next).length > 0 ? [{ type: 'readTree', rootId: rootId(next), from: view.next }] : []);
}
