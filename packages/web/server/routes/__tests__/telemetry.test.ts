import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsService, TelemetryHost, bearerHeaderValue, defaultTelemetrySettings, type TelemetrySettings, type TelemetrySettingsResponse } from '@ordewell/core';
import { homeEnv, setEnv } from '@ordewell/core/testing';
import { createApp } from '../../app';
import type { OrchestratorPool } from '../../pool/orchestratorPool';
import { markPhoneOrigin } from '../../security/phoneOrigin';

const KEY = 'otlp-secret-key-1234567890';
const TOKEN = 'the-daemons-token';
const URL_ = '/api/settings/telemetry';

let dir: string;
let restoreEnv: () => void;
let receiver: Server;
let received: { url?: string; headers: IncomingHttpHeaders; body: string }[];
let telemetry: TelemetryHost;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ordewell-telemetry-route-'));
  restoreEnv = setEnv({ ...homeEnv(join(dir, 'home')), ORDEWELL_SETTINGS_PATH: undefined });
  received = [];
  receiver = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    req.on('end', () => { received.push({ url: req.url, headers: req.headers, body }); res.end(); });
  }).listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  telemetry = new TelemetryHost({ settings: new SettingsService() });
  telemetry.start();
  app = createApp({ isProject: () => true } as unknown as OrchestratorPool, { port: 1, token: TOKEN, tokenFile: 'token' }, undefined, undefined, undefined, undefined, telemetry);
});
afterEach(async () => {
  await telemetry.shutdown();
  receiver.close();
  restoreEnv();
  rmSync(dir, { recursive: true, force: true });
});

function send(method: string, path: string, body?: unknown, { phone = false, token = TOKEN } = {}) {
  const request = new Request(`http://127.0.0.1:1${path}`, {
    method, headers: { authorization: bearerHeaderValue(token), 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  if (phone) markPhoneOrigin(request);
  return app.fetch(request);
}
function on(): TelemetrySettings {
  const settings = defaultTelemetrySettings();
  settings.enabled = settings.traces.enabled = settings.logs.enabled = true;
  settings.shared.port = (receiver.address() as AddressInfo).port;
  settings.shared.auth = 'bearer';
  return settings;
}

describe('/api/settings/telemetry', () => {
  it('saves settings and a key, applies them, and says only that the key is saved', async () => {
    const logged = (['log', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level));
    const put = await send('PUT', URL_, { settings: on(), secrets: { shared: { token: KEY } } });
    expect(put.status).toBe(200);
    const texts = [await put.text(), await (await send('GET', URL_)).text()];
    const tested = await send('POST', `${URL_}/test`, {});
    texts.push(await tested.clone().text());

    expect((JSON.parse(texts[1]) as TelemetrySettingsResponse)).toMatchObject({ settings: on(), saved: { shared: { token: true } }, status: { traces: { dropped: 0 } } });
    expect(await tested.json()).toEqual({ results: { traces: { status: 200 }, logs: { status: 200 } } });
    expect(received.map((r) => r.url).sort()).toEqual(['/v1/logs', '/v1/traces']);
    expect(received.every((r) => r.headers.authorization === `Bearer ${KEY}` && r.body.includes('ordewell.test'))).toBe(true);
    expect(texts.join() + JSON.stringify(logged.map((spy) => spy.mock.calls))).not.toContain(KEY);
    for (const spy of logged) spy.mockRestore();

    const removed = await send('PUT', URL_, { settings: on(), secrets: { shared: { token: null } } });
    expect(await removed.json()).toMatchObject({ saved: {} });
    expect(await (await send('POST', `${URL_}/test`, { signals: ['logs'] })).json()).toEqual({ results: { logs: { error: 'credentials' } } });
  });

  it('refuses what is not valid with 400, never quoting it', async () => {
    const wrong = { ...on(), shared: { ...on().shared, basePath: KEY } };
    for (const body of [{}, { settings: wrong }, { settings: on(), secrets: { shared: { token: `${KEY}\n` } } }, { settings: on(), secrets: { [KEY]: {} } }, `{"settings":"${KEY}"`]) {
      const res = await send('PUT', URL_, body);
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain(KEY);
    }
    expect(await (await send('GET', URL_)).json()).toMatchObject({ settings: defaultTelemetrySettings(), saved: {} });
    for (const signals of ['logs', ['http://example.com'], [1]]) expect((await send('POST', `${URL_}/test`, { signals })).status).toBe(400);
  });

  it('is only for a caller with the token, and never for a phone, which changes and sends nothing', async () => {
    telemetry.update({ settings: on(), secrets: { shared: { token: KEY } } });
    const calls = [['GET', URL_], ['PUT', URL_, { settings: defaultTelemetrySettings() }], ['POST', `${URL_}/test`, {}]] as const;
    for (const [method, path, body] of calls) {
      expect((await send(method, path, body, { token: 'wrong' })).status).toBe(401);
      expect((await send(method, path, body, { phone: true })).status).toBe(403);
    }
    // Nor through the settings update a phone may make.
    expect((await send('PATCH', '/api/settings', { telemetry: on(), workspace: dir }, { phone: true })).status).toBe(403);
    expect(telemetry.read().settings).toEqual(on());
    expect(received).toEqual([]);
  });
});
