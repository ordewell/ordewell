import { createContext, useContext } from 'react';
import type { RunTask, RunView, TaskStatusKind } from '@ordewell/core';
import { taskStatusKind, walkPlan } from '@ordewell/core/plan-utils';
// By path, as the rows draw it: chat stays free of Lucide.
import { STATUSES, statusOf, type StatusId, type StatusLook } from '../design/status';

/** What a plan can be filtered by, most urgent first, so the one that wants the person comes first. The rail of the desktop and the chips of the phone both draw this. */
export const PLAN_FILTERS: readonly StatusId[] = [
  'needs-you', 'failed', 'stalled', 'running', 'blocked', 'waiting-for-merge', 'not-started', 'passed', 'skipped',
];

export type PlanStatusCounts = Partial<Record<StatusId, number>>;

export interface PlanFilter {
  status: StatusId;
  label: string;
  count: number;
}

/** The filters worth offering: a status some task is in, and `on`, which stays to be turned off when its last task has left it. */
export function planFilters(counts: PlanStatusCounts, on?: StatusId): PlanFilter[] {
  return PLAN_FILTERS.filter((status) => (counts[status] ?? 0) > 0 || status === on)
    .map((status) => ({ status, label: STATUSES[status].label, count: counts[status] ?? 0 }));
}

/** How a row of the plan is drawn: finished work that is not merged yet waits for its merge, while its run has work to merge. */
export function statusLookOf(kind: TaskStatusKind, live: Pick<RunTask, 'isolation'> | undefined, run: Pick<RunView, 'handoff' | 'runMerge'>): StatusLook {
  return statusOf(kind, { unmerged: live?.isolation?.state === 'integrated' && (!!run.handoff || (run.runMerge?.landed.length ?? 0) > 0) });
}

/** A plan's task as {@link walkPlan} takes it. */
interface TreeTask<T> { id: string; order: number; title: string; subtasks?: readonly T[] }

/** How many tasks of the plan are in each status, at any depth. With `run`, a top-level task is counted as its row draws it. */
export function planStatusCounts<T extends TreeTask<T> & { status: string; idleSince?: string | null }>(tasks: readonly T[], run?: RunView): PlanStatusCounts {
  const counts: PlanStatusCounts = {};
  const rows = new Set(tasks.map(({ id }) => id));
  const live = new Map(run?.tasks.map((task) => [task.id, task]));
  for (const { task } of walkPlan(tasks)) {
    const kind = taskStatusKind(task);
    const { id } = run && rows.has(task.id) ? statusLookOf(kind, live.get(task.id), run) : statusOf(kind);
    counts[id] = (counts[id] ?? 0) + 1;
  }
  return counts;
}

/**
 * A plan-panel status filter is active: the desktop's rail opened the plan on
 * one status, so the frame reveals a collapsed row's folded descendants with
 * CSS alone. That leaves the row showing content while its editor body stays
 * closed. React needs the same fact to keep the row heading's `aria-expanded`
 * honest — a screen reader must not hear "collapsed" while those descendants
 * are on screen. Every other surface (the planner conversation, VS Code cards,
 * hosts that never filter) keeps the default, where the heading describes its
 * body alone.
 */
export const PlanFilterActiveContext = createContext(false);

export function usePlanFilterActive(): boolean {
  return useContext(PlanFilterActiveContext);
}
