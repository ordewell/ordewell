import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskOrchestrator } from '../TaskOrchestrator';
import { createTask } from '../../models/Task';
import { BufferedTaskOutputSource } from '../BufferedTaskOutputSource';
import { fakeConfig, FakeRunnerSession, FakeWorktreeIsolation } from '../../testing';
import { fakeNotification } from './sessionTestKit';
import type { IRunner } from '../../interfaces/IRunner';
import type { IsolationMergeResult } from '../../interfaces/IWorktreeIsolation';

/**
 * An automatic Merge all at a merge gate that stopped, mid-run, at every
 * supervisor level: one the user's checkout stopped is looked at again,
 * read-only, until it can go ahead; one that stopped for the user is tried
 * again once their checked-out HEAD moves. The gated task then starts.
 */

const MINUTE = 60_000;
const offBranch: IsolationMergeResult = { outcome: 'blocked', blocked: [{ repo: 'app', reason: 'wrong-branch', files: [], expected: 'main', actual: 'elsewhere' }] };

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

async function gatedRun(actsForUser: boolean, stop: IsolationMergeResult = offBranch, settings = { mergeAtGatesAutomatically: true }) {
  const isolation = new FakeWorktreeIsolation();
  isolation.mergeResult = stop;
  const sessions: FakeRunnerSession[] = [];
  const runner: IRunner = {
    spawn: vi.fn(async ({ taskId }: Parameters<IRunner['spawn']>[0]) => {
      const session = new FakeRunnerSession(`s${sessions.length + 1}`, taskId);
      sessions.push(session);
      return session;
    }),
    stop: vi.fn(), stopAll: vi.fn(), activeCount: 0,
  };
  const notifications = fakeNotification();
  const autoMerges = vi.fn();
  const orchestrator = TaskOrchestrator.compose({
    config: fakeConfig({ worktreeIsolation: true }),
    notifications,
    runner,
    output: new BufferedTaskOutputSource(),
    isolation,
    workspaceRoot: () => '/repo',
    runSettings: () => ({ ...settings }),
    actsForUser: () => actsForUser,
  });
  orchestrator.subscribe({ onAutoMerge: autoMerges });
  orchestrator.loadPlan([
    createTask({ id: 'c1', order: 1, title: 'Change', prompt: 'change' }),
    createTask({ id: 'o2', order: 2, title: 'Deploy', prompt: 'deploy', ops: true, dependencies: ['c1'] }),
  ]);
  await orchestrator.approveReview();
  await vi.waitFor(() => expect(sessions.map((s) => s.taskId)).toEqual(['c1']));
  sessions[0]!.reportComplete({ status: 'done', summary: 'done' });
  const ops = (op: string) => isolation.calls.filter((c) => c.op === op).length;
  await vi.waitFor(() => expect(ops('mergeIntoCheckedOut')).toBe(1));
  return { isolation, sessions, orchestrator, notifications, ops, autoMerges };
}

