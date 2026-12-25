import type { ChildPlanEntry } from '@ordewell/core';
import type { StatusId } from '../design/status';
import { PLAN_FILTERS } from '../chat/planFilter';

/**
 * Where the person is in the session: the main planner with neither, one of
 * its subplanners at any depth, or a task of either. Back goes up one level of
 * this and never retraces taps, so it always leads out the same way.
 */
export interface Place {
  /** The subplanner on screen, or whose task is. */
  childId?: string;
  taskId?: string;
}

export const MAIN: Place = {};

export type PlanView = 'chat' | 'plan' | 'needs' | 'details';

/** How one plan's screen was left: which of its views, and what its tasks are filtered by. */
export interface PlanLook {
  view?: PlanView;
  filter?: StatusId;
}

/** The main plan's key in {@link Kept.looks}: no session has an empty id. */
export const MAIN_PLAN = '';

/** What a page made anew needs to be where the last one was, which iOS may end while the phone is locked. */
export interface Kept {
  place: Place;
  looks: Readonly<Record<string, PlanLook>>;
}

type Tree = readonly ChildPlanEntry[];

/** The subplanners from the main planner's own down to `childId`, itself last. One the tree has not told of yet stands alone. */
export function pathTo(childId: string | undefined, tree: Tree): string[] {
  const path: string[] = [];
  for (let at = childId; at !== undefined && !path.includes(at);) {
    path.unshift(at);
    const entry = tree.find(({ sessionId }) => sessionId === at);
    at = entry && entry.depth > 1 ? entry.parent : undefined;
  }
  return path;
}

/** One level up; from the main planner there is none. */
export function above({ childId, taskId }: Place, tree: Tree): Place {
  if (taskId !== undefined) return childId === undefined ? MAIN : { childId };
  const parent = pathTo(childId, tree).at(-2);
  return parent === undefined ? MAIN : { childId: parent };
}

/** The subplanners a delegated task of `holder` was given to, in the order it was tried, and the one that stands: at work still, or the last. */
export function subplannersOf(holder: string, taskId: string, tree: Tree): { all: ChildPlanEntry[]; current?: ChildPlanEntry } {
  const all = tree.filter((entry) => entry.parent === holder && entry.taskId === taskId);
  const current = [...all].reverse().find(({ state }) => state !== 'ended') ?? all.at(-1);
  return { all, ...(current ? { current } : {}) };
}

/** The most bytes of it the app keeps (SessionWebView.swift). */
const KEPT_BYTES = 2048;

const VIEWS: ReadonlySet<string> = new Set<PlanView>(['chat', 'plan', 'needs', 'details']);

/** The place in words the app hands back unread: of the plans, only those on the way to it. */
export function keptText({ place, looks }: Kept, tree: Tree): string | undefined {
  const near = [MAIN_PLAN, ...pathTo(place.childId, tree)];
  const text = JSON.stringify({ place, looks: Object.fromEntries(near.flatMap((id) => (looks[id] ? [[id, looks[id]]] : []))) });
  return new TextEncoder().encode(text).length <= KEPT_BYTES ? text : undefined;
}

export function readKept(text: string | undefined): Kept | undefined {
  if (text === undefined) return undefined;
  let read: unknown;
  try { read = JSON.parse(text); } catch { return undefined; }
  const { place, looks } = record(read);
  const { childId, taskId } = record(place);
  const kept: Record<string, PlanLook> = {};
  for (const [id, look] of Object.entries(record(looks))) {
    const { view, filter } = record(look);
    kept[id] = { ...(typeof view === 'string' && VIEWS.has(view) ? { view: view as PlanView } : {}), ...((PLAN_FILTERS as readonly unknown[]).includes(filter) ? { filter: filter as StatusId } : {}) };
  }
  return { place: { ...(typeof childId === 'string' ? { childId } : {}), ...(typeof taskId === 'string' ? { taskId } : {}) }, looks: kept };
}

const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? value as Record<string, unknown> : {});
