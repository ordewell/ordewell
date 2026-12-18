import type { AiProvider } from '../../interfaces/IConfig';
import type { RunnerCredentials, RunnerEnv, RunnerKeyRouteModels } from '../../plugins/types';
import { ModelCatalog } from '../ModelCatalog';
import { toolModels } from './acpKeyRoute';
import { ordewellProvider, type OrdewellProvider } from './ordewellProvider';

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
function defaultModel(own: OrdewellProvider): string | undefined {
  const qwen = QWEN_DEFAULT_MODEL[own.vendor];
  if (!qwen) return undefined;
  const served = ModelCatalog.held(own.vendor, own.baseUrl, own.apiKey);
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

/** The vendor of Ordewell's whose key a start hands Qwen, or null where it hands none. */
function handedProvider(env: RunnerEnv): OrdewellProvider | null {
  // The user's own route: a key alone in OPENAI_API_KEY is also Ordewell's
  // `openai` vendor, but an endpoint of their own says the variables are Qwen's.
  if (env.OPENAI_BASE_URL) return null;
  return ordewellProvider(env, () => true);
}

/**
 * The hook a Qwen profile carries: the key of the OpenAI-compatible vendor
 * configured in Ordewell, as the `OPENAI_*` variables Qwen's `openai` auth
 * reads (ADR-0060, R9). Qwen reaches any OpenAI-compatible endpoint it is
 * given, so every such vendor of Ordewell's qualifies.
 */
export const qwenCredentials: RunnerCredentials = async ({ env, model: planned }) => {
  const own = handedProvider(env);
  // Qwen reads its own settings and sign-in where Ordewell has none to hand it,
  // and says so itself when it has none either.
  if (!own) return null;
  // Qwen 0.26.6 takes its openai auth from the environment only with a model
  // there too: a key and an endpoint alone leave it signed out.
  const fromPlan = planned ? qwenVendorModel(planned) : undefined;
  const model = env.OPENAI_MODEL ? undefined : fromPlan ?? own.model ?? defaultModel(own);
  return { OPENAI_API_KEY: own.apiKey, OPENAI_BASE_URL: own.baseUrl, ...(model ? { OPENAI_MODEL: model } : {}) };
};

/**
 * The models a start on Ordewell's key runs (ADR-0060, R9). Asked, Qwen
 * offers only the one model its variables started it on, but a start hands
 * any of the key's catalog to OPENAI_MODEL, so the list is that catalog's
 * models that take tools, in the runtime form the start reads the model from.
 * A route that only stands in: with no key handed, Qwen's own settings answer.
 */
export const qwenKeyModels: RunnerKeyRouteModels = async ({ env, fetch }) => {
  const own = handedProvider(env);
  if (!own) return 'no-key';
  const models = await toolModels(env, own.vendor, fetch);
  return Array.isArray(models) ? models.map((model) => ({ ...model, modelId: runtimeId(model.modelId) })) : models;
};
qwenKeyModels.standsIn = true;
// Any OpenAI-compatible vendor of Ordewell's qualifies (see handedProvider).
qwenKeyModels.reachesVendor = () => true;
// Started on a model its own settings list, Qwen keeps that entry, listed as
// `<id>(<auth>)`, and makes no runtime one, so it refuses the runtime id: the
// settings' entry is listed alone.
qwenKeyModels.ownModelId = (model) => {
  const runtime = RUNTIME_ID.exec(model);
  return runtime ? `${runtime[2]}(${runtime[1]})` : undefined;
};
