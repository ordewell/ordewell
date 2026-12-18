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
  // The task a replacement redoes has failed before the link names it: a task that starts leaves every link (ADR-0053).
  const failedA = (): Task => ({ ...task('a', 1), status: 'failed' });
  const plan = (): Task[] => [failedA(), task('b', 2, ['a']), { ...task('r', 3), replaces: ['a'] }];

  it('ends the failed task skipped as replaced once its replacement passes, and releases its dependents with the reason', async () => {
    const h = setup(plan());
    await h.orchestrator.approveReview();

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

    await h.fail('r');

    expect(h.status('a')).toBe('failed');
    expect(h.orchestrator.storeInstance.get('r')?.replaces).toBeUndefined();
  });

  it('drops the link when the replacement is skipped', async () => {
    // r waits behind x, a task the user does by hand: it has not started when it is skipped.
    const h = setup([failedA(), { ...task('r', 2, ['x']), replaces: ['a'] }, { ...task('x', 3), type: 'user' }]);
    await h.orchestrator.approveReview();

    await h.orchestrator.skipTask('r', 'not needed');

    expect(h.status('a')).toBe('failed');
    expect(h.orchestrator.storeInstance.get('r')?.replaces).toBeUndefined();
  });

  // Bug: a replacement whose passing landing waited on the user was completed by landKeptWork, which never closed the task it redoes.
  it('closes the replaced task when its replacement lands its kept work after git refused the landing', async () => {
    const h = setup(plan());
    await h.orchestrator.approveReview();
    h.isolation.outcomes.set('r', 'failed');

    await vi.waitFor(() => expect(h.spawned()).toContain('r'));
    h.latest('r').reportComplete({ status: 'done', summary: 'r report' });
    await vi.waitFor(() => expect(h.orchestrator.storeInstance.get('r')?.awaitingReason).toBe('landing-failed'));
    expect(h.status('a')).toBe('failed');

    h.isolation.outcomes.delete('r');
    await h.orchestrator.landKeptWork('r');

    expect(h.status('r')).toBe('completed');
    const a = h.orchestrator.storeInstance.get('a')!;
    expect(a.status).toBe('skipped');
    expect(a.skipOrigin).toBe('replaced');
    expect(a.skipReason).toBe('Replaced by #3');
  });

  it('a retry of the replaced task removes the link', async () => {
    const h = setup([failedA(), { ...task('r', 2, ['x']), replaces: ['a'] }, { ...task('x', 3), type: 'user' }]);
    await h.orchestrator.approveReview();

    await h.orchestrator.retryTask('a');

    expect(h.orchestrator.storeInstance.get('r')?.replaces).toBeUndefined();
  });

  // Bug: only a failed or waiting task lost its link when readied; a pending one blocked by a failure, or held by a revert, ran beside its replacement.
  it('takes a blocked pending task out of the link when its blocker passes and it starts beside its replacement', async () => {
    const h = setup([{ ...task('f', 1), status: 'failed' }, task('b', 2, ['f']), { ...task('r', 3), replaces: ['b'] }]);
    await h.orchestrator.beginRun('user');
    await vi.waitFor(() => expect(h.spawned()).toEqual(expect.arrayContaining(['f', 'r'])));

    h.latest('f').reportComplete({ status: 'done', summary: 'f report' });

    await vi.waitFor(() => expect(h.spawned()).toContain('b'));
    expect(h.orchestrator.storeInstance.get('r')?.replaces).toBeUndefined();
  });

  it('takes a reverted pending task out of the link when the user force-starts it beside its replacement', async () => {
    const h = setup([{ ...task('b', 1), reverted: true }, { ...task('r', 2), replaces: ['b'] }]);
    await h.orchestrator.approveReview();
    await vi.waitFor(() => expect(h.spawned()).toContain('r'));
    expect(h.orchestrator.storeInstance.get('r')?.replaces).toEqual(['b']);

    await h.orchestrator.forceStartTask('b');

    await vi.waitFor(() => expect(h.spawned()).toContain('b'));
    expect(h.orchestrator.storeInstance.get('r')?.replaces).toBeUndefined();
  });

  // Bug: only a reverted pending task left the link when force-started; a failed or waiting one, or one a failure blocks, ran beside its replacement.
  it.each(['failed', 'awaiting_user'] as const)('takes a %s task out of the link when the user force-starts it', async (status) => {
    const h = setup([{ ...task('a', 1), status }, { ...task('r', 2, ['x']), replaces: ['a'] }, { ...task('x', 3), type: 'user' }]);
    await h.orchestrator.approveReview();
    expect(h.orchestrator.storeInstance.get('r')?.replaces).toEqual(['a']);

    await h.orchestrator.forceStartTask('a');

    await vi.waitFor(() => expect(h.spawned()).toContain('a'));
    expect(h.orchestrator.storeInstance.get('r')?.replaces).toBeUndefined();
  });

  it('takes a task a failure blocks out of the link when the user force-starts it', async () => {
    const h = setup([{ ...task('f', 1), status: 'failed' }, task('b', 2, ['f']), { ...task('r', 3, ['x']), replaces: ['b'] }, { ...task('x', 4), type: 'user' }]);
    await h.orchestrator.approveReview();

    await h.orchestrator.forceStartTask('b');

    await vi.waitFor(() => expect(h.spawned()).toContain('b'));
    expect(h.orchestrator.storeInstance.get('r')?.replaces).toBeUndefined();
  });

  it('takes a blocked task out of the link when only its blocker is retried and the scheduler then starts it', async () => {
    const h = setup([{ ...task('f', 1), status: 'failed' }, task('b', 2, ['f']), { ...task('r', 3, ['x']), replaces: ['b'] }, { ...task('x', 4), type: 'user' }]);
    await h.orchestrator.approveReview();
    expect(h.orchestrator.storeInstance.get('r')?.replaces).toEqual(['b']);

    await h.orchestrator.retryTask('f');
    await h.pass('f');

    await vi.waitFor(() => expect(h.spawned()).toContain('b'));
    expect(h.orchestrator.storeInstance.get('r')?.replaces).toBeUndefined();
  });

  // Bug: resuming a replaced task that waits mid-attempt went through markInProgress, which kept the link, so old and replacement both ran.
  it.each([
    ['a message', (h: ReturnType<typeof setup>) => { h.latest('a').waitForInput(); return () => h.orchestrator.sendTaskMessage('a', 'carry on'); }],
    ['an approved checkpoint', (h: ReturnType<typeof setup>) => { void h.latest('a').callCheckpoint('ok?'); return () => h.orchestrator.approveCheckpoint('a'); }],
    ['a rejected checkpoint', (h: ReturnType<typeof setup>) => { void h.latest('a').callCheckpoint('ok?'); return () => h.orchestrator.rejectCheckpoint('a', 'no'); }],
  ])('takes a task out of the link when %s resumes it from a wait mid-attempt', async (_name, wait) => {
    const h = setup([task('a', 1), { ...task('x', 3), type: 'user' }]);
    await h.orchestrator.approveReview();
    await vi.waitFor(() => expect(h.spawned()).toContain('a'));
    const resume = wait(h);
    await vi.waitFor(() => expect(h.status('a')).toBe('awaiting_user'));
    const edited = [...h.orchestrator.storeInstance.planTasks, { ...task('r', 2, ['x']), replaces: ['a'] }];
    h.orchestrator.adoptEdit(edited, [...h.orchestrator.storeInstance.planRunners]);
    expect(h.orchestrator.storeInstance.get('r')?.replaces).toEqual(['a']);

    resume();

    expect(h.status('a')).toBe('in_progress');
    expect(h.orchestrator.storeInstance.get('r')?.replaces).toBeUndefined();
  });

  it('keeps a planner\'s link to a task a failure blocks when the edit is adopted between runs', async () => {
    const h = setup([{ ...task('f', 1), status: 'failed' }, task('b', 2, ['f']), { ...task('x', 4), type: 'user' }]);
    const edited = [...h.orchestrator.storeInstance.planTasks, { ...task('r', 3, ['x']), replaces: ['b'] }];

    h.orchestrator.adoptEdit(edited, [...h.orchestrator.storeInstance.planRunners]);

    expect(h.orchestrator.storeInstance.get('r')?.replaces).toEqual(['b']);
  });
});
