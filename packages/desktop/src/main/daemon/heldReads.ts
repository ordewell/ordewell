import type { DaemonCallResult, DaemonStatus } from '../../shared/bridge';
import type { DaemonRequest } from '../../shared/routes';

/** How long a daemon that went away may take to come back before a read says so. */
export const AWAY_HOLD_MS = 10_000;
/** How long a failed read waits for main to hear that the daemon it asked is gone. */
export const NOTICE_MS = 1_000;
/** A daemon that keeps going away fails the read rather than have it asked for ever. */
const MAX_SENDS = 3;

/** The connection reads wait on: this machine's daemon, or a remote window's. */
export interface WatchedDaemon {
  status(): DaemonStatus;
  onStatus(listener: (status: DaemonStatus) => void): unknown;
}

/**
 * A window's reads, held while their daemon is on its way. A view asks when it
 * opens, which a window restored at launch does before the daemon is up; sent
 * then, the read fails and the view keeps the failure. Held, the view shows
 * its loading state and fills in when the daemon answers, whichever view it is.
 *
 * Only a wait that ends is waited out: a start ends connected or failed, and a
 * daemon that went away is given {@link AWAY_HOLD_MS}, once, so that every
 * read after it fails at once. A write is never held or repeated: it is the
 * user's act of that moment, and the daemon may have done it before it went.
 */
export class HeldReads {
  private readonly changed = new Set<() => void>();
  /** When the daemon now being reconnected to went away. */
  private awaySince: number | undefined;

  constructor(private readonly daemon: WatchedDaemon) {
    daemon.onStatus((status) => {
      this.awaySince = status.state === 'reconnecting' ? this.awaySince ?? Date.now() : undefined;
      for (const listener of [...this.changed]) listener();
    });
  }

  async call(request: DaemonRequest, send: () => Promise<DaemonCallResult>): Promise<DaemonCallResult> {
    if (request.method !== 'GET') return send();
    for (let sends = 1; ; sends++) {
      if (this.holdMs() !== undefined) await this.until(() => this.holdMs() === undefined, () => this.holdMs());
      const result = await send();
      // An answer from the daemon, whatever it says, is the read's.
      if (result.ok || result.status !== undefined || sends === MAX_SENDS) return result;
      // The process is gone a moment before main hears of it; a daemon that stays connected failed the read for another reason.
      if (this.daemon.status().state === 'connected' && !await this.until(() => this.daemon.status().state !== 'connected', () => NOTICE_MS)) return result;
      const { state } = this.daemon.status();
      if (state !== 'connected' && this.holdMs() === undefined) return result;
    }
  }

  /** How long a read sent now waits at most, or undefined when it does not wait. */
  private holdMs(): number | undefined {
    const { state } = this.daemon.status();
    if (state === 'connecting') return Number.POSITIVE_INFINITY;
    if (state !== 'reconnecting') return undefined;
    const left = AWAY_HOLD_MS - (Date.now() - (this.awaySince ?? Date.now()));
    return left > 0 ? left : undefined;
  }

  /** Settles true at the first status change that makes `done` so, or false once `within` ms, asked again at each change, have passed. */
  private until(done: () => boolean, within: () => number | undefined): Promise<boolean> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (value: boolean): void => {
        clearTimeout(timer);
        this.changed.delete(check);
        resolve(value);
      };
      const arm = (): void => {
        clearTimeout(timer);
        const ms = within();
        if (ms !== undefined && Number.isFinite(ms)) timer = setTimeout(() => settle(false), ms);
      };
      const check = (): void => { if (done()) settle(true); else arm(); };
      this.changed.add(check);
      arm();
    });
  }
}
