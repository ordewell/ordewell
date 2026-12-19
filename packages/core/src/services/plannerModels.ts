import type { AiProvider } from '../interfaces/IConfig';
import type { DiscoveredModel } from '../models/Task';
import { VENDORS } from './apiProviders';
import type { PlannerModelCandidate } from './PlannerModelMemory';
import { plannerKeyNeeded } from './plannerBackends';
import { isProviderRunner } from './providerRunners';
import { baseRunnerOf } from './runnerAccountIds';
import { RUNNER_LABELS } from './runnerCatalog';

// Which of a runner's models its planner may be offered, with nothing
// Node-bound, so a webview's picker reads it from `plan-utils` as the hosts do.

/** The models of a runner's list its planner can start: its tasks may run any of them. */
export function plannerModels<T extends { plannerRefusal?: string }>(models: readonly T[]): T[] {
  return models.filter((model) => !model.plannerRefusal);
}

/** A model an agent lists, as far as which planner is offered it reads it. */
export interface PlannerRunnerModel {
  modelId: string;
  plannerRefusal?: string;
  variants?: { id: string }[];
}

/** A vendor's model option, tagged with the vendor that serves it. */
export interface PlannerVendorOption {
  id: string;
  apiProvider?: string;
}

/** Every catalog a surface holds; only the chosen planner's own is read. */
export interface PlannerCandidateSources<R extends PlannerRunnerModel, V extends PlannerVendorOption> {
  /** Each agent's own catalog, keyed by runner id (an account's under its own id). */
  modelsByRunner?: Readonly<Partial<Record<string, readonly R[]>>>;
  /** Every configured vendor's options, each tagged with its `apiProvider`. */
  vendorOptions?: readonly V[];
}

/**
 * A planner's own models: `listed` is everything its catalog holds, refused
 * ones included so a saved pick of one is shown as refused; `offered` is
 * what a picker lists for it.
 */
export type PlannerCandidates<R, V> =
  | { kind: 'agent'; runner: string; listed: R[]; offered: R[] }
  | { kind: 'vendor'; vendor: AiProvider; listed: V[]; offered: V[] };

/**
 * The one answer to which models a planner may be offered (ADR-0009: a pick
 * for one planner is not another's, vendors included). An agent planner gets
 * its own runner's models, less those its planner cannot start; a vendor gets
 * its own options, never another configured vendor's, whose ids it would be
 * sent and could not serve.
 */
export function plannerCandidates<R extends PlannerRunnerModel, V extends PlannerVendorOption>(
  provider: string,
  { modelsByRunner = {}, vendorOptions = [] }: PlannerCandidateSources<R, V>,
): PlannerCandidates<R, V> {
  if (Object.hasOwn(VENDORS, provider)) {
    const own = vendorOptions.filter((option) => option.apiProvider === provider);
    return { kind: 'vendor', vendor: provider as AiProvider, listed: own, offered: own };
  }
  // An agent planner's id is its runner's, an account's included (ADR-0082).
  const listed = [...(modelsByRunner[provider] ?? [])];
  return { kind: 'agent', runner: provider, listed, offered: plannerModels(listed) };
}

/** {@link plannerCandidates} as the catalog a pick for `provider` is judged against (`selectPlanner`), refused models marked. */
export function plannerCatalogOf(
  provider: string,
  sources: PlannerCandidateSources<PlannerRunnerModel, PlannerVendorOption>,
): PlannerModelCandidate[] {
  const candidates = plannerCandidates(provider, sources);
  if (candidates.kind === 'vendor') return candidates.listed.map((option) => ({ id: option.id }));
  return candidates.listed.map((model) => ({
    id: model.modelId,
    ...(model.variants ? { variants: model.variants } : {}),
    ...(model.plannerRefusal ? { refused: model.plannerRefusal } : {}),
  }));
}

/**
 * What a model id of an agent with a key route starts with when it is one of
 * the agent's own, offered on its own sign-in rather than on the key: a bare
 * id is the key route's, as every id was before both were listed together,
 * so a saved plan's model keeps the route it ran on.
 */
export const SIGN_IN_MODEL_PREFIX = 'sign-in:';

/** What a picker with no model picked says of a planner with none it can start: its agent default would not start either. */
export const NO_PLANNER_MODEL = 'No model to choose';

/**
 * Why `runner`'s planner cannot start on `modelId`; undefined where it can.
 * The list's own word comes first. A sign-in model it does not name (signed
 * out, discovery cold) is still one a planner that plans only on a key cannot
 * start; any other unlisted id is nothing to judge.
 */
export function plannerModelRefusal(models: readonly Pick<DiscoveredModel, 'modelId' | 'plannerRefusal'>[], modelId: string, runner?: string): string | undefined {
  const listed = models.find((model) => model.modelId === modelId);
  if (listed) return listed.plannerRefusal;
  const key = runner && modelId.startsWith(SIGN_IN_MODEL_PREFIX) ? plannerKeyNeeded(runner) : undefined;
  if (!runner || !key) return undefined;
  const label = RUNNER_LABELS[baseRunnerOf(runner)] ?? runner;
  return `${label} plans only on ${key} saved in Ordewell, not on its own sign-in. Pick a model on that key, or save one with /key-set.`;
}

/** How every surface says that the saved planner model is one its planner cannot start: it stays saved, and is said so. */
export function describeRefusedPlannerModel(modelId: string, refusal: string): string {
  return `The saved planner model ${modelId} cannot plan. ${refusal}`;
}

/**
 * The id `planner` is sent for a model the user typed: a vendor's own prefix
 * joined to it, as its listed ids carry (a bare id would name no vendor), and
 * an agent's id as typed. Blank stays blank. Every planner takes a typed id,
 * listed or not: the user's own pick is never refused and the provider
 * validates last (ADR-0043).
 */
export function typedPlannerModelId(planner: string, typed: string): string {
  const id = typed.trim();
  if (!id || !Object.hasOwn(VENDORS, planner)) return id;
  const prefix = VENDORS[planner as AiProvider].modelPrefix;
  return prefix && !id.startsWith(prefix) ? `${prefix}${id}` : id;
}

/**
 * The id `runner` is given for a model the user typed: a built-in provider
 * runner starts only `<provider>:<model>` (a Doubao `ep-` endpoint id is a
 * bare one), so the runner's own id is joined to it unless it is there; any
 * other runner takes the id as typed. Blank stays blank. Every allowlist and
 * task-model path that takes typed text goes through it (#483).
 */
export function typedRunnerModelId(runner: string, typed: string): string {
  const id = typed.trim();
  return id && isProviderRunner(runner) && !id.startsWith(`${runner}:`) ? `${runner}:${id}` : id;
}

/** A vendor planner's model id as a person reads it, without the prefix {@link typedPlannerModelId} joined; any other id as it is. */
export function plannerModelName(planner: string, id: string): string {
  const prefix = Object.hasOwn(VENDORS, planner) ? VENDORS[planner as AiProvider].modelPrefix : undefined;
  return prefix && id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

/**
 * What was picked that `listed` does not hold, trimmed and once each: a model
 * the user typed, offered again beside the listed ones so the pick that was
 * saved is a row of its own to choose, not only the picker's label.
 */
export function unlistedPicks(listed: Iterable<string>, picked: readonly (string | undefined)[]): string[] {
  const known = new Set(listed);
  const ids: string[] = [];
  for (const entry of picked) {
    const id = entry?.trim();
    if (id && !known.has(id)) {
      known.add(id);
      ids.push(id);
    }
  }
  return ids;
}
