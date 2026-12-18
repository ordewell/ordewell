import { plannerCatalogOf, type PlannerModelMemory, type PlannerModelRecall, type PlannerBackendId, type DiscoveredModel, type PlannerVendorOption } from '@ordewell/core';

/** A vendor's model option, tagged with the vendor serving it: a planner is offered only its own (ADR-0009). */
export type VendorModelOption = PlannerVendorOption;

/**
 * What model and effort a switch to `provider` should land on. A harness
 * planner's catalog is that runner's own discovered models; a vendor's is its
 * own picker options (ADR-0009) — only one of the two ever applies for a
 * given provider.
 */
export function recallPlannerModel(
  memory: PlannerModelMemory,
  provider: PlannerBackendId,
  harnessModels: DiscoveredModel[] | undefined,
  vendorOptions: VendorModelOption[] | undefined,
): PlannerModelRecall {
  return memory.recall(provider, plannerCatalogOf(provider, { modelsByRunner: { [provider]: harnessModels }, vendorOptions }));
}
