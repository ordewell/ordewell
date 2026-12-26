import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIMIT, NOW, prose, settled, supervised, task, until, waitForInput, type Env } from './supervisorTestKit';

/**
 * `Session.waitsForPerson`: nothing of the session goes on before a person
 * acts. A phone is told of what only holds up a part of the plan once this
 * holds, and not before (ADR-0088, "What is told").
 */

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

const fails = (env: Env, id: string) => env.run.of(id).reportComplete({ status: 'failed', summary: '', reason: 'it broke' });
const status = (env: Env, id: string) => env.session.planTasks.find((one) => one.id === id)?.status;

describe('with no supervisor', () => {
  const off = { settings: { supervisorLevel: 'off' as const } };

  it('is false beside a task at work, and true once a failure is all that is left', async () => {
    const env = await supervised([task('t1', 1), task('t2', 2)], off);
    await until(() => env.run.spawnedIds().length === 2);
    fails(env, 't1');
    await until(() => status(env, 't1') === 'failed');
    expect(env.session.waitsForPerson).toBe(false);
    env.run.of('t2').reportComplete({ status: 'done', summary: '' });
    await until(() => env.session.waitsForPerson);
    expect(status(env, 't2')).toBe('completed');
  });

  it('does not take a runner that waits for a person for one at work', async () => {
    const env = await supervised([task('t1', 1), task('t2', 2)], off);
    await until(() => env.run.spawnedIds().length === 2);
    fails(env, 't1');
    await until(() => status(env, 't1') === 'failed');
    waitForInput(env.run.of('t2'));
    await until(() => env.session.escalations().some(({ kind }) => kind === 'input'));
    expect(env.session.activity.running).toBe(true);
    expect(env.session.waitsForPerson).toBe(true);
  });

  it('is false while a task behind the one that waits can still start', async () => {
    const env = await supervised([task('t1', 1), task('t2', 2), task('t3', 3)], { ...off, config: { maxParallelSessions: 1 } });
    await until(() => env.run.spawnedIds().length === 1);
    fails(env, 't1');
    await until(() => env.run.spawnedIds().length === 2);
    expect(env.session.waitsForPerson).toBe(false);
  });
});

describe('at Act', () => {
  const act = { settings: { supervisorLevel: 'act' as const } };

  it('is false while the planner is on a failure or about to be, and true once it left it', async () => {
    const env = await supervised([task('t1', 1)], act);
    await until(() => env.run.spawnedIds().length === 1);
    fails(env, 't1');
    await until(() => status(env, 't1') === 'failed');
    expect(env.session.waitsForPerson).toBe(false);
    await until(() => env.planner.calls.length === 1);
    expect(env.session.waitsForPerson).toBe(false);
    env.planner.calls[0].finish(prose('Task 1 needs you.'));
    await until(() => env.session.waitsForPerson);
    expect(status(env, 't1')).toBe('failed');
  });

  it('is false while the planner comes back by itself after its usage limit, and true when it does not', async () => {
    const env = await supervised([task('t1', 1)], act);
    await until(() => env.run.spawnedIds().length === 1);
    fails(env, 't1');
    await until(() => env.planner.calls.length === 1);
    env.planner.calls[0].finish({ kind: 'message', text: LIMIT, researchLog: [], failed: true });
    await until(() => env.session.planState?.plannerResend !== undefined);
    await settled();
    const { plannerResend } = env.session.planState!;
    expect(plannerResend?.at).toBeDefined();
    expect(env.session.waitsForPerson).toBe(false);
    delete plannerResend!.at;
    expect(env.session.waitsForPerson).toBe(true);
  });
});
