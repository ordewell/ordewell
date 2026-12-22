import { describe, it, expect, vi } from 'vitest';
import http from 'http';
import { ApiClient } from '../../apiClient';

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
    const m = (e as Error).message || '';
    const match = m.match(/^exit:(\d+)$/);
    if (match) exitCode = parseInt(match[1], 10);
    else throw e;
  }
  logSpy.mockRestore();
  errSpy.mockRestore();
  exitSpy.mockRestore();
  return { stdout: logs.join('\n'), stderr: errs.join('\n'), exitCode };
}

/** The runners these tests name, as the daemon lists the installed ones. */
const RUNNERS = ['claude-code', 'codex', 'opencode', 'doubao'];

/**
 * A daemon that answers the runner list `set` checks before it writes, the
 * model catalog, and the PATCH itself.
 */
function settingsServer(
  seen: unknown[],
  modelsByRunner: Record<string, { modelId: string }[]> = {
    opencode: [{ modelId: 'kimi-2.6' }, { modelId: 'deepseek-v4-pro' }],
  },
  response: unknown = { modelAllowlist: { opencode: ['kimi-2.6', 'deepseek-v4-pro'] }, saved: true },
) {
  return startServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url?.startsWith('/api/runners')) {
        res.end(JSON.stringify({ runners: RUNNERS.map((id) => ({ id, name: id, enabled: true })) }));
        return;
      }
      if (req.url?.startsWith('/api/models')) {
        res.end(JSON.stringify({ models: Object.values(modelsByRunner).flat(), modelsByRunner }));
        return;
      }
      seen.push({ method: req.method, url: req.url, body: JSON.parse(body) });
      res.end(JSON.stringify(response));
    });
  });
}

