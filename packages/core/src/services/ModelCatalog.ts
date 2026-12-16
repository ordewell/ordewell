import * as fs from "fs";
import * as path from "path";
import type { AiProvider } from "../interfaces/IConfig";
import { globalDataDir } from "../utils/globalDataDir";
export interface CatalogModel {
  id: string;
  name: string;
  description: string;
  pricing: { prompt: string; completion: string };
  contextLength: number;
  /** The longest reply the catalog says the model is served with, when it says. */
  maxOutputTokens?: number;
  /** Whether the model takes tool definitions, when the catalog lists what it takes. */
  tools?: boolean;
  /** Whether the model reasons, when a source says (models.dev; see ModelDetails). */
  reasoning?: boolean;
  /** Effort levels a reasoning model takes, when a source lists them. */
  efforts?: string[];
  /** USD per million tokens, when a source states them. */
  cachePricing?: { read?: number; write?: number };
  /**
   * What the model reads (`text`, `image`, `pdf`, and any other a source
   * names), when a source lists it. Absent: unknown, never text alone.
   */
  inputs?: string[];
}

interface OpenRouterModel {
  id: string;
  name?: string;
  title?: string;
  /** Novita's human-readable name; `title` merely repeats the id. */
  display_name?: string;
  description?: string;
  pricing?: { prompt?: unknown; completion?: unknown };
  context_length?: number;
  // Other OpenAI-compatible servers name the window their own way: Groq
  // context_window, Mistral max_context_length, vLLM max_model_len, Novita
  // context_size.
  context_window?: number;
  max_context_length?: number;
  max_model_len?: number;
  context_size?: number;
  /** The provider OpenRouter routes to by default, and the reply cap it serves. */
  top_provider?: { max_completion_tokens?: number | null };
  /** Groq and DeepSeek state the reply cap top-level. */
  max_completion_tokens?: number | null;
  max_output_tokens?: number | null;
  supported_parameters?: string[];
  architecture?: { input_modalities?: unknown };
  /** Kimi's listing names what the model reads and whether it reasons. */
  supports_image_in?: boolean;
  supports_video_in?: boolean;
  supports_reasoning?: boolean;
  /** Mistral's listing says whether the model reads images and reasons. */
  capabilities?: { vision?: boolean; reasoning?: boolean };
}

// OpenRouter's `file` input is its PDF input: the one file type it reads.
const OPENROUTER_INPUTS: Readonly<Record<string, string>> = { file: 'pdf' };

function flaggedInputs(m: OpenRouterModel): string[] | undefined {
  const out: string[] = [];
  if (m.supports_image_in === true || m.capabilities?.vision === true) out.push('image');
  if (m.supports_video_in === true) out.push('video');
  return out.length > 0 ? out : undefined;
}

/**
 * What a model reads, as a source lists it, lowercase and once each; undefined
 * for a list that is absent, empty or not a list of words, since a source that
 * names none has not said the model reads text alone.
 */
export function listedInputs(value: unknown, rename: Readonly<Record<string, string>> = {}): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') continue;
    const word = item.trim().toLowerCase();
    const input = rename[word] ?? word;
    if (!out.includes(input)) out.push(input);
  }
  return out.length > 0 ? out : undefined;
}

/** The first positive window a listing entry states, or 0 for none. */
function statedWindow(m: OpenRouterModel): number {
  for (const value of [m.context_length, m.context_window, m.max_context_length, m.max_model_len, m.context_size]) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  return 0;
}

/** The listing's own name: `display_name` first (Novita), then `name`, `title`, else the id. */
function statedName(m: OpenRouterModel): string {
  for (const value of [m.display_name, m.name, m.title]) {
    if (typeof value === 'string' && value !== '') return value;
  }
  return m.id;
}

/** A listing states prices as strings; nested objects (Novita's live shape) are not used. */
function statedPrice(value: unknown): string {
  return typeof value === 'string' ? value : '?';
}

