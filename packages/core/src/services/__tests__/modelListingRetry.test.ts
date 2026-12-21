import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ModelCatalog } from '../ModelCatalog';
import { LISTING_RETRY_BASE_MS, LISTING_RETRY_CAP_MS, ModelResolver } from '../ModelResolver';
import { ListingError } from '../providerListing';
import type { RunnerRegistry } from '../../plugins/RunnerRegistry';
import type { IConfig } from '../../interfaces/IConfig';

/*
 * How one vendor listing meets a network that is down, slow or busy, and what
 * it says when it gives up (ADR-0040, 2026-12-19): retried with backoff on a
 * transient cause, never on a refused key, within a deadline, and answered
 * from the last list on disk while the vendor cannot be had.
 */

const cacheHome = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../utils/globalDataDir', () => ({ globalDataDir: () => cacheHome.dir }));

const OPENROUTER = 'https://openrouter.ai/api/v1';
const KEY = 'sk-or-unit-test-key';
const MODELS = { data: [{ id: 'deepseek/deepseek-chat', name: 'DeepSeek Chat' }] };

const listed = () => new Response(JSON.stringify(MODELS), { status: 200 });
const refused = (code: string) => new TypeError('fetch failed', { cause: Object.assign(new Error(`connect ${code} 127.0.0.1:443`), { code }) });

/** A fetch answering each request with the next of `answers` (the last one repeats), counting requests. */
function scripted(...answers: Array<() => Response | Promise<Response>>): typeof fetch & { calls: number } {
  const impl = (async () => {
    const answer = answers[Math.min(impl.calls, answers.length - 1)]!;
    impl.calls++;
    return answer();
  }) as unknown as typeof fetch & { calls: number };
  impl.calls = 0;
  return impl;
}

const fail = (err: unknown) => () => { throw err; };
const status = (code: number, text: string, body = '', headers: Record<string, string> = {}) => () => new Response(body, { status: code, statusText: text, headers });

async function failureOf(promise: Promise<unknown>): Promise<ListingError> {
  const err = await promise.then(() => undefined, (e: unknown) => e);
  expect(err).toBeInstanceOf(ListingError);
  return err as ListingError;
}

const quick = { backoffMs: 0 };

beforeEach(() => {
  cacheHome.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-listing-retry-'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fs.rmSync(cacheHome.dir, { recursive: true, force: true });
});

describe('a listing that fails for a moment', () => {
  it('is asked again after a refused connection, and the list it then gets is the answer', async () => {
    const fetchImpl = scripted(fail(refused('ECONNREFUSED')), fail(refused('ECONNREFUSED')), listed);

    const models = await ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER, fetchImpl, policy: quick });

    expect(fetchImpl.calls).toBe(3);
    expect(models.map((m) => m.id)).toEqual(['deepseek/deepseek-chat']);
  });

  it('gives up after three requests in all, naming the host and the code in plain words', async () => {
    const fetchImpl = scripted(fail(refused('ECONNREFUSED')));

    const failure = await failureOf(ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER, fetchImpl, policy: quick }));

    expect(fetchImpl.calls).toBe(3);
    expect(failure.message).toBe('could not reach openrouter.ai (ECONNREFUSED: the connection was refused)');
    expect(failure.message).not.toMatch(/Check the API key/);
  });

  it('waits longer before each retry: 500 ms, then 1 s', async () => {
    vi.useFakeTimers();
    const fetchImpl = scripted(fail(refused('ENOTFOUND')), fail(refused('ENOTFOUND')), listed);
    const listing = ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER, fetchImpl });

    await vi.advanceTimersByTimeAsync(499);
    expect(fetchImpl.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl.calls).toBe(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchImpl.calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl.calls).toBe(3);
    await expect(listing).resolves.toHaveLength(1);
  });

  it('honours Retry-After on a 429, and says it was rate limited when that does not help', async () => {
    vi.useFakeTimers();
    const fetchImpl = scripted(status(429, 'Too Many Requests', JSON.stringify({ error: { message: 'Slow down' } }), { 'Retry-After': '2' }));
    const failure = failureOf(ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER, fetchImpl }));

    await vi.advanceTimersByTimeAsync(1_999);
    expect(fetchImpl.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl.calls).toBe(2);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(fetchImpl.calls).toBe(3);
    expect((await failure).message).toBe('rate limited (HTTP 429 Too Many Requests: Slow down)');
  });

  it('does not wait out a Retry-After longer than the picker can: it fails at once', async () => {
    const fetchImpl = scripted(status(429, 'Too Many Requests', '', { 'Retry-After': '3600' }));

    const failure = await failureOf(ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER, fetchImpl }));

    expect(fetchImpl.calls).toBe(1);
    expect(failure.retryAfterMs).toBe(3_600_000);
  });

  it('asks again on a 5xx, and words the vendor\'s own error without blaming the key', async () => {
    const fetchImpl = scripted(status(502, 'Bad Gateway', JSON.stringify({ error: { message: 'upstream down' } })));

    const failure = await failureOf(ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER, fetchImpl, policy: quick }));

    expect(fetchImpl.calls).toBe(3);
    expect(failure.message).toBe('the provider answered HTTP 502 Bad Gateway: upstream down');
  });
});

