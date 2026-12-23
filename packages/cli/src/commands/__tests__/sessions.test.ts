import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { ApiClient } from '../../apiClient';

const saved: unknown[][] = [];
// Resolved as the CLI resolves --workspace: a POSIX-looking path is drive-relative on Windows.
const WS = path.resolve('/tmp/ws');

vi.mock('../../utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils')>()),
  saveLastSession: (...args: unknown[]) => { saved.push(args); },
  readLastSession: () => null,
}));

function startServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ port, close: () => server.close() });
    });
  });
}

async function capture(fn: () => Promise<void>): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  const logs: string[] = [];
  const errs: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((m: string) => { logs.push(m); });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((m: string) => { errs.push(m); });
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((_code?: number) => { throw new Error(`exit:${_code}`); }) as never);
  let exitCode: number | null = null;
  try {
    await fn();
  } catch (e: unknown) {
    const match = ((e as Error).message || '').match(/^exit:(\d+)$/);
    if (match) exitCode = parseInt(match[1], 10);
    else throw e;
  }
  logSpy.mockRestore();
  errSpy.mockRestore();
  exitSpy.mockRestore();
  return { stdout: logs.join('\n'), stderr: errs.join('\n'), exitCode };
}

const META = { id: 'session-42', goal: 'refactor the parser', runners: ['claude-code'], taskCount: 4, status: 'completed', createdAt: '2026-07-01T10:00:00.000Z', updatedAt: '2026-07-01T11:00:00.000Z' };

async function sessionsServer(hits: string[]) {
  return startServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.method === 'DELETE') return res.end(JSON.stringify({ ok: true }));
    if ((req.url || '').includes('/load')) {
      return res.end(JSON.stringify({ ok: true, plan: { tasks: [] }, goal: META.goal }));
    }
    if (/\/api\/sessions\/[^?]/.test(req.url || '')) {
      return res.end(JSON.stringify({ meta: META, plan: { tasks: [] } }));
    }
    res.end(JSON.stringify([META]));
  });
}

beforeEach(() => { saved.length = 0; });

