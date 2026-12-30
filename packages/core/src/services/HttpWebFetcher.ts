import * as http from 'node:http';
import * as https from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { LookupFunction } from 'node:net';
import { pipeline, type Readable } from 'node:stream';
import * as zlib from 'node:zlib';
import type { IWebFetcher, WebReadOptions } from '../interfaces/IWebFetcher';
import type { SearchHit, SearchPage } from '../interfaces/ISearchProvider';
import type { ISearchProvider } from '../interfaces/ISearchProvider';
import type { ToolOutcome } from '../interfaces/IFileSystem';
import { guardedLookup, resolveAll, type ResolveAll } from './egressGuard';
import { DuckDuckGoSearchProvider } from './DuckDuckGoSearchProvider';
import { GITHUB_API_ORIGIN, withoutApiLinks } from './gitHubJson';
import { WebResponseCache } from './WebResponseCache';
import type { DecideOptions, DecisionRecord, WebRead, WebReadDecision, WebReadPolicy } from './webReadPolicy';
import { decodeEntities } from '../utils/htmlEntities';
import { withoutTextTags } from '../utils/inlineTags';
import { textHead } from '../utils/textCut';

/**
 * The concrete `fetch`/`web_search` implementation, in core so the web server
 * and the VS Code extension share one behavior.
 *
 * Whether a read happens is the web-read policy's to decide (ADR-0027); this
 * carries it. A redirect to another origin is put to the policy again here,
 * since it saw only the first URL. Search goes through a pluggable provider
 * behind the same transport; results and pages are cached in an injected,
 * process-wide cache that saves the network but never the decision.
 */

/** The slice of a `fetch` Response the fetcher reads; the platform `fetch` satisfies it. */
export interface WebResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  body: unknown;
  text(): Promise<string>;
}

export type WebTransport = (
  url: string,
  init: { signal: AbortSignal; headers: Record<string, string>; redirect: 'manual' },
) => Promise<WebResponse>;

export interface HttpWebFetcherOptions {
  policy: WebReadDecider;
  /**
   * Injected in tests; defaults to a node:http(s) transport whose sockets
   * connect only to addresses `resolveHost` answered and the guard vetted.
   */
  fetchImpl?: WebTransport;
  maxChars?: number;
  timeoutMs?: number;
  /** Override DNS resolution (every answer for a name) in tests. */
  resolveHost?: ResolveAll;
  /** Shared across sessions in production; a fresh one per instance is the test default. */
  cache?: WebResponseCache;
  /**
   * Shared across sessions so the search cooldown is process-wide. A function
   * is asked at each search, so the backend follows the user's setting and
   * the planner in use (`SearchBackends`).
   */
  searchProvider?: ISearchProvider | (() => ISearchProvider);
  /** False for a research subagent or a read-only task, which must never prompt (see {@link forSubagent}, {@link forTask}). */
  prompting?: boolean;
}

const DEFAULT_MAX_CHARS = 40_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 2_000_000;
const MAX_REDIRECTS = 5;
/** A default UA gets refused by enough sites that it is not worth the confusing failures. */
const USER_AGENT = 'Mozilla/5.0 (compatible; Ordewell-Planner/1.0; +https://github.com/ordewell)';

const CANCELLED = 'cancelled before it finished';

const SEARCH_COOLDOWN_OUTPUT =
  'Web search is temporarily unavailable: the search provider backed off after pushing back on automated queries. Do not retry now; fetch a documentation URL you already know instead.';

/**
 * `html` cut around its `<name …>…</name>` elements, as `split` on
 * `/<name\b[^>]*>([\s\S]*?)<\/name>/i` would cut it: what stands outside them at
 * the even indexes, each one's content at the odd ones. In one pass: a page is
 * the web's and may open thousands that never close, and that regex scanned the
 * rest of the page again from each, which held the process for minutes on a
 * 2 MB page. Here no part of the page is scanned twice, and once no closing
 * tag is left, no later opening can have one.
 */
