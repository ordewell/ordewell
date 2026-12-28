import { describe, expect, it, vi } from 'vitest';
import { ClaudeCodeAdapter } from '../harness/ClaudeCodeAdapter';
import { endTurn, newTurn } from '../harness/acpEvents';
import { openCodeCall } from '../harness/openCodeTransport';
import { UsageRecordBuilder } from '../harness/usageBuilder';
import { TurnOutcome } from '../harness/turnOutcome';
import { GEMINI_CLI_PROFILE } from '../harness/geminiProfile';
import type { AgentEvent, AgentProcessDeps } from '../harness/AgentAdapter';
import { ListCosts } from '../ListCosts';
import { listPriceOf, type ListPricer } from '../ListPrice';
import { ModelDetailsStore, trimModelsDev } from '../ModelDetails';
import { addAttemptUsage, addPlannerUsage, costText, plannerCostText, startAttemptUsage, type AttemptUsage, type UsageRecord } from '../../models/Usage';
import { billableOf, usageRecordOf } from '../modelPlannerChat';
import { fakeSpawn, fixture } from './harnessTestKit';

/** What each connector's recorded stream comes to where its runner states no cost, at the prices models.dev stated on 2026-12-28. */
const details = new ModelDetailsStore({
  cacheDir: () => '/nonexistent', env: { ORDEWELL_NO_MODELS_DEV: '1' },
  snapshot: trimModelsDev({
    anthropic: { models: { 'claude-sonnet-5': { id: 'claude-sonnet-5', cost: { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 } }, 'claude-haiku-5-5': { id: 'claude-haiku-5-5', cost: { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 } }, 'claude-haiku-4-5': { id: 'claude-haiku-4-5', cost: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 } } } },
    openai: { models: { 'gpt-6.2-sol': { id: 'gpt-6.2-sol', cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 } } } },
    google: { models: { 'gemini-3.5-flash-lite': { id: 'gemini-3.5-flash-lite', cost: { input: 0.3, output: 2.5, cache_read: 0.03 } }, 'gemini-4-neon': { id: 'gemini-4-neon', cost: { input: 3, output: 15, cache_read: 0.15 } } } },
  }),
});
const price: ListPricer = (call) => listPriceOf(call, { details });
const ledgerOf = (runner: string, records: readonly UsageRecord[]): AttemptUsage => {
  const costs = new ListCosts(price);
  return records.reduce((usage, record) => addAttemptUsage(usage, costs.fill(record), '2026-12-28T10:00:00Z'), startAttemptUsage(1, runner, '2026-12-28T09:00:00Z'));
};
const amountOf = (usage: AttemptUsage): number => (usage.totals.costs ?? []).reduce((sum, share) => sum + share.amount, 0);

