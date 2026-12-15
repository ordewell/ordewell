import { describe, expect, it } from 'vitest';
import { fetchAllProviderModels } from '../ProviderRouting';
import { ModelCatalog } from '../ModelCatalog';

const BASE = 'https://api.anthropic.com/v1';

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
      expect(s.headers).toEqual({ 'anthropic-version': '2023-06-01', 'content-type': 'application/json', 'x-api-key': 'sk-ant-api03-test' });
    }
  });

  it('uses the default base URL when none is handed through', async () => {
    const seen: Seen[] = [];
    await fetchAllProviderModels({ apiKeys: { anthropic: 'sk-ant-api03-test' }, baseUrls: {}, fetchImpl: fakeAnthropic(seen) });
    expect(seen[0].url).toBe(`${BASE}/models?limit=1000`);
  });

  it('honours a custom base URL', async () => {
    const seen: Seen[] = [];
    await ModelCatalog.fetchAnthropicModels('sk-ant-api03-test', 'https://proxy.test/anthropic/v1', fakeAnthropic(seen));
    expect(seen[0].url).toBe('https://proxy.test/anthropic/v1/models?limit=1000');
  });

  it('sends an OAuth token as a bearer, and no x-api-key', async () => {
    const seen: Seen[] = [];
    const models = await ModelCatalog.fetchAnthropicModels('sk-ant-oat01-token', BASE, (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
      seen.push({ url: String(input), headers });
      return headers['x-api-key'] === undefined && headers.authorization === 'Bearer sk-ant-oat01-token' && headers['anthropic-version']
        ? new Response(JSON.stringify({ data: [entry('claude-haiku-4-5', 'Claude Haiku 4.5')], has_more: false }), { status: 200 })
        : new Response('{}', { status: 401, statusText: 'Unauthorized' });
    }) as unknown as typeof fetch);
    expect(models.map((m) => m.id)).toEqual(['claude-haiku-4-5']);
    expect(seen[0].headers).toEqual({ 'anthropic-version': '2023-06-01', 'content-type': 'application/json', authorization: 'Bearer sk-ant-oat01-token' });
  });

  it('stops paging when last_id does not move, or after a page cap', async () => {
    let calls = 0;
    const stuck = (async () => {
      calls++;
      return new Response(JSON.stringify({ data: [entry(`m-${calls}`)], has_more: true, last_id: 'same' }), { status: 200 });
    }) as unknown as typeof fetch;
    await ModelCatalog.fetchAnthropicModels('k', BASE, stuck);
    expect(calls).toBe(2);

    calls = 0;
    const endless = (async () => {
      calls++;
      return new Response(JSON.stringify({ data: [entry(`m-${calls}`)], has_more: true, last_id: `id-${calls}` }), { status: 200 });
    }) as unknown as typeof fetch;
    const models = await ModelCatalog.fetchAnthropicModels('k', BASE, endless);
    expect(calls).toBeLessThanOrEqual(10);
    expect(models).toHaveLength(calls);
    calls = 0;
    const noLast = (async () => {
      calls++;
      return new Response(JSON.stringify({ data: [entry('m')], has_more: true }), { status: 200 });
    }) as unknown as typeof fetch;
    await ModelCatalog.fetchAnthropicModels('k', BASE, noLast);
    expect(calls).toBe(1);
  });

  it('records a 400 or 401 as the same message the other providers give', async () => {
    const answer = (status: number, statusText: string) => (async () => new Response('{}', { status, statusText })) as unknown as typeof fetch;
    for (const [status, text] of [[400, 'Bad Request'], [401, 'Unauthorized']] as const) {
      const { models, errors } = await fetchAllProviderModels({ apiKeys: { anthropic: 'bad' }, baseUrls: { anthropic: BASE }, fetchImpl: answer(status, text) });
      expect(models.anthropic).toEqual([]);
      expect(errors.anthropic).toBe(`Failed to fetch models: ${status} ${text}`);
    }
  });

  it('records a network error', async () => {
    const down = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    const { models, errors } = await fetchAllProviderModels({ apiKeys: { anthropic: 'k' }, baseUrls: { anthropic: BASE }, fetchImpl: down });
    expect(models.anthropic).toEqual([]);
    expect(errors.anthropic).toBe('fetch failed');
  });
});
