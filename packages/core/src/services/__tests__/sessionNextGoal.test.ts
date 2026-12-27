import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTask, type LegacyPlanState, type Task } from '../../models/Task';
import type { IRunner } from '../../interfaces/IRunner';
import type { HandoffFinding } from '../../models/Handoff';
import { fakeConfig, FakeWorktreeIsolation } from '../../testing';
import { FakeRunnerSession, makeSession } from './sessionTestKit';
import { heldPlanner, prose, supervised, task as supervisedTask, until } from './supervisorTestKit';
import type { SessionMessage } from '../SessionMessage';
import { reduceRun, EMPTY_RUN } from '../runView';
import { RUN_SETTINGS_DEFAULTS, type GlobalRunSettings } from '../SettingsService';

/** What a Session offers to go on with once a run's work is merged, as a surface hears it. */

const task = (id: string, order: number, over: Partial<Task> = {}): Task => createTask({ id, order, title: id, prompt: id, ...over });

const planOf = (tasks: Task[]): LegacyPlanState => ({
  tasks, generatedAt: '2026-12-25T00:00:00Z', lastUpdated: '2026-12-25T00:00:00Z',
  status: 'approved', runners: ['claude-code'],
});

type Found = Pick<HandoffFinding, 'severity' | 'title'>;
const NOT_TESTED: Found = { severity: 'minor', title: 'The Windows installer was not tested' };

