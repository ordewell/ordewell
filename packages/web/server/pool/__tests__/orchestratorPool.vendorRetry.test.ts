import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ModelResolver } from '@ordewell/core';
import { OrchestratorPool } from '../orchestratorPool';

/*
 * The Retry beside "Couldn't load models for OpenRouter" reads the catalog
 * with `refresh`: on main at 639095447 that forgets only the runners' lists,
 * so a vendor whose list failed once keeps failing until the daemon restarts.
 */

const OPENROUTER = 'https://openrouter.ai/api/v1';

describe('OrchestratorPool.getProviderModels after a vendor\'s listing failed', () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  const watched = ['ORDEWELL_SETTINGS_PATH', 'OPENROUTER_API_KEY'];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-pool-vendor-retry-'));
    for (const key of watched) saved[key] = process.env[key];
    process.env.ORDEWELL_SETTINGS_PATH = path.join(dir, 'settings.json');
    process.env.OPENROUTER_API_KEY = 'sk-or-test';
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('asks that vendor again on the user\'s Retry (refresh), and drops its error once it lists', async () => {
    let calls = 0;
    // Down for the whole first listing, each of its retries included; back by the Retry.
    let down = true;
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (!url.startsWith(OPENROUTER)) return new Response('not found', { status: 404 });
      calls++;
      if (down) throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND openrouter.ai'), { code: 'ENOTFOUND' }) });
      return new Response(JSON.stringify({ data: [{ id: 'deepseek/deepseek-chat', name: 'DeepSeek Chat' }] }), { status: 200 });
    }) as typeof fetch;
    const resolver = new ModelResolver(
      { getManifest: () => undefined, list: () => [] } as never,
      {
        getProviderApiKey: (p: string) => (p === 'openrouter' ? 'sk-or-test' : ''),
        getProviderBaseUrl: (p: string) => (p === 'openrouter' ? OPENROUTER : ''),
        openaiCompatibleBaseUrl: '',
        setProviderModelLists: () => {},
      } as never,
      { fetchImpl, listingPolicy: { backoffMs: 0 } },
    );
    vi.spyOn(resolver, 'modelsForRunners').mockResolvedValue({});
    const pool = new OrchestratorPool({ modelResolver: resolver, codexSandbox: { ensure: async () => undefined, refresh: async () => undefined } as never });

    const first = await pool.getProviderModels(undefined, { withinMs: 5_000 });
    expect(first.providerErrors.openrouter).toBeDefined();
    expect(first.providers).toContain('openrouter');

    down = false;
    const asked = calls;
    const retried = await pool.getProviderModels(undefined, { refresh: true, withinMs: 5_000 });

    expect(calls).toBe(asked + 1);
    expect(retried.providerErrors.openrouter).toBeUndefined();
    expect(retried.orchestratorModels.map((o) => o.id)).toContain('deepseek/deepseek-chat');
    pool.destroyAll();
  });
});
