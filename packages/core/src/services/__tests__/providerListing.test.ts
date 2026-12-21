import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AiProvider } from '../../interfaces/IConfig';
import { fetchAllProviderModels } from '../ProviderRouting';
import { VENDORS } from '../apiProviders';

const cacheHome = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../utils/globalDataDir', () => ({ globalDataDir: () => cacheHome.dir }));

/*
 * One listing per vendor, read the same way by the picker catalog, the key
 * check and the built-in runner: each row is the requests a vendor's listing
 * makes and what it makes of the answers, as the vendor documents them.
 */

interface Page {
  url: string;
  /** Headers the request must carry, lowercase. */
  headers: Record<string, string>;
  /** Headers it must not carry. */
  absent?: string[];
  body: unknown;
}

interface Row {
  name: string;
  provider: AiProvider;
  key: string;
  /** The configured endpoint; the vendor's default when absent. */
  baseUrl?: string;
  pages: Page[];
  ids: string[];
}

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const openAiList = (provider: AiProvider, key: string, ids: string[], name = VENDORS[provider].label): Row => ({
  name,
  provider,
  key,
  pages: [{ url: `${VENDORS[provider].defaultBaseUrl}/models`, headers: bearer(key), body: { object: 'list', data: ids.map((id) => ({ id, object: 'model' })) } }],
  ids,
});