const cleanup: (() => void)[] = [];
let userSettings: GlobalRunSettings;
beforeEach(() => { userSettings = { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', mergeAtGatesAutomatically: false }; });
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

const GOAL = 'Take care of #1/F1: “The Windows installer was not tested”';

/** A run of one task that left {@link NOT_TESTED}, merged by the person and offered. */
async function mergedRun() {
  const env = run([task('a', 1)]);
  await env.user({ command: 'run_plan' });
  await env.pass('a', [NOT_TESTED]);
  await env.end();
  await env.user({ command: 'merge_all' });
  await vi.waitFor(() => expect(env.offered()).toBe(GOAL));
  return env;
}

function run(tasks: Task[]) {
  const sessions: FakeRunnerSession[] = [];
  const spawn = vi.fn(async ({ taskId }: Parameters<IRunner['spawn']>[0]) => {
    const runner = new FakeRunnerSession(`s${sessions.length}`, taskId);
    sessions.push(runner);
    return runner;
  });
  const messages: SessionMessage[] = [];
  const planner = heldPlanner();
  const session = makeSession({
    aiService: planner.aiService,
    isolation: new FakeWorktreeIsolation(),
    runner: { spawn, stop: vi.fn(), stopAll: vi.fn(), activeCount: 0 },
    workspaceRoot: () => '/repo',
    config: fakeConfig({ worktreeIsolation: true }),
    settings: () => ({ run: { ...userSettings } }),
    broadcast: (m) => messages.push(m),
  });
  cleanup.push(() => session.destroy());
  session.loadPlan(planOf(tasks), 'goal', '/repo');

  return {
    session, messages, planner,
    user: (command: Parameters<typeof session.execute>[0]) => session.execute(command, { kind: 'user' }),
    pass: async (id: string, findings: Found[] = []) => {
      const runner = await vi.waitFor(() => {
        const found = [...sessions].reverse().find((s) => s.taskId === id);
        expect(found).toBeDefined();
        return found!;
      });
      runner.reportComplete({ status: 'done', summary: 'done', findings });
    },
    end: () => vi.waitFor(() => expect(messages.some((m) => m.type === 'run_concluded')).toBe(true)),
    /** What a surface that followed the whole stream offers now. */
    offered: () => messages.reduce(reduceRun, EMPTY_RUN).nextGoal,
  };
}

describe('the next goal a Session offers', () => {
  it('is what the run left open, once the person has merged its work and not before', async () => {
    const env = run([task('a', 1)]);
    await env.user({ command: 'run_plan' });
    await env.pass('a', [NOT_TESTED]);
    await env.end();
    expect(env.offered()).toBeUndefined();

    await env.user({ command: 'merge_all' });

    await vi.waitFor(() => expect(env.offered()).toBe(GOAL));
    expect(env.planner.calls).toEqual([]);
  });

  it('goes as the person writes something else, and does not come back', async () => {
    const env = await mergedRun();

    const answered = env.session.continueConversation('Add a dark theme');
    await vi.waitFor(() => expect(env.planner.calls).toHaveLength(1));
    await vi.waitFor(() => expect(env.offered()).toBeUndefined());
    env.planner.calls[0].finish(prose('What should it look like?'));
    await answered;

    expect(env.session.runSnapshot().nextGoal).toBeUndefined();
    await vi.waitFor(() => expect(env.offered()).toBeUndefined());
  });

  it('is there still when the session is opened again', async () => {
    const env = await mergedRun();

    env.session.loadPlan(structuredClone(env.session.planState!), 'goal', '/repo');

    await vi.waitFor(() => expect(env.session.runSnapshot().nextGoal).toBe(GOAL));
  });

  it('is not offered for a run that was discarded', async () => {
    const env = run([task('a', 1), task('b', 2)]);
    await env.user({ command: 'run_plan' });
    await env.pass('a');
    await vi.waitFor(() => expect(env.session.runMergeView()).not.toBeNull());
    await env.user({ command: 'merge_all' });
    await env.pass('b', [NOT_TESTED]);
    await env.end();
    await env.session.discardRun();

    expect(env.session.runSnapshot().nextGoal).toBeUndefined();
  });

  it('waits behind what waits on the person', async () => {
    const env = run([task('a', 1), task('b', 2)]);
    await env.user({ command: 'run_plan' });
    await env.pass('a', [NOT_TESTED]);
    await env.pass('b');
    await env.end();
    expect(await env.user({ command: 'revert_task', task: 'b', confirmed: true })).toMatchObject({ ok: true });
    await env.user({ command: 'merge_all' });

    expect(env.session.escalations()).not.toEqual([]);
    expect(env.session.runSnapshot().nextGoal).toBeUndefined();
  });
});

describe('the next goal where runs merge or go on by themselves', () => {
  it('follows a merge the setting made, and starts no turn', async () => {
    userSettings.mergeAtGatesAutomatically = true;
    const env = run([task('a', 1)]);
    await env.user({ command: 'run_plan' });
    await env.pass('a', [NOT_TESTED]);
    await env.end();

    await vi.waitFor(() => expect(env.offered()).toBe(GOAL));
    expect(env.planner.calls).toEqual([]);
  });

  it('follows the merge of a task the person started on its own', async () => {
    userSettings.mergeAtGatesAutomatically = true;
    const env = run([task('a', 1), task('b', 2)]);
    await env.user({ command: 'skip_task', task: 'b' });
    await env.user({ command: 'run_task', task: 'a' });
    await env.pass('a', [NOT_TESTED]);

    await vi.waitFor(() => expect(env.offered()).toBe(GOAL));
  });

  it('keeps out of the way of a supervisor at Act until its closing turn is over', async () => {
    const env = await supervised([supervisedTask('t1', 1)], {
      isolation: new FakeWorktreeIsolation(), config: { worktreeIsolation: true }, settings: { supervisorLevel: 'act', mergeAtGatesAutomatically: true },
    });
    cleanup.push(() => env.session.destroy());
    const offered = () => env.messages.reduce(reduceRun, EMPTY_RUN).nextGoal;
    await until(() => env.run.of('t1') !== undefined);
    env.run.of('t1').reportComplete({ status: 'done', summary: 'done', findings: [NOT_TESTED] });
    await vi.waitFor(() => expect(env.planner.calls).toHaveLength(1), { timeout: 20_000 });
    expect(env.session.runMergeView()).toBeNull();
    expect(offered()).toBeUndefined();

    env.planner.calls[0].finish(prose('All of it is merged.'));

    await vi.waitFor(() => expect(offered()).toBe(GOAL));
    expect(env.planner.calls).toHaveLength(1);
  });
});
