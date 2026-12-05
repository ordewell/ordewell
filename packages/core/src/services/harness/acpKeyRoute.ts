import type { DiscoveredModel } from '../../models/Task';
import type { RunnerEnv, RunnerKeyRouteModels } from '../../plugins/types';
import { VENDORS } from '../apiProviders';
import { sharedProviderCredentials } from '../hostCredentials';
import { RunnerCredentialRefusal } from '../signInHint';
import type { AcpKeyEndpoint, AcpKeyRoute, AcpProfile } from './acpProfiles';
import { ordewellProvider } from './ordewellProvider';
import { acpPrivateDir, sameFile } from './acpPrivateDir';
import { fetchProviderModels } from './ordewell/models';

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

/** Whether the agent's own variables already name a provider, so the route hands nothing and writes nothing. */
function namesOwnProvider(route: AcpKeyRoute, env: AcpKeyContext['env']): boolean {
  return route.userVariables.some((name) => env[name]?.trim());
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
  if (namesOwnProvider(route, env)) return null;
  // A model of the agent's own sign-in runs there, whatever key Ordewell holds.
  if (model !== undefined && signInModel(model) !== null) {
    const refusal = route.withoutKey?.(kind);
    if (refusal) throw new RunnerCredentialRefusal(refusal);
    return null;
  }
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
 * What a model id of an agent with a key route starts with when it is one of
 * the agent's own, offered on its own sign-in rather than on the key: a bare
 * id is the key route's, as every id was before both were listed together,
 * so a saved plan's model keeps the route it ran on.
 */
export const SIGN_IN_MODEL_PREFIX = 'sign-in:';

/** The agent's own id of a model of its own sign-in, or null for a model of the key route. */
export function signInModel(model: string): string | null {
  return model.startsWith(SIGN_IN_MODEL_PREFIX) && model.length > SIGN_IN_MODEL_PREFIX.length ? model.slice(SIGN_IN_MODEL_PREFIX.length) : null;
}

/** A model the agent offered on its own sign-in, as a list that also holds the key route's names it: its id marked, its provider that sign-in. */
export function signInListed(model: DiscoveredModel, displayName: string): DiscoveredModel {
  return { ...model, modelId: `${SIGN_IN_MODEL_PREFIX}${model.modelId}`, runnerProvider: 'sign-in', runnerProviderLabel: `${displayName} sign-in` };
}

/**
 * The key a key route's listing reads: the one a task's start would be
 * handed, with the variables the agent starts under and the shared store's.
 */
function listingGrant(route: AcpKeyRoute, env: RunnerEnv): { grant: AcpKeyGrant; env: RunnerEnv } | null {
  const grant = grantKey(route, { env, kind: 'task' });
  return grant ? { grant, env: { ...env, ...sharedProviderCredentials(env) } } : null;
}

/**
 * The key stands in by this name where the agent is asked for the models it
 * would offer on the route: discovery sends no prompt, so no request needs the
 * key, and it never reaches a process that is not a task's or a planner's.
 */
const LISTING_KEY = 'ordewell-model-discovery';

/**
 * The models a start on `route` runs, for discovery (`modelDiscovery.acp.keyRoute`).
 *
 * `catalog`: the catalog of the vendor the key is for, less the models it
 * says take no tools, for an agent handed one model by name, whose session on
 * the route offers only that one (Kimi Code's variables, Grok Build's
 * `config.toml`): the plan's model is any of them. Their efforts are the
 * catalog's guess, not the agent's option, so none is offered.
 *
 * `agent`: the agent itself, started as the route starts it, its files
 * written and passed, with a stand-in for the key, for an agent that lists
 * what the route serves from a catalog of its own (DeepSeek Harness's
 * bundled one): it is asked no prompt and opens no connection.
 */
export function keyRouteModels(route: AcpKeyRoute, source: 'catalog' | 'agent'): RunnerKeyRouteModels {
  const list: RunnerKeyRouteModels = async ({ env, fetch, ask }) => {
    const listing = listingGrant(route, env);
    if (!listing) return 'no-key';
    const { vendor } = listing.grant.endpoint;
    const provider = { runnerProvider: vendor, runnerProviderLabel: VENDORS[vendor].label };
    if (source === 'catalog') {
      const infos = await fetchProviderModels(listing.env, vendor, fetch).catch(() => null);
      if (!infos) return null;
      return infos.filter((info) => !(info.known.supportsTools && !info.supportsTools)).map((info) => ({
        modelId: info.model,
        modelLabel: info.label,
        ...provider,
        variants: [],
        ...(info.known.contextWindow ? { contextWindow: info.contextWindow } : {}),
      }));
    }
    const dir = acpPrivateDir();
    try {
      const { endpoint } = listing.grant;
      const args = [...route.telemetryOff.args ?? []];
      const started: Record<string, string> = { ...route.env(LISTING_KEY, endpoint), ...route.telemetryOff.env };
      for (const name of route.configDirs ?? []) started[name] = dir.subdir(name);
      for (const file of route.files ?? []) {
        const path = dir.write(file.fileName, file.render(dir.path, endpoint));
        if (file.pass && 'env' in file.pass) started[file.pass.env] = path;
        else if (file.pass) args.push(file.pass.flag, path);
      }
      const answer = await ask(args, started);
      return Array.isArray(answer) ? answer.map((model) => ({ ...model, ...provider })) : null;
    } catch {
      return null;
    } finally {
      dir.remove();
    }
  };
  // What `grantKey` would answer a planner on a `sign-in:` model: the user's own variables take the route out of it.
  list.signInPlannerRefusal = (env) => (namesOwnProvider(route, env) ? undefined : route.withoutKey?.('planner'));
  return list;
}
