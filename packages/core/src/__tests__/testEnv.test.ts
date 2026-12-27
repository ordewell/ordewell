import { createServer, type AddressInfo, type Server } from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import { clearHostOrdewell, unusedPort } from '../testEnv';

describe('the environment a test starts with', () => {
  it('has nothing of a daemon it was launched from', () => {
    // What a task's shell inherited here, the live relay among it, and settings another daemon may run with.
    const env: NodeJS.ProcessEnv = {
      ORDEWELL_RELAY_URL: 'wss://relay.example', ORDEWELL_APPROVAL_ALLOW: 'git status', ORDEWELL_MAX_PARALLEL: '12', ORDEWELL_PLANNER_EFFORT: 'high',
      ORDEWELL_RUNNER: 'claude-code', ORDEWELL_SETTINGS_PATH: '/home/me/.ordewell/settings.json', ORDEWELL_PORT: '3742', ORDEWELL_ADDED_LATER: '1',
      PATH: '/usr/bin', HOME: '/home/me',
    };

    clearHostOrdewell(env);

    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/home/me' });
  });

  it('keeps what a test run is told on purpose, or a test that must not skip would', () => {
    const told = {
      ORDEWELL_REQUIRE_TOOLS: 'rg zsh', ORDEWELL_REQUIRE_SANDBOX: '1', ORDEWELL_REQUIRE_RELAY: '1', ORDEWELL_REQUIRE_DOCKER: '1',
      ORDEWELL_E2E_CODEX_IMAGE: 'image', ORDEWELL_LIVE_AGENTS: 'codex', ORDEWELL_LIVE_MODEL: 'm', ORDEWELL_TEST_WORKSPACE: '/tmp/w', ORDEWELL_WRITE_NOISE_VECTORS: '1',
    };
    const env: NodeJS.ProcessEnv = { ...told };

    clearHostOrdewell(env);

    expect(env).toEqual(told);
  });

  it('is cleared by the setup every package shares, before this file ran', () => {
    const env = { ...process.env };
    clearHostOrdewell(env);

    // Only what that setup sets itself is left to clear.
    expect(Object.keys(process.env).filter((name) => !(name in env)).sort()).toEqual(['ORDEWELL_LANG', 'ORDEWELL_NO_MODELS_DEV', 'ORDEWELL_NO_VERSION_CHECK']);
  });
});

describe('a port for a test', () => {
  const servers: Server[] = [];
  afterEach(async () => { await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done)))); });
  const listen = async (port: number, host = '127.0.0.1') => {
    const server = createServer();
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
    servers.push(server);
    return (server.address() as AddressInfo).port;
  };

  it('is one the system gives nobody else, and never the same twice', async () => {
    const ports = await Promise.all(Array.from({ length: 5 }, () => unusedPort()));

    expect(new Set(ports).size).toBe(5);
    for (const port of ports) {
      // Linux's ephemeral ports start at 32768, macOS's and Windows's at 49152.
      expect(port).toBeLessThan(32_768);
      expect(await listen(port)).toBe(port);
    }
  });

  it.each(['127.0.0.1', '0.0.0.0'])('is passed over while something listens on it at %s', async (host) => {
    const next = await unusedPort() + 1;
    // One this host already listens on proves it as well.
    await listen(next, host).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EADDRINUSE') throw error; });

    expect(await unusedPort()).not.toBe(next);
  });
});
