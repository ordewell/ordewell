import type { ISearchProvider, SearchHit, SearchOutcome } from '../interfaces/ISearchProvider';
import { withoutTextTags } from '../utils/inlineTags';
import { textHead } from '../utils/textCut';

/**
 * Search backends reached over an API rather than a scraped page (ADR-0027,
 * Search backends): the planner provider's own web search, and the keyed
 * backends only the user configures. Each is one more provider behind the
 * fetcher's seam, so the web-read policy decides every query before it is
 * sent and filters every hit after it returns; nothing here decides.
 *
 * They call their endpoint with the platform `fetch` and a credential, as the
 * planner's own completion calls do: the pinned page transport sends nothing
 * of the user's, and these endpoints are the user's choice, not the model's.
 */

type Fetch = typeof globalThis.fetch;

const TIMEOUT_MS = 60_000;
const MAX_HITS = 10;
const MAX_SNIPPET = 300;
const COOLDOWN_BASE_MS = 30_000;
const COOLDOWN_MAX_MS = 5 * 60_000;

/** What the model is asked to do with the query: search, and answer briefly with every claim cited. */
const SEARCH_INSTRUCTIONS =
  'Search the web for the query below and answer in a few sentences, citing a source for every claim. Prefer official documentation, changelogs and release notes.';

/**
 * A push-back (HTTP 429) cools the provider down for every session in the
 * process, growing on repeats and reset by a success, as DuckDuckGo's does:
 * hammering a rate-limited endpoint only spends budget on refusals.
 */
class Cooldown {
  private failures = 0;
  private until = 0;

  constructor(private readonly now: () => number) {}

  active(): boolean {
    return this.now() < this.until;
  }

  pushedBack(): void {
    if (this.active()) return;
    this.failures += 1;
    this.until = this.now() + Math.min(COOLDOWN_BASE_MS * 2 ** (this.failures - 1), COOLDOWN_MAX_MS);
  }

  succeeded(): void {
    this.failures = 0;
    this.until = 0;
  }
}

export interface ApiSearchOptions {
  apiKey: string;
  /** The provider's endpoint as the planner reaches it; its default when absent. */
  baseUrl?: string;
  fetch?: Fetch;
  now?: () => number;
}

export interface NativeSearchOptions extends ApiSearchOptions {
  /** The model that runs the search: the research subagent's, which follows the planner's unless pinned. */
  model: string;
}

type Request = { url: string; init: RequestInit };

/**
 * One JSON request and its answer's mapping, with every failure turned into
 * an outcome the fetcher already words for the planner. A provider's error
 * body is never echoed whole: only its message, short, with URLs removed and
 * the held key redacted, since the planner and a task model read it.
 */
abstract class ApiSearchProvider implements ISearchProvider {
  abstract readonly id: string;
  abstract readonly name: string;
  protected readonly fetchImpl: Fetch;
  private readonly cooldown: Cooldown;
  private readonly apiKey: string;

  constructor(options: { apiKey?: string; fetch?: Fetch; now?: () => number }) {
    this.apiKey = options.apiKey ?? '';
    // Read at each call, and never as a method of this object, which a platform `fetch` refuses.
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.cooldown = new Cooldown(options.now ?? Date.now);
  }

  coolingDown(): boolean {
    return this.cooldown.active();
  }

  /**
   * Results answer from a public web index, so they may be shared, but only
   * with a fetcher reaching the same endpoint: a changed backend URL is asked
   * afresh. The key is no part of it, nor ever put in the cache.
   */
  cacheScope(): string | undefined {
    const endpoint = new URL(this.request('').url);
    return `${this.id}\u0000${endpoint.origin}${endpoint.pathname}`;
  }

  protected abstract request(query: string): Request;
  protected abstract hits(body: unknown): SearchHit[];

