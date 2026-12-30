import { asksBelow, blockedByLabel, holdLabel, planStanding, progressText, quietFor, redoneByLabel, waitsForLabel, type ChildPlanEntry, type PlanListRow, type TaskRowView, type TaskStatusKind, type TreePlanRow } from '@ordewell/core';
import { sanitize } from './ansi';
import type { TaskView } from './state';

/** The few words a one-line row has room for: what its group and its mark have not said. */
export interface RowWords {
  /** The mark it is drawn with, so its shape never disagrees with the group over it. */
  mark: TaskStatusKind;
  /** "12 of 30"; '' where nothing is inside it. */
  progress: string;
  text: string;
}

/** A row's words run on inside a line, so core's sentence-case labels lose their capital. */
export const inRow = (label: string): string => label.charAt(0).toLowerCase() + label.slice(1);

const oneLine = (text: string): string => sanitize(text).replace(/\s+/g, ' ').trim();

const inside = (failed: number): string => (failed > 0 ? `${failed} failed inside` : '');

/** A task a restart cut did not fail: it waits to be taken up again. */
const markOf = (row: TaskRowView): TaskStatusKind => (row.interrupted && row.status === 'failed' ? 'awaiting' : row.status);

/** How a loop's check stands: "round 2 of 3". */
const rounds = (row: TaskRowView): string => (row.loop?.role === 'check' && row.loop.state !== 'ended' ? inRow(row.loop.label) : '');

/** What a running row says past "running". */
function atWork(row: TaskRowView, task: TaskView, now: number): string {
  if (row.approvals) return inRow(row.approvals);
  if (row.status === 'quiet') return quietFor(task.idleSince, now) || 'quiet';
  if (row.delegated?.stopping) return inRow(row.delegated.stopping);
  const said = row.receipt ?? row.attaching ?? row.runningLong;
  return said ? inRow(said) : row.repairing ? 'repairing a conflict' : rounds(row);
}

/** Why it does not run yet. */
function ahead(row: TaskRowView, waitsFor: readonly string[]): string {
  if (row.conflict?.resolver) return `merge conflict, ${row.conflict.resolver} is on it`;
  if (row.repairWaiting) return inRow(row.repairWaiting.label);
  if (row.redoneBy) return inRow(redoneByLabel(row.redoneBy));
  if (row.status === 'awaiting') return [row.awaiting, row.resumes].flatMap((said) => (said ? [inRow(said)] : [])).join(', ');
  if (row.waitsForApproval) return inRow(row.waitsForApproval);
  if (row.holdReason) return inRow(holdLabel(row.holdReason));
  if (row.mergeGate) return `waits for the merge of ${row.mergeGate.join(', ')}`;
  if (row.roomWait) return inRow(row.roomWait);
  if (row.loop?.role === 'check' && row.loop.state !== 'waiting') return rounds(row);
  if (row.blockedBy) return inRow(blockedByLabel(row.blockedBy));
  const waits = waitsForLabel(waitsFor);
  if (waits) return inRow(waits);
  return row.assignmentFlag ? inRow(row.assignmentFlag) : row.loop ? inRow(row.loop.label) : '';
}

function ownWords(row: TaskRowView, task: TaskView, waitsFor: readonly string[], now: number): string {
  switch (row.status) {
    case 'done': return rounds(row);
    case 'failed': return row.redoneBy ? inRow(redoneByLabel(row.redoneBy)) : rounds(row) || (row.interrupted ? 'interrupted' : 'failed');
    case 'skipped': return 'skipped';
    case 'running':
    case 'quiet': return atWork(row, task, now);
    default: return ahead(row, waitsFor);
  }
}

/** A top-level row, by why it stands where it does; the same words Desktop and the phone say. */
export function listRowWords(entry: PlanListRow<TaskView>, row: TaskRowView, now: number): RowWords {
  const { standing, task, asks } = entry;
  const say = (mark: TaskStatusKind, text: string): RowWords => ({
    mark, progress: entry.progress ?? '', text: [text, inside(entry.failedInside)].filter(Boolean).join(' · '),
  });
  // Its subtask, right under it, says why.
  if (entry.forSubtask) return say(markOf(row), entry.waitsText ?? ownWords(row, task, entry.waitsFor, now));
  if (asks && asks.plan.taskId !== task.id) return say('awaiting', [entry.waitsText, `in ${oneLine(asks.plan.title)}`].filter(Boolean).join(' '));
  if (standing === 'asks') return say('awaiting', entry.waitsText ?? (asks ? 'a question inside' : ownWords(row, task, entry.waitsFor, now) || 'waits for you'));
  if (standing === 'stuck') return say(row.status === 'failed' ? markOf(row) : 'awaiting', entry.waitsText ?? (ownWords(row, task, entry.waitsFor, now) || 'waits for you'));
  if (standing === 'with-planner') return say(row.status === 'failed' ? 'failed' : 'running', row.status === 'failed' ? 'failed, its planner is on it' : inRow(entry.answeredBy ?? 'With its planner'));
  if (standing === 'over') {
    if (entry.unmerged) return say('done', 'waits for merge');
    return row.status === 'done' || row.status === 'skipped' || row.status === 'failed' ? say(markOf(row), ownWords(row, task, [], now)) : say('todo', row.status === 'awaiting' ? 'not finished' : 'not run');
  }
  // What goes on by itself asks for nobody.
  return say(standing === 'waits' && (row.status === 'awaiting' || row.status === 'blocked') ? 'todo' : markOf(row), ownWords(row, task, entry.waitsFor, now));
}

/** A subtask under its parent. */
export function subRowWords(row: TaskRowView, task: TaskView, now: number): RowWords {
  return { mark: markOf(row), progress: row.delegated?.progress ?? '', text: ownWords(row, task, [], now) };
}

/** A subplanner inside another, by what its own row said when last read, else by what the tree tells. */
export function planRowWords(plan: ChildPlanEntry, tree: readonly ChildPlanEntry[], read: TreePlanRow | undefined): RowWords {
  const asks = asksBelow(plan, tree);
  const { standing, kind } = planStanding(plan, read, asks !== undefined);
  const said = asks ? (asks.plan === plan ? 'needs you' : `needs you in ${oneLine(asks.plan.title)}`)
    : standing === 'waits' ? `waits for ${oneLine(read?.waitsFor ?? '')}`
      : kind === 'failed' || kind === 'skipped' ? kind : '';
  return { mark: kind, progress: progressText(read?.tasks) ?? '', text: [said, inside(read?.tasks?.failed ?? 0)].filter(Boolean).join(' · ') };
}
