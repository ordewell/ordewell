import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import type { AiProvider } from '../interfaces/IConfig';
import type { CatalogModel } from './ModelCatalog';
import { listedInputs } from './providerListing';
import { VENDORS, hasModelList, type ModelsDevEntry } from './apiProviders';
import { globalDataDir } from '../utils/globalDataDir';
import snapshotJson from './modelDetailsSnapshot.json';

/**
 * What models.dev knows about a model that a provider's own `/models` listing
 * does not say: window, reply cap, prices, tool calling, reasoning. The
 * provider's listing decides which models exist; this only describes them.
 *
 * Two sources serve it, newest first: the cache under Ordewell's data
 * directory (refreshed in the background at most once a day), and the snapshot
 * bundled with the build, trimmed to the providers in apiProviders.ts, which
 * serves offline and on the first start. A fetch that fails or is slow costs a
 * model pick or the planner nothing: lookups are synchronous reads of what is
 * already held (ADR-0040).
 *
 * The one network read is a single GET of MODELS_DEV_URL with no user data,
 * like the daily version check (ADR-0048). ORDEWELL_NO_MODELS_DEV=1 turns it
 * off (the snapshot and any cache still serve); ORDEWELL_MODELS_DEV_URL points
 * it elsewhere (a mirror, a test).
 */

export const MODELS_DEV_URL = 'https://models.dev/api.json';

export interface ModelDetails {
  /** The id models.dev states for the model, the one its API takes; the table's keys also hold a lowercased and an undated spelling of it. */
  id?: string;
  name?: string;
  contextWindow?: number;
  /** The largest prompt, where models.dev states one below the window (OpenAI's GPT-5 models): what OpenCode measures a context against. */
  inputLimit?: number;
  maxOutputTokens?: number;
  /** USD per million tokens; a field models.dev does not state is absent. */
  pricing?: ModelPricing;
  tools?: boolean;
  reasoning?: boolean;
  /** Effort levels the model takes, when models.dev lists them. */
  efforts?: string[];
  /** What the model reads (`text`, `image`, `pdf`, `audio`, ...), when models.dev lists it. */
  inputs?: string[];
  /** What the model writes, when models.dev lists it. */
  outputs?: string[];
}

/** One set of token prices, USD per million. */
export interface TokenPrices { input: number; output: number; cacheRead?: number; cacheWrite?: number }

export interface ModelPricing extends TokenPrices {
  /** What every token of a call costs once its prompt is longer than `over`, shortest first. */
  tiers?: (TokenPrices & { over: number })[];
  /** What a call served in the vendor's fast mode costs. */
  fast?: TokenPrices;
  /** Set where thoughts are priced apart from the reply: few reporters tell the two apart. */
  reasoning?: number;
}

/** A snapshot or cache body: our provider id, then the model's normalized key. */
export type DetailsTable = Record<string, Record<string, ModelDetails>>;

/** A table key for a vendor's China entry, beside its own id for the default region's. */
const CHINA = ':cn';

