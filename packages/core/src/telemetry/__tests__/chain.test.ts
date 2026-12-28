import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ResearchStep } from '../../models/Task';
import type { TaskLogEvent } from '../../models/TaskLog';
import { ALL_PROVIDERS } from '../../services/ProviderRegistry';
import { RUNNER_IDS } from '../../services/runnerCatalog';
import { configure, observe, shutdown, type TelemetryContext, type TelemetryEvent } from '..';
import { TELEMETRY_CONTENT } from '../contract';
import { receiver } from './receiver';

const kit = receiver();
const tell = (event: TelemetryEvent, context: TelemetryContext = {}) => observe('session', event, () => context);
let turns = 0;
let turnId = '';
const start = (context: TelemetryContext = {}, prompt?: string) => tell({ type: 'planner_turn_started', turnId: turnId = `t${++turns}`, prompt }, context);
const end = (outcome: 'message' | 'error' = 'message') => tell({ type: 'planner_turn_ended', turnId, outcome });
const log = (taskId: string, attempt: number, ...events: TaskLogEvent[]) => tell({ type: 'task_log', taskId, attempt, events });
const step = (result: string): ResearchStep => ({ id: 'i', tool: 'agent_tool', args: 'CANARY-again', result, success: true, outcome: 'success', toolCallId: 'c', timestamp: '' });
const done = { total: 1, completed: 1, failed: 0 } as Extract<TelemetryEvent, { type: 'execution_complete' }>['summary'];

it('links each root to the one before it, across a restart and a change of provider, with only ids on disk', async () => {
  const location = { sessionId: 'session', baseDir: mkdtempSync(join(tmpdir(), 'otel-')) };
  for (const provider of ['alpha', 'beta']) {
    configure(kit.settings(['traces', 'logs'], TELEMETRY_CONTENT), {});
    start({ location, provider }, 'words');
    end();
    await shutdown();
  }
  const [first, second] = kit.rows('traces');
  expect(first.links).toEqual([]);
  expect(second.links).toEqual([[first.trace, first.span]]);
  expect(second.trace).not.toBe(first.trace);
  expect(second.attrs['gen_ai.provider.name']).toBe('beta');
  expect(kit.rows('logs').find(l => l.attrs['gen_ai.provider.name'] === 'beta')?.attrs).toMatchObject({
    'ordewell.previous_trace_id': first.trace, 'ordewell.previous_span_id': first.span,
    trace_id: second.trace, span_id: second.span, 'session.id': 'session', 'gen_ai.conversation.id': 'session',
  });
  const file = join(location.baseDir, '.ordewell', 'sessions', 'session', 'otel-link.json');
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ traceId: second.trace, spanId: second.span });

  // A link nobody could have written is no link.
  writeFileSync(file, '{"traceId":"../../x","spanId":1}');
  configure(kit.settings(['traces']), {});
  start({ location });
  await shutdown();
  expect(kit.rows('traces')[2].links).toEqual([]);
});

it('nests turns, tools and subagents with their real times, the same in logs alone, and marks what failed', async () => {
  configure(kit.settings(['traces', 'logs']), {});
  start();
  tell({ type: 'research_step', tool: 'read_file', args: '' });
  end();
  tell({ type: 'run_start' });
  log('a', 1, { type: 'turn_start', message: '' }, { type: 'subagent_started', subagentId: 'agent', brief: '' });
  log('a', 1, { type: 'tool_call', name: 'Bash', id: 'tool', args: '', subagentId: 'agent' });
  await new Promise(resolve => setTimeout(resolve, 60));
  log('a', 1, { type: 'tool_result', id: 'tool', output: '', success: false }, { type: 'subagent_finished', subagentId: 'agent', digest: '', outcome: 'done' });
  log('a', 1, { type: 'error', message: '' }, { type: 'turn_end', reason: 'failed' });
  await shutdown();
  const spans = kit.rows('traces');
  const logs = kit.rows('logs');
  expect(spans.map(s => [s.name, s.failed])).toEqual([
    ['execute_tool', false], ['planner_turn', false],
    ['execute_tool', true], ['subagent', false], ['runner_turn', true], ['attempt', false], ['task', false], ['run', false],
  ]);
  for (const [child, parent] of [[0, 1], [2, 3], [3, 4], [4, 5], [5, 6], [6, 7]].map(pair => pair.map(i => spans[i]))) {
    expect([child.parent, child.trace]).toEqual([parent.span, parent.trace]);
    expect(child.start >= parent.start && child.end <= parent.end && child.start < child.end).toBe(true);
    expect(logs.find(l => l.attrs.span_id === child.span)?.attrs).toMatchObject({ parent_span_id: parent.span, trace_id: parent.trace });
  }
  const milliseconds = Number(spans[2].end - spans[2].start) / 1e6;
  expect(milliseconds).toBeGreaterThanOrEqual(55);
  expect(logs.find(l => l.attrs.span_id === spans[2].span)?.attrs['ordewell.duration_ms']).toBeCloseTo(milliseconds, 1);
  expect(logs.filter(l => l.severity === 17).map(l => l.name).sort()).toEqual(['error', 'execute_tool', 'runner_turn']);
});

