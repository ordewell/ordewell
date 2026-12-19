import { describe, it, expect } from 'vitest';
import { validateApiKey } from '../ApiKeyValidator';

/** A fetch stub that returns a fixed Response-like object. */
function fetchReturning(status: number, errorBody?: string): typeof fetch {
  const ok = status >= 200 && status < 300;
  return (async () => ({
    ok,
    status,
    text: async () => errorBody ?? (ok ? '' : `{"error":{"message":"Test error ${status}"}}`),
  })) as unknown as typeof fetch;
}

describe('validateApiKey — OpenRouter', () => {
  it('returns valid when the key endpoint responds 200', async () => {
    const result = await validateApiKey('openrouter', 'sk-or-good', { fetchImpl: fetchReturning(200) });
    expect(result.status).toBe('valid');
  });

  it('returns invalid with a message when the key is rejected (401)', async () => {
    const result = await validateApiKey('openrouter', 'sk-or-bad', { fetchImpl: fetchReturning(401) });
    expect(result.status).toBe('invalid');
    if (result.status === 'invalid') expect(result.message).toMatch(/error/i);
  });

  it('returns network (not invalid) when the request throws', async () => {
    const throwingFetch = (async () => { throw new Error('ETIMEDOUT'); }) as unknown as typeof fetch;
    const result = await validateApiKey('openrouter', 'sk-or', { fetchImpl: throwingFetch });
    expect(result.status).toBe('network');
  });
});

describe('validateApiKey — Gemini', () => {
  it('calls the Gemini models endpoint with the key in x-goog-api-key, never in the URL, and validates on 200', async () => {
    let calledUrl = '';
    let sent: RequestInit | undefined;
    const spyFetch = (async (url: string, init?: RequestInit) => {
      calledUrl = url;
      sent = init;
      return { ok: true, status: 200 };
    }) as unknown as typeof fetch;

    const result = await validateApiKey('google', 'g-good', { fetchImpl: spyFetch });

    expect(result.status).toBe('valid');
    expect(calledUrl).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(sent?.headers).toEqual({ 'x-goog-api-key': 'g-good' });
  });

  it('returns invalid when Gemini rejects the key (403)', async () => {
    const result = await validateApiKey('google', 'g-bad', { fetchImpl: fetchReturning(403) });
    expect(result.status).toBe('invalid');
  });
});

/** A fetch that answers 200 and keeps each URL it was asked for. */
function fetchRecording(): { fetchImpl: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const fetchImpl = (async (url: string) => {
    urls.push(url);
    return { ok: true, status: 200 };
  }) as unknown as typeof fetch;
  return { fetchImpl, urls };
}

describe('validateApiKey — the configured endpoint', () => {
  // Bug: a key for a gateway was checked at the provider's public host, refused, and never saved.
  it.each([
    ['openai', 'https://gateway.example/v1/', 'https://gateway.example/v1/models'],
    ['anthropic', 'https://proxy.example/v1', 'https://proxy.example/v1/models?limit=1000'],
    ['openai_compatible', 'http://localhost:8000/v1', 'http://localhost:8000/v1/models'],
    ['openrouter', 'https://or-gateway.example/api/v1', 'https://or-gateway.example/api/v1/key'],
  ] as const)('checks a %s key at its configured base URL', async (provider, baseUrl, asked) => {
    const { fetchImpl, urls } = fetchRecording();
    expect((await validateApiKey(provider, 'k', { baseUrl, fetchImpl })).status).toBe('valid');
    expect(urls).toEqual([asked]);
  });

  it('falls back to the provider\'s default endpoint when none is configured', async () => {
    const { fetchImpl, urls } = fetchRecording();
    await validateApiKey('groq', 'k', { fetchImpl });
    expect(urls).toEqual(['https://api.groq.com/openai/v1/models']);
  });

  // Bug: the key check asked /v1/openai/models, where the catalog lists /v1/models.
  it('checks a DeepInfra key where its catalog lists models', async () => {
    const { fetchImpl, urls } = fetchRecording();
    await validateApiKey('deepinfra', 'k', { fetchImpl });
    expect(urls).toEqual(['https://api.deepinfra.com/v1/models']);
  });

  it.each([
    ['cohere', 'https://api.cohere.com/v1/models?page_size=1000&endpoint=chat'],
    ['siliconflow', 'https://api.siliconflow.cn/v1/models?sub_type=chat'],
    ['anthropic', 'https://api.anthropic.com/v1/models?limit=1000'],
  ] as const)('checks a %s key with the first request its catalog makes', async (provider, asked) => {
    const { fetchImpl, urls } = fetchRecording();
    await validateApiKey(provider, 'k', { fetchImpl });
    expect(urls).toEqual([asked]);
  });

  // Bug: a Custom endpoint that refused a request sent with no key read as "API rejected the key".
  it('words a refusal of a request with no key as the endpoint\'s, and sends no key', async () => {
    const asked: (RequestInit | undefined)[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      asked.push(init);
      return { ok: false, status: 404 };
    }) as unknown as typeof fetch;
    expect(await validateApiKey('openai_compatible', '', { baseUrl: 'http://localhost:9/v1', fetchImpl })).toEqual({ status: 'invalid', message: 'HTTP 404' });
    expect(asked[0]?.headers).toEqual({});
    expect(await validateApiKey('openai_compatible', 'sk-local', { baseUrl: 'http://localhost:9/v1', fetchImpl })).toEqual({ status: 'invalid', message: 'API rejected the key (HTTP 404)' });
  });

  // Bug: Perplexity has no model list, so every key it was given read as invalid; Zhipu, Qwen, Hunyuan, Doubao, Baichuan and Yi likewise (#481).
  it.each(['perplexity', 'zhipu', 'qwen', 'hunyuan', 'doubao', 'baichuan', 'yi'] as const)('does not check a %s key: its provider has no model list, and asks nothing', async (provider) => {
    const { fetchImpl, urls } = fetchRecording();
    expect(await validateApiKey(provider, 'sk-1', { fetchImpl })).toEqual({ status: 'unchecked' });
    expect(urls).toEqual([]);
  });
});

