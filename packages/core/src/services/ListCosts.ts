import type { BillableTokens, CostPayer, ListCost, SessionBilling, UsageRecord } from '../models/Usage';
import type { IRunner } from '../interfaces/IRunner';
import { filledSession } from './ContextWindowFill';
import type { ListPricer } from './ListPrice';

interface Open extends ListCost { source: string; unpricedTokens: number; usd: number }

/**
 * What the calls of one usage stream (a planner's, or one task attempt's) come
 * to at list price where their reporter states no cost (ADR-0017 U1): Codex
 * never does, Claude Code only as a turn ends, so one that was stopped or
 * crashed never did.
 *
 * Each such call is estimated as it is reported, so what an attempt used is
 * known and saved whenever it ends. A cost its reporter then states with no
 * tokens of its own is for the calls before it: they are taken back in the
 * same record, so the two never add up. A call that states its own cost is
 * never estimated.
 *
 * A record is filled once: one that already carries its list costs, from a
 * child plan's own stream, is left as it is.
 */
export class ListCosts {
  /** The estimates no stated cost has taken the place of. */
  private open: Open[] = [];
  private readonly payers = new Map<string, CostPayer>();
  /** What the calls of the result being reported were estimated at, not yet matched by what it states. */
  private ownLeft = 0;
  private told = false;

  /**
   * `carried` is what an earlier attempt in the same runner session was
   * estimated at and never told: a resumed Claude Code session states a total
   * that can hold those turns, whose estimate that attempt keeps.
   */
  constructor(private readonly price: ListPricer, private carried = 0) {}

  fill({ billable, ...record }: UsageRecord): UsageRecord {
    if (record.listCosts || record.estimate || record.compacted) return record;
    const moved = record.sessionBilling ? this.signedIn(record.source, record.sessionBilling) : [];
    const tokens = (record.inputTokens ?? 0) + (record.outputTokens ?? 0);
    const costs = record.reportedCost
      ? (tokens > 0 ? [] : this.settle(record))
      : tokens > 0 && billable !== 'stated' ? [this.estimate(record, billable, tokens)] : [];
    const listCosts = [...moved, ...costs];
    return listCosts.length > 0 ? { ...record, listCosts } : record;
  }

  private estimate(record: UsageRecord, billable: BillableTokens | undefined, used: number): ListCost {
    // A session's first result is the only one that can hold what came before this stream.
    if (this.told) this.carried = 0;
    if (this.open.length === 0) this.ownLeft = 0;
    const { source, model, aggregate } = record;
    const cacheRead = Math.min(record.cachedInputTokens ?? 0, record.inputTokens ?? 0);
    const tokens = billable ?? { freshInput: (record.inputTokens ?? 0) - cacheRead, cacheRead, output: record.outputTokens ?? 0 };
    const usd = model === undefined ? undefined : this.price({ source, model, tokens, ...(aggregate ? { aggregate } : {}) });
    const payer = record.onPlan ? 'subscription' : this.payers.get(source) ?? 'list';
    let open = this.open.find((o) => o.source === source && o.model === model && o.payer === payer);
    if (!open) this.open.push(open = { source, ...(model !== undefined ? { model } : {}), payer, usd: 0, unpricedTokens: 0 });
    if (usd === undefined) open.unpricedTokens += used;
    else open.usd += usd;
    return { ...(model !== undefined ? { model } : {}), payer, ...(usd === undefined ? { unpricedTokens: used } : { usd }) };
  }

  /** The reporter's own figure for the calls before it stands in the place of their estimates. */
  private settle({ source, model, reportedCost, sessionBilling }: UsageRecord): ListCost[] {
    const settled = this.open.filter((o) => o.source === source);
    this.open = this.open.filter((o) => o.source !== source);
    if (settled.length > 0) this.ownLeft = settled.reduce((sum, o) => sum + o.usd, 0);
    const stated = reportedCost!.amount;
    // Only what is stated past this stream's own calls can be the earlier turn's.
    const back = Math.min(this.carried, Math.max(0, stated - this.ownLeft));
    this.ownLeft = Math.max(0, this.ownLeft - stated);
    this.carried -= back;
    this.told = true;
    const payer = sessionBilling ? payerFor(sessionBilling) : this.payers.get(source) ?? 'list';
    return [...settled.flatMap(takenBack), ...(back > 0 ? [{ ...(model !== undefined ? { model } : {}), payer, usd: -back }] : [])];
  }

  /** A sign-in told only after the first calls is theirs too: Codex names its own beside its limits. */
  private signedIn(source: string, billing: SessionBilling): ListCost[] {
    const payer = payerFor(billing);
    const known = this.payers.has(source);
    this.payers.set(source, payer);
    if (known) return [];
    const unsaid = this.open.filter((o) => o.source === source && o.payer !== payer);
    return unsaid.flatMap((open) => {
      const back = takenBack(open);
      open.payer = payer;
      return [...back, ...back.map((cost) => ({ ...cost, payer, ...(cost.usd !== undefined ? { usd: -cost.usd } : {}), ...(cost.unpricedTokens !== undefined ? { unpricedTokens: -cost.unpricedTokens } : {}) }))];
    });
  }
}

const payerFor = (billing: SessionBilling): CostPayer => (billing.type === 'subscription' ? 'subscription' : 'charged');

function takenBack({ model, payer, usd, unpricedTokens }: Open): ListCost[] {
  if (usd === 0 && unpricedTokens === 0) return [];
  return [{ ...(model !== undefined ? { model } : {}), payer, ...(usd > 0 ? { usd: -usd } : {}), ...(unpricedTokens > 0 ? { unpricedTokens: -unpricedTokens } : {}) }];
}

/** A runner whose attempts' usage records carry what their calls come to at list price, each attempt a stream of its own. */
export function withListCosts(runner: IRunner, price: ListPricer): IRunner {
  return {
    spawn: async (opts) => {
      const costs = new ListCosts(price, opts.resumeListCost);
      return filledSession(await runner.spawn(opts), (record) => costs.fill(record));
    },
    stop: (sessionId) => runner.stop(sessionId),
    stopAll: () => runner.stopAll(),
    get activeCount() { return runner.activeCount; },
  };
}