/** Whether `baseUrl` is in mainland China for `entry`: under `.cn`, or one of the hosts it names. */
function inChina(entry: ModelsDevEntry, baseUrl: string | undefined): boolean {
  if (!entry.china || !baseUrl) return false;
  let host: string;
  try {
    host = new URL(baseUrl.trim()).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host.endsWith('.cn') || entry.china.hosts.some((h) => host === h || host.endsWith(`.${h}`));
}

/**
 * The table key a vendor's models are described under at `baseUrl`: its own
 * id, or for an endpoint in China where its default is abroad (Kimi, MiniMax),
 * the key of its China entry. Each registration's `modelsDev` names the
 * entries; a provider with none (`openai_compatible`, which can be anything;
 * hunyuan, baichuan, yi, which models.dev does not list) has no details.
 */
export function detailsKey(provider: AiProvider, baseUrl?: string): string | undefined {
  const entry = Object.hasOwn(VENDORS, provider) ? VENDORS[provider].modelsDev : undefined;
  if (!entry) return undefined;
  return inChina(entry, baseUrl) ? `${provider}${CHINA}` : provider;
}

/** Our provider and table key for a models.dev provider id, either region's, as OpenCode names its providers. */
export function modelsDevOwner(modelsDevId: string): { provider: AiProvider; key: string } | undefined {
  for (const meta of Object.values(VENDORS)) {
    if (meta.modelsDev?.id === modelsDevId) return { provider: meta.id as AiProvider, key: meta.id };
    if (meta.modelsDev?.china?.id === modelsDevId) return { provider: meta.id as AiProvider, key: `${meta.id}${CHINA}` };
  }
  return undefined;
}

/**
 * The key a model is matched on, the same for a provider's listing and for
 * models.dev, so a spelling difference between them does not lose the match:
 *  1. lowercase;
 *  2. drop a leading `models/` (Gemini lists `models/gemini-2.5-pro`);
 *  3. drop a trailing `-latest`;
 *  4. drop a trailing snapshot date, `-20250929` or `-2025-09-29`;
 *  5. read `.` as `-`, since `claude-3.5-sonnet` and `claude-3-5-sonnet` are one model.
 * A `:variant` suffix (`:free`) is kept, since a variant is priced on its own.
 * An exact id still wins over a normalized one (see {@link lookupIn}).
 */
export function normalizeModelKey(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replace(/^models\//, '')
    .replace(/-latest$/, '')
    .replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, '')
    .replace(/\./g, '-');
}

function lookupIn(table: DetailsTable | undefined, key: string, model: string): ModelDetails | undefined {
  const entries = table?.[key];
  if (!entries) return undefined;
  // Tables hold both spellings of a model that dates its ids (the dated id and
  // the normalized one), so the exact id is tried first and the normalized
  // key second.
  return entries[model.toLowerCase()] ?? entries[normalizeModelKey(model)];
}

interface RawPrices { input?: unknown; output?: unknown; cache_read?: unknown; cache_write?: unknown }

interface RawModel {
  id?: unknown;
  name?: unknown;
  reasoning?: unknown;
  tool_call?: unknown;
  reasoning_options?: unknown;
  limit?: { context?: unknown; input?: unknown; output?: unknown };
  cost?: RawPrices & { reasoning?: unknown; tiers?: unknown };
  experimental?: { modes?: { fast?: { cost?: RawPrices } } };
  modalities?: { input?: unknown; output?: unknown };
}

const positive = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined);
const price = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);

function pricesFromRaw(raw: RawPrices | undefined): TokenPrices | undefined {
  const input = price(raw?.input);
  const output = price(raw?.output);
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = price(raw?.cache_read);
  const cacheWrite = price(raw?.cache_write);
  return { input, output, ...(cacheRead !== undefined ? { cacheRead } : {}), ...(cacheWrite !== undefined ? { cacheWrite } : {}) };
}

function pricingFromRaw({ cost, experimental }: RawModel): ModelPricing | undefined {
  const prices = pricesFromRaw(cost);
  if (!prices) return undefined;
  const tiers = (Array.isArray(cost?.tiers) ? cost.tiers as (RawPrices & { tier?: { type?: unknown; size?: unknown } })[] : []).flatMap((raw) => {
    const over = raw?.tier?.type === 'context' ? positive(raw.tier.size) : undefined;
    const tier = over === undefined ? undefined : pricesFromRaw(raw);
    return over !== undefined && tier ? [{ over, ...tier }] : [];
  }).sort((a, b) => a.over - b.over);
  const fast = pricesFromRaw(experimental?.modes?.fast?.cost);
  const reasoning = price(cost?.reasoning);
  return {
    ...prices,
    ...(tiers.length > 0 ? { tiers } : {}),
    ...(fast ? { fast } : {}),
    ...(reasoning !== undefined && reasoning !== prices.output ? { reasoning } : {}),
  };
}

