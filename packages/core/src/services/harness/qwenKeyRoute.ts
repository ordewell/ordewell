import { homedir } from 'os';
import { join } from 'path';
import type { AiProvider } from '../../interfaces/IConfig';
import type { RunnerEnv, RunnerKeyRouteModels } from '../../plugins/types';
import { ModelCatalog } from '../ModelCatalog';
import { keyRouteModels } from './acpKeyRoute';
import type { AcpKeyEndpoint, AcpKeyRoute } from './acpProfiles';
import { readText } from './repoConfig';

/**
 * Qwen's own default model for its openai auth, qwen3.7-max (DEFAULT_MODELS in
 * Qwen Code 0.26.6), as each vendor names it, and the prefix the vendor names
 * Qwen's family by. Only a vendor whose catalog was checked for it is listed: a
 * name the vendor does not serve signs Qwen in to a model that fails every turn.
 */
const QWEN_DEFAULT_MODEL: Partial<Record<AiProvider, { model: string; family: string }>> = {
  openrouter: { model: 'qwen/qwen3.7-max', family: 'qwen/' },
};

/**
 * The model Qwen is started on when neither the plan nor the planner names
 * one. A vendor that filters its catalog by the account, as OpenRouter does by
 * its privacy settings, may not serve Qwen's default to this key: the catalog
 * Ordewell last fetched with it says so, and a model of Qwen's family it does
 * list is handed instead. Read from what is held only, since a start must not
 * wait on the vendor; with nothing held, Qwen's default.
 */
function defaultModel(key: string, { vendor, baseUrl }: AcpKeyEndpoint): string | undefined {
  const qwen = QWEN_DEFAULT_MODEL[vendor];
  if (!qwen) return undefined;
  const served = ModelCatalog.held(vendor, baseUrl, key);
  if (!served || served.some((m) => m.id === qwen.model)) return qwen.model;
  // Qwen works by calling tools, so a model the catalog says takes none is no
  // fit; one whose catalog does not say is given the benefit of the doubt.
  return served.find((m) => m.id.startsWith(qwen.family) && m.tools !== false)?.id ?? qwen.model;
}

/** `$runtime|<auth>|<id>(<auth>)`: how Qwen 0.26.6 lists a model its environment started it on. */
const RUNTIME_ID = /^\$runtime\|([^|]+)\|(.+)\(\1\)$/;

/** A vendor's model as Qwen lists it when its `openai` auth was started on that model. */
function runtimeId(model: string): string {
  return `$runtime|openai|${model}(openai)`;
}

/**
 * The vendor's own id inside a model Qwen listed in its runtime form, which is
 * the id `--model` and OPENAI_MODEL take; undefined for any other form.
 */
export function qwenVendorModel(model: string): string | undefined {
  return RUNTIME_ID.exec(model)?.[2];
}

/**
 * Whether Qwen's own settings chose how it signs in. Qwen 0.26.6 signs in by
 * its settings' `security.auth.selectedType` before its environment's, and
 * from an `openai` provider of its settings it may take a key handed in its
 * variables over the one the person gave it: either way, a key handed then
 * runs on no sign-in the person chose. Read as text, the name alone, never a
 * value that could be a secret, in the home `QWEN_HOME` moves.
 */
function ownSignIn(env: RunnerEnv): boolean {
  const home = env.QWEN_HOME?.trim() || join(homedir(), '.qwen');
  return /"selectedType"\s*:\s*"[^"\s]+"/.test(readText(join(home, 'settings.json'), 256 * 1024) ?? '');
}

/** Ordewell's vendors whose API is no OpenAI-compatible endpoint at the base URL Ordewell reaches them at. */
const OTHER_APIS: ReadonlySet<AiProvider> = new Set(['anthropic', 'cohere']);

/**
 * The key of an OpenAI-compatible vendor saved in Ordewell, as the `OPENAI_*`
 * variables Qwen's `openai` auth reads, with the endpoint Ordewell reaches
 * that vendor at and Qwen's telemetry and usage statistics off (ADR-0060, R9).
 * Qwen reaches any OpenAI-compatible endpoint it is given, so every such
 * vendor qualifies; Anthropic's and Cohere's own APIs are not one, so their
 * keys are never handed. An endpoint of the user's own in OPENAI_BASE_URL, a
 * Qwen OAuth sign-in or an auth type Qwen's settings chose is Qwen's own
 * route, which the key never replaces.
 */
export const QWEN_KEY_ROUTE: AcpKeyRoute = {
  // A key alone in OPENAI_API_KEY is also Ordewell's `openai` vendor; an endpoint of their own says the variables are Qwen's.
  userVariables: ['OPENAI_BASE_URL', 'QWEN_OAUTH'],
  ownSettings: ownSignIn,
  reaches: (vendor) => !OTHER_APIS.has(vendor),
  vendorModel: qwenVendorModel,
  userModelVariable: 'OPENAI_MODEL',
  env: (key, endpoint) => {
    // Qwen 0.26.6 takes its openai auth from the environment only with a model
    // there too: a key and an endpoint alone leave it signed out.
    const model = endpoint.model ?? defaultModel(key, endpoint);
    return { OPENAI_API_KEY: key, OPENAI_BASE_URL: endpoint.baseUrl, ...(model ? { OPENAI_MODEL: model } : {}) };
  },
  telemetryOff: { env: { QWEN_TELEMETRY_ENABLED: 'false', QWEN_USAGE_STATISTICS_ENABLED: 'false' } },
};

const keyCatalog = keyRouteModels(QWEN_KEY_ROUTE, 'catalog');

/**
 * The models a start on Ordewell's key runs (ADR-0060, R9). Asked, Qwen
 * offers only the one model its variables started it on, but a start hands
 * any of the key's catalog to OPENAI_MODEL, so the list is that catalog's
 * models that take tools, in the runtime form the start reads the model from.
 * A route that only stands in: with no key handed, Qwen's own settings answer.
 */
export const qwenKeyModels: RunnerKeyRouteModels = async (context) => {
  const models = await keyCatalog(context);
  return Array.isArray(models) ? models.map((model) => ({ ...model, modelId: runtimeId(model.modelId) })) : models;
};
qwenKeyModels.standsIn = true;
// Started on a model its own settings list, Qwen keeps that entry, listed as
// `<id>(<auth>)`, and makes no runtime one, so it refuses the runtime id: the
// settings' entry is listed alone.
qwenKeyModels.ownModelId = (model) => {
  const runtime = RUNTIME_ID.exec(model);
  return runtime ? `${runtime[2]}(${runtime[1]})` : undefined;
};
