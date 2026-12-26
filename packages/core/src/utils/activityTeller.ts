/** The least time between two words of the same surface that somebody is there (ADR-0088). */
export const ACTIVE_EVERY_MS = 30_000;

/**
 * Tells the daemon that somebody is using this surface, which keeps the
 * computer's phones quiet: at the first sign, then at most every
 * {@link ACTIVE_EVERY_MS} however often it is called. A daemon that is not
 * there, or is older than the route, costs nothing but the call.
 */
export function activityTeller(tell: () => Promise<unknown>): () => void {
  let last = -Infinity;
  return () => {
    const now = performance.now();
    if (now - last < ACTIVE_EVERY_MS) return;
    last = now;
    void (async () => tell())().catch(() => undefined);
  };
}