describe('an automatic merge at a gate, stopped by the user checkout', () => {
  it.each([true, false])('acting for the user %s, is looked at again without merging, and merges and starts the gated task once the checkout clears', async (actsForUser) => {
    const { isolation, sessions, orchestrator, notifications, ops } = await gatedRun(actsForUser);
    expect(notifications.warn).toHaveBeenCalledWith(expect.stringMatching(/Automatic Merge all for task 2 is held back: app is on elsewhere; this run started on main\. Ordewell looks again by itself/));
    expect(orchestrator.autoMergeWait).toMatchObject({ stop: offBranch, byItself: true, blocked: offBranch.outcome === 'blocked' ? offBranch.blocked : [] });

    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(ops('mergeBlocks')).toBe(1);
    expect(ops('mergeIntoCheckedOut')).toBe(1);

    isolation.mergeResult = { outcome: 'merged' };
    await vi.advanceTimersByTimeAsync(2 * MINUTE);

    await vi.waitFor(() => expect(sessions.map((s) => s.taskId)).toEqual(['c1', 'o2']));
    expect(ops('mergeBlocks')).toBe(2);
    expect(ops('mergeIntoCheckedOut')).toBe(2);
    expect(orchestrator.autoMergeWait).toBeNull();
    orchestrator.stop();
  });

  it('says once what it waits for, however often a look finds the checkout as it was', async () => {
    const { isolation, orchestrator, notifications, ops, autoMerges } = await gatedRun(false);
    // A look that finds it clear merges, and the merge stops on the same thing again.
    isolation.mergeBlocks = async () => [];

    await vi.advanceTimersByTimeAsync(7 * MINUTE);

    expect(ops('mergeIntoCheckedOut')).toBe(4);
    expect(vi.mocked(notifications.warn).mock.calls.filter(([m]) => String(m).includes('held back'))).toHaveLength(1);
    expect(autoMerges).toHaveBeenCalledTimes(1);
    orchestrator.stop();
  });

  it('says again when the merge stops on something else', async () => {
    const { isolation, orchestrator, notifications, autoMerges } = await gatedRun(false);
    isolation.mergeBlocks = async () => [];
    isolation.mergeResult = { outcome: 'blocked', blocked: [{ repo: 'app', reason: 'uncommitted-changes', files: ['a.ts'] }] };

    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(notifications.warn).toHaveBeenCalledWith(expect.stringMatching(/held back: app has uncommitted changes to a.ts/));
    expect(autoMerges).toHaveBeenCalledTimes(2);
    orchestrator.stop();
  });

  it('ends the wait when the user stashes and merges, so the gated task starts and nothing merges twice or says a stale block', async () => {
    const changes: IsolationMergeResult = { outcome: 'blocked', blocked: [{ repo: 'app', reason: 'uncommitted-changes', files: ['a.ts'] }] };
    const { isolation, sessions, orchestrator, notifications, ops } = await gatedRun(false, changes);
    expect(orchestrator.autoMergeWait).toMatchObject({ byItself: true, blocked: [{ reason: 'uncommitted-changes', files: ['a.ts'] }] });

    // Desktop's Stash and merge: the files are set aside, then the user's own Merge all.
    isolation.mergeResult = { outcome: 'merged' };
    await expect(orchestrator.mergeRun()).resolves.toEqual({ outcome: 'merged' });

    await vi.waitFor(() => expect(sessions.map((s) => s.taskId)).toEqual(['c1', 'o2']));
    expect(orchestrator.autoMergeWait).toBeNull();
    const warned = vi.mocked(notifications.warn).mock.calls.length;
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(ops('mergeBlocks')).toBe(0);
    expect(ops('mergeIntoCheckedOut')).toBe(2);
    expect(vi.mocked(notifications.warn).mock.calls).toHaveLength(warned);
    orchestrator.stop();
  });

  it('stops looking when the user stops the run', async () => {
    const { orchestrator, ops } = await gatedRun(true);

    orchestrator.stop();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);

    expect(ops('mergeBlocks')).toBe(0);
    expect(orchestrator.autoMergeWait).toBeNull();
  });
});

describe('an automatic merge at a gate, stopped for the user', () => {
  const conflict: IsolationMergeResult = { outcome: 'conflict', repo: '.', files: ['README.md'] };

  it.each([true, false])('acting for the user %s, waits without merging until the checked-out HEAD moves, then merges and starts the gated task', async (actsForUser) => {
    const { isolation, sessions, orchestrator, notifications, ops, autoMerges } = await gatedRun(actsForUser, conflict);
    expect(notifications.warn).toHaveBeenCalledWith(expect.stringMatching(/^Automatic Merge all for task 2 stopped: merging into your branch conflicts in README\.md: .*\. The merge gate is waiting for you; Ordewell tries again by itself once your checked-out branch moves, or when you use Merge all\.$/));
    expect(orchestrator.autoMergeWait).toMatchObject({ stop: conflict, byItself: false });
    expect(orchestrator.mergesAtGates).toBe(false);

    await vi.advanceTimersByTimeAsync(31 * MINUTE);
    expect(ops('mergeIntoCheckedOut')).toBe(1);
    expect(ops('mergeBlocks')).toBe(0);

    isolation.heads = { '.': 'head-2' };
    isolation.mergeResult = { outcome: 'merged' };
    await vi.advanceTimersByTimeAsync(30 * MINUTE);

    await vi.waitFor(() => expect(sessions.map((s) => s.taskId)).toEqual(['c1', 'o2']));
    expect(ops('mergeIntoCheckedOut')).toBe(2);
    expect(orchestrator.autoMergeWait).toBeNull();
    expect(orchestrator.mergesAtGates).toBe(true);
    expect(autoMerges.mock.calls.map(([e]) => e.result.outcome)).toEqual(['conflict', 'merged']);
    orchestrator.stop();
  });

  it('tries once per move, saying nothing more while the merge stops on the same conflict', async () => {
    const { isolation, orchestrator, notifications, ops, autoMerges } = await gatedRun(true, conflict);

    isolation.heads = { '.': 'head-2' };
    await vi.advanceTimersByTimeAsync(MINUTE);
    isolation.heads = { '.': 'head-3' };
    // The same stop again keeps the schedule it was on: the next look is two minutes on.
    await vi.advanceTimersByTimeAsync(2 * MINUTE);

    expect(ops('mergeIntoCheckedOut')).toBe(3);
    expect(vi.mocked(notifications.warn).mock.calls.filter(([m]) => String(m).includes('task 2 stopped'))).toHaveLength(1);
    expect(autoMerges).toHaveBeenCalledTimes(1);
    orchestrator.stop();
  });
});

