import { once } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALL_PROVIDERS } from '../../services/ProviderRegistry';
import { RUNNER_IDS } from '../../services/runnerCatalog';
import { decode, fields } from './decode';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configure, observe, shutdown, status, testSend } from '..';
import { defaultTelemetrySettings, TELEMETRY_SIGNALS, type TelemetrySignal } from '../contract';

const sdkLoaded = vi.hoisted(() => vi.fn());
vi.mock('@opentelemetry/otlp-transformer', async original => {
  sdkLoaded();
  return original();
});

const requests: { path: string; headers: IncomingHttpHeaders; body: Buffer }[] = [];
let respond: (res: ServerResponse, path: string) => void;
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    requests.push({ path: req.url!, headers: req.headers, body: Buffer.concat(chunks) });
    respond(res, req.url!);
  });
});
let port: number;
beforeEach(async () => {
  requests.length = 0;
  respond = res => res.end();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('No capture port');
  port = address.port;
});
afterEach(async () => {
  await shutdown();
  vi.unstubAllEnvs();
  server.close();
  server.closeAllConnections();
  await once(server, 'close');
});

function local(signals: readonly TelemetrySignal[] = TELEMETRY_SIGNALS) {
  const config = defaultTelemetrySettings();
  config.enabled = true;
  config.shared.port = port;
  for (const signal of signals) config[signal].enabled = true;
  return config;
}

