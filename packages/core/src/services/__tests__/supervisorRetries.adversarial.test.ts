import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { McpToolReply } from '../mcp';
import { WAKE_DEBOUNCE_MS } from '../Supervisor';
import { taskOf } from './sessionTestKit';
import { ctx, NOW, prose, settled, supervised, task, until, type Env, type Options } from './supervisorTestKit';

/** Ways past a supervisor's loop guards, and holds they set wrongly, as a review found them (ADR-0029). */

const act = (settings: Options['settings'] = {}, maxParallelSessions = 3): Options => ({ settings: { supervisorLevel: 'act', ...settings }, config: { maxParallelSessions } });
const spawns = (env: Env, id: string) => env.run.spawnedIds().filter((s) => s === id).length;
const tools = (env: Env) => env.planner.tools() as unknown as Record<string, (args: unknown, c: typeof ctx) => Promise<McpToolReply>>;
const runPlan = (env: Env) => tools(env).runPlan({}, ctx);
const edit = (env: Env, ...ops: unknown[]) => tools(env).editPlan({ ops }, ctx);
const ended = new WeakMap<Env, number>();
const woken = (env: Env) => env.planner.calls.length > (ended.get(env) ?? 0);

async function endTurn(env: Env): Promise<void> {
  ended.set(env, env.planner.calls.length);
  env.planner.calls.at(-1)!.finish(prose('Done.'));
  await settled();
}
/** Give the real I/O of a start time to happen, or not. */
async function linger(): Promise<void> {
  for (let i = 0; i < 40; i++) { await settled(); await new Promise((r) => setImmediate(r)); }
}
async function wake(env: Env): Promise<void> {
  await settled();
  await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
  await until(() => woken(env));
}
/** Wake the supervisor on something else: another running task waits for input. */
async function wakeBy(env: Env, id: string): Promise<void> {
  if (!woken(env)) env.run.of(id).waitForInput();
  await wake(env);
}
async function fails(env: Env, id: string): Promise<void> {
  env.run.of(id).reportComplete({ status: 'failed', summary: '', reason: 'broken' });
  await wake(env);
}

beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

it('a loop check re-armed between rounds is held to the retry limit', async () => {
  const env = await supervised([
    task('t1', 1, { loop: { body: ['fix'], maxRounds: 2 } }),
    task('fix', 2, { dependencies: ['t1'] }),
    ...['w0', 'w1', 'w2', 'w3'].map((id, i) => task(id, 3 + i)),
  ], act({ supervisorRetryLimit: 1 }, 8));
  await until(() => spawns(env, 't1') === 1 && spawns(env, 'w3') === 1);
  const log: unknown[] = [];
  for (let i = 0; i < 4; i++) {
    env.run.of('t1').reportComplete({ status: 'failed', summary: '', reason: 'broken' });
    await settled();
    await wakeBy(env, `w${i}`);
    const r = await edit(env, { op: 'rearm', taskId: '#1' });
    log.push([taskOf(env.session, 't1')!.status, taskOf(env.session, 't1')!.loopRound, r.isError, r.text.slice(0, 200)]);
    await endTurn(env);
    await linger();
    if (r.isError) break;
    // The round's fix lands, and the check runs again: from round 1, since the re-arm cleared its rounds.
    const fix = env.session.planState!.tasks.find((t) => /fix/i.test(t.title))!.id;
    if (taskOf(env.session, fix)!.status === 'in_progress') env.run.of(fix).reportComplete({ status: 'done', summary: '' });
    const n = i + 2;
    await until(() => spawns(env, 't1') === n);
  }
  // Two sets of two rounds are all a limit of one retry allows.
  expect(spawns(env, 't1')).toBeLessThanOrEqual(4);
});

