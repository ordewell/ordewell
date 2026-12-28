import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { TaskLogEvent } from '../../models/TaskLog';
import type { UsageRecord } from '../../models/Usage';
import { configure, observe, shutdown, type AttemptStep, type TelemetryContext, type TelemetryEvent } from '..';
import { receiver } from './receiver';

// The edges of a trace, told event by event: what comes late, twice, out of
// order, or in a process that did not see the start.

const kit = receiver();
type Step = AttemptStep extends infer S ? S extends AttemptStep ? Omit<S, 'taskId' | 'attempt'> : never : never;
interface Teller {
  tell: (event: TelemetryEvent, context?: TelemetryContext) => void;
  start: (turnId: string, context?: TelemetryContext) => void;
  end: (turnId: string, outcome?: 'message' | 'error') => void;
  spent: (record: Partial<UsageRecord>, turnId?: string) => void;
  attempt: (taskId: string, attempt: number, step: Step, context?: TelemetryContext) => void;
  log: (taskId: string, attempt: number, ...events: TaskLogEvent[]) => void;
}
function session(id = 'session'): Teller {
  const tell: Teller['tell'] = (event, context = {}) => observe(id, event, () => context);
  return {
    tell,
    start: (turnId, context) => tell({ type: 'planner_turn_started', turnId }, context),
    end: (turnId, outcome = 'message') => tell({ type: 'planner_turn_ended', turnId, outcome }),
    spent: (record, turnId) => tell({ type: 'usage', record: { source: 'p', ...record }, turnId }),
    attempt: (taskId, attempt, step, context) => tell({ type: 'attempt', taskId, attempt, ...step } as TelemetryEvent, context),
    log: (taskId, attempt, ...events) => tell({ type: 'task_log', taskId, attempt, events }),
  };
}
const claimed: Step = { step: 'claimed', kind: 'change' };
const ended = (ending: 'passed' | 'failed' | 'usage-limit' | 'stopped'): Step => ({ step: 'ended', ending });
const all = async () => {
  await shutdown();
  const spans = kit.rows('traces');
  return { spans, named: (name: string) => spans.filter(s => s.name === name) };
};
type Spans = Awaited<ReturnType<typeof all>>['spans'];
const input = (spans: Spans) => spans.reduce((sum, s) => sum + Number(s.attrs['gen_ai.usage.input_tokens'] ?? 0), 0);
/** Every span once, and none whose parent was never sent or is of another trace. */
function whole(spans: Spans) {
  expect(new Set(spans.map(s => s.span)).size).toBe(spans.length);
  for (const s of spans) if (s.parent) expect(spans.find(p => p.span === s.parent)?.trace, `${s.name}'s parent`).toBe(s.trace);
}

it('puts usage that comes after its turn on that turn, not on the one open by then', async () => {
  configure(kit.settings(['traces']), {});
  const { start, end, spent } = session();
  start('one');
  end('one');
  start('two');
  spent({ inputTokens: 5 }, 'one');
  spent({ inputTokens: 7 }, 'two');
  end('two');
  spent({ inputTokens: 11 }, 'two');
  const { spans, named } = await all();
  const [one, two] = named('planner_turn');
  expect([one.attrs['gen_ai.usage.input_tokens'], two.attrs['gen_ai.usage.input_tokens']]).toEqual([undefined, 7]);
  expect(named('usage').map(s => [s.parent, s.attrs['gen_ai.usage.input_tokens']])).toEqual([[one.span, 5], [two.span, 11]]);
  expect(input(spans)).toBe(23);
  whole(spans);
});

it('tells the usage of an attempt that ended under it, after its run and a session closed', async () => {
  configure(kit.settings(['traces']), {});
  const { tell, attempt, log } = session();
  tell({ type: 'run_start' });
  attempt('a', 1, claimed);
  log('a', 1, { type: 'turn_start', message: '' });
  attempt('a', 1, ended('failed'));
  attempt('a', 2, claimed);
  log('a', 1, { type: 'usage', record: { source: 'r', inputTokens: 3 } });
  attempt('a', 2, ended('passed'));
  tell({ type: 'session_closed' });
  log('a', 2, { type: 'usage', record: { source: 'r', inputTokens: 4 } });
  const { spans, named } = await all();
  expect(named('usage').map(s => [s.parent, s.attrs['gen_ai.usage.input_tokens']]))
    .toEqual([[named('runner_turn')[0].span, 3], [named('attempt')[1].span, 4]]);
  whole(spans);
});

