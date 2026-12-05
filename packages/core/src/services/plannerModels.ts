import type { DiscoveredModel } from '../models/Task';

// Which of a runner's models its planner may be offered, with nothing
// Node-bound, so a webview's picker reads it from `plan-utils` as the hosts do.

/** The models of a runner's list its planner can start: its tasks may run any of them. */
export function plannerModels<T extends { plannerRefusal?: string }>(models: readonly T[]): T[] {
  return models.filter((model) => !model.plannerRefusal);
}

/** Why the runner's planner cannot start on `modelId`; undefined where it can, or where the list does not name it. */
export function plannerModelRefusal(models: readonly Pick<DiscoveredModel, 'modelId' | 'plannerRefusal'>[], modelId: string): string | undefined {
  return models.find((model) => model.modelId === modelId)?.plannerRefusal;
}

/** How every surface says that the saved planner model is one its planner cannot start: it stays saved, and is said so. */
export function describeRefusedPlannerModel(modelId: string, refusal: string): string {
  return `The saved planner model ${modelId} cannot plan. ${refusal}`;
}
