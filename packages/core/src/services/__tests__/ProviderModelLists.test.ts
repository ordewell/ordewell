import { describe, expect, it } from 'vitest';
import { ModelCatalog } from '../ModelCatalog';
import { fetchAllProviderModels } from '../ProviderRouting';
import { VENDORS } from '../apiProviders';
import { modelInfoFromCatalog } from '../harness/ordewell/models';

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

  it('requests /models?page_size=1000&endpoint=chat with the key as a bearer', async () => {
    const seen: Seen[] = [];
    await ModelCatalog.list('cohere', { apiKey: 'co-test', baseUrl: 'https://cohere.test/v1/', fetchImpl: cohereFetch(seen) });
    expect(seen[0].url).toBe('https://cohere.test/v1/models?page_size=1000&endpoint=chat');
    expect(seen.every((s) => s.headers.authorization === 'Bearer co-test')).toBe(true);
  });

  it('loads two pages and returns only chat models with their context_length', async () => {
    const seen: Seen[] = [];
    const pages: Record<string, unknown> = {
      '': {
        models: [
          { name: 'command-a-03-2025', endpoints: ['chat'], default_endpoints: ['chat'], context_length: 256000 },
          { name: 'embed-english-v3.0', endpoints: ['embed'], context_length: 512 },
          { name: 'rerank-v3.5', endpoints: ['rerank'], context_length: 4096 },
        ],
        next_page_token: 'page-2',
      },
      'page-2': {
        models: [
          { name: 'command-r-plus-08-2024', default_endpoints: ['chat'], context_length: 128000 },
          { name: 'embed-multilingual-v3.0', default_endpoints: ['embed'], context_length: 512 },
        ],
        next_page_token: '',
      },
    };
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = seenRequest(input, init);
      seen.push(request);
      const token = new URL(request.url).searchParams.get('page_token') ?? '';
      return new Response(JSON.stringify(pages[token]), { status: 200 });
    }) as unknown as typeof fetch;
    const models = await ModelCatalog.list('cohere', { apiKey: 'co-test', fetchImpl: fetchImpl });
    expect(seen.map((s) => s.url)).toEqual([
      'https://api.cohere.com/v1/models?page_size=1000&endpoint=chat',
      'https://api.cohere.com/v1/models?page_size=1000&endpoint=chat&page_token=page-2',
    ]);
    expect(models.map((m) => [m.id, m.name, m.contextLength])).toEqual([
      ['command-a-03-2025', 'command-a-03-2025', 256000],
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
    await ModelCatalog.list('cohere', { apiKey: 'k', fetchImpl: stuck });
    expect(calls).toBe(2);

    calls = 0;
    const endless = (async () => {
      calls++;
      return new Response(JSON.stringify({
        models: [{ name: `m-${calls}`, endpoints: ['chat'], context_length: 100 }],
        next_page_token: `token-${calls}`,
      }), { status: 200 });
    }) as unknown as typeof fetch;
    await ModelCatalog.list('cohere', { apiKey: 'k', fetchImpl: endless });
    expect(calls).toBe(10);
  });
});

