import type { AiProvider } from '../interfaces/IConfig';
import type { CatalogModel } from './ModelCatalog';

/*
 * How each API vendor lists its models: the one record the picker catalog,
 * the key check and the built-in runner all read (ADR-0070). A vendor's URL,
 * headers and body shape live here alone, so a fix to one reaches all three.
 * Pure: `apiProviders` imports the records, so nothing here imports it back.
 */

/** One page of a listing: the models it holds, and the cursor of the next page where there is one. */
export interface ListingPage {
  models: CatalogModel[];
  next?: string;
}

export interface ProviderListing {
  /** Where the listing is asked when no base URL is configured and the registration names none (Gemini's). */
  defaultBaseUrl?: string;
  /** A page's URL under `base` (no trailing slash): the first page with no cursor. */
  url(base: string, cursor?: string): string;
  /** The headers a request carries for `apiKey`; none of the key's when it is empty (a local endpoint takes none). */
  headers(apiKey: string): Record<string, string>;
  /** One 200 page as models and the next cursor; throws {@link ListingShapeError} on a body that holds no list. */
  page(body: unknown): ListingPage;
  /** Where a key is checked when the list itself is public, so any key would pass it (OpenRouter's). */
  keyCheckUrl?(base: string): string;
  /** The order the models are offered in, where the vendor's own is not it. */
  order?(models: CatalogModel[]): CatalogModel[];
}

/** A 200 answer whose body is not the vendor's list. */
export class ListingShapeError extends Error {}

export type ListingFailure = 'http' | 'network' | 'shape';

/**
 * A listing that failed, typed so each reader words it its own way: the
 * catalog's `providerErrors`, the runner's failed-catalog reason, the key
 * check's verdict. It carries nothing of the request's key: only the status and the vendor's
 * own words for a refusal.
 */
export class ListingError extends Error {
  constructor(
    readonly vendor: AiProvider,
    readonly failure: ListingFailure,
    message: string,
    readonly status?: number,
    readonly statusText?: string,
    /** The vendor's own words for a refusal, where it gave any. */
    readonly detail?: string,
  ) {
    super(message);
    this.name = 'ListingError';
  }

  /**
   * A network failure's code, where the platform gave one: undici's cause
   * (`ENOTFOUND`, `ECONNREFUSED`, a certificate's), `TIMEOUT` for a request
   * given up on, `ERR_INVALID_URL` for a base URL that is none.
   */
  code?: string;

  /** How long a 429 or 503 asked to be left alone (`Retry-After`), in ms, where it said. */
  retryAfterMs?: number;

  /**
   * Whether the same request may well succeed a moment later: a network
   * failure other than a malformed URL or key or an untrusted certificate, a
   * timeout, 408, 429 or a 5xx. A refused key (401/403) or a wrong endpoint
   * (404) never is.
   */
  get transient(): boolean {
    if (this.failure === 'network') return !this.misconfigured && !/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(this.code ?? '');
    if (this.failure === 'http') return this.status === 408 || this.status === 429 || (this.status ?? 0) >= 500;
    return false;
  }

  /**
   * Whether the key or the endpoint is what failed: refused (401/403), no
   * list at that URL (404), a URL that is none, or a key that cannot be sent.
   * The last list that key was served is then no longer to be offered.
   */
  get misconfigured(): boolean {
    if (this.failure === 'network') return this.code === 'ERR_INVALID_URL' || this.code === 'INVALID_HEADER';
    return this.failure === 'http' && (this.status === 401 || this.status === 403 || this.status === 404);
  }

  /** The cause in a few words, for a sentence that already names the vendor: `HTTP 401 Unauthorized`. */
  get reason(): string {
    if (this.failure === 'http') return `HTTP ${this.status}${this.statusText ? ` ${this.statusText}` : ''}`;
    if (this.failure === 'shape') return 'an answer with no model list';
    return this.message;
  }
}

const trimmed = (url: string) => url.replace(/\/+$/, '');