it('rebuilds limit, wait and resume from logs alone, for every planner, every runner and an id nobody knows', async () => {
  configure(kit.settings(['logs']), {});
  const planners = [...Object.keys(ALL_PROVIDERS), 'next-provider'];
  const runners = [...RUNNER_IDS, 'next-runner'];
  for (const provider of planners) {
    start({ provider });
    tell({ type: 'planner_limit', waiting: true });
    end('error');
  }
  tell({ type: 'run_start' });
  runners.forEach((runner, i) => {
    tell({ type: 'attempt', taskId: 'a', attempt: i + 1, step: 'claimed', kind: 'change' }, { task: () => ({ runner: `${runner}:work` }) });
    tell({ type: 'runner_limit', taskId: 'a', runner });
  });
  await shutdown();
  const logs = kit.rows('logs');
  const providers = (name: string) => logs.filter(l => l.name === name).map(l => l.attrs['gen_ai.provider.name']);
  expect(providers('planner_turn')).toEqual(planners);
  expect(providers('attempt')).toEqual(runners);
  expect(logs.filter(l => l.name === 'attempt').every(l => l.attrs['ordewell.account'] === 'work')).toBe(true);
  expect(providers('resume')).toEqual(runners.slice(1));
  expect(providers('resend')).toEqual(planners.slice(1));
  const byId = new Map(logs.map(l => [l.attrs.span_id, l]));
  for (const l of logs) {
    if (l.attrs.parent_span_id) expect(byId.get(l.attrs.parent_span_id)?.attrs.trace_id).toBe(l.attrs.trace_id);
    if (['resume', 'resend', 'waiting'].includes(l.name)) expect(byId.get(l.attrs['ordewell.cause_span_id'])?.name).toBe(l.name === 'waiting' ? 'usage_limit' : 'waiting');
  }
});

it('adds each usage record once: a turn\'s remainder is its own series, and is no call', async () => {
  configure(kit.settings(), {});
  start({ provider: 'p', model: 'asked' });
  tell({ type: 'subagent_started', subagentId: 's', brief: '' });
  const usage = (record: object) => tell({ type: 'usage', record: { source: 'p', model: 'm', ...record } });
  usage({ inputTokens: 10, outputTokens: 1, cachedInputTokens: 4 });
  usage({ inputTokens: 20, outputTokens: 2 });
  usage({ inputTokens: 100, subagentId: 's' });
  // What the turn's own sum held beyond its calls, as UsageRecordBuilder.turnTotal reports it.
  usage({ inputTokens: 5, aggregate: true });
  // None of these measured a call.
  usage({ aggregate: true, sessionBilling: { type: 'subscription' } });
  usage({ compacted: true, contextTokens: 9 });
  usage({ aggregate: true, estimate: { tokens: 999, context: 1 }, inputTokens: 999 });
  end();
  // A /compact, between turns.
  usage({ inputTokens: 7, aggregate: true, purpose: 'compaction' });
  await shutdown();
  const turn = kit.rows('traces').find(s => s.name === 'planner_turn')!;
  expect(turn.attrs).toMatchObject({
    'gen_ai.usage.input_tokens': 35, 'gen_ai.usage.output_tokens': 3, 'gen_ai.usage.cache_read.input_tokens': 4,
    'gen_ai.request.model': 'asked', 'gen_ai.response.model': 'm',
  });
  expect(kit.rows('traces').find(s => s.name === 'subagent')!.attrs['gen_ai.usage.input_tokens']).toBe(100);
  const input = kit.rows('metrics').find(m => m.name === 'gen_ai.client.token.usage')!.points.filter(p => p.labels['gen_ai.token.type'] === 'input');
  // Whether a model was asked for is a label too, so one kind of record can be several series.
  const total = (aggregate: boolean) => input.filter(p => p.labels['ordewell.aggregate'] === aggregate).reduce(([n, sum], p) => [n + p.count, sum + p.sum!], [0, 0]);
  expect([total(false), total(true)]).toEqual([[3, 130], [2, 12]]);
  const records = kit.rows('logs').filter(l => l.name === 'usage');
  expect(records.reduce((sum, l) => sum + Number(l.attrs['gen_ai.usage.input_tokens']), 0)).toBe(142);
  expect(records.at(-1)!.attrs).toMatchObject({ trace_id: turn.trace, parent_span_id: turn.span, 'ordewell.usage.purpose': 'compaction' });
});

