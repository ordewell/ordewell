import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../harness/ClaudeCodeAdapter';
import type { AgentEvent, AgentProcessDeps } from '../harness/AgentAdapter';
import { ListCosts } from '../ListCosts';
import type { ListPricer } from '../ListPrice';
import { addAttemptUsage, costShares, costText, plannerCostText, startAttemptUsage, type AttemptUsage, type UsageRecord, type UsageTotals } from '../../models/Usage';
import { fakeSpawn } from './harnessTestKit';

/** What a stated cost of Claude Code's takes the place of, and what it does not. */

/** One dollar per thousand tokens, of the models it knows. */
const price: ListPricer = ({ model, tokens }) => (['opus', 'haiku'].includes(model) ? (tokens.freshInput + tokens.cacheRead + tokens.output) / 1000 : undefined);
const at = '2026-12-28T10:00:00Z';
const ledger = (records: readonly UsageRecord[], costs = new ListCosts(price)): AttemptUsage =>
  records.reduce((usage, record) => addAttemptUsage(usage, costs.fill(record), at), startAttemptUsage(1, 'claude-code', at));

const init = { type: 'system', subtype: 'init', session_id: 's', model: 'opus', apiKeySource: 'none', tools: [], mcp_servers: [] };
const call = (id: string, input: number, model = 'opus') => [
  { type: 'stream_event', session_id: 's', event: { type: 'message_start', message: { id, model } } },
  { type: 'stream_event', session_id: 's', event: { type: 'message_delta', usage: { input_tokens: input, output_tokens: 0 } } },
  { type: 'assistant', session_id: 's', message: { id, model, content: [{ type: 'text', text: id }] } },
];
const result = (total: number, modelUsage?: object) => ({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's', total_cost_usd: total, ...(modelUsage ? { modelUsage } : {}) });

async function reported(turns: readonly object[][], resumeSessionId?: string): Promise<UsageRecord[]> {
  const deps: AgentProcessDeps = {
    spawn: fakeSpawn(turns.map((lines) => `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`)).spawn, fetch: (async () => { throw new Error('no HTTP in this test'); }) as unknown as typeof fetch,
    resolvePath: async () => '/usr/bin', platform: 'linux', isDirectory: () => true, exists: () => true, workspaceEnv: async () => ({}),
  };
  const adapter = new ClaudeCodeAdapter(deps);
  await adapter.start({ kind: 'planner', cwd: '/repo', systemPrompt: 'plan', ...(resumeSessionId ? { resumeSessionId } : {}) });
  const events: AgentEvent[] = [];
  for (let i = 0; i < turns.length; i++) await adapter.send('go on', (event) => events.push(event));
  adapter.dispose();
  return events.flatMap((event) => (event.type === 'usage' ? [event.record] : []));
}

describe('what Claude Code\'s stated cost takes the place of', () => {
  it('is not the first turn of a session resumed with no count kept, whose total only says where to count from', async () => {
    const records = await reported([[init, ...call('a', 2000), result(7)], [init, ...call('b', 1000), result(8)]], 's');
    // The first turn's estimate, and what the second one's total grew by.
    expect(costText(ledger(records).totals)).toBe('≈$3.00 covered by subscription');
  });

  it('is not a model whose cost it marks unknown', async () => {
    const records = await reported([[init, ...call('a', 2000), ...call('b', 700, 'secret'), result(2.5, { opus: { costUSD: 2, costBasis: 'list' }, secret: { costUSD: 0.5, costBasis: 'unknown' } })]]);
    expect(plannerCostText(ledger(records).totals)).toBe('≈$2.00 covered by subscription · some costs unknown');
  });

  it('leaves each model\'s row and the sum saying the same, whatever comes in whatever order', () => {
    let seed = 7;
    const pick = (n: number): number => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % n; };
    const sum = (totals: UsageTotals): number => costShares(totals).reduce((all, share) => all + share.amount, 0);
    for (let run = 0; run < 100; run++) {
      const records = Array.from({ length: 30 }, (): UsageRecord => {
        const source = ['claude-code', 'codex'][pick(2)];
        const model = ['opus', 'haiku', 'secret'][pick(3)];
        const kind = pick(5);
        if (kind === 3) return { source, model, aggregate: true, reportedCost: { amount: pick(900) / 100 + 0.01, currency: 'USD', kind: 'estimate' }, ...(pick(3) === 0 ? { costLeavesOut: ['secret'] } : {}) };
        if (kind === 4) return { source, aggregate: true, sessionBilling: { type: pick(2) ? 'subscription' : 'api-key' } };
        return { source, model, inputTokens: pick(5000), ...(pick(3) === 0 ? { subagentId: 'a' } : {}), ...(pick(6) === 0 ? { neverStated: true } : {}) };
      });
      const { totals, byModel = [] } = ledger(records, new ListCosts(price, pick(3)));
      expect(byModel.reduce((all, row) => all + sum(row.totals), 0)).toBeCloseTo(sum(totals), 6);
      expect(byModel.reduce((all, row) => all + (row.totals.unpricedTokens ?? 0), 0)).toBe(totals.unpricedTokens ?? 0);
      expect(costShares(totals).every((share) => share.amount > -1e-9)).toBe(true);
    }
  });
});