describe('DeepInfra model catalog', () => {
  function deepInfraFetch(seen: Seen[], body: unknown): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(seenRequest(input, init));
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;
  }

  it('derives the list URL from the configured base and sends the bearer when present', async () => {
    const cases: [string | undefined, string][] = [
      [undefined, 'https://api.deepinfra.com/v1/models'],
      ['https://api.deepinfra.com/v1/openai', 'https://api.deepinfra.com/v1/models'],
      ['https://api.deepinfra.com/v1/openai/', 'https://api.deepinfra.com/v1/models'],
      ['https://proxy.test/deepinfra', 'https://proxy.test/deepinfra/models'],
    ];
    for (const [base, expected] of cases) {
      const seen: Seen[] = [];
      await ModelCatalog.list('deepinfra', { apiKey: 'di-key', baseUrl: base, fetchImpl: deepInfraFetch(seen, { data: [] }) });
      expect(seen[0].url).toBe(expected);
      expect(seen[0].headers.authorization).toBe('Bearer di-key');
    }

    const seen: Seen[] = [];
    await ModelCatalog.list('deepinfra', { apiKey: '', baseUrl: 'https://api.deepinfra.com/v1/openai', fetchImpl: deepInfraFetch(seen, { data: [] }) });
    expect('authorization' in seen[0].headers).toBe(false);
  });

  it('maps fields, falls back to max_tokens for the window, and converts per-million prices', async () => {
    const seen: Seen[] = [];
    const models = await ModelCatalog.list('deepinfra', { apiKey: 'di-key', fetchImpl: deepInfraFetch(seen, {
      data: [
        {
          id: 'meta-llama/Llama-3.3-70B-Instruct',
          metadata: {
            description: 'Llama 3.3 70B',
            context_length: 131072,
            max_tokens: 4096,
            pricing: { input_tokens: 0.23, output_tokens: 0.4, cache_read_tokens: 0.1 },
            tags: ['chat', 'recommended'],
          },
        },
        {
          id: 'fallback-window',
          metadata: { description: 'Uses max_tokens', max_tokens: 2048, pricing: { input_tokens: 1.5, output_tokens: 3 }, tags: ['chat'] },
        },
        {
          id: 'no-window-or-price',
          metadata: { description: 'Plain', pricing: {}, tags: ['chat'] },
        },
      ],
    }) });
    expect(models).toHaveLength(3);
    expect(models.map((m) => [m.id, m.name, m.description, m.contextLength])).toEqual([
      ['meta-llama/Llama-3.3-70B-Instruct', 'meta-llama/Llama-3.3-70B-Instruct', 'Llama 3.3 70B', 131072],
      ['fallback-window', 'fallback-window', 'Uses max_tokens', 2048],
      ['no-window-or-price', 'no-window-or-price', 'Plain', 0],
    ]);
    expect(Number(models[0].pricing.prompt) * 1_000_000).toBeCloseTo(0.23, 6);
    expect(Number(models[0].pricing.completion) * 1_000_000).toBeCloseTo(0.4, 6);
    expect(Number(models[1].pricing.prompt) * 1_000_000).toBeCloseTo(1.5, 6);
    expect(Number(models[1].pricing.completion) * 1_000_000).toBeCloseTo(3, 6);
    expect(models[2].pricing).toEqual({ prompt: '?', completion: '?' });
  });

  it('keeps only models whose metadata.tags is absent or includes chat', async () => {
    const seen: Seen[] = [];
    const models = await ModelCatalog.list('deepinfra', { apiKey: 'di-key', fetchImpl: deepInfraFetch(seen, {
      data: [
        { id: 'image-model', metadata: { tags: ['image'] } },
        { id: 'empty-tags', metadata: { tags: [] } },
        { id: 'chat-tag', metadata: { tags: ['chat', 'text-generation'] } },
        { id: 'no-tags', metadata: { description: 'no tags' } },
        { id: 'no-metadata' },
      ],
    }) });
    expect(models.map((m) => m.id)).toEqual(['chat-tag', 'no-tags', 'no-metadata']);
  });

  it('is fetched by the provider fan-out using the default base URL', async () => {
    const seen: Seen[] = [];
    const { models, errors } = await fetchAllProviderModels({
      apiKeys: { deepinfra: 'di-key' },
      baseUrls: {},
      fetchImpl: deepInfraFetch(seen, {
        data: [{ id: 'deepinfra-model', metadata: { description: 'ok', context_length: 8192, tags: ['chat'] } }],
      }),
    });
    expect(errors).toEqual({});
    expect(seen[0].url).toBe('https://api.deepinfra.com/v1/models');
    expect(models.deepinfra.map((m) => m.id)).toEqual(['deepinfra-model']);
  });
});

describe('SiliconFlow model catalog', () => {
  it('adds sub_type=chat to the list request and leaves the default host unchanged', async () => {
    expect(VENDORS.siliconflow.defaultBaseUrl).toBe('https://api.siliconflow.cn/v1');
    const seen: Seen[] = [];
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(seenRequest(input, init));
      return new Response(JSON.stringify({
        data: [{ id: 'Qwen/Qwen2.5-7B-Instruct', name: 'Qwen 2.5', context_length: 32768 }],
      }), { status: 200 });
    }) as unknown as typeof fetch;
    const { models, errors } = await fetchAllProviderModels({
      apiKeys: { siliconflow: 'sf-key' },
      baseUrls: {},
      fetchImpl: fake,
    });
    expect(errors).toEqual({});
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('https://api.siliconflow.cn/v1/models?sub_type=chat');
    expect(seen[0].headers.authorization).toBe('Bearer sf-key');
    expect(models.siliconflow.map((m) => m.id)).toEqual(['Qwen/Qwen2.5-7B-Instruct']);
  });

  it('honours a custom base URL', async () => {
    const seen: Seen[] = [];
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(seenRequest(input, init));
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    await ModelCatalog.list('siliconflow', { apiKey: 'sf-key', baseUrl: 'https://sf.test/v1/', fetchImpl: fake });
    expect(seen[0].url).toBe('https://sf.test/v1/models?sub_type=chat');
  });
});