describe('handleSessions', () => {
  it('reports a delete the daemon did not perform and exits non-zero', async () => {
    const srv = await startServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(req.method === 'DELETE'
        ? JSON.stringify({ ok: false, message: 'No session "session-nope" was found in /tmp/ws.' })
        : JSON.stringify([]));
    });
    const { handleSessions } = await import('../sessions');
    const { stderr, exitCode } = await capture(() =>
      handleSessions(['delete', 'session-nope', '--workspace', WS], new ApiClient(srv.port)),
    );

    expect(exitCode).toBe(1);
    expect(stderr).toContain('No session "session-nope" was found');
    srv.close();
  });

  it('expands the short id `status` prints for delete', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-sessions-short-'));
    fs.mkdirSync(path.join(ws, '.ordewell', 'sessions'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, '.ordewell', 'sessions', 's1.json'),
      JSON.stringify({ meta: { id: 'session-9a407a988bb0706e009055b784ac2257' } }),
    );
    const hits: string[] = [];
    const srv = await startServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const { handleSessions } = await import('../sessions');
    await capture(() => handleSessions(['delete', '84ac2257', '--workspace', ws], new ApiClient(srv.port)));

    expect(hits[0]).toBe('DELETE /api/sessions/session-9a407a988bb0706e009055b784ac2257?workspace=' + encodeURIComponent(ws));
    srv.close();
    fs.rmSync(ws, { recursive: true, force: true });
  });

  it('asks the daemon to give up unmerged work only with --discard-unmerged', async () => {
    const hits: string[] = [];
    const srv = await sessionsServer(hits);
    const { handleSessions } = await import('../sessions');
    await capture(() => handleSessions(['delete', 'session-42', '--workspace', WS], new ApiClient(srv.port)));
    await capture(() => handleSessions(['delete', 'session-42', '--discard-unmerged', '--workspace', WS], new ApiClient(srv.port)));

    expect(hits[0]).not.toContain('discardUnmerged');
    expect(hits[1]).toContain('discardUnmerged=true');
    srv.close();
  });

  it('lists sessions from the sessionStore-backed endpoint', async () => {
    const hits: string[] = [];
    const srv = await sessionsServer(hits);
    const { handleSessions } = await import('../sessions');
    const { stdout } = await capture(() =>
      handleSessions(['list', '--workspace', WS], new ApiClient(srv.port)),
    );
    expect(hits[0]).toContain('workspace=' + encodeURIComponent(WS));
    expect(stdout).toContain('session-42');
    expect(stdout).toContain('refactor the parser');
    srv.close();
  });

  it('keeps multiline goals on one row and labels run activity without changing JSON', async () => {
    const sessions = [
      { ...META, id: 'session-1', goal: 'Review\n\n- one\r\n- two\titems', status: 'approved', run: { live: true, done: 0, total: 4 } },
      { ...META, id: 'session-2', goal: 'Remote run', status: 'approved', run: { live: true } },
      { ...META, id: 'session-3', goal: 'Previously run', status: 'approved' },
      { ...META, id: 'session-4', goal: 'Done', status: 'completed' },
      { ...META, id: 'session-5', goal: 'New plan', status: 'draft' },
      { ...META, id: 'session-6', goal: 'x'.repeat(49) + '😀', status: 'draft' },
    ];
    const api = { getSessions: async () => sessions } as unknown as ApiClient;
    const { handleSessions } = await import('../sessions');
    const { stdout } = await capture(() => handleSessions(['list', '--workspace', WS], api));
    const rows = stdout.split('\n');
    const row = (id: number) => rows.find((line) => line.startsWith('  session-' + id));
    expect(row(1)).toContain('Review - one - two items');
    expect(row(1)).toContain('running 0/4');
    expect(row(2)).toContain('running');
    expect(row(3)).toContain('started');
    expect(row(4)).toContain('settled');
    expect(row(5)).toContain('draft');
    expect(row(6)).toContain('x'.repeat(49) + '…');
    expect(rows.filter((line) => /^- /.test(line))).toEqual([]);
    const json = await capture(() => handleSessions(['list', '--workspace', WS, '--json'], api));
    expect(JSON.parse(json.stdout)).toEqual(sessions);
  });

  it('defaults to list with no action', async () => {
    const srv = await sessionsServer([]);
    const { handleSessions } = await import('../sessions');
    const { stdout } = await capture(() => handleSessions([], new ApiClient(srv.port)));
    expect(stdout).toContain('session-42');
    srv.close();
  });

  it('emits JSON with --json', async () => {
    const srv = await sessionsServer([]);
    const { handleSessions } = await import('../sessions');
    const { stdout } = await capture(() => handleSessions(['list', '--json'], new ApiClient(srv.port)));
    expect(JSON.parse(stdout)).toEqual([META]);
    srv.close();
  });

  it('load repoints the last-session marker', async () => {
    const srv = await sessionsServer([]);
    const { handleSessions } = await import('../sessions');
    const { stdout } = await capture(() =>
      handleSessions(['load', 'session-42', '--workspace', WS], new ApiClient(srv.port)),
    );
    expect(saved).toEqual([['session-42', 'refactor the parser', ['claude-code'], WS]]);
    expect(stdout).toContain('Loaded session session-42');
    srv.close();
  });

  // Repointing the marker is not enough: the daemon only executes sessions it
  // holds in memory, so `sessions load` + `run` used to fail with 404.
  it('load adopts the session on the server so `run` can reach it', async () => {
    const hits: string[] = [];
    const srv = await sessionsServer(hits);
    const { handleSessions } = await import('../sessions');
    await capture(() =>
      handleSessions(['load', 'session-42', '--workspace', WS], new ApiClient(srv.port)),
    );
    expect(hits.some((h) => h.startsWith('POST /api/sessions/session-42/load'))).toBe(true);
    srv.close();
  });

  it('load reports a session the server cannot adopt', async () => {
    const srv = await startServer((req, res) => {
      if ((req.url || '').includes('/load')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Session not found' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ meta: META, plan: { tasks: [] } }));
    });
    const { handleSessions } = await import('../sessions');
    const { stderr, exitCode } = await capture(() =>
      handleSessions(['load', 'session-42'], new ApiClient(srv.port)),
    );
    expect(stderr).toContain('Session not found');
    expect(exitCode).toBe(1);
    expect(saved).toEqual([]);
    srv.close();
  });

  it('load names the host that runs the session, and keeps the marker where it was (ADR-0049)', async () => {
    const held = 'This session is open in another Ordewell host: a TUI (pid 76271), through its daemon on port 49558 (pid 76279) has held it since 10/24/2026, 1:40:00 AM. Close it there, or stop that process, then open it here.';
    const srv = await startServer((req, res) => {
      if ((req.url || '').includes('/load')) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: held, code: 'session_held' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ meta: META, plan: { tasks: [] } }));
    });
    const { handleSessions } = await import('../sessions');
    const { stderr, exitCode } = await capture(() =>
      handleSessions(['load', 'session-42'], new ApiClient(srv.port)),
    );
    expect(stderr).toContain(held);
    expect(exitCode).toBe(1);
    expect(saved).toEqual([]);
    srv.close();
  });

  it('delete removes the session', async () => {
    const hits: string[] = [];
    const srv = await sessionsServer(hits);
    const { handleSessions } = await import('../sessions');
    const { stdout } = await capture(() =>
      handleSessions(['delete', 'session-42'], new ApiClient(srv.port)),
    );
    expect(hits[0]).toContain('DELETE /api/sessions/session-42');
    expect(stdout).toContain('Deleted session session-42');
    srv.close();
  });

  it('rejects an unknown action', async () => {
    const srv = await sessionsServer([]);
    const { handleSessions } = await import('../sessions');
    const { stderr, exitCode } = await capture(() =>
      handleSessions(['frobnicate'], new ApiClient(srv.port)),
    );
    expect(stderr).toContain('Unknown sessions action');
    expect(exitCode).toBe(1);
    srv.close();
  });
});

describe('ordewell sessions load', () => {
  it('echoes a multi-line goal on one line, with the list\'s status word', async () => {
    const meta = { ...META, goal: 'Add login\n\n- email and password', status: 'approved' };
    const api = {
      getSession: async () => ({ meta, plan: { tasks: [] } }),
      getSessions: async () => [meta],
      adoptSession: async () => ({ ok: true }),
    } as unknown as ApiClient;
    const { handleSessions } = await import('../sessions');
    const { stdout } = await capture(() => handleSessions(['load', meta.id, '--workspace', WS], api));
    expect(stdout).toContain('("Add login - email and password"): 4 tasks, status started.');
  });
});
