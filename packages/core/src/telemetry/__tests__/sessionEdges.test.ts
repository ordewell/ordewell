import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeSessions } from '../../services/__tests__/sessionTestKit';
import { ctx, hitLimit, NOW, prose, RESUME_AT, settled, supervised, task, until, wokenUp, type Env, type Options } from '../../services/__tests__/supervisorTestKit';
import { FakeRunnerSession, FakeWorktreeIsolation } from '../../testing';
import { configure, shutdown } from '..';
import { receiver } from './receiver';

// Where an attempt, a run and a wait begin and end, in real sessions: the taps
// that tell it are under test here.

const kit = receiver();
const OFF: Options = { settings: { supervisorLevel: 'off' } };

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  configure(kit.settings(['traces']), {});
});
afterEach(async () => {
  await closeSessions();
  vi.useRealTimers();
});

const sent = async () => {
  vi.useRealTimers();
  await shutdown();
  const spans = kit.rows('traces');
  for (const s of spans) if (s.parent) expect(spans.find(p => p.span === s.parent)?.trace, `${s.name}'s parent`).toBe(s.trace);
  expect(new Set(spans.map(s => s.span)).size).toBe(spans.length);
  return { spans, named: (name: string) => spans.filter(s => s.name === name) };
};
const status = (env: Env, id: string) => env.session.planTasks.find(t => t.id === id)!.status;
const spawned = (env: Env, count: number) => until(() => env.run.spawnedIds().length === count);
function done(s: FakeRunnerSession) {
  s.reportComplete({ status: 'done', summary: 'did it' });
  s.emitTurnEnd('completed');
  s.emitExit(0);
}
const user = { kind: 'user' } as const;
/** Real time, which spans are measured in: the fake clock moves only what the app reads. */
const pass = async (ms: number) => { const from = performance.now(); while (performance.now() - from < ms) await new Promise(resolve => setImmediate(resolve)); };
const lasted = (s: { start: bigint; end: bigint }) => Number(s.end - s.start) / 1e6;

it('spans an attempt that never spawned, from its claim, and links the retry to it', async () => {
  const env = await supervised([task('t1', 1)], { ...OFF, execute: false });
  env.run.runner.spawn.mockImplementationOnce(async () => { await pass(40); throw new Error('ENOENT'); });
  await env.session.execute({ command: 'run_plan' }, user);
  await until(() => env.notices.some(n => n.level === 'error'));
  await settled();
  await env.session.execute({ command: 'retry_task', task: 't1', from: 'fresh' }, user);
  await until(() => env.run.of('t1') !== undefined);
  done(env.run.of('t1'));
  await until(() => status(env, 't1') === 'completed');
  await settled();
  const { named } = await sent();
  const [first, second] = named('attempt');
  expect(named('attempt').map(s => [s.attrs['ordewell.attempt'], s.attrs['ordewell.outcome'], s.failed])).toEqual([[1, 'spawn-failed', true], [2, 'passed', false]]);
  expect(lasted(first)).toBeGreaterThanOrEqual(35);
  expect(second.linked.cause).toBe(first.span);
});

it('keeps an attempt open while its result is checked and lands, after its runner exited', async () => {
  const isolation = new FakeWorktreeIsolation();
  const land = isolation.holdIntegration('t1');
  const env = await supervised([task('t1', 1)], { ...OFF, isolation });
  await spawned(env, 1);
  env.run.of('t1').emitEvent({ type: 'turn_start', text: 'do t1' });
  done(env.run.of('t1'));
  await until(() => isolation.taskIdsFor('integrate').length === 1);
  await pass(40);
  land();
  await until(() => status(env, 't1') === 'completed');
  await settled();
  const { named } = await sent();
  const [exited] = named('runner_turn');
  const [attempt] = named('attempt');
  expect(attempt.attrs['ordewell.outcome']).toBe('passed');
  expect(Number(attempt.end - exited.end) / 1e6).toBeGreaterThanOrEqual(35);
});

it('ends a stopped attempt as stopped, with its run, and starts the next run under another id', async () => {
  const env = await supervised([task('t1', 1)], OFF);
  await spawned(env, 1);
  env.session.stopExecution();
  await settled();
  await env.session.execute({ command: 'run_plan' }, user);
  await spawned(env, 2);
  const { named } = await sent();
  expect(named('attempt').map(s => s.attrs['ordewell.outcome'])).toEqual(['stopped', 'interrupted']);
  expect(named('attempt')[1].linked.cause).toBe(named('attempt')[0].span);
  const [first, second] = named('run');
  expect(first.attrs['ordewell.outcome']).toBe('stopped');
  expect(second.attrs['ordewell.run.id']).not.toBe(first.attrs['ordewell.run.id']);
});

