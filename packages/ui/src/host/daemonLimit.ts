import type { DaemonConnection } from './daemonTransport';

/** What {@link withinDaemonTime} reads of a transport: where the connection stands, and each change of it. */
export interface WatchedConnection {
  status(): Promise<DaemonConnection>;
  onStatus(listener: (status: DaemonConnection) => void): () => void;
}

/**
 * `promise`, or a failure saying `late` once the daemon has had `ms` to answer.
 * Only a daemon that is there is on the clock: a transport may hold a read
 * while its daemon starts (the desktop's main does), so the time runs anew
 * once it is connected, and does not run out while it is still connecting.
 */
export function withinDaemonTime<T>(connection: WatchedConnection, promise: Promise<T>, ms: number, late: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let state: string | undefined;
  let off: (() => void) | undefined;
  const limit = new Promise<never>((_, reject) => {
    const arm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => { if (state === 'connecting') arm(); else reject(new Error(late)); }, ms);
    };
    arm();
    off = connection.onStatus((next) => {
      // A heartbeat says connected again, which gives no more time.
      const arrived = next.state === 'connected' && state !== undefined && state !== 'connected';
      state = next.state;
      if (arrived) arm();
    });
    void connection.status().then((first) => { state ??= first.state; }, () => undefined);
  });
  return Promise.race([promise, limit]).finally(() => { clearTimeout(timer); off?.(); });
}