describe('a listing that cannot succeed by asking again', () => {
  it.each([[401, 'Unauthorized'], [403, 'Forbidden']])('is never asked again on %i, and says the key was rejected, with the advice to check it', async (code, text) => {
    const fetchImpl = scripted(status(code, text));

    const failure = await failureOf(ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER, fetchImpl, policy: quick }));

    expect(fetchImpl.calls).toBe(1);
    expect(failure.message).toBe(`the key was rejected (HTTP ${code} ${text}). Check the API key / base URL`);
  });

  it('says a 404 is the endpoint, with the advice to check it', async () => {
    const failure = await failureOf(ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER, fetchImpl: scripted(status(404, 'Not Found')), policy: quick }));

    expect(failure.message).toBe('no model list at this base URL (HTTP 404 Not Found). Check the API key / base URL');
  });

  it('says a base URL that is no URL is malformed, asking nothing', async () => {
    const failure = await failureOf(ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: 'openrouter dot ai', policy: quick }));

    expect(failure.message).toBe('the base URL is not a valid URL. Check the API key / base URL');
  });

  it('is not asked again on an untrusted certificate, which a moment will not fix', async () => {
    const fetchImpl = scripted(fail(refused('SELF_SIGNED_CERT_IN_CHAIN')));

    const failure = await failureOf(ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER, fetchImpl, policy: quick }));

    expect(fetchImpl.calls).toBe(1);
    expect(failure.message).toMatch(/^could not reach openrouter\.ai \(SELF_SIGNED_CERT_IN_CHAIN: .*NODE_EXTRA_CA_CERTS\)$/);
  });
});

describe('a connection that never answers', () => {
  it('is given up on after the request timeout, and said to have timed out', async () => {
    vi.useFakeTimers();
    const hung = (async (_url: unknown, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    })) as typeof fetch;
    const failure = failureOf(ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER, fetchImpl: hung, policy: { attempts: 1 } }));

    await vi.advanceTimersByTimeAsync(10_000);

    expect((await failure).message).toBe('timed out after 10 s waiting for openrouter.ai');
  });

  it('holds the whole listing, retries included, within its 15 s deadline', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const hung = (async (_url: unknown, init?: RequestInit) => new Promise<Response>((_, reject) => {
      calls++;
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    })) as typeof fetch;
    let settled = false;
    const failure = failureOf(ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER, fetchImpl: hung })).finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(15_000);

    expect(settled).toBe(true);
    expect(calls).toBe(2);
    expect((await failure).code).toBe('TIMEOUT');
  });
});