  async search(query: string, _get: unknown, signal?: AbortSignal): Promise<SearchOutcome> {
    const { url, init } = this.request(query);
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    let res: Response;
    try {
      res = await this.fetchImpl(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch (err) {
      return { kind: 'error', error: signal?.aborted ? 'cancelled before it finished' : networkError(err) };
    }
    if (res.status === 429) {
      this.cooldown.pushedBack();
      return { kind: 'blocked', reason: 'HTTP 429' };
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return { kind: 'error', error: res.ok ? `${this.name} answered with something other than JSON` : `HTTP ${res.status}` };
    }
    if (!res.ok) return { kind: 'error', error: httpError(this.name, res.status, body, this.apiKey) };
    const hits = dedupe(this.hits(body)).slice(0, MAX_HITS);
    if (hits.length === 0) return { kind: 'none' };
    this.cooldown.succeeded();
    return { kind: 'hits', hits };
  }
}

/** OpenAI's Responses API with its `web_search` tool, on the planner's OpenAI key. */
export class OpenAiNativeSearch extends ApiSearchProvider {
  readonly id = 'openai';
  readonly name = 'OpenAI web search';

  constructor(private readonly options: NativeSearchOptions) {
    super(options);
  }

  protected request(query: string): Request {
    return {
      url: `${trimSlash(this.options.baseUrl || 'https://api.openai.com/v1')}/responses`,
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.options.apiKey}` },
        body: JSON.stringify({
          model: this.options.model,
          instructions: SEARCH_INSTRUCTIONS,
          input: `Query: ${query}`,
          tools: [{ type: 'web_search' }],
          tool_choice: 'required',
          store: false,
        }),
      },
    };
  }

  protected hits(body: unknown): SearchHit[] {
    const hits: SearchHit[] = [];
    for (const item of arrayAt(body, 'output')) {
      if (field(item, 'type') !== 'message') continue;
      for (const part of arrayAt(item, 'content')) {
        const text = stringAt(part, 'text') ?? '';
        for (const note of arrayAt(part, 'annotations')) {
          if (field(note, 'type') !== 'url_citation') continue;
          const hit = citedHit(stringAt(note, 'url'), stringAt(note, 'title'), sentenceBefore(text, numberAt(note, 'start_index')));
          if (hit) hits.push(hit);
        }
      }
    }
    return hits;
  }
}

/**
 * OpenRouter's chat completions with its `web` plugin, on the planner's
 * OpenRouter key and for any model it routes. A citation carries an excerpt
 * of the page, which beats the model's own sentence as a snippet.
 */
export class OpenRouterNativeSearch extends ApiSearchProvider {
  readonly id = 'openrouter';
  readonly name = 'OpenRouter web search';

  constructor(private readonly options: NativeSearchOptions) {
    super(options);
  }

  protected request(query: string): Request {
    return {
      url: `${trimSlash(this.options.baseUrl || 'https://openrouter.ai/api/v1')}/chat/completions`,
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.options.apiKey}` },
        body: JSON.stringify({
          model: this.options.model,
          messages: [{ role: 'system', content: SEARCH_INSTRUCTIONS }, { role: 'user', content: `Query: ${query}` }],
          plugins: [{ id: 'web', max_results: 5 }],
        }),
      },
    };
  }

  protected hits(body: unknown): SearchHit[] {
    const message = field(arrayAt(body, 'choices')[0], 'message');
    const text = stringAt(message, 'content') ?? '';
    return arrayAt(message, 'annotations').flatMap((note) => {
      if (field(note, 'type') !== 'url_citation') return [];
      const cite = field(note, 'url_citation');
      const excerpt = clip(plain(stringAt(cite, 'content') ?? ''));
      const hit = citedHit(stringAt(cite, 'url'), stringAt(cite, 'title'), excerpt ?? sentenceBefore(text, numberAt(cite, 'start_index')));
      return hit ? [hit] : [];
    });
  }
}

/**
 * Gemini's `generateContent` grounded on Google Search, on the planner's
 * Gemini key. Its sources are Google redirect links titled with the site they
 * lead to; the site is kept on the hit, since the redirect's own origin says
 * nothing an exclusion could match.
 */
export class GeminiNativeSearch extends ApiSearchProvider {
  readonly id = 'google';
  readonly name = 'Gemini Google Search grounding';

  constructor(private readonly options: NativeSearchOptions) {
    super(options);
  }

