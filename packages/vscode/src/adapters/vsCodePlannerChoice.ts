import type { PlannerChoiceStore, PlannerModelMemory } from '@ordewell/core';
import type { VsCodeConfig } from './VsCodeConfig';

/**
 * The extension's planner choice: its configuration, read back through its
 * own resolution, and the shared settings file's memory of each backend's pick.
 */
export function vsCodePlannerChoice(config: VsCodeConfig, memory: PlannerModelMemory): PlannerChoiceStore {
  return {
    // The model as the extension reads it, a Gemini id normalized.
    current: () => ({ ...config.planner, model: config.orchestratorModel }),
    savedProvider: () => config.rawAiProvider,
    save: async ({ provider, model, effort }) => {
      if (provider !== undefined) await config.update('aiProvider', provider);
      if (model !== undefined) await config.update('orchestratorModel', model);
      if (effort !== undefined) await config.update('plannerThinkingEffort', effort);
    },
    notePick: (model, provider) => config.notePlannerPick(model, provider),
    memory,
  };
}