describe('the last list held on disk', () => {
  const cacheFiles = () => fs.readdirSync(cacheHome.dir).filter((name) => name.endsWith('.json'));

  it('is written readable by its owner alone, named by a fingerprint of the key, never the key', async () => {
    vi.stubGlobal('fetch', scripted(listed));

    await ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER });

    const [file] = cacheFiles();
    expect(file).toMatch(/^model-listing-openrouter-[0-9a-f]{32}\.json$/);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(cacheHome.dir, file!)).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(cacheHome.dir, file!), 'utf8')).not.toContain(KEY);
  });

  it('is offered, with when it was loaded and why the vendor was not asked, while the network is down', async () => {
    vi.stubGlobal('fetch', scripted(listed));
    await ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER });
    const loadedAt = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(loadedAt + 3 * 60 * 60 * 1000);
    vi.stubGlobal('fetch', scripted(fail(refused('ENOTFOUND'))));

    const listing = await ModelCatalog.listing('openrouter', { apiKey: KEY, baseUrl: OPENROUTER, policy: quick });

    expect(listing.models.map((m) => m.id)).toEqual(['deepseek/deepseek-chat']);
    expect(Math.abs(listing.loadedAt - loadedAt)).toBeLessThan(5_000);
    expect(listing.stale?.message).toMatch(/ENOTFOUND/);
  });

  it('is not offered once the key is refused: the old list is no longer this account\'s', async () => {
    vi.stubGlobal('fetch', scripted(listed));
    await ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
    vi.stubGlobal('fetch', scripted(status(401, 'Unauthorized')));

    await expect(ModelCatalog.listing('openrouter', { apiKey: KEY, baseUrl: OPENROUTER, policy: quick })).rejects.toThrow(/key was rejected/);
  });

  it('is never another key\'s', async () => {
    vi.stubGlobal('fetch', scripted(listed));
    await ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER });
    vi.stubGlobal('fetch', scripted(fail(refused('ENOTFOUND'))));

    await expect(ModelCatalog.listing('openrouter', { apiKey: 'sk-or-another-key', baseUrl: OPENROUTER, policy: quick })).rejects.toThrow(/ENOTFOUND/);
  });
});

describe('the resolver while a vendor stays failed', () => {
  const config = {
    getProviderApiKey: (p: unknown) => (p === 'openrouter' ? KEY : ''),
    getProviderBaseUrl: (p: unknown) => (p === 'openrouter' ? OPENROUTER : ''),
    openaiCompatibleBaseUrl: '',
    setProviderModelLists: () => {},
  } as unknown as IConfig;
  const noRunners = { getManifest: () => undefined, list: () => [] } as unknown as RunnerRegistry;

  it('asks again on its own at 30 s, then doubling, never more than 5 min apart, and tells its listener', async () => {
    vi.useFakeTimers();
    const fetchImpl = scripted(fail(refused('ENOTFOUND')));
    const warned: string[] = [];
    const resolver = new ModelResolver(noRunners, config, { fetchImpl, listingPolicy: { ...quick, attempts: 1 }, warn: (m) => warned.push(m) });
    let told = 0;
    resolver.onVendorRetry(() => { told++; });
    await resolver.pickerOptions();
    expect(fetchImpl.calls).toBe(1);
    expect(warned).toEqual(['[models] OpenRouter\'s model list did not load: could not reach openrouter.ai (ENOTFOUND: the name did not resolve: offline, or DNS not ready)']);

    const at: number[] = [];
    let elapsed = 0;
    while (at.length < 6) {
      await vi.advanceTimersByTimeAsync(1_000);
      elapsed += 1_000;
      if (fetchImpl.calls > at.length + 1) at.push(elapsed);
    }

    const gaps = at.map((t, i) => t - (at[i - 1] ?? 0));
    expect(gaps).toEqual([LISTING_RETRY_BASE_MS, 60_000, 120_000, 240_000, LISTING_RETRY_CAP_MS, LISTING_RETRY_CAP_MS]);
    expect(told).toBe(6);
    resolver.dispose();
  });

  it('offers the last list on disk while failing, and says since when', async () => {
    vi.stubGlobal('fetch', scripted(listed));
    await ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER });
    const loadedAt = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(loadedAt + 2 * 60 * 60 * 1000);
    vi.stubGlobal('fetch', scripted(fail(refused('ECONNREFUSED'))));
    const resolver = new ModelResolver(noRunners, config, { listingPolicy: quick });

    const options = await resolver.pickerOptions();

    expect(options.map((o) => o.id)).toContain('deepseek/deepseek-chat');
    expect(resolver.getDiscoveryErrors().openrouter).toMatch(/ECONNREFUSED/);
    expect(Math.abs(resolver.getStaleListings().openrouter! - loadedAt)).toBeLessThan(5_000);
    resolver.dispose();
  });

  it('does not ask a failed vendor again for every read in a burst, only once 10 s have passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const fetchImpl = scripted(fail(refused('ENOTFOUND')));
    const resolver = new ModelResolver(noRunners, config, { fetchImpl, listingPolicy: { ...quick, attempts: 1 } });
    await resolver.pickerOptions();
    await resolver.pickerOptions();
    expect(fetchImpl.calls).toBe(1);

    vi.setSystemTime(Date.now() + 10_000);
    await resolver.pickerOptions();

    expect(fetchImpl.calls).toBe(2);
    resolver.dispose();
  });
});