describe('Kimi model catalog', () => {
  it('defaults to api.moonshot.ai and maps image, video and reasoning flags', async () => {
    expect(VENDORS.kimi.defaultBaseUrl).toBe('https://api.moonshot.ai/v1');
    const seen: Seen[] = [];
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(seenRequest(input, init));
      return new Response(JSON.stringify({
        data: [
          { id: 'kimi-vision', supports_image_in: true, supports_video_in: false, supports_reasoning: true },
          { id: 'kimi-video', supports_image_in: false, supports_video_in: true, supports_reasoning: false },
          { id: 'kimi-text', supports_image_in: false, supports_video_in: false },
          { id: 'kimi-plain' },
        ],
      }), { status: 200 });
    }) as unknown as typeof fetch;
    const { models, errors } = await fetchAllProviderModels({
      apiKeys: { kimi: 'mo-key' },
      baseUrls: { kimi: VENDORS.kimi.defaultBaseUrl },
      fetchImpl: fake,
    });
    expect(errors).toEqual({});
    expect(seen[0].url).toBe('https://api.moonshot.ai/v1/models');
    expect(seen[0].headers.authorization).toBe('Bearer mo-key');
    expect(models.kimi.map((m) => [m.id, m.inputs, m.reasoning])).toEqual([
      ['kimi-vision', ['image'], true],
      ['kimi-video', ['video'], false],
      ['kimi-text', undefined, undefined],
      ['kimi-plain', undefined, undefined],
    ]);
  });
});

