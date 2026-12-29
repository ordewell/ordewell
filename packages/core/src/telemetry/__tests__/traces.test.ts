import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { EnvConfig } from '../../interfaces/EnvConfig';
import { FakeWorktreeIsolation } from '../../testing';
import { makeSession, saves, testWorkspace } from '../../services/__tests__/sessionTestKit';
import { plan, supervised, task } from '../../services/__tests__/supervisorTestKit';
import { attrs, bodies, config, link, requests, server, spans } from './receiver';

it('posts only numbered run, task and attempt spans with final usage to loopback', async () => {
  vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:1');
  const start = Date.now();
  const { session, run } = await supervised([task('a', 1, { title: 'CANARY-title', prompt: 'CANARY-prompt' })], { config });
  const first = run.of('a');
  first.emitEvent({ type: 'usage', record: { source: 'fake', model: 'C:\\CANARY-dir\\model', inputTokens: 300, outputTokens: 9 } });
  first.reportComplete({ status: 'done', summary: 'CANARY-reply' });
  first.emitTurnEnd('completed');
  first.emitExit(0);
  await vi.waitFor(() => expect(spans).toHaveLength(3));
  const [root, work, attempt] = spans;
  expect(spans.map(s => s.name)).toEqual(['Run', 'T0001', 'T0001 / 1']);
  expect([work.parent, attempt.parent]).toEqual([root.span, work.span]);
  for (const s of spans) {
    expect(s.trace).toEqual(root.trace);
    expect(s.status?.code).toBe(1);
    expect(attrs(s)['session.id']).toBe(session.sessionId);
    expect(s.start).toBeGreaterThanOrEqual(start * 1e6);
    expect(s.end).toBeGreaterThanOrEqual(s.start);
    expect(s.end).toBeLessThanOrEqual(Date.now() * 1e6);
  }
  expect(attrs(attempt)).toMatchObject({ 'gen_ai.agent.name': 'claude-code', 'gen_ai.request.model': 'model',
    'gen_ai.usage.input_tokens': 300, 'gen_ai.usage.output_tokens': 9 });
  expect(Buffer.concat(bodies).toString()).not.toContain('CANARY');
});

it('closes a lone task on Stop and leaves unstarted tasks out', async () => {
  const { session } = await supervised([task('b', 2, { subtasks: [task('a', 1)] })], { config, execute: false });
  await session.execute({ command: 'force_start', task: 'a' }, { kind: 'user' });
  session.stopExecution();
  await vi.waitFor(() => expect(spans).toHaveLength(3));
  expect(spans.map(s => s.name)).toEqual(['Run', 'T0002.1', 'T0002.1 / 1']);
  expect(spans.map(s => attrs(s)['ordewell.outcome'])).toEqual(['stopped', 'stopped', 'stopped']);
  expect(spans.every(s => s.status === undefined)).toBe(true);
});

it('omits account names and links to earlier runs after reload', async () => {
  const { session, run } = await supervised([task('a', 1)], { config, settings: { supervisorLevel: 'off' } });
  run.of('a').emitEvent({ type: 'error', message: 'CANARY-error' });
  run.of('a').emitExit(1);
  await vi.waitFor(() => expect(spans).toHaveLength(3));
  const saved = structuredClone(saves(session).mock.calls.at(-1)![0]);
  saved.tasks[0].assignedRunner = 'claude-code:jane-doe';
  saved.runners = ['claude-code:jane-doe'];
  const next = await supervised([], { config: { ...config, enabledRunners: saved.runners }, execute: false });
  next.session.loadPlan(saved, 'again', testWorkspace, { sessionId: session.sessionId });
  await next.session.execute({ command: 'retry_task', task: 'a', from: 'fresh' }, { kind: 'user' });
  next.session.stopExecution();
  await vi.waitFor(() => expect(spans).toHaveLength(6));
  const [first, second] = spans.filter(s => s.name === 'Run');
  const retry = spans.find(s => s.name === 'T0001 / 2')!;
  expect(Buffer.concat(bodies).toString()).not.toContain('jane-doe');
  expect(attrs(retry)['gen_ai.agent.name']).toBe('claude-code');
  expect(first.trace).not.toEqual(second.trace);
  expect(second.links).toEqual([]);
  expect(retry.links).toEqual([]);
  expect(saved).not.toHaveProperty('trace');
  expect(Buffer.concat(bodies).toString()).not.toContain('CANARY');
});

it('links a retry only to the preceding attempt in the same run', async () => {
  const { session, run } = await supervised([task('a', 1), task('b', 2)], { config, settings: { supervisorLevel: 'off' } });
  run.of('a').reportComplete({ status: 'failed', summary: '', reason: 'try again' });
  run.of('a').emitExit(1);
  await vi.waitFor(() => expect(session.planState?.tasks[0].status).toBe('failed'));
  await session.execute({ command: 'retry_task', task: 'a', from: 'fresh' }, { kind: 'user' });
  await vi.waitFor(() => expect(run.spawnedIds().filter(id => id === 'a')).toHaveLength(2));
  session.stopExecution();
  await vi.waitFor(() => expect(spans).toHaveLength(6));
  const first = spans.find(s => s.name === 'T0001 / 1')!;
  const retry = spans.find(s => s.name === 'T0001 / 2')!;
  expect(first.status?.code).toBe(2);
  expect(retry.trace).toEqual(first.trace);
  expect(retry.links).toEqual([link(first)]);
});

