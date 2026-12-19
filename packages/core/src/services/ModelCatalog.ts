import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { AiProvider } from "../interfaces/IConfig";
import { globalDataDir } from "../utils/globalDataDir";
import { VENDORS } from "./apiProviders";
import { CHECK_KEY_ADVICE, ListingError, ListingShapeError, listingBase, refusedListing, type ProviderListing } from "./providerListing";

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
  /** How hard a listing tries before it fails, over {@link LISTING_POLICY}; tests shorten the waits. */
  policy?: Partial<ListingPolicy>;
}

/**
 * How a listing meets a network that is down, slow or busy (ADR-0040):
 * each request is given up on after `timeoutMs`, a transient failure (no
 * route, a timeout, 408, 429, 5xx) is asked again up to `attempts` times in
 * all, waiting `backoffMs` doubled each time up to `maxBackoffMs`, or what a
 * `Retry-After` asks where that is no longer than `maxRetryAfterMs`; and the
 * whole listing, every page and retry, ends by `deadlineMs`, so a picker never
 * waits on a hung connection. A refused key (401/403) is never asked again.
 */
export interface ListingPolicy {
  attempts: number;
  backoffMs: number;
  maxBackoffMs: number;
  timeoutMs: number;
  deadlineMs: number;
  maxRetryAfterMs: number;
}

export const LISTING_POLICY: Readonly<ListingPolicy> = {
  attempts: 3,
  backoffMs: 500,
  maxBackoffMs: 4_000,
  timeoutMs: 10_000,
  deadlineMs: 15_000,
  maxRetryAfterMs: 10_000,
};

/**
 * A vendor's list as a listing answered it: fresh from the vendor or its
 * cache within the hour, or, where the vendor could not be had, the last
 * list this key was served, however old, with the failure in `stale`.
 */
export interface Listing {
  models: CatalogModel[];
  /** When the list was fetched from the vendor, in ms since the epoch. */
  loadedAt: number;
  /** Set when the vendor could not be asked: why, while the list offered is the last one held. */
  stale?: ListingError;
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

/**
 * When {@link ModelCatalog.expire} last made each vendor's cached lists owed
 * (`*` for every vendor), in ms since the epoch: a list cached before it is
 * no longer served as fresh, though it is still the last list held.
 */
const expiredAt = new Map<string, number>();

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

/** Read with a finite `ttlMs`, `provider`'s list is fresh only if cached after its last {@link ModelCatalog.expire}; with `Infinity` it is the last list held, however old. */
function readCache(file: string, ttlMs: number, provider?: AiProvider): { models: CatalogModel[]; cachedAt: number } | null {
  try {
    if (!fs.existsSync(file)) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { format?: unknown; cachedAt?: unknown; models?: unknown };
    if (data.format !== CACHE_FORMAT || typeof data.cachedAt !== 'number' || Date.now() - data.cachedAt > ttlMs) return null;
    if (ttlMs !== Infinity && provider && data.cachedAt <= Math.max(expiredAt.get('*') ?? 0, expiredAt.get(provider) ?? 0)) return null;
    return Array.isArray(data.models) ? { models: data.models as CatalogModel[], cachedAt: data.cachedAt } : null;
  } catch {
    return null;
  }
}

/**
 * Written whole or not at all (a file beside it, renamed over it), readable
 * by its owner alone: it names no key, but says which models an account is
 * served.
 */
function writeCache(file: string, models: CatalogModel[]): void {
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify({ models, cachedAt: Date.now(), format: CACHE_FORMAT }, null, 2), { mode: 0o600 });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, file);
  } catch {
    // A cache that cannot be written is only a slower next start.
    try { fs.rmSync(temp, { force: true }); } catch { /* empty */ }
  }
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

/** `message` with every occurrence of the key taken out. */
function scrub(message: string, apiKey: string): string {
  let scrubbed = message;
  for (const secret of new Set([apiKey, apiKey.trim()])) {
    if (secret) scrubbed = scrubbed.split(secret).join('…');
  }
  return scrubbed;
}

/** What a code undici or the platform gives means, for a person: none where the code says it well enough. */
const CODE_MEANS: Readonly<Record<string, string>> = {
  ENOTFOUND: 'the name did not resolve: offline, or DNS not ready',
  EAI_AGAIN: 'the name did not resolve yet: offline, or DNS not ready',
  ECONNREFUSED: 'the connection was refused',
  ECONNRESET: 'the connection was reset',
  ETIMEDOUT: 'the connection timed out',
  EHOSTUNREACH: 'no route to the host',
  ENETUNREACH: 'no network',
  ENETDOWN: 'no network',
  UND_ERR_CONNECT_TIMEOUT: 'the connection timed out',
  UND_ERR_SOCKET: 'the connection closed',
  CERT_HAS_EXPIRED: 'its certificate has expired',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'its certificate is not trusted: a proxy\'s CA needs NODE_EXTRA_CA_CERTS',
  SELF_SIGNED_CERT_IN_CHAIN: 'its certificate is not trusted: a proxy\'s CA needs NODE_EXTRA_CA_CERTS',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'its certificate is not trusted: a proxy\'s CA needs NODE_EXTRA_CA_CERTS',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'its certificate is not trusted: a proxy\'s CA needs NODE_EXTRA_CA_CERTS',
};

