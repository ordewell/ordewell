import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'http';
import { resolve } from 'path';
import { DaemonRefusal, type LeftoversResponse } from '@ordewell/core';
import { ApiClient } from '../../apiClient';
import { COMMANDS } from '../registry';
import { formatLeftovers, handleLeftovers, LEFTOVERS_EMPTY } from '../leftovers';

interface Recorded {
  method: string;
  url: string;
  body: unknown;
}

/**
 * Stand-in daemon matching the fakeDaemon pattern in settings-commands.test.ts.
 * Records every request (reads and writes alike) so every test can assert
 * `ordewell leftovers` never calls anything other than `workspaces.leftovers`.
 */
async function fakeDaemon(options: {
  response?: unknown;
  status?: number;
} = {}): Promise<{ port: number; close: () => void; asked: Recorded[]; mutations: Recorded[] }> {
  const asked: Recorded[] = [];
  const mutations: Recorded[] = [];
  const status = options.status ?? 200;
  const payload = options.response ?? { unmerged: [], unreadable: [] };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      const entry: Recorded = { method: req.method ?? '', url: req.url ?? '', body };
      asked.push(entry);
      if (req.method !== 'GET') mutations.push(entry);

      if (status !== 200) {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
        return;
      }
      if (req.url?.startsWith('/api/workspaces/leftovers')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Unexpected route: ${req.method} ${req.url}` }));
    });
  });

  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const addr = server.address();
  return {
    port: typeof addr === 'object' && addr ? addr.port : 0,
    close: () => server.close(),
    asked,
    mutations,
  };
}

async function capture(fn: () => Promise<void> | void) {
  const logs: string[] = [];
  const errs: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((m: string) => { logs.push(String(m)); });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((m: string) => { errs.push(String(m)); });
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
  let exitCode: number | null = null;
  try {
    await fn();
  } catch (err) {
    const match = (err instanceof Error ? err.message : '').match(/^exit:(\d+)$/);
    if (match) exitCode = Number(match[1]);
    else throw err;
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  }
  return { stdout: logs.join('\n'), lines: logs, stderr: errs.join('\n'), exitCode };
}

/** Asserts the daemon saw strictly one GET to `workspaces.leftovers` and zero mutations. */
function expectReadOnlyLeftoversCall(
  daemon: { asked: Recorded[]; mutations: Recorded[] },
  expectedWorkspace: string,
): void {
  expect(daemon.mutations).toEqual([]);
  expect(daemon.asked).toHaveLength(1);
  const [req] = daemon.asked;
  expect(req.method).toBe('GET');
  const parsed = new URL(req.url, 'http://127.0.0.1');
  expect(parsed.pathname).toBe('/api/workspaces/leftovers');
  expect(parsed.searchParams.get('workspace')).toBe(expectedWorkspace);
}

const servers: Array<{ close: () => void }> = [];
afterEach(() => {
  for (const srv of servers.splice(0)) srv.close();
  vi.restoreAllMocks();
});

async function startDaemon(options?: Parameters<typeof fakeDaemon>[0]) {
  const daemon = await fakeDaemon(options);
  servers.push(daemon);
  return daemon;
}

const SAMPLE_UNMERGED: LeftoversResponse['unmerged'][number] = {
  sessionId: 'session-parser01',
  goal: 'Ship the parser',
  runId: 'run-parser01',
  tasks: ['Write the docs', 'Add edge-case tests'],
  landed: ['Parse the config'],
  checks: ['#2 "Check it"'],
};

const SAMPLE_UNREADABLE: LeftoversResponse['unreadable'][number] = {
  sessionId: 'session-broken09',
  runId: 'run-broken09',
  path: '/work/acme/.ordewell/worktrees/run-broken09/task-1',
};

describe('ordewell leftovers', () => {
  it('has an `ordewell leftovers` command registered in COMMANDS', () => {
    expect(Object.keys(COMMANDS)).toContain('leftovers');
    expect(COMMANDS.leftovers).toBe(handleLeftovers);
  });

  it('prints a single line when the workspace has nothing left over, making only the read call', async () => {
    const d = await startDaemon({ response: { unmerged: [], unreadable: [] } });
    const ws = resolve('empty-workspace');

    const { stdout, lines, stderr, exitCode } = await capture(() => handleLeftovers([], new ApiClient(d.port, ws)));

    expect(exitCode).toBeNull();
    expect(stderr).toBe('');
    expect(stdout).toBe(LEFTOVERS_EMPTY);
    expect(stdout).toBe('Nothing is left over.');
    expect(lines).toHaveLength(1);
    expect(stdout.split('\n')).toHaveLength(1);
    expectReadOnlyLeftoversCall(d, ws);
  });

  it('lists unmerged runs with session id, goal, landed tasks, unlanded tasks, blocking checks and next steps', async () => {
    const d = await startDaemon({ response: { unmerged: [SAMPLE_UNMERGED], unreadable: [] } });
    const ws = resolve('unmerged-workspace');

    const { stdout, stderr, exitCode } = await capture(() => handleLeftovers([], new ApiClient(d.port, ws)));

    expect(exitCode).toBeNull();
    expect(stderr).toBe('');
    expect(stdout).toContain('Earlier runs with unmerged work');
    expect(stdout).toContain('session-parser01  Ship the parser');
    expect(stdout).toContain('1 task landed but not in your branch: Parse the config.');
    expect(stdout).toContain('2 tasks did not land: Write the docs, Add edge-case tests.');
    expect(stdout).toContain('Not passed: #2 "Check it".');
    expect(stdout).toContain('In the Desktop app, a run is under Needs you, or under Left over if none of its work landed.');
    expect(stdout).toContain('From a shell, open a session with `ordewell sessions load <id>` and run `ordewell merge`.');
    expect(stdout).not.toContain('Folders git can no longer read');
    expectReadOnlyLeftoversCall(d, ws);
  });

  it('lists unreadable folders with Desktop Remove guidance and without shell merge guidance when no run is unmerged', async () => {
    const d = await startDaemon({ response: { unmerged: [], unreadable: [SAMPLE_UNREADABLE] } });
    const ws = resolve('unreadable-workspace');

    const { stdout, stderr, exitCode } = await capture(() => handleLeftovers([], new ApiClient(d.port, ws)));

    expect(exitCode).toBeNull();
    expect(stderr).toBe('');
    expect(stdout).toContain('Folders git can no longer read');
    expect(stdout).toContain(SAMPLE_UNREADABLE.path);
    expect(stdout).toContain('Git can no longer read this folder. It stays until you remove it.');
    expect(stdout).toContain('In the Desktop app, use Left over to Remove a folder.');
    expect(stdout).not.toContain('ordewell sessions load');
    expect(stdout).not.toContain('Earlier runs with unmerged work');
    expectReadOnlyLeftoversCall(d, ws);
  });

  it('lists both unmerged runs and unreadable folders together, pointing to the Desktop app and shell commands', async () => {
    const secondRun = {
      sessionId: 'session-cache02',
      goal: 'Fix cache invalidation',
      runId: 'run-cache02',
      tasks: ['Invalidate stale keys'],
      landed: [] as string[],
      checks: [] as string[],
    };
    const secondFolder = {
      sessionId: 'session-broken10',
      runId: 'run-broken10',
      path: '/work/acme/.ordewell/worktrees/run-broken10/task-2',
    };
    const d = await startDaemon({
      response: { unmerged: [SAMPLE_UNMERGED, secondRun], unreadable: [SAMPLE_UNREADABLE, secondFolder] },
    });
    const ws = resolve('both-workspace');

    const { stdout, exitCode } = await capture(() => handleLeftovers([], new ApiClient(d.port, ws)));

    expect(exitCode).toBeNull();
    expect(stdout.indexOf('Earlier runs with unmerged work')).toBeLessThan(stdout.indexOf('Folders git can no longer read'));
    expect(stdout).toContain('session-parser01  Ship the parser');
    expect(stdout).toContain('session-cache02  Fix cache invalidation');
    expect(stdout).toContain('1 task did not land: Invalidate stale keys.');
    expect(stdout).toContain(SAMPLE_UNREADABLE.path);
    expect(stdout).toContain(secondFolder.path);
    expect(stdout).toContain('In the Desktop app, use Left over to Remove a folder.');
    expect(stdout).toContain('From a shell, open a session with `ordewell sessions load <id>` and run `ordewell merge`.');
    expectReadOnlyLeftoversCall(d, ws);
  });

  it('prints the daemon answer verbatim as JSON with --json, making only the read call', async () => {
    const payload: LeftoversResponse = { unmerged: [SAMPLE_UNMERGED], unreadable: [SAMPLE_UNREADABLE] };
    const d = await startDaemon({ response: payload });
    const ws = resolve('json-workspace');

    const { stdout, stderr, exitCode } = await capture(() => handleLeftovers(['--json'], new ApiClient(d.port, ws)));

    expect(exitCode).toBeNull();
    expect(stderr).toBe('');
    expect(JSON.parse(stdout)).toEqual(payload);
    expectReadOnlyLeftoversCall(d, ws);
  });

  it('prints empty JSON object with --json on an empty workspace', async () => {
    const payload: LeftoversResponse = { unmerged: [], unreadable: [] };
    const d = await startDaemon({ response: payload });
    const ws = resolve('json-empty-workspace');

    const { stdout, exitCode } = await capture(() => handleLeftovers(['--json'], new ApiClient(d.port, ws)));

    expect(exitCode).toBeNull();
    expect(JSON.parse(stdout)).toEqual(payload);
    expectReadOnlyLeftoversCall(d, ws);
  });

  it('resolves --workspace (separate and inline) to an absolute path and accepts --port', async () => {
    const d = await startDaemon({ response: { unmerged: [], unreadable: [] } });
    const target = resolve('nested-project');

    const first = await capture(() => handleLeftovers(['--workspace', 'nested-project', '--port', String(d.port)], new ApiClient(d.port)));
    expect(first.exitCode).toBeNull();
    expectReadOnlyLeftoversCall(d, target);

    d.asked.length = 0;
    const second = await capture(() => handleLeftovers([`--workspace=nested-project`, `--port=${d.port}`, '--json'], new ApiClient(d.port)));
    expect(second.exitCode).toBeNull();
    expect(JSON.parse(second.stdout)).toEqual({ unmerged: [], unreadable: [] });
    expectReadOnlyLeftoversCall(d, target);
  });

  it('accepts a workspace name starting with two dashes when given inline', async () => {
    const d = await startDaemon();
    const { exitCode } = await capture(() => handleLeftovers(['--workspace=--json'], new ApiClient(d.port)));

    expect(exitCode).toBeNull();
    expectReadOnlyLeftoversCall(d, resolve('--json'));
  });

  it('prints usage for --help and -h without calling the daemon', async () => {
    const d = await startDaemon();

    for (const arg of ['--help', '-h']) {
      const { stdout, stderr, exitCode } = await capture(() => handleLeftovers([arg], new ApiClient(d.port)));
      expect(exitCode).toBeNull();
      expect(stderr).toBe('');
      expect(stdout).toBe('Usage: ordewell leftovers [--workspace /path] [--json]');
    }
    expect(d.asked).toEqual([]);
  });

  it.each([
    [['merge'], 'Usage: ordewell leftovers'],
    [['discard', 's1'], 'Usage: ordewell leftovers'],
    [['remove'], 'Usage: ordewell leftovers'],
    [['--merge'], 'Unknown option: --merge'],
    [['--unknown'], 'Unknown option: --unknown'],
    [['-x'], 'Unknown option: -x'],
    [['--workspace'], 'Missing value for --workspace.'],
    [['--workspace', '--json'], 'Missing value for --workspace.'],
    [['--workspace='], 'Missing value for --workspace.'],
    [['--port'], 'Missing value for --port.'],
    [['--port', '--workspace=project'], 'Missing value for --port.'],
    [['--port='], 'Missing value for --port.'],
  ] as const)('rejects invalid arguments %j before touching the daemon', async (args, expectedError) => {
    const d = await startDaemon();

    const { stdout, stderr, exitCode } = await capture(() => handleLeftovers([...args], new ApiClient(d.port)));

    expect(exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain(expectedError);
    expect(stderr).toContain('Usage: ordewell leftovers [--workspace /path] [--json]');
    expect(d.asked).toEqual([]);
  });

  it('propagates daemon refusals from the handler without swallowing them', async () => {
    const d = await startDaemon({
      status: 400,
      response: { error: 'Workspace does not exist', code: 'workspace_not_found' },
    });
    const ws = resolve('missing-workspace');

    await expect(handleLeftovers([], new ApiClient(d.port, ws))).rejects.toThrow(DaemonRefusal);
    expectReadOnlyLeftoversCall(d, ws);
  });
});

describe('formatLeftovers edge cases', () => {
  it('uses fallback wording when a run names neither landed nor unlanded tasks', () => {
    const out = formatLeftovers({
      unmerged: [{ sessionId: 's1', goal: 'Cleanup', runId: 'r1', tasks: [], landed: [], checks: [] }],
      unreadable: [],
    });
    expect(out).toContain('  s1  Cleanup');
    expect(out).toContain('    Holds work your branch does not have.');
    expect(out).not.toContain('Not passed:');
  });

  it('tolerates an older daemon payload missing landed and checks arrays, and an empty goal', () => {
    const out = formatLeftovers({
      unmerged: [{ sessionId: 's-old', goal: '', runId: 'r-old', tasks: ['Only task'] }],
      unreadable: [],
    });
    expect(out).toContain('  s-old\n');
    expect(out).not.toContain('  s-old  ');
    expect(out).toContain('    1 task did not land: Only task.');
  });

  it('pluralizes landed tasks cleanly and joins multiple blocking checks', () => {
    const out = formatLeftovers({
      unmerged: [{
        sessionId: 's2',
        goal: 'Refactor auth',
        runId: 'r2',
        tasks: [],
        landed: ['Add JWT check', 'Wire middleware'],
        checks: ['#3 "Run unit tests"', '#4 "Audit routes"'],
      }],
      unreadable: [],
    });
    expect(out).toContain('2 tasks landed but not in your branch: Add JWT check, Wire middleware.');
    expect(out).toContain('Not passed: #3 "Run unit tests", #4 "Audit routes".');
  });

  it('strips ANSI escape sequences and newlines from untrusted goals, task titles, checks and paths', () => {
    const out = formatLeftovers({
      unmerged: [{
        sessionId: 's\x1b[31m1\x1b[0m',
        goal: 'Ship\x1b[2K\nparser',
        runId: 'r1',
        tasks: ['Fix\x1b[33m\tbug'],
        landed: ['Build\x07\ncli'],
        checks: ['#2 "Check\x1b[1m it"'],
      }],
      unreadable: [{ sessionId: 's9', runId: 'r9', path: '/work/my  repo/\x1b[31mbad\npath' }],
    });
    expect(out).not.toContain('\x1b');
    expect(out).not.toContain('\x07');
    expect(out).toContain('  s1  Ship parser');
    expect(out).toContain('1 task landed but not in your branch: Build cli.');
    expect(out).toContain('1 task did not land: Fix bug.');
    expect(out).toContain('Not passed: #2 "Check it".');
    // Preserves spaces in directory names while still removing ANSI escapes and newlines.
    expect(out).toContain('  /work/my  repo/bad path');
  });
});

describe('ApiClient.getLeftovers', () => {
  it('calls workspaces.leftovers with the client workspace by default and honors an explicit workspace override', async () => {
    const payload: LeftoversResponse = { unmerged: [SAMPLE_UNMERGED], unreadable: [] };
    const d = await startDaemon({ response: payload });
    const defaultWs = resolve('default-ws');
    const otherWs = resolve('other-ws');
    const api = new ApiClient(d.port, defaultWs);

    expect(await api.getLeftovers()).toEqual(payload);
    expectReadOnlyLeftoversCall(d, defaultWs);

    d.asked.length = 0;
    expect(await api.getLeftovers(otherWs)).toEqual(payload);
    expectReadOnlyLeftoversCall(d, otherWs);
  });

  it('surfaces a DaemonRefusal with the daemon status and code on error responses', async () => {
    const d = await startDaemon({
      status: 400,
      response: { error: 'Workspace not found', code: 'workspace_not_found' },
    });
    const api = new ApiClient(d.port, resolve('gone-ws'));

    const err = await api.getLeftovers().then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(DaemonRefusal);
    expect((err as DaemonRefusal).status).toBe(400);
    expect((err as DaemonRefusal).code).toBe('workspace_not_found');
    expect((err as DaemonRefusal).message).toBe('Workspace not found');
  });

  it('rejects when the daemon is unreachable', async () => {
    const probe = http.createServer();
    await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((done) => probe.close(() => done()));

    const api = new ApiClient(port, resolve('offline-ws'));
    await expect(api.getLeftovers()).rejects.toThrow();
  });
});
