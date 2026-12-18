import type { ApiProvider } from './SecretStore';
import { getProviderMeta, ListingError, ModelCatalog } from '@ordewell/core';

export type ApiKeyValidation =
  | { status: 'valid' }
  | { status: 'invalid'; message: string }
  | { status: 'network'; message: string }
  /** The provider has no endpoint a key can be checked against, so it is saved as given. */
  | { status: 'unchecked' };

export interface ValidateOptions {
  /**
   * The provider's endpoint as the user configured it (`getProviderBaseUrl`):
   * a key for a gateway is the gateway's, and checking it at the provider's
   * public host would refuse it. Absent, the provider's default.
   */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Check a key with the request discovery will make with it: the first page
 * of the provider's listing (`ModelCatalog.checkKey`), at the endpoint the
 * provider is configured with, so the check and the catalog never disagree on
 * where or how to ask. A provider with no list (Perplexity) refuses that
 * request whatever the key, so its key is not checked at all.
 */
export async function validateApiKey(
  provider: ApiProvider,
  key: string,
  opts: ValidateOptions = {}
): Promise<ApiKeyValidation> {
  const meta = getProviderMeta(provider);
  if (meta && (!meta.discoversModels || !meta.listing)) return { status: 'unchecked' };
  try {
    await ModelCatalog.checkKey(provider, { apiKey: key, ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}), ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) });
    return { status: 'valid' };
  } catch (err) {
    if (!(err instanceof ListingError) || err.failure === 'network') {
      return { status: 'network', message: err instanceof Error ? err.message : String(err) };
    }
    // Asked with no key, a refusal is the endpoint's own.
    return { status: 'invalid', message: err.detail ? `${err.detail} (HTTP ${err.status})` : key ? `API rejected the key (HTTP ${err.status})` : `HTTP ${err.status}` };
  }
}
