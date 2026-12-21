import { getProviderMeta, type AiProvider, type ModelsResponse } from '@ordewell/core';
import type { ModeView, ModelView } from './tui/state';

/** The raw `/api/models` body, before any surface has looked at it: the daemon's contract with every field optional, as a surface must tolerate an older or partial daemon. */
export type RawCatalog = Partial<ModelsResponse>;

export interface Catalog {
  /** Every executor model, each tagged with the runners that offered it. */
  models: ModelView[];
  /** The planner catalog: one entry per vendor model, each tagged with the vendor serving it. */
  orchestratorModels: ModelView[];
  /** Providers with a working API key — the `key` command's checkmarks. */
  providers: AiProvider[];
  providerErrors: Record<string, string>;
  /** For a provider in `providerErrors` whose last good list is offered meanwhile, when that list was loaded (ms since the epoch). */
  providerStale: Record<string, number>;
  /** Why a runner with an empty catalog lists nothing, keyed by runner id, as the daemon words it. */
  runnerErrors: Record<string, string>;
  /** Why a runner's planner has no model to choose, where `runnerErrors` does not say it. */
  plannerErrors: Record<string, string>;
  modesByRunner: Record<string, ModeView[]>;
}

function variantsOf(variants: unknown): { id: string; label: string }[] {
  return Array.isArray(variants)
    ? variants.map((v: { id: unknown; label?: unknown }) => ({ id: String(v.id), label: String(v.label ?? v.id) }))
    : [];
}

/**
 * One owner for the `/api/models` shape.
 *
 * The runner tagging in particular is a rule, not a formatting choice: model ids
 * are scoped to the agent that lists them, and `runners` is what every scoping
 * check downstream (`runnerServes`, the allowlist guard, `task-model`) reads. A
 * second copy of this loop in the command layer would be a second answer to
 * "which runner can spawn this id", which is exactly the drift the single-owner
 * rule exists to prevent (AGENTS.md, "Deep modules").
 */
export function normalizeCatalog(result: RawCatalog): Catalog {
  const runnersByModel = new Map<string, string[]>();
  const refusalsByModel = new Map<string, Record<string, string>>();
  // The flat list keeps the first runner's entry of an id two share, so each runner's efforts are kept by runner.
  const variantsByModel = new Map<string, Record<string, { id: string; label: string }[]>>();
  for (const [runner, entries] of Object.entries(result.modelsByRunner ?? {})) {
    for (const entry of entries ?? []) {
      const id = String(entry.modelId);
      runnersByModel.set(id, [...new Set([...(runnersByModel.get(id) ?? []), runner])]);
      if (entry.plannerRefusal) refusalsByModel.set(id, { ...refusalsByModel.get(id), [runner]: String(entry.plannerRefusal) });
      if (Array.isArray(entry.variants)) variantsByModel.set(id, { ...variantsByModel.get(id), [runner]: variantsOf(entry.variants) });
    }
  }

  const models: ModelView[] = (result.models ?? []).map((m) => {
    const id = String(m.modelId);
    return {
      id,
      label: String(m.modelLabel ?? id),
      provider: String(m.runnerProviderLabel ?? m.runnerProvider ?? ''),
      variants: variantsOf(m.variants),
      runners: runnersByModel.get(id) ?? [],
      ...(refusalsByModel.has(id) ? { plannerRefusals: refusalsByModel.get(id) } : {}),
      ...(variantsByModel.has(id) ? { variantsByRunner: variantsByModel.get(id) } : {}),
    };
  });

  // The planner catalog spans every configured vendor. A row is named by the
  // vendor that serves it, which is the one its planner sends it to; an
  // option's own `provider` is the lab that made the model.
  const orchestratorModels: ModelView[] = (result.orchestratorModels ?? []).map((m) => {
    const lab = String(m.provider ?? '');
    const vendor = m.apiProvider ? getProviderMeta(m.apiProvider)?.label ?? m.apiProvider : lab;
    return {
      id: String(m.id),
      label: String(m.label ?? m.id),
      provider: vendor,
      ...(m.apiProvider ? { apiProvider: m.apiProvider } : {}),
      ...(lab && lab.toLowerCase() !== vendor.toLowerCase() ? { lab } : {}),
      pricing: m.pricing ? `$${m.pricing}/MTok` : undefined,
    };
  });

  return {
    models,
    orchestratorModels,
    providers: result.providers ?? [],
    providerErrors: result.providerErrors ?? {},
    providerStale: result.providerStale ?? {},
    runnerErrors: result.runnerErrors ?? {},
    plannerErrors: result.plannerErrors ?? {},
    modesByRunner: Object.fromEntries(
      Object.entries(result.modesByRunner ?? {}).map(([runner, modes]) => [
        runner,
        (modes ?? []).map((m) => ({
          id: String(m.id),
          label: String(m.label ?? m.id),
          description: m.description ? String(m.description) : undefined,
          autonomous: m.autonomous ? true : undefined,
          unavailable: m.unavailable ? String(m.unavailable) : undefined,
        })),
      ]),
    ),
  };
}
