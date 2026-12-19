import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LISTING_POLICY, ModelCatalog } from '../ModelCatalog';
import { ModelResolver } from '../ModelResolver';
import { ListingError } from '../providerListing';
import { PlannerChangeApplier } from '../PlannerChangeApplier';
import { InMemoryPlannerChoiceStore } from '../inMemoryPlannerChoice';
import type { RunnerRegistry } from '../../plugins/RunnerRegistry';
import type { IConfig } from '../../interfaces/IConfig';

/*
 * How a vendor's model list behaves when it cannot be loaded: the owner's
 * Desktop showed "Couldn't load models for OpenRouter (fetch failed)" after a
 * reboot, when the daemon asked before Wi-Fi was up. Each test pins one part
 * of what should happen instead; all fail on main at 639095447.
 */

const cacheHome = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../utils/globalDataDir', () => ({ globalDataDir: () => cacheHome.dir }));

const OPENROUTER = 'https://openrouter.ai/api/v1';
const MODELS = { data: [{ id: 'deepseek/deepseek-chat', name: 'DeepSeek Chat' }, { id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5' }] };

/** undici's own shape for a request that never reached the server: the code is on `cause`. */
function fetchFailed(code: string, message: string): TypeError {
  return new TypeError('fetch failed', { cause: Object.assign(new Error(message), { code }) });
}

function openrouterConfig(): IConfig {
  return {
    getProviderApiKey: (p: unknown) => (p === 'openrouter' ? 'sk-or-test' : ''),
    getProviderBaseUrl: (p: unknown) => (p === 'openrouter' ? OPENROUTER : ''),
    openaiCompatibleBaseUrl: '',
    setProviderModelLists: () => {},
  } as unknown as IConfig;
}

const noRunners = { getManifest: () => undefined, list: () => [] } as unknown as RunnerRegistry;

/**
 * A fetch that fails at the network level for the first `failures` listings,
 * each of its retries included, then serves the list. A listing makes up to
 * `LISTING_POLICY.attempts` requests, so a listing is counted by its first.
 */
function flakyFetch(failures: number): typeof fetch & { calls: () => number; listings: () => number } {
  let calls = 0;
  let listings = 0;
  let down = 0;
  const impl = (async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(OPENROUTER)) return new Response('not found', { status: 404 });
    calls++;
    if (down === 0) listings++;
    if (listings <= failures) {
      down = (down + 1) % LISTING_POLICY.attempts;
      throw fetchFailed('ENOTFOUND', 'getaddrinfo ENOTFOUND openrouter.ai');
    }
    return new Response(JSON.stringify(MODELS), { status: 200 });
  }) as typeof fetch & { calls: () => number; listings: () => number };
  impl.calls = () => calls;
  impl.listings = () => listings;
  return impl;
}

/** No waits between a listing's retries, so the tests run at once. */
const quick = { listingPolicy: { backoffMs: 0 } };

const openrouterIds = (resolver: ModelResolver) => resolver.getCachedPickerOptions().filter((o) => o.apiProvider === 'openrouter').map((o) => o.id);

beforeEach(() => {
  cacheHome.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-listing-resilience-'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fs.rmSync(cacheHome.dir, { recursive: true, force: true });
});

describe('a listing that fails at the network level', () => {
  it('names the cause undici gives (ENOTFOUND), not only "fetch failed"', async () => {
    const fetchImpl = (async () => { throw fetchFailed('ENOTFOUND', 'getaddrinfo ENOTFOUND openrouter.ai'); }) as typeof fetch;

    const failure = await ModelCatalog.list('openrouter', { apiKey: 'sk-or-test', baseUrl: OPENROUTER, fetchImpl, policy: { backoffMs: 0 } }).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(ListingError);
    expect((failure as ListingError).failure).toBe('network');
    expect((failure as ListingError).message).toMatch(/ENOTFOUND/);
  });

  it('names a certificate failure by its code too', async () => {
    const fetchImpl = (async () => { throw fetchFailed('UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'unable to get local issuer certificate'); }) as typeof fetch;

    const failure = await ModelCatalog.list('openrouter', { apiKey: 'sk-or-test', baseUrl: OPENROUTER, fetchImpl, policy: { backoffMs: 0 } }).catch((err: unknown) => err);

    expect((failure as Error).message).toMatch(/UNABLE_TO_GET_ISSUER_CERT_LOCALLY|certificate/);
  });

  it('carries an abort signal, so a connection that never answers is given up rather than held for good', async () => {
    let init: RequestInit | undefined;
    const fetchImpl = (async (_input: Parameters<typeof fetch>[0], given?: RequestInit) => {
      init = given;
      return new Response(JSON.stringify(MODELS), { status: 200 });
    }) as typeof fetch;

    await ModelCatalog.list('openrouter', { apiKey: 'sk-or-test', baseUrl: OPENROUTER, fetchImpl });

    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('the last list held when a listing fails', () => {
  it('is answered from disk, however old, when the network fails: a daemon started before Wi-Fi is up still lists OpenRouter', async () => {
    // A list fetched two hours ago, by a daemon before the reboot: past its hour.
    vi.stubGlobal('fetch', flakyFetch(0));
    await ModelCatalog.list('openrouter', { apiKey: 'sk-or-test', baseUrl: OPENROUTER });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
    vi.stubGlobal('fetch', flakyFetch(Infinity));

    const resolver = new ModelResolver(noRunners, openrouterConfig(), quick);
    await resolver.pickerOptions();

    expect(openrouterIds(resolver)).toEqual(expect.arrayContaining(['deepseek/deepseek-chat', 'anthropic/claude-sonnet-4.5']));
  });
});

describe('a vendor whose listing failed', () => {
  it('is asked again on the user\'s Retry, which the daemon and VS Code both make as refreshRunnerModels() then refresh()', async () => {
    const fetchImpl = flakyFetch(1);
    const resolver = new ModelResolver(noRunners, openrouterConfig(), { fetchImpl, ...quick });
    await resolver.refresh();
    expect(resolver.getDiscoveryErrors().openrouter).toBeDefined();

    // orchestratorPool.getProviderModels({ refresh: true }) and VS Code's ModelDiscovery.refresh().
    resolver.refreshRunnerModels();
    await resolver.refresh();

    expect(fetchImpl.listings()).toBe(2);
    expect(openrouterIds(resolver)).toContain('deepseek/deepseek-chat');
    expect(resolver.getDiscoveryErrors().openrouter).toBeUndefined();
  });

  it('is asked again on its own a few minutes later, with no click: a read after that finds the list', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const fetchImpl = flakyFetch(1);
    const resolver = new ModelResolver(noRunners, openrouterConfig(), { fetchImpl, ...quick });
    await resolver.pickerOptions();
    expect(resolver.getDiscoveryErrors().openrouter).toBeDefined();

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await resolver.pickerOptions();

    expect(fetchImpl.listings()).toBeGreaterThanOrEqual(2);
    expect(openrouterIds(resolver)).toContain('deepseek/deepseek-chat');
    expect(resolver.getDiscoveryErrors().openrouter).toBeUndefined();
  });

  it('loses its warning once a later listing succeeds, as one re-asked after another vendor\'s key change is', async () => {
    const fetchImpl = flakyFetch(1);
    const resolver = new ModelResolver(noRunners, openrouterConfig(), { fetchImpl, ...quick });
    await resolver.pickerOptions();
    expect(resolver.getDiscoveryErrors().openrouter).toBeDefined();

    // Another vendor's key changed: the load runs again and asks every vendor not held, OpenRouter among them.
    resolver.invalidate({ vendors: ['google'] });
    await resolver.pickerOptions();

    expect(fetchImpl.listings()).toBe(2);
    expect(openrouterIds(resolver)).toContain('deepseek/deepseek-chat');
    expect(resolver.getDiscoveryErrors().openrouter).toBeUndefined();
  });
});

describe('the saved planner model while no list is available at all', () => {
  const down = (async () => { throw fetchFailed('ENOTFOUND', 'getaddrinfo ENOTFOUND openrouter.ai'); }) as typeof fetch;

  it('is restored by a switch to the vendor, and a pick of it is saved, with the vendor\'s list failed', async () => {
    const resolver = new ModelResolver(noRunners, openrouterConfig(), { fetchImpl: down, ...quick });
    await resolver.pickerOptions();
    expect(openrouterIds(resolver)).toEqual([]);
    const store = new InMemoryPlannerChoiceStore({ provider: 'codex', model: 'gpt-5-codex', effort: '' });
    store.memory.remember('openrouter', 'deepseek/deepseek-chat');

    const switched = await new PlannerChangeApplier().apply({ provider: 'openrouter' }, { store, catalogs: resolver });
    expect(switched.next).toEqual({ provider: 'openrouter', model: 'deepseek/deepseek-chat', effort: '' });

    await new PlannerChangeApplier().apply({ model: 'deepseek/deepseek-chat' }, { store, catalogs: resolver });
    expect(store.current()).toMatchObject({ provider: 'openrouter', model: 'deepseek/deepseek-chat' });
    resolver.dispose();
  });
});