it('links a script to its prerequisite without attributing a model or runner', async () => {
  const { run, scripts } = await supervised([task('a', 1), task('b', 2, {
    dependencies: ['a'], type: 'script', commands: [['echo', 'ok']], prompt: '',
  })], { config });
  run.of('a').reportComplete({ status: 'done', summary: 'ok' });
  run.of('a').emitExit(0);
  await vi.waitFor(() => expect(scripts.of('b')).toBeDefined());
  scripts.of('b').emitExit(0);
  await vi.waitFor(() => expect(spans).toHaveLength(5));
  const script = spans.find(s => s.name === 'T0002 / 1')!;
  expect(Object.keys(attrs(script)).some(k => k.startsWith('gen_ai.'))).toBe(false);
  expect(spans.find(s => s.name === 'T0002')!.links).toContainEqual(link(spans.find(s => s.name === 'T0001')!));
});

it('drops a hanging request and a redirect, recovers and warns once per outage', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const stop = async (path: string) => {
    const { session } = await supervised([task('a', 1)], { config: { traces: { ...config.traces, path } } });
    session.stopExecution();
  };
  await stop('/hang');
  await stop('/redirect');
  await stop('/é');
  await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(3));
  expect(requests).toEqual(['/hang', '/redirect', '/%C3%A9'].map(p => 'POST ' + p + ' application/x-protobuf'));
  const warnings = () => warn.mock.calls.filter(([line]) => String(line).includes('OTLP'));
  expect(warnings()).toHaveLength(1);
  server.close();
  await once(server, 'close');
  await stop('/down');
  await vi.waitFor(() => expect(warnings()).toHaveLength(2));
});

it('reads the endpoint once per run, defaults to off and ignores invalid settings with one warning', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.stubEnv('ORDEWELL_TRACES', undefined);
  vi.stubEnv('ORDEWELL_TRACES_PATH', '');
  const settings = new EnvConfig();
  const session = makeSession({ config: settings });
  session.loadPlan(plan([task('a', 1)]), 'goal', testWorkspace);
  for (const value of ['bad', 'bad', String(config.traces.port), '']) {
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    vi.stubEnv('ORDEWELL_TRACES', 'true');
    vi.stubEnv('ORDEWELL_TRACES_PORT', value);
    session.stopExecution();
    if (value === 'bad') expect(settings.traces.enabled).toBe(false);
  }
  await vi.waitFor(() => expect(spans).toHaveLength(3));
  expect(spans.map(s => s.name)).toContain('T0001 / 4');
  expect(spans.every(s => s.links.length === 0)).toBe(true);
  expect(warn.mock.calls.filter(([line]) => String(line).includes('invalid trace settings'))).toHaveLength(1);
});

it('counts the usage a runner reports while it winds down', async () => {
  const { run, messages } = await supervised([task('a', 1)], { config });
  const a = run.of('a');
  run.runner.stop.mockImplementation(() => a.stop());
  a.emitEvent({ type: 'usage', record: { source: 'fake', inputTokens: 300, outputTokens: 9 } });
  a.reportComplete({ status: 'done', summary: 'ok' });
  await vi.waitFor(() => expect(a.stopped).toBe(true));
  await vi.waitFor(() => expect(messages.some(m => m.type === 'execution_complete')).toBe(true));
  a.emitEvent({ type: 'usage', record: { source: 'fake', inputTokens: 100, outputTokens: 5 } });
  a.emitExit(0);
  await vi.waitFor(() => expect(spans).toHaveLength(3));
  expect(attrs(spans[2])).toMatchObject({ 'gen_ai.usage.input_tokens': 400, 'gen_ai.usage.output_tokens': 14 });
});

it('reports work that passed and then met a merge conflict as waiting on the user', async () => {
  const isolation = new FakeWorktreeIsolation();
  isolation.outcomes.set('a', 'conflict');
  const { session, run } = await supervised([task('a', 1)], { config: { ...config, conflictRepairAttempts: 0 }, isolation, execute: false });
  await session.execute({ command: 'force_start', task: 'a' }, { kind: 'user' });
  await vi.waitFor(() => expect(run.spawnedIds()).toHaveLength(1));
  run.of('a').reportComplete({ status: 'done', summary: 'ok' });
  await vi.waitFor(() => expect(spans).toHaveLength(3));
  expect(spans.map(s => attrs(s)['ordewell.outcome'])).toEqual(['awaiting_user', 'awaiting_user', 'passed']);
  expect(spans.map(s => s.status?.code)).toEqual([undefined, undefined, 1]);
});

it.each([['a', 'b'], ['b', 'a']])('fails the run when task %s failed and task %s waits on the user', async (failing, waiting) => {
  const isolation = new FakeWorktreeIsolation();
  isolation.outcomes.set(waiting, 'conflict');
  const { session, run } = await supervised([task('a', 1), task('b', 2)], {
    config: { ...config, conflictRepairAttempts: 0 }, isolation, settings: { supervisorLevel: 'off' }, execute: false,
  });
  for (const id of ['a', 'b']) await session.execute({ command: 'force_start', task: id }, { kind: 'user' });
  await vi.waitFor(() => expect(run.spawnedIds()).toHaveLength(2));
  run.of(failing).reportComplete({ status: 'failed', summary: '', reason: 'no' });
  run.of(failing).emitExit(1);
  await vi.waitFor(() => expect(session.planState?.tasks.find(t => t.id === failing)?.status).toBe('failed'));
  run.of(waiting).reportComplete({ status: 'done', summary: 'ok' });
  await vi.waitFor(() => expect(spans).toHaveLength(5));
  expect(attrs(spans[0])['ordewell.outcome']).toBe('failed');
  expect(spans[0].status?.code).toBe(2);
});

it('never ends a span before it started when the clock is set back', async () => {
  const { session } = await supervised([task('a', 1)], { config });
  vi.spyOn(Date, 'now').mockReturnValue(1000);
  session.stopExecution();
  await vi.waitFor(() => expect(spans).toHaveLength(3));
  for (const s of spans) expect(s.end).toBeGreaterThanOrEqual(s.start);
});
