import { describe, it, expect, vi } from 'vitest';
import { makeSession, FakeRunnerSession, taskOf, fakeConfig, testWorkspace } from './sessionTestKit';
import { createTask, type LegacyPlanState, type Task } from '../../models/Task';
import type { IRunner } from '../../interfaces/IRunner';
import type { ExecutionActor } from '../../models/Execution';
import type { ExecutionCommand } from '../ExecutionCommands';
import type { SessionMessage } from '../SessionMessage';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';

/**
 * The user's Skip of a task that has not started, at the command seam
 * (ADR-0029): the surfaces offer it on a pending or approved task, and the
 * seam is what decides. The run goes on without the task, and a stale
 * surface that asks after the scheduler claimed the task is refused.
 */

const USER: ExecutionActor = { kind: 'user' };

const task = (id: string, order: number, over: Partial<Task> = {}) =>
  createTask({ id, order, title: `Task ${id}`, prompt: `do ${id}`, assignedRunner: 'claude-code', taskMode: 'acceptEdits', ...over });
const manual = (id: string, order: number, over: Partial<Task> = {}) => task(id, order, { type: 'user', assignedRunner: undefined, taskMode: undefined, prompt: undefined, ...over });

function plan(tasks: Task[]): LegacyPlanState {
  const now = new Date().toISOString();
  return { tasks, generatedAt: now, status: 'approved', runners: ['claude-code'], lastUpdated: now };
}

function setup() {
  const sessions: FakeRunnerSession[] = [];
  const spawn = vi.fn(async (opts: Parameters<IRunner['spawn']>[0]) => {
    const runnerSession = new FakeRunnerSession(`s${sessions.length + 1}`, opts.taskId);
    sessions.push(runnerSession);
    return runnerSession;
  });
  const runner = { spawn, stop: vi.fn(), stopAll: vi.fn(), activeCount: 0 } as IRunner;
  const messages: SessionMessage[] = [];
  const session = makeSession({
    runner, scriptRunner: runner, broadcast: (msg) => messages.push(msg),
    config: fakeConfig({ autonomousMode: true, maxParallelSessions: 3 }),
    settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' } }),
  });
  return {
    session,
    spawn,
    spawned: () => spawn.mock.calls.map(([o]) => o.taskId),
    promptOf: (taskId: string) => spawn.mock.calls.find(([o]) => o.taskId === taskId)?.[0].prompt,
    latest: (taskId: string) => sessions.filter((s) => s.taskId === taskId).at(-1)!,
    load: (tasks: Task[]) => session.loadPlan(plan(tasks), 'goal', testWorkspace, { persist: false }),
    run: (command: ExecutionCommand) => session.execute(command, USER),
    status: (id: string) => taskOf(session, id)!.status,
    completions: () => messages.flatMap((m) => (m.type === 'execution_complete' ? [m.summary] : [])),
  };
}

describe('the user\'s Skip of a task that has not started', () => {
  it('skips a pending manual task nothing needs, and a run left with only it ends finished', async () => {
    const env = setup();
    env.load([task('t1', 1), manual('u2', 2)]);
    await env.run({ command: 'run_plan' });
    env.latest('t1').reportComplete({ status: 'done', summary: 'done' });
    await vi.waitFor(() => expect(env.status('t1')).toBe('completed'));
    await vi.waitFor(() => expect(env.session.activity.waitsOnUser).toBe(true));
    expect(env.completions()).toEqual([]);

    const outcome = await env.run({ command: 'skip_task', task: 'u2' });

    expect(outcome).toMatchObject({ ok: true });
    expect(env.status('u2')).toBe('skipped');
    await vi.waitFor(() => expect(env.completions()).toHaveLength(1));
    expect(env.completions()[0]).toMatchObject({ completed: 1, skipped: 1, failed: 0 });
    expect(env.session.activity).toMatchObject({ scheduled: false, waitsOnUser: false });
  });

  it('releases what depends on it: the dependent starts, told it was skipped', async () => {
    const env = setup();
    env.load([manual('u1', 1), task('t2', 2, { dependencies: ['u1'] })]);
    await env.run({ command: 'run_plan' });
    expect(env.spawned()).toEqual([]);

    expect(await env.run({ command: 'skip_task', task: 'u1' })).toMatchObject({ ok: true });

    await vi.waitFor(() => expect(env.spawned()).toEqual(['t2']));
    expect(env.promptOf('t2')).toContain('None of its work landed, so it is not in your tree; do not count on it.');
    env.latest('t2').reportComplete({ status: 'done', summary: 'done' });
    await vi.waitFor(() => expect(env.completions()).toHaveLength(1));
    expect(env.completions()[0]).toMatchObject({ completed: 1, skipped: 1 });
  });

  it('skips an AI task still waiting on its dependencies: it never starts, and the run ends once they have', async () => {
    const env = setup();
    env.load([task('t1', 1), task('t2', 2, { dependencies: ['t1'] })]);
    await env.run({ command: 'run_plan' });
    await vi.waitFor(() => expect(env.status('t1')).toBe('in_progress'));

    expect(await env.run({ command: 'skip_task', task: 't2' })).toMatchObject({ ok: true });
    env.latest('t1').reportComplete({ status: 'done', summary: 'done' });

    await vi.waitFor(() => expect(env.completions()).toHaveLength(1));
    expect(env.spawned()).toEqual(['t1']);
    expect(env.status('t2')).toBe('skipped');
  });

  it('refuses a stale Skip of a task the scheduler has just started, and leaves it running', async () => {
    const env = setup();
    env.load([task('t1', 1)]);
    await env.run({ command: 'run_plan' });
    await vi.waitFor(() => expect(env.status('t1')).toBe('in_progress'));

    const outcome = await env.run({ command: 'skip_task', task: 't1' });

    expect(outcome).toMatchObject({ ok: false, outcome: 'refused' });
    expect(outcome.message).toMatch(/^Task #1 "Task t1" is running: /);
    expect(env.status('t1')).toBe('in_progress');
    env.latest('t1').reportComplete({ status: 'done', summary: 'done' });
    await vi.waitFor(() => expect(env.status('t1')).toBe('completed'));
  });
});
