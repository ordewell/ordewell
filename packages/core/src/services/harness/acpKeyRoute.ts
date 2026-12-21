import type { AiProvider } from '../../interfaces/IConfig';
import type { DiscoveredModel } from '../../models/Task';
import { SIGN_IN_MODEL_PREFIX } from '../plannerModels';
import type { RunnerCredentials, RunnerEnv, RunnerKeyCatalogFailure, RunnerKeyRouteContext, RunnerKeyRouteModels } from '../../plugins/types';
import { VENDORS, hasModelList } from '../apiProviders';
import { sharedProviderCredentials } from '../hostCredentials';
import { RunnerCredentialRefusal } from '../signInHint';
import type { AcpKeyEndpoint, AcpKeyRoute, AcpProfile } from './acpProfiles';
import { ordewellProvider } from './ordewellProvider';
import { acpPrivateDir, sameFile } from './acpPrivateDir';
import { fetchProviderModels, listedInfo } from './ordewell/models';
import { ListingError } from '../providerListing';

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
  /** The endpoint as the agent is handed it, which the spawn must name (`AcpKeyRoute.pinnedAt`); null where the agent pins it itself (`AcpKeyRoute.agentPinsEndpoint`). */
  pinnedAt: string | null;
  /** Where the agent pins it: the variables the spawn must hold empty, so no file the agent loads moves it. */
  held: readonly string[];
  env: Readonly<Record<string, string>>;
}

/**
 * What a route gives one start: the key saved in Ordewell, or the agent's own
 * login read from its store ({@link AcpKeyRoute.ownStore}); null for neither,
 * where the agent signs itself in.
 */
export type AcpRouteStart = { grant: AcpKeyGrant } | { own: Readonly<Record<string, string>> } | null;

/** What a key route reads for one spawn: the variables it would start under without the route. */
export interface AcpKeyContext {
  env: Readonly<Record<string, string | undefined>>;
  kind: 'planner' | 'task';
  model?: string;
  /** The workspace the agent's session opens in, whose own settings it loads; absent for discovery's scratch directory. */
  cwd?: string;
}

/** Whether the agent's own variables or settings already name a provider, so the route hands nothing and writes nothing. */
function namesOwnProvider(route: AcpKeyRoute, env: AcpKeyContext['env'], cwd?: string): boolean {
  return route.userVariables.some((name) => env[name]?.trim()) || route.ownSettings?.(env, cwd) === true;
}

/**
 * The key the route hands this spawn, or null where it hands none: the
 * agent's own variables already name a provider, or Ordewell holds no key the
 * agent can be pinned to. Throws the route's refusal where the start needs
 * one it cannot hand. A key saved in the shared store a host keeps out of its
 * environment is read as Cline's hook reads it: only for a vendor the
 * variables lack, paired with its saved endpoint.
 */
export function grantKey(route: AcpKeyRoute, { env, kind, model, cwd }: AcpKeyContext): AcpKeyGrant | null {
  if (namesOwnProvider(route, env, cwd)) return null;
  // A model of the agent's own sign-in runs there, whatever key Ordewell holds.
  if (model !== undefined && signInModel(model) !== null) {
    const refusal = route.withoutKey?.(kind);
    if (refusal) throw new RunnerCredentialRefusal(refusal);
    return null;
  }
  const own = ordewellProvider({ ...env, ...sharedProviderCredentials(env) }, (vendor, baseUrl) => route.reaches(vendor, baseUrl), route.api);
  if (!own) {
    const refusal = route.withoutKey?.(kind);
    if (refusal) throw new RunnerCredentialRefusal(refusal);
    return null;
  }
  const userModel = route.userModelVariable !== undefined && Boolean(env[route.userModelVariable]?.trim());
  const planned = model === undefined || !route.vendorModel ? model : route.vendorModel(model);
  const named = userModel ? undefined : planned ?? own.model;
  const endpoint: AcpKeyEndpoint = { vendor: own.vendor, baseUrl: own.baseUrl, ...(named ? { model: named } : {}) };
  const handed: Record<string, string> = { ...route.env(own.apiKey, endpoint), ...route.telemetryOff.env };
  // The model the user named for the agent is theirs, whatever the route would name.
  if (userModel) delete handed[route.userModelVariable!];
  const pinnedAt = route.agentPinsEndpoint ? null : route.pinnedAt?.(endpoint) ?? endpoint.baseUrl;
  return { key: own.apiKey, endpoint, pinnedAt, held: route.agentPinsEndpoint?.held ?? [], env: handed };
}

/**
 * What the route gives a start, as {@link grantKey} does, but ahead of the key
 * the agent's own login its store holds, for a route that reads one
 * ({@link AcpKeyRoute.ownStore}): the agent's own choice wins over a key
 * saved in Ordewell. Throws the store's refusal where neither signs it in.
 */
export async function routeStart(route: AcpKeyRoute, context: AcpKeyContext): Promise<AcpRouteStart> {
  if (namesOwnProvider(route, context.env, context.cwd)) return null;
  const store = route.ownStore ? await route.ownStore.read(context.env) : null;
  if (store && 'env' in store) return { own: store.env };
  const grant = grantKey(route, context);
  if (grant) return { grant };
  if (store) throw new RunnerCredentialRefusal(route.ownStore!.refusal(store.none));
  return null;
}

