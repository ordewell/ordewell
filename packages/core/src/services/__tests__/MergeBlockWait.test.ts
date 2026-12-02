import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IsolationMergeBlock } from '../../interfaces/IWorktreeIsolation';
import { blocksThatClear, MergeBlockWait } from '../MergeBlockWait';

const MINUTE = 60_000;
const offBranch: IsolationMergeBlock = { repo: 'app', reason: 'wrong-branch', files: [], expected: 'main', actual: 'elsewhere' };
const conflict: IsolationMergeBlock = { repo: 'app', reason: 'conflict', files: ['README.md'] };

beforeEach(() => { vi.useFakeTimers({ now: 0, toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

function waitOn(blocks: () => IsolationMergeBlock[] | null) {
  const looks: number[] = [];
  const cleared = vi.fn(async () => undefined);
  const wait = new MergeBlockWait({
    blocks: async () => { looks.push(Date.now() / MINUTE); return blocks(); },
    cleared,
    failed: vi.fn(),
  });
  return { wait, looks, cleared };
}

describe('which stopped merges are waited out', () => {
  it.each([
    ['off its branch', [offBranch]],
    ['mid-rebase', [{ repo: 'app', reason: 'wrong-branch', files: [], expected: 'main', rebasing: true }]],
    ['mid-merge', [{ repo: 'app', reason: 'merge-in-progress', files: [] }]],
    ['holding edits the merge changes', [{ repo: 'lib', reason: 'uncommitted-changes', files: ['a.ts'] }]],
  ] satisfies [string, IsolationMergeBlock[]][])('a repository %s', (_, blocked) => {
    expect(blocksThatClear({ outcome: 'blocked', blocked })).toEqual(blocked);
  });

  it.each([
    ['a conflict', { outcome: 'blocked', blocked: [conflict] }],
    ['a conflict beside edits', { outcome: 'blocked', blocked: [conflict, { repo: 'lib', reason: 'uncommitted-changes', files: ['a.ts'] }] }],
    ['a partial landing', { outcome: 'blocked', blocked: [{ repo: 'app', reason: 'partial-landing', files: [] }] }],
    ['a git error', { outcome: 'blocked', blocked: [{ repo: 'app', reason: 'git-error', files: [] }] }],
    ['a merge git stopped', { outcome: 'conflict', repo: 'app', files: ['README.md'] }],
    ['a merge that went ahead', { outcome: 'merged' }],
  ] as const)('not %s', (_, result) => {
    expect(blocksThatClear(result as Parameters<typeof blocksThatClear>[0])).toBeNull();
  });
});

describe('MergeBlockWait', () => {
  it('looks again after 1, 2, 4, 8, 16 minutes, then every 30, while the checkout stays as it is', async () => {
    const { wait, looks, cleared } = waitOn(() => [offBranch]);
    wait.begin([offBranch]);

    await vi.advanceTimersByTimeAsync(121 * MINUTE);

    expect(looks).toEqual([1, 3, 7, 15, 31, 61, 91, 121]);
    expect(cleared).not.toHaveBeenCalled();
    expect(wait.waiting).toEqual({ blocked: [offBranch], nextLookAt: 151 * MINUTE });
    wait.end();
  });

  it('merges at the first look that finds the checkout clear, and looks no more', async () => {
    let blocked = [offBranch];
    const { wait, looks, cleared } = waitOn(() => blocked);
    wait.begin(blocked);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    blocked = [];

    await vi.advanceTimersByTimeAsync(60 * MINUTE);

    expect(looks).toEqual([1, 3]);
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(wait.waiting).toBeNull();
  });

  it('hands a block that will not clear back to the merge, which says what it is', async () => {
    const { wait, cleared } = waitOn(() => [conflict]);
    wait.begin([offBranch]);

    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(cleared).toHaveBeenCalledTimes(1);
    expect(wait.waiting).toBeNull();
  });

  it('keeps looking when a look cannot tell or throws', async () => {
    let calls = 0;
    const failed = vi.fn();
    const wait = new MergeBlockWait({
      blocks: async () => { calls += 1; if (calls === 1) throw new Error('git went away'); return null; },
      cleared: vi.fn(async () => undefined),
      failed,
    });
    wait.begin([offBranch]);

    await vi.advanceTimersByTimeAsync(3 * MINUTE);

    expect(calls).toBe(2);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(wait.waiting).toMatchObject({ nextLookAt: 7 * MINUTE });
    wait.end();
  });

  it('does nothing more once ended, a look in flight included', async () => {
    let release: (blocks: IsolationMergeBlock[]) => void = () => undefined;
    const cleared = vi.fn(async () => undefined);
    const wait = new MergeBlockWait({ blocks: () => new Promise((resolve) => { release = resolve; }), cleared, failed: vi.fn() });
    wait.begin([offBranch]);
    await vi.advanceTimersByTimeAsync(MINUTE);

    wait.end();
    release([]);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);

    expect(cleared).not.toHaveBeenCalled();
    expect(wait.waiting).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts from a minute again when the merge stops anew', async () => {
    const { wait, looks } = waitOn(() => [offBranch]);
    wait.begin([offBranch]);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);

    wait.begin([offBranch]);
    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(looks).toEqual([1, 3, 4]);
    wait.end();
  });
});
