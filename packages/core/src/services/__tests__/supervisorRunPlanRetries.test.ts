import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpToolReply } from '../mcp';
import { WAKE_DEBOUNCE_MS } from '../Supervisor';
import { taskOf } from './sessionTestKit';
import { ctx, NOW, prose, settled, supervised, task, until, type Env, type Options } from './supervisorTestKit';

/**
 * A supervisor's `run_plan` beside work that failed before (ADR-0029, Loop
 * guards): only what the call would really start is a retry. Seen live: a
 * watcher that had failed, was fixed and was running made every `run_plan` for
 * other work a refused retry of it.
 */

const act = (settings: Options['settings'] = {}): Options => ({ settings: { supervisorLevel: 'act', ...settings } });
const notes = (env: Env) => env.session.planState!.conversationHistory!.filter((e) => e.kind === 'supervisor').map((e) => e.content);
const limitNotes = (env: Env) => notes(env).filter((n) => n.startsWith('Loop guard, retry limit'));
const spawns = (env: Env, id: string) => env.run.spawnedIds().filter((s) => s === id).length;
const said = (result: McpToolReply) => { const body = JSON.parse(result.text) as { result?: string; reason?: string }; return body.result ?? body.reason ?? ''; };

/** Task 1, which another task waits for, so its failure wakes the supervisor while task 2 runs. */
const watched = () => [task('t1', 1), task('t2', 2), task('after', 3, { dependencies: ['t1'] })];

const runPlan = (env: Env) => env.planner.tools().runPlan!({}, ctx);
const edit = (env: Env, ...ops: unknown[]) => env.planner.tools().editPlan!({ ops: ops as never }, ctx);
const add = (title: string) => ({ op: 'add', task: { title, prompt: `do ${title}` } });
const retry = (env: Env, message: string, ref = '1') => env.planner.tools().retryTask!({ task: ref, from: 'session', message }, ctx);

/** How many of its wake-up turns are over: a task left on hold may wake the supervisor by itself. */
const ended = new WeakMap<Env, number>();

/** End the open wake-up turn. */
async function endTurn(env: Env, text = 'Done.'): Promise<void> {
  ended.set(env, env.planner.calls.length);
  env.planner.calls.at(-1)!.finish(prose(text));
  await settled();
}

/** The task's attempt fails, and the supervisor is in its wake-up turn on it. */
async function fails(env: Env, id: string): Promise<void> {
  env.run.of(id).reportComplete({ status: 'failed', summary: '', reason: 'broken' });
  await settled();
  await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
  await until(() => env.planner.calls.length > (ended.get(env) ?? 0));
}

async function passes(env: Env, id: string): Promise<void> {
  env.run.of(id).reportComplete({ status: 'done', summary: '' });
  await until(() => taskOf(env.session, id)!.status === 'completed');
}

/** Task 2 waits for input, and the supervisor is in its wake-up turn on that. */
async function wokenByOther(env: Env, id = 't2'): Promise<void> {
  env.run.of(id).waitForInput();
  await settled();
  await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
  await until(() => env.planner.calls.length > (ended.get(env) ?? 0));
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a supervisor\'s run_plan while a task that failed before is running', () => {
  it('starts unrelated work, and neither refuses nor counts the running task', async () => {
    const env = await supervised(watched(), act({ supervisorRetryLimit: 2 }));
    await fails(env, 't1');
    await retry(env, 'fix the watcher');
    await endTurn(env);
    await until(() => spawns(env, 't1') === 2);
    await wokenByOther(env);

    await edit(env, add('Unrelated'));
    for (let i = 0; i < 4; i++) expect((await runPlan(env)).isError).toBeFalsy();
    await endTurn(env);

    await until(() => env.run.spawnedIds().length === 4);
    expect(limitNotes(env)).toEqual([]);
    // One retry of the two is spent, not five.
    await fails(env, 't1');
    expect((await retry(env, 'fix it again')).isError).toBeFalsy();
  });

  it('is no identical retry of one retried from its session, whose prompt is unchanged', async () => {
    const env = await supervised(watched(), act());
    await fails(env, 't1');
    await retry(env, 'carry on, the disk has room again');
    // In the same reply the retry has not started yet, and in a later one it runs.
    expect((await runPlan(env)).isError).toBeFalsy();
    await endTurn(env);
    await until(() => spawns(env, 't1') === 2);
    await wokenByOther(env);

    const later = await runPlan(env);

    expect(later.isError, later.text).toBeFalsy();
    expect(notes(env).filter((n) => n.startsWith('Loop guard'))).toEqual([]);
  });
});

describe('a pass', () => {
  it('clears the retries counted for the task, so a watcher re-armed on purpose starts with none', async () => {
    const env = await supervised(watched(), act({ supervisorRetryLimit: 1 }));
    await fails(env, 't1');
    await retry(env, 'fix the watcher');
    await endTurn(env);
    await until(() => spawns(env, 't1') === 2);
    await passes(env, 't1');
    await wokenByOther(env);
    await edit(env, { op: 'rearm', taskId: '#1' });
    await endTurn(env);
    await until(() => spawns(env, 't1') === 3);

    await fails(env, 't1');

    expect((await retry(env, 'the new trouble')).isError).toBeFalsy();
  });
});