async function claude(text: string): Promise<UsageRecord[]> {
  const deps: AgentProcessDeps = {
    spawn: fakeSpawn([text]).spawn, fetch: (async () => { throw new Error('no HTTP in this test'); }) as unknown as typeof fetch,
    resolvePath: async () => '/usr/bin', platform: 'linux', isDirectory: () => true, exists: () => true, workspaceEnv: async () => ({}),
  };
  const adapter = new ClaudeCodeAdapter(deps);
  await adapter.start({ kind: 'planner', cwd: '/repo', systemPrompt: 'plan read-only' });
  const events: AgentEvent[] = [];
  // A stream that was cut never ends its turn, so what it reported is read as it stands.
  void adapter.send('do it', (event) => events.push(event)).catch(() => undefined);
  await vi.waitFor(() => expect(events.some((event) => text.includes('"type":"result"') ? event.type === 'turn_end' : event.type === 'assistant_text' && events.some((e) => e.type === 'usage' && e.record.inputTokens !== undefined) && !/^I'll|^Let me/.test(event.text))).toBe(true));
  adapter.dispose();
  return events.flatMap((event) => (event.type === 'usage' ? [event.record] : []));
}

describe('Claude Code', () => {
  const recorded = fixture('claude-code', 'stream-tool-rounds');
  const cutShort = (text: string) => text.split('\n').filter((line) => !line.includes('"type":"result"')).join('\n');
  // A later version, whose first line names the sign-in and the mode; its total_cost_usd is 0.00193909.
  const signedIn = cutShort(fixture('claude-code', 'task-model-before'));

  it('a turn cut before its result comes to what its result would have said', async () => {
    const usage = ledgerOf('claude-code', await claude(cutShort(recorded)));
    expect(usage.totals.reportedCost).toBeUndefined();
    // The same recording's own total_cost_usd.
    expect(amountOf(usage)).toBeCloseTo(0.049754, 9);
    const covered = ledgerOf('claude-code', await claude(signedIn));
    expect(amountOf(covered)).toBeCloseTo(0.00193909, 9);
    expect(costText(covered.totals)).toBe('≈$0.0019 covered by subscription');
  });

  it('a turn that ends keeps its runner\'s figure alone', async () => {
    const usage = ledgerOf('claude-code', await claude(recorded));
    expect(usage.totals.reportedCost?.USD).toBeCloseTo(0.049754, 9);
    expect(usage.totals.costs).toBeUndefined();
  });

  it('gives a call of fast mode no price where models.dev states none', async () => {
    const usage = ledgerOf('claude-code', await claude(signedIn.replaceAll('"fast_mode_state":"off"', '"fast_mode_state":"on"')));
    expect(plannerCostText(usage.totals)).toBe('cost unknown');
  });
});

describe('ACP agents, by the turns they were recorded answering', () => {
  const answered = (source: string, model: string, usage: Parameters<typeof endTurn>[2], thoughtsApart = false) =>
    ledgerOf(source, endTurn(newTurn({ source, model, thoughtsApart }), 'end_turn', usage, new TurnOutcome()).flatMap((e) => (e.type === 'usage' ? [e.record] : [])));

  it('Antigravity counts cached tokens beside its input', () => {
    // fixtures/acp/antigravity-cli/browser.jsonl: 19820 + 406 + 15389 = 35615.
    const usage = answered('antigravity-cli', 'gemini-4-neon-high', { inputTokens: 19_820, outputTokens: 406, cachedReadTokens: 15_389, cachedWriteTokens: 0, thoughtTokens: 256, totalTokens: 35_615 });
    expect(amountOf(usage)).toBeCloseTo((19_820 * 3 + 15_389 * 0.15 + 406 * 15) / 1e6, 12);
    expect(costText(usage.totals)).toMatch(/^≈\$0\.0679 at list price$/);
  });

  it('Gemini CLI counts them in its input, and its thoughts nowhere', () => {
    // fixtures/acp/gemini-cli/allow-all.jsonl: 27443 + 73 = 27516, beside 582 thoughts.
    const usage = answered('gemini-cli', 'gemini-3.5-flash-lite', { inputTokens: 27_443, outputTokens: 73, cachedReadTokens: 10_149, thoughtTokens: 582, totalTokens: 27_516 }, GEMINI_CLI_PROFILE.thoughtsApart);
    expect(amountOf(usage)).toBeCloseTo((17_294 * 0.3 + 10_149 * 0.03 + 655 * 2.5) / 1e6, 12);
  });

  it('Copilot CLI counts them in its input', () => {
    // fixtures/acp/copilot-cli/cancel.jsonl.
    const usage = answered('copilot-cli', 'claude-haiku-4.5', { inputTokens: 13_293, outputTokens: 43, totalTokens: 13_336, thoughtTokens: 0, cachedReadTokens: 9_088, cachedWriteTokens: 0 });
    expect(amountOf(usage)).toBeCloseTo((4_205 * 1 + 9_088 * 0.1 + 43 * 5) / 1e6, 12);
  });
});

describe('OpenCode', () => {
  const records = (tokens: Parameters<typeof openCodeCall>[0], call: Parameters<typeof openCodeCall>[1]) => [new UsageRecordBuilder('opencode').call(openCodeCall(tokens, call))!];

  it('an OpenAI model that shows no cost runs on the ChatGPT plan, and is worth its list price', () => {
    const usage = ledgerOf('opencode', records({ input: 1000, output: 100, reasoning: 100, cache: { read: 5000, write: 2000 } }, { model: 'openai/gpt-6.2-sol', cost: 0 }));
    expect(amountOf(usage)).toBeCloseTo((1000 * 2 + 5000 * 0.1 + 2000 * 2.5 + 200 * 10) / 1e6, 12);
    expect(costText(usage.totals)).toBe('≈$0.0095 covered by subscription');
  });

  it('OpenCode Go\'s figure counts against its plan, and another provider\'s beside it does not', () => {
    // fixtures/harness/opencode/cache-write.response.json.
    const go = records({ input: 3, output: 23, reasoning: 0, cache: { read: 0, write: 12_147 } }, { model: 'opencode-go/gpt-5.6-luna', cost: 0.00306495 });
    const other = records({ input: 3, output: 23 }, { model: 'openrouter/x', cost: 1.5 });
    expect(costText(ledgerOf('opencode', [...go, ...other]).totals)).toBe('≈$0.0031 covered by subscription · ≈$1.50 at list price');
  });

  it('a free model\'s cost is unknown, never zero', () => {
    const usage = ledgerOf('opencode', records({ input: 14_472, output: 0, reasoning: 127, cache: { read: 0, write: 0 } }, { model: 'opencode/nemotron-3.5-lightning-free', cost: 0 }));
    expect(costText(usage.totals)).toBeNull();
    expect(plannerCostText(usage.totals)).toBe('cost unknown');
  });
});

describe('an API key', () => {
  it('prices what a call wrote to the cache apart, and thoughts a provider counts beside its reply', () => {
    expect(billableOf({ inputTokens: 1200, outputTokens: 50, cacheReadTokens: 800, cacheWriteTokens: 300 })).toEqual({ freshInput: 100, cacheRead: 800, cacheWrite: 300, output: 50 });
    // xAI's documented example: 32 + 9 + 110 = 151.
    expect(billableOf({ inputTokens: 32, outputTokens: 9, cacheReadTokens: 8, reasoningTokens: 110, reasoningApart: true })).toEqual({ freshInput: 24, cacheRead: 8, output: 119 });
    expect(billableOf({ inputTokens: 1200, outputTokens: 50 })).toBeUndefined();
  });

  it('draws a cost its provider does not state at list price', () => {
    const record = usageRecordOf('openai', 'gpt-6.2-sol', { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 900_000, cacheWriteTokens: 100_000 })!;
    const costs = new ListCosts(price);
    expect(costText(addPlannerUsage({ totals: {} }, costs.fill(record)).totals)).toBe('≈$0.34 at list price');
  });
});
