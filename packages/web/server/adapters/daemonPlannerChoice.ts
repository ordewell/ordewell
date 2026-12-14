import type { PlannerBackendId, PlannerChoiceStore, PlannerModelMemory } from '@ordewell/core';
import type { WebConfig } from './WebConfig';
import { savePlannerChoice } from '../utils/savedCredentials';

/** The environment variables the daemon keeps the planner choice in. */
export const PLANNER_CHOICE_ENV = ['AI_PROVIDER', 'ORCHESTRATOR_MODEL', 'ORDEWELL_PLANNER_EFFORT'] as const;

/**
 * The daemon's planner choice: its own environment, which every config it
 * builds reads live and every runner it spawns inherits, and the shared
 * settings file's memory of each backend's pick.
 */
export function daemonPlannerChoice(opts: {
  /** A config for the workspace the change is judged in, built afresh so a write is read back at once. */
  config: () => WebConfig;
  memory: PlannerModelMemory;
  notePick: (model: string, provider: PlannerBackendId) => void;
}): PlannerChoiceStore {
  return {
    current: () => opts.config().planner,
    savedProvider: () => process.env.AI_PROVIDER ?? '',
    save: ({ provider, model, effort }) => {
      if (provider !== undefined) process.env.AI_PROVIDER = provider;
      if (model !== undefined) process.env.ORCHESTRATOR_MODEL = model;
      if (effort !== undefined) process.env.ORDEWELL_PLANNER_EFFORT = effort;
      savePlannerChoice({ provider, model, effort });
    },
    notePick: opts.notePick,
    memory: opts.memory,
  };
}
