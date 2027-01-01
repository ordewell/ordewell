import type { AwaitingReason, Verdict } from '../models/Task';
import type { RepairWait } from '../interfaces/IWorktreeIsolation';
import { isInterrupted } from '../models/cutReasons';

/**
 * What a row's status means to a reader, before any surface picks a word,
 * icon or colour for it. `quiet` is a running task whose runner has printed
 * nothing for a while — the status is still `in_progress`, so only the row,
 * never the store, tells the two apart. `interrupted` is stored as failed,
 * and only its verdict says a restart cut it (ADR-0081).
 */
export type TaskStatusKind = 'todo' | 'running' | 'quiet' | 'awaiting' | 'blocked' | 'interrupted' | 'failed' | 'skipped' | 'done';

/** Ended short of passing, failed or cut off: what a surface offers and where it puts the task is the same for both. */
export const endedShort = (kind: TaskStatusKind): boolean => kind === 'failed' || kind === 'interrupted';

/** A task with a runner live behind it. `in_progress` is the store's own status. */
export const isTaskRunning = (task: { status: string }): boolean =>
  task.status === 'in_progress' || task.status === 'running';

/** Statuses of a task that has not started: what can still be started by hand, or flipped between change and ops (ADR-0020). */
export const NOT_STARTED: ReadonlySet<string> = new Set(['pending', 'approved', 'blocked']);

export function taskStatusKind(task: { status: string; idleSince?: string | null; verdict?: { reason?: string } | null }): TaskStatusKind {
  switch (task.status) {
    case 'completed': return 'done';
    case 'failed': return isInterrupted(task) ? 'interrupted' : 'failed';
    case 'skipped': return 'skipped';
    case 'blocked': return 'blocked';
    case 'awaiting_user': return 'awaiting';
  }
  if (!isTaskRunning(task)) return 'todo';
  return task.status === 'in_progress' && task.idleSince ? 'quiet' : 'running';
}

/** The word for a running task whose runner has printed nothing for a while (`quiet`): most often long work, so it is no alarm. */
export const QUIET_LABEL = 'Quiet';

/** "quiet for 12 min", in whole minutes and then hours; '' where the clock cannot say. */
export function quietFor(idleSince: string | null | undefined, now: number): string {
  const minutes = idleSince ? Math.floor((now - Date.parse(idleSince)) / 60_000) : NaN;
  if (!(minutes >= 0)) return '';
  return minutes < 60 ? `quiet for ${Math.max(1, minutes)} min` : `quiet for ${Math.floor(minutes / 60)} h`;
}

const STATUS_LABELS: Record<TaskStatusKind, string> = {
  todo: 'Not started',
  running: 'Running',
  quiet: QUIET_LABEL,
  awaiting: 'Needs you',
  blocked: 'Blocked',
  interrupted: 'Interrupted',
  failed: 'Failed',
  skipped: 'Skipped',
  done: 'Passed',
};

/** The one word for a status, on every surface (docs/desktop/design.md, Status vocabulary). */
export function taskStatusLabel(kind: TaskStatusKind): string {
  return STATUS_LABELS[kind];
}

const AWAITING_LABELS: Record<AwaitingReason, string> = {
  input: 'Waiting for your input',
  checkpoint: 'Checkpoint',
  'question-lost': 'Question lost in a restart',
  conflict: 'Merge conflict',
  'landing-failed': 'Work could not land',
  'files-changed': 'Changed tracked files',
  'usage-limit': 'Paused on a usage limit',
  'turn-failed': 'Its turn failed',
};

/** What an awaiting_user task waits on (ADR-0018, W1); null when no reason was saved. */
export function awaitingLabel(task: { status: string; awaitingReason?: AwaitingReason; atLimit?: true }): string | null {
  if (task.status === 'awaiting_user' && task.atLimit) return 'Token limit reached';
  return task.status === 'awaiting_user' && task.awaitingReason ? AWAITING_LABELS[task.awaitingReason] : null;
}

const REPAIR_WAIT_LABELS: Record<RepairWait, string> = {
  slot: 'Repair waits for a free slot',
  planner: 'Repair waits for the planner\'s turn to end',
  'usage-limit': 'Repair waits for its runner\'s usage limit to reset',
};

/** A conflict repair that will start by itself (ADR-0015): progress, in words that ask nothing of the user. */
export function repairWaitLabel(wait: RepairWait): string {
  return REPAIR_WAIT_LABELS[wait];
}

/** "Blocked by #1, #2.1": the failed tasks a blocked task waits on, by reference (ADR-0034). */
export function blockedByLabel(refs: readonly string[]): string {
  return `Blocked by ${refs.join(', ')}`;
}