/** Every event that carries text, with a different word in each place. */
function saysEverything() {
  const wake = { provider: 'p', model: '/home/CANARYdir/local.gguf' };
  start(wake, 'CANARY-prompt');
  tell({ type: 'planner_text_delta', turnId, segmentId: 's', text: 'CANARY-streamed' });
  tell({ type: 'planner_thinking_delta', turnId, text: 'CANARY-' });
  tell({ type: 'planner_thinking_delta', turnId, text: 'thought' });
  tell({ type: 'research_step', tool: 'agent_tool', toolLabel: 'CANARY-tool', args: '{"q":"CANARY-args"}', toolCallId: 'c' });
  tell({ type: 'research_step_done', step: step('CANARY-result') });
  tell({ type: 'planner_message', content: 'CANARY-reply', timestamp: '' });
  tell({ type: 'approval_request', id: 'a', kind: 'shell_command', subject: 'CANARY-subject', scope: 'CANARY-scope' });
  end();
  tell({ type: 'run_start' });
  log('a', 1,
    { type: 'task_skills', skills: [{ name: 'CANARY', source: 'user', path: '/CANARY', body: 'CANARY' }] } as unknown as TaskLogEvent,
    { type: 'turn_start', message: 'CANARY-task' }, { type: 'message_delivered', messageId: 'm', text: 'CANARY-more' },
    { type: 'thinking', text: 'CANARY-mused' }, { type: 'text', text: 'CANARY-said' },
    { type: 'subagent_started', subagentId: 'x', brief: 'CANARY-brief' }, { type: 'subagent_finished', subagentId: 'x', outcome: 'done', digest: 'CANARY-digest' },
    { type: 'tool_call', id: '1', name: 'CANARY-name', args: 'CANARY-call' }, { type: 'tool_result', id: '1', output: 'CANARY-output', success: true },
    { type: 'error', message: 'CANARY-error' }, { type: 'command_output', text: 'CANARY-out' },
    { type: 'script_run', script: 'CANARY-script' }, { type: 'script_output', text: 'CANARY-script-out' },
    { type: 'turn_end', reason: 'completed' }, { type: 'command', name: 'CANARY-command', args: 'CANARY-with' });
  tell({ type: 'execution_complete', summary: done });
}

it('with every content switch off, sends none of the text, in any signal or name', async () => {
  configure(kit.settings(), {});
  saysEverything();
  await shutdown();
  expect(kit.paths()).toEqual(['/v1/logs', '/v1/metrics', '/v1/traces']);
  expect(kit.sent()).not.toContain('CANARY');
});

it.each([
  ['prompts', ['prompt', 'task\\n\\nCANARY-more', 'brief', 'command CANARY-with']], ['replies', ['reply', 'said', 'digest']], ['thinking', ['thought', 'mused']],
  ['toolArguments', ['tool', 'args', 'name', 'call']], ['toolOutput', ['result', 'output']], ['filePaths', []],
] as const)('the %s switch lets in its own text and no other', async (key, words) => {
  configure(kit.settings(['traces', 'logs'], [key]), {});
  saysEverything();
  await shutdown();
  for (const signal of ['traces', 'logs'] as const) {
    const text = JSON.stringify(kit.rows(signal).map(r => [r.name, r.attrs]), null, 1).replaceAll('\\\\\\"', '"').replaceAll('\\"', '"').replaceAll('\\\\n', '\\n');
    const found = new Set([...text.matchAll(/CANARY-([a-z-]+)/g)].map(m => m[1]));
    for (const word of words) expect(text).toContain('CANARY-' + word);
    // Every other text has a switch of its own, or none at all.
    const own = words.join(' CANARY-').matchAll(/(?:CANARY-|^)([a-z-]+)/g);
    expect([...found].sort()).toEqual([...new Set([...own].map(m => m[1]))].sort());
  }
});

it('writes a turn as the GenAI conventions do, with the one name OpenLIT needs for a thought', async () => {
  configure(kit.settings(['traces', 'metrics'], TELEMETRY_CONTENT), {});
  saysEverything();
  await shutdown();
  const spans = kit.rows('traces');
  expect(spans.find(s => s.name === 'planner_turn')!.attrs).toMatchObject({
    'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'p', 'gen_ai.request.model': 'local.gguf',
    'gen_ai.input.messages': '[{"role":"user","parts":[{"type":"text","content":"CANARY-prompt"}]}]',
    'gen_ai.output.messages': '[{"role":"assistant","parts":[{"type":"reasoning","content":"CANARY-thought"},{"type":"text","content":"CANARY-reply"}],"finish_reason":"stop"}]',
    'coding_agent.llm.thought.text': 'CANARY-thought',
  });
  expect(spans.find(s => s.attrs['gen_ai.tool.name'] === 'CANARY-name')!.attrs).toMatchObject({
    'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.call.arguments': 'CANARY-call', 'gen_ai.tool.call.result': 'CANARY-output',
  });
  // Metrics have the same labels whatever is let in: no id, no text.
  const labels = new Set(kit.rows('metrics').flatMap(m => m.points.flatMap(p => Object.keys(p.labels))));
  expect([...labels].sort()).toEqual(['event', 'gen_ai.operation.name', 'gen_ai.provider.name', 'gen_ai.request.model', 'ordewell.operation']);
  expect(kit.requests.filter(r => r.path.endsWith('metrics')).map(r => r.body.toString()).join()).not.toContain('CANARY');
});