describe('a task past its retry limit', () => {
  /** Both tasks over: task 1 failed past the limit of one, task 2 passed. */
  async function pastLimit(): Promise<Env> {
    const env = await supervised(watched(), act({ supervisorRetryLimit: 1 }));
    await passes(env, 't2');
    await fails(env, 't1');
    await retry(env, 'fix it');
    await endTurn(env);
    await until(() => spawns(env, 't1') === 2);
    await fails(env, 't1');
    return env;
  }

  it('is left failed and named by a run_plan that starts everything else, and the person hears of it once', async () => {
    const env = await pastLimit();
    await edit(env, add('Unrelated'));

    const first = await runPlan(env);

    expect(first.isError, first.text).toBeFalsy();
    expect(said(first)).toContain('Left as it is: task #1 "Task t1"');
    await endTurn(env);
    await until(() => env.run.spawnedIds().length === 4);
    expect(spawns(env, 't1')).toBe(2);
    expect(taskOf(env.session, 't1')!.status).toBe('failed');
    expect(limitNotes(env)).toHaveLength(1);
    expect(limitNotes(env)[0]).toContain('task #1 "Task t1"');
  });

  it('stays refused for run_task and retry_task, and for a run_plan with nothing else to start', async () => {
    const env = await pastLimit();

    expect(said(await env.planner.tools().runTask!({ task: '1' }, ctx))).toMatch(/^Task #1 "Task t1" failed/);
    expect(said(await retry(env, 'again'))).toMatch(/^Refused by the retry limit/);
    const run = await runPlan(env);
    expect(run.isError).toBe(true);
    expect(said(run)).toMatch(/^Refused by the retry limit/);
    expect(limitNotes(env)).toHaveLength(1);
  });

  it('is not re-armed by an edit either', async () => {
    const env = await pastLimit();

    const rearmed = await edit(env, { op: 'rearm', taskId: '#1', changes: { prompt: 'do t1 another way' } });

    expect(rearmed.isError).toBe(true);
    expect(taskOf(env.session, 't1')!.status).toBe('failed');
    expect(limitNotes(env)).toHaveLength(1);
  });
});

describe('a re-arm of a failed task by the supervisor\'s edit', () => {
  it('is one retry with the run_plan after it, and the limit stops the task that keeps failing', async () => {
    const env = await supervised(watched(), act({ supervisorRetryLimit: 2 }));
    for (let round = 1; round <= 2; round++) {
      await fails(env, 't1');
      expect((await edit(env, { op: 'rearm', taskId: '#1', changes: { prompt: `do t1, try ${round}` } })).isError).toBeFalsy();
      expect((await runPlan(env)).isError).toBeFalsy();
      expect((await runPlan(env)).isError).toBeFalsy();
      await endTurn(env);
      await until(() => spawns(env, 't1') === round + 1);
    }
    await fails(env, 't1');

    expect((await edit(env, { op: 'rearm', taskId: '#1', changes: { prompt: 'do t1, try 3' } })).isError).toBe(true);
    const run = await runPlan(env);
    expect(run.isError, run.text).toBeFalsy();
    expect(said(run)).toContain('Task #1 "Task t1" failed and stays failed');
    await endTurn(env);
    expect(spawns(env, 't1')).toBe(3);
  });

  it('counts with no run_plan after it, in a run that starts it by itself', async () => {
    const env = await supervised(watched(), act({ supervisorRetryLimit: 1 }));
    await fails(env, 't1');
    await edit(env, { op: 'rearm', taskId: '#1', changes: { prompt: 'do t1 better' } });
    await endTurn(env);
    await until(() => spawns(env, 't1') === 2);
    await fails(env, 't1');

    expect(said(await retry(env, 'again'))).toMatch(/^Refused by the retry limit/);
  });

  it('is one retry with the retry_task after it, which starts it at once', async () => {
    const env = await supervised(watched(), act({ supervisorRetryLimit: 2 }));
    await fails(env, 't1');
    await edit(env, { op: 'rearm', taskId: '#1', changes: { prompt: 'do t1 better' } });
    const started = await env.planner.tools().retryTask!({ task: '1', from: 'fresh' }, ctx);
    expect(started.isError, started.text).toBeFalsy();
    await endTurn(env);
    await until(() => spawns(env, 't1') === 2);
    await fails(env, 't1');

    expect((await retry(env, 'the second of two')).isError).toBeFalsy();
  });

  it('left unchanged is put on hold by the run_plan rather than run the same way again, and a retry with a note starts it', async () => {
    const env = await supervised(watched(), { ...act(), config: { maxParallelSessions: 4 } });
    await fails(env, 't1');
    await edit(env, { op: 'rearm', taskId: '#1' }, add('Unrelated'));

    const run = await runPlan(env);
    expect(run.isError, run.text).toBeFalsy();
    expect(said(run)).toContain('Left as it is: task #1 "Task t1"');
    await endTurn(env);
    await until(() => env.run.spawnedIds().length === 3);
    expect(spawns(env, 't1')).toBe(1);

    await wokenByOther(env);
    const noted = await env.planner.tools().retryTask!({ task: '1', from: 'fresh', message: 'Import from ./lib.' }, ctx);
    expect(noted.isError, noted.text).toBeFalsy();
    await endTurn(env);
    await until(() => spawns(env, 't1') === 2);
  });
});

it('retries what failed in a run that is over, each once counted, as run_plan does there', async () => {
  const env = await supervised([task('t1', 1)], act({ supervisorRetryLimit: 1 }));
  await fails(env, 't1');
  await edit(env, { op: 'update', taskId: '#1', changes: { prompt: 'do t1 better' } });
  expect((await runPlan(env)).isError).toBeFalsy();
  await endTurn(env);
  await until(() => spawns(env, 't1') === 2);
  await fails(env, 't1');
  await edit(env, { op: 'update', taskId: '#1', changes: { prompt: 'do t1 even better' } });

  expect(said(await runPlan(env))).toMatch(/^Refused by the retry limit/);
});