/** The deepest code on an error's `cause` chain (undici puts it there), or on an AggregateError's first error. */
function codeOf(err: unknown): string | undefined {
  let found: string | undefined;
  for (let at: unknown = err, depth = 0; at && typeof at === 'object' && depth < 5; depth++) {
    const code = Reflect.get(at, 'code');
    if (typeof code === 'string' && code) found = code;
    const errors = Reflect.get(at, 'errors');
    at = Reflect.get(at, 'cause') ?? (Array.isArray(errors) ? errors[0] : undefined);
  }
  return found;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/**
 * What a failed request says, in plain words and without the key: the host
 * that could not be reached and the code undici keeps on `cause` (#304 F3),
 * which `fetch failed` alone hides. The platform's fetch refuses a key it
 * cannot send as a header value before any request, and quotes the value,
 * which is the key: that is worded as the cause instead.
 */
function networkFailure(provider: AiProvider, url: string, err: unknown, apiKey: string, timedOut: boolean, timeoutMs: number, midAnswer = false): ListingError {
  const message = err instanceof Error ? err.message : String(err);
  const fail = (text: string, code?: string) => Object.assign(new ListingError(provider, 'network', text), code ? { code } : {});
  if (/invalid header value/i.test(message)) return fail(`the key is not a valid header value. ${CHECK_KEY_ADVICE}`, 'INVALID_HEADER');
  if (timedOut) return fail(`timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${hostOf(url)}`, 'TIMEOUT');
  const code = codeOf(err);
  if (code === 'ERR_INVALID_URL' || /invalid url|failed to parse url/i.test(message)) return fail(`the base URL is not a valid URL. ${CHECK_KEY_ADVICE}`, 'ERR_INVALID_URL');
  const means = code ? CODE_MEANS[code] : undefined;
  const why = code ? (means ? `${code}: ${means}` : code) : scrub(message, apiKey);
  return fail(midAnswer ? `the connection to ${hostOf(url)} dropped mid-answer (${why})` : `could not reach ${hostOf(url)} (${why})`, code);
}

/** `Retry-After` in ms: seconds, or an HTTP date; undefined where absent or unreadable. */
function retryAfterOf(response: Response): number | undefined {
  const value = response.headers?.get?.('retry-after')?.trim();
  if (!value) return undefined;
  if (/^\d+(\.\d+)?$/.test(value)) return Math.round(Number(value) * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

const sleep = (ms: number) => (ms > 0 ? new Promise<void>((resolve) => { setTimeout(resolve, ms); }) : Promise.resolve());

/**
 * One request of a listing, its body read, under {@link ListingPolicy}: given
 * up on after the policy's timeout, asked again on a transient failure with
 * backoff, never past `deadline`. Refused with the last failure.
 */
async function ask(provider: AiProvider, url: string, headers: Record<string, string>, fetchImpl: typeof fetch, apiKey: string, policy: ListingPolicy, deadline: number, read: (response: Response) => Promise<unknown>): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    const timeoutMs = Math.max(1, Math.min(policy.timeoutMs, deadline - Date.now()));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('The listing timed out', 'TimeoutError')), timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    let failure: ListingError;
    try {
      let response: Response | undefined;
      try {
        response = await fetchImpl(url, { headers, signal: controller.signal });
      } catch (err) {
        failure = networkFailure(provider, url, err, apiKey, controller.signal.aborted, timeoutMs);
      }
      if (response) {
        if (response.ok) {
          try {
            return await read(response);
          } catch (err) {
            // A body that is no list is the vendor's answer; one cut off (undici's `terminated`) is the network's, and asked again.
            if (err instanceof ListingError) throw err;
            failure = networkFailure(provider, url, err, apiKey, controller.signal.aborted, timeoutMs, true);
          }
        } else {
          failure = refusedListing(provider, response.status, response.statusText ?? '', await refusalOf(response));
          const after = retryAfterOf(response);
          if (after !== undefined) failure.retryAfterMs = after;
        }
      }
    } finally {
      clearTimeout(timer);
    }
    failure = failure!;
    if (!failure.transient || attempt >= policy.attempts) throw failure;
    const wait = failure.retryAfterMs ?? Math.min(policy.backoffMs * 2 ** (attempt - 1), policy.maxBackoffMs);
    // A wait longer than asked for, or past the listing's end, fails now: the picker is told rather than held.
    if (wait > policy.maxRetryAfterMs || Date.now() + wait >= deadline) throw failure;
    await sleep(wait);
  }
}