describe('an automatic merge that stopped, while the user turns automatic merging off and on again', () => {
  const conflict: IsolationMergeResult = { outcome: 'conflict', repo: '.', files: ['README.md'] };
  type Settings = { mergeAtGatesAutomatically: boolean };
  type Run = Awaited<ReturnType<typeof gatedRun>>;
  const ways: { when: string; stop: IsolationMergeResult; merges: number; clear: (run: Run, settings: Settings) => void }[] = [
    { when: 'the checkout clears while it is off', stop: offBranch, merges: 1, clear: ({ isolation, orchestrator }, settings) => {
      settings.mergeAtGatesAutomatically = false;
      orchestrator.runSettingsChanged();
      isolation.mergeBlocks = async () => [];
    } },
    { when: 'the checked-out HEAD moves while it is off', stop: conflict, merges: 1, clear: ({ isolation, orchestrator }, settings) => {
      settings.mergeAtGatesAutomatically = false;
      orchestrator.runSettingsChanged();
      isolation.heads = { '.': 'head-2' };
    } },
    // The look finds the checkout clear with the setting on, and the user turns it off while the merge it lets go runs.
    { when: 'it is turned off while the merge a look let go runs', stop: offBranch, merges: 2, clear: ({ isolation }, settings) => {
      isolation.mergeBlocks = async () => [];
      const merge = isolation.mergeIntoCheckedOut.bind(isolation);
      isolation.mergeIntoCheckedOut = async (run) => { settings.mergeAtGatesAutomatically = false; return merge(run); };
    } },
  ];

  it.each([offBranch, conflict])('reads git no more once it is turned off (stopped on $outcome)', async (stop) => {
    const settings = { mergeAtGatesAutomatically: true };
    const { orchestrator, ops } = await gatedRun(false, stop, settings);
    const reads = () => ops('mergeBlocks') + ops('checkedOutHeads');
    const before = reads();

    settings.mergeAtGatesAutomatically = false;
    orchestrator.runSettingsChanged();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);

    expect(reads()).toBe(before);
    expect(orchestrator.autoMergeWait).toBeNull();
    orchestrator.stop();
  });

  it('says a stop met while it was off anew once it is on again, with how it is tried again', async () => {
    const settings = { mergeAtGatesAutomatically: true };
    const { isolation, orchestrator, notifications, ops } = await gatedRun(false, offBranch, settings);
    // The look lets the merge go, and the user turns merging off while it runs; it stops on a conflict.
    isolation.mergeBlocks = async () => [];
    isolation.mergeResult = conflict;
    const merge = isolation.mergeIntoCheckedOut.bind(isolation);
    isolation.mergeIntoCheckedOut = async (run) => { settings.mergeAtGatesAutomatically = false; return merge(run); };
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(ops('mergeIntoCheckedOut')).toBe(2);
    expect(notifications.warn).toHaveBeenLastCalledWith(expect.stringMatching(/^Automatic Merge all for task 2 stopped: merging into your branch conflicts in README\.md: .*\. The merge gate is waiting for you\.$/));

    delete (isolation as { mergeIntoCheckedOut?: unknown }).mergeIntoCheckedOut;
    settings.mergeAtGatesAutomatically = true;
    orchestrator.runSettingsChanged();

    await vi.waitFor(() => expect(ops('mergeIntoCheckedOut')).toBe(3));
    await vi.waitFor(() => expect(notifications.warn).toHaveBeenLastCalledWith(expect.stringMatching(/^Automatic Merge all for task 2 stopped: merging into your branch conflicts in README\.md: .*Ordewell tries again by itself/)));
    expect(orchestrator.autoMergeWait).toMatchObject({ stop: conflict, byItself: false });
    orchestrator.stop();
  });

  it.each(ways)('merges at the gate once it is on again, when $when', async ({ stop, merges, clear }) => {
    const settings = { mergeAtGatesAutomatically: true };
    const run = await gatedRun(false, stop, settings);
    const { isolation, sessions, orchestrator, ops } = run;
    clear(run, settings);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(ops('mergeIntoCheckedOut')).toBe(merges);
    expect(settings.mergeAtGatesAutomatically).toBe(false);

    delete (isolation as { mergeIntoCheckedOut?: unknown }).mergeIntoCheckedOut;
    isolation.mergeResult = { outcome: 'merged' };
    settings.mergeAtGatesAutomatically = true;
    orchestrator.runSettingsChanged();

    await vi.waitFor(() => expect(sessions.map((s) => s.taskId)).toEqual(['c1', 'o2']));
    expect(ops('mergeIntoCheckedOut')).toBe(merges + 1);
    expect(orchestrator.autoMergeWait).toBeNull();
    orchestrator.stop();
  });
});
