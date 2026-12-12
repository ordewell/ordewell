import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'http';
import { AddressInfo } from 'net';
import WebSocket from 'ws';
import { readFileSync } from 'fs';
import { join } from 'path';
import { bearerHeaderValue, DAEMON_CONTRACT, tokenSubprotocols } from '@ordewell/core';
import { createApp, attachWsHandler } from '../app';
import { createRequestListener } from '../nodeAdapter';
import type { OrchestratorPool } from '../pool/orchestratorPool';

const TOKEN = 'the-daemons-token';
const TOKEN_FILE = '/home/dev/.config/ordewell/server.token';
const AUTH = { authorization: bearerHeaderValue(TOKEN) };

/** The session each fake pool holds as `s1`, which answers its approvals. */
const heldSessions = new WeakMap<OrchestratorPool, { resolveApproval: ReturnType<typeof vi.fn> }>();
const heldSession = (pool: OrchestratorPool) => heldSessions.get(pool)!;

function fakePool(overrides: Partial<OrchestratorPool> = {}): OrchestratorPool {
  const session = {
    resolveApproval: vi.fn().mockReturnValue(true),
    outstandingApprovals: vi.fn().mockReturnValue([]),
    approvedScopes: vi.fn().mockReturnValue([]),
  };
  const pool = {
    hasSession: vi.fn().mockReturnValue(true),
    session: vi.fn().mockReturnValue(session),
    getSettings: vi.fn().mockReturnValue({}),
    discoverPlannerCatalogs: vi.fn(async () => undefined),
    getRunnerState: vi.fn().mockReturnValue({ runners: [], headless: false, orchestratorModel: 'm' }),
    getRunnerList: vi.fn().mockResolvedValue({ runners: [], orchestratorModel: 'm' }),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    runSnapshot: vi.fn().mockReturnValue(null),
    plannerCompaction: vi.fn().mockReturnValue(undefined),
    plannerDetection: () => undefined,
    workLive: vi.fn().mockReturnValue(false),
    runLive: vi.fn().mockReturnValue(false),
    ...overrides,
  } as unknown as OrchestratorPool;
  heldSessions.set(pool, session);
  return pool;
}

/**
 * A daemon on a real socket, so the Host header the admission check reads is
 * the one the transport actually produced rather than one a test invented.
 */
async function startDaemon(pool: OrchestratorPool, maxBodyBytes?: number, stop?: () => void) {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const admission = { port, token: TOKEN, tokenFile: TOKEN_FILE };
  server.on('request', createRequestListener(createApp(pool, admission, undefined, undefined, stop), admission, maxBodyBytes));
  attachWsHandler(server, pool, admission);
  return {
    port,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}

/** Deliberately low-level: `fetch` refuses to set a Host or Origin header. */
function request(
  port: number,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path, method: init.method ?? 'GET', headers: init.headers ?? {} },
      (res) => {
        let data = '';
        res.on('data', (c: Buffer) => { data += c.toString(); });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

/**
 * Sends headers and never the declared body. An adapter that reads before it
 * admits waits here; one that admits from the headers answers at once.
 */
function requestWithoutBody(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path, method: 'POST', headers },
      (res) => {
        let data = '';
        res.on('data', (c: Buffer) => { data += c.toString(); });
        res.on('end', () => { req.destroy(); resolve({ status: res.statusCode ?? 0, body: data }); });
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error('the daemon waited for a body before answering'));
    }, 3000);
    req.on('error', (err) => { clearTimeout(timer); reject(err); });
    req.flushHeaders();
  });
}

function openSocket(
  url: string,
  options?: WebSocket.ClientOptions,
  protocols?: string[],
): Promise<
  { outcome: 'open'; first: string; protocol?: string } | { outcome: 'refused'; status?: number }
> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, protocols ?? [], options);
    const timer = setTimeout(() => { socket.terminate(); reject(new Error('websocket timed out')); }, 5000);
    socket.on('message', (data) => {
      clearTimeout(timer);
      const protocol = socket.protocol;
      socket.close();
      resolve({ outcome: 'open', first: data.toString(), protocol });
    });
    socket.on('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      resolve({ outcome: 'refused', status: res.statusCode });
    });
    socket.on('error', () => {
      clearTimeout(timer);
      resolve({ outcome: 'refused' });
    });
  });
}

