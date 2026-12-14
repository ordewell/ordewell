import { getProviderMeta, samePlannerChoice, type SessionPlannerChoice } from '@ordewell/core';

/** A planner as the session is told of it: its short name, and the model it names. */
function plannerLabel({ provider, model }: SessionPlannerChoice): string {
  const name = getProviderMeta(provider)?.shortLabel ?? provider;
  return model ? `${name} (${model})` : name;
}

/**
 * What one session plans with while its own planner choice cannot plan
 * (ADR-0085): the default as it stood when the choice stopped planning,
 * pinned, so a pick made in another session afterwards never moves it. The
 * session is told when it starts planning with the stand-in and when its own
 * choice plans again.
 */
export class PlannerFallback {
  private pinned: SessionPlannerChoice | undefined;

  constructor(private readonly tell: (message: string) => void) {}

  /**
   * The stand-in for `own`: the one pinned while it can still plan, else
   * `current`, the default now, pinned from here on. Undefined when the
   * default cannot plan either, which leaves the session to it as it is.
   */
  standIn(own: SessionPlannerChoice, current: () => SessionPlannerChoice, usable: (choice: SessionPlannerChoice) => boolean): SessionPlannerChoice | undefined {
    if (this.pinned && usable(this.pinned)) return this.pinned;
    const next = current();
    if (!usable(next)) return undefined;
    const before = this.pinned;
    this.pinned = { ...next };
    if (!before || !samePlannerChoice(before, next)) {
      this.tell(`${plannerLabel(own)}, this session's planner, cannot plan now, so it plans with ${plannerLabel(next)} until it can.`);
    }
    return this.pinned;
  }

  /** `own` plans again: the stand-in is let go, and the session told. */
  ownBack(own: SessionPlannerChoice): void {
    if (!this.pinned) return;
    this.pinned = undefined;
    this.tell(`${plannerLabel(own)} can plan again, so this session plans with it again.`);
  }
}