it('keeps each model\'s tokens apart in a turn of several, and a remainder with no model on the turn', async () => {
  configure(kit.settings(), {});
  const { start, end, spent } = session();
  start('t', { provider: 'p', model: 'asked' });
  spent({ model: 'large', inputTokens: 100, outputTokens: 10 });
  spent({ model: 'small', inputTokens: 20, outputTokens: 2, cachedInputTokens: 8 });
  spent({ model: 'large', inputTokens: 1 });
  spent({ inputTokens: 5, aggregate: true });
  spent({ model: 'small', inputTokens: 3, aggregate: true });
  end('t');
  const { spans, named } = await all();
  const [turn] = named('planner_turn');
  expect(turn.attrs).toMatchObject({ 'gen_ai.request.model': 'asked', 'gen_ai.response.model': 'large', 'gen_ai.usage.input_tokens': 106, 'gen_ai.usage.output_tokens': 10 });
  expect(named('usage').map(s => [s.parent, s.attrs['gen_ai.response.model'], s.attrs['gen_ai.usage.input_tokens'], s.attrs['gen_ai.usage.cache_read.input_tokens']]))
    .toEqual([[turn.span, 'small', 20, 8], [turn.span, 'small', 3, undefined]]);
  expect(input(spans)).toBe(129);
  // Metrics and logs count the same tokens, each once.
  const measured = kit.rows('metrics').find(m => m.name === 'gen_ai.client.token.usage')!.points.filter(p => p.labels['gen_ai.token.type'] === 'input');
  expect(measured.reduce((sum, p) => sum + p.sum!, 0)).toBe(129);
  expect(kit.rows('logs').filter(l => l.name === 'usage').reduce((sum, l) => sum + Number(l.attrs['gen_ai.usage.input_tokens']), 0)).toBe(129);
});

it('leaves out what nobody reported, and says a zero that was', async () => {
  configure(kit.settings(['traces', 'metrics']), {});
  const { start, end, spent } = session();
  start('none');
  spent({});
  end('none');
  start('cached');
  spent({ cachedInputTokens: 9 });
  end('cached');
  start('zero');
  spent({ inputTokens: 4, outputTokens: 0 });
  end('zero');
  const { named } = await all();
  const usage = named('planner_turn').map(s => Object.fromEntries(Object.entries(s.attrs).filter(([k]) => k.startsWith('gen_ai.usage'))));
  expect(usage).toEqual([{}, { 'gen_ai.usage.cache_read.input_tokens': 9 }, { 'gen_ai.usage.input_tokens': 4, 'gen_ai.usage.output_tokens': 0 }]);
});

it('says what was asked for and what answered, through a switch and for a model that was not applied', async () => {
  configure(kit.settings(['traces']), {});
  const { tell, start, end, attempt, log } = session();
  start('1', { provider: 'alpha', model: 'asked' });
  tell({ type: 'usage', record: { source: 'alpha', model: 'other' } });
  tell({ type: 'usage', record: { source: 'alpha', model: 'other', inputTokens: 1 } });
  end('1');
  start('2', { provider: 'beta', model: 'next' });
  tell({ type: 'usage', record: { source: 'gamma', model: 'next', inputTokens: 1 } });
  end('2');
  // Nothing reported: nothing is claimed of what answered.
  start('3', { provider: 'beta', model: 'next' });
  end('3');
  tell({ type: 'run_start' });
  attempt('a', 1, claimed, { task: () => ({ runner: 'runner', model: 'planned' }) });
  log('a', 1, { type: 'turn_start', message: '' }, { type: 'usage', record: { source: 'runner', model: 'fallback', inputTokens: 2 } }, { type: 'turn_end', reason: 'completed' });
  const { named } = await all();
  const said = (s: Spans[number]) => ['gen_ai.provider.name', 'ordewell.requested.provider', 'gen_ai.request.model', 'gen_ai.response.model'].map(k => s.attrs[k]);
  expect(named('planner_turn').map(said)).toEqual([
    ['alpha', undefined, 'asked', 'other'], ['gamma', 'beta', 'next', 'next'], ['beta', undefined, 'next', undefined],
  ]);
  expect(said(named('runner_turn')[0])).toEqual(['runner', undefined, 'planned', 'fallback']);
});