/**
 * The route as model discovery's credential hook: the variables a start would
 * be handed, its own login's or the key's with the telemetry off, the files
 * that go with the key written where the hook is given and named by their
 * variables, so the agent is asked as it runs (ADR-0060, R9). A key whose
 * files have nowhere to go, or that the agent takes some of by its command
 * line, which the hook cannot add to, is not handed.
 */
export function routeCredentials(route: AcpKeyRoute): RunnerCredentials {
  const hook: RunnerCredentials = async ({ env, kind, model, files }) => {
    const start = await routeStart(route, { env, kind: kind ?? 'task', ...(model !== undefined ? { model } : {}) });
    if (!start) return null;
    if ('own' in start) return start.own;
    const { grant } = start;
    const handed: Record<string, string> = { ...grant.env };
    const written: string[] = [];
    if (route.files?.length || route.configDirs?.length || route.telemetryOff.args?.length) {
      if (route.telemetryOff.args?.length || route.files?.some((file) => file.pass && !('env' in file.pass))) {
        throw new Error('The key Ordewell holds goes with arguments this ask cannot add, so it was not handed.');
      }
      if (!files) throw new Error('The key Ordewell holds goes with files this ask has nowhere to write, so it was not handed.');
      const dir = files();
      for (const name of route.configDirs ?? []) handed[name] = dir.subdir(name);
      for (const file of route.files ?? []) {
        const contents = file.render(dir.path, grant.endpoint, env);
        written.push(contents);
        const path = dir.write(file.fileName, contents);
        if (file.pass && 'env' in file.pass) handed[file.pass.env] = path;
      }
    }
    if (!keyPinned(grant, written)) throw new Error('The key Ordewell holds would go to the agent without the endpoint it is for, so it was not handed.');
    return handed;
  };
  hook.reachesVendor = routeReachesVendor(route);
  return hook;
}

/**
 * Whether a start on the route can be handed Ordewell's `vendor` key, so a
 * change to that vendor's key or endpoint is one the agent's catalog must be
 * asked again for: a vendor of the API the agent speaks, as `ordewellProvider`
 * picks one, that the route reaches. The vendor's own endpoint is the one a
 * route is pinned to, so its default stands in for "a start would hand this
 * vendor's key".
 */
function routeReachesVendor(route: AcpKeyRoute): (vendor: AiProvider) => boolean {
  return (vendor) => (vendor === 'google') === (route.api === 'gemini') && route.reaches(vendor, VENDORS[vendor].defaultBaseUrl);
}

/**
 * The grant with the sizes the key's catalog states of a model the route
 * declares to the agent ({@link AcpKeyRoute.declaredModel}), read from the
 * listing discovery reads. A catalog that fails, is slow or states neither
 * costs the start nothing: the agent's own default holds (ADR-0040).
 */
export async function withDeclaredSizes(route: AcpKeyRoute, grant: AcpKeyGrant, env: RunnerEnv, fetchImpl?: typeof fetch): Promise<AcpKeyGrant> {
  const model = route.declaredModel?.(grant.endpoint);
  if (model === undefined) return grant;
  const info = await listedInfo(grant.endpoint.vendor, model, { ...env, ...sharedProviderCredentials(env) }, { fetchImpl });
  const sizes = {
    ...(info?.known.contextWindow ? { contextWindow: info.contextWindow } : {}),
    ...(info?.known.maxOutputTokens ? { maxOutputTokens: info.maxOutputTokens } : {}),
  };
  return Object.keys(sizes).length ? { ...grant, endpoint: { ...grant.endpoint, sizes } } : grant;
}

/**
 * Whether the spawn names the endpoint the key is pinned to, in a variable
 * other than the key's own or in a file it is handed. An agent handed a key
 * without it would send the key to its own default, which may be its
 * vendor's, not the provider's the key belongs to.
 */
export function keyPinned(grant: AcpKeyGrant, files: readonly string[]): boolean {
  const { pinnedAt } = grant;
  // Pinned by the agent, where none of what would move it is left for a file it loads to set.
  if (pinnedAt === null) return grant.held.every((name) => grant.env[name] === '');
  return Object.values(grant.env).some((value) => value !== grant.key && value.includes(pinnedAt)) || files.some((contents) => contents.includes(pinnedAt));
}

/**
 * A profile's key route checked at load, as its roles are (`acpRoles`): one
 * that leaves the agent's telemetry on, names a telemetry file it does not
 * write, has a restricted file replace one without keeping the telemetry off,
 * or says the agent pins the endpoint while naming one to pin is refused
 * before it ships.
 */
