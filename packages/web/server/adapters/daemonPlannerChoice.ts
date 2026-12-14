import type { PlannerBackendId, PlannerChoiceStore, PlannerModelMemory } from '@ordewell/core';
import type { WebConfig } from './WebConfig';

/** The environment variables the daemon keeps the planner choice in. */
export const PLANNER_CHOICE_ENV = ['AI_PROVIDER', 'ORCHESTRATOR_MODEL', 'ORDEWELL_PLANNER_EFFORT'] as const;

/**
 * The daemon's default planner choice, which a new session starts from
 * (ADR-0085): its own environment, which every config it builds reads live
 * and every runner it spawns inherits, and the shared settings file's memory
 * of each backend's pick. A session holds its own choice beside it.
 */
export function daemonPlannerChoice(opts: {
  /** A config for the workspace the change is judged in, built afresh so a write is read back at once. */
  config: () => WebConfig;
  memory: PlannerModelMemory;
  notePick: (model: string, provider: PlannerBackendId) => void;
  /** Keeps the variables a move of the default set beyond this daemon's life. */
  persist: (env: Record<string, string>) => void;
}): PlannerChoiceStore {
  return {
    current: () => opts.config().planner,
    savedProvider: () => process.env.AI_PROVIDER ?? '',
    save: ({ provider, model, effort }) => {
      if (provider !== undefined) process.env.AI_PROVIDER = provider;
      if (model !== undefined) process.env.ORCHESTRATOR_MODEL = model;
      if (effort !== undefined) process.env.ORDEWELL_PLANNER_EFFORT = effort;
      // The daemon ends with the app: keep the default in the file the CLI
      // keeps a pick in, where it also replaces an older one saved from there,
      // so a daemon started again seeds new sessions from it.
      opts.persist({
        ...(provider !== undefined && { AI_PROVIDER: provider }),
        ...(model !== undefined && { ORCHESTRATOR_MODEL: model }),
        ...(effort !== undefined && { ORDEWELL_PLANNER_EFFORT: effort }),
      });
    },
    notePick: opts.notePick,
    memory: opts.memory,
  };
}