describe('validateApiKey — Anthropic', () => {
  function anthropicFetch() {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
      );
      seen.push({ url: String(url), headers });
      if (!headers['anthropic-version']) return new Response('{}', { status: 400, statusText: 'Bad Request' });
      const keyed = headers['x-api-key'] === 'sk-ant-api03-test' && headers.authorization === undefined;
      const bearer = headers.authorization === 'Bearer sk-ant-oat01-token' && headers['x-api-key'] === undefined;
      if (!keyed && !bearer) return new Response('{}', { status: 401, statusText: 'Unauthorized' });
      return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
    }) as unknown as typeof fetch;
    return { fetchImpl, seen };
  }

  it('validates with anthropic-version and x-api-key, adding /v1 when the base omits it', async () => {
    const { fetchImpl, seen } = anthropicFetch();
    expect(await validateApiKey('anthropic', 'sk-ant-api03-test', { baseUrl: 'https://gateway.example/anthropic', fetchImpl }))
      .toEqual({ status: 'valid' });
    expect(seen).toEqual([{
      url: 'https://gateway.example/anthropic/v1/models?limit=1000',
      headers: { 'anthropic-version': '2023-06-01', 'x-api-key': 'sk-ant-api03-test' },
    }]);
  });

  it('sends an OAuth token as a bearer, and no x-api-key', async () => {
    const { fetchImpl, seen } = anthropicFetch();
    expect(await validateApiKey('anthropic', 'sk-ant-oat01-token', { fetchImpl })).toEqual({ status: 'valid' });
    expect(seen).toEqual([{
      url: 'https://api.anthropic.com/v1/models?limit=1000',
      headers: { 'anthropic-version': '2023-06-01', authorization: 'Bearer sk-ant-oat01-token' },
    }]);
  });
});

describe('validateApiKey — what a refusal shows', () => {
  it('shows a JSON error message with the status, for any vendor', async () => {
    const result = await validateApiKey('openai', 'sk-bad', { fetchImpl: fetchReturning(403, '{"error":{"message":"Key revoked"}}') });
    expect(result).toEqual({ status: 'invalid', message: 'Key revoked (HTTP 403)' });
  });

  it('keeps the old wording for a body that is not a JSON error message, never showing it', async () => {
    expect(await validateApiKey('openai', 'sk-bad', { fetchImpl: fetchReturning(500, 'oops') })).toEqual({ status: 'invalid', message: 'API rejected the key (HTTP 500)' });
    const page = '<html><body>Cloudflare 502 Bad gateway</body></html>';
    expect(await validateApiKey('groq', 'gsk-bad', { fetchImpl: fetchReturning(502, page) })).toEqual({ status: 'invalid', message: 'API rejected the key (HTTP 502)' });
  });

  it('cuts a long message to a line of about 200 characters', async () => {
    const long = `First line. ${'x'.repeat(500)}\nsecond line`;
    const result = await validateApiKey('openai', 'sk-bad', { fetchImpl: fetchReturning(400, JSON.stringify({ error: { message: long } })) });
    expect(result.status).toBe('invalid');
    if (result.status === 'invalid') {
      expect(result.message).toMatch(/ \(HTTP 400\)$/);
      expect(result.message).not.toContain('\n');
      expect(result.message.length).toBeLessThanOrEqual(200 + ' (HTTP 400)'.length);
    }
  });

  it('never puts the key in a message, even one the fetch rejects as a header value', async () => {
    const key = 'AIzaSECRET-part-one\r\npart-two';
    const fetchImpl = (async () => { throw new TypeError(`Headers.append: "${key}" is an invalid header value.`); }) as unknown as typeof fetch;
    const result = await validateApiKey('google', key, { fetchImpl });
    expect(result.status).toBe('network');
    expect(JSON.stringify(result)).not.toContain('AIzaSECRET');
  });
});
