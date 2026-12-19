import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fetchAllProviderModels, toOrchestratorOptions } from '../ProviderRouting';
import { ModelCatalog } from '../ModelCatalog';

const cacheHome = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../utils/globalDataDir', () => ({ globalDataDir: () => cacheHome.dir }));

const BASE = 'https://api.anthropic.com/v1';

beforeEach(() => {
  cacheHome.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-anthropic-catalog-'));
});
afterEach(() => {
  vi.unstubAllGlobals();
  fs.rmSync(cacheHome.dir, { recursive: true, force: true });
});

interface Seen { url: string; headers: Record<string, string> }

function entry(id: string, display?: string) {
  return { id, type: 'model', ...(display ? { display_name: display } : {}), created_at: '2025-05-22T00:00:00Z' };
}

/** A fetch that answers the way api.anthropic.com/v1/models does. */
function fakeAnthropic(seen: Seen[] = []): typeof fetch {
  const pages = {
    first: { data: [entry('claude-sonnet-4-5', 'Claude Sonnet 4.5'), entry('claude-nameless')], has_more: true, first_id: 'claude-sonnet-4-5', last_id: 'claude-nameless' },
    second: { data: [entry('claude-haiku-4-5', 'Claude Haiku 4.5')], has_more: false, first_id: 'claude-haiku-4-5', last_id: 'claude-haiku-4-5' },
  };
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    seen.push({ url, headers });
    const fail = (status: number, statusText: string) => new Response('{}', { status, statusText });
    if (!headers['anthropic-version']) return fail(400, 'Bad Request');
    const keyed = headers['x-api-key'] !== undefined;
    const bearer = headers.authorization !== undefined;
    if (keyed === bearer) return fail(401, 'Unauthorized');
    const params = new URL(url).searchParams;
    const page = params.get('after_id') === 'claude-nameless' ? pages.second : params.get('after_id') === null ? pages.first : undefined;
    if (!page) return fail(404, 'Not Found');
    return new Response(JSON.stringify(page), { status: 200 });
  }) as unknown as typeof fetch;
}

