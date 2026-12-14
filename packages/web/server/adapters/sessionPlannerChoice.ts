import type { PlannerChoiceStore, PlannerModelMemory, Session } from '@ordewell/core';
import type { WebConfig } from './WebConfig';

/**
 * One session's planner choice (ADR-0085), held by the session and saved with
 * its plan; the daemon's default is not touched here. The choice is whole, a
 * provider with its model and effort, so a part a change leaves out stays as
 * the session plans with it now.
 */
export function sessionPlannerChoice(opts: {
  session: Pick<Session, 'plannerChoice' | 'choosePlanner'>;
  /** The session's config, built afresh so a write is read back at once. */
  config: () => WebConfig;
  memory: PlannerModelMemory;
}): PlannerChoiceStore {
  return {
    current: () => opts.config().planner,
    savedProvider: () => opts.session.plannerChoice()?.provider ?? '',
    save: (parts) => {
      const now = opts.config().planner;
      opts.session.choosePlanner({
        provider: parts.provider ?? now.provider,
        model: parts.model ?? now.model,
        effort: parts.effort ?? now.effort,
      });
    },
    // The session holds the model it picked as its own choice, so nothing
    // else need mark it: the default takes it from the session afterwards.
    notePick: () => undefined,
    memory: opts.memory,
  };
}
