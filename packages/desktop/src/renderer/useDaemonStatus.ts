import { useEffect, useState } from 'react';
import type { DaemonStatus } from '../shared/bridge';

/**
 * What main last said, to whichever hook heard it: a view drawn again (a
 * sidebar docked by a wider window) starts from it rather than from nothing,
 * which would read as a daemon still on its way.
 */
let lastKnown: DaemonStatus | undefined;

/** Tests start from a daemon nobody has heard from. */
export function forgetDaemonStatus(): void {
  lastKnown = undefined;
}

/** The connection as main last reported it, kept current by its pushes. */
export function useDaemonStatus(): DaemonStatus | undefined {
  const [status, setStatus] = useState<DaemonStatus | undefined>(lastKnown);
  useEffect(() => {
    let live = true;
    let pushed = false;
    const off = window.ordewell.daemon.onStatus((next) => { pushed = true; lastKnown = next; setStatus(next); });
    // A push that came first is newer than this read's answer; the remembered status is not.
    void window.ordewell.daemon.status().then((first) => {
      if (!live || pushed) return;
      lastKnown = first;
      setStatus(first);
    });
    return () => { live = false; off(); };
  }, []);
  return status;
}