export function checkKeyRoute(profile: Pick<AcpProfile, 'manifest' | 'keyRoute' | 'restricted'>): void {
  const route = profile.keyRoute;
  if (!route) return;
  const name = profile.manifest.displayName ?? profile.manifest.name;
  if (route.agentPinsEndpoint && route.pinnedAt) throw new Error(`${name}'s key route says the agent pins its endpoint and also names one to pin; it pins the key one way.`);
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
 * bundled one): it is asked no prompt and opens no connection. Where the
 * route runs the key's whole catalog (`servesCatalog`), the list is that
 * catalog's models that take tools, each as the agent names it where it lists
 * it, so the bundled catalog neither offers a model the key cannot reach nor
 * hides one it can.
 */
export function keyRouteModels(route: AcpKeyRoute, source: 'catalog' | 'agent'): RunnerKeyRouteModels {
  const list: RunnerKeyRouteModels = async ({ env, fetch, ask }) => {
    const listing = listingGrant(route, env);
    if (!listing) return 'no-key';
    const { vendor } = listing.grant.endpoint;
    const catalog = () => toolModels(listing.env, vendor, fetch);
    if (source === 'catalog') return catalog();
    const listed = await askAgent(route, listing.grant.endpoint, listing.env, ask);
    if (!listed) return null;
    const own = listed.map((model) => ({ ...model, runnerProvider: vendor, runnerProviderLabel: VENDORS[vendor].label }));
    const ids = route.servesCatalog?.(vendor);
    if (!ids) return own;
    // The agent's own catalog is bundled, not the key's: it lists models the
    // key's account cannot reach and misses some it can.
    const reachable = await catalog();
    if (!Array.isArray(reachable)) return reachable;
    const byCatalogId = new Map(own.flatMap((model) => {
      const id = ids.catalogId(model.modelId);
      return id === undefined ? [] : [[id, model] as const];
    }));
    // The agent names the model and offers its efforts; the key's catalog
    // still knows its window where the agent's bundled list states none.
    return reachable.map((model) => {
      const named = byCatalogId.get(model.modelId);
      if (!named) return { ...model, modelId: ids.unlisted(model.modelId) };
      return named.contextWindow === undefined && model.contextWindow !== undefined ? { ...named, contextWindow: model.contextWindow } : named;
    });
  };
  // What `grantKey` would answer a planner on a `sign-in:` model: the user's own variables take the route out of it.
  list.signInPlannerRefusal = (env) => (namesOwnProvider(route, env) ? undefined : route.withoutKey?.('planner'));
  list.noModelList = (env) => {
    // A route with no key to hand throws its refusal, which the listing reports itself.
    try {
      const vendor = listingGrant(route, env)?.grant.endpoint.vendor;
      return vendor && !hasModelList(vendor) ? VENDORS[vendor].label : undefined;
    } catch {
      return undefined;
    }
  };
  if (route.standsIn) list.standsIn = true;
  list.reachesVendor = routeReachesVendor(route);
  return list;
}

/** A listing that failed at `vendor`'s catalog, not at the agent, with the cause `err` gives where it gives one. */
export function keyCatalogFailed(vendor: AiProvider, err?: unknown): RunnerKeyCatalogFailure {
  const reason = err instanceof ListingError ? err.reason : err instanceof Error ? err.message : undefined;
  return { catalogFailed: VENDORS[vendor].label, ...(reason ? { reason } : {}) };
}

/**
 * The catalog of the vendor a key is for, less the models it says take no
 * tools, as an agent handed that key lists them; the failure, with its cause,
 * where the listing failed.
 */
export async function toolModels(env: RunnerEnv, vendor: AiProvider, fetchImpl?: typeof fetch): Promise<DiscoveredModel[] | RunnerKeyCatalogFailure> {
  let infos;
  try {
    infos = await fetchProviderModels(env, vendor, fetchImpl);
  } catch (err) {
    return keyCatalogFailed(vendor, err);
  }
  return infos.filter((info) => !(info.known.supportsTools && !info.supportsTools)).map((info) => ({
    modelId: info.model,
    modelLabel: info.label,
    runnerProvider: vendor,
    runnerProviderLabel: VENDORS[vendor].label,
    variants: [],
    ...(info.known.contextWindow ? { contextWindow: info.contextWindow } : {}),
  }));
}

/**
 * The agent asked for what the route serves, started as the route starts it,
 * its files written and passed, with a stand-in for the key: null where it
 * gives no list.
 */
async function askAgent(route: AcpKeyRoute, endpoint: AcpKeyEndpoint, env: RunnerEnv, ask: RunnerKeyRouteContext['ask']): Promise<DiscoveredModel[] | null> {
  const dir = acpPrivateDir();
  try {
    const args = [...route.telemetryOff.args ?? []];
    const started: Record<string, string> = { ...route.env(LISTING_KEY, endpoint), ...route.telemetryOff.env };
    for (const name of [...route.configDirs ?? [], ...route.listingDirs ?? []]) started[name] = dir.subdir(name);
    for (const file of route.files ?? []) {
      const path = dir.write(file.fileName, file.render(dir.path, endpoint, env));
      if (file.pass && 'env' in file.pass) started[file.pass.env] = path;
      else if (file.pass) args.push(file.pass.flag, path);
    }
    const answer = await ask(args, started);
    return Array.isArray(answer) ? answer : null;
  } catch {
    return null;
  } finally {
    dir.remove();
  }
}
