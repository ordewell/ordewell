import {
  addPlannerUsage,
  isMeasured,
  listShare,
  usageLine,
  type PlannerUsage,
  type UsageRecord,
} from '../models/Usage';
import type { SessionMessage } from './SessionMessage';
import { ListCosts } from './ListCosts';
import type { ListPricer } from './ListPrice';
import { ContextWindowFill, SessionWindows } from './ContextWindowFill';
import type { PlannerContextStatus } from './plannerContextBudget';

/** The `planner_usage` member of the session broadcast union. */
export type PlannerUsageMessage = Extract<SessionMessage, { type: 'planner_usage' }>;

/**
 * The planner's session usage ledger (#49), owned by Session. Consumes the
 * `usage` progress events a backend emits per model call, keeps the running
 * session and per-subagent totals, and renders the `planner_usage` message.
 * Session persists {@link snapshot} with the plan and restores it on load, so a
 * reopened session shows its totals again. The accumulation itself lives in
 * `models/Usage` — the one place the sum's currency-per-currency rule is
 * defined — this module just holds the state and the broadcast shape.
 */
export class PlannerUsageLedger {
  private usage: PlannerUsage = { totals: {} };
  private windows: ContextWindowFill;
  private costs: ListCosts | undefined;

  /**
   * `sessionWindows` serves the window of a planner model whose backend
   * reports none; `contextStatus`, what an API planner's automatic compaction
   * does for its model now — undefined on a harness planner; `price`, what a
   * call comes to at list price where its backend states no cost.
   */
  constructor(
    private readonly sessionWindows: SessionWindows = new SessionWindows(),
    private readonly contextStatus: () => PlannerContextStatus | undefined = () => undefined,
    private readonly price?: ListPricer,
  ) {
    this.windows = new ContextWindowFill(sessionWindows);
    this.costs = this.newCosts();
  }

  /** `carried` is what the calls of a restored ledger's latest backend, `of`, were estimated at: the session it resumes can yet state those, and no other backend's. */
  private newCosts(carried = 0, of?: string): ListCosts | undefined {
    return this.price && new ListCosts(this.price, carried, of);
  }

  /** Fold one model call's record into the totals; returns the record as it was counted, for whoever counts it too. */
  record(record: UsageRecord): UsageRecord {
    const filled = this.windows.fill(record);
    const counted = this.costs ? this.costs.fill(filled) : filled;
    this.usage = addPlannerUsage(this.usage, counted);
    return counted;
  }

  /** Adopt a persisted ledger (a reopened session) or start from zero. */
  restore(usage: PlannerUsage | undefined): void {
    this.usage = usage ?? { totals: {} };
    this.windows = new ContextWindowFill(this.sessionWindows, this.usage);
    const { source, byModel = [] } = this.usage;
    const carried = byModel.reduce((sum, row) => sum + (row.source === source ? listShare(row.totals) : 0), 0);
    this.costs = this.newCosts(Math.max(0, carried), source);
  }

  /** Start a fresh session's ledger from zero. */
  clear(): void {
    this.usage = { totals: {} };
    this.windows = new ContextWindowFill(this.sessionWindows);
    this.costs = this.newCosts();
  }

  /** Whether the ledger has measures or session billing facts to broadcast. */
  get hasUsage(): boolean {
    return isMeasured(this.usage.totals) || this.usage.sessionBilling !== undefined;
  }

  /** The value persisted onto the plan state. */
  snapshot(): PlannerUsage {
    return { ...this.usage };
  }

  /** The broadcast message for the totals as they stand now. */
  message(turnId?: string): PlannerUsageMessage {
    const line = usageLine(this.usage);
    const status = line.contextFill ? this.contextStatus() : undefined;
    // Said beside the meter, the one place every surface already shows the planner's context: no setting to read, nothing that pops up.
    const off = status?.auto === 'off' ? { off: 'settings' as const }
      : status?.auto === 'unknown_window' ? { off: 'unknown_window' as const, model: status.model } : undefined;
    const contextFill = line.contextFill && off ? { ...line.contextFill, autoCompaction: off } : line.contextFill;
    return { type: 'planner_usage', ...(turnId ? { turnId } : {}), ...line, ...(contextFill ? { contextFill } : {}) };
  }
}