function aroundElements(html: string, name: string): string[] {
  const open = new RegExp(`<${name}\\b`, 'gi');
  const close = new RegExp(`</${name}>`, 'gi');
  const parts: string[] = [];
  let kept = 0;
  let tagEnd = -1;
  for (let at = open.exec(html); at; at = open.exec(html)) {
    if (tagEnd < open.lastIndex) tagEnd = html.indexOf('>', open.lastIndex);
    if (tagEnd < 0) break;
    close.lastIndex = tagEnd + 1;
    const closing = close.exec(html);
    if (!closing) break;
    parts.push(html.slice(kept, at.index), html.slice(tagEnd + 1, closing.index));
    kept = close.lastIndex;
    open.lastIndex = kept;
  }
  return [...parts, html.slice(kept)];
}

function withoutElements(html: string, name: string): string {
  return aroundElements(html, name).filter((_, i) => i % 2 === 0).join(' ');
}

/** A start tag, read past the `>` and `<!--` its quoted values may hold. */
const START_TAG = /<[a-z](?:[^<>=]|=\s*"[^"]*"|=\s*'[^']*'|=(?!\s*["']))*>/iy;

/**
 * A comment is not on the page, whatever markup it holds, and stands for no
 * space: a page React rendered writes `v<!-- -->1.2`. As in a browser,
 * whichever opens first holds the other, so a `<!--` in a script or a quoted
 * value opens none, and `--!>` closes one too. One that never closes is left,
 * though a browser would hide the rest of the page with it.
 */
function withoutComments(html: string): string {
  const opener = /<!--|<(?:(script|style|noscript|textarea|title)\b|[a-z])/gi;
  const shown: string[] = [];
  let kept = 0;
  // An end not found once is nowhere further on, and each search would scan the rest of the page.
  const absent = new Set<string>();
  const endOf = (pattern: RegExp, from: number) => {
    if (absent.has(pattern.source)) return undefined;
    pattern.lastIndex = from;
    if (pattern.test(html)) return pattern.lastIndex;
    absent.add(pattern.source);
    return undefined;
  };
  for (let at = opener.exec(html); at; at = opener.exec(html)) {
    if (at[0] === '<!--') {
      // From the opening's own dashes: `<!-->` and `<!--->` are whole comments.
      const end = endOf(/-->|(?<!<!)--!>/g, at.index + 2);
      if (end === undefined) continue;
      shown.push(html.slice(kept, at.index));
      kept = opener.lastIndex = end;
    } else if (at[1]) {
      opener.lastIndex = endOf(new RegExp(`</${at[1].toLowerCase()}>`, 'gi'), opener.lastIndex) ?? opener.lastIndex;
    } else {
      START_TAG.lastIndex = at.index;
      if (START_TAG.test(html)) opener.lastIndex = START_TAG.lastIndex;
    }
  }
  return [...shown, html.slice(kept)].join('');
}

function replaceTags(html: string, by: '' | ' '): string {
  // A `<` after the last `>` opens no tag, and the tag regex would scan the rest of the page from each one.
  const lastTag = html.lastIndexOf('>') + 1;
  return html.slice(0, lastTag).replace(/<[^>]+>/g, by) + html.slice(lastTag);
}

function proseText(html: string): string {
  const lines = withoutTextTags(html)
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n');
  return decodeEntities(replaceTags(lines, ' '))
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .trim();
}

/**
 * A `<pre>` block as the page shows it. Its spaces are part of the text, the
 * nesting of a YAML or Python example among it, and a highlighter wraps each
 * token in a tag of its own, so a tag stands for no space. A line's own block
 * element ends it once, whether or not a newline is written there too.
 */
function preText(html: string): string {
  const lines = html
    .replace(/\r\n?/g, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/(?:\n?<\/(?:p|div|li|tr)>)+/gi, '\n');
  return decodeEntities(replaceTags(lines, '')).replace(/^(?:[ \t]*\n)+/, '').trimEnd();
}