it.each([
  ['known', '2030-01-01T00:00:00.000Z'], ['unknown', undefined],
])('holds nothing open for a planner limit with a reset that is %s, and links the resend to the wait', async (reset, resumeAt) => {
  configure(kit.settings(['traces']), {});
  const { tell, start, end } = session();
  start('1', { provider: 'alpha' });
  tell({ type: 'planner_limit', waiting: true, resumeAt });
  // Said again by the same turn: one limit, one wait.
  tell({ type: 'planner_limit', waiting: true, resumeAt });
  end('1', 'error');
  tell({ type: 'planner_wait_cancelled' });
  tell({ type: 'planner_wait_cancelled' });
  await expect.poll(() => kit.rows('traces').some(s => s.name === 'waiting')).toBe(true);
  // The user goes on with another planner.
  start('2', { provider: 'beta' });
  end('2');
  const { spans, named } = await all();
  const [wait] = named('waiting');
  expect(named('waiting')).toHaveLength(1);
  expect(named('usage_limit')).toHaveLength(1);
  expect([wait.attrs['ordewell.wait.reset'], wait.attrs['ordewell.resume_at'], wait.attrs['ordewell.wait.reason']]).toEqual([reset, resumeAt, 'usage-limit']);
  // Only a wait that ends by itself can be called off.
  expect(named('wait_cancelled').map(s => s.linked.cause)).toEqual(resumeAt ? [wait.span] : []);
  expect(named('planner_turn')[1].linked).toEqual({ previous: named('planner_turn')[0].span, cause: wait.span });
  expect(named('resend')[0].attrs['gen_ai.provider.name']).toBe('beta');
  whole(spans);
});

it('tells an exhausted quota, which ends the attempt, from a 429 that passes, which does not', async () => {
  configure(kit.settings(['traces']), {});
  const { tell, attempt, log } = session();
  tell({ type: 'run_start' });
  attempt('a', 1, claimed);
  log('a', 1, { type: 'turn_start', message: '' }, { type: 'turn_end', reason: 'failed' });
  attempt('a', 1, { step: 'turn_retry', delayMs: 5000 });
  log('a', 1, { type: 'turn_start', message: '' }, { type: 'turn_end', reason: 'failed' });
  attempt('a', 1, ended('usage-limit'));
  tell({ type: 'runner_limit', taskId: 'a', runner: 'r', resumeAt: '2030-01-01T00:00:00.000Z' });
  attempt('a', 2, claimed, { task: () => ({ runner: 'other' }) });
  attempt('a', 2, ended('passed'));
  tell({ type: 'status_update', tasks: [{ id: 'a', status: 'completed' }] } as TelemetryEvent);
  tell({ type: 'execution_complete', summary: { total: 1, completed: 1, failed: 0 } } as TelemetryEvent);
  const { spans, named } = await all();
  const [first, second] = named('attempt');
  expect(named('turn_retry').map(s => [s.parent, s.linked.cause, s.attrs['ordewell.wait.reason'], s.attrs['ordewell.wait.delay_ms']]))
    .toEqual([[first.span, named('runner_turn')[0].span, 'transient', 5000]]);
  expect(named('usage_limit').map(s => s.parent)).toEqual([first.span]);
  expect([first.failed, first.attrs['ordewell.outcome'], second.attrs['ordewell.outcome']]).toEqual([true, 'usage-limit', 'passed']);
  expect(second.linked.cause).toBe(named('waiting')[0].span);
  expect(second.attrs['gen_ai.provider.name']).toBe('other');
  expect(named('run').map(s => s.attrs['ordewell.outcome'])).toEqual(['waiting', 'completed']);
  whole(spans);
});

