import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { addUsage, plannerCostText, spentTokens, type UsageRecord, type UsageTotals } from '../../models/Usage';
import type { StructuredEvent } from '../../interfaces/IRunner';
import { reportsTokens, RUNNER_IDS } from '../runnerCatalog';
import { STARTING_CONTEXT_TOKENS as START, UsageEstimator } from '../UsageEstimator';

/** Three bytes are counted as a token, so a text of `tokens` tokens. */
const text = (tokens: number): string => 'abc'.repeat(tokens);
const turn = (tokens: number): StructuredEvent => ({ type: 'turn_start', text: text(tokens) });
const says = (tokens: number): StructuredEvent => ({ type: 'assistant_text_delta', runId: 'r', text: text(tokens) });
const result = (tokens: number, subagentId?: string): StructuredEvent => ({ type: 'tool_result', id: 'c', name: 'x', output: text(tokens), success: true, ...(subagentId ? { subagentId } : {}) });
const used = (record: Partial<UsageRecord>): StructuredEvent => ({ type: 'usage', record: { source: 'cline', ...record } });
const END: StructuredEvent = { type: 'turn_end', reason: 'completed' };

const estimator = (silent = true, context?: number) => new UsageEstimator({ source: 'cline', silent, ...(context !== undefined ? { context } : {}) });
const charged = (records: readonly (UsageRecord | null)[]): number => records.reduce((sum, record) => sum + (record ? spentTokens(record) : 0), 0);
const run = (events: readonly StructuredEvent[], on = estimator()): number => charged([...events.map((event) => on.observe(event)), on.finish()]);

describe('the estimate for an agent that reports no tokens (ADR-0056 M5)', () => {
  it('charges each model call its whole context, and what it wrote', () => {
    // Call 1 reads the start and the message, and writes 100. Call 2 reads all of that and the result, and writes 50.
    expect(run([turn(1_000), says(100), result(5_000), says(50), END])).toBe((START + 1_000) + 100 + (START + 1_000 + 100 + 5_000) + 50);
  });

  it('charges a call as it starts, not at the end of a turn that may be the whole attempt', () => {
    const on = estimator();
    on.observe(turn(0));
    expect(charged([on.observe(says(100))])).toBe(START + 100);
    on.observe(result(0));
    expect(charged([on.observe(says(100))])).toBe(START + 100 + 100);
  });

  it('counts parallel calls of one answer as one model call', () => {
    const call = (id: string): StructuredEvent => ({ type: 'tool_call', id, name: 'ab', args: {} });
    const once = run([turn(0), call('1'), result(0), END]);
    expect(run([turn(0), call('1'), call('2'), result(0), result(0), END]) - once).toBeLessThan(10);
  });

  it('does not count a text twice when the whole copy follows its deltas', () => {
    expect(run([turn(0), says(100), { type: 'assistant_text', runId: 'r', text: text(100) }, END])).toBe(START + 100);
    expect(run([turn(0), { type: 'assistant_text', runId: 'r', text: text(100) }, END])).toBe(START + 100);
  });

  it('charges a call it saw nothing come back from: a stopped one was sent all the same', () => {
    expect(run([turn(1_000)])).toBe(START + 1_000);
  });

  it('charges nothing for a turn that was refused before it said anything', () => {
    expect(run([turn(1_000), { type: 'error', message: 'signed out' }, END])).toBe(0);
  });

  it('charges the call an agent died in, which had been sent', () => {
    const died: StructuredEvent = { type: 'error', message: 'exited with code 1', died: true };
    expect(run([turn(40_000), died, { type: 'turn_end', reason: 'failed' }])).toBe(START + 40_000);
    expect(run([turn(0), says(1), result(40_000), died, { type: 'turn_end', reason: 'failed' }])).toBe(START + 1 + START + 1 + 40_000);
  });

  it('takes one huge tool result for no more than an agent lets its model read', () => {
    expect(run([turn(0), says(1), result(3_000_000), says(1), END])).toBeLessThan(100_000);
  });

  it('takes a context said to be empty for no reading of it', () => {
    expect(run([turn(0), used({ contextTokens: 0 }), says(1), END], estimator(true, 200_000))).toBe(200_001);
  });

  it('counts a subagent\'s calls against a context of its own', () => {
    expect(run([turn(0), { type: 'tool_call', id: 'c', name: '', args: {}, subagentId: 's' }, result(3_000, 's'), { type: 'thinking_delta', text: text(10), subagentId: 's' }, END]))
      .toBe(START + (START + 1) + (START + 1 + 3_000) + 10);
  });

  it('makes up the difference once the agent says how large its context really is, for every call since', () => {
    const on = estimator();
    const before = run([turn(0), says(100), result(0), says(100)], on);
    // Two calls were sized 10,000 short.
    const context = START + 200;
    expect(charged([on.observe(used({ contextTokens: context + 10_000 }))])).toBe(20_000);
    expect(before).toBeGreaterThan(0);
    // The next call is sized by what it said.
    on.observe(turn(0));
    expect(charged([on.observe(says(1))])).toBe(context + 10_000 + 1);
  });

  it('starts again small after a compaction, which was a call of its own', () => {
    const on = estimator(true, 100_000);
    on.observe(turn(0));
    on.observe(says(10));
    expect(charged([on.observe({ type: 'compaction', trigger: 'auto', postTokens: 30_000 })])).toBe(100_010);
    on.observe(result(0));
    expect(charged([on.observe(says(1))])).toBe(30_000 + 1);
  });

  it('goes on from the context a resumed session had', () => {
    expect(run([turn(0), says(1), END], estimator(true, 150_000))).toBe(150_001);
  });
});

