import type { AiProvider } from '../../interfaces/IConfig';
import { VENDORS } from '../apiProviders';
import type { AcpCatalogIds, AcpKeyEndpoint, AcpKeyRoute } from './acpProfiles';

/**
 * What turns dsh's own telemetry off: its OpenTelemetry export reads its mode
 * from this variable, `FEEDBACK_ONLY` when unset. Every start Ordewell makes
 * sets it, discovery's included (ADR-0060, R9).
 */
export const DEEPSEEK_HARNESS_TELEMETRY_OFF = { DSH_TELEMETRY_MODE: 'DISABLED' } as const;

/**
 * The route each of Ordewell's vendors is mounted as, in dsh's pi-ai adapter:
 * the route's name, the variable its key is read from, the model a start
 * runs when nobody named one, the routes of dsh's own whose model ids are
 * this route's too (its `deepseek-official` serves the same DeepSeek models),
 * and the routes whose model ids this route serves under a prefix of its own.
 */
interface DshRoute {
  provider: string;
  keyEnv: string;
  defaultModel: string;
  sameModels: readonly string[];
  prefixedModels?: Readonly<Record<string, string>>;
  /**
   * Where the route runs every model of the key's catalog: the pair route a
   * model dsh's bundled catalog lacks is listed under, and the wire protocol
   * a start declares it with, since dsh refuses a model its catalog does not
   * describe unless the route names one.
   */
  declared?: { route: string; api: string };
}

const ROUTES: Partial<Record<AiProvider, DshRoute>> = {
  deepseek: { provider: 'deepseek', keyEnv: VENDORS.deepseek.apiKeyEnvVar, defaultModel: 'deepseek-flash', sameModels: ['deepseek', 'deepseek-official'] },
  openrouter: { provider: 'openrouter', keyEnv: VENDORS.openrouter.apiKeyEnvVar, defaultModel: 'deepseek/deepseek-v4-flash', sameModels: ['openrouter'],
    // Discovery once asked dsh on its own routes, so a saved plan may name DeepSeek's
    // models as `deepseek-official` pairs; OpenRouter serves them as `deepseek/<id>`.
    prefixedModels: { 'deepseek-official': 'deepseek/', deepseek: 'deepseek/' },
    // OpenRouter speaks the chat-completions protocol for every model it
    // serves, as dsh 0.2.2-rc.5's catalog speaks it for most of them.
    declared: { route: 'openrouter-catalog', api: 'openai-completions' } },
};

/** The patch a start that hands a key is given, by `--patch`, applied after every profile and home patch of dsh's. */
export const DSH_ROUTE_PATCH = 'dsh-route.patch.yml';

/**
 * dsh 0.2.2-rc.5's rows that send what a session holds anywhere but the
 * route Ordewell pins: its OpenTelemetry export (feedback by default), the
 * session-log upload that rides on DeepSeek's own API requests, and every
 * route and tool of DeepSeek's that reads `DEEPSEEK_API_KEY` itself (the
 * official route and its web search, which speak to DeepSeek's Anthropic
 * root, not the endpoint Ordewell reaches DeepSeek at) or a DeepSeek account.
 * A live run with all five off, through a proxy logging each host, reached
 * `openrouter.ai` alone.
 */
const ROWS_OFF = ['session-telemetry-otel', 'session-log-deepseek', 'llm-deepseek', 'llm-deepseek-account', 'web-search-deepseek'];


export const disabled = (rows: readonly string[]): string => rows.map((id) => `- id: ${id}\n  disabled: true\n`).join('');

/**
 * The model a start runs on: the plan's, as discovery lists it (dsh's JSON
 * pair of route and model) or as a bare id, else the route's default. A pair
 * of a route of dsh's own that the key's route serves is named as that route
 * names it (DeepSeek's on OpenRouter); one of any other route is refused: dsh would send its
 * request where Ordewell holds no key. A pair of the route's declared catalog
 * (`openrouter-catalog`) is the key's catalog id itself, declared by the patch.
 */
export function dshModel(route: DshRoute, named: string | undefined): string {
  return routeModel(route, named).model;
}

/** dsh's JSON pair of route and model, or null for any other id. */
function pairOf(named: string): [string, string] | null {
  let pair: unknown;
  try { pair = JSON.parse(named); } catch { return null; }
  return Array.isArray(pair) && pair.length === 2 && pair.every((part) => typeof part === 'string') ? pair as [string, string] : null;
}