/*
 * What the review of this branch (#310, round 1) reproduced: a stale list kept
 * after a refused key, a connection dropped mid-answer read as a bad body, a
 * full refresh that deleted the list it should fall back to, and a wrong
 * OpenRouter key that listed the public catalog without complaint.
 */
describe('the review\'s round 1 probes', () => {
  const config = {
    getProviderApiKey: (p: unknown) => (p === 'openrouter' ? KEY : ''),
    getProviderBaseUrl: (p: unknown) => (p === 'openrouter' ? OPENROUTER : ''),
    openaiCompatibleBaseUrl: '',
    setProviderModelLists: () => {},
  } as unknown as IConfig;
  const noRunners = { getManifest: () => undefined, list: () => [] } as unknown as RunnerRegistry;
  const openrouterIds = (resolver: ModelResolver) => resolver.getCachedPickerOptions().filter((o) => o.apiProvider === 'openrouter').map((o) => o.id);

  /** A resolver offering the list on disk, three hours old, while the network is down. */
  async function offeringStale(): Promise<ModelResolver> {
    vi.stubGlobal('fetch', scripted(listed));
    await ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 3 * 60 * 60 * 1000);
    vi.stubGlobal('fetch', scripted(fail(refused('ENOTFOUND'))));
    const resolver = new ModelResolver(noRunners, config, { listingPolicy: quick });
    await resolver.pickerOptions();
    expect(openrouterIds(resolver)).toEqual(['deepseek/deepseek-chat']);
    expect(resolver.getStaleListings().openrouter).toBeDefined();
    return resolver;
  }

  it('drops the stale list once the key is refused after a network failure (F1)', async () => {
    const resolver = await offeringStale();
    vi.stubGlobal('fetch', scripted(status(401, 'Unauthorized', JSON.stringify({ error: { message: 'User not found.' } }))));

    resolver.refreshRunnerModels();
    await resolver.pickerOptions();

    expect(resolver.getDiscoveryErrors().openrouter).toMatch(/key was rejected/);
    expect(openrouterIds(resolver)).toEqual([]);
    expect(resolver.getStaleListings()).toEqual({});
    resolver.dispose();
  });

  it('asks again when the connection drops mid-answer, and says the connection closed (F2)', async () => {
    // undici's shape for a socket that closed while the body was read.
    const terminated = new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
    const dropped = () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"data":[{"'));
        controller.error(terminated);
      },
    }), { status: 200 });
    const fetchImpl = scripted(dropped);

    const failure = await failureOf(ModelCatalog.listing('openrouter', { apiKey: KEY, baseUrl: OPENROUTER, fetchImpl, policy: quick }));

    expect(fetchImpl.calls).toBe(3);
    expect(failure.failure).toBe('network');
    expect(failure.transient).toBe(true);
    expect(failure.message).toMatch(/UND_ERR_SOCKET: the connection closed/);
    expect(failure.message).not.toMatch(/invalid response body/);

    const recovers = scripted(dropped, listed);
    const models = await ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER, fetchImpl: recovers, policy: quick });
    expect(recovers.calls).toBe(2);
    expect(models.map((m) => m.id)).toEqual(['deepseek/deepseek-chat']);
  });

  it('still calls a body that is no JSON a bad answer, not asked again', async () => {
    const fetchImpl = scripted(() => new Response('<html>gateway</html>', { status: 200 }));

    const failure = await failureOf(ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER, fetchImpl, policy: quick }));

    expect(fetchImpl.calls).toBe(1);
    expect(failure.failure).toBe('shape');
  });

  it('keeps the list on disk through a full refresh while offline (F3)', async () => {
    const resolver = await offeringStale();

    resolver.invalidate();
    await resolver.pickerOptions();

    expect(openrouterIds(resolver)).toEqual(['deepseek/deepseek-chat']);
    expect(resolver.getStaleListings().openrouter).toBeDefined();
    resolver.dispose();
  });

  it('still asks the vendor again on a full refresh, rather than serving the hour\'s cache', async () => {
    vi.stubGlobal('fetch', scripted(listed));
    const resolver = new ModelResolver(noRunners, config, { listingPolicy: quick });
    await resolver.pickerOptions();
    const fetchImpl = scripted(listed);
    vi.stubGlobal('fetch', fetchImpl);

    resolver.invalidate();
    await resolver.pickerOptions();

    expect(fetchImpl.calls).toBe(1);
    resolver.dispose();
  });

  it('lists OpenRouter from an endpoint that checks the key, so a wrong key is said to be rejected (F4)', async () => {
    const asked: string[] = [];
    // OpenRouter's public /models answers any key; /models/user refuses one it does not know.
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      asked.push(url);
      return url.endsWith('/models') ? listed() : new Response(JSON.stringify({ error: { message: 'Unauthorized', code: 401 } }), { status: 401, statusText: 'Unauthorized' });
    }) as typeof fetch;

    const failure = await failureOf(ModelCatalog.list('openrouter', { apiKey: 'sk-or-v1-wrong', baseUrl: OPENROUTER, fetchImpl, policy: quick }));

    expect(failure.message).toMatch(/^the key was rejected \(HTTP 401 Unauthorized: Unauthorized\)\. Check the API key/);
    expect(asked).toEqual([`${OPENROUTER}/models/user`]);
  });
});

