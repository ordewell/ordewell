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
  /** Set on a model offered from models.dev for a provider whose API lists none: a suggestion, not the provider's own list. */
  suggested?: boolean;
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

/** The longest refusal message kept: a sentence or two, never a page. */
const MAX_DETAIL = 200;

/**
 * The vendor's own words for a refusal: the `error.message` of a JSON body,
 * on one line and cut short. A body that is not one (a gateway's HTML page, a
 * bare word) is the vendor's markup, not its words, and is not kept.
 */
async function refusalOf(response: Response): Promise<string | undefined> {
  try {
    const text = typeof response.text === 'function' ? await response.text() : '';
    const message = (JSON.parse(text) as { error?: { message?: unknown } } | null)?.error?.message;
    if (typeof message !== 'string') return undefined;
    const line = message.replace(/\s+/g, ' ').trim();
    if (!line) return undefined;
    return line.length > MAX_DETAIL ? `${line.slice(0, MAX_DETAIL - 1)}…` : line;
  } catch {
    return undefined;
  }
}

/**
 * What a failed request says, without the key. The platform's fetch refuses a
 * key it cannot send as a header value before any request, and quotes the
 * value, which is the key (or `Bearer <key>`): that is worded as the cause,
 * and any other message has every occurrence of the key taken out.
 */
function networkMessage(err: unknown, apiKey: string): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/invalid header value/i.test(message)) return 'the key is not a valid header value';
  let scrubbed = message;
  for (const secret of new Set([apiKey, apiKey.trim()])) {
    if (secret) scrubbed = scrubbed.split(secret).join('…');
  }
  return scrubbed;
}

async function ask(provider: AiProvider, url: string, headers: Record<string, string>, fetchImpl: typeof fetch, apiKey: string): Promise<Response> {
  let response: Response;
  try {
    response = await fetchImpl(url, { headers });
  } catch (err) {
    throw new ListingError(provider, 'network', networkMessage(err, apiKey));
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
      const response = await ask(provider, listing.url(base, cursor), headers, request.fetchImpl ?? fetch, request.apiKey);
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
    await ask(provider, listing.keyCheckUrl?.(base) ?? listing.url(base), listing.headers(request.apiKey), request.fetchImpl ?? fetch, request.apiKey);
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
