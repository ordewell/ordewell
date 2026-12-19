import type { AiProvider } from '../interfaces/IConfig';
import { PROVIDER_PRIORITY, getProviderMeta, prefixModelId } from './ProviderRegistry';
import { hasModelList } from './apiProviders';

export type ProviderModelLists = Record<string, string[]>;

export interface OrchestratorOption {
  id: string;
  label: string;
  provider: string;
  apiProvider: AiProvider;
  description?: string;
  pricing?: string;
  /** The model's context window when the catalog reports one (#49). */
  contextWindow?: number;
  /** The longest reply the catalog says the model is served with, when it says. */
  maxOutputTokens?: number;
  /** Whether the model reads images, where the catalog lists its inputs; absent when unknown. */
  readsImages?: boolean;
  /** Offered from models.dev for a provider whose API lists none, so a surface can say so; absent on a model the provider listed. */
  suggested?: true;
}

import type { CatalogModel } from './ModelCatalog';
import type { ModelShortcut } from './ModelShortcuts';
import { extractProvider } from './ModelShortcuts';
import { ModelCatalog, type ListingPolicy } from './ModelCatalog';
import { enrichCatalogModel, modelDetails } from './ModelDetails';
import { ListingError } from './providerListing';

export interface FetchAllProviderModelsOptions {
  apiKeys: Record<string, string>;
  baseUrls: Record<string, string>;
  fetchImpl?: typeof fetch;
  /** How hard each listing tries (`ModelCatalog`'s `LISTING_POLICY` where absent). */
  policy?: Partial<ListingPolicy>;
}

/** What a suggested model says it is where no other description does: it is read from models.dev, not asked of the provider. */
const SUGGESTED_NOTE = 'Suggested from models.dev: this provider has no model list';

export type AllProviderModels = Record<string, CatalogModel[]>;

/**
 * Result of a picker-catalog fetch fan-out: the per-provider model lists plus
 * the per-provider failures. `errors` is keyed by provider id and holds the
 * failure message for any provider whose catalog fetch rejected — the seam the
 * surfaces (CLI, VS Code) use to flag "this configured provider didn't work"
 * rather than silently showing a short list.
 */
export interface ProviderModelsResult {
  models: AllProviderModels;
  errors: Record<string, string>;
  /**
   * For a vendor whose listing failed but whose last list is offered in
   * `models` instead, when that list was fetched (ms since the epoch); its
   * failure is in `errors` all the same.
   */
  stale: Record<string, number>;
  /**
   * The vendors in `errors` whose key or endpoint is what failed (a refusal,
   * 401/403/404, or a URL that is none: `ListingError.misconfigured`), so a
   * list an earlier failure kept is no longer to be offered either.
   */
  misconfigured?: Record<string, true>;
}

/** The provider config fields the discovery fan-out needs. */
export interface ProviderCredentialSource {
  getProviderApiKey(provider: AiProvider): string;
  getProviderBaseUrl(provider: AiProvider): string;
  openaiCompatibleBaseUrl: string;
}

/**
 * Collect the API keys and base URLs the picker fan-out should probe, applying
 * the single "configured" policy shared by every surface (CLI + VS Code):
 *  - a preset is discovered only when it has an API key (OpenRouter included —
 *    its public catalog is not probed keyless, matching the product rule that
 *    only key-configured providers appear);
 *  - `openai_compatible` is discovered only when an explicit endpoint is set
 *    (keyless local servers like ollama / LM Studio).
 * Base URLs are handed through only for providers that pass the gate, so the
 * fan-out never touches an unconfigured third-party endpoint.
 */
export function collectProviderCredentials(config: ProviderCredentialSource): {
  apiKeys: Record<string, string>;
  baseUrls: Record<string, string>;
} {
  const apiKeys: Record<string, string> = {};
  const baseUrls: Record<string, string> = {};
  for (const provider of PROVIDER_PRIORITY) {
    const key = config.getProviderApiKey(provider);
    if (key) apiKeys[provider] = key;
  }
  for (const provider of PROVIDER_PRIORITY) {
    const url = config.getProviderBaseUrl(provider);
    if (!url) continue;
    if (provider === 'openai_compatible') {
      if (config.openaiCompatibleBaseUrl) baseUrls[provider] = url;
    } else if (apiKeys[provider]) {
      baseUrls[provider] = url;
    }
  }
  return { apiKeys, baseUrls };
}

/**
 * Whether the fan-out asks a vendor: one with a key, or `openai_compatible`
 * with an endpoint named (a local server takes no key). Only key-configured
 * providers appear, OpenRouter included though its list is public.
 */
function asked(provider: AiProvider, opts: FetchAllProviderModelsOptions): boolean {
  return provider === 'openai_compatible' ? Boolean(opts.baseUrls[provider]) : Boolean(opts.apiKeys[provider]);
}

/**
 * Every configured vendor's catalog, each through its listing record
 * (`ModelCatalog.listing`), merged with models.dev for the region its endpoint
 * is in. A vendor whose listing failed says why in `errors`, and lists the
 * last list its key was served where one is held (named in `stale`), else nothing.
 * A vendor whose API has no list is never asked and never fails: where models.dev
 * describes it, its tool-capable chat models are offered as suggestions
 * (ADR-0070), never in place of a list that failed.
 */
