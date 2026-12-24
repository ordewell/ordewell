import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withinDaemonTime } from '../daemonLimit';

function connection(state: string) {
  const listeners = new Set<(status: { state: string }) => void>();
  return {
    listeners,
    status: async () => ({ state }),
    onStatus: (listener: (status: { state: string }) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    become: (next: string) => { state = next; for (const listener of [...listeners]) listener({ state }); },
  };
}

/** A read nobody answers, and whether it has been given up. */
function unanswered(at: ReturnType<typeof connection>) {
  const failed = vi.fn();
  withinDaemonTime(at, new Promise<never>(() => undefined), 15_000, 'too late').catch((error: Error) => failed(error.message));
  return failed;
}

describe('the time a daemon has to answer', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('starts when the daemon is up, however long it took to start', async () => {
    const at = connection('connecting');
    const failed = unanswered(at);
    await vi.advanceTimersByTimeAsync(29_000);
    at.become('connected');
    await vi.advanceTimersByTimeAsync(14_999);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(failed).toHaveBeenCalledWith('too late');
    expect(at.listeners.size).toBe(0);
  });

  it('is not extended by the heartbeats of a daemon that is up', async () => {
    const at = connection('connected');
    const failed = unanswered(at);
    for (let beat = 0; beat < 3; beat++) { await vi.advanceTimersByTimeAsync(5_000); at.become('connected'); }
    expect(failed).toHaveBeenCalledWith('too late');
  });
});