function detailsFromRaw(raw: RawModel): ModelDetails {
  const out: ModelDetails = {};
  if (typeof raw.id === 'string' && raw.id !== '') out.id = raw.id;
  if (typeof raw.name === 'string' && raw.name !== '') out.name = raw.name;
  const context = positive(raw.limit?.context);
  if (context !== undefined) out.contextWindow = context;
  const inputLimit = positive(raw.limit?.input);
  if (inputLimit !== undefined) out.inputLimit = inputLimit;
  const output = positive(raw.limit?.output);
  if (output !== undefined) out.maxOutputTokens = output;
  const pricing = pricingFromRaw(raw);
  if (pricing) out.pricing = pricing;
  if (typeof raw.tool_call === 'boolean') out.tools = raw.tool_call;
  if (typeof raw.reasoning === 'boolean') out.reasoning = raw.reasoning;
  const inputs = listedInputs(raw.modalities?.input);
  if (inputs) out.inputs = inputs;
  const outputs = listedInputs(raw.modalities?.output);
  if (outputs) out.outputs = outputs;
  if (Array.isArray(raw.reasoning_options)) {
    for (const option of raw.reasoning_options as { type?: unknown; values?: unknown }[]) {
      if (option?.type === 'effort' && Array.isArray(option.values)) {
        out.efforts = option.values.filter((v): v is string => typeof v === 'string');
      }
    }
  }
  return out;
}

/**
 * models.dev's `api.json` cut down to what is read here: only the providers
 * a registration's `modelsDev` names, only the fields above, keyed by our provider id (and `<id>:cn` for a
 * vendor's China entry, see {@link detailsKey}). The same cut feeds
 * the cache and the bundled snapshot (scripts/refresh-model-snapshot.mjs), so
 * both have one shape. A model is stored under its own id and, when that
 * differs, its normalized key too.
 */
