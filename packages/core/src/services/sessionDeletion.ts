import type { SessionMeta } from '../models/Session';
import { flattenTasks, waitsForApproval, type LegacyPlanState } from '../models/Task';
import { lastOpenedTimes, opensRecordedSince } from '../utils/sessionOpened';
import { listPins, pinsRecordedSince } from '../utils/sessionPins';
import { mayHaveChildSessions, readSession, savedCopies } from '../utils/sessionStore';

/*
 * Which sessions the user's `sessionDeletionDays` lets a sweep delete
 * (ADR-0030). It takes the conversation, the reports and the saved patches for
 * good, so every rule fails closed: one that cannot be checked keeps the session.
 */

/** The user's choice to delete unused sessions, as it is in force. */
export interface SessionDeletion {
  days: number;
  /** When the user chose that number: no day before it counts. */
  since: Date;
  /** The file the days are counted in (`deletionClock`). */
  clock: string;
}

/** Whether every time the session was used, as far as `meta` says, is `cutoff` or earlier. */
export function lastUsedBy(meta: SessionMeta, cutoff: Date): boolean {
  return [meta.createdAt, meta.updatedAt, ...(meta.lastOpenedAt === undefined ? [] : [meta.lastOpenedAt])]
    // A time that does not parse is NaN, which is by no cutoff.
    .every((at) => Date.parse(at) <= cutoff.getTime());
}

/**
 * Whether the session may be deleted as an unused one, read afresh from disk
 * each time it is asked: nobody holds it, it is not pinned, nothing used it
 * since `cutoff` and the records that would show it are whole, and nothing in
 * it is unfinished or waits for the user.
 */
export function deletable(sessionId: string, workspace: string, cutoff: Date, held: (sessionId: string, plan: LegacyPlanState) => boolean): boolean {
  try {
    const saved = readSession(sessionId, workspace);
    if (!saved || held(sessionId, saved.plan)) return false;
    // The pins first: a damaged list is moved aside as it is read, which the check of the record then sees.
    if (listPins(workspace).includes(sessionId)) return false;
    if (!pinsRecordedSince(workspace, cutoff) || !opensRecordedSince(workspace, cutoff)) return false;
    const lastOpenedAt = lastOpenedTimes(workspace)[sessionId] ?? saved.meta.lastOpenedAt;
    if (!lastUsedBy({ ...saved.meta, lastOpenedAt }, cutoff)) return false;
    if (mayHaveChildSessions(sessionId, workspace)) return false;
    // As saved too, and every copy: a load has already settled a task a dead host left at work, and a delete takes them all.
    return [saved, ...savedCopies(sessionId, workspace)].every(({ meta, plan }) => lastUsedBy(meta, cutoff) && nothingWaits(plan));
  } catch {
    return false;
  }
}

/** No run the user may still want, no task at work or waiting for them, and no message unanswered. */
function nothingWaits(plan: LegacyPlanState): boolean {
  if (plan.isolation?.run || (plan.pendingTurns ?? []).length > 0 || (plan.queuedMessages ?? []).length > 0) return false;
  return !flattenTasks(plan.tasks).some((task) => task.status === 'in_progress' || task.status === 'awaiting_user' || waitsForApproval(task, plan));
}
