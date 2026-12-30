import { describe, it, expect, vi } from 'vitest';
import { BraveSearch, GeminiNativeSearch, OpenAiNativeSearch, OpenRouterNativeSearch, SearxngSearch } from '../apiSearchProviders';

const unusedGet = async () => { throw new Error('an API search provider must not use the pinned page transport'); };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** The request one call of the mocked fetch made: its URL, method, headers and parsed body. */
function sent(fetch: ReturnType<typeof vi.fn>, call = 0) {
  const [url, init] = fetch.mock.calls[call] as [string, RequestInit];
  return { url, method: init.method, headers: new Headers(init.headers), body: init.body ? JSON.parse(String(init.body)) : undefined };
}

describe('OpenAiNativeSearch', () => {
  // Shaped as OpenAI's Responses API answers a request with the web_search tool:
  // a web_search_call item, then a message whose output_text carries url_citation annotations.
  const answer = {
    output: [
      { type: 'web_search_call', id: 'ws_1', status: 'completed' },
      {
        type: 'message',
        role: 'assistant',
        content: [{
          type: 'output_text',
          text: 'Vitest 3 dropped Node 18. See the migration guide ([vitest.dev](https://vitest.dev/guide/migration)). Release notes list the rest ([github.com](https://github.com/vitest-dev/vitest/releases)).',
          annotations: [
            { type: 'url_citation', start_index: 50, end_index: 100, url: 'https://vitest.dev/guide/migration', title: 'Migration Guide | Vitest' },
            { type: 'url_citation', start_index: 130, end_index: 191, url: 'https://github.com/vitest-dev/vitest/releases', title: 'Releases · vitest-dev/vitest' },
          ],
        }],
      },
    ],
  };

  it('asks the Responses API to search with the planner key and maps each cited source to a hit', async () => {
    const fetch = vi.fn().mockResolvedValue(json(answer));
    const provider = new OpenAiNativeSearch({ apiKey: 'sk-test', model: 'gpt-5-mini', fetch });

    const outcome = await provider.search('vitest 3 migration', unusedGet);

    const request = sent(fetch);
    expect(request.url).toBe('https://api.openai.com/v1/responses');
    expect(request.method).toBe('POST');
    expect(request.headers.get('authorization')).toBe('Bearer sk-test');
    expect(request.body).toMatchObject({ model: 'gpt-5-mini', tools: [{ type: 'web_search' }], tool_choice: 'required', store: false });
    expect(request.body.input).toContain('vitest 3 migration');
    expect(outcome).toEqual({
      kind: 'hits',
      hits: [
        { title: 'Migration Guide | Vitest', url: 'https://vitest.dev/guide/migration', snippet: 'See the migration guide' },
        { title: 'Releases · vitest-dev/vitest', url: 'https://github.com/vitest-dev/vitest/releases', snippet: 'Release notes list the rest' },
      ],
    });
  });
});

