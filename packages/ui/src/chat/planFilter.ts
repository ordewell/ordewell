import { uiText } from '@ordewell/core/plan-utils';
import { createContext, useContext } from 'react';
import type { PlanListFilter, PlanListRow } from '@ordewell/core';
import { awaitingLabel, taskStatusLabel, waitsForLabel } from '@ordewell/core/plan-utils';
// By path, as the rows draw it: chat stays free of Lucide.
import { STATUSES, statusLineOf, statusOf, type StatusLook } from '../design/status';

/** How a row of the plan's list is marked: by why it stands where it does, so its shape never disagrees with the group over it. */
export function planLookOf({ standing, row, unmerged }: Pick<PlanListRow<unknown>, 'standing' | 'row' | 'unmerged'>): StatusLook {
  if (standing === 'asks' || (standing === 'stuck' && row.status !== 'failed')) return STATUSES['needs-you'];
  // Its planner is at work on it, and nothing is asked of the person; a failure stays one to look at.
  if (standing === 'with-planner') return row.status === 'failed' ? { ...STATUSES.failed, label: uiText('Failed, its planner is on it') } : { ...STATUSES.running, label: uiText('With its planner') };
  // Of a plan that is over: nothing starts it or answers it any more.
  if (standing === 'over' && row.status !== 'done' && row.status !== 'skipped' && row.status !== 'failed') return { ...STATUSES['not-started'], label: row.status === 'awaiting' ? uiText("Not finished") : uiText("Not run") };
  // What goes on by itself asks for nobody either.
  if (standing === 'waits' && row.status === 'awaiting') return { ...STATUSES.blocked, label: 'Paused' };
  return statusOf(row.status, { unmerged });
}

/** {@link planLookOf} for the row's own state, where it stands in its group for a subtask: the subtask says the rest. */
export function planRowLook(entry: PlanListRow<unknown>): StatusLook {
  return entry.forSubtask ? statusOf(entry.row.status, { unmerged: entry.unmerged }) : planLookOf(entry);
}

/** A row's few words on its state: who asks, what it waits for, how long it has been quiet. */
export function planRowLine(entry: PlanListRow<{ id: string }>, look: StatusLook, idleSince?: string | null): string {
  const { row, asks } = entry;
  if (entry.waitsText) return `${taskStatusLabel('awaiting')} · ${entry.waitsText}`;
  if (asks) return [taskStatusLabel('awaiting'), asks.plan.taskId !== entry.task.id && `in ${asks.plan.title}`].filter(Boolean).join(' · ');
  if (entry.standing === 'with-planner' || entry.standing === 'over') return row.status === 'skipped' ? statusLineOf(row, look) : look.label;
  if (entry.standing === 'waits' && row.conflict?.resolver) return `${row.awaiting ?? 'Merge conflict'}, ${row.conflict.resolver} is on it`;
  if (entry.standing === 'waits' && row.status === 'awaiting') return [row.awaiting, row.resumes?.replace(/^R/, 'r')].filter(Boolean).join(', ');
  const waits = row.waitsForApproval || row.holdReason || row.roomWait ? null : waitsForLabel(entry.waitsFor);
  return waits ?? statusLineOf(row, look, idleSince);
}

/** The words a heading over the row, or the row's own mark, has said already. */
const SAID: ReadonlySet<string> = new Set([STATUSES['needs-you'].label, STATUSES.running.label, STATUSES['not-started'].label, STATUSES.passed.label]);
/** That it asks something: its Answer says so. */
const ASKS = awaitingLabel({ status: 'awaiting_user', awaitingReason: 'checkpoint' });

/** What a row still has to say of its state: its line less a word that adds nothing. */
export function rowWords(line: string): string {
  const [first = '', ...more] = line.split(' · ');
  return SAID.has(first) ? more.filter((word) => word !== ASKS).join(' · ') : line;
}

/** What the plan's list is narrowed to, told by the host that draws the filter: the desktop's panel or the phone's screen. */
export const PlanFilterContext = createContext<PlanListFilter | undefined>(undefined);

/** Lifts the filter, for a host that brings a task into view whatever the list was narrowed to. */
export const LiftPlanFilterContext = createContext<() => void>(() => undefined);

/** Opens the host's list of what needs the person, for a wait no row can answer; null where a host has none to open. */
export const OpenNeedsYouContext = createContext<(() => void) | null>(null);

export function usePlanFilter(): PlanListFilter | undefined {
  return useContext(PlanFilterContext);
}