function htmlToText(html: string): string {
  // Comments go first: one may hold a `<script>` that opens none.
  const shown = ['script', 'style', 'noscript'].reduce(withoutElements, withoutComments(html));
  return aroundElements(shown, 'pre')
    .map((part, i) => (i % 2 === 0 ? proseText(part) : preText(part)))
    .filter(Boolean)
    .join('\n\n');
}

function formatHits(hits: SearchHit[], withheld: number, query: string): ToolOutcome {
  const note = withheld === 0 ? ''
    : withheld === 1 ? '1 result withheld: its site is excluded by the planner allowlist.'
      : `${withheld} results withheld: their sites are excluded by the planner allowlist.`;
  if (hits.length === 0) {
    return { success: false, output: `No results for "${query}" that the planner allowlist lets you read. ${note}`, truncated: false };
  }
  const output = hits
    .map((hit, i) => `${i + 1}. ${hit.title}\n   ${hit.url}${hit.snippet ? `\n   ${hit.snippet}` : ''}`)
    .join('\n\n');
  return { success: true, output: note ? `${output}\n\n${note}` : output, truncated: false };
}

function sanitizeError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/abort/i.test(msg)) return 'timed out';
  if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH/i.test(msg)) return 'host not reachable';
  if (/ENOTFOUND|getaddrinfo/i.test(msg)) return 'host not found';
  return msg.replace(/https?:\/\/\S+/g, '<url>');
}

/** `origin` is where the body came from, after any redirect; `cacheFor` is from {@link sharedLifetime}. */
type FetchedPage =
  | { ok: true; status: number; origin: string; body: string; isHtml: boolean; truncated: boolean; cacheFor: number }
  | { ok: false; status?: number; error: string };

/**
 * How long, in ms, a response may sit in the shared cache; 0 is never and
 * `Infinity` leaves it to the cache's own TTL. `no-store`/`private` or a
 * `Set-Cookie` marks a response session-specific, and `no-cache` asks for a
 * revalidation this cache cannot make.
 */