it('spans a script task, which has no runner and no model', async () => {
  const script = { type: 'script', prompt: undefined, assignedRunner: undefined, script: 'echo hi' } as unknown as Parameters<typeof task>[2];
  const env = await supervised([task('s', 1, script)], OFF);
  await until(() => env.scripts.spawnedIds().length === 1);
  env.scripts.of('s').reportScriptExit({ outcome: 'passed' });
  env.scripts.of('s').emitExit(0);
  await until(() => status(env, 's') === 'completed');
  await settled();
  const { named } = await sent();
  const [attempt] = named('attempt');
  expect(named('attempt')).toHaveLength(1);
  expect(attempt.attrs).toMatchObject({ 'ordewell.outcome': 'passed', 'ordewell.attempt.kind': 'ops' });
  expect([attempt.attrs['gen_ai.provider.name'], attempt.attrs['gen_ai.request.model']]).toEqual([undefined, undefined]);
});

it('names the turn that started a run, and no turn for a run the user started during one', async () => {
  const env = await supervised([task('t1', 1)], { ...OFF, execute: false });
  void env.session.continueConversation('hello');
  await until(() => env.planner.calls.length === 1);
  await env.session.execute({ command: 'run_plan' }, user);
  env.planner.calls[0].finish(prose('Hi.'));
  await spawned(env, 1);
  env.session.stopExecution();
  await settled();
  void env.session.continueConversation('run it');
  await until(() => env.planner.calls.length === 2);
  const reply = await env.planner.tools().runPlan!({}, ctx);
  expect(reply.isError, reply.text).toBeFalsy();
  env.planner.calls[1].finish(prose('Running.'));
  await spawned(env, 2);
  const { named } = await sent();
  expect(named('run').map(s => [s.attrs['ordewell.run.trigger'], s.linked.cause])).toEqual([['user', undefined], ['planner-turn', named('planner_turn')[1].span]]);
});

it('ties a supervisor\'s turn to the run that woke it, not to the user', async () => {
  const env = await wokenUp();
  env.planner.calls[0].finish(prose('Looked.'));
  await settled();
  const { named } = await sent();
  const [turn] = named('planner_turn');
  const [run] = named('run');
  expect(turn.attrs).toMatchObject({ 'ordewell.turn.trigger': 'supervisor', 'ordewell.run.id': run.attrs['ordewell.run.id'] });
  expect(Number(turn.attrs['ordewell.turn.wake_ups'])).toBeGreaterThan(0);
  expect(turn.links).toContainEqual([run.trace, run.span]);
  expect(run.linked.cause).toBeUndefined();
});

it('links a task to what it waited for, and a loop\'s rounds each to their own number', async () => {
  const env = await supervised([
    task('build', 1), task('fix', 2, { dependencies: ['check'] }), task('check', 3, { dependencies: ['*'], loop: { body: ['fix'], maxRounds: 3 } }),
  ], OFF);
  await spawned(env, 1);
  done(env.run.of('build'));
  await spawned(env, 2);
  const check = env.run.of('check');
  check.reportComplete({ status: 'failed', summary: 'wrong', reason: 'wrong' });
  check.emitTurnEnd('completed');
  check.emitExit(0);
  await spawned(env, 3);
  done(env.run.of('fix'));
  await spawned(env, 4);
  done(env.run.of('check'));
  await until(() => status(env, 'check') === 'completed');
  await settled();
  const { named } = await sent();
  expect(env.run.spawnedIds()).toEqual(['build', 'check', 'fix', 'check']);
  const rounds = named('attempt').map(s => [s.attrs['ordewell.task.id'], s.attrs['ordewell.loop.round']]);
  expect(rounds).toEqual([['build', undefined], ['check', 1], ['fix', 1], ['check', 2]]);
  expect(named('task').find(s => s.attrs['ordewell.task.id'] === 'check')).toMatchObject({
    attrs: { 'ordewell.task.dependencies': 'build' }, linked: { dependency: named('attempt')[0].span },
  });
});

