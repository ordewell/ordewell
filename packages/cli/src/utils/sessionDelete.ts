/** Deleting a saved session by hand: the rules the terminal app and `ordewell sessions delete` share. */
import { describeHolder, type SessionListEntry } from '@ordewell/core';

export const SESSION_PREFIX = 'session-';

/** The sessions part of an id can mean: the tail `ordewell status` prints, or the start of what follows `session-`. */
export function sessionIdMatches(id: string, ids: Iterable<string>): string[] {
  const matches = new Set<string>();
  for (const full of ids) {
    if (full.endsWith(id) || (full.startsWith(SESSION_PREFIX) && full.slice(SESSION_PREFIX.length).startsWith(id))) matches.add(full);
  }
  return [...matches];
}

/**
 * The session a typed id means for a delete. A full id, or one nothing matches,
 * is returned as typed for the daemon to accept or refuse; any other
 * `sessionId` than the one typed has to be asked about first.
 */
export function resolveDeleteId(typed: string, ids: Iterable<string>): { sessionId: string } | { error: string } {
  const matches = sessionIdMatches(typed, ids);
  if (matches.length > 1) return { error: `Could not delete ${typed}: "${typed}" matches more than one session (${matches.join(', ')}).` };
  return { sessionId: matches[0] ?? typed };
}

/** What to ask before a session is deleted, or why there is nothing to ask. */
export function deleteSessionQuestion(
  sessionId: string,
  session: Pick<SessionListEntry, 'run' | 'planner' | 'heldBy'> | undefined,
): { refusal: string } | { message: string } {
  // The daemon refuses to delete a run another process has at work (ADR-0049 L8), so there is nothing to ask.
  const elsewhere = session?.run !== undefined ? session.heldBy : undefined;
  if (elsewhere) return { refusal: `Session ${sessionId.slice(-8)} is running in ${describeHolder(elsewhere)}. Stop it there first, then delete it.` };
  // A running one or an answering planner says deleting stops it.
  if (session?.run !== undefined) return { message: 'It is running now. Deleting stops the run and removes its plan and conversation for good.' };
  if (session?.planner !== undefined) return { message: 'The planner is answering now. Deleting stops it and removes its plan and conversation for good.' };
  return { message: 'Its plan and conversation are removed for good.' };
}