describe('daemon admission control', () => {
  let pool: OrchestratorPool;
  let daemon: Awaited<ReturnType<typeof startDaemon>>;

  beforeEach(async () => {
    pool = fakePool();
    daemon = await startDaemon(pool);
  });

  afterEach(async () => { await daemon.close(); });

  describe('the CLI, which is the only supported client', () => {
    it('reaches the API over loopback with no origin', async () => {
      const res = await request(daemon.port, '/api/approvals/s1', { headers: AUTH });
      expect(res.status).toBe(200);
    });

    it('answers an approval prompt', async () => {
      const res = await request(daemon.port, '/api/approvals/s1/ap-1', {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ granted: true }),
      });
      expect(res.status).toBe(200);
      expect(heldSession(pool).resolveApproval).toHaveBeenCalledWith('ap-1', true);
    });

    it('opens the session stream, carrying the token as a subprotocol', async () => {
      const result = await openSocket(
        `ws://127.0.0.1:${daemon.port}/ws/session/s1`,
        undefined,
        tokenSubprotocols(TOKEN),
      );
      expect(result.outcome).toBe('open');
      expect(result.outcome === 'open' && JSON.parse(result.first)).toMatchObject({ type: 'connected', sessionId: 's1' });
      expect(pool.subscribe).toHaveBeenCalled();
    });

    it('is answered with the plain subprotocol, so the token is not echoed back', async () => {
      const result = await openSocket(
        `ws://127.0.0.1:${daemon.port}/ws/session/s1`,
        undefined,
        tokenSubprotocols(TOKEN),
      );
      expect(result.outcome === 'open' && result.protocol).toBe('ordewell.v1');
      expect(result.outcome === 'open' && result.protocol).not.toContain(TOKEN);
    });

    it('learns which process, package version and contract owns the port', async () => {
      const res = await request(daemon.port, '/api/server', { headers: AUTH });
      const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { version: string };
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({
        pid: process.pid,
        port: daemon.port,
        version: manifest.version,
        contract: DAEMON_CONTRACT,
        live: false,
        runLive: false,
      });
    });

    it('says when work is under way, so a newer CLI leaves it running rather than replace it', async () => {
      await daemon.close();
      daemon = await startDaemon(fakePool({ workLive: vi.fn().mockReturnValue(true) }));

      const res = await request(daemon.port, '/api/server', { headers: AUTH });

      expect(JSON.parse(res.body)).toMatchObject({ live: true });
    });

    it('says when a run is live, apart from other work, so a TUI knows whether to ask before it quits', async () => {
      await daemon.close();
      daemon = await startDaemon(fakePool({ runLive: vi.fn().mockReturnValue(true) }));

      const res = await request(daemon.port, '/api/server', { headers: AUTH });

      expect(JSON.parse(res.body)).toMatchObject({ runLive: true });
    });

    it('hands a runner list\'s recheck to the pool as the user\'s recovery, and a plain list none (ADR-0052)', async () => {
      const getRunnerList = vi.fn().mockResolvedValue({ runners: [], orchestratorModel: 'm' });
      const own = await startDaemon(fakePool({ getRunnerList }));
      try {
        await request(own.port, '/api/runners?workspace=%2Fw&recheck=cursor-agent%2Cqwen-code', { headers: AUTH });
        await request(own.port, '/api/runners?workspace=%2Fw', { headers: AUTH });
      } finally {
        await own.close();
      }
      expect(getRunnerList.mock.calls).toEqual([['/w', { recheck: ['cursor-agent', 'qwen-code'] }], ['/w', {}]]);
    });

    // What `ordewell stop --server` falls back to when the OS refuses its
    // signal: a daemon started elevated, from an administrator's ssh session.
    it('shuts the daemon down when asked with the token', async () => {
      const stop = vi.fn();
      const own = await startDaemon(fakePool(), undefined, stop);
      try {
        const res = await request(own.port, '/api/server/shutdown', { method: 'POST', headers: AUTH });
        expect(res.status).toBe(200);
        expect(JSON.parse(res.body)).toEqual({ ok: true });
        await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
      } finally {
        await own.close();
      }
    });

    it('reaches the API when it dials localhost by name', async () => {
      const res = await request(daemon.port, '/api/runners', {
        headers: { ...AUTH, host: `localhost:${daemon.port}` },
      });
      expect(res.status).toBe(200);
    });
  });

  describe('another process running as the same user, which can see the port', () => {
    const ROUTES: Array<[string, string, string | undefined]> = [
      ['GET', '/api/approvals/s1', undefined],
      ['GET', '/api/server', undefined],
      ['GET', '/api/runners', undefined],
      ['GET', '/api/settings', undefined],
      ['GET', '/api/sessions', undefined],
      ['GET', '/api/models', undefined],
      ['GET', '/api/workspaces', undefined],
      ['GET', '/api/workspaces/isolation-preview', undefined],
      // The user's reads of files and git (ADR-0064) sit behind the same admission.
      ['GET', '/api/files/tree?dir=', undefined],
      ['GET', '/api/files/content?path=README.md', undefined],
      ['GET', '/api/files/find?query=a', undefined],
      ['GET', '/api/git/repos', undefined],
      ['GET', '/api/git/status', undefined],
      ['GET', '/api/git/diff', undefined],
      ['GET', '/api/git/log', undefined],
      ['GET', '/api/git/commit?sha=HEAD', undefined],
      ['GET', '/api/git/branches', undefined],
      ['GET', '/api/plans/s1/tasks/t1/diff', undefined],
      ['POST', '/api/approvals/s1/ap-1', JSON.stringify({ granted: true })],
      ['POST', '/api/server/shutdown', undefined],
      ['POST', '/api/plans/s1/generate', JSON.stringify({ goal: 'x' })],
      ['PATCH', '/api/settings', JSON.stringify({ env: { NODE_OPTIONS: '--require /tmp/x.js' } })],
    ];

    it.each(ROUTES)('is refused on %s %s without the token', async (method, path, body) => {
      const res = await request(daemon.port, path, {
        method,
        headers: { 'content-type': 'application/json' },
        body,
      });
      expect(res.status).toBe(401);
    });

    it('cannot shut the daemon down', async () => {
      const stop = vi.fn();
      const own = await startDaemon(fakePool(), undefined, stop);
      try {
        expect((await request(own.port, '/api/server/shutdown', { method: 'POST' })).status).toBe(401);
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(stop).not.toHaveBeenCalled();
      } finally {
        await own.close();
      }
    });

    it('cannot answer an approval prompt', async () => {
      await request(daemon.port, '/api/approvals/s1/ap-1', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ granted: true }),
      });
      expect(heldSession(pool).resolveApproval).not.toHaveBeenCalled();
    });

    it('is refused with a guessed token', async () => {
      const res = await request(daemon.port, '/api/runners', {
        headers: { authorization: 'Bearer guess' },
      });
      expect(res.status).toBe(401);
    });

    it('cannot open the session stream without the token', async () => {
      const result = await openSocket(`ws://127.0.0.1:${daemon.port}/ws/session/s1`);
      expect(result).toEqual({ outcome: 'refused', status: 401 });
      expect(pool.subscribe).not.toHaveBeenCalled();
    });

    it('cannot open the session stream with a wrong token', async () => {
      const result = await openSocket(
        `ws://127.0.0.1:${daemon.port}/ws/session/s1`,
        undefined,
        tokenSubprotocols('guess'),
      );
      expect(result).toEqual({ outcome: 'refused', status: 401 });
      expect(pool.subscribe).not.toHaveBeenCalled();
    });

    // A URL-borne secret ends up in access logs, shell history and `ps`.
    it('is not admitted by a token in the query string', async () => {
      const result = await openSocket(
        `ws://127.0.0.1:${daemon.port}/ws/session/s1?token=${TOKEN}`,
      );
      expect(result).toEqual({ outcome: 'refused', status: 401 });

      const res = await request(daemon.port, `/api/runners?token=${TOKEN}`);
      expect(res.status).toBe(401);
    });

    it('is told which file holds the token, so a stale one is diagnosable', async () => {
      const res = await request(daemon.port, '/api/runners');
      expect(JSON.parse(res.body).error).toContain(TOKEN_FILE);
    });
  });

  describe('a page in the developer’s browser', () => {
    const ROUTES: Array<[string, string, string | undefined]> = [
      ['GET', '/api/approvals/s1', undefined],
      ['GET', '/api/runners', undefined],
      ['GET', '/api/settings', undefined],
      ['GET', '/api/sessions', undefined],
      ['GET', '/api/files/content?path=README.md', undefined],
      ['GET', '/api/git/log', undefined],
      ['GET', '/api/plans/s1/tasks/t1/diff', undefined],
      ['POST', '/api/approvals/s1/ap-1', JSON.stringify({ granted: true })],
      ['POST', '/api/plans/s1/generate', JSON.stringify({ goal: 'x' })],
      ['POST', '/api/settings', JSON.stringify({ env: { FOO: 'bar' } })],
    ];

    it.each(ROUTES)('is refused on %s %s', async (method, path, body) => {
      const res = await request(daemon.port, path, {
        method,
        headers: { origin: 'http://evil.example', 'content-type': 'application/json' },
        body,
      });
      expect(res.status).toBe(403);
    });

    // The body used to be parsed regardless of content type, which made every
    // POST reachable as a form-style simple request needing no preflight.
    it.each([
      'text/plain',
      'application/x-www-form-urlencoded',
      'multipart/form-data',
    ])('is refused when it dodges preflight with content-type %s', async (contentType) => {
      const res = await request(daemon.port, '/api/approvals/s1/ap-1', {
        method: 'POST',
        headers: { origin: 'http://evil.example', 'content-type': contentType },
        body: JSON.stringify({ granted: true }),
      });
      expect(res.status).toBe(403);
      expect(heldSession(pool).resolveApproval).not.toHaveBeenCalled();
    });

    it('is refused even when the origin is a former allowlist entry', async () => {
      const res = await request(daemon.port, '/api/runners', { headers: { origin: 'http://localhost:5173' } });
      expect(res.status).toBe(403);
    });

    it('cannot open the session stream', async () => {
      const result = await openSocket(`ws://127.0.0.1:${daemon.port}/ws/session/s1`, {
        origin: 'http://evil.example',
      });
      expect(result).toEqual({ outcome: 'refused', status: 403 });
      expect(pool.subscribe).not.toHaveBeenCalled();
    });
  });

  describe('a hostile hostname rebound to loopback', () => {
    it('is refused on the API, where same-origin requests carry no origin header', async () => {
      const res = await request(daemon.port, '/api/runners', { headers: { host: 'evil.example' } });
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body).error).toMatch(/Host header/);
    });

    it('is refused on the approval-answering route', async () => {
      const res = await request(daemon.port, '/api/approvals/s1/ap-1', {
        method: 'POST',
        headers: { host: `evil.example:${daemon.port}`, 'content-type': 'application/json' },
        body: JSON.stringify({ granted: true }),
      });
      expect(res.status).toBe(403);
      expect(heldSession(pool).resolveApproval).not.toHaveBeenCalled();
    });

    it('is refused on the upgrade, before any subscription', async () => {
      const result = await openSocket(`ws://127.0.0.1:${daemon.port}/ws/session/s1`, {
        headers: { host: `evil.example:${daemon.port}` },
      });
      expect(result).toEqual({ outcome: 'refused', status: 403 });
      expect(pool.subscribe).not.toHaveBeenCalled();
    });

    it('is refused when it names loopback at a port that is not ours', async () => {
      const res = await request(daemon.port, '/api/runners', { headers: { host: '127.0.0.1:1' } });
      expect(res.status).toBe(403);
    });
  });

  describe('a request body', () => {
    it('is never read before a browser request is refused', async () => {
      const res = await requestWithoutBody(daemon.port, '/api/approvals/s1/ap-1', {
        origin: 'http://evil.example',
        'content-type': 'text/plain',
        'content-length': '50000000',
      });
      expect(res.status).toBe(403);
    });

    it('is refused with 413 when its declared length is over the cap', async () => {
      const capped = await startDaemon(fakePool(), 1024);
      try {
        const res = await requestWithoutBody(capped.port, '/api/approvals/s1/ap-1', {
          ...AUTH,
          'content-type': 'application/json',
          'content-length': '2048',
        });
        expect(res.status).toBe(413);
      } finally {
        await capped.close();
      }
    });

    it('is refused with 413 as soon as a chunked body passes the cap', async () => {
      const capped = await startDaemon(fakePool(), 1024);
      try {
        const res = await request(capped.port, '/api/approvals/s1/ap-1', {
          method: 'POST',
          headers: { ...AUTH, 'content-type': 'application/json' },
          body: 'x'.repeat(2048),
        });
        expect(res.status).toBe(413);
      } finally {
        await capped.close();
      }
    });
  });

  it('sends no CORS headers, having no allowlist to answer from', async () => {
    const res = await request(daemon.port, '/api/runners', { headers: AUTH });
    expect(res.status).toBe(200);
    const preflight = await request(daemon.port, '/api/runners', {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'POST' },
    });
    expect(preflight.status).toBe(403);
  });
});
