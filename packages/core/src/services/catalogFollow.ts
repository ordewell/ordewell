import type { ModelsResponse } from '../daemonContract';

/** How long between two reads of a catalog still being listed; each read waits at the daemon too. */
export const CATALOG_POLL_MS = 1_000;

/** Past the slowest listing (a handshake, then a cold CLI's commands twice over); what is pending then waits for a Refresh. */
const CATALOG_POLLS = 24;

/**
 * Read again while the daemon names runners still being asked, handing each
 * answer to `apply`, until none is or `current` says a newer read took over.
 * `read` never asks for a refresh: that would start the slow runner over.
 * Answers whether the last read left none pending. Every surface draws its
 * catalog, and its runner list, this way: what the daemon holds first, then
 * each answer as it comes.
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