describe('GeminiNativeSearch', () => {
  // Shaped as Gemini's generateContent answers with the google_search tool: the
  // sources are grounding chunks whose uri is Google's redirect and whose title
  // is the site, and each supported sentence names the chunks behind it.
  const answer = {
    candidates: [{
      content: { role: 'model', parts: [{ text: 'Vitest 3 requires Node 18 or later. The migration guide covers breaking changes.' }] },
      groundingMetadata: {
        webSearchQueries: ['vitest 3 migration'],
        groundingChunks: [
          { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA', title: 'vitest.dev' } },
          { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/BBB', title: 'github.com' } },
        ],
        groundingSupports: [
          { segment: { startIndex: 0, endIndex: 35, text: 'Vitest 3 requires Node 18 or later.' }, groundingChunkIndices: [1] },
          { segment: { startIndex: 36, endIndex: 80, text: 'The migration guide covers breaking changes.' }, groundingChunkIndices: [0, 1] },
        ],
      },
    }],
  };

  it('asks generateContent to ground on Google Search and maps each grounding chunk to a hit naming its site', async () => {
    const fetch = vi.fn().mockResolvedValue(json(answer));
    const provider = new GeminiNativeSearch({ apiKey: 'AIza-test', model: 'gemini-2.5-flash', fetch });

    const outcome = await provider.search('vitest 3 migration', unusedGet);

    const request = sent(fetch);
    expect(request.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
    expect(request.method).toBe('POST');
    expect(request.headers.get('x-goog-api-key')).toBe('AIza-test');
    expect(request.body.tools).toEqual([{ google_search: {} }]);
    expect(JSON.stringify(request.body.contents)).toContain('vitest 3 migration');
    expect(outcome).toEqual({
      kind: 'hits',
      hits: [
        { title: 'vitest.dev', url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA', site: 'vitest.dev', snippet: 'The migration guide covers breaking changes.' },
        { title: 'github.com', url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/BBB', site: 'github.com', snippet: 'Vitest 3 requires Node 18 or later.' },
      ],
    });
  });

  it('reaches a custom Gemini endpoint and drops a models/ prefix from the model', async () => {
    const fetch = vi.fn().mockResolvedValue(json(answer));
    const provider = new GeminiNativeSearch({ apiKey: 'k', model: 'models/gemini-2.5-pro', baseUrl: 'https://gemini.proxy.example/', fetch });

    await provider.search('q', unusedGet);

    expect(sent(fetch).url).toBe('https://gemini.proxy.example/v1beta/models/gemini-2.5-pro:generateContent');
  });
});

describe('OpenRouterNativeSearch', () => {
  // Shaped as OpenRouter's chat completions answer with the web plugin: the
  // message's annotations are url_citation objects carrying the page excerpt.
  const answer = {
    choices: [{
      message: {
        role: 'assistant',
        content: 'Hono 4 adds RPC typing [hono.dev](https://hono.dev/docs/guides/rpc).',
        annotations: [
          { type: 'url_citation', url_citation: { url: 'https://hono.dev/docs/guides/rpc', title: 'RPC - Hono', content: 'The RPC feature allows sharing of the API specifications between the server and the client.', start_index: 23, end_index: 68 } },
          { type: 'url_citation', url_citation: { url: 'https://github.com/honojs/hono/releases', title: 'Releases · honojs/hono', start_index: 0, end_index: 0 } },
          { type: 'file', file: { name: 'ignored.pdf' } },
        ],
      },
    }],
  };

  it('turns on the web plugin for the planner model and keeps each citation\'s excerpt as its snippet', async () => {
    const fetch = vi.fn().mockResolvedValue(json(answer));
    const provider = new OpenRouterNativeSearch({ apiKey: 'sk-or-test', model: 'anthropic/claude-sonnet-4', fetch });

    const outcome = await provider.search('hono rpc', unusedGet);

    const request = sent(fetch);
    expect(request.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(request.method).toBe('POST');
    expect(request.headers.get('authorization')).toBe('Bearer sk-or-test');
    expect(request.body).toMatchObject({ model: 'anthropic/claude-sonnet-4', plugins: [{ id: 'web' }] });
    expect(JSON.stringify(request.body.messages)).toContain('hono rpc');
    expect(outcome).toEqual({
      kind: 'hits',
      hits: [
        { title: 'RPC - Hono', url: 'https://hono.dev/docs/guides/rpc', snippet: 'The RPC feature allows sharing of the API specifications between the server and the client.' },
        { title: 'Releases · honojs/hono', url: 'https://github.com/honojs/hono/releases' },
      ],
    });
  });
});

describe('API search provider failures', () => {
  const native = (fetch: ReturnType<typeof vi.fn>, now = () => 1_000) => new OpenAiNativeSearch({ apiKey: 'sk-test', model: 'gpt-5-mini', fetch: fetch as typeof globalThis.fetch, now });

  it('reads a 429 as a push-back that cools the provider down until a later success', async () => {
    let clock = 1_000;
    const fetch = vi.fn().mockResolvedValue(json({ error: { message: 'Rate limit reached' } }, 429));
    const provider = native(fetch, () => clock);

    expect(await provider.search('q', unusedGet)).toEqual({ kind: 'blocked', reason: 'HTTP 429' });
    expect(provider.coolingDown()).toBe(true);
    clock += 30_000;
    expect(provider.coolingDown()).toBe(false);
  });

  it('says a refused key is the user\'s to check, quoting the provider\'s message without its URLs', async () => {
    const fetch = vi.fn().mockResolvedValue(json({ error: { message: 'Incorrect API key provided. See https://platform.openai.com/account/api-keys.' } }, 401));

    const outcome = await native(fetch).search('q', unusedGet);

    expect(outcome).toEqual({ kind: 'error', error: 'OpenAI web search refused the API key (HTTP 401): Incorrect API key provided. See <url>; ask the user to check it' });
    expect(native(fetch).coolingDown()).toBe(false);
  });

  it('never repeats a held key that the provider echoes in its error message', async () => {
    const key = 'BSA-review-secret-1234567890';
    const fetch = vi.fn().mockResolvedValue(json({ message: `rejected credential ${key}` }, 500));

    const outcome = await new BraveSearch({ apiKey: key, fetch }).search('q', unusedGet);

    expect(outcome).toEqual({ kind: 'error', error: 'Brave Search answered HTTP 500: rejected credential <redacted>' });
  });

  it('redacts an echoed key even where the message is clipped', async () => {
    const key = 'sk-proxy-secret-abcdefghijklmnop';
    const fetch = vi.fn().mockResolvedValue(json({ error: { message: `${'x'.repeat(290)} ${key}` } }, 401));

    const outcome = await new SearxngSearch({ apiKey: key, baseUrl: 'https://search.example', fetch }).search('q', unusedGet);

    expect(outcome.kind).toBe('error');
    expect(JSON.stringify(outcome)).not.toContain(key.slice(0, 8));
  });

  it('names the status of any other failure, and does not cool down for it', async () => {
    const fetch = vi.fn().mockResolvedValue(json({ error: { message: 'Tool web_search is not supported with gpt-3.5-turbo.' } }, 400));
    const provider = native(fetch);

    expect(await provider.search('q', unusedGet)).toEqual({ kind: 'error', error: 'OpenAI web search answered HTTP 400: Tool web_search is not supported with gpt-3.5-turbo.' });
    expect(provider.coolingDown()).toBe(false);
  });

  it('reports an unreachable endpoint without its address', async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed: connect ECONNREFUSED 10.0.0.1:443'));

    expect(await native(fetch).search('q', unusedGet)).toEqual({ kind: 'error', error: 'the search endpoint could not be reached' });
  });

  it('answers none for an answer that cites nothing', async () => {
    const fetch = vi.fn().mockResolvedValue(json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'No idea.', annotations: [] }] }] }));

    expect(await native(fetch).search('q', unusedGet)).toEqual({ kind: 'none' });
  });

  it('drops a cited source that is no web page', async () => {
    const fetch = vi.fn().mockResolvedValue(json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'x', annotations: [
      { type: 'url_citation', start_index: 0, end_index: 0, url: 'file:///etc/passwd', title: 'passwd' },
      { type: 'url_citation', start_index: 0, end_index: 0, url: 'javascript:alert(1)', title: 'js' },
    ] }] }] }));

    expect(await native(fetch).search('q', unusedGet)).toEqual({ kind: 'none' });
  });

  it('stops once the caller aborts', async () => {
    const controller = new AbortController();
    const fetch = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')));
    }));
    const pending = native(fetch).search('q', unusedGet, controller.signal);
    controller.abort();

    expect(await pending).toEqual({ kind: 'error', error: 'cancelled before it finished' });
  });
});

