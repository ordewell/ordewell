import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { patient } from '../../testEnv';
import { configure, observe, shutdown, status, testSend } from '..';
import { TELEMETRY_SIGNALS, type TelemetrySecrets, type TelemetrySettings, type TelemetrySignal } from '../contract';
import { receiver } from './receiver';

const sdkLoaded = vi.hoisted(() => vi.fn());
vi.mock('@opentelemetry/otlp-transformer', async original => {
  sdkLoaded();
  return original();
});

const kit = receiver();
afterEach(() => { vi.unstubAllEnvs(); });

let turns = 0;
/** One planner turn that says `text`: a root span, with a log record for it and one for its end. */
function turn(text = 'hello', session = 'session') {
  const turnId = String(turns++);
  observe(session, { type: 'planner_turn_started', turnId, prompt: text });
  observe(session, { type: 'planner_turn_ended', turnId, outcome: 'message' });
}

/** First in the file: the SDK is loaded by the tests below. */
it('off, it loads no SDK, reads nothing of the session and sends nothing', async () => {
  const context = vi.fn();
  const session = vi.fn(() => 'session');
  vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://127.0.0.1:' + kit.port);
  vi.stubEnv('ORDEWELL_OTLP', JSON.stringify({ shared: { port: kit.port }, traces: { enabled: true } }));
  const masterOff = { ...kit.settings(), enabled: false };
  for (const config of [undefined, masterOff, kit.settings([])]) {
    if (config) configure(config, {});
    observe(session, { type: 'run_start' }, context);
    expect(await testSend()).toEqual({});
    await shutdown();
  }
  expect(session).not.toHaveBeenCalled();
  expect(context).not.toHaveBeenCalled();
  expect(sdkLoaded).not.toHaveBeenCalled();
  expect(kit.requests).toEqual([]);
});