it('does no work by default or when the last signal is disabled', async () => {
  const context = vi.fn();
  vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://127.0.0.1:' + port);
  const off = local();
  off.enabled = false;
  for (const config of [undefined, off, local([])]) {
    if (config) configure(config, {});
    observe('session', { type: 'run_start' }, context);
    expect(await testSend()).toEqual({});
    await shutdown();
  }
  expect(context).not.toHaveBeenCalled();
  expect(sdkLoaded).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it('sends synthetic Protobuf probes only to each configured endpoint and isolates secrets by owner', async () => {
  const config = local();
  Object.assign(config.shared, { basePath: '/otel', auth: 'basic', extraHeaders: ['X-Tenant'] });
  Object.assign(config.metrics, { shared: false, port, path: '/m', auth: 'header', headerName: 'Api-Key' });
  Object.assign(config.logs, { shared: false, port, auth: 'bearer', extraHeaders: ['Stream'] });
  for (const name of ['HTTP_PROXY', 'http_proxy', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT']) {
    vi.stubEnv(name, 'http://127.0.0.1:1/bad');
  }
  vi.stubEnv('NODE_USE_ENV_PROXY', '1');
  vi.stubEnv('NO_PROXY', '');
  vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'x-leak=BADENV');
  vi.stubEnv('OTEL_RESOURCE_ATTRIBUTES', 'x=BADENV');
  vi.stubEnv('OTEL_SERVICE_NAME', 'BADENV');
  vi.stubEnv('OTEL_SDK_DISABLED', 'true');
  configure(config, {
    shared: { user: 'user', password: 'pass', headers: { 'X-Tenant': 'acme' } },
    metrics: { headers: { 'Api-Key': 'private-key' } },
    logs: { token: 'log-token', headers: { Stream: 'stream' } },
  });
  expect(await testSend()).toEqual({ traces: { status: 200 }, logs: { status: 200 }, metrics: { status: 200 } });
  expect(requests.map(({ path, headers: h }) => [path, h.authorization, h['x-tenant'], h['api-key'], h.stream]).sort())
    .toEqual([
      ['/m', undefined, undefined, 'private-key', undefined],
      ['/otel/v1/traces', 'Basic dXNlcjpwYXNz', 'acme', undefined, undefined],
      ['/v1/logs', 'Bearer log-token', undefined, undefined, 'stream'],
    ]);
  for (const { headers, body } of requests) {
    expect(headers['content-type']).toBe('application/x-protobuf');
    expect(headers.host).toBe('127.0.0.1:' + port);
    expect(headers['x-leak']).toBeUndefined();
    expect(body.toString()).toContain('ordewell');
    expect(body.toString()).not.toMatch(/BADENV|private-key|log-token/);
  }
  expect(status().traces.lastSuccess).toEqual(expect.any(Number));
  expect(status().logs.lastError).toBeUndefined();
});

it('reports only status or sanitized partial success, never follows redirects or forwards error text', async () => {
  const config = local();
  configure(config, {});
  respond = (res, path) => {
    if (path.endsWith('logs')) res.writeHead(307, { Location: '/leak' }).end('SECRET');
    else if (path.endsWith('metrics')) res.writeHead(401).end('SECRET');
    else res.writeHead(200, { 'Content-Type': 'application/x-protobuf' })
      .end(Buffer.from([10, 10, 8, 1, 18, 6, ...Buffer.from('SECRET')]));
  };
  expect(await testSend()).toEqual({ traces: { status: 200, error: 'partial' }, logs: { status: 307 }, metrics: { status: 401 } });
  expect(requests).toHaveLength(3);
  expect(JSON.stringify(status())).not.toContain('SECRET');
  expect(status().traces.lastError?.error).toBe('partial');
  expect(requests.every(r => !r.headers.authorization)).toBe(true);
  respond = res => res.writeHead(500).end();
  expect(await testSend(['traces'])).toEqual({ traces: { status: 500 } });
  expect(requests).toHaveLength(4);
});

it('honours a short Retry-After once and declines a wait beyond the bound', async () => {
  configure(local(['traces']), {});
  const times: number[] = [];
  respond = res => {
    times.push(performance.now());
    res.writeHead(429, { 'Retry-After': times.length === 1 ? '1' : '99' }).end();
  };
  expect(await testSend()).toEqual({ traces: { status: 429 } });
  expect(times).toHaveLength(2);
  expect(times[1] - times[0]).toBeGreaterThanOrEqual(950);
  expect(await testSend()).toEqual({ traces: { status: 429 } });
  expect(times).toHaveLength(3);
});

function rows(key: TelemetrySignal) {
  return requests.filter(r => r.path.endsWith('/' + key)).flatMap(r =>
    decode(key === 'logs' ? 'Log' : key === 'traces' ? 'Span' : 'Metric', r.body));
}

function start(provider = 'unknown') {
  observe('session', { type: 'planner_turn_started', turnId: 'id', prompt: 'SECRET_PROMPT' }, () => ({ provider }));
}

it('exports a completed planner turn on exactly the selected subset, including shutdown during SDK startup', async () => {
  for (let mask = 0; mask < 8; mask++) {
    requests.length = 0;
    const subset = TELEMETRY_SIGNALS.filter((_, i) => mask & (1 << i));
    configure(local(subset), {});
    start();
    observe('session', { type: 'planner_turn_ended', turnId: 'id', outcome: 'error' });
    await shutdown();
    expect(requests.map(r => r.path).sort()).toEqual(subset.map(k => '/v1/' + k).sort());
    for (const key of subset) {
      const records = rows(key);
      expect(records[0].service).toBe('ordewell');
      if (key === 'metrics') expect(records[0].name).toBe('ordewell.events');
      else {
        const root = records.find(r => r.name === 'planner_turn')!;
        expect(root.attrs).toMatchObject({ 'session.id': 'session', 'gen_ai.conversation.id': 'session', 'gen_ai.provider.name': 'unknown' });
        if (key === 'traces') expect(root.status?.code).toBe(2);
      }
    }
    expect(requests.map(r => r.body.toString()).join('')).not.toContain('SECRET_PROMPT');
  }
});

it('links successive roots across a restart and provider switch with only IDs on disk', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'otel-'));
  const location = { sessionId: 'session', baseDir };
  for (const provider of ['alpha', 'beta']) {
    configure(local(), {});
    observe('session', { type: 'planner_turn_started', turnId: 't', prompt: 'secret' }, () => ({ location, provider }));
    observe('session', { type: 'planner_turn_ended', turnId: 't', outcome: 'plan' });
    await shutdown();
  }
  const [first, second] = rows('traces');
  expect(second.links).toEqual([{ traceId: first.traceId, spanId: first.spanId }]);
  expect(second.traceId).not.toEqual(first.traceId);
  expect(second.attrs['gen_ai.provider.name']).toBe('beta');
  expect(rows('logs').find(r => r.attrs['gen_ai.provider.name'] === 'beta')?.attrs).toMatchObject({
    'ordewell.previous_trace_id': first.traceId.toString('hex'), 'ordewell.cause_trace_id': first.traceId.toString('hex'),
    'ordewell.cause_span_id': first.spanId.toString('hex'), trace_id: second.traceId.toString('hex'),
  });
  const file = join(baseDir, '.ordewell', 'sessions', 'session', 'otel-link.json');
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ traceId: second.traceId.toString('hex'), spanId: second.spanId.toString('hex') });
});

