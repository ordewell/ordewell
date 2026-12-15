import { describe, expect, it } from 'vitest';
import { ModelCatalog } from '../ModelCatalog';

interface Seen {
  url: string;
  headers: Record<string, string>;
}

function seenRequest(input: string | URL | Request, init?: RequestInit): { url: string; headers: Record<string, string> } {
  const url = String(input instanceof Request ? input.url : input);
  const headers = Object.fromEntries(
    Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return { url, headers };
}

describe('Cohere model catalog', () => {
  function cohereFetch(seen: Seen[]): typeof fetch {
    const pages: Record<string, unknown> = {
      '': {
        models: [
          { name: 'command-a-03-2025', endpoints: ['chat'], context_length: 256000 },
          { name: 'embed-english-v3.0', endpoints: ['embed'], context_length: 512 },
        ],
        next_page_token: 'page-2',
      },
      'page-2': {
        models: [{ name: 'command-r-plus-08-2024', endpoints: ['chat'], context_length: 128000 }],
        next_page_token: '',
      },
    };
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const request = seenRequest(input, init);
      seen.push(request);
      if (request.headers.authorization !== 'Bearer co-test') {
        return new Response('{}', { status: 401, statusText: 'Unauthorized' });
      }
      const token = new URL(request.url).searchParams.get('page_token') ?? '';
      const page = pages[token];
      if (!page) return new Response('{}', { status: 404, statusText: 'Not Found' });
      return new Response(JSON.stringify(page), { status: 200 });
    }) as unknown as typeof fetch;
  }

  it('requests /models?page_size=1000 with the key as a bearer', async () => {
    const seen: Seen[] = [];
    await ModelCatalog.fetchCohereModels('co-test', 'https://cohere.test/v1/', cohereFetch(seen));
    expect(seen[0].url).toBe('https://cohere.test/v1/models?page_size=1000');
    expect(seen.every((s) => s.headers.authorization === 'Bearer co-test')).toBe(true);
  });

  it('loads two pages and maps name and context_length', async () => {
    const seen: Seen[] = [];
    const models = await ModelCatalog.fetchCohereModels('co-test', undefined, cohereFetch(seen));
    expect(seen.map((s) => s.url)).toEqual([
      'https://api.cohere.com/v1/models?page_size=1000',
      'https://api.cohere.com/v1/models?page_size=1000&page_token=page-2',
    ]);
    expect(models.map((m) => [m.id, m.name, m.contextLength])).toEqual([
      ['command-a-03-2025', 'command-a-03-2025', 256000],
      ['embed-english-v3.0', 'embed-english-v3.0', 512],
      ['command-r-plus-08-2024', 'command-r-plus-08-2024', 128000],
    ]);
    expect(models.every((m) => m.pricing.prompt === '?' && m.pricing.completion === '?')).toBe(true);
  });

  it('stops when the page token repeats and caps runaway pagination at ten pages', async () => {
    let calls = 0;
    const stuck = (async () => {
      calls++;
      return new Response(JSON.stringify({
        models: [{ name: `m-${calls}`, endpoints: ['chat'], context_length: 100 }],
        next_page_token: 'same',
      }), { status: 200 });
    }) as unknown as typeof fetch;
    await ModelCatalog.fetchCohereModels('k', undefined, stuck);
    expect(calls).toBe(2);

    calls = 0;
    const endless = (async () => {
      calls++;
      return new Response(JSON.stringify({
        models: [{ name: `m-${calls}`, endpoints: ['chat'], context_length: 100 }],
        next_page_token: `token-${calls}`,
      }), { status: 200 });
    }) as unknown as typeof fetch;
    await ModelCatalog.fetchCohereModels('k', undefined, endless);
    expect(calls).toBe(10);
  });
});
