import type { AiProvider } from '../../interfaces/IConfig';
import { VENDORS } from '../apiProviders';
import type { AcpKeyEndpoint, AcpKeyRoute } from './acpProfiles';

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
}

const ROUTES: Partial<Record<AiProvider, DshRoute>> = {
  deepseek: { provider: 'deepseek', keyEnv: VENDORS.deepseek.apiKeyEnvVar, defaultModel: 'deepseek-flash', sameModels: ['deepseek', 'deepseek-official'] },
  openrouter: { provider: 'openrouter', keyEnv: VENDORS.openrouter.apiKeyEnvVar, defaultModel: 'deepseek/deepseek-v4-flash', sameModels: ['openrouter'],
    // Discovery once asked dsh on its own routes, so a saved plan may name DeepSeek's
    // models as `deepseek-official` pairs; OpenRouter serves them as `deepseek/<id>`.
    prefixedModels: { 'deepseek-official': 'deepseek/', deepseek: 'deepseek/' } },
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
 * request where Ordewell holds no key.
 */
export function dshModel(route: DshRoute, named: string | undefined): string {
  if (!named) return route.defaultModel;
  let pair: unknown;
  try { pair = JSON.parse(named); } catch { return named; }
  if (!Array.isArray(pair) || pair.length !== 2 || !pair.every((part) => typeof part === 'string')) return named;
  const [provider, model] = pair as [string, string];
  if (route.sameModels.includes(provider)) return model;
  const prefix = route.prefixedModels?.[provider];
  if (prefix !== undefined) return `${prefix}${model}`;
  throw new Error(`DeepSeek Harness's model ${model} is on its ${provider} route, and the key Ordewell holds is for ${route.provider}: pick a ${route.provider} model, or none for ${route.defaultModel}.`);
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
  const model = JSON.stringify(dshModel(route, endpoint.model));
  const session = `  config:\n    provider: ${route.provider}\n    model: ${model}\n`;
  return '# Written by Ordewell for one start of DeepSeek Harness (ADR-0060, R9).\n'
    + `- id: llm-pi-ai\n  config:\n    providers:\n      ${route.provider}:\n        apiKeyEnv: ${route.keyEnv}\n        baseURL: ${JSON.stringify(endpoint.baseUrl)}\n`
    + `- id: acp\n${session}`
    + `- id: agent-default-model\n${session}`
    + disabled(ROWS_OFF);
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
  telemetryOff: { env: DEEPSEEK_HARNESS_TELEMETRY_OFF, files: [DSH_ROUTE_PATCH] },
  withoutKey: () => 'DeepSeek Harness runs in Ordewell only on a DeepSeek or OpenRouter key saved in Ordewell (/key-set): Ordewell hands it that key on a route it pins, with dsh\'s telemetry and session-log upload off, which its own sign-in would leave on.',
};

