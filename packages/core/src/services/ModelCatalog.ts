import * as fs from "fs";
import * as path from "path";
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
  name: string;
  description?: string;
  pricing?: { prompt: string; completion: string };
  context_length?: number;
  // Other OpenAI-compatible servers name the window their own way: Groq
  // context_window, Mistral max_context_length, vLLM max_model_len.
  context_window?: number;
  max_context_length?: number;
  max_model_len?: number;
  /** The provider OpenRouter routes to by default, and the reply cap it serves. */
  top_provider?: { max_completion_tokens?: number | null };
  supported_parameters?: string[];
  architecture?: { input_modalities?: unknown };
}

// OpenRouter's `file` input is its PDF input: the one file type it reads.
const OPENROUTER_INPUTS: Readonly<Record<string, string>> = { file: 'pdf' };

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
  for (const value of [m.context_length, m.context_window, m.max_context_length, m.max_model_len]) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  return 0;
}

interface AnthropicModelsPage {
  data?: { id?: string; display_name?: string }[];
  has_more?: boolean;
  last_id?: string | null;
}

const ANTHROPIC_BASE_URL = 'https://api.anthropic.com/v1';
const ANTHROPIC_VERSION = '2023-06-01';
/** Pages of up to 1000 models: far more than the catalog holds, so only a runaway reaches it. */
const ANTHROPIC_MAX_PAGES = 10;

const CACHE_KEY = 'model-catalog';
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

function storageKey(baseUrl: string): string {
  return `${CACHE_KEY}:${baseUrl}`;
}

function globalCacheDir(): string {
  return globalDataDir();
}

export class ModelCatalog {
  static async fetchModels(apiKey: string, baseUrl?: string, fetchImpl?: typeof fetch): Promise<CatalogModel[]> {
    const url = (baseUrl || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
    // An injected fetch means the resolver owns caching — bypass the file cache
    // so callers (and tests) get exactly what the seam returns.
    const useFileCache = !fetchImpl;
    if (useFileCache) {
      const cached = this.readCache(storageKey(url));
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
    const response = await (fetchImpl ?? fetch)(`${url}/models`, { headers });

    if (!response.ok) {
      throw new Error(`Failed to fetch models: ${response.status} ${response.statusText}`);
    }

    const data = (await response.json()) as { data?: OpenRouterModel[] };
    const models: CatalogModel[] = (data.data ?? []).map((m) => {
      const inputs = listedInputs(m.architecture?.input_modalities, OPENROUTER_INPUTS);
      return {
        id: m.id,
        name: m.name,
        description: m.description ?? '',
        pricing: {
          prompt: m.pricing?.prompt ?? '?',
          completion: m.pricing?.completion ?? '?',
        },
        contextLength: statedWindow(m),
        ...(typeof m.top_provider?.max_completion_tokens === 'number' && m.top_provider.max_completion_tokens > 0
          ? { maxOutputTokens: m.top_provider.max_completion_tokens }
          : {}),
        ...(Array.isArray(m.supported_parameters) ? { tools: m.supported_parameters.includes('tools') } : {}),
        ...(inputs ? { inputs } : {}),
      };
    });

    if (useFileCache) this.writeCache(storageKey(url), models);
    return models;
  }

  /**
   * Anthropic's `GET /v1/models`: it wants `anthropic-version` (a request
   * without it is a 400 before the key is read), the key in `x-api-key` (an
   * OAuth token, `sk-ant-oat…`, is a bearer instead; never both), and answers
   * a page at a time, `has_more` with `last_id` to ask the next from.
   */
  static async fetchAnthropicModels(apiKey: string, baseUrl?: string, fetchImpl?: typeof fetch): Promise<CatalogModel[]> {
    const url = (baseUrl || ANTHROPIC_BASE_URL).replace(/\/+$/, '');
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
    let afterId: string | undefined;
    for (let page = 0; page < ANTHROPIC_MAX_PAGES; page++) {
      const query = `limit=1000${afterId ? `&after_id=${encodeURIComponent(afterId)}` : ''}`;
      const response = await doFetch(`${url}/models?${query}`, { headers });
      if (!response.ok) {
        throw new Error(`Failed to fetch models: ${response.status} ${response.statusText}`);
      }
      const body = (await response.json()) as AnthropicModelsPage;
      for (const m of body.data ?? []) {
        if (typeof m?.id !== 'string' || m.id === '') continue;
        models.push({
          id: m.id,
          name: m.display_name || m.id,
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
   * Delete the on-disk catalog cache for a base URL so the next fetch re-runs.
   * Used by the resolver's `invalidate()` in production (no injected fetch);
   * best-effort — a missing file or unreadable dir is a no-op.
   */
  static clearCache(baseUrl?: string): void {
    try {
      const url = (baseUrl || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
      const key = storageKey(url);
      const cacheDir = globalCacheDir();
      const cacheFile = path.join(cacheDir, `${key.replace(/[:/]/g, '_')}.json`);
      if (fs.existsSync(cacheFile)) fs.rmSync(cacheFile);
    } catch { /* empty */ }
  }

  /**
   * The catalog last fetched for a base URL and still on disk, however old;
   * null when none is. Reads only, so it never waits on the network. A key's
   * catalog lists what that account is served, which a cached list of any age
   * says as well as a fresh one: a changed key clears it (`clearCache`).
   */
  static held(baseUrl?: string): CatalogModel[] | null {
    const url = (baseUrl || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
    const cached = this.readCache(storageKey(url), Infinity);
    if (!cached) return null;
    try {
      return JSON.parse(cached) as CatalogModel[];
    } catch {
      return null;
    }
  }

  private static readCache(key: string, ttlMs: number = CACHE_TTL_MS): string | null {
    try {
      const cacheDir = globalCacheDir();
      const cacheFile = path.join(cacheDir, `${key.replace(/[:/]/g, '_')}.json`);
      if (!fs.existsSync(cacheFile)) return null;
      const raw = fs.readFileSync(cacheFile, 'utf8');
      const data = JSON.parse(raw);
      if (Date.now() - data.cachedAt > ttlMs) return null;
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
        JSON.stringify({ models, cachedAt: Date.now() }, null, 2)
      );
    } catch { /* empty */ }
  }
}
