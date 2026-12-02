import type { PlannerBackendId } from '../interfaces/IConfig';
import type { PlannerChoiceStore } from './PlannerChangeApplier';
import { PlannerModelMemory, type PlannerModelChoice } from './PlannerModelMemory';
import type { PlannerSelectionCurrent, PlannerSelectionState } from './selectPlanner';

/**
 * A planner choice store held in memory, for tests of the planner-change
 * rule. What is in effect is what was saved, unless `route` says otherwise:
 * a host's own resolution (a detected default, a vendor read from a model
 * id) is the host's to test.
 */
export class InMemoryPlannerChoiceStore implements PlannerChoiceStore {
  /** Every save, in order, with only the parts it wrote. */
  readonly saves: Partial<PlannerSelectionState>[] = [];
  /** Every pick noted, with the planner it was for. */
  readonly picks: { model: string; provider: PlannerBackendId }[] = [];
  readonly remembered: Record<string, PlannerModelChoice> = {};
  readonly memory = new PlannerModelMemory({
    getPlannerModel: (provider) => this.remembered[provider],
    setPlannerModel: (provider, entry) => {
      if (entry) this.remembered[provider] = entry;
      else delete this.remembered[provider];
    },
  });
  private state: PlannerSelectionCurrent;
  private saved: string;
  private readonly route: ((state: PlannerSelectionCurrent) => PlannerBackendId) | undefined;

  constructor(
    initial: PlannerSelectionCurrent,
    opts: {
      /** The provider the user named; defaults to the one in effect. Blank: that one is a detected default. */
      saved?: string;
      /** Who plans with `state` saved, where it is not simply the provider saved. */
      route?: (state: PlannerSelectionCurrent) => PlannerBackendId;
    } = {},
  ) {
    this.state = { ...initial };
    this.saved = opts.saved ?? initial.provider;
    this.route = opts.route;
  }

  current(): PlannerSelectionCurrent {
    return { ...this.state, provider: this.route?.(this.state) ?? this.state.provider };
  }

  savedProvider(): string {
    return this.saved;
  }

  save(choice: Partial<PlannerSelectionState>): void {
    this.saves.push({ ...choice });
    if (choice.provider !== undefined) this.saved = choice.provider;
    // A saved model is the user's own, whatever it was in effect as before.
    this.state = { ...this.state, ...choice, ...(choice.model !== undefined ? { source: 'configured' as const } : {}) };
  }

  notePick(model: string, provider: PlannerBackendId): void {
    this.picks.push({ model, provider });
  }
}
