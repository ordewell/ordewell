import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonCallResult, DaemonStatus } from '../../../shared/bridge';
import type { DaemonRequest } from '../../../shared/routes';
import { AWAY_HOLD_MS, HeldReads, NOTICE_MS } from '../heldReads';

const STARTING: DaemonStatus = { state: 'connecting', port: 3700, starting: true };
const CONNECTED: DaemonStatus = { state: 'connected', port: 3700, owned: true, daemon: { contract: 1 } };
const RECONNECTING: DaemonStatus = { state: 'reconnecting', port: 3700, attempt: 1, canStart: true };
const FAILED: DaemonStatus = { state: 'failed', port: 3700, message: 'It did not start.', logPath: '/log' };

const READ: DaemonRequest = { method: 'GET', path: '/api/files/tree' };
const FILES: DaemonCallResult = { ok: true, status: 200, data: { entries: [] } };
const REFUSED: DaemonCallResult = { ok: false, error: 'The daemon is not running.' };

/** A daemon whose state the test moves, answering as a real one would: nothing listens until it is connected. */
function daemonAt(first: DaemonStatus) {
  let status = first;
  const listeners = new Set<(status: DaemonStatus) => void>();
  const send = vi.fn(async (): Promise<DaemonCallResult> => (status.state === 'connected' ? FILES : REFUSED));
  const reads = new HeldReads({
    status: () => status,
    onStatus: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  });
  return {
    reads, send, listeners,
    become: (next: DaemonStatus) => { status = next; for (const listener of [...listeners]) listener(next); },
  };
}

/** The answer once there is one, and undefined until then. */
function watch(answer: Promise<DaemonCallResult>): { now(): Promise<DaemonCallResult | undefined> } {
  let settled: DaemonCallResult | undefined;
  void answer.then((result) => { settled = result; });
  return { now: async () => { await vi.advanceTimersByTimeAsync(0); return settled; } };
}

describe('a read asked for while the daemon is on its way', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('waits for the daemon to start, and is sent once', async () => {
    const daemon = daemonAt({ state: 'connecting', port: 3700 });
    const answer = watch(daemon.reads.call(READ, daemon.send));
    daemon.become(STARTING);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(await answer.now()).toBeUndefined();
    expect(daemon.send).not.toHaveBeenCalled();
    daemon.become(CONNECTED);
    expect(await answer.now()).toEqual(FILES);
    expect(daemon.send).toHaveBeenCalledTimes(1);
  });

  it('fails as soon as the daemon could not start', async () => {
    const daemon = daemonAt(STARTING);
    const answer = watch(daemon.reads.call(READ, daemon.send));
    daemon.become(FAILED);
    await vi.advanceTimersByTimeAsync(NOTICE_MS);
    expect(await answer.now()).toEqual(REFUSED);
  });

  it('is asked again when the daemon went away under it and came back', async () => {
    const daemon = daemonAt(CONNECTED);
    // The process is gone a moment before main hears of it.
    daemon.send.mockResolvedValueOnce(REFUSED);
    const answer = watch(daemon.reads.call(READ, daemon.send));
    expect(await answer.now()).toBeUndefined();
    daemon.become(STARTING);
    daemon.become(CONNECTED);
    expect(await answer.now()).toEqual(FILES);
    expect(daemon.send).toHaveBeenCalledTimes(2);
  });

  it('gives up on a daemon that stays away, and holds no later read for it', async () => {
    const daemon = daemonAt(CONNECTED);
    const first = watch(daemon.reads.call(READ, async () => { daemon.become(RECONNECTING); return REFUSED; }));
    await vi.advanceTimersByTimeAsync(AWAY_HOLD_MS - 1);
    expect(await first.now()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(await first.now()).toEqual(REFUSED);
    daemon.become({ ...RECONNECTING, attempt: 6 });
    const later = watch(daemon.reads.call(READ, daemon.send));
    expect(await later.now()).toEqual(REFUSED);
  });

  it('passes on what a daemon that is there answers, and a failure it does not explain, without asking twice', async () => {
    const daemon = daemonAt(CONNECTED);
    const refusal: DaemonCallResult = { ok: false, status: 404, error: 'No such path.' };
    daemon.send.mockResolvedValue(refusal);
    expect(await watch(daemon.reads.call(READ, daemon.send)).now()).toEqual(refusal);
    expect(daemon.send).toHaveBeenCalledTimes(1);
    const silent: DaemonCallResult = { ok: false, error: 'The daemon did not answer in time.' };
    daemon.send.mockClear().mockResolvedValue(silent);
    const answer = watch(daemon.reads.call(READ, daemon.send));
    // A heartbeat says connected again, which is no daemon coming back.
    daemon.become(CONNECTED);
    await vi.advanceTimersByTimeAsync(NOTICE_MS);
    expect(await answer.now()).toEqual(silent);
    expect(daemon.send).toHaveBeenCalledTimes(1);
  });

  it('never holds or repeats a write', async () => {
    const daemon = daemonAt(STARTING);
    expect(await watch(daemon.reads.call({ method: 'POST', path: '/api/git/commit', body: '{}' }, daemon.send)).now()).toEqual(REFUSED);
    expect(daemon.send).toHaveBeenCalledTimes(1);
  });
});
