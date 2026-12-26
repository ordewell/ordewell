import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpToolReply } from '../mcp';
import { WAKE_DEBOUNCE_MS } from '../Supervisor';
import { rootMandate } from '../Mandate';
import { taskOf } from './sessionTestKit';
import { ctx, hitLimit, NOW, prose, settled, supervised, task, until, type Env, type Options } from './supervisorTestKit';

/** Ways past the retry guards at each level, and healthy work they stopped, as a review found them (ADR-0029, ADR-0056 M10). */

type Level = 'root' | 'child';
const RUNNERS = ['claude-code', 'codex'];
const child: NonNullable<Options['child']> = { depth: 1, mandate: () => rootMandate({ level: 'act', autorun: true, autonomous: true, delegationTokens: 0, runners: RUNNERS, models: { 'claude-code': [], codex: [] } } as never) };
const at = (level: Level, supervisorRetryLimit = 1): Options => ({
  settings: { supervisorLevel: 'act', autorun: true, supervisorRetryLimit },
  config: { maxParallelSessions: 12, enabledRunners: RUNNERS } as never,
  plan: { runners: RUNNERS } as never,
  ...(level === 'child' ? { child } : {}),
});
const spawns = (env: Env, id: string) => env.run.spawnedIds().filter((s) => s === id).length;
const tools = (env: Env) => env.planner.tools() as unknown as Record<string, (args: unknown, c: typeof ctx) => Promise<McpToolReply>>;
const edit = (env: Env, ...ops: unknown[]) => tools(env).editPlan({ ops }, ctx);
const again = (env: Env, message: string) => tools(env).retryTask({ task: '1', from: 'fresh', message }, ctx);
const ended = new WeakMap<Env, number>();
const woken = (env: Env) => env.planner.calls.length > (ended.get(env) ?? 0);

async function linger(): Promise<void> {
  for (let i = 0; i < 40; i++) { await settled(); await new Promise((r) => setImmediate(r)); }
}
async function endTurn(env: Env): Promise<void> {
  if (!woken(env)) return;
  ended.set(env, env.planner.calls.length);
  env.planner.calls.at(-1)!.finish(prose('Done.'));
  await linger();
}
/** Tasks that wait for input one after another, each opening the planner's next turn. */
const wakers = () => ['w0', 'w1', 'w2', 'w3', 'w4', 'w5'].map((id, i) => task(id, 10 + i));
async function wakeBy(env: Env, turn: number): Promise<void> {
  if (!woken(env)) env.run.of(`w${turn}`).waitForInput();
  await settled();
  await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
  await until(() => woken(env));
}
async function begun(level: Level, limit?: number, first = [task('t1', 1)]): Promise<Env> {
  const env = await supervised([...first, ...wakers()], at(level, limit));
  await until(() => spawns(env, 't1') === 1 && spawns(env, 'w5') === 1);
  return env;
}
const fails = async (env: Env, id: string) => { env.run.of(id).reportComplete({ status: 'failed', summary: '', reason: 'broken' }); await linger(); };
const passes = async (env: Env, id: string) => { env.run.of(id).reportComplete({ status: 'done', summary: '' }); await until(() => taskOf(env.session, id)!.status === 'completed'); };
const turnFails = async (env: Env, id: string) => {
  const s = env.run.of(id);
  s.emitEvent({ type: 'error', message: 'API Error: 529 {"type":"overloaded_error","message":"Overloaded"}' });
  s.emitTurnEnd('failed');
  await linger();
};

beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe.each<Level>(['root', 'child'])('the retry guards hold every way round them (%s)', (level) => {
  /** Task 1 ends as `end` has it, the planner does `go`, and again: how often it started in all. */
  async function startsOver(end: (env: Env, turn: number) => unknown, go: (env: Env, turn: number) => Promise<unknown>, env: Env): Promise<number> {
    for (let turn = 0; turn < 5; turn++) {
      const before = spawns(env, 't1');
      await end(env, turn);
      await linger();
      await wakeBy(env, turn);
      await go(env, turn);
      await endTurn(env);
      if (spawns(env, 't1') === before) break;
    }
    return spawns(env, 't1');
  }
  const runAgain = async (env: Env) => { await tools(env).stopRun({}, ctx); await linger(); await tools(env).runPlan({}, ctx); };

  it.each<[string, (env: Env) => unknown, number]>([
    ['its turn failed', (env) => turnFails(env, 't1'), 2],
    ['it waited at a checkpoint', (env) => { void env.run.of('t1').callCheckpoint('May I go on?').catch(() => undefined); }, 2],
    // Two resumes in a row may hit the limit at once.
    ['its usage limit paused it', (env) => hitLimit(env.run.of('t1')), 3],
  ])('stops the whole run and runs it again where %s', async (_how, end, most) => {
    expect(await startsOver(end, runAgain, await begun(level))).toBe(most);
  });

  it('moves a task back and forth between two runners at their limits', async () => {
    const move = (env: Env, turn: number) => edit(env, { op: 'update', taskId: '#1', changes: { assignedRunner: turn % 2 === 0 ? 'codex' : 'claude-code' } });
    const end = (env: Env, turn: number) => {
      if (turn % 2 === 0) return hitLimit(env.run.of('t1'));
      const s = env.run.of('t1');
      s.emitEvent({ type: 'error', message: "You've hit your usage limit. Try again later." });
      s.emitOutput("You've hit your usage limit. Try again later.\n");
      return s.emitTurnEnd('failed');
    };
    expect(await startsOver(end, move, await begun(level))).toBeLessThanOrEqual(3);
  });

  it('starts a loop\'s check over and over in its second round', async () => {
    const env = await begun(level, 1, [task('t1', 1, { loop: { body: ['fix'], maxRounds: 2 } }), task('fix', 2, { dependencies: ['t1'] })]);
    await fails(env, 't1');
    await until(() => spawns(env, 'fix') === 1);
    await passes(env, 'fix');
    await until(() => spawns(env, 't1') === 2);
    const go = async (e: Env, turn: number) => { await tools(e).stopTask({ task: '1' }, ctx); await (turn % 2 === 0 ? tools(e).runTask({ task: '1' }, ctx) : again(e, `again ${turn}`)); };
    expect(await startsOver((e) => e.run.of('t1').waitForInput(), go, env)).toBe(3);
  });

  it.each<[string, (env: Env, id: string) => Promise<unknown>, typeof fails]>([
    ['beside the one that failed', async () => undefined, fails],
    ['after skipping the one that failed', (env, id) => tools(env).skipTask({ task: id, reason: 'broken' }, ctx), fails],
    ['after renaming and removing the one that failed', async (env, id) => { await edit(env, { op: 'update', taskId: id, changes: { title: 'Old', prompt: 'old' } }); await edit(env, { op: 'remove', taskId: id }); }, fails],
    ['after removing the one whose turn failed', (env, id) => edit(env, { op: 'remove', taskId: id }), turnFails],
  ])('adds the same work again %s', async (_how, first, end) => {
    const env = await begun(level);
    let id = 't1';
    let starts = 0;
    let refusal = '';
    for (let turn = 0; turn < 5 && !refusal; turn++) {
      await end(env, id);
      await wakeBy(env, turn);
      await first(env, id);
      const known = new Set(env.run.spawnedIds());
      const added = await edit(env, { op: 'add', task: { title: 'Task t1', prompt: 'do t1' } });
      if (added.isError) refusal = added.text;
      await tools(env).runPlan({}, ctx);
      await endTurn(env);
      const fresh = env.run.spawnedIds().find((one) => !known.has(one));
      if (!fresh) break;
      starts++;
      id = fresh;
    }
    expect(starts).toBeLessThanOrEqual(1);
    expect(refusal).toContain('Edit refused');
  });
});

describe.each<Level>(['root', 'child'])('the retry guards leave healthy work alone (%s)', (level) => {
  it('a retry at work as the run is stopped starts with the next run, at its limit too', async () => {
    const env = await begun(level);
    await fails(env, 't1');
    await wakeBy(env, 0);
    await again(env, 'do it so');
    await endTurn(env);
    for (let turn = 1; turn < 5; turn++) {
      expect(spawns(env, 't1')).toBe(turn + 1);
      await wakeBy(env, turn);
      await tools(env).stopRun({}, ctx);
      await linger();
      await tools(env).runPlan({}, ctx);
      await endTurn(env);
    }
    expect(spawns(env, 't1')).toBe(6);
  });

  it('a retry paused on a usage limit starts with the next run, at its limit too', async () => {
    const env = await begun(level);
    await fails(env, 't1');
    await wakeBy(env, 0);
    await again(env, 'do it so');
    await endTurn(env);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    await endTurn(env);
    hitLimit(env.run.of('t1'));
    await linger();
    await wakeBy(env, 1);
    await tools(env).stopRun({}, ctx);
    await linger();
    await tools(env).runPlan({}, ctx);
    await endTurn(env);
    expect(spawns(env, 't1')).toBe(3);
  });

  it('a watch that passes and is armed again, hour after hour', async () => {
    const env = await begun(level);
    for (let turn = 0; turn < 6; turn++) {
      await passes(env, 't1');
      await wakeBy(env, turn);
      const armed = await edit(env, { op: 'rearm', taskId: '#1' });
      expect(armed.isError, armed.text).toBeFalsy();
      await endTurn(env);
      await until(() => spawns(env, 't1') === turn + 2);
    }
  });

  it('work added again once it passed under its new id', async () => {
    const env = await begun(level);
    await fails(env, 't1');
    const add = () => edit(env, { op: 'add', task: { title: 'Task t1', prompt: 'do it another way' } });
    for (let turn = 0; turn < 4; turn++) {
      await wakeBy(env, turn);
      const known = new Set(env.run.spawnedIds());
      const added = await add();
      expect(added.isError, added.text).toBeFalsy();
      await tools(env).runPlan({}, ctx);
      await endTurn(env);
      await passes(env, env.run.spawnedIds().find((one) => !known.has(one))!);
    }
  });
});
