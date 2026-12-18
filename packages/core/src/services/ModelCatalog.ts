import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { AiProvider } from "../interfaces/IConfig";
import { globalDataDir } from "../utils/globalDataDir";
import { VENDORS } from "./apiProviders";
import { ListingError, ListingShapeError, listingBase, refusedListing, type ProviderListing } from "./providerListing";

export { listedInputs } from "./providerListing";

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

/** What a listing is asked with: the key (empty for a keyless local endpoint), the configured endpoint, and the route. */
export interface ListingRequest {
  apiKey: string;
  /** The configured base URL; the vendor's default when absent. */
  baseUrl?: string;
  /** An injected fetch is the caller's route, and the caller's cache: the file cache is bypassed. */
  fetchImpl?: typeof fetch;
}

/** With page sizes of 1000 where a vendor takes one, ten pages is far more than any catalog holds: only a runaway reaches it. */
const MAX_PAGES = 10;

const CACHE_PREFIX = 'model-listing';
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
/**
 * Raised whenever a reader changes what it makes of a listing, so a list an
 * older one cached is fetched anew rather than served.
 */
const CACHE_FORMAT = 3;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

function listingOf(provider: AiProvider): { listing: ProviderListing; defaultBaseUrl: string } {
  const meta = Object.hasOwn(VENDORS, provider) ? VENDORS[provider] : undefined;
  if (!meta?.listing) throw new ListingError(provider, 'shape', `${meta?.label ?? provider} has no model list to fetch`);
  return { listing: meta.listing, defaultBaseUrl: meta.defaultBaseUrl };
}

/**
 * The cache file of one vendor's list at one endpoint for one key. The key
 * reaches the name only through a hash of a hash, so neither the name nor
 * the body holds anything of it, and a different key never reads this list.
 * The first page's URL stands for the endpoint, so two spellings of one
 * endpoint (Anthropic's with and without `/v1`) share a file.
 */
function cacheFile(provider: AiProvider, firstPage: string, apiKey: string): string {
  const id = sha256(`${provider}\n${firstPage}\n${sha256(apiKey)}`).slice(0, 32);
  return path.join(globalDataDir(), `${CACHE_PREFIX}-${provider}-${id}.json`);
}

function readCache(file: string, ttlMs: number): CatalogModel[] | null {
  try {
    if (!fs.existsSync(file)) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { format?: unknown; cachedAt?: unknown; models?: unknown };
    if (data.format !== CACHE_FORMAT || typeof data.cachedAt !== 'number' || Date.now() - data.cachedAt > ttlMs) return null;
    return Array.isArray(data.models) ? (data.models as CatalogModel[]) : null;
  } catch {
    return null;
  }
}

function writeCache(file: string, models: CatalogModel[]): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ models, cachedAt: Date.now(), format: CACHE_FORMAT }, null, 2));
  } catch { /* a cache that cannot be written is only a slower next start */ }
}

/** The vendor's own words for a refusal, where it gives any. */
async function refusalOf(response: Response): Promise<string | undefined> {
  try {
    const text = typeof response.text === 'function' ? await response.text() : '';
    if (!text) return undefined;
    try {
      const message = (JSON.parse(text) as { error?: { message?: unknown } }).error?.message;
      return typeof message === 'string' && message !== '' ? message : text;
    } catch {
      return text;
    }
  } catch {
    return undefined;
  }
}

async function ask(provider: AiProvider, url: string, headers: Record<string, string>, fetchImpl: typeof fetch): Promise<Response> {
  let response: Response;
  try {
    response = await fetchImpl(url, { headers });
  } catch (err) {
    throw new ListingError(provider, 'network', err instanceof Error ? err.message : String(err));
  }
  if (!response.ok) throw refusedListing(provider, response.status, response.statusText ?? '', await refusalOf(response));
  return response;
}

export class ModelCatalog {
  /**
   * A vendor's whole catalog, through its listing record: every page, each
   * model once, in the listing's order. Refused with a {@link ListingError}
   * where the listing failed, never answered as an empty list.
   */
  static async list(provider: AiProvider, request: ListingRequest): Promise<CatalogModel[]> {
    const { listing, defaultBaseUrl } = listingOf(provider);
    const base = listingBase(listing, defaultBaseUrl, request.baseUrl);
    const file = request.fetchImpl ? undefined : cacheFile(provider, listing.url(base), request.apiKey);
    const cached = file ? readCache(file, CACHE_TTL_MS) : null;
    if (cached) return cached;

    const headers = listing.headers(request.apiKey);
    const models: CatalogModel[] = [];
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const response = await ask(provider, listing.url(base, cursor), headers, request.fetchImpl ?? fetch);
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new ListingError(provider, 'shape', 'Failed to fetch models: invalid response body');
      }
      let parsed;
      try {
        parsed = listing.page(body);
      } catch (err) {
        if (err instanceof ListingShapeError) throw new ListingError(provider, 'shape', err.message);
        throw err;
      }
      for (const model of parsed.models) {
        if (seenIds.has(model.id)) continue;
        seenIds.add(model.id);
        models.push(model);
      }
      const next = parsed.next;
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }

    const ordered = listing.order ? listing.order(models) : models;
    if (file) writeCache(file, ordered);
    return ordered;
  }

  /**
   * Whether the vendor takes `apiKey` at the endpoint: the first request its
   * listing makes (or, where the list is public, its key check), answered
   * 2xx. Refused with a {@link ListingError} saying how it failed.
   */
  static async checkKey(provider: AiProvider, request: ListingRequest): Promise<void> {
    const { listing, defaultBaseUrl } = listingOf(provider);
    const base = listingBase(listing, defaultBaseUrl, request.baseUrl);
    await ask(provider, listing.keyCheckUrl?.(base) ?? listing.url(base), listing.headers(request.apiKey), request.fetchImpl ?? fetch);
  }

  /**
   * The catalog last fetched for this vendor, endpoint and key and still on
   * disk, however old; null when none is. Reads only, so it never waits on
   * the network. A key's catalog lists what that account is served, which a
   * cached list of any age says as well as a fresh one.
   */
  static held(provider: AiProvider, baseUrl: string | undefined, apiKey: string): CatalogModel[] | null {
    const meta = Object.hasOwn(VENDORS, provider) ? VENDORS[provider] : undefined;
    if (!meta?.listing) return null;
    const base = listingBase(meta.listing, meta.defaultBaseUrl, baseUrl);
    return readCache(cacheFile(provider, meta.listing.url(base), apiKey), Infinity);
  }

  /**
   * Delete every cached list of `provider`, every key's and endpoint's, or of
   * every vendor when none is named, so the next fetch asks again.
   * Best-effort: a missing file or unreadable dir is a no-op.
   */
  static clearCache(provider?: AiProvider): void {
    try {
      const dir = globalDataDir();
      // Every vendor's goes with the lists older Ordewells cached under the
      // base URL alone, and Gemini's, whose name held the key's last characters.
      const prefixes = provider ? [`${CACHE_PREFIX}-${provider}-`] : [`${CACHE_PREFIX}-`, 'model-catalog_', 'gemini_models_'];
      for (const name of fs.readdirSync(dir)) {
        if (prefixes.some((prefix) => name.startsWith(prefix)) && name.endsWith('.json')) fs.rmSync(path.join(dir, name), { force: true });
      }
    } catch { /* empty */ }
  }
}
