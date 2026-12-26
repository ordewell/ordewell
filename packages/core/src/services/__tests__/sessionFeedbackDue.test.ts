import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTask, type LegacyPlanState, type Task } from '../../models/Task';
import type { IRunner } from '../../interfaces/IRunner';
import { fakeConfig, FakeWorktreeIsolation } from '../../testing';
import { FakeRunnerSession, makeSession } from './sessionTestKit';
import type { SessionMessage } from '../SessionMessage';
import { RUN_SETTINGS_DEFAULTS, type GlobalRunSettings } from '../SettingsService';

/** When a Session says the first-run feedback notice is due (ADR-0075), as a surface hears it. */

const task = (id: string, order: number): Task => createTask({ id, order, title: id, prompt: id });

const planOf = (tasks: Task[]): LegacyPlanState => ({
  tasks, generatedAt: '2026-12-25T00:00:00Z', lastUpdated: '2026-12-25T00:00:00Z',
  status: 'approved', runners: ['claude-code'],
});

const cleanup: (() => void)[] = [];
let userSettings: GlobalRunSettings;
beforeEach(() => { userSettings = { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', mergeAtGatesAutomatically: true }; });
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function run(tasks: Task[], { shared = false, isolation = new FakeWorktreeIsolation() } = {}) {
  const sessions: FakeRunnerSession[] = [];
  const spawn = vi.fn(async ({ taskId }: Parameters<IRunner['spawn']>[0]) => {
    const runner = new FakeRunnerSession(`s${sessions.length}`, taskId);
    sessions.push(runner);
    return runner;
  });
  const messages: SessionMessage[] = [];
  const session = makeSession({
    ...(shared ? {} : { isolation }),
    runner: { spawn, stop: vi.fn(), stopAll: vi.fn(), activeCount: 0 },
    workspaceRoot: () => '/repo',
    config: fakeConfig({ worktreeIsolation: !shared }),
    settings: () => ({ run: { ...userSettings } }),
    broadcast: (m) => messages.push(m),
  });
  cleanup.push(() => session.destroy());
  session.loadPlan(planOf(tasks), 'goal', '/repo');

  const attempt = async (id: string): Promise<FakeRunnerSession> => vi.waitFor(() => {
    const found = [...sessions].reverse().find((s) => s.taskId === id);
    expect(found).toBeDefined();
    return found!;
  });
  return {
    session, isolation, messages,
    user: (command: Parameters<typeof session.execute>[0]) => session.execute(command, { kind: 'user' }),
    pass: async (id: string) => (await attempt(id)).reportComplete({ status: 'done', summary: 'done' }),
    fail: async (id: string) => (await attempt(id)).reportComplete({ status: 'failed', summary: '', reason: 'tests failed' }),
    /** The run's end as surfaces are told it, once it stands. */
    end: async () => vi.waitFor(() => {
      const concluded = messages.filter((m) => m.type === 'run_concluded').at(-1);
      expect(concluded).toBeDefined();
      return concluded!;
    }),
    merges: () => messages.filter((m) => m.type === 'isolation_merge'),
  };
}

describe('the first-run feedback notice is due', () => {
  it('at the end of a run that skipped a task and merged another', async () => {
    const env = run([task('a', 1), task('b', 2)]);
    await env.user({ command: 'skip_task', task: 'b' });
    await env.user({ command: 'run_plan' });
    await env.pass('a');

    expect(await env.end()).toMatchObject({ feedbackDue: true, summary: { completed: 1, skipped: 1 } });
    // The merge at the run's end says nothing: the end is what says it.
    expect(env.merges()).toEqual([{ type: 'isolation_merge', result: { outcome: 'merged' }, trigger: { kind: 'run_end' } }]);
  });

  it('not while a task waits on the person', async () => {
    const env = run([task('a', 1), createTask({ id: 'b', order: 2, title: 'Check it', type: 'user', dependencies: ['a'] })]);
    await env.user({ command: 'run_plan' });
    await env.pass('a');
    await vi.waitFor(() => expect(env.merges()).toHaveLength(1));

    expect(env.merges()[0]).not.toHaveProperty('feedbackDue');
    expect(env.messages.filter((m) => m.type === 'run_concluded')).toEqual([]);
  });

  it('not while a task stands failed, though another\'s changes were merged', async () => {
    const env = run([task('a', 1), task('b', 2)]);
    await env.user({ command: 'run_plan' });
    await env.pass('a');
    await env.fail('b');

    expect(await env.end()).toMatchObject({ feedbackDue: false, summary: { failed: 1 } });
    expect(env.merges()).toMatchObject([{ result: { outcome: 'merged' } }]);
  });

  it('once the person merges what an ended run left unmerged, and not before', async () => {
    userSettings.mergeAtGatesAutomatically = false;
    const env = run([task('a', 1), task('b', 2)]);
    await env.user({ command: 'skip_task', task: 'b' });
    await env.user({ command: 'run_plan' });
    await env.pass('a');
    expect(await env.end()).toMatchObject({ feedbackDue: false });

    await env.user({ command: 'merge_all' });

    expect(env.merges()).toEqual([expect.objectContaining({ feedbackDue: true })]);
  });

  it('not at a merge made while the run goes on, only at its end', async () => {
    userSettings.mergeAtGatesAutomatically = false;
    const env = run([task('a', 1), task('b', 2), task('c', 3)]);
    await env.user({ command: 'skip_task', task: 'c' });
    await env.user({ command: 'run_plan' });
    await env.pass('a');
    await vi.waitFor(() => expect(env.session.runMergeView()).not.toBeNull());
    await env.user({ command: 'merge_all' });
    expect(env.merges()).toHaveLength(1);
    expect(env.merges()[0]).not.toHaveProperty('feedbackDue');

    await env.pass('b');
    await vi.waitFor(() => expect(env.session.runMergeView()).not.toBeNull());
    expect(await env.end()).toMatchObject({ feedbackDue: false });
    await env.user({ command: 'merge_all' });
    expect(env.merges()[1]).toMatchObject({ feedbackDue: true });
  });

  it('at a merge after the session was reopened, where the end is not told again', async () => {
    userSettings.mergeAtGatesAutomatically = false;
    const env = run([task('a', 1), task('b', 2)]);
    await env.user({ command: 'skip_task', task: 'b' });
    await env.user({ command: 'run_plan' });
    await env.pass('a');
    await env.end();

    env.session.loadPlan(structuredClone(env.session.planState!), 'goal', '/repo');
    await env.user({ command: 'merge_all' });

    expect(env.merges()).toEqual([expect.objectContaining({ feedbackDue: true })]);
  });

  it('at the end of a run whose work was merged before the session was reopened', async () => {
    const env = run([
      task('a', 1),
      createTask({ id: 'u', order: 2, title: 'Check it', type: 'user', dependencies: ['a'] }),
      createTask({ id: 'n', order: 3, title: 'n', prompt: 'n', dependencies: ['u'] }),
      task('s', 4),
    ]);
    env.isolation.changes.set('n', []);
    await env.user({ command: 'skip_task', task: 's' });
    await env.user({ command: 'run_plan' });
    await env.pass('a');
    await vi.waitFor(() => expect(env.merges()).toHaveLength(1));

    env.session.loadPlan(structuredClone(env.session.planState!), 'goal', '/repo');
    await env.user({ command: 'mark_complete', task: 'u', confirmed: true });
    await env.user({ command: 'run_plan' });
    await env.pass('n');

    expect(await env.end()).toMatchObject({ feedbackDue: true, summary: { completed: 3, skipped: 1 } });
  });

  it('at the merge that closes a run of tasks started one at a time, which is told no end', async () => {
    const env = run([task('a', 1), task('b', 2)]);
    await env.user({ command: 'run_task', task: 'a' });
    await env.user({ command: 'run_task', task: 'b' });
    await env.pass('a');
    await vi.waitFor(() => expect(env.session.planTasks[0].status).toBe('completed'));
    await env.user({ command: 'stop_task', task: 'b' });
    await vi.waitFor(() => expect(env.merges()).toHaveLength(1));

    expect(env.messages.filter((m) => m.type === 'run_concluded')).toEqual([]);
    expect(env.merges()[0]).toMatchObject({ feedbackDue: true });
  });

  it('not at a merge while a reverted task waits for the person\'s decision', async () => {
    userSettings.mergeAtGatesAutomatically = false;
    const env = run([task('a', 1), task('b', 2)]);
    await env.user({ command: 'run_plan' });
    await env.pass('a');
    await env.pass('b');
    await env.end();
    expect(await env.user({ command: 'revert_task', task: 'b', confirmed: true })).toMatchObject({ ok: true });
    expect(env.session.escalations().map((e) => e.kind)).toContain('on-hold');

    await env.user({ command: 'merge_all' });

    expect(env.merges()).toHaveLength(1);
    expect(env.merges()[0]).not.toHaveProperty('feedbackDue');
  });

  it('not when the merged run changed nothing and a task was skipped', async () => {
    const env = run([task('a', 1), task('b', 2)]);
    env.isolation.changes.set('a', []);
    await env.user({ command: 'skip_task', task: 'b' });
    await env.user({ command: 'run_plan' });
    await env.pass('a');

    expect(await env.end()).toMatchObject({ feedbackDue: false });
  });

  it.each([
    ['every task passed', false, true],
    ['a task was skipped', true, false],
  ])('for a run that merges nothing by design, when %s: %s', async (_, skip, due) => {
    const env = run([task('a', 1), task('b', 2)], { shared: true });
    if (skip) await env.user({ command: 'skip_task', task: 'b' });
    await env.user({ command: 'run_plan' });
    await env.pass('a');
    if (!skip) await env.pass('b');

    expect(await env.end()).toMatchObject({ feedbackDue: due });
  });
});
