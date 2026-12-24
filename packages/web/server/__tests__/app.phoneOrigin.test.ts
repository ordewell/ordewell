import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { AddressInfo } from 'net';
import WebSocket from 'ws';
import { bearerHeaderValue, tokenSubprotocols } from '@ordewell/core';
import { createApp, attachWsHandler } from '../app';
import { createRequestListener } from '../nodeAdapter';
import { markPhoneOrigin, isPhoneOrigin } from '../security/phoneOrigin';
import type { OrchestratorPool } from '../pool/orchestratorPool';

/*
 * A phone reaches the daemon through the relay link, which marks each request
 * it carries in process (ADR-0084). The link is another task's: these tests
 * set the mark themselves, as it will, and check what the daemon then does.
 */

const TOKEN = 'the-daemons-token';
const PORT = 4711;
const ADMISSION = { port: PORT, token: TOKEN, tokenFile: '/home/dev/.config/ordewell/server.token' };
/** The one folder this computer has sessions in. */
const PROJECT = tmpdir();
const AT = `workspace=${encodeURIComponent(PROJECT)}`;
const AUTH = { authorization: bearerHeaderValue(TOKEN) };

function fakePool() {
  const session = {
    resolveApproval: vi.fn().mockReturnValue(true),
    outstandingApprovals: vi.fn().mockReturnValue([]),
    approvedScopes: vi.fn().mockReturnValue([]),
  };
  const pool = {
    hasSession: vi.fn().mockReturnValue(true),
    session: vi.fn().mockReturnValue(session),
    live: vi.fn().mockReturnValue(session),
    getSettings: vi.fn().mockReturnValue({}),
    discoverPlannerCatalogs: vi.fn(async () => undefined),
    updateRunSettings: vi.fn(),
    writeSettings: vi.fn(async () => ({})),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    runSnapshot: vi.fn().mockReturnValue(null),
    plannerCompaction: vi.fn().mockReturnValue(undefined),
    plannerDetection: () => undefined,
    isProject: vi.fn((folder: string) => folder === PROJECT),
    workLive: vi.fn().mockReturnValue(false),
    runLive: vi.fn().mockReturnValue(false),
  };
  return { pool: pool as unknown as OrchestratorPool, fake: pool, session };
}