describe('where it goes and what it presents', () => {
  const subsets = Array.from({ length: 8 }, (_, mask) => TELEMETRY_SIGNALS.filter((_s, i) => mask & (1 << i)));
  it.each(subsets.map(s => [s.join(' + ') || 'none', s] as const))('sends exactly: %s', async (_name, subset) => {
    configure(kit.settings(subset), {});
    turn();
    await shutdown();
    expect(kit.paths()).toEqual(subset.map(k => '/v1/' + k).sort());
    for (const key of subset) expect(kit.rows(key)[0].resource).toMatchObject({ 'service.name': 'ordewell' });
  });

  const auths: [string, Partial<TelemetrySettings['shared']>, NonNullable<TelemetrySecrets['shared']>, Record<string, string>][] = [
    ['none', { auth: 'none' }, { token: 'unused-token' }, {}],
    ['bearer', { auth: 'bearer' }, { token: 'log-token' }, { authorization: 'Bearer log-token' }],
    ['basic', { auth: 'basic' }, { user: 'user', password: 'pass' }, { authorization: 'Basic dXNlcjpwYXNz' }],
    ['a custom header', { auth: 'header', headerName: 'Api-Key' }, { headers: { 'Api-Key': 'k' } }, { 'api-key': 'k' }],
    ['a bare Authorization', { auth: 'header', headerName: 'Authorization' }, { headers: { Authorization: 'k' } }, { authorization: 'k' }],
    ['extra headers', { auth: 'bearer', extraHeaders: ['X-Tenant', 'Stream'] }, { token: 't', headers: { 'X-Tenant': 'acme', Stream: 's' } }, { authorization: 'Bearer t', 'x-tenant': 'acme', stream: 's' }],
  ];
  it.each(auths)('authenticates with %s', async (_name, endpoint, secrets, expected) => {
    const config = kit.settings(['traces']);
    Object.assign(config.shared, endpoint);
    configure(config, { shared: secrets });
    expect(await testSend()).toEqual({ traces: { status: 200 } });
    const { headers, body } = kit.requests[0];
    const standard = ['host', 'connection', 'content-type', 'content-length'];
    expect(Object.fromEntries(Object.entries(headers).filter(([name]) => !standard.includes(name)))).toEqual(expected);
    expect(headers['content-type']).toBe('application/x-protobuf');
    expect(headers.host).toBe('127.0.0.1:' + kit.port);
    expect(body.toString()).not.toMatch(/token|acme/);
  });

  it('never shows one endpoint\'s secrets to another: shared, a path of its own, and two of their own', async () => {
    const config = kit.settings();
    Object.assign(config.shared, { basePath: '/otel', auth: 'basic', extraHeaders: ['X-Tenant'] });
    Object.assign(config.metrics, { shared: false, port: kit.port, path: '/m', auth: 'header', headerName: 'Api-Key' });
    Object.assign(config.logs, { shared: false, port: kit.port });
    configure(config, {
      shared: { user: 'user', password: 'pass', headers: { 'X-Tenant': 'acme' } }, metrics: { headers: { 'Api-Key': 'private' } }, logs: { token: 'not chosen' },
    });
    await testSend();
    const seen = () => kit.requests.map(({ path, headers: h }) => [path, h.authorization, h['x-tenant'], h['api-key']]).sort();
    expect(seen()).toEqual([
      ['/m', undefined, undefined, 'private'], ['/otel/v1/traces', 'Basic dXNlcjpwYXNz', 'acme', undefined], ['/v1/logs', undefined, undefined, undefined],
    ]);
    kit.requests.length = 0;
    config.traces.path = '/custom/full/path';
    configure(config, { shared: { user: 'user', password: 'pass', headers: { 'X-Tenant': 'acme' } } });
    expect(await testSend(['traces', 'metrics'])).toEqual({ traces: { status: 200 }, metrics: { error: 'credentials' } });
    expect(seen()).toEqual([['/custom/full/path', 'Basic dXNlcjpwYXNz', 'acme', undefined]]);
  });

  it('is moved by no OTEL_* or proxy variable', async () => {
    const bad = 'http://127.0.0.1:1/bad';
    for (const name of ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT']) vi.stubEnv(name, bad);
    for (const [name, value] of Object.entries({
      NODE_USE_ENV_PROXY: '1', NO_PROXY: '', no_proxy: '', OTEL_EXPORTER_OTLP_HEADERS: 'x-leak=BADENV', OTEL_RESOURCE_ATTRIBUTES: 'x=BADENV', OTEL_SERVICE_NAME: 'BADENV',
      OTEL_SDK_DISABLED: 'true', OTEL_TRACES_SAMPLER: 'always_off', OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT: '1', OTEL_EXPORTER_OTLP_COMPRESSION: 'gzip', OTEL_METRICS_EXPORTER: 'none',
    })) vi.stubEnv(name, value);
    configure(kit.settings(), {});
    turn();
    await shutdown();
    expect(kit.paths()).toEqual(['/v1/logs', '/v1/metrics', '/v1/traces']);
    expect(kit.requests.some(r => r.headers['x-leak'] || r.headers['content-encoding'])).toBe(false);
    expect(kit.sent()).not.toContain('BADENV');
    expect(kit.rows('traces')[0].attrs['session.id']).toBe('session');
  });
});

describe('what a receiver answers', () => {
  const partial = Buffer.from([10, 10, 8, 1, 18, 6, ...Buffer.from('SECRET')]);
  it.each<[string, number, Record<string, string>, string | Buffer | undefined, object]>([
    ['an empty 200', 200, {}, undefined, { status: 200 }],
    ['204', 204, {}, undefined, { status: 204 }],
    ['an empty JSON object', 200, { 'Content-Type': 'application/json' }, '{}', { status: 200 }],
    ['a partial success', 200, { 'Content-Type': 'application/x-protobuf' }, partial, { status: 200, error: 'partial' }],
    ['a partial success in JSON', 200, { 'Content-Type': 'application/json' }, '{"partialSuccess":{"rejectedSpans":"1","errorMessage":"SECRET"}}', { status: 200, error: 'partial' }],
    ['a web page, from a port that is no receiver', 200, { 'Content-Type': 'text/html' }, '<b>SECRET</b>', { status: 200, error: 'response' }],
    ['an answer without end', 200, { 'Content-Type': 'application/x-protobuf' }, 'SECRET'.repeat(20_000), { status: 200, error: 'response' }],
    ['a redirect, which is not followed', 307, { Location: '/leak' }, 'SECRET', { status: 307 }],
    ['401', 401, {}, 'SECRET', { status: 401 }],
    ['429', 429, { 'Retry-After': '30' }, 'SECRET', { status: 429 }],
    ['500', 500, {}, 'SECRET', { status: 500 }],
  ])('a test reports %s, and none of its words', async (_name, code, headers, body, result) => {
    configure(kit.settings(['traces']), {});
    kit.respond = res => { res.writeHead(code, headers).end(body); };
    expect(await testSend()).toEqual({ traces: result });
    expect(kit.paths()).toEqual(['/v1/traces']);
    expect(JSON.stringify(status())).not.toContain('SECRET');
    const good = !('error' in result) && code < 300;
    expect(status().traces).toEqual({ dropped: 0, ...(good ? { lastSuccess: expect.any(Number) } : { lastError: { ...result, at: expect.any(Number) } }) });
  });

  it('counts what was rejected, and drops a refused batch without another try', async () => {
    configure(kit.settings(['traces', 'logs']), {});
    kit.respond = (res, path) => {
      if (path.endsWith('logs')) res.writeHead(400).end();
      else res.writeHead(200, { 'Content-Type': 'application/x-protobuf' }).end(partial);
    };
    turn();
    turn();
    await vi.waitFor(() => expect(status()).toMatchObject({ traces: { dropped: 1, lastError: { error: 'partial' } }, logs: { dropped: 4, lastError: { status: 400 } } }));
    expect(kit.requests).toHaveLength(2);
  });

  it('sends a batch again after the time a busy receiver asked for', async () => {
    configure(kit.settings(['traces']), {});
    kit.respond = res => {
      if (kit.requests.length === 1) res.writeHead(429, { 'Retry-After': '1' }).end();
      else res.end();
    };
    turn();
    await vi.waitFor(() => expect(status().traces.lastSuccess).toBeDefined());
    expect(kit.requests).toHaveLength(2);
    expect(kit.requests[1].at - kit.requests[0].at).toBeGreaterThanOrEqual(950);
    expect(kit.requests[1].body).toEqual(kit.requests[0].body);
    expect(status().traces.dropped).toBe(0);
  });
});

describe('a receiver that is not there', () => {
  async function timed(run: () => Promise<void>) {
    const started = performance.now();
    await run();
    return performance.now() - started;
  }

  it('that hangs holds up neither the caller, nor another signal, nor the exit', async () => {
    configure(kit.settings(['traces', 'logs']), {});
    kit.respond = (res, path) => { if (path.endsWith('logs')) res.end(); };
    const observing = performance.now();
    for (let i = 0; i < 50; i++) turn();
    expect(performance.now() - observing).toBeLessThan(patient(250));
    expect(await timed(shutdown)).toBeLessThan(patient(3_000));
    expect(kit.rows('logs')).toHaveLength(100);
    expect(status().logs).toMatchObject({ dropped: 0, lastSuccess: expect.any(Number) });
    expect(status().traces.dropped).toBe(50);
  });

  it('that refuses is said to, and its spans are counted as lost', async () => {
    const closed = createServer().listen(0, '127.0.0.1');
    await new Promise(resolve => closed.once('listening', resolve));
    const address = closed.address();
    await new Promise(resolve => closed.close(resolve));
    const config = kit.settings(['traces']);
    config.shared.port = typeof address === 'object' && address ? address.port : 0;
    configure(config, {});
    expect(await testSend()).toEqual({ traces: { error: 'network' } });
    turn();
    expect(await timed(shutdown)).toBeLessThan(patient(3_000));
    expect(status().traces).toMatchObject({ dropped: 1, lastError: { error: 'network' } });
    expect(kit.requests).toEqual([]);
  });

  it('has a bounded queue: past it events are counted and let go', async () => {
    configure(kit.settings(['traces', 'metrics'], ['prompts']), {});
    kit.respond = (res, path) => { if (path.endsWith('metrics')) res.end(); };
    for (let i = 0; i < 3_000; i++) turn('x'.repeat(8_000));
    // 8 MiB of text at three bytes a character is far fewer than 3,000 turns.
    expect(status().traces.dropped).toBeGreaterThan(2_000);
    expect(status().traces.lastError?.error).toBe('overflow');
    await shutdown();
    expect(kit.rows('metrics').find(m => m.name === 'gen_ai.client.operation.duration')?.points[0].count).toBe(1_024);
  });
});

describe('new settings while running', () => {
  const only = (config: TelemetrySettings, signal: TelemetrySignal, change: object) => ({ ...config, [signal]: { ...config[signal], ...change } });

  it('a signal turned off stops at once and loses its queue; the others keep theirs, their status and the open turn', async () => {
    const config = kit.settings();
    configure(config, {});
    await testSend();
    const before = status().logs.lastSuccess;
    kit.requests.length = 0;
    turn('first');
    observe('session', { type: 'planner_turn_started', turnId: 'open' });
    configure(only(config, 'traces', { enabled: false }), {});
    observe('session', { type: 'planner_turn_ended', turnId: 'open', outcome: 'message' });
    expect(status().traces).toEqual({ dropped: 0 });
    expect(status().logs.lastSuccess).toBe(before);
    await shutdown();
    expect(kit.paths()).toEqual(['/v1/logs', '/v1/metrics']);
    expect(kit.rows('logs').filter(l => l.name === 'planner_turn')).toHaveLength(2);
  });

  it('the master switch cuts the request on its way, and nothing follows', async () => {
    let cut = false;
    kit.respond = res => { res.on('close', () => { cut = true; }); };
    configure(kit.settings(['traces']), {});
    turn();
    await vi.waitFor(() => expect(kit.requests).toHaveLength(1));
    turn();
    configure({ ...kit.settings(['traces']), enabled: false }, {});
    await vi.waitFor(() => expect(cut).toBe(true));
    observe('session', { type: 'run_start' });
    await shutdown();
    expect(kit.requests).toHaveLength(1);
  });

  it('what waited for one address, or under one key, never goes to the next', async () => {
    const config = kit.settings(['traces']);
    configure(config, {});
    turn('old');
    configure(only(config, 'traces', { path: '/elsewhere' }), {});
    turn('new');
    await shutdown();
    expect(kit.paths()).toEqual(['/elsewhere']);
  });

  it.each([['waiting', false], ['on its way', true]])('text whose switch is turned off is taken out of what is %s', async (_name, flying) => {
    const config = kit.settings(['traces', 'logs'], ['prompts', 'filePaths']);
    configure(config, {});
    kit.respond = () => {};
    turn('CANARY in src/secret.ts');
    observe('session', { type: 'planner_turn_started', turnId: 'open', prompt: 'CANARY' });
    if (flying) await vi.waitFor(() => expect(kit.requests).toHaveLength(2));
    kit.requests.length = 0;
    kit.respond = res => { res.end(); };
    configure({ ...config, content: { ...config.content, prompts: false } }, {});
    observe('session', { type: 'planner_turn_ended', turnId: 'open', outcome: 'message' });
    await shutdown();
    expect(kit.rows('traces')).toHaveLength(2);
    expect(kit.rows('logs').filter(l => l.name === 'planner_turn')).toHaveLength(2);
    expect(kit.sent()).not.toMatch(/CANARY|secret/);
    expect(status().traces.dropped).toBe(0);
  });

  it('paths go from waiting text when their switch is turned off, and the rest of it stays', async () => {
    const config = kit.settings(['traces'], ['prompts', 'filePaths']);
    configure(config, {});
    turn('open src/secret.ts now');
    configure({ ...config, content: { ...config.content, filePaths: false } }, {});
    await shutdown();
    expect(kit.rows('traces')[0].attrs['gen_ai.input.messages']).toBe('[{"role":"user","parts":[{"type":"text","content":"open [path] now"}]}]');
  });

  it('settings that are not valid turn everything off, and say which field', async () => {
    configure(kit.settings(['traces']), {});
    turn();
    expect(() => configure(only(kit.settings(['traces']), 'traces', { path: 'http://evil' }), {})).toThrow('Invalid telemetry settings: traces.path');
    turn();
    await shutdown();
    expect(kit.requests).toEqual([]);
  });
});
