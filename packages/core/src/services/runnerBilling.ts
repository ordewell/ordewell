import { vendorApiKeyIn, vendorBaseUrlIn, type VendorEnv } from './apiProviders';
import { vetHostUnresolved } from './egressGuard';
import { connectorFor } from './harness/connectors';
import { isProviderRunner } from './providerRunners';
import type { RunnerAuth } from './runnerAuth';

/**
 * Whether what `runner` uses may be billed per token, from what Ordewell
 * already knows: a provider runner runs on its key, an agent may be handed one,
 * and Claude Code and Codex say how they are signed in. False where nothing
 * says so (OpenCode, Pi, Cursor, an agent on a sign-in of its own that does not
 * tell), since most of those are subscriptions and a guess would trouble the
 * people who have one.
 */
export function mayBillPerToken(runner: string, env: VendorEnv, auth?: RunnerAuth): boolean {
  if (isProviderRunner(runner)) return vendorApiKeyIn(env, runner) !== '' && paidEndpoint(vendorBaseUrlIn(env, runner));
  const endpoint = connectorFor(runner)?.keyEndpoint?.(env);
  if (endpoint !== undefined) return paidEndpoint(endpoint);
  return auth?.state === 'signed-in' && auth.billing === 'per-token';
}

/** Not a model on this machine or network, nor a vendor's coding plan, whose endpoints (Zhipu, Kimi, Qwen, Doubao) all name it so. */
function paidEndpoint(baseUrl: string): boolean {
  // Google has no default endpoint of its own here: its client knows it.
  if (baseUrl === '') return true;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  if (/\bcoding\b/i.test(`${url.hostname}${url.pathname}`)) return false;
  // A name with no domain is a machine on this network.
  return vetHostUnresolved(url.hostname)?.ok !== false && /[.:]/.test(url.hostname) && !/\.(local|internal|lan)$/i.test(url.hostname);
}