it('starts a limited task on another runner from the wait its limit left', async () => {
  const env = await supervised([task('t1', 1)], { ...OFF, plan: { runners: ['claude-code', 'codex'] } });
  await spawned(env, 1);
  hitLimit(env.run.of('t1'));
  await until(() => env.session.planTasks[0].resumeAt === RESUME_AT);
  await env.session.execute({ command: 'cancel_resume', task: 't1' }, user);
  await settled();
  env.session.updateTask('t1', { assignedRunner: 'codex' });
  await env.session.execute({ command: 'retry_task', task: 't1', from: 'fresh' }, user);
  await spawned(env, 2);
  done(env.run.of('t1'));
  await until(() => status(env, 't1') === 'completed');
  await settled();
  const { named } = await sent();
  const [wait] = named('waiting');
  expect(named('waiting').map(s => [s.attrs['ordewell.wait.reset'], s.attrs['ordewell.resume_at']])).toEqual([['known', RESUME_AT]]);
  expect(named('wait_cancelled').map(s => s.linked.cause)).toEqual([wait.span]);
  expect(named('attempt').map(s => s.attrs['ordewell.outcome'])).toEqual(['usage-limit', 'passed']);
  expect(named('attempt')[1].linked.cause).toBe(wait.span);
  expect(named('attempt').map(s => s.attrs['gen_ai.provider.name'])).toEqual(['claude-code', 'codex']);
});

it('says a planner limit with no reset waits for the user, and links their next message to it', async () => {
  const env = await supervised([task('t1', 1)], { ...OFF, execute: false, config: { aiProvider: 'claude-code' } });
  const turn = env.session.continueConversation('hello');
  await until(() => env.planner.calls.length === 1);
  env.planner.calls[0].finish({ kind: 'message', text: "You've hit your session limit", researchLog: [], failed: true });
  await turn;
  await settled();
  void env.session.continueConversation('again');
  await until(() => env.planner.calls.length === 2);
  env.planner.calls[1].finish(prose('Here.'));
  await settled();
  const { named } = await sent();
  expect(named('waiting').map(s => s.attrs['ordewell.wait.reset'])).toEqual(['unknown']);
  expect(named('planner_turn')[1].linked.cause).toBe(named('waiting')[0].span);
});

it('calls off a planner\'s resend, and tells each turn by the planner that ran it', async () => {
  const config: Options['config'] = { aiProvider: 'claude-code', orchestratorModel: 'one' };
  const env = await supervised([task('t1', 1)], { ...OFF, execute: false, config });
  const turn = env.session.continueConversation('hello');
  await until(() => env.planner.calls.length === 1);
  hitPlannerLimit(env);
  await turn;
  expect(env.session.cancelPlannerResend()).toBe(true);
  await settled();
  void env.session.continueConversation('again');
  await until(() => env.planner.calls.length === 2);
  env.planner.calls[1].progress!({ type: 'usage', record: { source: 'claude-code', model: 'fallback', inputTokens: 3 } });
  env.planner.calls[1].finish(prose('Here.'));
  await settled();
  const { named } = await sent();
  expect(named('wait_cancelled')).toHaveLength(1);
  expect(named('planner_turn').map(s => [s.attrs['gen_ai.provider.name'], s.attrs['gen_ai.response.model']])).toEqual([['claude-code', undefined], ['claude-code', 'fallback']]);
});

function hitPlannerLimit(env: Env) {
  env.planner.calls[0].finish({ kind: 'message', text: "You've hit your session limit · resets 8:10pm (UTC)", researchLog: [], failed: true });
}

it('keeps two sessions at work at once in traces of their own', async () => {
  const [a, b] = [await supervised([task('t1', 1), task('t2', 2)], OFF), await supervised([task('t1', 1), task('t2', 2)], OFF)];
  await spawned(a, 2);
  await spawned(b, 2);
  for (const env of [a, b]) for (const id of ['t2', 't1']) env.run.of(id).emitEvent({ type: 'turn_start', text: id });
  for (const env of [b, a]) done(env.run.of('t1'));
  for (const env of [a, b]) done(env.run.of('t2'));
  for (const env of [a, b]) await until(() => env.session.planTasks.every(t => t.status === 'completed'));
  await settled();
  expect(a.session.sessionId).not.toBe(b.session.sessionId);
  const { spans, named } = await sent();
  expect(named('run')).toHaveLength(2);
  for (const run of named('run')) {
    const own = spans.filter(s => s.trace === run.trace);
    expect(new Set(own.map(s => s.attrs['session.id']))).toEqual(new Set([run.attrs['session.id']]));
    expect(own.filter(s => s.name === 'attempt').map(s => s.attrs['ordewell.outcome'])).toEqual(['passed', 'passed']);
  }
});