describe('BraveSearch', () => {
  // Shaped as the Brave Search API's web search answers: web.results with HTML-marked descriptions.
  const answer = {
    type: 'search',
    web: { results: [
      { title: 'Vitest <strong>Migration</strong> Guide', url: 'https://vitest.dev/guide/migration', description: 'How to migrate to <strong>Vitest 3</strong>.' },
      { title: 'Releases', url: 'https://github.com/vitest-dev/vitest/releases' },
    ] },
  };

  it('sends the query with the subscription token and maps web results', async () => {
    const fetch = vi.fn().mockResolvedValue(json(answer));
    const provider = new BraveSearch({ apiKey: 'BSA-test', fetch });

    const outcome = await provider.search('vitest 3 migration', unusedGet);

    const request = sent(fetch);
    expect(request.url).toBe('https://api.search.brave.com/res/v1/web/search?q=vitest%203%20migration&count=10');
    expect(request.method).toBe('GET');
    expect(request.headers.get('x-subscription-token')).toBe('BSA-test');
    expect(request.headers.get('accept')).toBe('application/json');
    expect(outcome).toEqual({
      kind: 'hits',
      hits: [
        { title: 'Vitest Migration Guide', url: 'https://vitest.dev/guide/migration', snippet: 'How to migrate to Vitest 3.' },
        { title: 'Releases', url: 'https://github.com/vitest-dev/vitest/releases' },
      ],
    });
  });

  it('adds no space where a snippet marks part of a word or a command', async () => {
    const marked = { type: 'search', web: { results: [{ title: 'git <code>clone</code>', url: 'https://git-scm.com/docs/git-clone', description: 'Use <code>--template=</code><var>dir</var> with <span class="hl">Node</span>.js, <kbd>Ctrl</kbd><kbd>K</kbd>.' }] } };
    const outcome = await new BraveSearch({ apiKey: 'BSA-test', fetch: vi.fn().mockResolvedValue(json(marked)) }).search('git', unusedGet);

    expect(outcome).toEqual({ kind: 'hits', hits: [{ title: 'git clone', url: 'https://git-scm.com/docs/git-clone', snippet: 'Use --template=dir with Node.js, Ctrl K.' }] });
  });

  it('never cuts a long snippet inside a character past U+FFFF, which a model request cannot carry', async () => {
    const long = { type: 'search', web: { results: [{ title: 'Emoji', url: 'https://emoji.example/', description: '😀'.repeat(200) }] } };
    const outcome = await new BraveSearch({ apiKey: 'BSA-test', fetch: vi.fn().mockResolvedValue(json(long)) }).search('emoji', unusedGet);

    expect(outcome).toEqual({ kind: 'hits', hits: [{ title: 'Emoji', url: 'https://emoji.example/', snippet: `${'😀'.repeat(149)}…` }] });
  });
});