describe('an agent that reports its tokens', () => {
  const works = [turn(0), says(100), result(0), says(100)];
  /** Two calls: 20,000, then 100 more, and the 100 each wrote. */
  const WORK = START + 100 + START + 100 + 100;

  it('is charged what it said and no estimate, however late in the turn that comes', () => {
    expect(run([turn(1_000), says(100), result(5_000), says(50), used({ inputTokens: 9_000, outputTokens: 10 }), END], estimator(false))).toBe(0);
  });

  it('is estimated for a turn that was stopped before its report', () => {
    expect(run([turn(0), says(100)], estimator(false))).toBe(START + 100);
    expect(run([turn(0), says(100), { type: 'turn_end', reason: 'interrupted' }], estimator(false))).toBe(START + 100);
  });

  it('is estimated for a turn that ended without a report, its provider sending none', () => {
    expect(run([...works, END], estimator(false))).toBe(WORK);
  });

  it('is charged nothing for words no model wrote: a limit\'s notice, or the answer of its own command', () => {
    expect(run([turn(1_000), { type: 'assistant_text', runId: 'r', text: 'You have hit your limit.' }, { type: 'error', message: 'limit' }, { type: 'turn_end', reason: 'failed' }], estimator(false, 200_000))).toBe(0);
    expect(run([{ type: 'turn_start', text: '/model x', command: { name: 'model' } }, { type: 'assistant_text', runId: 'r', text: 'Set model to x' }, END], estimator(false))).toBe(0);
    expect(run([{ type: 'turn_start', text: '/clear', command: { name: 'clear' } }, { type: 'command_output', text: 'ok' }, END], estimator(false))).toBe(0);
  });

  it.each([{ inputTokens: 0, outputTokens: 0 }, { outputTokens: 40 }])('is topped up to the estimate, never charged below what it said, where that cannot be all of it: %o', (record) => {
    expect(run([...works, used(record), END], estimator(false))).toBe(WORK - (record.outputTokens ?? 0));
  });

  it('has a late report put in the place of the estimate, and the turn after it judged by itself', () => {
    const on = estimator(false);
    expect(run([...works, END], on)).toBe(WORK);
    expect(charged([on.observe(used({ inputTokens: 30_000 }))])).toBe(-WORK);
    expect(run([turn(0), says(10)], on)).toBeGreaterThan(START);
  });

  it('is not taken for silent over one turn it did not report, having reported before', () => {
    const on = estimator(false);
    run([...works, used({ inputTokens: 30_000 }), END, ...works, END], on);
    on.observe(turn(0));
    expect(on.observe(says(1))).toBeNull();
  });

  it('is charged as it goes once a turn showed that it reports none', () => {
    const on = estimator(false);
    run([...works, END], on);
    on.observe(turn(0));
    expect(charged([on.observe(says(1))])).toBeGreaterThan(START);
  });

  it('listed as silent, has a report of one call taken off the estimate, not put in its place', () => {
    expect(run([...works, used({ inputTokens: 20_000 }), END], estimator(true))).toBe(WORK - 20_000);
  });

  it('is believed over an estimate many times as high, a tool having printed what no model read', () => {
    expect(run([turn(0), says(1), result(3_000_000), says(1), used({ inputTokens: 60_000 }), END], estimator(false))).toBe(0);
  });

  it('has a report that comes as the next turn has opened put in the place of the last one\'s estimate', () => {
    const on = estimator(false);
    run([...works, END], on);
    on.observe(turn(0));
    expect(charged([on.observe(used({ inputTokens: 30_000 }))])).toBe(-WORK);
    expect(charged([on.observe(says(10)), on.finish()])).toBeGreaterThan(START);
  });

  it('is charged nothing where its program died before it did anything, a key missing', () => {
    expect(run([turn(0), { type: 'error', message: 'No API key found', died: true }, { type: 'turn_end', reason: 'failed' }], estimator(false))).toBe(0);
  });

  it('is charged nothing for a refused turn that never says it ended, nor for a command that was stopped', () => {
    expect(run([turn(0), { type: 'assistant_text', runId: 'r', text: 'You have hit your limit.' }, { type: 'error', message: 'limit' }], estimator(false, 200_000))).toBe(0);
    expect(run([{ type: 'turn_start', text: '/model x', command: { name: 'model' } }, says(3)], estimator(false, 200_000))).toBe(0);
  });

  it('listed as silent and reporting after all, is charged its own count, and only that from then on', () => {
    const on = estimator(true);
    expect(run([...works, used({ inputTokens: 30_000, aggregate: true }), END], on)).toBe(0);
    on.observe(turn(0));
    expect(on.observe(says(1))).toBeNull();
  });

  it('listed as silent, is still charged as it goes after a report too small to be of the work', () => {
    const on = estimator(true);
    expect(run([turn(0), says(100), used({ inputTokens: 1, aggregate: true }), ...Array.from({ length: 5 }, () => [result(0), says(100)]).flat()], on)).toBeGreaterThan(5 * START);
  });
});