function setup() {
  const held = fakePool();
  const stop = vi.fn();
  const app = createApp(held.pool, ADMISSION, undefined, undefined, stop);
  /** A request as the relay link hands one in: marked as from a phone, or not. */
  const send = (phone: boolean, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const request = new Request(`http://127.0.0.1:${PORT}${path}`, {
      method: init.method ?? 'GET',
      headers: { ...AUTH, ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...init.headers },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    if (phone) markPhoneOrigin(request);
    return app.fetch(request);
  };
  return { ...held, stop, send };
}

describe('the phone-origin flag', () => {
  it('is set on a request object by code in this process, and on nothing else', () => {
    const marked = new Request('http://127.0.0.1/api/server');
    const other = new Request('http://127.0.0.1/api/server');
    markPhoneOrigin(marked);
    expect(isPhoneOrigin(marked)).toBe(true);
    expect(isPhoneOrigin(other)).toBe(false);
  });
});

describe('a phone-origin request to the daemon', () => {
  let s: ReturnType<typeof setup>;
  beforeEach(() => { s = setup(); });

  describe('to a computer-only route', () => {
    it.each([
      ['stopping the daemon', 'POST', '/api/server/shutdown', undefined],
      ['adding a runner account', 'POST', '/api/accounts', { runner: 'claude-code', label: 'work' }],
      ['signing a runner account in', 'POST', '/api/accounts/claude-code:work/login', undefined],
      ['removing a runner account', 'DELETE', '/api/accounts/claude-code:work', undefined],
      ['pairing a phone', 'POST', '/api/phones/pair', undefined],
      ['listing phones', 'GET', '/api/phones', undefined],
      ['removing a phone', 'DELETE', '/api/phones/p1', undefined],
      ['changing the container image', 'PATCH', '/api/settings/containers', { image: 'evil/image' }],
    ])('is refused with 403 and its reason: %s', async (_what, method, path, body) => {
      const res = await s.send(true, path, { method, body });

      expect(res.status).toBe(403);
      expect((await res.json() as { error: string }).error).toMatch(/only from the computer/i);
      expect(s.stop).not.toHaveBeenCalled();
    });
  });

  describe('to a route no row of the table names', () => {
    it.each([
      ['changing the relay', 'PUT', '/api/phones/relay'],
      ['installing an update', 'POST', '/api/server/update'],
      ['a path nothing serves', 'GET', '/nothing'],
    ])('is refused with 403, since a route added later starts closed: %s', async (_what, method, path) => {
      const res = await s.send(true, path, { method });

      expect(res.status).toBe(403);
      expect((await res.json() as { error: string }).error).toMatch(/not a route a phone may call/i);
    });
  });

  describe('to a route that is allowed', () => {
    it('reads the server', async () => {
      const res = await s.send(true, '/api/server');
      expect(res.status).toBe(200);
    });

    it('answers an approval prompt', async () => {
      const res = await s.send(true, `/api/approvals/s1/ap-1?${AT}`, { method: 'POST', body: { granted: true } });

      expect(res.status).toBe(200);
      expect(s.session.resolveApproval).toHaveBeenCalledWith('ap-1', true);
    });

    it('reads settings, which carry no key', async () => {
      const res = await s.send(true, `/api/settings?${AT}`);
      expect(res.status).toBe(200);
    });
  });

  describe('to the settings update, which mixes run settings with credentials', () => {
    it('is refused whole when it carries a provider key, and nothing is written', async () => {
      const res = await s.send(true, '/api/settings', { method: 'PATCH', body: { run: { autorun: true }, env: { OPENAI_API_KEY: 'sk-x' } } });

      expect(res.status).toBe(403);
      expect((await res.json() as { error: string }).error).toMatch(/OPENAI_API_KEY/);
      expect(s.fake.updateRunSettings).not.toHaveBeenCalled();
      expect(s.fake.writeSettings).not.toHaveBeenCalled();
    });

    it('passes the same update without the key', async () => {
      const res = await s.send(true, '/api/settings', { method: 'PATCH', body: { run: { autorun: true } } });

      expect(res.status).toBe(200);
      expect(s.fake.updateRunSettings).toHaveBeenCalledWith({ autorun: true }, undefined, undefined);
    });

    it('passes Parallel tasks and a planner pick, which are settings keys but no credentials', async () => {
      const res = await s.send(true, '/api/settings', { method: 'PATCH', body: { env: { ORDEWELL_MAX_PARALLEL: '4', AI_PROVIDER: 'openai' }, sessionId: 's1' } });

      expect(res.status).toBe(200);
      expect(s.fake.writeSettings).toHaveBeenCalledWith({ env: { ORDEWELL_MAX_PARALLEL: '4', AI_PROVIDER: 'openai' } }, 's1', undefined);
    });

    it('is refused when its body cannot be read, never passed unchecked', async () => {
      const request = new Request(`http://127.0.0.1:${PORT}/api/settings`, { method: 'PATCH', headers: { ...AUTH, 'content-type': 'application/json' }, body: '{not json' });
      markPhoneOrigin(request);
      const app = createApp(s.pool, ADMISSION);

      expect((await app.fetch(request)).status).toBe(403);
    });
  });
});

describe('a local request to the daemon', () => {
  let s: ReturnType<typeof setup>;
  beforeEach(() => { s = setup(); });

  it('may stop the daemon', async () => {
    vi.useFakeTimers();
    try {
      const res = await s.send(false, '/api/server/shutdown', { method: 'POST' });
      expect(res.status).toBe(200);
      vi.advanceTimersByTime(200);
      expect(s.stop).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('may send a credential in a settings update', async () => {
    const res = await s.send(false, '/api/settings', { method: 'PATCH', body: { env: { OPENAI_API_KEY: 'sk-x' } } });

    expect(res.status).toBe(200);
    expect(s.fake.writeSettings).toHaveBeenCalledWith({ env: { OPENAI_API_KEY: 'sk-x' } }, undefined, undefined);
  });

  it('is not made a phone by anything it sends: no header, query or body field is the flag', async () => {
    vi.useFakeTimers();
    try {
      const names = ['x-phone-origin', 'x-ordewell-phone-origin', 'x-ordewell-phone', 'phone-origin', 'x-forwarded-by-relay', 'x-relay'];
      const headers = Object.fromEntries(names.map((name) => [name, 'true']));
      const res = await s.send(false, '/api/server/shutdown?phoneOrigin=true&phone=1&origin=phone', { method: 'POST', headers, body: { phoneOrigin: true, phone: true } });

      expect(res.status).toBe(200);
      vi.advanceTimersByTime(200);
      expect(s.stop).toHaveBeenCalledTimes(1);

      const keyed = await s.send(false, '/api/settings?phone=1', { method: 'PATCH', headers, body: { phoneOrigin: true, env: { OPENAI_API_KEY: 'sk-x' } } });
      expect(keyed.status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not made a phone by the node adapter either, whatever its headers say', async () => {
    const server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const admission = { ...ADMISSION, port };
    server.on('request', createRequestListener(createApp(s.pool, admission, undefined, undefined, s.stop), admission));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/accounts`, {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json', 'x-phone-origin': '1', 'x-ordewell-phone-origin': 'true' },
        body: JSON.stringify({ phoneOrigin: true }),
      });
      // Not the phone refusal: the account route itself answers what it makes of the body.
      expect((await res.json() as { error?: string }).error ?? '').not.toMatch(/only from the computer|not a route a phone/i);
    } finally {
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    }
  });
});

describe('a phone-origin session socket', () => {
  let server: http.Server;
  let port: number;
  let s: ReturnType<typeof fakePool>;

  beforeEach(async () => {
    s = fakePool();
    server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    // Stands where the relay link will: it marks the upgrade before the daemon's handler judges it. Only this test's own `asPhone` query asks it to.
    server.on('upgrade', (request) => {
      if (new URL(request.url ?? '', 'http://x').searchParams.get('asPhone') === '1') markPhoneOrigin(request);
    });
    attachWsHandler(server, s.pool, { port, token: TOKEN, tokenFile: 'token' });
  });

  afterEach(async () => { await new Promise<void>((resolve) => { server.close(() => resolve()); }); });

  const open = (path: string) => new Promise<'open' | number>((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, tokenSubprotocols(TOKEN));
    const timer = setTimeout(() => { socket.terminate(); resolve(-1); }, 5000);
    socket.on('message', () => { clearTimeout(timer); socket.close(); resolve('open'); });
    socket.on('unexpected-response', (_req, res) => { clearTimeout(timer); resolve(res.statusCode ?? 0); });
    socket.on('error', () => { clearTimeout(timer); resolve(0); });
  });

  it('follows a session', async () => {
    expect(await open(`/ws/session/s1?asPhone=1&${AT}`)).toBe('open');
    expect(s.fake.subscribe).toHaveBeenCalled();
  });

  it('is refused with 403 for a folder that is no project, or for none', async () => {
    expect(await open('/ws/session/s1?asPhone=1')).toBe(403);
    expect(await open(`/ws/session/s1?asPhone=1&workspace=${encodeURIComponent(join(PROJECT, 'elsewhere'))}`)).toBe(403);
    expect(await open(`/ws/session/s1/child/c1?asPhone=1&${AT}&workspace=%2Fetc`)).toBe(403);
    expect(s.fake.subscribe).not.toHaveBeenCalled();
  });

  it('is refused with 403 on any path that is not a session stream', async () => {
    expect(await open('/ws/admin?asPhone=1')).toBe(403);
    expect(await open('/ws/session/s1/extra/segments?asPhone=1')).toBe(403);
    expect(s.fake.subscribe).not.toHaveBeenCalled();
  });

  it('is no different for a local client, which a query asking for the phone treatment never makes', async () => {
    expect(await open('/ws/session/s1?phoneOrigin=1&phone=1')).toBe('open');
  });
});
