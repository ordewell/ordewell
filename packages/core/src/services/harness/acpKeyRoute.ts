import type { RunnerCredentials } from '../../plugins/types';
import { sharedProviderCredentials } from '../hostCredentials';
import { RunnerCredentialRefusal } from '../signInHint';
import type { AcpKeyEndpoint, AcpKeyRoute, AcpProfile } from './acpProfiles';
import { ordewellProvider } from './ordewellProvider';
import { sameFile } from './acpPrivateDir';

/*
 * The key configured in Ordewell, handed to one spawn by a profile's key route
 * (ADR-0060, R9). What it answers holds the key and reaches that spawn's
 * environment alone: never logged, kept, written or put in an error
 * (ADR-0051). The files it renders hold where the key goes, never the key.
 */

/** The key one spawn carries, where it is pinned, and the variables that hand it over with the agent's telemetry off. */
export interface AcpKeyGrant {
  key: string;
  endpoint: AcpKeyEndpoint;
  env: Readonly<Record<string, string>>;
}

/** What a key route reads for one spawn: the variables it would start under without the route. */
export interface AcpKeyContext {
  env: Readonly<Record<string, string | undefined>>;
  kind: 'planner' | 'task';
  model?: string;
}

/**
 * The key the route hands this spawn, or null where it hands none: the
 * agent's own variables already name a provider, or Ordewell holds no key the
 * agent can be pinned to. Throws the route's refusal where the start needs
 * one it cannot hand. A key saved in the shared store a host keeps out of its
 * environment is read as Cline's hook reads it: only for a vendor the
 * variables lack, paired with its saved endpoint.
 */
export function grantKey(route: AcpKeyRoute, { env, kind, model }: AcpKeyContext): AcpKeyGrant | null {
  if (route.userVariables.some((name) => env[name]?.trim())) return null;
  const own = ordewellProvider({ ...env, ...sharedProviderCredentials(env) }, (vendor, baseUrl) => route.reaches(vendor, baseUrl));
  if (!own) {
    const refusal = route.withoutKey?.(kind);
    if (refusal) throw new RunnerCredentialRefusal(refusal);
    return null;
  }
  const named = model ?? own.model;
  const endpoint: AcpKeyEndpoint = { vendor: own.vendor, baseUrl: own.baseUrl, ...(named ? { model: named } : {}) };
  return { key: own.apiKey, endpoint, env: { ...route.env(own.apiKey, endpoint), ...route.telemetryOff.env } };
}

/**
 * Whether a start under `env` runs on the agent's own sign-in: its own
 * variables name no provider and the route would hand it no key Ordewell
 * holds. A notice about the agent's own account is for those starts alone.
 */
export function onOwnSignIn(route: AcpKeyRoute, env: Readonly<Record<string, string | undefined>>): boolean {
  if (route.userVariables.some((name) => env[name]?.trim())) return false;
  return ordewellProvider({ ...env, ...sharedProviderCredentials(env) }, (vendor, baseUrl) => route.reaches(vendor, baseUrl)) === null;
}

/**
 * Whether the spawn names the endpoint the key is pinned to, in a variable
 * other than the key's own or in a file it is handed. An agent handed a key
 * without it would send the key to its own default, which may be its
 * vendor's, not the provider's the key belongs to.
 */
export function keyPinned(grant: AcpKeyGrant, files: readonly string[]): boolean {
  const { baseUrl } = grant.endpoint;
  return Object.values(grant.env).some((value) => value !== grant.key && value.includes(baseUrl)) || files.some((contents) => contents.includes(baseUrl));
}

/**
 * A profile's key route checked at load, as its roles are (`acpRoles`): one
 * that leaves the agent's telemetry on, names a telemetry file it does not
 * write, has a restricted file replace one without keeping the telemetry off,
 * or stands beside a credential hook is refused before it ships.
 */
export function checkKeyRoute(profile: Pick<AcpProfile, 'manifest' | 'keyRoute' | 'credentials' | 'restricted'>): void {
  const route = profile.keyRoute;
  if (!route) return;
  const name = profile.manifest.displayName ?? profile.manifest.name;
  if (profile.credentials) throw new Error(`${name} has both a key route and a credential hook; a profile hands its key one way.`);
  const off = route.telemetryOff;
  if (!Object.keys(off.env ?? {}).length && !off.args?.length && !off.files?.length) {
    throw new Error(`${name}'s key route does not turn the agent's telemetry off, so it may not hand the agent a key.`);
  }
  const missing = (off.files ?? []).filter((file) => !(route.files ?? []).some((written) => sameFile(written.fileName, file)));
  if (missing.length) throw new Error(`${name}'s key route turns telemetry off in ${missing.join(', ')}, which it does not write.`);
  // A restricted file written to the same file is written in the route's place, so it must keep the telemetry off itself.
  const restricted = profile.restricted;
  const kept = restricted?.telemetryOff ?? [];
  const replaced = (off.files ?? []).filter((file) => restricted?.files?.some((other) => sameFile(other.fileName, file)) && !kept.some((name) => sameFile(name, file)));
  if (replaced.length) {
    throw new Error(`${name}'s restriction replaces ${replaced.join(', ')}, where its key route turns telemetry off, and does not say it keeps the telemetry off there.`);
  }
}

/**
 * The route as a credential hook, for the start model discovery makes
 * (`modelDiscovery.acp`), which carries variables only: the key is handed
 * there only where the variables alone pin it and turn the telemetry off,
 * and nothing otherwise, so discovery asks the agent on its own route.
 */
export function keyRouteCredentials(route: AcpKeyRoute): RunnerCredentials {
  return async ({ env, kind, model }) => {
    const off = route.telemetryOff;
    if (off.args?.length || off.files?.length || route.files?.length || route.configDirs?.length) return null;
    const grant = grantKey(route, { env, kind: kind ?? 'task', ...(model ? { model } : {}) });
    return grant && keyPinned(grant, []) ? grant.env : null;
  };
}