function bearer(apiKey: string): Record<string, string> {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function positiveWindow(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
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

// --- The OpenAI-style `GET /models` most vendors serve ---

interface OpenAiStyleModel {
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

function flaggedInputs(m: OpenAiStyleModel): string[] | undefined {
  const out: string[] = [];
  if (m.supports_image_in === true || m.capabilities?.vision === true) out.push('image');
  if (m.supports_video_in === true) out.push('video');
  return out.length > 0 ? out : undefined;
}

/** The first positive window a listing entry states, or 0 for none. */
function statedWindow(m: OpenAiStyleModel): number {
  for (const value of [m.context_length, m.context_window, m.max_context_length, m.max_model_len, m.context_size]) {
    const window = positiveWindow(value);
    if (window !== undefined) return window;
  }
  return 0;
}

/** The listing's own name: `display_name` first (Novita), then `name`, `title`, else the id. */
function statedName(m: OpenAiStyleModel): string {
  for (const value of [m.display_name, m.name, m.title]) {
    if (typeof value === 'string' && value !== '') return value;
  }
  return m.id;
}

/** A listing states prices as strings; nested objects (Novita's live shape) are not used. */
function statedPrice(value: unknown): string {
  return typeof value === 'string' ? value : '?';
}

function statedMaxOutput(m: OpenAiStyleModel): number | undefined {
  for (const value of [m.top_provider?.max_completion_tokens, m.max_completion_tokens, m.max_output_tokens]) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

/** `{data: [...]}`, or a bare array (Mistral, Together); anything else is not a list. */
function dataList(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  if (isRecord(body) && Array.isArray(body.data)) return body.data;
  throw new ListingShapeError('Failed to fetch models: unexpected response (no data list)');
}

function openAiStylePage(body: unknown): ListingPage {
  const models: CatalogModel[] = [];
  for (const item of dataList(body)) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id === '') continue;
    const m = item as unknown as OpenAiStyleModel;
    const inputs = listedInputs(m.architecture?.input_modalities, OPENROUTER_INPUTS) ?? flaggedInputs(m);
    const maxOutput = statedMaxOutput(m);
    const reasoning = typeof m.supports_reasoning === 'boolean' ? m.supports_reasoning : m.capabilities?.reasoning;
    models.push({
      id: m.id,
      name: statedName(m),
      description: m.description ?? '',
      pricing: { prompt: statedPrice(m.pricing?.prompt), completion: statedPrice(m.pricing?.completion) },
      contextLength: statedWindow(m),
      ...(maxOutput !== undefined ? { maxOutputTokens: maxOutput } : {}),
      ...(Array.isArray(m.supported_parameters) ? { tools: m.supported_parameters.includes('tools') } : {}),
      ...(typeof reasoning === 'boolean' ? { reasoning } : {}),
      ...(inputs ? { inputs } : {}),
    });
  }
  return { models };
}

/** A bare model entry: what the vendor names, nothing it does not state. */
function namedModel(id: string, name: string, contextLength = 0): CatalogModel {
  return { id, name, description: '', pricing: { prompt: '?', completion: '?' }, contextLength };
}

/** `GET {base}/models` with a bearer key, one page. */
export const OPENAI_STYLE_LISTING: ProviderListing = {
  url: (base) => `${base}/models`,
  headers: bearer,
  page: openAiStylePage,
};

/**
 * OpenRouter's `/models` is public and answers any key, a wrong one with
 * the whole catalog, so the list is asked of `/models/user`: the same list
 * that account is served, in the same shape, refused (401) for a key
 * OpenRouter does not know, which then reads as rejected on every surface
 * (#310 F4). A key is checked at `/key`, which refuses one as well.
 */
export const OPENROUTER_LISTING: ProviderListing = {
  ...OPENAI_STYLE_LISTING,
  url: (base) => `${base}/models/user`,
  keyCheckUrl: (base) => `${base}/key`,
};

/** SiliconFlow's list takes `?sub_type=chat`; without it image and audio models clutter the picker. */
export const SILICONFLOW_LISTING: ProviderListing = {
  ...OPENAI_STYLE_LISTING,
  url: (base) => `${base}/models?sub_type=chat`,
};

// --- Anthropic ---

const ANTHROPIC_VERSION = '2023-06-01';

/**
 * Anthropic's `GET /v1/models`: it wants `anthropic-version` (a request
 * without it is a 400 before the key is read), the key in `x-api-key` (an
 * OAuth token, `sk-ant-oat…`, is a bearer instead; never both), and answers a
 * page at a time, `has_more` with `last_id` to ask the next from. The SDK
 * appends `/v1/messages`, so a configured base may or may not end in `/v1`.
 */
export const ANTHROPIC_LISTING: ProviderListing = {
  url: (base, cursor) => {
    const v1 = base.endsWith('/v1') ? base : `${base}/v1`;
    return `${v1}/models?limit=1000${cursor ? `&after_id=${encodeURIComponent(cursor)}` : ''}`;
  },
  headers: (apiKey) => {
    const headers: Record<string, string> = { 'anthropic-version': ANTHROPIC_VERSION };
    if (apiKey.startsWith('sk-ant-oat')) headers.Authorization = `Bearer ${apiKey}`;
    else if (apiKey) headers['x-api-key'] = apiKey;
    return headers;
  },
  page: (body) => {
    if (!isRecord(body) || !Array.isArray(body.data)) throw new ListingShapeError('Failed to fetch models: invalid response body');
    const models: CatalogModel[] = [];
    for (const m of body.data) {
      if (!isRecord(m) || typeof m.id !== 'string' || m.id === '') continue;
      models.push(namedModel(m.id, typeof m.display_name === 'string' && m.display_name !== '' ? m.display_name : m.id));
    }
    const next = body.has_more === true && typeof body.last_id === 'string' && body.last_id !== '' ? body.last_id : undefined;
    return { models, ...(next ? { next } : {}) };
  },
};

// --- Cohere ---

/** Cohere lists every model kind; only entries that name `chat` among their endpoints serve chat. */
function cohereServesChat(m: Record<string, unknown>): boolean {
  return [
    ...(Array.isArray(m.endpoints) ? m.endpoints : []),
    ...(Array.isArray(m.default_endpoints) ? m.default_endpoints : []),
  ].includes('chat');
}

/** Cohere's `GET /v1/models`: a bearer key, `page_size` up to 1000, and a `next_page_token` cursor. */
export const COHERE_LISTING: ProviderListing = {
  url: (base, cursor) => `${base}/models?page_size=1000&endpoint=chat${cursor ? `&page_token=${encodeURIComponent(cursor)}` : ''}`,
  headers: bearer,
  page: (body) => {
    if (!isRecord(body) || !Array.isArray(body.models)) throw new ListingShapeError('Failed to fetch models: invalid response body');
    const models: CatalogModel[] = [];
    for (const m of body.models) {
      if (!isRecord(m) || typeof m.name !== 'string' || m.name === '' || !cohereServesChat(m)) continue;
      models.push(namedModel(m.name, m.name, positiveWindow(m.context_length) ?? 0));
    }
    const next = typeof body.next_page_token === 'string' && body.next_page_token !== '' ? body.next_page_token : undefined;
    return { models, ...(next ? { next } : {}) };
  },
};

// --- DeepInfra ---

/** Catalog prices are USD per token; DeepInfra's listing gives USD per million. */
function perTokenPrice(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? String(value / 1_000_000) : '?';
}

/**
 * DeepInfra's `GET /v1/models`, beside its `/v1/openai` chat endpoint rather
 * than under it: prices in USD per million, and `metadata.tags` naming chat
 * when the model serves chat (absent means unknown).
 */
export const DEEPINFRA_LISTING: ProviderListing = {
  url: (base) => (base.endsWith('/openai') ? `${base.slice(0, -'/openai'.length)}/models` : `${base}/models`),
  headers: bearer,
  page: (body) => {
    const models: CatalogModel[] = [];
    if (!isRecord(body) || !Array.isArray(body.data)) throw new ListingShapeError('Failed to fetch models: unexpected response (no data list)');
    for (const m of body.data) {
      if (!isRecord(m) || typeof m.id !== 'string' || m.id === '') continue;
      const metadata = isRecord(m.metadata) ? m.metadata : {};
      if (Array.isArray(metadata.tags) && !metadata.tags.includes('chat')) continue;
      const pricing = isRecord(metadata.pricing) ? metadata.pricing : {};
      models.push({
        id: m.id,
        name: m.id,
        description: typeof metadata.description === 'string' ? metadata.description : '',
        pricing: { prompt: perTokenPrice(pricing.input_tokens), completion: perTokenPrice(pricing.output_tokens) },
        contextLength: positiveWindow(metadata.context_length) ?? positiveWindow(metadata.max_tokens) ?? 0,
      });
    }
    return { models };
  },
};

// --- Gemini ---

/**
 * Gemini's `GET /v1beta/models`: the key in `x-goog-api-key`, never the URL,
 * where it would reach any log of the request; `nextPageToken` pages; only
 * models that take `generateContent` chat. Pro models first, then newest.
 */
export const GEMINI_LISTING: ProviderListing = {
  defaultBaseUrl: 'https://generativelanguage.googleapis.com',
  url: (base, cursor) => `${base}/v1beta/models${cursor ? `?pageToken=${encodeURIComponent(cursor)}` : ''}`,
  headers: (apiKey): Record<string, string> => (apiKey ? { 'x-goog-api-key': apiKey } : {}),
  page: (body) => {
    if (!isRecord(body)) throw new ListingShapeError('Failed to fetch models: invalid response body');
    const listed = Array.isArray(body.models) ? body.models : [];
    const models: CatalogModel[] = [];
    for (const m of listed) {
      if (!isRecord(m) || typeof m.name !== 'string') continue;
      const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
      if (!methods.includes('generateContent')) continue;
      const id = m.name.replace(/^models\//, '');
      const maxOutput = positiveWindow(m.outputTokenLimit);
      models.push({
        ...namedModel(id, typeof m.displayName === 'string' && m.displayName !== '' ? m.displayName : id, positiveWindow(m.inputTokenLimit) ?? 0),
        ...(maxOutput !== undefined ? { maxOutputTokens: maxOutput } : {}),
      });
    }
    const next = typeof body.nextPageToken === 'string' && body.nextPageToken !== '' ? body.nextPageToken : undefined;
    return { models, ...(next ? { next } : {}) };
  },
  order: (models) => [...models].sort((a, b) => {
    const aPro = a.id.includes('-pro');
    const bPro = b.id.includes('-pro');
    if (aPro !== bPro) return aPro ? -1 : 1;
    return b.id.localeCompare(a.id);
  }),
};

/** The listing's base: the one configured, else the registration's default, else the listing's own; never a trailing slash. */
export function listingBase(listing: ProviderListing, defaultBaseUrl: string, baseUrl?: string): string {
  return trimmed(baseUrl?.trim() || defaultBaseUrl || listing.defaultBaseUrl || '');
}

/**
 * The advice a failure owes the user only where the key or the endpoint is
 * the likely cause: a refusal (401/403), a missing route (404) or a malformed
 * URL. Never for a network that is down, a timeout, a rate limit or a vendor's
 * own outage, where the key is fine.
 */
export const CHECK_KEY_ADVICE = 'Check the API key / base URL';

/**
 * The failure of a request that got an answer other than 2xx, in plain words
 * for a sentence that already names the vendor ("Couldn't load models for
 * OpenRouter: …"), the vendor's own words kept apart in `detail` as well.
 */
export function refusedListing(vendor: AiProvider, status: number, statusText: string, detail?: string): ListingError {
  const http = `HTTP ${status}${statusText ? ` ${statusText}` : ''}`;
  const own = detail ? `: ${detail}` : '';
  const message = status === 401 || status === 403 ? `the key was rejected (${http}${own}). ${CHECK_KEY_ADVICE}`
    : status === 404 ? `no model list at this base URL (${http}${own}). ${CHECK_KEY_ADVICE}`
      : status === 429 ? `rate limited (${http}${own})`
        : `the provider answered ${http}${own}`;
  return new ListingError(vendor, 'http', message, status, statusText, detail);
}