export function trimModelsDev(raw: unknown): DetailsTable {
  const table: DetailsTable = {};
  if (typeof raw !== 'object' || raw === null) return table;
  const providers = raw as Record<string, { models?: Record<string, RawModel> } | undefined>;
  const sources = Object.values(VENDORS).flatMap((meta) => {
    if (!meta.modelsDev) return [];
    const own: [string, string] = [meta.id, meta.modelsDev.id];
    return meta.modelsDev.china ? [own, [`${meta.id}${CHINA}`, meta.modelsDev.china.id] as [string, string]] : [own];
  });
  for (const [ours, theirs] of sources) {
    const models = providers[theirs]?.models;
    if (!models || typeof models !== 'object') continue;
    const entries: Record<string, ModelDetails> = {};
    for (const [key, model] of Object.entries(models)) {
      if (typeof model !== 'object' || model === null) continue;
      const id = (typeof model.id === 'string' ? model.id : key).toLowerCase();
      // The model's own id is canonical even where its key is not: the key it is listed under may be a spelling of it.
      const details = detailsFromRaw({ ...model, id: typeof model.id === 'string' ? model.id : key });
      entries[id] = details;
      // An undated alias never overwrites a model of that exact id.
      entries[normalizeModelKey(id)] ??= details;
    }
    table[ours] = entries;
  }
  return table;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
const CACHE_FILE = 'models-dev.json';

interface CacheFile {
  fetchedAt: number;
  table: DetailsTable;
  /** Raised when the table's keys change meaning: format 2 added the China entries, so an older cache's `kimi` was China's; format 3 added each entry's canonical id, which suggestions list by; format 4 the prices of long prompts and of fast mode. */
  format: number;
}

const CACHE_FORMAT = 4;

export interface ModelDetailsOptions {
  /** The bundled snapshot; replaceable so a test controls the offline answer. */
  snapshot?: DetailsTable;
  /** Where the cache lives; `globalDataDir()` by default, read on use. */
  cacheDir?: () => string;
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  now?: () => number;
  /** How long a cache serves before a refresh is due. */
  ttlMs?: number;
}

export class ModelDetailsStore {
  private readonly snapshot: DetailsTable;
  private readonly options: ModelDetailsOptions;
  private held: CacheFile | null | undefined;
  private inFlight: Promise<void> | undefined;

  constructor(options: ModelDetailsOptions = {}) {
    this.options = options;
    this.snapshot = options.snapshot ?? (snapshotJson as unknown as DetailsTable);
  }

  private cachePath(): string {
    return join((this.options.cacheDir ?? globalDataDir)(), CACHE_FILE);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private loadCache(): CacheFile | null {
    if (this.held !== undefined) return this.held;
    try {
      const parsed = JSON.parse(readFileSync(this.cachePath(), 'utf8')) as Partial<CacheFile>;
      this.held = typeof parsed.fetchedAt === 'number' && parsed.table && typeof parsed.table === 'object' && parsed.format === CACHE_FORMAT
        ? { fetchedAt: parsed.fetchedAt, table: parsed.table, format: CACHE_FORMAT }
        : null;
    } catch {
      this.held = null;
    }
    return this.held;
  }

  /** Whether the cache is missing or older than the TTL. */
  isStale(): boolean {
    const cache = this.loadCache();
    return !cache || this.now() - cache.fetchedAt >= (this.options.ttlMs ?? DAY_MS) || cache.fetchedAt > this.now() + DAY_MS;
  }

  /**
   * What is held for a model of `provider` reached at `baseUrl` (its default
   * when absent): the cache first, then the snapshot for what the cache
   * lacks. Never waits on the network; a stale cache starts a refresh and
   * still answers.
   */
  lookup(provider: AiProvider, model: string, baseUrl?: string): ModelDetails | undefined {
    const key = detailsKey(provider, baseUrl);
    return key ? this.lookupKey(key, model) : undefined;
  }

  /** {@link lookup} by a table key, as {@link detailsKey} or {@link modelsDevOwner} names it. */
  lookupKey(key: string, model: string): ModelDetails | undefined {
    this.refreshInBackground();
    return lookupIn(this.loadCache()?.table, key, model) ?? lookupIn(this.snapshot, key, model);
  }

  /**
   * The models of a provider whose API lists none, from what is held for it
   * (cache first when it holds the provider, else the snapshot): one per
   * canonical id, text chat models that take tools. A model whose tool calling
   * models.dev does not state is left out, since the planner and the runner
   * need it. Empty for a provider that lists its models, which is never
   * described by another source's idea of them, and for one models.dev does
   * not know. Synchronous, and never waits on the network.
   */
  suggestions(provider: AiProvider, baseUrl?: string): CatalogModel[] {
    if (hasModelList(provider)) return [];
    const key = detailsKey(provider, baseUrl);
    if (!key) return [];
    this.refreshInBackground();
    const held = this.loadCache()?.table[key] ?? this.snapshot[key];
    if (!held) return [];
    const seen = new Set<string>();
    const out: CatalogModel[] = [];
    for (const details of Object.values(held)) {
      const id = details.id;
      if (!id || seen.has(id) || details.tools !== true) continue;
      // Text in and text out where models.dev says: speech and OCR models take tools: false there too, but not every one.
      if (details.inputs && !details.inputs.includes('text')) continue;
      if (details.outputs && !details.outputs.includes('text')) continue;
      seen.add(id);
      out.push({
        id, name: details.name ?? id, description: '', pricing: { prompt: '?', completion: '?' }, contextLength: 0, suggested: true,
        tools: true,
      });
    }
    return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((model) => enrichCatalogModel(provider, model, this, baseUrl));
  }

  /** Which source {@link lookupKey} answers from for a model, or none when neither holds it. */
  sourceOf(key: string, model: string): 'cache' | 'snapshot' | undefined {
    if (lookupIn(this.loadCache()?.table, key, model)) return 'cache';
    return lookupIn(this.snapshot, key, model) ? 'snapshot' : undefined;
  }

  /** Starts a refresh when one is due and none is running; never throws, never awaited by a caller that must not wait. */
  refreshInBackground(): void {
    void this.refresh();
  }

  /** Settles once a due refresh is done. Resolves, never rejects, on every failure. */
  refresh(): Promise<void> {
    const env = this.options.env ?? process.env;
    if (this.inFlight) return this.inFlight;
    const off = env.ORDEWELL_NO_MODELS_DEV;
    if (off !== undefined && off !== '' && off !== '0' && off.toLowerCase() !== 'false') return Promise.resolve();
    if (!this.isStale()) return Promise.resolve();
    const run = this.fetchAndStore(env.ORDEWELL_MODELS_DEV_URL || MODELS_DEV_URL)
      .catch(() => undefined)
      .finally(() => { this.inFlight = undefined; });
    this.inFlight = run;
    return run;
  }

  private async fetchAndStore(url: string): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    timer.unref?.();
    try {
      const response = await (this.options.fetchImpl ?? fetch)(url, { method: 'GET', signal: controller.signal, headers: { Accept: 'application/json' } });
      if (!response.ok) return;
      const table = trimModelsDev(await response.json());
      // An answer that holds no provider we know is not a catalog: keep what we have.
      if (Object.keys(table).length === 0) return;
      const cache: CacheFile = { fetchedAt: this.now(), table, format: CACHE_FORMAT };
      this.held = cache;
      const file = this.cachePath();
      mkdirSync(dirname(file), { recursive: true });
      // Rename so a reader in another process never sees half a file.
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(cache));
      renameSync(temp, file);
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * A provider's listing merged with models.dev, the entry for the region
 * `baseUrl` is in (its default when absent). The listing decides which
 * models exist and wins for anything it states; models.dev fills only what it
 * left out (a window of 0 and a price of '?' both mean "not stated"). A model
 * models.dev does not know comes back as it was.
 */
export function enrichCatalogModel(provider: AiProvider, model: CatalogModel, store: ModelDetailsStore = modelDetails(), baseUrl?: string): CatalogModel {
  const details = store.lookup(provider, model.id, baseUrl);
  if (!details) return model;
  const out: CatalogModel = { ...model };
  if (out.contextLength <= 0 && details.contextWindow !== undefined) out.contextLength = details.contextWindow;
  if (out.maxOutputTokens === undefined && details.maxOutputTokens !== undefined) out.maxOutputTokens = details.maxOutputTokens;
  const stated = (price: string) => price.trim() !== '' && Number.isFinite(Number(price));
  if (!(stated(out.pricing.prompt) && stated(out.pricing.completion)) && details.pricing) {
    out.pricing = { prompt: String(details.pricing.input / 1_000_000), completion: String(details.pricing.output / 1_000_000) };
  }
  if (details.pricing && (details.pricing.cacheRead !== undefined || details.pricing.cacheWrite !== undefined)) {
    out.cachePricing = {
      ...(details.pricing.cacheRead !== undefined ? { read: details.pricing.cacheRead } : {}),
      ...(details.pricing.cacheWrite !== undefined ? { write: details.pricing.cacheWrite } : {}),
    };
  }
  if (out.tools === undefined && details.tools !== undefined) out.tools = details.tools;
  if (out.inputs === undefined && details.inputs) out.inputs = details.inputs;
  if (details.reasoning !== undefined) out.reasoning = details.reasoning;
  if (details.efforts) out.efforts = details.efforts;
  if ((!out.name || out.name === out.id) && details.name) out.name = details.name;
  return out;
}

let shared: ModelDetailsStore | undefined;

/** The process-wide store, on the real data directory and the platform fetch. */
export function modelDetails(): ModelDetailsStore {
  shared ??= new ModelDetailsStore();
  return shared;
}

/** For tests: the next {@link modelDetails} builds a store afresh. */
export function resetModelDetails(): void {
  shared = undefined;
}