export async function fetchAllProviderModels(
  opts: FetchAllProviderModelsOptions,
): Promise<ProviderModelsResult> {
  const keyed = PROVIDER_PRIORITY.filter((provider) => asked(provider, opts));
  const providers = keyed.filter((provider) => hasModelList(provider));
  const results = await Promise.allSettled(providers.map((provider) => ModelCatalog.listing(provider, {
    apiKey: opts.apiKeys[provider] ?? '',
    baseUrl: opts.baseUrls[provider] || undefined,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.policy ? { policy: opts.policy } : {}),
  })));
  const models: AllProviderModels = {};
  const errors: Record<string, string> = {};
  const stale: Record<string, number> = {};
  const misconfigured: Record<string, true> = {};
  for (const provider of keyed) {
    if (hasModelList(provider)) continue;
    const suggested = modelDetails().suggestions(provider, opts.baseUrls[provider] || undefined);
    if (suggested.length > 0) models[provider] = suggested;
  }

  providers.forEach((provider, i) => {
    const result = results[i];
    if (result.status === 'fulfilled') {
      // After the fetch and its file cache, so a fresher models.dev applies to
      // a catalog fetched an hour ago without clearing anything.
      models[provider] = result.value.models.map((m) => enrichCatalogModel(provider, m, undefined, opts.baseUrls[provider] || undefined));
      if (result.value.stale) {
        errors[provider] = result.value.stale.message;
        stale[provider] = result.value.loadedAt;
      }
    } else {
      models[provider] = [];
      const reason = result.reason;
      errors[provider] = reason instanceof Error ? reason.message : String(reason);
      if (reason instanceof ListingError && reason.misconfigured) misconfigured[provider] = true;
    }
  });

  return { models, errors, stale, misconfigured };
}

export function resolveProvider(
  modelId: string,
  providerModelLists: Record<string, string[]>,
): AiProvider | null {
  for (const provider of PROVIDER_PRIORITY) {
    const list = providerModelLists[provider];
    if (list && list.includes(modelId)) return provider;
  }
  return null;
}

function perMTok(prompt: string, completion: string): string | undefined {
  const p = parseFloat(prompt);
  const c = parseFloat(completion);
  if (!isFinite(p) || !isFinite(c)) return undefined;
  const fmt = (n: number) => String(+(n * 1_000_000).toFixed(2));
  return `${fmt(p)}/${fmt(c)}`;
}

function catalogPricing(m: CatalogModel): string | undefined {
  return m.pricing?.prompt && m.pricing?.completion ? perMTok(m.pricing.prompt, m.pricing.completion) : undefined;
}

export function toOrchestratorOptions(
  providerModels: AllProviderModels,
  shortcuts: ModelShortcut[],
): OrchestratorOption[] {
  const seen = new Set<string>();
  const options: OrchestratorOption[] = [];
  const shortcutById = new Map(shortcuts.map((s) => [s.id, s]));

  for (const provider of PROVIDER_PRIORITY) {
    const models = providerModels[provider];
    if (!models || models.length === 0) continue;

    for (const m of models) {
      const id = prefixModelId(provider, m.id);
      if (seen.has(id)) continue;
      seen.add(id);

      const s = shortcutById.get(id);
      let providerLabel: string;
      let pricing: string | undefined;

      if (provider === 'openrouter') {
        const rawProvider = extractProvider(m.id);
        providerLabel = s?.provider
          || (rawProvider ? rawProvider.charAt(0).toUpperCase() + rawProvider.slice(1) : 'OpenRouter');
        const livePricing = m.pricing?.prompt && m.pricing?.completion
          ? perMTok(m.pricing.prompt, m.pricing.completion)
          : undefined;
        pricing = livePricing ?? s?.pricing;
      } else {
        const meta = getProviderMeta(provider);
        providerLabel = s?.provider || meta?.shortLabel || provider;
        // The curated shortcut's price first; the catalog's own (merged from
        // models.dev) covers every model no shortcut names.
        pricing = s?.pricing ?? catalogPricing(m);
      }

      options.push({
        id,
        label: s?.label || m.name || m.id,
        provider: providerLabel,
        apiProvider: provider,
        description: s?.description || m.description || (m.suggested ? SUGGESTED_NOTE : undefined),
        pricing,
        ...(m.contextLength > 0 ? { contextWindow: m.contextLength } : {}),
        ...(m.maxOutputTokens !== undefined ? { maxOutputTokens: m.maxOutputTokens } : {}),
        ...(m.inputs ? { readsImages: m.inputs.includes('image') } : {}),
        ...(m.suggested ? { suggested: true as const } : {}),
      });
    }
  }

  const shortcutOrder = new Map(shortcuts.map((s, i) => [s.id, i]));
  return [
    ...options.filter((o) => shortcutOrder.has(o.id)).sort((a, b) => shortcutOrder.get(a.id)! - shortcutOrder.get(b.id)!),
    ...options.filter((o) => !shortcutOrder.has(o.id)),
  ];
}