function sharedLifetime(cacheControl: string, setCookie: string | null): number {
  if (setCookie || /(?:^|,)\s*(?:no-store|private|no-cache)\b/i.test(cacheControl)) return 0;
  const ages = [...cacheControl.matchAll(/(?:^|,)\s*(?:max-age|s-maxage)\s*=\s*"?(\d+)/gi)].map((m) => Number(m[1]) * 1000);
  return ages.length ? Math.min(...ages) : Infinity;
}

type WebReadDecider = Pick<WebReadPolicy, 'decide'> & Partial<Pick<WebReadPolicy, 'searchesUnasked' | 'remaining' | 'forTask' | 'excluded'>>;

export class HttpWebFetcher implements IWebFetcher {
  private readonly policy: WebReadDecider;
  private readonly fetchImpl: WebTransport;
  private readonly maxChars: number;
  private readonly timeoutMs: number;
  private readonly resolveHost: ResolveAll;
  private readonly cache: WebResponseCache;
  private readonly searchProvider: ISearchProvider | (() => ISearchProvider);
  private readonly prompting: boolean;

  constructor(opts: HttpWebFetcherOptions) {
    this.policy = opts.policy;
    this.maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.resolveHost = opts.resolveHost ?? resolveAll;
    this.fetchImpl = opts.fetchImpl ?? pinnedTransport(guardedLookup(this.resolveHost));
    this.cache = opts.cache ?? new WebResponseCache();
    this.searchProvider = opts.searchProvider ?? new DuckDuckGoSearchProvider();
    this.prompting = opts.prompting ?? true;
  }

  decide(read: WebRead): Promise<WebReadDecision> {
    return this.policy.decide(read, this.decideOptions);
  }

  private get decideOptions(): DecideOptions {
    return { prompting: this.prompting };
  }

  private optionsOf(record: DecisionRecord | undefined): DecideOptions {
    return record ? { ...this.decideOptions, record } : this.decideOptions;
  }

  forSubagent(): IWebFetcher {
    return this.nonPrompting(this.policy);
  }

  /**
   * The fetcher for one read-only task attempt (ADR-0046): a subagent's, never
   * prompting, over the policy's {@link WebReadPolicy.forTask}, so the attempt
   * has a budget of its own while the cache, transport and search provider,
   * and with them the search cooldown, stay the session's.
   */
  forTask(task: string): IWebFetcher | undefined {
    const policy = this.policy.forTask?.(task);
    return policy ? this.nonPrompting(policy) : undefined;
  }

  private nonPrompting(policy: WebReadDecider): HttpWebFetcher {
    return new HttpWebFetcher({
      policy,
      fetchImpl: this.fetchImpl,
      maxChars: this.maxChars,
      timeoutMs: this.timeoutMs,
      resolveHost: this.resolveHost,
      cache: this.cache,
      searchProvider: this.searchProvider,
      prompting: false,
    });
  }

  searchesUnasked(provider: string): boolean {
    return this.policy.searchesUnasked?.(provider) ?? false;
  }

  remaining(): number | undefined {
    return this.policy.remaining?.();
  }

  async fetch(url: string, opts: WebReadOptions = {}): Promise<ToolOutcome> {
    const { signal, record } = opts;
    if (signal?.aborted) return cancelled('Fetch');
    const decision = await this.policy.decide({ kind: 'fetch', url }, this.optionsOf(record));
    if (!decision.allowed) return { success: false, output: decision.reason, truncated: false };
    // Decided while the caller may have gone: nothing leaves for a read nobody waits on.
    if (signal?.aborted) return cancelled('Fetch');
    return this.get(url, 'Fetch', opts);
  }

  async search(query: string, opts: WebReadOptions = {}): Promise<ToolOutcome> {
    const { signal, record } = opts;
    if (signal?.aborted) return cancelled('Web search');
    // Chosen once per search, so the policy decides for the backend the query goes to.
    const provider = typeof this.searchProvider === 'function' ? this.searchProvider() : this.searchProvider;

    // Before the policy: a search that would only answer "temporarily
    // unavailable", or that a backend the user has not finished setting up
    // cannot run, must not prompt a Guarded user or spend a budgeted read. No
    // request goes out, and the planner is pointed at `fetch` for URLs it
    // already knows.
    const unavailable = provider.unavailable?.();
    if (unavailable) return { success: false, output: `Web search is unavailable. ${unavailable}`, truncated: false };
    if (provider.coolingDown()) return { success: false, output: SEARCH_COOLDOWN_OUTPUT, truncated: false };

    const decision = await this.policy.decide({ kind: 'search', query, provider: provider.id, providerName: provider.name }, this.optionsOf(record));
    if (!decision.allowed) return { success: false, output: decision.reason, truncated: false };
    if (signal?.aborted) return cancelled('Web search');

    // The cache saves the network, never the decision: the policy ran first, so
    // a hit is refused by an exclusion, the secret check, a Guarded approval or
    // the budget exactly as a live search would be.
    const scope = provider.cacheScope ? provider.cacheScope() : provider.id;
    const cacheKey = scope === undefined ? undefined : `${scope}\u0000${query}`;
    const cached = cacheKey === undefined ? undefined : this.cache.getSearch(cacheKey);
    if (cached) return this.readable(cached, query);

    const outcome = await provider.search(query, (url) => this.getSearchPage(url, opts), signal);
    switch (outcome.kind) {
      case 'hits':
        if (cacheKey !== undefined) this.cache.setSearch(cacheKey, outcome.hits);
        return this.readable(outcome.hits, query);
      case 'none':
        return {
          success: false,
          output: `No results could be parsed for "${query}". Search is best-effort; if you already know a documentation URL, use the fetch tool directly.`,
          truncated: false,
        };
      case 'blocked':
        return { success: false, output: SEARCH_COOLDOWN_OUTPUT, truncated: false };
      case 'error':
        return { success: false, output: `Web search failed: ${outcome.error}`, truncated: false };
    }
  }

  /**
   * The hits a fetch could read, after the policy's exclusions: a backend
   * picks its sources itself, so an excluded site, or one a redirect link
   * stands for, is never put in front of the planner. Judged on every
   * answer, a cached one too, since the allowlist may have changed.
   */
  private readable(hits: SearchHit[], query: string): ToolOutcome {
    const excluded = (hit: SearchHit) => this.policy.excluded?.(hit.url) || (hit.site !== undefined && this.policy.excluded?.(`https://${hit.site}/`));
    const kept = hits.filter((hit) => !excluded(hit));
    return formatHits(kept, hits.length - kept.length, query);
  }

  private async get(url: string, label: string, opts: WebReadOptions): Promise<ToolOutcome> {
    const cached = this.cache.getFetch(url);
    // Only a body its own origin answered is cached.
    if (cached) return this.render(cached.body, cached.isHtml, false, new URL(url).origin);

    const page = await this.request(url, opts);
    if (!page.ok) return { success: false, output: `${label} failed: ${page.error}`, truncated: false };
    // Keyed by the URL asked for, so a body another origin answered would reach
    // later sessions that were never decided for that origin.
    if (page.cacheFor > 0 && !page.truncated && page.origin === new URL(url).origin) {
      this.cache.setFetch(url, { body: page.body, isHtml: page.isHtml }, page.cacheFor);
    }
    return this.render(page.body, page.isHtml, page.truncated, page.origin);
  }

  private render(body: string, isHtml: boolean, byteTruncated: boolean, origin: string): ToolOutcome {
    const lean = origin === GITHUB_API_ORIGIN && !isHtml ? withoutApiLinks(body) : undefined;
    const text = lean ?? (isHtml ? htmlToText(body) : body);
    const note = lean === undefined ? '' : '\n\n[Links to the GitHub API and to avatars were left out.]';
    if (byteTruncated || text.length > this.maxChars) {
      const sliced = textHead(text, this.maxChars);
      return {
        success: true,
        output: `${sliced}\n\n[... truncated to ${this.maxChars} chars, total ${text.length}${byteTruncated ? '+, body was byte-capped at the source' : ''}]${note}`,
        truncated: true,
      };
    }
    return { success: true, output: `${text}${note}`, truncated: false };
  }

  private async getSearchPage(url: string, opts: WebReadOptions): Promise<SearchPage> {
    const page = await this.request(url, opts);
    return page.ok
      ? { ok: true, status: page.status, body: page.body }
      : { ok: false, status: page.status, error: page.error };
  }

  private async request(url: string, { signal, record }: WebReadOptions): Promise<FetchedPage> {
    let current = new URL(url);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (signal?.aborted) return { ok: false, error: CANCELLED };
      const result = await this.hop(current, signal);
      if (!('redirect' in result)) return result;
      // Decided outside the hop's timer: in Guarded it may wait on a person.
      const refused = await this.refuseRedirect(current, result.redirect, record);
      if (refused) return { ok: false, status: result.status, error: refused };
      current = result.redirect;
    }
    return { ok: false, error: `too many redirects (>${MAX_REDIRECTS})` };
  }

  /**
   * Why a redirect must not be followed, or `undefined` if it may. The policy
   * decided only the first URL, so a hop to another origin is a new read with
   * the same decision; otherwise a redirect would carry the fetch past an
   * exclusion, a Guarded grant or the budget.
   */
  private async refuseRedirect(from: URL, to: URL, record: DecisionRecord | undefined): Promise<string | undefined> {
    if (to.protocol !== 'https:' && to.protocol !== 'http:') return 'redirect to a non-HTTP scheme';
    if (from.protocol === 'https:' && to.protocol === 'http:') return 'redirect from https to plain http';
    if (to.origin === from.origin) return undefined;
    const decision = await this.policy.decide({ kind: 'fetch', url: to.href }, this.optionsOf(record));
    // The new URL is left out: the policy's reason already names what it may.
    return decision.allowed ? undefined : `the page redirected to another origin, which was refused. ${decision.reason}`;
  }

  private async hop(url: URL, signal: AbortSignal | undefined): Promise<FetchedPage | { redirect: URL; status: number }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const abandon = () => controller.abort();
    signal?.addEventListener('abort', abandon, { once: true });
    try {
      const res = await this.fetchImpl(url.href, {
        signal: controller.signal,
        headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8' },
        redirect: 'manual',
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) return { ok: false, status: res.status, error: `redirect (${res.status}) with no Location` };
        return { redirect: new URL(location, url), status: res.status };
      }
      if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };

      const contentType = res.headers.get('content-type') ?? '';
      const cacheFor = sharedLifetime(res.headers.get('cache-control') ?? '', res.headers.get('set-cookie'));
      const { body, truncated } = await readBounded(res, MAX_BODY_BYTES, contentType);
      return { ok: true, status: res.status, origin: url.origin, body, isHtml: isMarkup(contentType), truncated, cacheFor };
    } catch (err) {
      return { ok: false, error: signal?.aborted ? CANCELLED : sanitizeError(err) };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abandon);
      // Releases the socket of a redirect or error response whose body was
      // never read; a no-op once the body has been consumed.
      controller.abort();
    }
  }
}

