import { useEffect, useRef, useState } from 'react';

const listeners = new Set<() => void>();
let stop: (() => void) | undefined;

/** One listener on main's pushes for the window, however many views wait: a Changes list has one per task. */
function onDaemonReturn(listener: () => void): () => void {
  listeners.add(listener);
  if (!stop) {
    // Main also pushes `connected` at each heartbeat, which is no return: only one after another state is.
    let away = false;
    stop = window.ordewell?.daemon?.onStatus?.(({ state }) => {
      const returned = state === 'connected' && away;
      away = state !== 'connected';
      if (returned) for (const each of [...listeners]) each();
    });
    void window.ordewell?.daemon?.status?.().then(({ state }) => { if (state !== 'connected') away = true; }, () => undefined);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    stop?.();
    stop = undefined;
  };
}

/**
 * Counts the times the daemon came back while this view's read stood failed,
 * for the effect that reads to depend on: a read that failed because the
 * daemon was away is made again by itself, once for each return. A read that
 * succeeded is left alone. Main holds the reads made while the daemon is
 * starting (main/daemon/heldReads.ts), so what is left to fail is a daemon
 * that could not start or stayed away.
 */
export function useDaemonReturns(failed: boolean): number {
  const [returns, setReturns] = useState(0);
  const now = useRef(failed);
  now.current = failed;
  useEffect(() => onDaemonReturn(() => { if (now.current) setReturns((count) => count + 1); }), []);
  return returns;
}
