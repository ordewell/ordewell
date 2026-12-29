import { vi } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import type { Duplex } from 'stream';
import { mkdtempSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { GeminiService, ModelResolver, OpenAiService, mintDaemonToken, type ConversationRequest, type ConversationTurn, type IConfig, type IRunner } from '@ordewell/core';
import { FakeRunnerSession, homeEnv, setEnv } from '@ordewell/core/testing';
import { attachWsHandler, createApp } from '../../../../web/server/app';
import { createRequestListener } from '../../../../web/server/nodeAdapter';
import { OrchestratorPool } from '../../../../web/server/pool/orchestratorPool';

/**
 * The real daemon, `OrchestratorPool`, its routes and its sockets, on a port:
 * what the Desktop app's main process talks to. Only what sits outside the
 * daemon is faked: the planner's vendor transport, which holds no turn, and
 * the runner.
 */

function inertResolver(): ModelResolver {
  const registry = { getManifest: () => undefined } as unknown as ConstructorParameters<typeof ModelResolver>[0];
  const keyless = { getProviderApiKey: () => '', getProviderBaseUrl: () => '', setProviderModelLists: () => {}, openaiCompatibleBaseUrl: '' } as unknown as IConfig;
  return new ModelResolver(registry, keyless);
}

function holdingRunner(): IRunner {
  return { activeCount: 0, spawn: vi.fn(async () => new FakeRunnerSession()), stop: vi.fn(), stopAll: vi.fn() };
}

/** `looking`: no planner is chosen, and a first message waits while the daemon looks for an installed one. `home`: another daemon's, whose saved sessions this one then opens as its own. */
export async function liveDaemon({ looking, home }: { looking?: () => Promise<void>; home?: string } = {}) {
  const dir = home ?? mkdtempSync(join(tmpdir(), 'ordewell-desktop-live-'));
  const workspace = join(dir, 'ws');
  mkdirSync(join(workspace, '.git'), { recursive: true });
  const restoreEnv = setEnv({
    ...homeEnv(dir),
    ORDEWELL_SETTINGS_PATH: join(dir, 'settings.json'),
    AI_PROVIDER: looking ? undefined : 'openrouter',
    ORCHESTRATOR_MODEL: looking ? undefined : 'openrouter/auto',
    OPENROUTER_API_KEY: looking ? undefined : 'sk-or-test',
    ORDEWELL_ENABLED_RUNNERS: 'claude-code',
    ORDEWELL_PLANNER_EFFORT: undefined,
    ORDEWELL_AUTONOMOUS_MODE: 'true',
  });
  const open = (_req: ConversationRequest) => new Promise<ConversationTurn>(() => undefined);
  vi.spyOn(OpenAiService.prototype, 'startConversation').mockImplementation(open);
  vi.spyOn(GeminiService.prototype, 'startConversation').mockImplementation(open);

  const pool = new OrchestratorPool({
    accountLimitCollectors: () => [],
    modelResolver: inertResolver(),
    runner: holdingRunner(),
    runnerInstallation: {
      filterInstalled: async (runners) => runners.filter((id) => id === 'claude-code'),
      plannerUsability: async (id) => { await looking?.(); return { usable: id === 'claude-code' }; },
      runnerUsability: async (id) => ({ usable: id === 'claude-code' }),
    },
    codexSandbox: { ensure: async () => {}, refresh: async () => {} },
  });
  if (looking) void pool.detectInstalledPlanner();
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const { token, file } = mintDaemonToken(port);
  const admission = { port, token, tokenFile: file };
  const listener = createRequestListener(createApp(pool, admission), admission);
  // A request broken off half sent rejects, which the daemon's process logs and goes on.
  server.on('request', (req, res) => { listener(req, res).catch(() => undefined); });
  attachWsHandler(server, pool, admission);
  const sockets = new Set<Duplex>();
  server.on('upgrade', (_request, socket: Duplex) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  return {
    home: dir,
    workspace,
    port,
    pool,
    async close(): Promise<void> {
      pool.destroyAll();
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      restoreEnv();
      if (home === undefined) rmSync(dir, { recursive: true, force: true });
      vi.restoreAllMocks();
    },
  };
}

export type LiveDaemon = Awaited<ReturnType<typeof liveDaemon>>;
