import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDLE_TIMEOUT_MS } from '../VerdictEngine';
import { QUIET_CEILING_MS } from '../WakePolicy';
import { saves, testWorkspace } from './sessionTestKit';
import { changeSettings, NOW, prose, settled, supervised, task, until, type Env, type Options } from './supervisorTestKit';

/** What a held silence must survive in a real session (ADR-0057 R4), its planner's cache seen to last an hour. */

const MINUTE = 60_000;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

async function hourCache(tasks = [task('t1', 1)], options: Options = {}): Promise<Env> {
  const env = await supervised(tasks, options);
  Object.assign(env.planner.aiService, { promptCacheSeenMs: () => 60 * MINUTE });
  return env;
}

async function pass(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await settled();
}

const quietLines = (env: Env): number[] => env.planner.calls.map((c) => c.message.match(/has gone quiet/g)?.length ?? 0);

describe('a silence held for the planner', () => {
  it('is told of after the clock was set back, not once the clock is there again', async () => {
    const env = await hourCache();
    await pass(IDLE_TIMEOUT_MS + MINUTE);
    vi.setSystemTime(Date.now() - 180 * MINUTE);

    await pass(2 * QUIET_CEILING_MS);
    expect(quietLines(env)[0]).toBe(1);
  });

  it('goes in one update with the others after the computer slept', async () => {
    const env = await hourCache([task('t1', 1), task('t2', 2), task('t3', 3)]);
    await pass(IDLE_TIMEOUT_MS + MINUTE);
    vi.setSystemTime(Date.now() + 600 * MINUTE);

    for (let i = 0; i < 30; i++) {
      await pass(MINUTE);
      env.planner.calls[0]?.finish(prose('All three are stuck.'));
    }
    expect(quietLines(env)).toEqual([3]);
  });

  it('is not put off by those that came while the supervisor was Off', async () => {
    const env = await hourCache([task('t1', 1)], { settings: { supervisorLevel: 'off' } });
    for (let i = 0; i < 3; i++) {
      await pass(IDLE_TIMEOUT_MS + MINUTE);
      env.run.of('t1').emitOutput('working\n');
    }
    changeSettings(env, { supervisorLevel: 'watch' });

    await pass(IDLE_TIMEOUT_MS + QUIET_CEILING_MS);
    expect(quietLines(env)).toEqual([1]);
  });

  it('opens no turn once the user has stopped the run', async () => {
    const env = await hourCache([task('t1', 1), task('t2', 2)]);
    await pass(IDLE_TIMEOUT_MS + MINUTE);
    await env.session.execute({ command: 'stop_run' }, { kind: 'user' });

    await pass(40 * MINUTE);
    expect(env.planner.calls).toHaveLength(0);
    expect(env.session.plannerAtWork).toBe(false);
  });

  it('hides no hold the run stands idle behind once its task is stopped', async () => {
    const env = await hourCache([task('t1', 1), task('t2', 2, { dependencies: ['t1'] })], { settings: { supervisorLevel: 'act' } });
    await pass(IDLE_TIMEOUT_MS + MINUTE);
    await env.session.execute({ command: 'stop_task', task: 't1' }, { kind: 'supervisor', level: 'act' });
    await settled();

    await pass(6_000);
    expect(env.planner.calls[0].message).toContain('the run is idle: nothing is running and nothing can start');
    expect(quietLines(env)).toEqual([0]);
  });

  it('starts again with the attempt a restart runs, which is told of in its turn', async () => {
    const before = await hourCache();
    await pass(IDLE_TIMEOUT_MS + MINUTE);
    const saved = structuredClone(saves(before.session).mock.lastCall![0]);
    expect(JSON.stringify(saved)).toContain('"kind":"task_idle"');
    before.session.destroy();

    const env = await hourCache([task('x', 1)], { execute: false });
    env.session.loadPlan(saved as never, 'build it', testWorkspace, { sessionId: 'reloaded' });
    await pass(MINUTE);
    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });
    await until(() => env.run.spawnedIds().includes('t1'));

    await pass(IDLE_TIMEOUT_MS + QUIET_CEILING_MS - MINUTE);
    expect(quietLines(env)).toEqual([]);
    await pass(MINUTE);
    expect(quietLines(env)).toEqual([1]);
  });
});
