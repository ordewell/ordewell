import type { IConfig } from '../interfaces/IConfig';
import type { ISearchProvider, SearchOutcome } from '../interfaces/ISearchProvider';
import { BraveSearch, GeminiNativeSearch, OpenAiNativeSearch, OpenRouterNativeSearch, SearxngSearch } from './apiSearchProviders';
import { sharedSearchProvider } from './DuckDuckGoSearchProvider';
import { stripModelPrefix } from './ProviderRegistry';
import { WEB_SEARCH_ENV, WEB_SEARCH_KEY_ENV, WEB_SEARCH_URL_ENV } from './webSearchEnv';

/**
 * Which backend Ordewell's own `web_search` sends a query to (ADR-0027,
 * Search backends), from the user's settings in `webSearchEnv.ts`.
 * DuckDuckGo's lite page is the default and needs nothing; `native` uses the
 * API planner's own provider's search, on its key; `brave` and `searxng` are
 * keyed backends only the user configures.
 */
export const WEB_SEARCH_BACKENDS = ['duckduckgo', 'native', 'brave', 'searxng'] as const;
export type WebSearchBackend = (typeof WEB_SEARCH_BACKENDS)[number];

/** What choosing a backend reads of the planner's configuration. */
export type SearchConfig = Pick<IConfig, 'aiProvider' | 'researchSubagentModel' | 'getProviderApiKey' | 'getProviderBaseUrl'>;

type Env = Record<string, string | undefined>;

export interface SearchBackendsOptions {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  duckduckgo?: ISearchProvider;
}

/**
 * The providers in use, one per configuration and kept for the process's
 * life, so a push-back's cooldown is seen by every session searching through
 * the same backend, as DuckDuckGo's is.
 */
export class SearchBackends {
  private readonly made = new Map<string, ISearchProvider>();
  private readonly duckduckgo: ISearchProvider;

  constructor(private readonly options: SearchBackendsOptions = {}) {
    this.duckduckgo = options.duckduckgo ?? sharedSearchProvider;
  }

  /** The provider one search goes to, read afresh each time so a setting or planner change applies to the next. */
  providerFor(config: SearchConfig, env: Env): ISearchProvider {
    const raw = (env[WEB_SEARCH_ENV] ?? '').trim();
    const backend = raw.toLowerCase() || 'duckduckgo';
    const key = (env[WEB_SEARCH_KEY_ENV] ?? '').trim();
    switch (backend) {
      case 'duckduckgo':
        return this.duckduckgo;
      case 'native':
        return this.native(config);
      case 'brave':
        if (!key) return unavailable('brave', `Web search is set to Brave, but ${WEB_SEARCH_KEY_ENV} is not set: ask the user to run /key-set brave <key>.`);
        return this.memo(`brave\u0000${key}`, () => new BraveSearch({ apiKey: key, ...this.io() }));
      case 'searxng': {
        const url = searxngUrl(env[WEB_SEARCH_URL_ENV]);
        if (!url) return unavailable('searxng', `Web search is set to SearXNG, but ${WEB_SEARCH_URL_ENV} is not an http or https URL: ask the user to run /key-set searxng <url> [<key>].`);
        return this.memo(`searxng\u0000${url}\u0000${key}`, () => new SearxngSearch({ apiKey: key, baseUrl: url, ...this.io() }));
      }
      default:
        return unavailable('unconfigured', `${WEB_SEARCH_ENV} is "${raw}", which names no search backend: ask the user to set ${WEB_SEARCH_BACKENDS.join(', ').replace(/, (?=[^,]*$)/, ' or ')}.`);
    }
  }

  /**
   * The planner provider's own search where Ordewell drives one (OpenAI,
   * OpenRouter, Gemini), on the planner's key and the research model. Any
   * other planner has none to use, so it searches through the default.
   */
  private native(config: SearchConfig): ISearchProvider {
    const provider = config.aiProvider;
    if (provider !== 'openai' && provider !== 'openrouter' && provider !== 'google') return this.duckduckgo;
    const apiKey = config.getProviderApiKey(provider);
    const model = stripModelPrefix((config.researchSubagentModel ?? '').trim(), provider);
    if (!apiKey || !model) return this.duckduckgo;
    const baseUrl = config.getProviderBaseUrl(provider);
    const options = { apiKey, model, ...(baseUrl ? { baseUrl } : {}), ...this.io() };
    return this.memo([provider, apiKey, baseUrl, model].join('\u0000'), () =>
      provider === 'openai' ? new OpenAiNativeSearch(options)
        : provider === 'openrouter' ? new OpenRouterNativeSearch(options)
          : new GeminiNativeSearch(options));
  }

  private io(): { fetch?: typeof globalThis.fetch; now?: () => number } {
    return { ...(this.options.fetch ? { fetch: this.options.fetch } : {}), ...(this.options.now ? { now: this.options.now } : {}) };
  }

  private memo(key: string, make: () => ISearchProvider): ISearchProvider {
    let provider = this.made.get(key);
    if (!provider) {
      provider = make();
      this.made.set(key, provider);
    }
    return provider;
  }
}

function searxngUrl(raw: string | undefined): string | undefined {
  try {
    const url = new URL((raw ?? '').trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** A backend the user chose but did not finish setting up: it says so, and nothing is sent anywhere else. */
function unavailable(id: string, reason: string): ISearchProvider {
  return {
    id,
    name: id,
    coolingDown: () => false,
    unavailable: () => reason,
    search: async (): Promise<SearchOutcome> => ({ kind: 'error', error: reason }),
  };
}

/** The one set every session's fetcher chooses from, so cooldowns are process-wide. */
export const sharedSearchBackends = new SearchBackends();