function statedMaxOutput(m: OpenRouterModel): number | undefined {
  for (const value of [m.top_provider?.max_completion_tokens, m.max_completion_tokens, m.max_output_tokens]) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

interface AnthropicModelsPage {
  data: { id?: string; display_name?: string }[];
  has_more?: boolean;
  last_id?: string | null;
}

/** One 200 page: `data` must be a list, or the response is a failed fetch, not an empty catalog. */
async function anthropicModelsPage(response: Response): Promise<AnthropicModelsPage> {
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw new Error('Failed to fetch models: invalid response body');
  }
  if (raw === null || typeof raw !== 'object' || !Array.isArray((raw as AnthropicModelsPage).data)) {
    throw new Error('Failed to fetch models: invalid response body');
  }
  return raw as AnthropicModelsPage;
}

const ANTHROPIC_BASE_URL = 'https://api.anthropic.com/v1';
const ANTHROPIC_VERSION = '2023-06-01';
/** Pages of up to 1000 models: far more than the catalog holds, so only a runaway reaches it. */
const ANTHROPIC_MAX_PAGES = 10;

interface CohereModelsPage {
  models?: {
    name?: unknown;
    context_length?: unknown;
    endpoints?: unknown;
    default_endpoints?: unknown;
  }[];
  next_page_token?: unknown;
}

/** Cohere lists every model kind; only entries that name `chat` among their endpoints serve chat. */
function cohereServesChat(m: { endpoints?: unknown; default_endpoints?: unknown }): boolean {
  const endpoints = [
    ...(Array.isArray(m.endpoints) ? m.endpoints : []),
    ...(Array.isArray(m.default_endpoints) ? m.default_endpoints : []),
  ];
  return endpoints.includes('chat');
}

const COHERE_BASE_URL = 'https://api.cohere.com/v1';
/** With page_size=1000, ten pages is far more than the catalog holds. */
const COHERE_MAX_PAGES = 10;

interface DeepInfraMetadata {
  description?: unknown;
  context_length?: unknown;
  max_tokens?: unknown;
  pricing?: { input_tokens?: unknown; output_tokens?: unknown; cache_read_tokens?: unknown };
  tags?: unknown;
}

interface DeepInfraModel {
  id?: unknown;
  metadata?: DeepInfraMetadata;
}

const DEEPINFRA_BASE_URL = 'https://api.deepinfra.com/v1/openai';
const SILICONFLOW_BASE_URL = 'https://api.siliconflow.cn/v1';

/** DeepInfra lists models beside its chat endpoint, not under it. */
function deepinfraModelsUrl(baseUrl?: string): string {
  const base = (baseUrl || DEEPINFRA_BASE_URL).replace(/\/+$/, '');
  return base.endsWith('/openai') ? `${base.slice(0, -'/openai'.length)}/models` : `${base}/models`;
}

/** Catalog prices are USD per token; DeepInfra's listing gives USD per million. */
function perTokenPrice(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? String(value / 1_000_000)
    : '?';
}

