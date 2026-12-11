import { execFileSync, spawn } from 'child_process';
import { createServer, request } from 'http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { createServer as createNetServer } from 'net';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { beforeAll, describe, expect, it } from 'vitest';
import { daemonBuild, daemonBuildFailure } from './daemonBuild';
import { patient } from '@ordewell/core/testing';
import { WebSocket } from 'ws';
import { IDLE_POLL_MS } from '../idleExit';

// These spawn the built daemon, but `test:quick` on a fresh checkout has no
// dist yet, and the missing build then fails as a fifteen-second "timed out
// waiting for the daemon". Building it here also keeps a stale bundle from
// deciding what the tests see.
beforeAll(() => {
  const build = daemonBuild();
  try {
    execFileSync(build.file, build.args, { cwd: build.cwd, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
  } catch (error) {
    throw daemonBuildFailure(error);
  }
}, patient(60_000));

function freePort(): Promise<number> {
  return new Promise((resolvePort) => {
    const srv = createNetServer();
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the daemon');
    await new Promise((resolveTick) => setTimeout(resolveTick, 100));
  }
}

/** A daemon with a PID file, started in a home of its own; `close` kills it and removes the home. */
async function daemonWithPidFile(name: string, ...extra: string[]) {
  const home = mkdtempSync(join(tmpdir(), `ordewell-daemon-${name}-`));
  mkdirSync(join(home, '.ordewell'));
  const port = await freePort();
  const pidFile = join(home, '.ordewell', `server-${port}.pid`);
  const child = spawn(process.execPath, [
    resolve(__dirname, '../../dist/server/main.js'),
    '--port', String(port),
    '--pid-file', pidFile,
    ...extra,
  ], {
    env: { HOME: home, USERPROFILE: home, PATH: '', AI_PROVIDER: 'codex', ORDEWELL_ENABLED_RUNNERS: 'codex' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const close = () => {
    child.kill('SIGKILL');
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  return { child, pidFile, home, port, close };
}

// A signal on Windows is TerminateProcess, which runs no handler: the daemon
// can neither clean up on SIGTERM nor live through a SIGINT there, and
// `ordewell stop --server` removes the PID file itself.
const signalsRunNoHandler = process.platform === 'win32';

describe('daemon startup', () => {
  it('defers desktop model discovery until a client asks, and keeps it available on demand', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ordewell-desktop-discovery-'));
    const port = await freePort();
    const pidFile = join(home, 'daemon.pid');
    const discovery = join(home, 'discovery');
    const preload = join(home, 'probes.cjs');
    // Keep the real daemon and HTTP routes, replacing the external probes so
    // this regression neither discovers local accounts nor calls a vendor.
    writeFileSync(preload, [
      `const core = require(${JSON.stringify(require.resolve('@ordewell/core'))});`,
      'core.RunnerInstallation.prototype.plannerUsability = async () => ({ usable: false });',
      'core.RunnerInstallation.prototype.filterInstalled = async () => [];',
      'core.ModelResolver.prototype.refresh = async () => ({});',
      'core.ModelResolver.prototype.pickerOptions = async () => [];',
      `core.ModelResolver.prototype.modelsForRunners = async () => { require('fs').appendFileSync(${JSON.stringify(discovery)}, 'asked\\n'); return { 'claude-code': [{ modelId: 'test-model', modelLabel: 'Test model', variants: [] }] }; };`,
    ].join('\n'));
    const child = spawn(process.execPath, ['--require', preload, resolve(__dirname, '../../dist/server/main.js'), '--port', String(port), '--pid-file', pidFile, '--desktop-app'], {
      env: { HOME: home, USERPROFILE: home, PATH: '', ORDEWELL_DIRENV: '0' },
      stdio: 'ignore',
    });
    try {
      await waitFor(() => existsSync(pidFile));
      const token = readFileSync(join(home, '.ordewell', `server-${port}.token`), 'utf8').trim();
      const get = (route: string) => fetch(`http://127.0.0.1:${port}${route}`, { headers: { Authorization: `Bearer ${token}` } });
      expect((await get('/api/server')).ok).toBe(true);
      expect((await get('/api/runners')).ok).toBe(true);
      expect(existsSync(discovery)).toBe(false);

      const response = await get(`/api/models?workspace=${encodeURIComponent(home)}`);
      expect(response.ok).toBe(true);
      expect(await response.json()).toMatchObject({ modelsByRunner: { 'claude-code': [{ modelId: 'test-model' }] } });
      expect(readFileSync(discovery, 'utf8')).toBe('asked\n');
    } finally {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        const closed = new Promise<void>((resolveExit) => child.once('close', () => resolveExit()));
        child.kill('SIGKILL');
        await closed;
      }
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  // A daemon the desktop app starts inherits no key the CLI would have loaded: it reads the saved ones before anything asks for a key.
  it('lists the runner of a provider whose key only ~/.ordewell/.env holds', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ordewell-daemon-saved-key-'));
    mkdirSync(join(home, '.ordewell'));
    // A base URL on a closed loopback port: whatever asks the provider's catalog is refused here, never sent out.
    writeFileSync(join(home, '.ordewell', '.env'), 'OPENROUTER_API_KEY=sk-or-saved\nOPENROUTER_BASE_URL=http://127.0.0.1:9/api/v1\n');
    const port = await freePort();
    const pidFile = join(home, 'daemon.pid');
    const child = spawn(process.execPath, [resolve(__dirname, '../../dist/server/main.js'), '--port', String(port), '--pid-file', pidFile, '--desktop-app'], {
      env: { HOME: home, USERPROFILE: home, PATH: '', ORDEWELL_DIRENV: '0', ORDEWELL_NO_VERSION_CHECK: '1', ORDEWELL_NO_MODELS_DEV: '1' },
      stdio: 'ignore',
    });
    try {
      await waitFor(() => existsSync(pidFile));
      const token = readFileSync(join(home, '.ordewell', `server-${port}.token`), 'utf8').trim();
      const response = await fetch(`http://127.0.0.1:${port}/api/runners`, { headers: { Authorization: `Bearer ${token}` } });
      expect(response.ok).toBe(true);
      const { runners } = await response.json() as { runners: { id: string; enabled: boolean; provider?: string }[] };
      expect(runners).toContainEqual(expect.objectContaining({ id: 'openrouter', enabled: true, provider: 'openrouter' }));
    } finally {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        const closed = new Promise<void>((resolveExit) => child.once('close', () => resolveExit()));
        child.kill('SIGKILL');
        await closed;
      }
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('writes its PID file only once listening', async () => {
    const { child, pidFile, close } = await daemonWithPidFile('pid');
    try {
      await waitFor(() => {
        try { return readFileSync(pidFile, 'utf8').trim() === String(child.pid); } catch { return false; }
      });
      expect(readFileSync(pidFile, 'utf8').trim()).toBe(String(child.pid));
    } finally {
      close();
    }
  });

  it.skipIf(signalsRunNoHandler)('removes its PID file on shutdown', async () => {
    const { child, pidFile, close } = await daemonWithPidFile('pid-removed');
    try {
      await waitFor(() => {
        try { return readFileSync(pidFile, 'utf8').trim() === String(child.pid); } catch { return false; }
      });

      child.kill('SIGTERM');
      await new Promise<void>((resolveExit) => child.once('close', () => resolveExit()));
      expect(() => readFileSync(pidFile, 'utf8')).toThrow();
    } finally {
      close();
    }
  });

  // What a stop the OS refused a signal falls back to, and unlike a signal on
  // Windows it runs the daemon's own cleanup there too.
  it('shuts down on a request with its token, removing its PID and token files', async () => {
    const { child, pidFile, home, port, close } = await daemonWithPidFile('shutdown-request');
    const tokenFile = join(home, '.ordewell', `server-${port}.token`);
    try {
      await waitFor(() => existsSync(pidFile) && existsSync(tokenFile));
      const exited = new Promise<void>((resolveExit) => child.once('close', () => resolveExit()));
      const status = await new Promise<number>((resolveStatus, reject) => {
        const req = request({
          host: '127.0.0.1', port, path: '/api/server/shutdown', method: 'POST',
          headers: { authorization: `Bearer ${readFileSync(tokenFile, 'utf8').trim()}` },
        }, (res) => { res.resume(); resolveStatus(res.statusCode ?? 0); });
        req.on('error', reject);
        req.end();
      });
      expect(status).toBe(200);
      await exited;
      expect(existsSync(pidFile)).toBe(false);
      expect(existsSync(tokenFile)).toBe(false);
    } finally {
      close();
    }
  });

  it.skipIf(signalsRunNoHandler)('keeps an owned daemon alive through a SIGINT, so cancelling a login does not stop it', async () => {
    // The TUI ignores Ctrl-C while its login child owns the tty, but the tty
    // delivers SIGINT to the whole foreground group — this daemon included.
    // Treating it as a stop would kill every in-memory session under the login
    // the user only meant to cancel.
    const { child, pidFile, close } = await daemonWithPidFile('sigint', '--watch-parent', String(process.pid));
    let closed = false;
    child.once('close', () => { closed = true; });
    try {
      await waitFor(() => {
        try { return readFileSync(pidFile, 'utf8').trim() === String(child.pid); } catch { return false; }
      });

      child.kill('SIGINT');
      await new Promise((resolveTick) => setTimeout(resolveTick, 500));

      expect(closed).toBe(false);
      expect(readFileSync(pidFile, 'utf8').trim()).toBe(String(child.pid));

      child.kill('SIGTERM');
      await new Promise<void>((resolveExit) => child.once('close', () => resolveExit()));
    } finally {
      close();
    }
  });

  it('preserves the listening daemon token when another daemon cannot bind its port', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ordewell-daemon-start-'));
    const incumbent = createServer((_req, res) => res.end('incumbent'));
    await new Promise<void>((resolve) => incumbent.listen(0, '127.0.0.1', resolve));
    const address = incumbent.address();
    if (!address || typeof address === 'string') throw new Error('No listening port');
    const dataDir = join(home, '.ordewell');
    mkdirSync(dataDir);
    const tokenFile = join(dataDir, `server-${address.port}.token`);
    writeFileSync(tokenFile, 'incumbent-token');
    const child = spawn(process.execPath, [resolve(__dirname, '../../dist/server/main.js'), '--port', String(address.port)], {
      env: { HOME: home, USERPROFILE: home, PATH: '', AI_PROVIDER: 'codex', ORDEWELL_ENABLED_RUNNERS: 'codex' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    try {
      const exit = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      expect(exit).not.toBe(0);
      expect(stderr).toContain('EADDRINUSE');
      expect(readFileSync(tokenFile, 'utf8')).toBe('incumbent-token');
      expect(await (await fetch(`http://127.0.0.1:${address.port}`)).text()).toBe('incumbent');
    } finally {
      child.kill();
      await new Promise<void>((resolve) => incumbent.close(() => resolve()));
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

// The daemon a TUI leaves behind (ADR-0084 M7): it outlives that TUI, and goes
// by itself once nothing uses it.
// Concurrent, since each waits out several idle polls.
describe.concurrent('a daemon that outlives its TUI', () => {
  /** A process that has already ended, standing for the TUI that quit. */
  function gonePid(): number {
    return Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).trim());
  }

  const listening = (pidFile: string) => waitFor(() => existsSync(pidFile));
  const exited = (child: ReturnType<typeof spawn>) => child.exitCode !== null || child.signalCode !== null;

  it('exits by itself once its TUI is gone, nothing is under way and no client is connected', async () => {
    const { child, pidFile, close } = await daemonWithPidFile('idle-exit', '--watch-parent', String(gonePid()), '--exit-when-idle');
    try {
      await listening(pidFile);

      await waitFor(() => exited(child), patient(20_000));

      expect(child.exitCode).toBe(0);
      expect(existsSync(pidFile)).toBe(false);
    } finally {
      close();
    }
  }, patient(40_000));

  it('stays while a client follows it, and exits after that client leaves', async () => {
    const { child, pidFile, home, port, close } = await daemonWithPidFile('idle-client', '--watch-parent', String(gonePid()), '--exit-when-idle');
    try {
      await listening(pidFile);
      const token = readFileSync(join(home, '.ordewell', `server-${port}.token`), 'utf8').trim();
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/session/followed`, ['ordewell.v1', `ordewell.token.${token}`]);
      await new Promise<void>((resolveOpen, reject) => { socket.once('open', () => resolveOpen()); socket.once('error', reject); });

      // Longer than the two polls an unused daemon takes to go.
      await new Promise((resolveTick) => setTimeout(resolveTick, IDLE_POLL_MS * 3));
      expect(exited(child)).toBe(false);

      socket.close();
      await waitFor(() => exited(child), patient(20_000));
      expect(child.exitCode).toBe(0);
    } finally {
      close();
    }
  }, patient(60_000));

  it('stays while the process that claimed it lives, as a TUI that rejoined it does', async () => {
    const { child, pidFile, home, port, close } = await daemonWithPidFile('idle-claim', '--watch-parent', String(gonePid()), '--exit-when-idle');
    try {
      await listening(pidFile);
      writeFileSync(join(home, '.ordewell', `server-${port}.tui`), String(process.pid));

      await new Promise((resolveTick) => setTimeout(resolveTick, IDLE_POLL_MS * 3));

      expect(exited(child)).toBe(false);
    } finally {
      close();
    }
  }, patient(40_000));
});