  protected request(query: string): Request {
    const base = trimSlash(this.options.baseUrl || 'https://generativelanguage.googleapis.com');
    const model = this.options.model.replace(/^models\//, '');
    return {
      url: `${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': this.options.apiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SEARCH_INSTRUCTIONS }] },
          contents: [{ role: 'user', parts: [{ text: `Query: ${query}` }] }],
          tools: [{ google_search: {} }],
        }),
      },
    };
  }

  protected hits(body: unknown): SearchHit[] {
    const grounding = field(arrayAt(body, 'candidates')[0], 'groundingMetadata');
    const supports = arrayAt(grounding, 'groundingSupports');
    return arrayAt(grounding, 'groundingChunks').flatMap((chunk, index) => {
      const web = field(chunk, 'web');
      const support = supports.find((s) => arrayAt(s, 'groundingChunkIndices').includes(index));
      const hit = citedHit(stringAt(web, 'uri'), stringAt(web, 'title'), clip(plain(stringAt(field(support, 'segment'), 'text') ?? '')));
      const site = siteOf(stringAt(web, 'title'));
      return hit ? [{ ...hit, ...(site ? { site } : {}) }] : [];
    });
  }
}

/**
 * The Brave Search API: a keyed backend the user sets up (`/key-set brave`).
 * Its key goes in a header, never the URL.
 */
export class BraveSearch extends ApiSearchProvider {
  readonly id = 'brave';
  readonly name = 'Brave Search';

  constructor(private readonly options: ApiSearchOptions) {
    super(options);
  }

  protected request(query: string): Request {
    return {
      url: `${trimSlash(this.options.baseUrl || 'https://api.search.brave.com')}/res/v1/web/search?q=${encodeURIComponent(query)}&count=${MAX_HITS}`,
      init: { method: 'GET', headers: { accept: 'application/json', 'x-subscription-token': this.options.apiKey } },
    };
  }

  protected hits(body: unknown): SearchHit[] {
    return listedHits(arrayAt(field(body, 'web'), 'results'), 'description');
  }
}

/**
 * A SearXNG instance the user runs or trusts (`/key-set searxng <url>`). It
 * is the user's own endpoint, so it may be on their machine or network; a key,
 * when set, is for a proxy in front of it.
 */
export class SearxngSearch extends ApiSearchProvider {
  readonly id = 'searxng';
  readonly name = 'SearXNG';

  constructor(private readonly options: ApiSearchOptions & { baseUrl: string }) {
    super(options);
  }

  protected request(query: string): Request {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;
    return { url: `${trimSlash(this.options.baseUrl)}/search?q=${encodeURIComponent(query)}&format=json`, init: { method: 'GET', headers } };
  }

  /** The user's own instance may index private pages: its results never enter the shared, public-only cache. */
  override cacheScope(): undefined {
    return undefined;
  }

  protected hits(body: unknown): SearchHit[] {
    return listedHits(arrayAt(body, 'results'), 'content');
  }
}

// --- Mapping helpers -------------------------------------------------------

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
}

function arrayAt(value: unknown, key: string): unknown[] {
  const found = field(value, key);
  return Array.isArray(found) ? found : [];
}

function stringAt(value: unknown, key: string): string | undefined {
  const found = field(value, key);
  return typeof found === 'string' ? found : undefined;
}

function numberAt(value: unknown, key: string): number | undefined {
  const found = field(value, key);
  return typeof found === 'number' && Number.isInteger(found) && found >= 0 ? found : undefined;
}

/** A hit for a cited source, or none for a URL the planner could not fetch. */
function citedHit(url: string | undefined, title: string | undefined, snippet: string | undefined): SearchHit | undefined {
  if (!url) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  const name = plain(title ?? '') || parsed.hostname;
  return { title: name, url: parsed.href, ...(snippet ? { snippet } : {}) };
}

/**
 * The sentence a citation closes, as its snippet: the text before the
 * citation's marker, back to the previous sentence or line break.
 */
function sentenceBefore(text: string, index: number | undefined): string | undefined {
  if (index === undefined || index > text.length) return undefined;
  const before = text.slice(0, index);
  const start = Math.max(before.lastIndexOf('. '), before.lastIndexOf('\n'));
  return clip(plain(before.slice(start + 1)));
}

/** A grounding chunk's title, when it is a host name, which is how Gemini names the site. */
function siteOf(title: string | undefined): string | undefined {
  const host = title?.trim().toLowerCase();
  return host && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) ? host : undefined;
}

/** A search API's result list: a title, a URL and a snippet under `snippetKey`. */
function listedHits(results: unknown[], snippetKey: string): SearchHit[] {
  return results.flatMap((result) => {
    const hit = citedHit(stringAt(result, 'url'), stringAt(result, 'title'), clip(plain(stringAt(result, snippetKey) ?? '')));
    return hit ? [hit] : [];
  });
}

function plain(text: string): string {
  // A `span` here is an API's highlight of a match, so unlike a page's it stands for no space.
  return withoutTextTags(text).replace(/<\/?span\b[^<>]*>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function clip(text: string): string | undefined {
  if (!text) return undefined;
  return text.length > MAX_SNIPPET ? `${textHead(text, MAX_SNIPPET - 1)}…` : text;
}

/** One hit per URL: a source cited twice keeps its first snippet. */
function dedupe(hits: SearchHit[]): SearchHit[] {
  const seen = new Set<string>();
  return hits.filter((hit) => !seen.has(hit.url) && seen.add(hit.url));
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function networkError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/abort|timeout/i.test(msg) || (err instanceof Error && err.name === 'TimeoutError')) return 'timed out';
  return 'the search endpoint could not be reached';
}

function httpError(name: string, status: number, body: unknown, apiKey: string): string {
  const message = stringAt(field(body, 'error'), 'message') ?? stringAt(body, 'message') ?? stringAt(body, 'error');
  // Redacted before the clip, so a key cut at the clip cannot leave its head behind.
  const redacted = message && apiKey ? message.split(apiKey).join('<redacted>') : message;
  const said = redacted ? `: ${clip(redacted.replace(/https?:\/\/\S+/g, '<url>'))}` : '';
  if (status === 401 || status === 403) return `${name} refused the API key (HTTP ${status})${said}; ask the user to check it`;
  return `${name} answered HTTP ${status}${said}`;
}