it('a failed task given a loop is still held to the retry limit when re-armed', async () => {
  const env = await supervised([task('t1', 1), ...['w0', 'w1', 'w2', 'w3'].map((id, i) => task(id, 2 + i))], act({ supervisorRetryLimit: 1 }, 8));
  await until(() => spawns(env, 'w3') === 1);
  const log: unknown[] = [];
  for (let i = 0; i < 4; i++) {
    env.run.of('t1').reportComplete({ status: 'failed', summary: '', reason: 'broken' });
    await settled();
    await wakeBy(env, `w${i}`);
    if (i === 0) {
      const looped = await edit(env, { op: 'add', handle: 'fix', task: { title: 'Fix', prompt: 'fix it', dependencies: ['#1'] } }, { op: 'update', taskId: '#1', changes: { loop: { body: ['fix'], maxRounds: 2 } } });
      log.push(looped.text.slice(0, 300));
    }
    const r = await edit(env, { op: 'rearm', taskId: '#1' });
    log.push([taskOf(env.session, 't1')!.status, r.isError, r.text.slice(0, 200)]);
    await endTurn(env);
    await linger();
    if (r.isError) break;
    // The round's fix lands, and the check runs again: from round 1, since the re-arm cleared its rounds.
    const fix = env.session.planState!.tasks.find((t) => /fix/i.test(t.title))!.id;
    if (taskOf(env.session, fix)!.status === 'in_progress') env.run.of(fix).reportComplete({ status: 'done', summary: '' });
    const n = i + 2;
    await until(() => spawns(env, 't1') === n);
  }
  // Two sets of two rounds are all a limit of one retry allows.
  expect(spawns(env, 't1')).toBeLessThanOrEqual(4);
});

it('a task whose turn keeps failing is held to the limit when re-armed, as when retried', async () => {
  const env = await supervised([task('t1', 1), ...['w0', 'w1', 'w2', 'w3'].map((id, i) => task(id, 2 + i))], act({ supervisorRetryLimit: 1 }, 8));
  await until(() => spawns(env, 'w3') === 1);
  const log: unknown[] = [];
  for (let i = 0; i < 4; i++) {
    const s = env.run.of('t1');
    s.emitEvent({ type: 'error', message: 'API Error: 529 {"type":"overloaded_error","message":"Overloaded"}' });
    s.emitTurnEnd('failed');
    await settled();
    await wakeBy(env, `w${i}`);
    const before = [taskOf(env.session, 't1')!.status, taskOf(env.session, 't1')!.awaitingReason];
    const r = await edit(env, { op: 'rearm', taskId: '#1' });
    log.push([before, r.isError, r.text.slice(0, 200)]);
    await endTurn(env);
    await linger();
    if (r.isError) break;
  }
  expect(spawns(env, 't1')).toBeLessThanOrEqual(2);
});

it('a re-armed task still waiting on its dependency spends no retry on stop_run and run_plan', async () => {
  const env = await supervised([task('t1', 1), task('t2', 2), task('after', 3, { dependencies: ['t1'] })], act({ supervisorRetryLimit: 2 }));
  await fails(env, 't1');
  const armed = await edit(env, { op: 'rearm', taskId: '#1', changes: { prompt: 'do t1 on top of t2', dependencies: ['#2'] } });
  expect(armed.isError, armed.text).toBeFalsy();
  const log: unknown[] = [];
  for (let i = 0; i < 2; i++) {
    log.push((await tools(env).stopRun({}, ctx)).text.slice(0, 150));
    await linger();
    log.push((await runPlan(env)).text.slice(0, 400));
    await endTurn(env);
    await until(() => spawns(env, 't2') === i + 2);
    env.run.of('t2').waitForInput();
    await wake(env);
  }
  env.run.of('t2').reportComplete({ status: 'done', summary: '' });
  await endTurn(env);
  await linger();
  // Failed once, never retried yet: with a limit of 2 it has to start.
  expect(spawns(env, 't1')).toBe(2);
});