it('nests timed tools and subagents under the correct turn and exposes the same parents to logs alone', async () => {
  configure(local(), {});
  start();
  observe('session', { type: 'research_step', tool: 'CANARY', args: 'CANARY' });
  observe('session', { type: 'planner_turn_ended', outcome: 'message', turnId: 'id' });
  observe('session', { type: 'run_start' });
  observe('session', { type: 'task_log', taskId: 'a', attempt: 1, events: [
    { type: 'turn_start', message: 'CANARY' },
    { type: 'subagent_started', subagentId: 'agent', brief: 'CANARY' },
    { type: 'tool_call', name: 'CANARY', id: 'tool', args: 'CANARY', subagentId: 'agent' },
    { type: 'tool_result', id: 'tool', output: 'CANARY', success: false },
    { type: 'subagent_finished', subagentId: 'agent', digest: 'CANARY', outcome: 'failed' },
    { type: 'error', message: 'CANARY' },
    { type: 'turn_end', reason: 'failed' },
  ] });
  await shutdown();
  const spans = rows('traces');
  const logs = rows('logs');
  expect(spans.map(s => s.name)).toEqual(['execute_tool', 'planner_turn', 'execute_tool', 'subagent', 'runner_turn', 'attempt', 'task', 'run']);
  expect(spans[2].status?.code).toBe(2);
  expect(spans[4].status?.code).toBe(2);
  for (const [child, parent] of [[0, 1], [2, 3], [3, 4], [4, 5], [5, 6], [6, 7]]) {
    const p = spans[parent], c = spans[child];
    expect(c.parent).toEqual(p.spanId);
    expect(c.traceId).toEqual(p.traceId);
    expect(BigInt(c.start)).toBeGreaterThanOrEqual(BigInt(p.start));
    expect(BigInt(c.start)).toBeLessThan(BigInt(c.end));
    expect(BigInt(c.end)).toBeLessThanOrEqual(BigInt(p.end));
    expect(logs.find(l => l.attrs.span_id === c.spanId.toString('hex'))?.attrs.parent_span_id).toBe(p.spanId.toString('hex'));
  }
  expect(requests.map(r => r.body.toString()).join('')).not.toContain('CANARY');
});

it('reconstructs limit, wait and resume from logs across every planner and runner plus an unknown ID', async () => {
  configure(local(['logs']), {});
  const planners = [...Object.keys(ALL_PROVIDERS), 'next-provider'];
  const runners = [...RUNNER_IDS, 'next-runner'];
  for (const provider of planners) {
    start(provider);
    observe('session', { type: 'planner_limit', waiting: true });
    observe('session', { type: 'planner_turn_ended', turnId: 'id', outcome: 'error' });
  }
  observe('session', { type: 'run_start' });
  runners.forEach((runner, i) => {
    observe('session', { type: 'task_log', taskId: 'a', attempt: i + 1, events: [] }, () => ({ task: () => ({ runner }) }));
    if (i === 0) observe('session', { type: 'runner_limit', taskId: 'a', runner });
  });
  await shutdown();
  const logs = rows('logs');
  const providers = (name: string) => logs.filter(l => l.name === name).map(l => l.attrs['gen_ai.provider.name']);
  expect(providers('planner_turn')).toEqual(planners);
  expect(providers('attempt')).toEqual(runners);
  expect(providers('resume')).toEqual([runners[1]]);
  expect(providers('resend')).toHaveLength(planners.length - 1);
  for (const l of logs) {
    if (l.attrs.parent_span_id) expect(logs.find(p => p.attrs.span_id === l.attrs.parent_span_id)?.attrs.trace_id).toBe(l.attrs.trace_id);
    if (['resume', 'resend', 'waiting'].includes(l.name)) {
      expect(logs.find(p => p.attrs.span_id === l.attrs['ordewell.cause_span_id'])?.name)
        .toBe(l.name === 'waiting' ? 'usage_limit' : 'waiting');
    }
  }
});