describe('SearxngSearch', () => {
  const answer = { query: 'q', results: [{ title: 'Hono', url: 'https://hono.dev/', content: 'Web framework built on Web Standards.', engine: 'duckduckgo' }] };

  it('asks the instance for JSON results, with no credential when none is set', async () => {
    const fetch = vi.fn().mockResolvedValue(json(answer));
    const provider = new SearxngSearch({ apiKey: '', baseUrl: 'http://127.0.0.1:8888/', fetch });

    const outcome = await provider.search('hono framework', unusedGet);

    const request = sent(fetch);
    expect(request.url).toBe('http://127.0.0.1:8888/search?q=hono%20framework&format=json');
    expect(request.headers.get('authorization')).toBeNull();
    expect(outcome).toEqual({ kind: 'hits', hits: [{ title: 'Hono', url: 'https://hono.dev/', snippet: 'Web framework built on Web Standards.' }] });
  });

  it('sends a key, when one is set, as a bearer token for the proxy in front of the instance', async () => {
    const fetch = vi.fn().mockResolvedValue(json(answer));

    await new SearxngSearch({ apiKey: 'proxy-token', baseUrl: 'https://search.example.org', fetch }).search('q', unusedGet);

    expect(sent(fetch).headers.get('authorization')).toBe('Bearer proxy-token');
  });
});
