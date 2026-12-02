import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskOrchestrator } from '../TaskOrchestrator';
import { createTask } from '../../models/Task';
import { BufferedTaskOutputSource } from '../BufferedTaskOutputSource';
import { fakeConfig, FakeRunnerSession, FakeWorktreeIsolation } from '../../testing';
import { fakeNotification } from './sessionTestKit';
import type { IRunner } from '../../interfaces/IRunner';
import type { IsolationMergeResult } from '../../interfaces/IWorktreeIsolation';

/**
 * An automatic Merge all at a merge gate that the user's checkout stopped,
 * mid-run: at Act it is looked at again, read-only, until it can go ahead, and
 * the gated task then starts; otherwise the gate waits for the user.
 */

const MINUTE = 60_000;
const offBranch: IsolationMergeResult = { outcome: 'blocked', blocked: [{ repo: 'app', reason: 'wrong-branch', files: [], expected: 'main', actual: 'elsewhere' }] };

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

async function gatedRun(waitsOut: boolean) {
  const isolation = new FakeWorktreeIsolation();
  isolation.mergeResult = offBranch;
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
  const orchestrator = TaskOrchestrator.compose({
    config: fakeConfig({ worktreeIsolation: true }),
    notifications,
    runner,
    output: new BufferedTaskOutputSource(),
    isolation,
    workspaceRoot: () => '/repo',
    runSettings: () => ({ mergeAtGatesAutomatically: true }),
    actsForUser: () => waitsOut,
  });
  orchestrator.loadPlan([
    createTask({ id: 'c1', order: 1, title: 'Change', prompt: 'change' }),
    createTask({ id: 'o2', order: 2, title: 'Deploy', prompt: 'deploy', ops: true, dependencies: ['c1'] }),
  ]);
  await orchestrator.approveReview();
  await vi.waitFor(() => expect(sessions.map((s) => s.taskId)).toEqual(['c1']));
  sessions[0]!.reportComplete({ status: 'done', summary: 'done' });
  const ops = (op: string) => isolation.calls.filter((c) => c.op === op).length;
  await vi.waitFor(() => expect(ops('mergeIntoCheckedOut')).toBe(1));
  return { isolation, sessions, orchestrator, notifications, ops };
}

describe('an automatic merge at a gate, stopped by the user checkout', () => {
  it('at Act, is looked at again without merging, and merges and starts the gated task once the checkout clears', async () => {
    const { isolation, sessions, orchestrator, notifications, ops } = await gatedRun(true);
    expect(notifications.warn).toHaveBeenCalledWith(expect.stringMatching(/Automatic Merge all for task 2 is held back: app is on elsewhere; this run started on main\. Ordewell looks again by itself/));
    expect(orchestrator.autoMergeWait).toMatchObject({ blocked: offBranch.outcome === 'blocked' ? offBranch.blocked : [] });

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

  it('below Act, waits for the user, looking at nothing', async () => {
    const { isolation, sessions, orchestrator, notifications, ops } = await gatedRun(false);
    expect(notifications.warn).toHaveBeenCalledWith('Automatic Merge all for task 2 stopped. The merge gate is waiting for you.');

    isolation.mergeResult = { outcome: 'merged' };
    await vi.advanceTimersByTimeAsync(60 * MINUTE);

    expect(ops('mergeBlocks')).toBe(0);
    expect(ops('mergeIntoCheckedOut')).toBe(1);
    expect(sessions.map((s) => s.taskId)).toEqual(['c1']);
    expect(orchestrator.autoMergeWait).toBeNull();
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
