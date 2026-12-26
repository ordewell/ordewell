import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpToolReply } from '../mcp';
import { WAKE_DEBOUNCE_MS } from '../Supervisor';
import { rootMandate } from '../Mandate';
import { taskOf } from './sessionTestKit';
import { ctx, hitLimit, NOW, prose, settled, supervised, task, until, type Env, type Options } from './supervisorTestKit';

/**
 * The retry guards hold every planner that acts by itself (ADR-0029, ADR-0056
 * M10): a subplanner as the root's supervisor, a start of work that never got
 * the status failed as one that did, and no resume of a usage limit's pause.
 */

type Level = 'root' | 'child';
const LEVELS: Level[] = ['root', 'child'];

const childNode = (): NonNullable<Options['child']> => ({ depth: 1, mandate: () => rootMandate({ level: 'act', autorun: true, autonomous: true, delegationTokens: 0, runners: ['claude-code'], models: { 'claude-code': [] } } as never) });
const at = (level: Level, settings: Options['settings'] = {}, parallel = 6): Options => ({
  settings: { supervisorLevel: 'act', ...settings },
  config: { maxParallelSessions: parallel },
  ...(level === 'child' ? { child: childNode() } : {}),
});
const spawns = (env: Env, id: string) => env.run.spawnedIds().filter((s) => s === id).length;
const tools = (env: Env) => env.planner.tools() as unknown as Record<string, (args: unknown, c: typeof ctx) => Promise<McpToolReply>>;
const retry = (env: Env, message: string, from = 'fresh') => tools(env).retryTask({ task: '1', from, message }, ctx);
const edit = (env: Env, ...ops: unknown[]) => tools(env).editPlan({ ops }, ctx);
const notes = (env: Env) => env.session.planState!.conversationHistory!.filter((e) => e.kind === 'supervisor').map((e) => e.content);
const ended = new WeakMap<Env, number>();

async function linger(): Promise<void> {
  for (let i = 0; i < 40; i++) { await settled(); await new Promise((r) => setImmediate(r)); }
}
async function endTurn(env: Env): Promise<void> {
  ended.set(env, env.planner.calls.length);
  env.planner.calls.at(-1)!.finish(prose('Done.'));
  await settled();
}
async function wake(env: Env): Promise<void> {
  await settled();
  await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
  await until(() => env.planner.calls.length > (ended.get(env) ?? 0));
}
async function fails(env: Env, id: string): Promise<void> {
  env.run.of(id).reportComplete({ status: 'failed', summary: '', reason: 'broken' });
  await settled();
}
/** A start waits for the reply that asked for it to end. */
async function startsAgain(env: Env, id: string, n: number): Promise<void> {
  await endTurn(env);
  await until(() => spawns(env, id) === n);
}
const watched = () => [task('t1', 1), task('t2', 2), task('after', 3, { dependencies: ['t1'] })];

beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('a subplanner at its retry limit', () => {
  it('is refused, told what it can still do, and asks no person', async () => {
    const env = await supervised(watched(), at('child', { supervisorRetryLimit: 2 }));
    await fails(env, 't1');
    await wake(env);
    for (const n of [2, 3]) {
      expect((await retry(env, `try ${n}`)).isError).toBeFalsy();
      await startsAgain(env, 't1', n);
      await fails(env, 't1');
      await wake(env);
    }

    const refused = await retry(env, 'try 4');

    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('Refused by the retry limit');
    expect(refused.text).toContain('checkpoint');
    expect(refused.text).not.toContain('user');
    await linger();
    expect(spawns(env, 't1')).toBe(3);
    expect(notes(env).join()).not.toMatch(/needs you/);

    // The rest of its plan is still its to finish.
    const skipped = await tools(env).skipTask({ task: '1', reason: 'cannot be done here' }, ctx);
    expect(skipped.isError, skipped.text).toBeFalsy();
    await endTurn(env);
    await until(() => spawns(env, 'after') === 1);
  });

  it('starts the rest of a run_plan beside a task past its limit', async () => {
    const env = await supervised(watched(), at('child', { supervisorRetryLimit: 0 }));
    await fails(env, 't1');
    await wake(env);
    await fails(env, 't2');
    await edit(env, { op: 'add', task: { title: 'Unrelated', prompt: 'x' } });
    const run = await tools(env).runPlan({}, ctx);
    expect(run.isError, run.text).toBeFalsy();
    await endTurn(env);
    await linger();
    expect(spawns(env, 't1')).toBe(1);
    expect(env.run.spawnedIds()).toHaveLength(3);
  });

  it('may not retry unchanged after a failure', async () => {
    const env = await supervised(watched(), at('child'));
    await fails(env, 't1');
    await wake(env);
    const refused = await tools(env).retryTask({ task: '1', from: 'fresh' }, ctx);
    expect(refused.text).toContain('failed with this same prompt and model');
    expect(refused.text).not.toContain('user');
  });

  it('is held on an edit that re-arms, and on adding again what it retried and removed', async () => {
    const env = await supervised(watched(), at('child', { supervisorRetryLimit: 1 }));
    await fails(env, 't1');
    await wake(env);
    await edit(env, { op: 'rearm', taskId: '#1', changes: { prompt: 'another way' } });
    await startsAgain(env, 't1', 2);
    await fails(env, 't1');
    await wake(env);
    const again = await edit(env, { op: 'rearm', taskId: '#1', changes: { prompt: 'a third way' } });
    expect(again.text).toContain('retry limit');
    const removed = await edit(env, { op: 'update', taskId: '#3', changes: { dependencies: [] } }, { op: 'remove', taskId: '#1' });
    expect(removed.isError, removed.text).toBeFalsy();
    const back = await edit(env, { op: 'add', task: { title: 'Task t1', prompt: 'a third way' } });
    expect(back.text).toContain('Edit refused');
  });

  it('starts with a clean count after a pass', async () => {
    const env = await supervised(watched(), at('child', { supervisorRetryLimit: 1 }));
    await fails(env, 't1');
    await wake(env);
    await retry(env, 'try 2');
    await startsAgain(env, 't1', 2);
    env.run.of('t1').reportComplete({ status: 'done', summary: '' });
    await until(() => taskOf(env.session, 't1')!.status === 'completed');
    env.run.of('t2').waitForInput();
    env.run.of('after').waitForInput();
    await wake(env);
    await edit(env, { op: 'rearm', taskId: '#1' });
    await startsAgain(env, 't1', 3);
    await fails(env, 't1');
    await wake(env);
    expect((await retry(env, 'try again')).isError).toBeFalsy();
  });

  it('gets a fresh count when the plan above continues it, whose own retry that was', async () => {
    const env = await supervised(watched(), at('child', { supervisorRetryLimit: 0 }));
    await fails(env, 't1');
    await wake(env);
    expect((await retry(env, 'again')).isError).toBe(true);
    await fails(env, 't2');
    await endTurn(env);
    await linger();
    const run = await env.session.execute({ command: 'run_plan' }, { kind: 'subplanner', depth: 1, above: true });
    expect(run.ok, run.message).toBe(true);
    if (env.planner.calls.length > ended.get(env)!) await endTurn(env);
    await until(() => spawns(env, 't1') === 2);
  });

  it('goes on from a plan saved before it was held', async () => {
    const env = await supervised(watched(), { ...at('child', { supervisorRetryLimit: 1 }), execute: false, plan: { supervision: { guards: { retries: {}, failedWith: {}, edits: { removed: [], changed: [] }, told: [] } } as never } });
    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });
    await until(() => spawns(env, 't1') === 1);
    await fails(env, 't1');
    await wake(env);
    expect((await retry(env, 'try 2')).isError).toBeFalsy();
    await startsAgain(env, 't1', 2);
    await fails(env, 't1');
    await wake(env);
    expect((await retry(env, 'try 3')).isError).toBe(true);
  });
});