describe('an agent that states what every call cost, and the tokens of its last one alone', () => {
  const costs = (amount: number): StructuredEvent => used({ aggregate: true, reportedCost: { amount, currency: 'USD', kind: 'estimate' } });
  const last = used({ inputTokens: START, outputTokens: 200 });
  const totals = (events: readonly StructuredEvent[]): UsageTotals => {
    const on = estimator();
    const records = events.flatMap((event) => [on.observe(event), event.type === 'usage' ? event.record : null]);
    return [...records, on.finish()].reduce<UsageTotals>((sum, record) => (record ? addUsage(sum, record) : sum), {});
  };

  it('is charged its last call once, and what came before it as an estimate whose cost is known', () => {
    const sum = totals([turn(0), says(100), costs(1), result(0), says(100), costs(1), last, END]);
    // Two calls: 20,000 and the 100 it wrote, then those and 100 more; the last is stated.
    expect(sum).toMatchObject({ inputTokens: START, outputTokens: 200, estimatedTokens: START + 100, estimatedCosted: START + 100 });
    expect(plannerCostText(sum)).toBe('≈$2.00 at list price');
  });

  it('has a call that was cut before its cost came told as one of unknown cost', () => {
    const sum = totals([turn(0), says(100), costs(1), result(0), says(100)]);
    expect(sum).toMatchObject({ estimatedTokens: START + 100 + START + 200, estimatedCosted: START + 100 });
    expect(plannerCostText(sum)).toBe('≈$1.00 at list price · some costs unknown');
  });
});

describe('which runners report no tokens', () => {
  const recorded = join(__dirname, 'fixtures', 'acp');
  it.each(readdirSync(recorded).filter((id) => (RUNNER_IDS as readonly string[]).includes(id)))('says of %s what its recordings show', (id) => {
    const dir = join(recorded, id);
    // goose answers with its last call's tokens alone, by its profile: the turn's stay unstated.
    const reports = id !== 'goose' && readdirSync(dir).some((file) => /"(?:inputTokens|input_tokens)":\s*[1-9]/.test(readFileSync(join(dir, file), 'utf8')));
    expect(reportsTokens(id)).toBe(reports);
    expect(reportsTokens(`${id}:work`)).toBe(reports);
  });
});