const ROWS: Row[] = [
  {
    name: 'Anthropic, an API key in x-api-key, has_more/last_id pages',
    provider: 'anthropic',
    key: 'sk-ant-api03-test',
    pages: [
      {
        url: 'https://api.anthropic.com/v1/models?limit=1000',
        headers: { 'anthropic-version': '2023-06-01', 'x-api-key': 'sk-ant-api03-test' },
        absent: ['authorization'],
        body: { data: [{ id: 'claude-opus-test', display_name: 'Claude Opus' }, { id: 'claude-sonnet-test' }], has_more: true, last_id: 'claude-sonnet-test' },
      },
      {
        url: 'https://api.anthropic.com/v1/models?limit=1000&after_id=claude-sonnet-test',
        headers: { 'anthropic-version': '2023-06-01', 'x-api-key': 'sk-ant-api03-test' },
        body: { data: [{ id: 'claude-haiku-test' }], has_more: false, last_id: 'claude-haiku-test' },
      },
    ],
    ids: ['claude-opus-test', 'claude-sonnet-test', 'claude-haiku-test'],
  },
  {
    name: 'Anthropic, an OAuth token as a bearer, /v1 added to a gateway base',
    provider: 'anthropic',
    key: 'sk-ant-oat01-token',
    baseUrl: 'https://gateway.example/anthropic',
    pages: [{
      url: 'https://gateway.example/anthropic/v1/models?limit=1000',
      headers: { 'anthropic-version': '2023-06-01', authorization: 'Bearer sk-ant-oat01-token' },
      absent: ['x-api-key'],
      body: { data: [{ id: 'claude-opus-test' }], has_more: false },
    }],
    ids: ['claude-opus-test'],
  },
  openAiList('openai', 'sk-openai', ['gpt-test', 'o-test']),
  // Asked of /models/user, which refuses a key it does not know, where the public /models answers any (#310 F4).
  {
    ...openAiList('openrouter', 'sk-or', ['openai/gpt-test', 'anthropic/claude-test']),
    pages: [{ url: `${VENDORS.openrouter.defaultBaseUrl}/models/user`, headers: bearer('sk-or'), body: { object: 'list', data: [{ id: 'openai/gpt-test', object: 'model' }, { id: 'anthropic/claude-test', object: 'model' }] } }],
  },
  {
    name: 'Gemini, the key in x-goog-api-key, nextPageToken pages, generateContent models only, pro first',
    provider: 'google',
    key: 'gem-key',
    pages: [
      {
        url: 'https://generativelanguage.googleapis.com/v1beta/models',
        headers: { 'x-goog-api-key': 'gem-key' },
        body: {
          models: [
            { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1048576, outputTokenLimit: 65536 },
            { name: 'models/embedding-001', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] },
          ],
          nextPageToken: 'page-2',
        },
      },
      {
        url: 'https://generativelanguage.googleapis.com/v1beta/models?pageToken=page-2',
        headers: { 'x-goog-api-key': 'gem-key' },
        body: { models: [{ name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] }] },
      },
    ],
    ids: ['gemini-2.5-pro', 'gemini-2.5-flash'],
  },
  {
    name: 'Cohere, {models, next_page_token}, chat endpoints only',
    provider: 'cohere',
    key: 'co-key',
    pages: [
      {
        url: 'https://api.cohere.com/v1/models?page_size=1000&endpoint=chat',
        headers: bearer('co-key'),
        body: { models: [{ name: 'command-a-test', endpoints: ['chat'] }, { name: 'embed-test', endpoints: ['embed'] }], next_page_token: 'tok-2' },
      },
      {
        url: 'https://api.cohere.com/v1/models?page_size=1000&endpoint=chat&page_token=tok-2',
        headers: bearer('co-key'),
        body: { models: [{ name: 'command-r-test', default_endpoints: ['chat'] }], next_page_token: '' },
      },
    ],
    ids: ['command-a-test', 'command-r-test'],
  },
  {
    name: 'DeepInfra, listed beside /openai, chat-tagged models only',
    provider: 'deepinfra',
    key: 'di-key',
    pages: [{
      url: 'https://api.deepinfra.com/v1/models',
      headers: bearer('di-key'),
      body: { data: [{ id: 'meta/llama-test', metadata: { tags: ['chat'] } }, { id: 'baai/embed-test', metadata: { tags: ['embeddings'] } }, { id: 'untagged-test' }] },
    }],
    ids: ['meta/llama-test', 'untagged-test'],
  },
  {
    name: 'SiliconFlow, sub_type=chat',
    provider: 'siliconflow',
    key: 'sf-key',
    pages: [{ url: 'https://api.siliconflow.cn/v1/models?sub_type=chat', headers: bearer('sf-key'), body: { object: 'list', data: [{ id: 'Qwen/Qwen3-test' }] } }],
    ids: ['Qwen/Qwen3-test'],
  },
  openAiList('kimi', 'kimi-key', ['kimi-k2-test']),
  openAiList('minimax', 'mm-key', ['MiniMax-M2-test']),
  openAiList('novita', 'nv-key', ['deepseek/deepseek-v3-test']),
  openAiList('groq', 'gq-key', ['llama-test']),
  openAiList('xai', 'xai-key', ['grok-test']),
  {
    name: 'Mistral, a bare array',
    provider: 'mistral',
    key: 'ms-key',
    pages: [{ url: 'https://api.mistral.ai/v1/models', headers: bearer('ms-key'), body: [{ id: 'mistral-large-test' }, { id: 'codestral-test' }] }],
    ids: ['mistral-large-test', 'codestral-test'],
  },
  openAiList('mistral', 'ms-key', ['mistral-small-test'], 'Mistral, {data}'),
  {
    name: 'Together, a bare array',
    provider: 'together',
    key: 'tg-key',
    pages: [{ url: 'https://api.together.xyz/v1/models', headers: bearer('tg-key'), body: [{ id: 'meta-llama/Llama-test', display_name: 'Llama' }] }],
    ids: ['meta-llama/Llama-test'],
  },
  openAiList('deepseek', 'ds-key', ['deepseek-chat', 'deepseek-reasoner']),
  openAiList('fireworks', 'fw-key', ['accounts/fireworks/models/test']),
  openAiList('cerebras', 'cb-key', ['llama-cerebras-test']),
  openAiList('stepfun', 'sp-key', ['step-test']),
  {
    name: 'a generic OpenAI-compatible endpoint, asked with no key',
    provider: 'openai_compatible',
    key: '',
    baseUrl: 'http://localhost:11434/v1/',
    pages: [{ url: 'http://localhost:11434/v1/models', headers: {}, absent: ['authorization'], body: { data: [{ id: 'llama3' }, { id: 'qwen3:8b' }] } }],
    ids: ['llama3', 'qwen3:8b'],
  },
  // Zhipu, Qwen, Hunyuan, Doubao, Baichuan and Yi have no list endpoint: none is asked (noListProviders.test.ts).
];

function headersOf(init?: RequestInit): Record<string, string> {
  return Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
}

/** A vendor that answers each page it documents, refuses a request missing its headers, and knows no other URL. */
function vendor(pages: Page[], asked: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    asked.push(url);
    const page = pages.find((p) => p.url === url);
    if (!page) return new Response('{}', { status: 404, statusText: 'Not Found' });
    const headers = headersOf(init);
    const carries = Object.entries(page.headers).every(([k, v]) => headers[k] === v) && !(page.absent ?? []).some((k) => k in headers);
    if (!carries) return new Response('{}', { status: 401, statusText: 'Unauthorized' });
    return new Response(JSON.stringify(page.body), { status: 200 });
  }) as unknown as typeof fetch;
}

