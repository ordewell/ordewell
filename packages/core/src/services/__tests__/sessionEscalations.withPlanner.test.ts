import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMessage } from '../SessionMessage';
import { EMPTY_RUN, reduceRun } from '../runView';
import { WAKE_DEBOUNCE_MS } from '../Supervisor';
import { taskOf } from './sessionTestKit';
import { changeSettings, NOW, prose, settled, supervised, task, until, type Env } from './supervisorTestKit';

/**
 * Who a failure is with (ADR-0053): the person, but for as long as the wake-up
 * turn that was told of it runs at Act. A client folded off the stream says the
 * same, since the turn's start and end each send the list.
 */

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

afterEach(() => { vi.useRealTimers(); });

const PLAN = () => [task('broken', 1), task('next', 2, { dependencies: ['broken'] }), task('beside', 3)];

const withPlanner = (env: Env): (true | undefined)[] => env.session.escalations().filter((e) => e.task?.id === 'broken').map((e) => e.withPlanner);
const streamed = (env: Env) => (env.messages as SessionMessage[]).reduce((view, m) => reduceRun(view, m), EMPTY_RUN).escalations;

async function fail(env: Env, id = 'broken'): Promise<void> {
  await until(() => env.run.spawnedIds().includes(id));
  env.run.of(id).reportComplete({ status: 'failed', summary: 'no', reason: 'It did not build.' });
  await until(() => taskOf(env.session, id)?.status === 'failed');
}

async function wake(env: Env, calls = 1): Promise<void> {
  await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
  await until(() => env.planner.calls.length === calls);
}

describe('a failure while the planner is on it', () => {
  it('is with the planner while the turn woken for it runs, and the person\'s again once that turn leaves it', async () => {
    const env = await supervised(PLAN(), { settings: { supervisorLevel: 'act' } });
    await fail(env);
    expect(withPlanner(env)).toEqual([undefined]);

    await wake(env);
    expect(withPlanner(env)).toEqual([true]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(streamed(env)).toEqual(env.session.escalations());

    // What a turn leaves standing with work behind it wakes the planner once more (ADR-0057 R4), and no third time.
    env.planner.calls[0].finish(prose('I leave this to you.'));
    await until(() => env.planner.calls.length === 2);
    expect(withPlanner(env)).toEqual([true]);
    env.planner.calls[1].finish(prose('It needs the user.'));
    await settled();
    expect(withPlanner(env)).toEqual([undefined]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(streamed(env)).toEqual(env.session.escalations());
    env.session.destroy();
  });

  it('stays the person\'s to answer meanwhile', async () => {
    const env = await supervised(PLAN(), { settings: { supervisorLevel: 'act' } });
    await fail(env);
    await wake(env);
    const [failure] = env.session.escalations();
    expect(failure.options.map((o) => o.id)).toContain('retry');
    expect(await env.session.answerEscalation(failure.id, 'retry')).toMatchObject({ ok: true });
    env.session.destroy();
  });

  it('is the person\'s below Act, though a turn was told of it', async () => {
    const env = await supervised(PLAN(), { settings: { supervisorLevel: 'watch' } });
    await fail(env);
    await wake(env);
    expect(withPlanner(env)).toEqual([undefined]);
    env.session.destroy();
  });

  it('is the person\'s once they stop the run, or lower the level', async () => {
    const stopped = await supervised(PLAN(), { settings: { supervisorLevel: 'act' } });
    await fail(stopped);
    await wake(stopped);
    stopped.session.stopExecution();
    await settled();
    expect(withPlanner(stopped)).toEqual([undefined]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(streamed(stopped)).toEqual(stopped.session.escalations());
    stopped.session.destroy();

    const lowered = await supervised(PLAN(), { settings: { supervisorLevel: 'act' } });
    await fail(lowered);
    await wake(lowered);
    changeSettings(lowered, { supervisorLevel: 'watch' });
    expect(withPlanner(lowered)).toEqual([undefined]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(streamed(lowered)).toEqual(lowered.session.escalations());
    lowered.session.destroy();
  });

  it('is the person\'s when it failed after that turn began, which has not read it', async () => {
    const env = await supervised(PLAN(), { settings: { supervisorLevel: 'act' } });
    await fail(env);
    await wake(env);
    await fail(env, 'beside');
    expect(env.session.escalations().find((e) => e.task?.id === 'beside')?.withPlanner).toBeUndefined();
    env.session.destroy();
  });

  it('is the person\'s when the same task fails again under that turn, also once the news of it waits for the next', async () => {
    const env = await supervised(PLAN(), { settings: { supervisorLevel: 'act' } });
    await fail(env);
    await wake(env);
    // The turn holds a retry's start, and lets a force start by.
    expect(await env.session.execute({ command: 'force_start', task: 'broken' }, { kind: 'user' })).toMatchObject({ ok: true });
    await until(() => env.run.spawnedIds().filter((id) => id === 'broken').length === 2);
    await fail(env);
    expect(withPlanner(env)).toEqual([undefined]);
    await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS * 2);
    await settled();
    expect(env.planner.calls).toHaveLength(1);
    expect(withPlanner(env)).toEqual([undefined]);
    env.session.destroy();
  });
});