describe('MiniMax model catalog', () => {
  it('defaults to api.minimax.io', async () => {
    expect(VENDORS.minimax.defaultBaseUrl).toBe('https://api.minimax.io/v1');
    const seen: Seen[] = [];
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(seenRequest(input, init));
      return new Response(JSON.stringify({ data: [{ id: 'minimax-m1', name: 'MiniMax M1' }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const { models, errors } = await fetchAllProviderModels({
      apiKeys: { minimax: 'mm-key' },
      baseUrls: { minimax: VENDORS.minimax.defaultBaseUrl },
      fetchImpl: fake,
    });
    expect(errors).toEqual({});
    expect(seen[0].url).toBe('https://api.minimax.io/v1/models');
    expect(models.minimax.map((m) => m.id)).toEqual(['minimax-m1']);
  });
});

describe('Novita model catalog', () => {
  it('defaults to api.novita.ai/openai/v1 and maps display_name, description and context_size without prices', async () => {
    expect(VENDORS.novita.defaultBaseUrl).toBe('https://api.novita.ai/openai/v1');
    const seen: Seen[] = [];
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(seenRequest(input, init));
      return new Response(JSON.stringify({
        data: [
          {
            id: 'zzz-novita-model',
            title: 'zzz-novita-model',
            display_name: 'Novita Model',
            description: 'A chat model',
            context_size: 32768,
            input_token_price_per_m: 0.2,
            output_token_price_per_m: 0.8,
          },
          { id: 'zzz-novita-untitled', context_size: 8192 },
        ],
      }), { status: 200 });
    }) as unknown as typeof fetch;
    const { models, errors } = await fetchAllProviderModels({
      apiKeys: { novita: 'no-key' },
      baseUrls: { novita: VENDORS.novita.defaultBaseUrl },
      fetchImpl: fake,
    });
    expect(errors).toEqual({});
    expect(seen[0].url).toBe('https://api.novita.ai/openai/v1/models');
    expect(seen[0].headers.authorization).toBe('Bearer no-key');
    expect(models.novita.map((m) => [m.id, m.name, m.description, m.contextLength])).toEqual([
      ['zzz-novita-model', 'Novita Model', 'A chat model', 32768],
      ['zzz-novita-untitled', 'zzz-novita-untitled', '', 8192],
    ]);
    expect(models.novita.map((m) => m.pricing)).toEqual([
      { prompt: '?', completion: '?' },
      { prompt: '?', completion: '?' },
    ]);
  });

  it('treats nested pricing objects in the live listing as unstated so model discovery works', async () => {
    const fake = (async () => new Response(JSON.stringify({
      data: [
        {
          id: 'zz-test/unlisted-model',
          title: 'zz-test/unlisted-model',
          display_name: 'DeepSeek V4 Pro',
          description: 'A chat model',
          context_size: 128000,
          pricing: {
            prompt: { price_per_m: 16000, currency: 'USD' },
            completion: { price_per_m: 32000, currency: 'USD' },
          },
        },
      ],
    }), { status: 200 })) as unknown as typeof fetch;
    const { models, errors } = await fetchAllProviderModels({
      apiKeys: { novita: 'no-key' },
      baseUrls: { novita: VENDORS.novita.defaultBaseUrl },
      fetchImpl: fake,
    });
    expect(errors).toEqual({});
    expect(models.novita.map((m) => m.pricing)).toEqual([{ prompt: '?', completion: '?' }]);
    const info = modelInfoFromCatalog('novita', models.novita[0]);
    expect(info.known.pricing).toBe(false);
  });
});

describe('generic OpenAI-compatible model mapper', () => {
  it('fails a 200 response with no data list instead of returning an empty catalog', async () => {
    const bodies = ['{"models":[]}', '{}', '{"data":null}', '{"data":{"id":"x"}}', 'null', '"text"'];
    for (const text of bodies) {
      const answer = (async () => new Response(text, { status: 200 })) as unknown as typeof fetch;
      await expect(ModelCatalog.list('openai_compatible', { apiKey: 'k', baseUrl: 'https://compat.test/v1', fetchImpl: answer }))
        .rejects.toThrow('Failed to fetch models: unexpected response (no data list)');
    }
    const malformed = (async () => new Response('not json', { status: 200 })) as unknown as typeof fetch;
    await expect(ModelCatalog.list('openai_compatible', { apiKey: 'k', baseUrl: 'https://compat.test/v1', fetchImpl: malformed }))
      .rejects.toThrow(/Failed to fetch models/);
  });

  it('treats a bare top-level array as the model list and maps Mistral capabilities', async () => {
    const empty = (async () => new Response('[]', { status: 200 })) as unknown as typeof fetch;
    expect(await ModelCatalog.list('openai_compatible', { apiKey: 'k', baseUrl: 'https://compat.test/v1', fetchImpl: empty })).toEqual([]);

    const fake = (async () => new Response(JSON.stringify([
      { id: 'mistral-vision', name: 'Mistral Vision', capabilities: { vision: true, reasoning: true }, max_context_length: 32768 },
      { id: 'mistral-plain', name: 'Mistral Plain', capabilities: { vision: false, reasoning: false } },
      { id: 'mistral-bare', name: 'Mistral Bare' },
    ]), { status: 200 })) as unknown as typeof fetch;
    const models = await ModelCatalog.list('mistral', { apiKey: 'k', baseUrl: 'https://api.mistral.ai/v1', fetchImpl: fake });
    expect(models.map((m) => [m.id, m.inputs, m.reasoning])).toEqual([
      ['mistral-vision', ['image'], true],
      ['mistral-plain', undefined, false],
      ['mistral-bare', undefined, undefined],
    ]);
  });

  it('defaults a missing name to the id and reads top-level max token fields', async () => {
    const fake = (async () => new Response(JSON.stringify({
      data: [
        { id: 'no-name' },
        { id: 'empty-name', name: '' },
        { id: 'groq-style', name: 'Groq', max_completion_tokens: 8192 },
        { id: 'deepseek-style', name: 'DeepSeek', max_output_tokens: 65536 },
        { id: 'zero-ignored', name: 'Zero', max_completion_tokens: 0, max_output_tokens: -5 },
        { id: 'top-provider-wins', name: 'Top', top_provider: { max_completion_tokens: 4096 }, max_completion_tokens: 8192 },
      ],
    }), { status: 200 })) as unknown as typeof fetch;
    const models = await ModelCatalog.list('openai_compatible', { apiKey: 'k', baseUrl: 'https://compat.test/v1', fetchImpl: fake });
    expect(models.map((m) => [m.id, m.name])).toEqual([
      ['no-name', 'no-name'],
      ['empty-name', 'empty-name'],
      ['groq-style', 'Groq'],
      ['deepseek-style', 'DeepSeek'],
      ['zero-ignored', 'Zero'],
      ['top-provider-wins', 'Top'],
    ]);
    const maxOutput = Object.fromEntries(models.map((m) => [m.id, m.maxOutputTokens]));
    expect(maxOutput).toEqual({
      'no-name': undefined,
      'empty-name': undefined,
      'groq-style': 8192,
      'deepseek-style': 65536,
      'zero-ignored': undefined,
      'top-provider-wins': 4096,
    });
  });
});