/**
 * The body as JSON. Refused with a 'shape' {@link ListingError} where it was
 * read whole and is no JSON; a read the connection cut short (a timeout's
 * abort, undici's `terminated`) is thrown as it came, for {@link ask} to word
 * as the network failure it is (#310 F2).
 */
async function jsonBody(provider: AiProvider, response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (err) {
    if (cutShort(err)) throw err;
    throw new ListingError(provider, 'shape', 'Failed to fetch models: invalid response body');
  }
}

/** Whether a body read failed on the connection rather than on what it held: an abort, undici's `terminated`, or any error with a code on its cause chain. */
function cutShort(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'AbortError' || err.name === 'TimeoutError' || err.message === 'terminated' || codeOf(err) !== undefined;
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
    const cached = file ? readCache(file, CACHE_TTL_MS, provider) : null;
    if (cached) return cached.models;
    return ModelCatalog.fetchAll(provider, request, file);
  }

  /**
   * {@link list}, or where the vendor cannot be had (a network that is down,
   * a timeout, 429, 5xx, an answer with no list) the last list this vendor,
   * endpoint and key were served, however old, with the failure kept in
   * `stale`. Refused as `list` is where nothing is held, and always for a
   * refused key or a wrong endpoint ({@link ListingError.misconfigured}),
   * whose old list is no longer to be trusted. An injected fetch has no file
   * cache, so nothing is held.
   */
  static async listing(provider: AiProvider, request: ListingRequest): Promise<Listing> {
    const { listing, defaultBaseUrl } = listingOf(provider);
    const base = listingBase(listing, defaultBaseUrl, request.baseUrl);
    const file = request.fetchImpl ? undefined : cacheFile(provider, listing.url(base), request.apiKey);
    const cached = file ? readCache(file, CACHE_TTL_MS, provider) : null;
    if (cached) return { models: cached.models, loadedAt: cached.cachedAt };
    try {
      const models = await ModelCatalog.fetchAll(provider, request, file);
      return { models, loadedAt: Date.now() };
    } catch (err) {
      const fallsBack = err instanceof ListingError && !err.misconfigured;
      const held = fallsBack && file ? readCache(file, Infinity) : null;
      if (!held) throw err;
      return { models: held.models, loadedAt: held.cachedAt, stale: err as ListingError };
    }
  }

  /**
   * Every page, written to `file`. A refused key or a wrong endpoint
   * ({@link ListingError.misconfigured}) deletes the file: the list in it is no
   * longer this account's, so no later failure may offer it again (#310 round 2 F1).
   */
  private static async fetchAll(provider: AiProvider, request: ListingRequest, file: string | undefined): Promise<CatalogModel[]> {
    try {
      return await ModelCatalog.fetchPages(provider, request, file);
    } catch (err) {
      if (file && err instanceof ListingError && err.misconfigured) {
        try { fs.rmSync(file, { force: true }); } catch { /* empty */ }
      }
      throw err;
    }
  }

  private static async fetchPages(provider: AiProvider, request: ListingRequest, file: string | undefined): Promise<CatalogModel[]> {
    const { listing, defaultBaseUrl } = listingOf(provider);
    const base = listingBase(listing, defaultBaseUrl, request.baseUrl);
    const policy: ListingPolicy = { ...LISTING_POLICY, ...request.policy };
    const deadline = Date.now() + policy.deadlineMs;
    const headers = listing.headers(request.apiKey);
    const models: CatalogModel[] = [];
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = await ask(provider, listing.url(base, cursor), headers, request.fetchImpl ?? fetch, request.apiKey, policy, deadline, (response) => jsonBody(provider, response));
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
    const policy: ListingPolicy = { ...LISTING_POLICY, ...request.policy };
    // Only the answer's status is read: its body is left to be collected.
    await ask(provider, listing.keyCheckUrl?.(base) ?? listing.url(base), listing.headers(request.apiKey), request.fetchImpl ?? fetch, request.apiKey, policy, Date.now() + policy.deadlineMs, async () => undefined);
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
    return readCache(cacheFile(provider, meta.listing.url(base), apiKey), Infinity)?.models ?? null;
  }

  /**
   * Make every cached list of `provider`, or of every vendor when none is
   * named, owed: the next listing asks the vendor rather than serve the
   * hour's cache, yet the files stay, so a listing that then fails still
   * offers the last list (#310 F3). The user's full refresh; a key or endpoint
   * change, whose old list is no longer the account's, is {@link clearCache}.
   * Lists older Ordewells cached under the base URL alone go, as no reader
   * falls back to them.
   */
  static expire(provider?: AiProvider): void {
    expiredAt.set(provider ?? '*', Date.now());
    if (provider) return;
    try {
      const dir = globalDataDir();
      for (const name of fs.readdirSync(dir)) {
        if ((name.startsWith('model-catalog_') || name.startsWith('gemini_models_')) && name.endsWith('.json')) fs.rmSync(path.join(dir, name), { force: true });
      }
    } catch { /* empty */ }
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