it('goes on past one task\'s wait while another is at work, in the same run span', async () => {
  configure(kit.settings(['traces']), {});
  const { tell, attempt } = session();
  tell({ type: 'run_start' });
  attempt('a', 1, claimed);
  attempt('b', 1, claimed);
  attempt('a', 1, ended('usage-limit'));
  tell({ type: 'runner_limit', taskId: 'a', runner: 'r', resumeAt: '2030-01-01T00:00:00.000Z' });
  attempt('c', 1, claimed);
  attempt('b', 1, ended('passed'));
  attempt('c', 1, ended('passed'));
  const { spans, named } = await all();
  expect(named('run')).toHaveLength(1);
  expect(new Set(named('attempt').map(s => s.trace)).size).toBe(1);
  whole(spans);
});

it('names what each task waited for, and the round of a loop', async () => {
  configure(kit.settings(['traces']), {});
  const { tell, attempt } = session();
  tell({ type: 'run_start' });
  for (const [id, round] of [['a', 1], ['b', undefined]] as const) {
    attempt(id, 1, claimed, { task: () => ({ round }) });
    attempt(id, 1, ended('passed'));
  }
  attempt('c', 1, claimed, { task: () => ({ after: ['a', 'b', 'gone'], round: 2 }) });
  attempt('c', 1, ended('passed'));
  const { named } = await all();
  const [a, b] = named('attempt');
  const task = named('task').at(-1)!;
  expect(task.links).toEqual([[a.trace, a.span], [b.trace, b.span]]);
  expect(task.attrs).toMatchObject({ 'ordewell.task.dependencies': 'a,b,gone', 'ordewell.loop.round': 2 });
  expect(named('attempt').map(s => s.attrs['ordewell.loop.round'])).toEqual([1, undefined, 2]);
});

it('says who started a run: a person has no turn behind them, whichever turn came last', async () => {
  configure(kit.settings(['traces']), {});
  const { tell, start, end } = session();
  const run = (actor: 'user' | 'planner-turn' | 'autorun') => {
    tell({ type: 'start_asked', actor });
    tell({ type: 'run_start' });
    tell({ type: 'execution_complete', summary: { total: 0, completed: 0, failed: 0 } } as TelemetryEvent);
  };
  start('1');
  run('planner-turn');
  end('1');
  run('user');
  run('autorun');
  start('2');
  run('user');
  end('2');
  const { named } = await all();
  const [turn] = named('planner_turn');
  expect(named('run').map(s => [s.attrs['ordewell.run.trigger'], s.attrs['ordewell.cause_span_id']]))
    .toEqual([['planner-turn', turn.span], ['user', undefined], ['autorun', turn.span], ['user', undefined]]);
  expect(new Set(named('run').map(s => s.attrs['ordewell.run.id'])).size).toBe(4);
});

it('adds nothing for events that repeat, and opens nothing for ones out of order', async () => {
  configure(kit.settings(['traces']), {});
  const { tell, start, end, attempt, log } = session();
  attempt('early', 1, ended('passed'));
  tell({ type: 'planner_turn_ended', turnId: 'never', outcome: 'message' });
  tell({ type: 'execution_complete', summary: { total: 0, completed: 0, failed: 0 } } as TelemetryEvent);
  const step: TelemetryEvent = { type: 'research_step', tool: 'read_file', args: '', toolCallId: 'c' };
  const result = { type: 'research_step_done', step: { id: 'i', tool: 'read_file', args: '', result: '', success: true, outcome: 'success', toolCallId: 'c', timestamp: '' } } as TelemetryEvent;
  for (const event of [step, result]) { start('t'); start('t'); tell(event); tell(event); }
  end('t');
  end('t');
  start('t');
  tell({ type: 'run_start' });
  attempt('a', 1, claimed);
  attempt('a', 1, claimed);
  log('a', 1, { type: 'turn_start', message: '' });
  attempt('a', 2, claimed);
  // What the first still says, and an end of it, touch nothing of the second.
  log('a', 1, { type: 'turn_start', message: '' }, { type: 'text', text: 'late' });
  attempt('a', 1, ended('stopped'));
  attempt('a', 2, ended('passed'));
  attempt('a', 2, ended('failed'));
  const { spans, named } = await all();
  expect(['planner_turn', 'execute_tool', 'run', 'task', 'attempt', 'runner_turn'].map(n => named(n).length)).toEqual([1, 1, 1, 1, 2, 1]);
  expect(named('attempt').map(s => s.attrs['ordewell.outcome'])).toEqual([undefined, 'passed']);
  expect(named('attempt')[1].linked.cause).toBe(named('attempt')[0].span);
  whole(spans);
});