/*
 * What the review of this branch (#310, round 2) reproduced: a refused key's
 * list, dropped from memory, came back from its file on disk at the next
 * network failure, and the warning then named the network, not the key.
 */
describe('the review\'s round 2 probe', () => {
  const config = {
    getProviderApiKey: (p: unknown) => (p === 'openrouter' ? KEY : ''),
    getProviderBaseUrl: (p: unknown) => (p === 'openrouter' ? OPENROUTER : ''),
    openaiCompatibleBaseUrl: '',
    setProviderModelLists: () => {},
  } as unknown as IConfig;
  const noRunners = { getManifest: () => undefined, list: () => [] } as unknown as RunnerRegistry;
  const openrouterIds = (resolver: ModelResolver) => resolver.getCachedPickerOptions().filter((o) => o.apiProvider === 'openrouter').map((o) => o.id);

  it('does not offer a refused key\'s list from disk at a later network failure (F1)', async () => {
    vi.stubGlobal('fetch', scripted(listed));
    await ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 3 * 60 * 60 * 1000);
    vi.stubGlobal('fetch', scripted(status(401, 'Unauthorized')));
    await expect(ModelCatalog.listing('openrouter', { apiKey: KEY, baseUrl: OPENROUTER, policy: quick })).rejects.toThrow(/key was rejected/);
    vi.stubGlobal('fetch', scripted(fail(refused('ENOTFOUND'))));

    await expect(ModelCatalog.listing('openrouter', { apiKey: KEY, baseUrl: OPENROUTER, policy: quick })).rejects.toThrow(/ENOTFOUND/);
    expect(ModelCatalog.held('openrouter', OPENROUTER, KEY)).toBeNull();
  });

  it('keeps the resolver from offering it again after 401 then a network failure (F1)', async () => {
    vi.stubGlobal('fetch', scripted(listed));
    await ModelCatalog.list('openrouter', { apiKey: KEY, baseUrl: OPENROUTER });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 3 * 60 * 60 * 1000);
    vi.stubGlobal('fetch', scripted(fail(refused('ENOTFOUND'))));
    const resolver = new ModelResolver(noRunners, config, { listingPolicy: quick });
    await resolver.pickerOptions();
    expect(openrouterIds(resolver)).toEqual(['deepseek/deepseek-chat']);

    vi.stubGlobal('fetch', scripted(status(401, 'Unauthorized')));
    resolver.refreshRunnerModels();
    await resolver.pickerOptions();
    expect(resolver.getDiscoveryErrors().openrouter).toMatch(/key was rejected/);

    vi.stubGlobal('fetch', scripted(fail(refused('ENOTFOUND'))));
    resolver.refreshRunnerModels();
    await resolver.pickerOptions();

    expect(openrouterIds(resolver)).toEqual([]);
    expect(resolver.getStaleListings()).toEqual({});
    resolver.dispose();
  });
});
