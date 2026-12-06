import type { DiscoveredModel } from '../models/Task';
import { plannerKeyNeeded } from './plannerBackends';
import { baseRunnerOf } from './runnerAccountIds';
import { RUNNER_LABELS } from './runnerCatalog';

// Which of a runner's models its planner may be offered, with nothing
// Node-bound, so a webview's picker reads it from `plan-utils` as the hosts do.

/** The models of a runner's list its planner can start: its tasks may run any of them. */
export function plannerModels<T extends { plannerRefusal?: string }>(models: readonly T[]): T[] {
  return models.filter((model) => !model.plannerRefusal);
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