describe('Anthropic model catalog', () => {
  it('loads every page of /models with anthropic-version and x-api-key', async () => {
    const seen: Seen[] = [];
    const { models, errors } = await fetchAllProviderModels({
      apiKeys: { anthropic: 'sk-ant-api03-test' },
      baseUrls: { anthropic: `${BASE}/` },
      fetchImpl: fakeAnthropic(seen),
    });
    expect(errors).toEqual({});
    expect(models.anthropic.map((m) => [m.id, m.name])).toEqual([
      ['claude-sonnet-4-5', 'Claude Sonnet 4.5'],
      ['claude-nameless', 'claude-nameless'],
      ['claude-haiku-4-5', 'Claude Haiku 4.5'],
    ]);
    expect(models.anthropic.every((m) => m.pricing.prompt === '?' || Number.isFinite(Number(m.pricing.prompt)))).toBe(true);
    expect(seen.map((s) => s.url)).toEqual([
      `${BASE}/models?limit=1000`,
      `${BASE}/models?limit=1000&after_id=claude-nameless`,
    ]);
    for (const s of seen) {
      expect(s.headers).toEqual({ 'anthropic-version': '2023-06-01', 'x-api-key': 'sk-ant-api03-test' });
    }
  });

  it('uses the default base URL when none is handed through', async () => {
    const seen: Seen[] = [];
    await fetchAllProviderModels({ apiKeys: { anthropic: 'sk-ant-api03-test' }, baseUrls: {}, fetchImpl: fakeAnthropic(seen) });
    expect(seen[0].url).toBe(`${BASE}/models?limit=1000`);
  });

  it('honours a custom base URL', async () => {
    const seen: Seen[] = [];
    await ModelCatalog.list('anthropic', { apiKey: 'sk-ant-api03-test', baseUrl: 'https://proxy.test/anthropic/v1', fetchImpl: fakeAnthropic(seen) });
    expect(seen[0].url).toBe('https://proxy.test/anthropic/v1/models?limit=1000');
  });

  it('adds /v1 to a base URL given without it, as the Anthropic SDK does', async () => {
    for (const configured of ['https://gateway.example/anthropic', 'https://gateway.example/anthropic/']) {
      const seen: Seen[] = [];
      const { models, errors } = await fetchAllProviderModels({
        apiKeys: { anthropic: 'sk-ant-api03-test' },
        baseUrls: { anthropic: configured },
        fetchImpl: fakeAnthropic(seen),
      });
      expect(errors).toEqual({});
      expect(models.anthropic.map((m) => m.id)).toEqual(['claude-sonnet-4-5', 'claude-nameless', 'claude-haiku-4-5']);
      expect(seen.map((s) => s.url)).toEqual([
        'https://gateway.example/anthropic/v1/models?limit=1000',
        'https://gateway.example/anthropic/v1/models?limit=1000&after_id=claude-nameless',
      ]);
    }
  });

  it('sends an OAuth token as a bearer, and no x-api-key', async () => {
    const seen: Seen[] = [];
    const models = await ModelCatalog.list('anthropic', { apiKey: 'sk-ant-oat01-token', baseUrl: BASE, fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
      seen.push({ url: String(input), headers });
      return headers['x-api-key'] === undefined && headers.authorization === 'Bearer sk-ant-oat01-token' && headers['anthropic-version']
        ? new Response(JSON.stringify({ data: [entry('claude-haiku-4-5', 'Claude Haiku 4.5')], has_more: false }), { status: 200 })
        : new Response('{}', { status: 401, statusText: 'Unauthorized' });
    }) as unknown as typeof fetch });
    expect(models.map((m) => m.id)).toEqual(['claude-haiku-4-5']);
    expect(seen[0].headers).toEqual({ 'anthropic-version': '2023-06-01', authorization: 'Bearer sk-ant-oat01-token' });
  });

  it('stops paging when last_id does not move, or after a page cap', async () => {
    let calls = 0;
    const stuck = (async () => {
      calls++;
      return new Response(JSON.stringify({ data: [entry(`m-${calls}`)], has_more: true, last_id: 'same' }), { status: 200 });
    }) as unknown as typeof fetch;
    await ModelCatalog.list('anthropic', { apiKey: 'k', baseUrl: BASE, fetchImpl: stuck });
    expect(calls).toBe(2);

    calls = 0;
    const endless = (async () => {
      calls++;
      return new Response(JSON.stringify({ data: [entry(`m-${calls}`)], has_more: true, last_id: `id-${calls}` }), { status: 200 });
    }) as unknown as typeof fetch;
    const models = await ModelCatalog.list('anthropic', { apiKey: 'k', baseUrl: BASE, fetchImpl: endless });
    expect(calls).toBeLessThanOrEqual(10);
    expect(models).toHaveLength(calls);
    calls = 0;
    const noLast = (async () => {
      calls++;
      return new Response(JSON.stringify({ data: [entry('m')], has_more: true }), { status: 200 });
    }) as unknown as typeof fetch;
    await ModelCatalog.list('anthropic', { apiKey: 'k', baseUrl: BASE, fetchImpl: noLast });
    expect(calls).toBe(1);
  });

  it('records a 400 or 401 as the same message the other providers give, the advice to check the key on the refusal alone', async () => {
    const answer = (status: number, statusText: string) => (async () => new Response('{}', { status, statusText })) as unknown as typeof fetch;
    for (const [status, text] of [[400, 'Bad Request'], [401, 'Unauthorized']] as const) {
      const { models, errors } = await fetchAllProviderModels({ apiKeys: { anthropic: 'bad' }, baseUrls: { anthropic: BASE }, fetchImpl: answer(status, text) });
      expect(models.anthropic).toEqual([]);
      expect(errors.anthropic).toBe(status === 401 ? 'the key was rejected (HTTP 401 Unauthorized). Check the API key / base URL' : 'the provider answered HTTP 400 Bad Request');
    }
  });

  it('records a network error', async () => {
    const down = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    const { models, errors } = await fetchAllProviderModels({ apiKeys: { anthropic: 'k' }, baseUrls: { anthropic: BASE }, fetchImpl: down, policy: { backoffMs: 0 } });
    expect(models.anthropic).toEqual([]);
    expect(errors.anthropic).toBe(`could not reach ${new URL(BASE).host} (fetch failed)`);
  });

  it('fails a malformed 200 body instead of treating it as an empty catalog', async () => {
    const bodies = ['{}', '{"data":null}', '{"data":"not-an-array"}', '{"data":42}', '{"data":{"id":"x"}}', 'null', '[]'];
    for (const text of bodies) {
      const answer = (async () => new Response(text, { status: 200 })) as unknown as typeof fetch;
      const { models, errors } = await fetchAllProviderModels({ apiKeys: { anthropic: 'k' }, baseUrls: { anthropic: BASE }, fetchImpl: answer });
      expect(models.anthropic).toEqual([]);
      expect(errors.anthropic).toMatch(/Failed to fetch models/);
    }
  });

  it('keeps one entry per model id when a cursor repeats or pages overlap', async () => {
    const repeated = (async () => new Response(JSON.stringify({
      data: [entry('a'), entry('b')], has_more: true, last_id: 'b',
    }), { status: 200 })) as unknown as typeof fetch;
    const deduped = await ModelCatalog.list('anthropic', { apiKey: 'k', baseUrl: BASE, fetchImpl: repeated });
    expect(deduped.map((m) => m.id)).toEqual(['a', 'b']);

    let call = 0;
    const overlapping = (async () => {
      call++;
      const body = call === 1
        ? { data: [entry('a'), entry('b')], has_more: true, last_id: 'b' }
        : { data: [entry('b', 'B again'), entry('c'), entry('c', 'C again')], has_more: false, last_id: 'c' };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;
    const models = await ModelCatalog.list('anthropic', { apiKey: 'k', baseUrl: BASE, fetchImpl: overlapping });
    expect(models.map((m) => m.id)).toEqual(['a', 'b', 'c']);
  });

  it('caches under the normalized base URL, so either spelling of it reads the list, and clears it', async () => {
    const configured = 'https://gateway.example/anthropic';
    const seen: Seen[] = [];
    vi.stubGlobal('fetch', fakeAnthropic(seen));
    const ids = ['claude-sonnet-4-5', 'claude-nameless', 'claude-haiku-4-5'];

    expect((await ModelCatalog.list('anthropic', { apiKey: 'sk-ant-api03-test', baseUrl: configured })).map((m) => m.id)).toEqual(ids);
    expect(seen).toHaveLength(2);
    expect(ModelCatalog.held('anthropic', configured, 'sk-ant-api03-test')?.map((m) => m.id)).toEqual(ids);
    expect((await ModelCatalog.list('anthropic', { apiKey: 'sk-ant-api03-test', baseUrl: configured })).map((m) => m.id)).toEqual(ids);
    expect(seen).toHaveLength(2);

    expect(ModelCatalog.held('anthropic', `${configured}/v1`, 'sk-ant-api03-test')?.map((m) => m.id)).toEqual(ids);
    ModelCatalog.clearCache('anthropic');
    expect(ModelCatalog.held('anthropic', configured, 'sk-ant-api03-test')).toBeNull();
  });

  it('does not alias a non-Anthropic base URL to its /v1 sibling', async () => {
    const base = 'https://host.example/foo';
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      const id = url.endsWith('/foo/v1/models') ? 'from-foo-v1' : 'from-foo';
      return new Response(JSON.stringify({ data: [{ id, name: id }] }), { status: 200 });
    });
    await ModelCatalog.list('openai_compatible', { apiKey: '', baseUrl: base });
    await ModelCatalog.list('openai_compatible', { apiKey: '', baseUrl: `${base}/v1` });

    expect(ModelCatalog.held('openai_compatible', base, '')?.map((m) => m.id)).toEqual(['from-foo']);
    expect(ModelCatalog.held('openai_compatible', `${base}/v1`, '')?.map((m) => m.id)).toEqual(['from-foo-v1']);

    ModelCatalog.clearCache('openai_compatible');
    expect(ModelCatalog.held('openai_compatible', base, '')).toBeNull();
    expect(ModelCatalog.held('openai_compatible', `${base}/v1`, '')).toBeNull();
  });

  it('uses the model id when display_name is not a non-empty string', async () => {
    const page = {
      data: [
        { id: 'claude-x', display_name: { bad: true } },
        { id: 'claude-num', display_name: 42 },
        { id: 'claude-bool', display_name: true },
        { id: 'claude-empty', display_name: '' },
        { id: 'claude-ok', display_name: 'Claude OK' },
      ],
      has_more: false,
    };
    const { models, errors } = await fetchAllProviderModels({
      apiKeys: { anthropic: 'sk-ant-api03-test' },
      baseUrls: { anthropic: BASE },
      fetchImpl: (async () => new Response(JSON.stringify(page), { status: 200 })) as unknown as typeof fetch,
    });
    expect(errors).toEqual({});
    expect(models.anthropic.map((m) => [m.id, m.name])).toEqual([
      ['claude-x', 'claude-x'],
      ['claude-num', 'claude-num'],
      ['claude-bool', 'claude-bool'],
      ['claude-empty', 'claude-empty'],
      ['claude-ok', 'Claude OK'],
    ]);
    const options = toOrchestratorOptions(models, []);
    expect(options.map((o) => o.label)).toEqual(models.anthropic.map((m) => m.name));
    expect(options.every((o) => typeof o.label === 'string')).toBe(true);
  });

  it('does not cache a malformed 200 body', async () => {
    const configured = 'https://bad.test/anthropic';
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 200 }));
    await expect(ModelCatalog.list('anthropic', { apiKey: 'k', baseUrl: configured })).rejects.toThrow(/Failed to fetch models/);
    expect(ModelCatalog.held('anthropic', configured, 'sk-ant-api03-test')).toBeNull();
  });

  it('caches a deduplicated catalog when a cursor repeats', async () => {
    const repeated = (async () => new Response(JSON.stringify({
      data: [entry('a'), entry('b')], has_more: true, last_id: 'b',
    }), { status: 200 })) as unknown as typeof fetch;
    vi.stubGlobal('fetch', repeated);
    const configured = 'https://duplicate.test/anthropic';
    expect((await ModelCatalog.list('anthropic', { apiKey: 'k', baseUrl: configured })).map((m) => m.id)).toEqual(['a', 'b']);
    expect(ModelCatalog.held('anthropic', configured, 'k')?.map((m) => m.id)).toEqual(['a', 'b']);
  });
});