function cancelled(label: string): ToolOutcome {
  return { success: false, output: `${label} ${CANCELLED}.`, truncated: false };
}

function isAsyncIterable(value: unknown): value is AsyncIterable<Uint8Array> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value;
}

/** How far into a page the HTML standard looks for its `<meta>` charset. */
const CHARSET_PRESCAN_BYTES = 1024;

/**
 * The encoding a page's own `<meta>` names: a `charset` attribute, or the
 * `content` beside `http-equiv="Content-Type"`. A comment or a description
 * that mentions one names nothing.
 */
function metaCharset(start: string): string | undefined {
  const tags = start.replace(/<!--[\s\S]*?(?:-->|$)/g, '').matchAll(/<meta\b((?:"[^"]*"|'[^']*'|[^"'>])*)/gi);
  for (const [, tag] of tags) {
    const attributes = new Map([...tag.matchAll(/([^\s"'/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)]
      .map((m) => [m[1].toLowerCase(), m[2] ?? m[3] ?? m[4] ?? '']));
    const named = attributes.get('charset')?.trim()
      || (attributes.get('http-equiv')?.toLowerCase() === 'content-type'
        ? /charset\s*=\s*["']?\s*([^\s"';]+)/i.exec(attributes.get('content') ?? '')?.[1]
        : undefined);
    if (named) return named;
  }
  return undefined;
}

/**
 * The encoding a body says it is in, as a browser reads it: its byte order
 * mark, then the `Content-Type` header, then the page's own `<meta>` or XML
 * declaration. UTF-8 when it says none, or one this runtime cannot decode.
 */
function bodyDecoder(body: Buffer, contentType: string): TextDecoder {
  const start = body.subarray(0, CHARSET_PRESCAN_BYTES).toString('latin1');
  const mark = /^(?:(\xef\xbb\xbf)|(\xff\xfe)|(\xfe\xff))/.exec(start);
  const marked = mark && (mark[1] ? 'utf-8' : mark[2] ? 'utf-16le' : 'utf-16be');
  const sent = /;\s*charset\s*=\s*["']?([^\s"';]+)/i.exec(contentType)?.[1];
  const written = isMarkup(contentType)
    ? metaCharset(start) ?? /^\s*<\?xml\b[^>]*?\bencoding\s*=\s*["']([^"']+)/i.exec(start)?.[1]
    : undefined;
  // A declaration that could be read byte by byte is not in UTF-16, whatever it says.
  const label = marked ?? sent ?? (written && /^utf-?16/i.test(written) ? 'utf-8' : written) ?? 'utf-8';
  try {
    return new TextDecoder(label);
  } catch {
    return new TextDecoder();
  }
}

function isMarkup(contentType: string): boolean {
  return /html|xml/i.test(contentType);
}

async function readBounded(res: WebResponse, maxBytes: number, contentType: string): Promise<{ body: string; truncated: boolean }> {
  return isAsyncIterable(res.body) ? readFromIterable(res.body, maxBytes, contentType) : readFromText(res, maxBytes);
}

async function readFromIterable(source: AsyncIterable<Uint8Array>, maxBytes: number, contentType: string): Promise<{ body: string; truncated: boolean }> {
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  for await (const chunk of source) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (total + buf.length > maxBytes) {
      chunks.push(buf.subarray(0, maxBytes - total));
      total = maxBytes;
      truncated = true;
      break;
    }
    chunks.push(buf);
    total += buf.length;
  }
  const body = Buffer.concat(chunks);
  const decoder = bodyDecoder(body, contentType);
  // Streamed, then flushed: in one call Node 20 and early 22 read windows-1252 as Latin-1.
  return { body: decoder.decode(body, { stream: true }) + decoder.decode(), truncated };
}

async function readFromText(res: WebResponse, maxBytes: number): Promise<{ body: string; truncated: boolean }> {
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { body: text, truncated: false };
  return { body: Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8'), truncated: true };
}

function headerGetter(res: IncomingMessage): WebResponse['headers'] {
  return {
    get: (name) => {
      const value = res.headers[name.toLowerCase()];
      if (value === undefined) return null;
      return Array.isArray(value) ? value.join(', ') : value;
    },
  };
}

function decodedBody(res: IncomingMessage): Readable {
  const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
  const decoder = encoding === 'gzip' || encoding === 'x-gzip' ? zlib.createGunzip()
    : encoding === 'deflate' ? zlib.createInflate()
      : encoding === 'br' ? zlib.createBrotliDecompress()
        : undefined;
  if (!decoder) return res;
  // pipeline forwards a source or decode error to the decoder, where the
  // bounded reader's iteration surfaces it.
  pipeline(res, decoder, () => undefined);
  return decoder;
}

/**
 * GET over node:http(s) with the vetted `lookup`, replacing the platform
 * `fetch`, which resolves names itself and so cannot be pinned. Redirects are
 * left to the caller (each hop gets its own vetted connection), and nothing
 * from the URL's userinfo is sent.
 */
export function pinnedTransport(lookup: LookupFunction): WebTransport {
  return (url, init) => new Promise<WebResponse>((resolve, reject) => {
    const target = new URL(url);
    const client = target.protocol === 'https:' ? https : http;
    const req = client.request(
      {
        protocol: target.protocol,
        hostname: target.hostname.replace(/^\[|\]$/g, ''),
        port: target.port || undefined,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        // Sent, and decoded below, because the platform fetch did the same and
        // some hosts challenge clients that don't.
        headers: { ...init.headers, 'accept-encoding': 'gzip, deflate, br' },
        signal: init.signal,
        lookup,
        // A pooled keep-alive socket would be reused without a fresh lookup.
        agent: false,
      },
      (res) => {
        // The fetcher aborts once it is done with a response; without a
        // listener that teardown error on an unread body would be uncaught.
        res.on('error', () => undefined);
        const body = decodedBody(res);
        resolve({
          ok: res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode ?? 0,
          headers: headerGetter(res),
          body,
          text: async () => (await readFromIterable(body, Infinity, String(res.headers['content-type'] ?? ''))).body,
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}