function listOne(row: Pick<Row, 'provider' | 'key' | 'baseUrl'>, fetchImpl?: typeof fetch) {
  const baseUrl = row.baseUrl ?? VENDORS[row.provider].defaultBaseUrl;
  return fetchAllProviderModels({
    apiKeys: row.key ? { [row.provider]: row.key } : {},
    baseUrls: baseUrl ? { [row.provider]: baseUrl } : {},
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

describe('each vendor\'s listing', () => {
  it.each(ROWS.map((row) => [row.name, row] as const))('%s', async (_name, row) => {
    const asked: string[] = [];
    const { models, errors } = await listOne(row, vendor(row.pages, asked));
    expect(errors).toEqual({});
    expect(asked).toEqual(row.pages.map((p) => p.url));
    expect(models[row.provider]?.map((m) => m.id)).toEqual(row.ids);
  });

  it('keeps what a listing states about a model: Gemini\'s window and reply cap, Anthropic\'s display name', async () => {
    const gemini = ROWS.find((row) => row.provider === 'google')!;
    const anthropic = ROWS.find((row) => row.provider === 'anthropic')!;
    const flash = (await listOne(gemini, vendor(gemini.pages))).models.google?.find((m) => m.id === 'gemini-2.5-flash');
    expect(flash).toMatchObject({ name: 'Gemini 2.5 Flash', contextLength: 1048576, maxOutputTokens: 65536 });
    const opus = (await listOne(anthropic, vendor(anthropic.pages))).models.anthropic?.[0];
    expect(opus).toMatchObject({ id: 'claude-opus-test', name: 'Claude Opus' });
  });
});

describe('a listing that fails', () => {
  const refusing = (status: number, statusText: string) => (async () => new Response('{"error":{"message":"API key not valid"}}', { status, statusText })) as unknown as typeof fetch;

  // Bug: Gemini's listing answered [] on a refusal, so a bad key showed as a short list.
  it('reports a Gemini key the API refuses, with its HTTP status', async () => {
    const { models, errors } = await listOne({ provider: 'google', key: 'gem-bad' }, refusing(403, 'Forbidden'));
    expect(models.google).toEqual([]);
    expect(errors.google).toMatch(/403/);
  });

  it('reports a Gemini endpoint that cannot be reached', async () => {
    const unreachable = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    const { errors } = await listOne({ provider: 'google', key: 'gem-key' }, unreachable);
    expect(errors.google).toMatch(/fetch failed/);
  });

  it.each(['openai', 'anthropic', 'cohere', 'deepinfra', 'google'] as const)('reports %s refusing the key with its HTTP status', async (provider) => {
    const { errors } = await listOne({ provider, key: 'bad' }, refusing(401, 'Unauthorized'));
    expect(errors[provider]).toMatch(/401/);
  });

  it('fails a 200 answer that holds no model list rather than listing nothing', async () => {
    const odd = (async () => new Response(JSON.stringify({ unexpected: true }), { status: 200 })) as unknown as typeof fetch;
    const { errors } = await listOne({ provider: 'openai', key: 'k' }, odd);
    expect(errors.openai).toMatch(/response/);
  });
});

describe('the listing cache', () => {
  const asked: string[] = [];
  beforeEach(() => {
    cacheHome.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-listing-cache-'));
    asked.length = 0;
    // The platform fetch, so the file cache is in play.
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      asked.push(String(input instanceof Request ? input.url : input));
      const key = headersOf(init).authorization?.replace(/^Bearer /, '') ?? '';
      return new Response(JSON.stringify({ data: [{ id: `model-for-key-ending-${key.slice(-1)}` }] }), { status: 200 });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(cacheHome.dir, { recursive: true, force: true });
  });

  it('serves a key\'s list again within the hour without asking', async () => {
    await listOne({ provider: 'openai', key: 'key-a' });
    const { models } = await listOne({ provider: 'openai', key: 'key-a' });
    expect(models.openai?.map((m) => m.id)).toEqual(['model-for-key-ending-a']);
    expect(asked).toHaveLength(1);
  });

  // Bug: the cache was keyed by the base URL alone, so a second key read the first key's list.
  it('never serves one key\'s list to another key at the same endpoint', async () => {
    await listOne({ provider: 'openai', key: 'key-a' });
    const { models } = await listOne({ provider: 'openai', key: 'key-b' });
    expect(models.openai?.map((m) => m.id)).toEqual(['model-for-key-ending-b']);
    expect(asked).toHaveLength(2);
  });

  it('never serves one vendor\'s list to another at the same endpoint', async () => {
    await listOne({ provider: 'openai', key: 'key-a', baseUrl: 'https://gateway.example/v1' });
    const { models } = await listOne({ provider: 'groq', key: 'key-a', baseUrl: 'https://gateway.example/v1' });
    expect(models.groq?.map((m) => m.id)).toEqual(['model-for-key-ending-a']);
    expect(asked).toHaveLength(2);
  });

  it('writes no key into a cache file\'s name or body', async () => {
    await listOne({ provider: 'openai', key: 'sk-secret-key-material' });
    const files = fs.readdirSync(cacheHome.dir);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(file).not.toContain('material');
      expect(fs.readFileSync(path.join(cacheHome.dir, file), 'utf8')).not.toContain('material');
    }
  });
});
