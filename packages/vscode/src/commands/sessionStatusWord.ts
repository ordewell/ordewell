import { listLiveHolders, type SessionMeta } from '@ordewell/core';

/**
 * A saved session's status as its row says it, as the TUI and desktop do: a
 * plan the user ran keeps 'approved' after its run stops, ends or merges, so
 * it reads as started; a finished plan reads as settled.
 */
const SESSION_STATUS_WORD: Readonly<Record<string, string>> = {
  approved: 'started',
  completed: 'settled',
};

/** The sessions whose live holder says its run is at work, read in one pass for a picker's list. */
export function liveRunSessionIds(workspace: string): ReadonlySet<string> {
  return new Set(listLiveHolders(workspace)
    .filter(({ record }) => record.runLive === true)
    .map(({ sessionId }) => sessionId));
}

export function sessionStatusWord(session: SessionMeta, liveIds: ReadonlySet<string>): string {
  if (liveIds.has(session.id)) return 'Running';
  return SESSION_STATUS_WORD[session.status] ?? session.status;
}