describe('handleAllowlist', () => {
  it('set calls PATCH /settings with modelAllowlist for the runner', async () => {
    const seen: unknown[] = [];
    const srv = await settingsServer(seen);
    const api = new ApiClient(srv.port);
    const { handleAllowlist } = await import('../allowlist');
    await handleAllowlist(['set', 'opencode', 'kimi-2.6,deepseek-v4-pro'], api);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({
      method: 'PATCH',
      url: '/api/settings',
      body: { ...{ modelAllowlist: { opencode: ['kimi-2.6', 'deepseek-v4-pro'] } }, workspace: process.cwd() },
    });
    srv.close();
  });

  // #483: the allowlist binds what the planner writes, never the user's own word, so an id the runner does not list is allowed as typed.
  it('allows an id the runner does not list, one another runner lists or none does, as typed', async () => {
    const seen: Array<{ body: { modelAllowlist: Record<string, string[]> } }> = [];
    const srv = await settingsServer(seen, {
      'claude-code': [{ modelId: 'claude-sonnet-4-5' }],
      opencode: [{ modelId: 'gpt-5.6-sol' }],
    });
    const api = new ApiClient(srv.port);
    const { handleAllowlist } = await import('../allowlist');
    const { exitCode } = await capture(() =>
      handleAllowlist(['set', 'claude-code', 'claude-sonnet-4-5,gpt-5.6-sol,ep-20260101-abcde'], api),
    );
    expect(exitCode).toBeNull();
    expect(seen).toHaveLength(1);
    expect(seen[0].body.modelAllowlist).toEqual({ 'claude-code': ['claude-sonnet-4-5', 'gpt-5.6-sol', 'ep-20260101-abcde'] });
    srv.close();
  });

  // A provider runner starts only <provider>:<model>; a bare `ep-` id would be refused when a task starts.
  it('joins a bare id to a provider runner\'s own prefix', async () => {
    const seen: Array<{ body: { modelAllowlist: Record<string, string[]> } }> = [];
    const srv = await settingsServer(seen, {});
    const api = new ApiClient(srv.port);
    const { handleAllowlist } = await import('../allowlist');
    await handleAllowlist(['set', 'doubao', 'ep-20260101-abcde,doubao:ep-2'], api);
    expect(seen[0].body.modelAllowlist).toEqual({ doubao: ['doubao:ep-20260101-abcde', 'doubao:ep-2'] });
    srv.close();
  });

  it('writes anyway when the runner has no discovered models to check against', async () => {
    const seen: unknown[] = [];
    const srv = await settingsServer(seen, { opencode: [{ modelId: 'kimi-2.6' }] });
    const api = new ApiClient(srv.port);
    const { handleAllowlist } = await import('../allowlist');
    await handleAllowlist(['set', 'claude-code', 'some-uncatalogued-model'], api);
    expect(seen).toHaveLength(1);
    srv.close();
  });

  it('clear calls PATCH /settings with empty array for the runner', async () => {
    const seen: unknown[] = [];
    const srv = await startServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, body: JSON.parse(body) });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ modelAllowlist: { opencode: [] }, saved: true }));
      });
    });
    const api = new ApiClient(srv.port);
    const { handleAllowlist } = await import('../allowlist');
    await handleAllowlist(['clear', 'opencode'], api);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({
      method: 'PATCH',
      url: '/api/settings',
      body: { ...{ modelAllowlist: { opencode: [] } }, workspace: process.cwd() },
    });
    srv.close();
  });

  it('show calls GET /settings and prints per-runner allowlists', async () => {
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        modelAllowlist: { opencode: ['kimi-2.6'], 'claude-code': null },
      }));
    });
    const api = new ApiClient(srv.port);
    const { handleAllowlist } = await import('../allowlist');
    const { stdout } = await capture(() => handleAllowlist(['show'], api));
    expect(stdout).toContain('opencode');
    expect(stdout).toContain('kimi-2.6');
    expect(stdout).toContain('claude-code');
    expect(stdout).toContain('no restriction');
    srv.close();
  });

  it('show <runner> filters to one runner', async () => {
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        modelAllowlist: { opencode: ['kimi-2.6'], 'claude-code': ['deepseek-v4'] },
      }));
    });
    const api = new ApiClient(srv.port);
    const { handleAllowlist } = await import('../allowlist');
    const { stdout } = await capture(() => handleAllowlist(['show', 'opencode'], api));
    expect(stdout).toContain('opencode');
    expect(stdout).toContain('kimi-2.6');
    expect(stdout).not.toContain('claude-code');
    expect(stdout).not.toContain('deepseek-v4');
    srv.close();
  });

  it('set with missing runner or ids prints usage and exits non-zero', async () => {
    const { handleAllowlist } = await import('../allowlist');
    const { stderr, exitCode } = await capture(() => handleAllowlist(['set'], {} as ApiClient));
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Usage');
  });

  it('set with empty id list prints usage and exits non-zero', async () => {
    const { handleAllowlist } = await import('../allowlist');
    const { stderr, exitCode } = await capture(() => handleAllowlist(['set', 'opencode'], {} as ApiClient));
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Usage');
  });

  // #653: `claude` is an easy guess for `claude-code`, and a list saved under it restricts nothing.
  it('set refuses a runner the daemon does not know, names the known ones and saves nothing', async () => {
    const seen: unknown[] = [];
    const srv = await settingsServer(seen);
    const api = new ApiClient(srv.port);
    const { handleAllowlist } = await import('../allowlist');
    const { exitCode, stderr } = await capture(() => handleAllowlist(['set', 'claude', 'haiku'], api));
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Unknown runner: claude');
    expect(stderr).toContain('claude-code, codex');
    expect(seen).toEqual([]);
    srv.close();
  });

  it('clear still takes any name, so a list saved under a wrong one can be removed', async () => {
    const sent: unknown[] = [];
    const api = { updateSettings: async (change: unknown) => { sent.push(change); return change; } } as unknown as ApiClient;
    const { handleAllowlist } = await import('../allowlist');
    await capture(() => handleAllowlist(['clear', 'claude'], api));
    expect(sent).toEqual([{ modelAllowlist: { claude: [] } }]);
  });

  // #653: --port and --workspace are read as options wherever they stand, never as the runner or the subcommand.
  it('reads --port and --workspace as options anywhere on the line', async () => {
    const sent: unknown[] = [];
    const api = {
      getRunners: async () => ({ runners: [{ id: 'claude-code', enabled: true }, { id: 'codex', enabled: true }] }),
      getSettings: async () => ({ modelAllowlist: { codex: ['gpt-5.5'] } }),
      updateSettings: async (change: unknown) => { sent.push(change); return change; },
    } as unknown as ApiClient;
    const { handleAllowlist } = await import('../allowlist');

    for (const args of [['show', '--port', '4000'], ['--port', '4000'], ['--port=4000', 'show']]) {
      const { stdout, exitCode } = await capture(() => handleAllowlist(args, api));
      expect(exitCode).toBeNull();
      expect(stdout).toContain('codex: gpt-5.5');
    }

    const set = await capture(() => handleAllowlist(['--workspace', '/path/to/repo', 'set', 'codex', 'gpt-5.5'], api));
    expect(set.exitCode).toBeNull();
    await capture(() => handleAllowlist(['set', '--port', '4000', 'codex', 'gpt-5.5'], api));
    expect(sent).toEqual([{ modelAllowlist: { codex: ['gpt-5.5'] } }, { modelAllowlist: { codex: ['gpt-5.5'] } }]);
  });

  it('defaults to show when no subcommand given', async () => {
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ modelAllowlist: {} }));
    });
    const api = new ApiClient(srv.port);
    const { handleAllowlist } = await import('../allowlist');
    await expect(handleAllowlist([], api)).resolves.toBeUndefined();
    srv.close();
  });
});