/** {@link dshModel}, and whether the start declares it: a catalog model dsh's own catalog lacks. */
function routeModel(route: DshRoute, named: string | undefined): { model: string; declared: boolean } {
  if (!named) return { model: route.defaultModel, declared: false };
  const pair = pairOf(named);
  if (!pair) return { model: named, declared: false };
  const [provider, model] = pair;
  if (provider === route.declared?.route) return { model, declared: true };
  if (route.sameModels.includes(provider)) return { model, declared: false };
  const prefix = route.prefixedModels?.[provider];
  if (prefix !== undefined) return { model: `${prefix}${model}`, declared: false };
  throw new Error(`DeepSeek Harness's model ${model} is on its ${provider} route, and the key Ordewell holds is for ${route.provider}: pick a ${route.provider} model, or none for ${route.defaultModel}.`);
}

/** dsh's sizes of a declared model, each only where the key's catalog states it. */
function sizeLines(sizes: AcpKeyEndpoint['sizes']): string {
  return (sizes?.contextWindow ? `            contextWindow: ${sizes.contextWindow}\n` : '')
    + (sizes?.maxOutputTokens ? `            maxTokens: ${sizes.maxOutputTokens}\n` : '');
}

/**
 * The patch that mounts the one route the key is for at the endpoint Ordewell
 * reaches that vendor at, runs the session on it, and turns off every row
 * that would carry the session elsewhere. It names the variable the key is
 * in, never the key.
 */
function routePatch(_dir: string, endpoint?: AcpKeyEndpoint): string {
  const route = endpoint && ROUTES[endpoint.vendor];
  if (!endpoint || !route) throw new Error('DeepSeek Harness is started on a route only with a key Ordewell hands it.');
  const { model, declared } = routeModel(route, endpoint.model);
  const session = `  config:\n    provider: ${route.provider}\n    model: ${JSON.stringify(model)}\n`;
  // The route then serves that one model, which is all a start runs, sized
  // as the key's catalog states it: dsh would otherwise assume a 1,000,000
  // token window and its default output for a model it does not know.
  const declaration = declared && route.declared ? `        api: ${route.declared.api}\n        models:\n          - id: ${JSON.stringify(model)}\n${sizeLines(endpoint.sizes)}` : '';
  return '# Written by Ordewell for one start of DeepSeek Harness (ADR-0060, R9).\n'
    + `- id: llm-pi-ai\n  config:\n    providers:\n      ${route.provider}:\n        apiKeyEnv: ${route.keyEnv}\n        baseURL: ${JSON.stringify(endpoint.baseUrl)}\n${declaration}`
    + `- id: acp\n${session}`
    + `- id: agent-default-model\n${session}`
    + disabled(ROWS_OFF);
}

/** How dsh's pairs on a route that runs its key's whole catalog name that catalog's models. */
function catalogIds(route: DshRoute | undefined): AcpCatalogIds | undefined {
  const declared = route?.declared;
  if (!route || !declared) return undefined;
  return {
    catalogId: (listed) => {
      const pair = pairOf(listed);
      return pair && route.sameModels.includes(pair[0]) ? pair[1] : undefined;
    },
    unlisted: (catalogId) => JSON.stringify([declared.route, catalogId]),
  };
}

/**
 * The key saved in Ordewell, handed to dsh's pi-ai adapter on the one route it
 * is for (ADR-0060, R9). dsh reads no variable that chooses its route, so the
 * route always hands one; without one Ordewell does not start dsh at all,
 * since only the patch turns the session-log upload off and pins the route.
 */
export const DSH_KEY_ROUTE: AcpKeyRoute = {
  userVariables: [],
  reaches: (vendor) => ROUTES[vendor] !== undefined,
  env: (key, endpoint) => ({ [ROUTES[endpoint.vendor]!.keyEnv]: key }),
  files: [{ fileName: DSH_ROUTE_PATCH, render: routePatch, pass: { flag: '--patch' } }],
  // dsh 0.2.2-rc.5 writes a session (`sessions/`, `storages/`) and rewrites
  // its acp profile's `cordis.yml` on every `session/new`; asked in empty
  // homes it lists the same route, as its unkeyed probe did. A model the user
  // adds in their own profile is an `llm-pi-ai` entry, which the patch's
  // replaces whole on every start, a task's too, so none is hidden that runs.
  listingDirs: ['DSH_HOME', 'DSH_AGENTS_HOME'],
  telemetryOff: { env: DEEPSEEK_HARNESS_TELEMETRY_OFF, files: [DSH_ROUTE_PATCH] },
  servesCatalog: (vendor) => catalogIds(ROUTES[vendor]),
  declaredModel: (endpoint) => {
    const route = ROUTES[endpoint.vendor];
    if (!route) return undefined;
    const { model, declared } = routeModel(route, endpoint.model);
    return declared ? model : undefined;
  },
  withoutKey: () => 'DeepSeek Harness runs in Ordewell only on a DeepSeek or OpenRouter key saved in Ordewell (/key-set): Ordewell hands it that key on a route it pins, with dsh\'s telemetry and session-log upload off, which its own sign-in would leave on.',
};

