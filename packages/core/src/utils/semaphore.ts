/** Runs work at most `limit` at once, the rest in the order they asked; one aborted while it waits gives `onAbort`'s answer and takes no place. */
export type Semaphore = <T>(signal: AbortSignal | undefined, run: () => Promise<T>, onAbort: () => T) => Promise<T>;

export function semaphore(limit: number): Semaphore {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (signal, run, onAbort) => {
    if (running >= limit) {
      const placed = await new Promise<boolean>((resolve) => {
        const go = () => { signal?.removeEventListener('abort', cancel); resolve(true); };
        const cancel = () => { waiting.splice(waiting.indexOf(go), 1); resolve(false); };
        if (signal?.aborted) { resolve(false); return; }
        waiting.push(go);
        signal?.addEventListener('abort', cancel, { once: true });
      });
      if (!placed) return onAbort();
    } else {
      running++;
    }
    try {
      return signal?.aborted ? onAbort() : await run();
    } finally {
      // Handed on rather than freed, so nothing that asks meanwhile takes the place of one that waited.
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}