it('tells a compaction once, in its turn or in none, with the tokens it spent', async () => {
  configure(kit.settings(['traces']), {});
  const { tell, start, end, spent } = session();
  const compaction = (id: string, phase: 'started' | 'ended', turnId?: string) =>
    tell({ type: 'planner_compaction', turnId, compaction: { id, phase, trigger: turnId ? 'auto' : 'manual', ...(phase === 'ended' && { outcome: 'compacted' }) } } as unknown as TelemetryEvent);
  start('t');
  for (const phase of ['started', 'started', 'ended', 'ended', 'started'] as const) compaction('1', phase, 't');
  end('t');
  compaction('2', 'started');
  spent({ inputTokens: 7, aggregate: true, purpose: 'compaction' });
  compaction('2', 'ended');
  const { spans, named } = await all();
  const [turn] = named('planner_turn');
  expect(named('planner_compaction').map(s => [s.parent, s.attrs['ordewell.compaction.trigger'], s.attrs['ordewell.outcome'], s.attrs['gen_ai.usage.input_tokens']]))
    .toEqual([[turn.span, 'auto', 'compacted', undefined], [turn.span, 'manual', 'compacted', 7]]);
  whole(spans);
});

const folder = () => ({ sessionId: 'session', baseDir: mkdtempSync(join(tmpdir(), 'otel-')) });
const journal = (location: ReturnType<typeof folder>) => join(location.baseDir, '.ordewell', 'sessions', 'session', 'otel-link.json');

it('after a restart in a wait, links what goes on to it, across processes', async () => {
  const location = folder();
  configure(kit.settings(['traces']), {});
  const before = session();
  before.start('1', { location });
  before.tell({ type: 'planner_limit', waiting: true, resumeAt: '2030-01-01T00:00:00.000Z' });
  before.end('1', 'error');
  before.tell({ type: 'run_start' });
  before.attempt('a', 3, claimed);
  before.attempt('a', 3, ended('usage-limit'));
  before.tell({ type: 'runner_limit', taskId: 'a', runner: 'r', resumeAt: '2030-01-01T00:00:00.000Z' });
  await shutdown();
  configure(kit.settings(['traces']), {});
  const after = session();
  after.start('2', { location });
  after.end('2');
  after.tell({ type: 'run_start', origin: 'limit-reset' });
  after.attempt('a', 4, claimed);
  const { spans, named } = await all();
  const [planner, task] = named('waiting');
  expect(named('planner_turn')[1].linked.cause).toBe(planner.span);
  expect(named('run')[1].linked.cause).toBe(task.span);
  expect(named('run')[1].attrs['ordewell.run.trigger']).toBe('limit-reset');
  expect(named('attempt')[1].linked.cause).toBe(task.span);
  whole(spans);
});