it('what the user\'s Execute readied again is not put on hold by the supervisor\'s run_plan', async () => {
  const env = await supervised([task('t1', 1), task('t2', 2), task('t3', 3), task('after', 4, { dependencies: ['t1'] })], { ...act({}, 2), execute: false });
  const user = { kind: 'user' } as const;
  await env.session.execute({ command: 'approve_review' }, user).catch(() => {});
  await env.session.execute({ command: 'stop_run' }, user);
  await linger();
  const log: unknown[] = [];
  log.push((await env.session.execute({ command: 'retry_task', task: 't1', from: 'fresh' } as never, user)).message);
  log.push((await env.session.execute({ command: 'run_task', task: 't1' }, user)).message);
  log.push((await env.session.execute({ command: 'run_task', task: 't2' }, user)).message);
  await linger();
  env.run.of('t1').reportComplete({ status: 'failed', summary: '', reason: 'broken' });
  await linger();
  log.push((await env.session.execute({ command: 'run_task', task: 't3' }, user)).message);
  log.push((await env.session.execute({ command: 'run_plan' }, user)).message);
  await linger();
  log.push(taskOf(env.session, 't1')!.status, env.run.spawnedIds().join());
  const n = spawns(env, 't1');
  env.run.of('t2').waitForInput();
  await wake(env);
  await edit(env, { op: 'add', task: { title: 'Unrelated', prompt: 'x' } });
  log.push((await runPlan(env)).text);
  env.run.of('t3').reportComplete({ status: 'done', summary: '' });
  await endTurn(env);
  await linger();
  expect(spawns(env, 't1')).toBe(n + 1);
});

it('a hold the loop guard set does not outlast the user\'s own Execute', async () => {
  const env = await supervised([task('t1', 1), task('t2', 2), task('after', 3, { dependencies: ['t1'] })], act());
  await fails(env, 't1');
  await edit(env, { op: 'rearm', taskId: '#1' }, { op: 'add', task: { title: 'Unrelated', prompt: 'x' } });
  const left = await runPlan(env);
  expect(left.text).toContain('Left as it is');
  await endTurn(env);
  await linger();
  const user = { kind: 'user' } as const;
  await env.session.execute({ command: 'stop_run' }, user);
  await linger();
  const again = await env.session.execute({ command: 'run_plan' }, user);
  expect(again.ok, again.message).toBe(true);
  // The hold itself had woken the supervisor, and no start is made while its turn is open.
  if (woken(env)) await endTurn(env);
  await until(() => spawns(env, 't1') === 2);
});

it('a failed task re-armed behind a new fix task starts after the fix, run_plan or not', async () => {
  const env = await supervised([task('t1', 1), task('t2', 2), task('after', 3, { dependencies: ['t1'] })], act({}, 4));
  await fails(env, 't1');
  const armed = await edit(env, { op: 'add', handle: 'fix', task: { title: 'Fix', prompt: 'fix it' } }, { op: 'rearm', taskId: '#1', changes: { dependencies: ['fix'] } });
  const run = await runPlan(env);
  expect(armed.isError, armed.text).toBeFalsy();
  expect(run.isError, run.text).toBeFalsy();
  await endTurn(env);
  await linger();
  const fix = env.run.spawnedIds().at(-1)!;
  if (fix !== 't2') env.run.of(fix).reportComplete({ status: 'done', summary: '' });
  await linger();
  expect(spawns(env, 't1')).toBe(2);
});

it('a hold the loop guard set is no hold of the user\'s Execute in the run under way either', async () => {
  const env = await supervised([task('t1', 1), task('t2', 2), task('after', 3, { dependencies: ['t1'] })], act());
  await fails(env, 't1');
  await edit(env, { op: 'rearm', taskId: '#1' }, { op: 'add', task: { title: 'Unrelated', prompt: 'x' } });
  expect((await runPlan(env)).text).toContain('Left as it is');
  const joined = await env.session.execute({ command: 'run_plan' }, { kind: 'user' });
  expect(joined.ok, joined.message).toBe(true);
  // Theirs to start now, so the supervisor's next call does not hold it again.
  expect((await runPlan(env)).text).not.toContain('Left as it is');
  await endTurn(env);
  await until(() => spawns(env, 't1') === 2);
});
