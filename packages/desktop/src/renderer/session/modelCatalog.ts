import type { ModelsResponse } from '@ordewell/core';
import type { RouteParams } from '../../shared/routes';

/** How long between two reads of a catalog still being listed; each read waits at the daemon too. */
export const CATALOG_POLL_MS = 1_000;

/** Past the slowest listing (a handshake, then a cold CLI's commands twice over); what is pending then waits for a Refresh. */
const CATALOG_POLLS = 24;

/**
 * The catalog read this window makes: `partial` so one slow runner cannot hold
 * it past the window's own bound, `refresh` only for the user's own Refresh,
 * and the open session, whose own planner model it answers with (ADR-0085).
 */
export function modelsQuery(workspace: string, refresh = false, sessionId?: string): RouteParams {
  return { workspace, partial: '1', ...(refresh ? { refresh: '1' } : {}), ...(sessionId ? { sessionId } : {}) };
}

/**
 * Read again while the daemon names runners still being asked, handing each
 * answer to `apply`, until none is or `current` says a newer read took over.
 * `read` never asks for a refresh: that would start the slow runner over.
 * Answers whether the last read left none pending. The catalog and the runner
 * list are both followed this way.
 */
export async function followPendingModels<T extends Pick<ModelsResponse, 'pendingRunners'> = ModelsResponse>(
  first: T,
  { read, current, apply, pollMs = CATALOG_POLL_MS }: {
    read: () => Promise<T>;
    current: () => boolean;
    apply: (answer: T) => void;
    pollMs?: number;
  },
): Promise<boolean> {
  let answer = first;
  for (let poll = 0; answer.pendingRunners?.length && poll < CATALOG_POLLS; poll++) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    if (!current()) return false;
    answer = await read();
    if (!current()) return false;
    apply(answer);
  }
  return !answer.pendingRunners?.length;
}