it('ends what a killed process left open, once, when the next one starts work', async () => {
  const location = folder();
  configure(kit.settings(['traces']), {});
  const { tell, attempt, log } = session();
  tell({ type: 'run_start' }, { location });
  attempt('a', 1, claimed);
  log('a', 1, { type: 'turn_start', message: '' }, { type: 'tool_call', id: 'c', name: 'x', args: '' }, { type: 'tool_result', id: 'c', output: '', success: true });
  const open = () => { try { return (JSON.parse(readFileSync(journal(location), 'utf8')) as { open: { name: string }[] }).open.map(p => p.name); } catch { return []; } };
  await expect.poll(open).toEqual(['run', 'task', 'attempt', 'runner_turn']);
  await expect.poll(() => kit.rows('traces').map(s => s.name)).toEqual(['execute_tool']);
  const left = readFileSync(journal(location), 'utf8');
  // Killed: nothing ended, and only the file is left.
  configure({ ...kit.settings([]), enabled: false }, {});
  writeFileSync(journal(location), left);

  configure(kit.settings(['traces']), {});
  const next = session();
  // Reading the session is no proof that the other process is gone.
  next.tell({ type: 'status_update', tasks: [] } as unknown as TelemetryEvent, { location });
  await shutdown();
  expect(kit.rows('traces')).toHaveLength(1);
  configure(kit.settings(['traces']), {});
  const last = session();
  last.start('2', { location });
  last.end('2');
  const { spans, named } = await all();
  expect(['run', 'task', 'attempt', 'runner_turn'].map(n => named(n).map(s => s.attrs['ordewell.outcome']))).toEqual(Array(4).fill(['interrupted']));
  expect(named('planner_turn')[0].linked).toEqual({ previous: named('run')[0].span });
  whole(spans);
});

it('ends every span on a shutdown in the middle, and says they were cut off', async () => {
  configure(kit.settings(['traces']), {});
  const { tell, start, attempt, log } = session();
  start('1');
  tell({ type: 'run_start' });
  attempt('a', 1, claimed);
  log('a', 1, { type: 'turn_start', message: '' }, { type: 'tool_call', id: 'c', name: 'x', args: '' });
  const { spans, named } = await all();
  expect(spans.map(s => s.name).sort()).toEqual(['attempt', 'execute_tool', 'planner_turn', 'run', 'runner_turn', 'task']);
  for (const name of ['planner_turn', 'run', 'attempt']) expect(named(name)[0].attrs['ordewell.outcome']).toBe('interrupted');
  whole(spans);
});

it('makes no folder again for a session that was deleted', async () => {
  const location = folder();
  configure(kit.settings(['traces']), {});
  const { start, end } = session();
  start('1', { location });
  await expect.poll(() => existsSync(journal(location))).toBe(true);
  await rm(join(location.baseDir, '.ordewell', 'sessions', 'session'), { recursive: true });
  end('1');
  await shutdown();
  expect(existsSync(join(location.baseDir, '.ordewell', 'sessions', 'session'))).toBe(false);
});

it('never mixes sessions, or tasks of one session, whose ids and events are the same', async () => {
  configure(kit.settings(['traces']), {});
  const [x, y] = [session('x'), session('y')];
  for (const s of [x, y]) { s.start('same'); s.tell({ type: 'start_asked', actor: 'planner-turn' }); s.tell({ type: 'run_start' }); }
  for (const s of [x, y]) for (const id of ['a', 'b']) s.attempt(id, 1, claimed);
  for (const id of ['a', 'b']) for (const s of [x, y]) s.log(id, 1, { type: 'turn_start', message: '' }, { type: 'tool_call', id: 'same', name: 'x', args: '' });
  x.log('b', 1, { type: 'usage', record: { source: 'r', inputTokens: 5 } });
  x.attempt('a', 1, ended('failed'));
  y.end('same');
  const { spans, named } = await all();
  for (const s of spans) for (const l of s.links) {
    const to = spans.find(p => p.span === l[1])!;
    expect(to.attrs['session.id']).toBe(s.attrs['session.id']);
  }
  for (const s of spans) if (s.parent) {
    const up = spans.find(p => p.span === s.parent)!;
    expect(up.attrs['session.id']).toBe(s.attrs['session.id']);
  }
  const at = (id: string, task: string) => named('attempt').find(s => s.attrs['session.id'] === id && s.attrs['ordewell.task.id'] === task)!;
  expect(named('runner_turn').filter(s => s.attrs['gen_ai.usage.input_tokens']).map(s => s.parent)).toEqual([at('x', 'b').span]);
  expect([at('x', 'a').failed, at('x', 'b').failed, at('y', 'a').failed]).toEqual([true, false, false]);
  expect(named('execute_tool')).toHaveLength(4);
  whole(spans);
});
