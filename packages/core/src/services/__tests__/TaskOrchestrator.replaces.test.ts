import { describe, it, expect, vi } from 'vitest';
import { TaskOrchestrator } from '../TaskOrchestrator';
import { createTask, type Task } from '../../models/Task';
import type { IRunner } from '../../interfaces/IRunner';
import { fakeConfig, FakeRunnerSession, FakeWorktreeIsolation } from '../../testing';
import { fakeNotification } from './sessionTestKit';
import { BufferedTaskOutputSource } from '../BufferedTaskOutputSource';

function setup(tasks: Task[]) {
  const sessions: FakeRunnerSession[] = [];
  const runner = {
    spawn: vi.fn(async (opts: Parameters<IRunner['spawn']>[0]) => {
      const session = new FakeRunnerSession(`s${sessions.length + 1}`, opts.taskId);
      sessions.push(session);
      return session;
    }),
    stop: vi.fn(),
    stopAll: vi.fn(),
    activeCount: 0,
  } satisfies IRunner;
  const isolation = new FakeWorktreeIsolation();
  const notifications = fakeNotification();
  const orchestrator = TaskOrchestrator.compose({
    config: fakeConfig(),
    notifications,
    runner,
    output: new BufferedTaskOutputSource(),
    isolation,
    workspaceRoot: () => '/repo',
  });
  const executionComplete = vi.fn();
  orchestrator.subscribe({ onExecutionComplete: executionComplete });
  orchestrator.loadPlan(tasks);
  const spawned = (): string[] => runner.spawn.mock.calls.map(([o]) => o.taskId);
  const promptOf = (taskId: string): string | undefined => runner.spawn.mock.calls.find(([o]) => o.taskId === taskId)?.[0].prompt;
  const latest = (taskId: string): FakeRunnerSession => sessions.filter((s) => s.taskId === taskId).at(-1)!;
  const status = (taskId: string): string | undefined => orchestrator.storeInstance.get(taskId)?.status;
  const settle = async (taskId: string, outcome: 'done' | 'failed', expected: string): Promise<void> => {
    await vi.waitFor(() => expect(spawned()).toContain(taskId));
    latest(taskId).reportComplete(outcome === 'done' ? { status: 'done', summary: `${taskId} report` } : { status: 'failed', summary: '', reason: 'broke' });
    await vi.waitFor(() => expect(status(taskId)).toBe(expected));
  };
  return {
    orchestrator, isolation, notifications, spawned, promptOf, status, executionComplete, latest,
    pass: (taskId: string) => settle(taskId, 'done', 'completed'),
    fail: (taskId: string) => settle(taskId, 'failed', 'failed'),
  };
}

const task = (id: string, order: number, dependencies: string[] = []): Task =>
  createTask({ id, order, title: `Task ${id}`, prompt: `do ${id}`, dependencies });

describe('the replaces link: a passing replacement closes the task it redoes', () => {
  const plan = (): Task[] => [task('a', 1), task('b', 2, ['a']), { ...task('r', 3), replaces: ['a'] }];

  it('ends the failed task skipped as replaced once its replacement passes, and releases its dependents with the reason', async () => {
    const h = setup(plan());
    await h.orchestrator.approveReview();
    await h.fail('a');

    await h.pass('r');

    await vi.waitFor(() => expect(h.status('a')).toBe('skipped'));
    const a = h.orchestrator.storeInstance.get('a')!;
    expect(a.skipReason).toBe('Replaced by #3');
    expect(a.skipOrigin).toBe('replaced');
    expect(h.isolation.taskIdsFor('integrate')).not.toContain('a');
    await vi.waitFor(() => expect(h.spawned()).toContain('b'));
    expect(h.promptOf('b')).toContain('- Skipped: Replaced by #3. None of its work landed');
  });

  it('drops the link when the replacement fails, leaving the old task failed as it was', async () => {
    const h = setup(plan());
    await h.orchestrator.approveReview();
    await h.fail('a');

    await h.fail('r');

    expect(h.status('a')).toBe('failed');
    expect(h.orchestrator.storeInstance.get('r')?.replaces).toBeUndefined();
  });

  it('drops the link when the replacement is skipped', async () => {
    // r waits behind x, a task the user does by hand: it has not started when it is skipped.
    const h = setup([task('a', 1), { ...task('r', 2, ['x']), replaces: ['a'] }, { ...task('x', 3), type: 'user' }]);
    await h.orchestrator.approveReview();
    await h.fail('a');

    await h.orchestrator.skipTask('r', 'not needed');

    expect(h.status('a')).toBe('failed');
    expect(h.orchestrator.storeInstance.get('r')?.replaces).toBeUndefined();
  });

  it('a retry of the replaced task removes the link', async () => {
    const h = setup([task('a', 1), { ...task('r', 2, ['x']), replaces: ['a'] }, { ...task('x', 3), type: 'user' }]);
    await h.orchestrator.approveReview();
    await h.fail('a');

    await h.orchestrator.retryTask('a');

    expect(h.orchestrator.storeInstance.get('r')?.replaces).toBeUndefined();
  });
});

describe('the replaces link: a replacement that cannot start lets go of the task it hides', () => {
  const failed = (t: Task): Task => ({ ...t, status: 'failed' });

  it('drops the link of a pending replacement waiting, through another task, on the task it redoes, and says why', async () => {
    // r waits on x, which waits on the failed a that r replaces: r could never start while the link hides a.
    const h = setup([failed(task('a', 1)), { ...task('r', 2, ['x']), replaces: ['a'] }, task('x', 3, ['a'])]);
    await h.orchestrator.approveReview();

    await vi.waitFor(() => expect(h.orchestrator.storeInstance.get('r')?.replaces).toBeUndefined());
    expect(h.status('a')).toBe('failed');
    expect(h.notifications.warn).toHaveBeenCalledWith(expect.stringContaining('Task "Task r" no longer replaces'));
  });

  it('drops only the stranded link of a replacement that redoes two tasks', async () => {
    const h = setup([failed(task('a', 1)), failed(task('c', 2)), { ...task('r', 3, ['x']), replaces: ['a', 'c'] }, task('x', 4, ['a'])]);
    await h.orchestrator.approveReview();

    await vi.waitFor(() => expect(h.orchestrator.storeInstance.get('r')?.replaces).toEqual(['c']));
  });

  it('keeps the link of a replacement nothing it waits on reaches the old task', async () => {
    const h = setup([failed(task('a', 1)), { ...task('r', 2, ['x']), replaces: ['a'] }, { ...task('x', 3), type: 'user' }]);
    await h.orchestrator.approveReview();

    expect(h.orchestrator.storeInstance.get('r')?.replaces).toEqual(['a']);
  });
});