describe.each(LEVELS)('a start by run_task after an attempt that never got the status failed (%s)', (level) => {
  it('counts when the start never reached its runner', async () => {
    const env = await supervised([task('t1', 1), task('t2', 2), task('after', 3, { dependencies: ['t2'] })], { ...at(level, { supervisorRetryLimit: 1 }), execute: false });
    let tries = 0;
    const real = env.run.runner.spawn.getMockImplementation()!;
    env.run.runner.spawn.mockImplementation(async (o) => { if (o.taskId === 't1') { tries++; throw new Error('ENOENT'); } return real(o); });
    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });
    await until(() => tries === 1 && spawns(env, 't2') === 1);
    await linger();
    await fails(env, 't2');
    await wake(env);
    const answers: boolean[] = [];
    for (let i = 0; i < 5; i++) {
      answers.push((await tools(env).runTask({ task: '1' }, ctx)).isError === true);
      await linger();
    }
    expect(tries).toBe(2);
    expect(answers).toEqual([false, true, true, true, true]);
  });

  it('counts when the turn ended with no result and the task was stopped', async () => {
    const env = await supervised(watched(), at(level, { supervisorRetryLimit: 1 }));
    env.run.of('t1').waitForInput();
    await wake(env);
    let refused = false;
    for (let i = 0; i < 5 && !refused; i++) {
      await tools(env).stopTask({ task: '1' }, ctx);
      refused = (await tools(env).runTask({ task: '1' }, ctx)).isError === true;
      await linger();
      if (!refused) { env.run.of('t1').waitForInput(); await settled(); }
    }
    expect(refused).toBe(true);
    expect(spawns(env, 't1')).toBe(2);
  });

  it('counts when the whole run was stopped on it and run again', async () => {
    const env = await supervised(watched(), at(level, { supervisorRetryLimit: 1 }));
    env.run.of('t1').waitForInput();
    await wake(env);
    for (let i = 0; i < 4; i++) {
      await tools(env).stopRun({}, ctx);
      await linger();
      await tools(env).runPlan({}, ctx);
      await endTurn(env);
      await linger();
      if (spawns(env, 't1') === i + 2) env.run.of('t1').waitForInput();
      else env.run.of('t2').waitForInput();
      await wake(env);
    }
    expect(spawns(env, 't1')).toBe(2);
    // Task 2 was working each time: stopping the run says nothing against it.
    expect(spawns(env, 't2')).toBeGreaterThan(2);
  });
});

describe.each(LEVELS)('resuming a task its runner\'s usage limit paused (%s)', (level) => {
  const pause = async (env: Env) => { hitLimit(env.run.of('t1')); await until(() => taskOf(env.session, 't1')!.awaitingReason === 'usage-limit'); await linger(); };

  it('counts for nothing, however many days it is needed', async () => {
    const env = await supervised(watched(), at(level, { supervisorRetryLimit: 1 }));
    for (let day = 0; day < 6; day++) {
      // A quiet hour woke it meanwhile, with nothing to do.
      if (env.planner.calls.length > (ended.get(env) ?? 0)) await endTurn(env);
      await pause(env);
      await wake(env);
      const resumed = await retry(env, 'go on', 'session');
      expect(resumed.isError, resumed.text).toBeFalsy();
      await until(() => spawns(env, 't1') === day + 2);
      await endTurn(env);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
    }
    await fails(env, 't1');
    await wake(env);
    expect((await retry(env, 'do it another way')).isError).toBeFalsy();
  });

  it('is refused for a while once it hit the limit again at once, twice in a row, and the task goes on by itself', async () => {
    const env = await supervised(watched(), at(level, { supervisorRetryLimit: 5 }));
    env.run.of('t2').waitForInput();
    await wake(env);
    let resumed = 0;
    let refusal = '';
    for (let i = 0; i < 6; i++) {
      await pause(env);
      const reply = await retry(env, 'go on', 'session');
      if (reply.isError) { refusal = reply.text; break; }
      resumed++;
      await until(() => spawns(env, 't1') === resumed + 1);
    }
    expect(resumed).toBe(2);
    expect(refusal).toContain('usage limit');
    expect(taskOf(env.session, 't1')!.resumeAt).toBeTruthy();
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    await until(() => spawns(env, 't1') === 4);
  });
});