/** "Being redone by #4": the task the planner linked to redo this one, while that is still to pass (ADR-0053). */
export function redoneByLabel(ref: string): string {
  return `Being redone by ${ref}`;
}

/** "On hold: could not connect to Ordewell's tools; start it again": why a task is out of the scheduler. */
export function holdLabel(reason: string): string {
  return `On hold: ${reason}`;
}

/** "Skipped: no GPU on this host", or "Skipped" when no reason was given. */
export function skippedLabel(reason: string | null): string {
  return reason ? `Skipped: ${reason}` : 'Skipped';
}

/**
 * A task added after the user approved the plan, which the scheduler leaves
 * for them (ADR-0035). Not a runner approval: nothing has started, so no
 * runner is asking anything.
 */
export const WAITS_FOR_APPROVAL_LABEL = 'Waits for your approval';

/** What a ready task in a tree of plans waits for, with nothing else holding it (ADR-0056 M5). */
export const ROOM_WAIT_LABELS = { budget: 'Waits for budget', place: 'Waits for a free place' } as const;

export type RoomWait = keyof typeof ROOM_WAIT_LABELS;

const RECEIPT_LABELS: Record<NonNullable<Verdict['reported']>, string> = {
  done: 'Completion received',
  failed: 'Failure report received',
  blocked: 'Blocked report received',
};

/**
 * That a running task's runner reported through `task_complete` and its
 * attempt is winding down (ADR-0018, L1); null otherwise. Worded as received,
 * never as passed: the verdict, and what it lands, come after.
 */
export function receiptLabel(task: { status: string; completionReceived?: Verdict['reported'] }): string | null {
  return isTaskRunning(task) && task.completionReceived ? RECEIPT_LABELS[task.completionReceived] : null;
}

/**
 * That a running task's runner is up and has not yet reported Ordewell's
 * tools connected (ADR-0025), on its first spawn or its one respawn; null
 * otherwise. Nothing was sent to it, and no person is being asked anything.
 */
export function attachingLabel(task: { status: string; attaching?: 1 | 2 }): string | null {
  if (!isTaskRunning(task) || !task.attaching) return null;
  return task.attaching === 2 ? "Connecting Ordewell's tools, retry" : "Connecting Ordewell's tools";
}

/**
 * That a running attempt has run long, its runner's context compacted on
 * its own or grew large, or one of its tool calls hangs (ADR-0018 W1); null otherwise. Advice, as a quiet task's flag is:
 * the task still runs, and nothing about it was decided.
 */
export function runningLongLabel(task: { status: string; runningLong?: { compactions: number } | null }): string | null {
  if (!isTaskRunning(task) || !task.runningLong) return null;
  const { compactions } = task.runningLong;
  if (compactions === 0) return 'Running long';
  return `Running long, context compacted ${compactions === 1 ? 'once' : `${compactions} times`}`;
}

/** Runner requests a task waits on (ADR-0018, A1); null when none do. */
export function approvalLabel(count: number | undefined): string | null {
  if (!count) return null;
  return count > 1 ? `Waiting for approval (${count})` : 'Waiting for approval';
}

/**
 * When a paused task resumes, as a reader's clock shows it: "8:10pm", or
 * "Oct 14, 8:10pm" when it is not today. Read in the local time zone of
 * whoever formats it.
 */
export function resumeTime(at: Date, now: Date = new Date()): string {
  const clock = at.toLocaleTimeString('en-US', { hour: 'numeric', minute: at.getMinutes() === 0 ? undefined : '2-digit', hour12: true })
    .replace(/[ \u202f]([AP]M)$/i, (_m, meridiem: string) => meridiem.toLowerCase());
  if (at.toDateString() === now.toDateString()) return clock;
  return `${at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${clock}`;
}

/**
 * "Resumes at 8:10pm" for a task paused on a usage limit that resumes on its
 * own, "Retrying at 8:10pm" for one whose failed turn is tried again on its
 * own; null for any other.
 */
export function resumeLabel(task: { status: string; awaitingReason?: AwaitingReason; resumeAt?: string | null }, now: Date = new Date()): string | null {
  if (task.status !== 'awaiting_user' || (task.awaitingReason !== 'usage-limit' && task.awaitingReason !== 'turn-failed') || !task.resumeAt) return null;
  const at = new Date(task.resumeAt);
  if (Number.isNaN(at.getTime())) return null;
  return `${task.awaitingReason === 'turn-failed' ? 'Retrying' : 'Resumes'} at ${resumeTime(at, now)}`;
}
