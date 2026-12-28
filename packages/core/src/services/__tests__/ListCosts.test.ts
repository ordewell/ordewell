import { describe, expect, it } from 'vitest';
import { addAttemptUsage, costText, plannerCostText, startAttemptUsage, unsettledListCost, type AttemptUsage, type UsageRecord } from '../../models/Usage';
import type { ListPricer } from '../ListPrice';
import { ListCosts } from '../ListCosts';

const at = '2026-12-28T10:00:00Z';
/** One dollar per thousand tokens, of the models it knows. */
const price: ListPricer = ({ model, tokens }) => (['opus', 'haiku', 'gpt'].includes(model) ? (tokens.freshInput + tokens.cacheRead + tokens.output) / 1000 : undefined);
const ledger = (records: UsageRecord[], costs = new ListCosts(price)): AttemptUsage =>
  records.reduce((usage, record) => addAttemptUsage(usage, costs.fill(record), at), startAttemptUsage(1, records[0].source, at));

const subscription: UsageRecord = { source: 'claude-code', aggregate: true, sessionBilling: { type: 'subscription' } };
const call = (inputTokens: number, model = 'opus'): UsageRecord => ({ source: 'claude-code', model, inputTokens });
const stated = (amount: number, model = 'opus'): UsageRecord => ({ source: 'claude-code', model, aggregate: true, sessionBilling: { type: 'subscription' }, reportedCost: { amount, currency: 'USD', kind: 'estimate', basis: 'list' } });

describe('ListCosts', () => {
  it('estimates a turn that was cut before its cost was stated', () => {
    expect(costText(ledger([subscription, call(1000), call(1500), { source: 'claude-code', model: 'opus', contextWindow: 9 }]).totals)).toBe('≈$2.50 covered by subscription');
  });

  it('puts the stated cost in the place of the estimate, for every model the turn ran on', () => {
    const usage = ledger([subscription, call(1000), { ...call(500, 'haiku'), subagentId: 'a' }, stated(1.2), stated(0.4, 'haiku'), call(2000)]);
    expect(costText(usage.totals)).toBe('≈$3.60 covered by subscription');
    expect(usage.totals.reportedCost).toEqual({ USD: 1.6 });
    // A subagent's own share is never stated, so its estimate stands.
    expect(costText(usage.bySubagent!.a)).toBe('≈$0.50 covered by subscription');
  });

  it('never estimates a call that states its own cost', () => {
    const billed: UsageRecord = { source: 'ordewell', model: 'gpt', inputTokens: 1000, reportedCost: { amount: 0.1, currency: 'USD', kind: 'billed' } };
    expect(costText(ledger([billed, { source: 'ordewell', model: 'gpt', inputTokens: 1000 }]).totals)).toBe('$0.10 charged · ≈$1.00 at list price');
  });

  it('counts tokens of a model with no known price as unknown until their cost is stated', () => {
    const records = [subscription, call(1000, 'secret'), call(1000)];
    expect(plannerCostText(ledger(records).totals)).toBe('≈$1.00 covered by subscription · some costs unknown');
    expect(plannerCostText(ledger([...records, stated(3)]).totals)).toBe('≈$3.00 covered by subscription');
  });

  it('gives a sign-in told late to the calls before it', () => {
    const codex = ledger([{ source: 'codex', model: 'gpt', inputTokens: 1000 }, { source: 'codex', aggregate: true, sessionBilling: { type: 'subscription', plan: 'plus' } }, { source: 'codex', model: 'gpt', inputTokens: 500 }]);
    expect(costText(codex.totals)).toBe('≈$1.50 covered by subscription');
    expect(codex.byModel?.map((m) => costText(m.totals))).toEqual(['≈$1.50 covered by subscription']);
    expect(codex.sessionBilling).toEqual({ type: 'subscription', plan: 'plus' });
  });

  it('does not count a cut turn again when the session it is resumed in states it', () => {
    const cut = { ...ledger([subscription, call(2000)]), sessionId: 's' };
    expect(unsettledListCost([cut], 's')).toBe(2);
    expect(unsettledListCost([cut], 'other')).toBe(0);
    // The resumed session states both turns, then one of its own.
    const resumed = { ...ledger([subscription, call(1000), stated(3.1), call(500), stated(0.5)], new ListCosts(price, 2)), attempt: 2, sessionId: 's' };
    expect(costText(resumed.totals)).toBe('≈$1.60 covered by subscription');
    expect(resumed.byModel?.map((m) => costText(m.totals))).toEqual(['≈$1.60 covered by subscription']);
    expect(unsettledListCost([cut, resumed], 's')).toBe(0);
    // Only the first result can hold it: what a later one states past its calls is its own.
    expect(costText(ledger([subscription, call(1000), stated(1), call(500), stated(0.9)], new ListCosts(price, 2)).totals)).toBe('≈$1.90 covered by subscription');
    // One that states its own turn alone keeps all of it.
    expect(costText(ledger([subscription, call(1000), stated(1)], new ListCosts(price, 2)).totals)).toBe('≈$1.00 covered by subscription');
  });

  it('keeps the estimate of a call its reporter will not state, and of a model it leaves out', () => {
    // A session resumed with no count kept: its first total only says where to count from.
    const uncounted: UsageRecord = { ...call(2000), neverStated: true };
    expect(costText(ledger([subscription, uncounted, call(1000), stated(1.1)], new ListCosts(price, 5)).totals)).toBe('≈$3.10 covered by subscription');
    const partly: UsageRecord = { ...stated(2), costLeavesOut: ['secret'] };
    expect(plannerCostText(ledger([subscription, call(2000), call(700, 'secret[1m]'), partly]).totals)).toBe('≈$2.00 covered by subscription · some costs unknown');
    expect(new ListCosts(price).fill(uncounted)).not.toHaveProperty('neverStated');
    expect(new ListCosts(price).fill(partly)).not.toHaveProperty('costLeavesOut');
  });

  it('takes nothing saved or logged from what only its price reads', () => {
    const costs = new ListCosts(({ tokens }) => tokens.cacheWrite);
    expect(costs.fill({ source: 'codex', model: 'gpt', inputTokens: 10, billable: { freshInput: 3, cacheRead: 0, cacheWrite: 7, output: 0 } }))
      .toEqual({ source: 'codex', model: 'gpt', inputTokens: 10, listCosts: [{ model: 'gpt', payer: 'list', usd: 7 }] });
  });

  it('leaves a record its own stream has already filled', () => {
    const filled = new ListCosts(price).fill(call(1000));
    expect(new ListCosts(() => 99).fill(filled)).toEqual(filled);
  });
});