function positiveWindow(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

const CACHE_KEY = 'model-catalog';
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
/**
 * Raised whenever a reader changes what it makes of a listing, so a list an
 * older one cached is fetched anew rather than served: 0.17.3, which wrote
 * none, read Cohere's as empty and DeepInfra's and SiliconFlow's unfiltered.
 */
const CACHE_FORMAT = 2;

function storageKey(baseUrl: string): string {
  return `${CACHE_KEY}:${baseUrl}`;
}

/**
 * The Anthropic REST base: the SDK appends `/v1/messages`, so a configured
 * URL may or may not already end in `/v1`; `/models` lives under `/v1` either way.
 */
function anthropicBaseUrl(baseUrl?: string): string {
  const url = (baseUrl || ANTHROPIC_BASE_URL).replace(/\/+$/, '');
  return url.endsWith('/v1') ? url : `${url}/v1`;
}

/**
 * Cache keys a configured base URL may be stored under. Anthropic is the one
 * provider whose fetch stores under the normalized `/v1` URL while the user may
 * have configured the URL without it, so only Anthropic also aliases the URL as
 * given; every other provider stores under the raw URL alone.
 */
function storageKeys(baseUrl?: string, provider?: AiProvider): string[] {
  if (provider === 'anthropic') {
    const canonical = anthropicBaseUrl(baseUrl);
    const given = baseUrl ? baseUrl.replace(/\/+$/, '') : canonical;
    return given === canonical ? [storageKey(canonical)] : [storageKey(canonical), storageKey(given)];
  }
  const url = (baseUrl || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
  return [storageKey(url)];
}

function globalCacheDir(): string {
  return globalDataDir();
}

export class ModelCatalog {
  private static async fetchOpenAiList(
    apiKey: string,
    listUrl: string,
    cacheBaseUrl: string,
    fetchImpl?: typeof fetch,
  ): Promise<CatalogModel[]> {
    // An injected fetch means the resolver owns caching — bypass the file cache
    // so callers (and tests) get exactly what the seam returns.
    const useFileCache = !fetchImpl;
    if (useFileCache) {
      const cached = this.readCache(storageKey(cacheBaseUrl));
      if (cached) {
        try {
          return JSON.parse(cached) as CatalogModel[];
        } catch { /* empty */ }
      }
    }

    // OpenRouter's /models endpoint is public, so the catalog can be fetched
    // without a key. Only send Authorization when we actually have one.
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const response = await (fetchImpl ?? fetch)(listUrl, { headers });

    if (!response.ok) {
      throw new Error(`Failed to fetch models: ${response.status} ${response.statusText}`);
    }

    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new Error('Failed to fetch models: invalid response body');
    }
    let data: OpenRouterModel[];
    if (Array.isArray(raw)) {
      data = raw as OpenRouterModel[];
    } else if (raw !== null && typeof raw === 'object' && Array.isArray((raw as { data?: unknown }).data)) {
      data = (raw as { data: OpenRouterModel[] }).data;
    } else {
      throw new Error('Failed to fetch models: unexpected response (no data list)');
    }
    const models: CatalogModel[] = [];
    for (const m of data) {
      if (m === null || typeof m !== 'object' || typeof m.id !== 'string' || m.id === '') continue;
      const inputs = listedInputs(m.architecture?.input_modalities, OPENROUTER_INPUTS) ?? flaggedInputs(m);
      const maxOutput = statedMaxOutput(m);
      const reasoning = typeof m.supports_reasoning === 'boolean' ? m.supports_reasoning : m.capabilities?.reasoning;
      models.push({
        id: m.id,
        name: statedName(m),
        description: m.description ?? '',
        pricing: {
          prompt: statedPrice(m.pricing?.prompt),
          completion: statedPrice(m.pricing?.completion),
        },
        contextLength: statedWindow(m),
        ...(maxOutput !== undefined ? { maxOutputTokens: maxOutput } : {}),
        ...(Array.isArray(m.supported_parameters) ? { tools: m.supported_parameters.includes('tools') } : {}),
        ...(typeof reasoning === 'boolean' ? { reasoning } : {}),
        ...(inputs ? { inputs } : {}),
      });
    }

    if (useFileCache) this.writeCache(storageKey(cacheBaseUrl), models);
    return models;
  }

  static async fetchModels(apiKey: string, baseUrl?: string, fetchImpl?: typeof fetch): Promise<CatalogModel[]> {
    const url = (baseUrl || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
    return this.fetchOpenAiList(apiKey, `${url}/models`, url, fetchImpl);
  }

  /** SiliconFlow's list takes `?sub_type=chat`; without it image and audio models clutter the picker. */
  static async fetchSiliconFlowModels(apiKey: string, baseUrl?: string, fetchImpl?: typeof fetch): Promise<CatalogModel[]> {
    const url = (baseUrl || SILICONFLOW_BASE_URL).replace(/\/+$/, '');
    return this.fetchOpenAiList(apiKey, `${url}/models?sub_type=chat`, url, fetchImpl);
  }

  /**
   * Anthropic's `GET /v1/models`: it wants `anthropic-version` (a request
   * without it is a 400 before the key is read), the key in `x-api-key` (an
   * OAuth token, `sk-ant-oat…`, is a bearer instead; never both), and answers
   * a page at a time, `has_more` with `last_id` to ask the next from.
   */
  static async fetchAnthropicModels(apiKey: string, baseUrl?: string, fetchImpl?: typeof fetch): Promise<CatalogModel[]> {
    const url = anthropicBaseUrl(baseUrl);
    const useFileCache = !fetchImpl;
    if (useFileCache) {
      const cached = this.readCache(storageKey(url));
      if (cached) {
        try {
          return JSON.parse(cached) as CatalogModel[];
        } catch { /* empty */ }
      }
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'anthropic-version': ANTHROPIC_VERSION,
    };
    if (apiKey.startsWith('sk-ant-oat')) headers.Authorization = `Bearer ${apiKey}`;
    else headers['x-api-key'] = apiKey;

    const doFetch = fetchImpl ?? fetch;
    const models: CatalogModel[] = [];
    const seenIds = new Set<string>();
    let afterId: string | undefined;
    for (let page = 0; page < ANTHROPIC_MAX_PAGES; page++) {
      const query = `limit=1000${afterId ? `&after_id=${encodeURIComponent(afterId)}` : ''}`;
      const response = await doFetch(`${url}/models?${query}`, { headers });
      if (!response.ok) {
        throw new Error(`Failed to fetch models: ${response.status} ${response.statusText}`);
      }
      const body = await anthropicModelsPage(response);
      for (const m of body.data) {
        if (typeof m?.id !== 'string' || m.id === '') continue;
        if (seenIds.has(m.id)) continue;
        seenIds.add(m.id);
        models.push({
          id: m.id,
          name: typeof m.display_name === 'string' && m.display_name !== '' ? m.display_name : m.id,
          description: '',
          pricing: { prompt: '?', completion: '?' },
          contextLength: 0,
        });
      }
      const next = body.last_id;
      if (body.has_more !== true || typeof next !== 'string' || next === '' || next === afterId) break;
      afterId = next;
    }

    if (useFileCache) this.writeCache(storageKey(url), models);
    return models;
  }

  /**
   * Cohere's `GET /v1/models`: a bearer key, `page_size` up to 1000, and a
   * `next_page_token` cursor (20 a page by default).
   */
  static async fetchCohereModels(apiKey: string, baseUrl?: string, fetchImpl?: typeof fetch): Promise<CatalogModel[]> {
    const url = (baseUrl || COHERE_BASE_URL).replace(/\/+$/, '');
    const useFileCache = !fetchImpl;
    if (useFileCache) {
      const cached = this.readCache(storageKey(url));
      if (cached) {
        try {
          return JSON.parse(cached) as CatalogModel[];
        } catch { /* empty */ }
      }
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };
    const doFetch = fetchImpl ?? fetch;
    const models: CatalogModel[] = [];
    const seenIds = new Set<string>();
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < COHERE_MAX_PAGES; page++) {
      const query = `page_size=1000&endpoint=chat${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ''}`;
      const response = await doFetch(`${url}/models?${query}`, { headers });
      if (!response.ok) {
        throw new Error(`Failed to fetch models: ${response.status} ${response.statusText}`);
      }
      let body: CohereModelsPage;
      try {
        const raw = await response.json();
        if (raw === null || typeof raw !== 'object' || !Array.isArray((raw as CohereModelsPage).models)) {
          throw new Error('invalid');
        }
        body = raw as CohereModelsPage;
      } catch {
        throw new Error('Failed to fetch models: invalid response body');
      }
      for (const m of body.models ?? []) {
        if (typeof m?.name !== 'string' || m.name === '') continue;
        if (!cohereServesChat(m)) continue;
        if (seenIds.has(m.name)) continue;
        seenIds.add(m.name);
        models.push({
          id: m.name,
          name: m.name,
          description: '',
          pricing: { prompt: '?', completion: '?' },
          contextLength: positiveWindow(m.context_length) ?? 0,
        });
      }
      const next = body.next_page_token;
      if (typeof next !== 'string' || next === '' || seenTokens.has(next)) break;
      seenTokens.add(next);
      pageToken = next;
    }

    if (useFileCache) this.writeCache(storageKey(url), models);
    return models;
  }

  /**
   * DeepInfra's `GET /v1/models`: bearer optional, prices in USD per million,
   * metadata.tags naming chat when the model serves chat (absent means unknown).
   */
  static async fetchDeepInfraModels(apiKey: string, baseUrl?: string, fetchImpl?: typeof fetch): Promise<CatalogModel[]> {
    const base = (baseUrl || DEEPINFRA_BASE_URL).replace(/\/+$/, '');
    const useFileCache = !fetchImpl;
    if (useFileCache) {
      const cached = this.readCache(storageKey(base));
      if (cached) {
        try {
          return JSON.parse(cached) as CatalogModel[];
        } catch { /* empty */ }
      }
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const response = await (fetchImpl ?? fetch)(deepinfraModelsUrl(base), { headers });
    if (!response.ok) {
      throw new Error(`Failed to fetch models: ${response.status} ${response.statusText}`);
    }
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new Error('Failed to fetch models: invalid response body');
    }
    if (raw === null || typeof raw !== 'object' || !Array.isArray((raw as { data?: unknown }).data)) {
      throw new Error('Failed to fetch models: unexpected response (no data list)');
    }
    const data = (raw as { data: DeepInfraModel[] }).data;
    const models: CatalogModel[] = [];
    for (const m of data) {
      if (m === null || typeof m !== 'object' || typeof m.id !== 'string' || m.id === '') continue;
      const metadata: DeepInfraMetadata = m.metadata && typeof m.metadata === 'object' ? m.metadata : {};
      if (Array.isArray(metadata.tags) && !metadata.tags.includes('chat')) continue;
      const pricing = metadata.pricing && typeof metadata.pricing === 'object' ? metadata.pricing : {};
      models.push({
        id: m.id,
        name: m.id,
        description: typeof metadata.description === 'string' ? metadata.description : '',
        pricing: {
          prompt: perTokenPrice(pricing.input_tokens),
          completion: perTokenPrice(pricing.output_tokens),
        },
        contextLength: positiveWindow(metadata.context_length) ?? positiveWindow(metadata.max_tokens) ?? 0,
      });
    }

    if (useFileCache) this.writeCache(storageKey(base), models);
    return models;
  }

  /**
   * Delete the on-disk catalog cache for a base URL so the next fetch re-runs.
   * Used by the resolver's `invalidate()` in production (no injected fetch);
   * best-effort — a missing file or unreadable dir is a no-op.
   */
  static clearCache(baseUrl?: string, provider?: AiProvider): void {
    try {
      const cacheDir = globalCacheDir();
      for (const key of storageKeys(baseUrl, provider)) {
        const cacheFile = path.join(cacheDir, `${key.replace(/[:/]/g, '_')}.json`);
        if (fs.existsSync(cacheFile)) fs.rmSync(cacheFile);
      }
    } catch { /* empty */ }
  }

  /**
   * The catalog last fetched for a base URL and still on disk, however old;
   * null when none is. Reads only, so it never waits on the network. A key's
   * catalog lists what that account is served, which a cached list of any age
   * says as well as a fresh one: a changed key clears it (`clearCache`).
   */
  static held(baseUrl?: string, provider?: AiProvider): CatalogModel[] | null {
    for (const key of storageKeys(baseUrl, provider)) {
      const cached = this.readCache(key, Infinity);
      if (!cached) continue;
      try {
        return JSON.parse(cached) as CatalogModel[];
      } catch { /* try the next key */ }
    }
    return null;
  }

  private static readCache(key: string, ttlMs: number = CACHE_TTL_MS): string | null {
    try {
      const cacheDir = globalCacheDir();
      const cacheFile = path.join(cacheDir, `${key.replace(/[:/]/g, '_')}.json`);
      if (!fs.existsSync(cacheFile)) return null;
      const raw = fs.readFileSync(cacheFile, 'utf8');
      const data = JSON.parse(raw);
      if (data.format !== CACHE_FORMAT || Date.now() - data.cachedAt > ttlMs) return null;
      return JSON.stringify(data.models);
    } catch {
      return null;
    }
  }

  private static writeCache(key: string, models: CatalogModel[]): void {
    try {
      const cacheDir = globalCacheDir();
      fs.mkdirSync(cacheDir, { recursive: true });
      const cacheFile = path.join(cacheDir, `${key.replace(/[:/]/g, '_')}.json`);
      fs.writeFileSync(
        cacheFile,
        JSON.stringify({ models, cachedAt: Date.now(), format: CACHE_FORMAT }, null, 2)
      );
    } catch { /* empty */ }
  }
}
