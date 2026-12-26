import { describe, expect, it } from 'vitest';
import { semaphore } from '../semaphore';

const flushed = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Work that runs until its turn in `ends` is called. */
function held() {
  const ends: (() => void)[] = [];
  return { ends, run: () => new Promise<string>((resolve) => { ends.push(() => resolve('ran')); }) };
}

describe('semaphore', () => {
  it('hands a place to what waits, so one asked for meanwhile does not take the limit past itself', async () => {
    const place = semaphore(1);
    const { ends, run } = held();
    const first = place(undefined, run, () => 'stopped');
    const second = place(undefined, run, () => 'stopped');
    ends[0]();
    const third = first.then(() => place(undefined, run, () => 'stopped'));
    await flushed();
    expect(ends).toHaveLength(2);
    ends[1]();
    expect(await second).toBe('ran');
    await flushed();
    ends[2]();
    expect(await third).toBe('ran');
  });

  it('gives its place back when the work throws, and runs nothing for what was aborted before it asked', async () => {
    const place = semaphore(1);
    await expect(place(undefined, () => Promise.reject(new Error('broke')), () => 'stopped')).rejects.toThrow('broke');
    const aborted = AbortSignal.abort();
    expect(await place(aborted, () => Promise.resolve('ran'), () => 'stopped')).toBe('stopped');
    const { ends, run } = held();
    const live = place(undefined, run, () => 'stopped');
    expect(await place(aborted, () => Promise.resolve('ran'), () => 'stopped')).toBe('stopped');
    ends[0]();
    expect(await live).toBe('ran');
  });
});