it('masks what the host and the exporter hold, split between chunks too, in text and in names', async () => {
  const [host, token, password] = ['host-key-0123456789', 'exporter-token-98765', 'exporter-password-54321'];
  const config = kit.settings(['traces', 'logs'], TELEMETRY_CONTENT);
  config.shared.auth = 'basic';
  configure(config, { shared: { token, user: 'user', password } });
  const basic = Buffer.from('user:' + password).toString('base64');
  const secrets = [host, token, password, basic];
  start({ held: () => [host], provider: token, model: 'm-' + password }, `use ${secrets.join(' and ')}`);
  for (const secret of secrets) {
    for (const text of [...secret, ' ']) tell({ type: 'planner_text_delta', turnId, segmentId: 's', text });
    for (const text of [...secret, ' ']) tell({ type: 'planner_thinking_delta', turnId, text });
  }
  tell({ type: 'research_step', tool: 'x', args: JSON.stringify({ secrets }), toolCallId: 'c' });
  end();
  await shutdown();
  const sent = kit.sent();
  expect(sent).toContain('REDACTED secret');
  for (const secret of secrets) for (let at = 0; at + 8 <= secret.length; at++) expect(sent).not.toContain(secret.slice(at, at + 8));
});

it('cuts huge text and says so', async () => {
  configure(kit.settings(['traces'], ['toolOutput']), {});
  start();
  tell({ type: 'research_step', tool: 'x', args: '', toolCallId: 'c' });
  tell({ type: 'research_step_done', step: step('word '.repeat(1_000_000)) });
  await shutdown();
  const { attrs } = kit.rows('traces')[0];
  expect(attrs['ordewell.truncated']).toBe(true);
  expect(String(attrs['gen_ai.tool.call.result'])).toMatch(/^word .*… \[truncated\]$/);
  expect(String(attrs['gen_ai.tool.call.result']).length).toBeLessThan(8_300);
});

it('bounds what is open: calls without a result, and sessions never closed', async () => {
  configure(kit.settings(['traces']), {});
  start();
  for (let i = 0; i < 700; i++) tell({ type: 'research_step', tool: 'x', args: '', toolCallId: String(i) });
  // The turn itself outlives the calls ended to make room.
  end();
  for (let i = 0; i < 100; i++) observe('s' + i, { type: 'run_start' });
  observe('s99', { type: 'session_closed' });
  // Sent without a shutdown: of 101 sessions the 37 longest quiet, the planner's among them, and the closed one.
  await expect.poll(() => kit.rows('traces').filter(s => s.name === 'run').length).toBe(37);
  const spans = kit.rows('traces');
  expect(spans.filter(s => s.name === 'execute_tool')).toHaveLength(700);
  expect(spans.find(s => s.name === 'planner_turn')).toBeDefined();
  expect(spans.find(s => s.attrs['session.id'] === 's99')).toBeDefined();
});

it('opens nothing for what comes after the end, and never throws into the session', async () => {
  configure(kit.settings(['traces', 'logs']), {});
  tell({ type: 'run_start' });
  log('a', 1, { type: 'turn_start', message: '' }, { type: 'turn_end', reason: 'completed' });
  tell({ type: 'execution_complete', summary: done });
  log('a', 1, { type: 'usage', record: { source: 'r', inputTokens: 3 } }, { type: 'runner_ended' });
  observe(() => { throw new Error('no session'); }, { type: 'run_start' });
  observe('session', { type: 'run_start' }, () => { throw new Error('no context'); });
  observe('session', { type: 'task_log' } as TelemetryEvent);
  await shutdown();
  const run = kit.rows('traces').filter(s => s.name === 'run');
  expect(run).toHaveLength(1);
  expect(kit.rows('traces').filter(s => s.name === 'attempt')).toHaveLength(1);
  const turn = kit.rows('traces').find(s => s.name === 'runner_turn')!;
  expect(kit.rows('logs').find(l => l.name === 'usage')?.attrs.parent_span_id).toBe(turn.span);
});
