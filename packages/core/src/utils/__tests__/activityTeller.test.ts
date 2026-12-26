import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { activityTeller } from '../activityTeller';

beforeEach(() => { vi.useFakeTimers({ toFake: ['performance'] }); });
afterEach(() => { vi.useRealTimers(); });

it('tells at once, then at most every 30 seconds', () => {
  const tell = vi.fn(async () => undefined);
  const used = activityTeller(tell);
  for (let i = 0; i < 50; i++) used();
  expect(tell).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(29_000);
  used();
  expect(tell).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1_000);
  used();
  expect(tell).toHaveBeenCalledTimes(2);
});

it.each([['refuses', async () => { throw new Error('no'); }], ['throws', () => { throw new Error('no'); }]])('minds nothing when the daemon %s', async (_what, tell) => {
  expect(activityTeller(tell)).not.toThrow();
  await new Promise((resolve) => { setImmediate(resolve); });
});
