import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exitWhenIdle, IDLE_POLL_MS } from '../idleExit';

// A daemon a TUI left running exits by itself once its run has ended and no
// client is connected (ADR-0084 M7).
describe('exitWhenIdle', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function watched(initial: { client?: boolean; work?: boolean } = {}) {
    const state = { client: initial.client ?? false, work: initial.work ?? false };
    const exit = vi.fn();
    exitWhenIdle({ inUse: () => state.client || state.work, exit });
    return { state, exit };
  }

  it('exits once nothing uses it', async () => {
    const { exit } = watched();

    await vi.advanceTimersByTimeAsync(IDLE_POLL_MS * 2);

    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('stays while work is under way, and exits after it ends', async () => {
    const { state, exit } = watched({ work: true });
    await vi.advanceTimersByTimeAsync(IDLE_POLL_MS * 10);
    expect(exit).not.toHaveBeenCalled();

    state.work = false;
    await vi.advanceTimersByTimeAsync(IDLE_POLL_MS * 2);

    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('rides out a moment with nothing under way, as between a run and the planner turn it wakes', async () => {
    const { state, exit } = watched({ work: true });

    for (let i = 0; i < 4; i++) {
      state.work = false;
      await vi.advanceTimersByTimeAsync(IDLE_POLL_MS);
      state.work = true;
      await vi.advanceTimersByTimeAsync(IDLE_POLL_MS);
    }

    expect(exit).not.toHaveBeenCalled();
  });
});
