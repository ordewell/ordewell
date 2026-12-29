import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { spentTokens, type UsageRecord } from '../../models/Usage';
import { endTurn, newTurn } from '../harness/acpEvents';
import type { AcpTokenUsage } from '../harness/acpSchema';
import type { AcpProfile } from '../harness/acpProfiles';
import { GEMINI_CLI_PROFILE } from '../harness/geminiProfile';
import { GOOSE_PROFILE } from '../harness/gooseProfile';
import { TurnOutcome } from '../harness/turnOutcome';

/**
 * What a record says an agent's turn used, for every turn recorded of every
 * ACP agent: the limit, the shown tokens and the cost all read that record.
 */
const FIXTURES = join(__dirname, 'fixtures', 'acp');

interface Answer { file: string; usage: AcpTokenUsage & { totalTokens: number } }

/** The usage each prompt was answered with, read straight from the recordings' lines. */
function answers(agent: string): Answer[] {
  const dir = join(FIXTURES, agent);
  return readdirSync(dir).filter((file) => file.endsWith('.jsonl')).flatMap((file) =>
    readFileSync(join(dir, file), 'utf8').split('\n').filter(Boolean).flatMap((text) => {
      const { result } = (JSON.parse(text) as { line?: { result?: { usage?: Answer['usage']; _meta?: { usage?: Answer['usage'] } } } }).line ?? {};
      const usage = result?.usage ?? result?._meta?.usage;
      return usage ? [{ file, usage }] : [];
    }));
}

/** The agents whose profile says how they count; any other's answer is read as ACP defines it. */
const PROFILES: Readonly<Record<string, AcpProfile>> = { 'gemini-cli': GEMINI_CLI_PROFILE, goose: GOOSE_PROFILE };

const recordOf = (agent: string, usage: AcpTokenUsage): UsageRecord =>
  endTurn(newTurn({ source: agent, thoughtsApart: PROFILES[agent]?.thoughtsApart, lastCallOnly: PROFILES[agent]?.usage?.from === 'last-call' }), 'end_turn', usage, new TurnOutcome())
    .flatMap((e) => (e.type === 'usage' ? [e.record] : []))[0];

describe('what the limit counts of a recorded turn', () => {
  it('counts what Antigravity read from its cache, which it states beside its input', () => {
    const recorded = answers('antigravity-cli');
    expect(recorded.length).toBeGreaterThan(15);
    for (const { file, usage } of recorded) expect(spentTokens(recordOf('antigravity-cli', usage)), file).toBe(usage.totalTokens);
    const browser = recordOf('antigravity-cli', recorded.find(({ file }) => file === 'browser.jsonl')!.usage);
    expect(browser).toMatchObject({ inputTokens: 35_209, cachedInputTokens: 15_389, outputTokens: 406 });
  });

  it('counts Gemini CLI\'s thoughts, which it leaves out of its output and its total', () => {
    const recorded = answers('gemini-cli');
    expect(recorded.length).toBeGreaterThan(10);
    for (const { file, usage } of recorded) expect(spentTokens(recordOf('gemini-cli', usage)), file).toBe(usage.totalTokens + usage.thoughtTokens!);
    // 27443 in, and 73 said beside 582 thought.
    expect(recordOf('gemini-cli', recorded.find(({ file }) => file === 'allow-all.jsonl')!.usage)).toMatchObject({ inputTokens: 27_443, cachedInputTokens: 10_149, outputTokens: 655 });
  });

  it('takes goose\'s answer for the one call it is of', () => {
    for (const { file, usage } of answers('goose')) {
      const record = recordOf('goose', usage);
      expect(record.aggregate, file).toBeUndefined();
      expect([spentTokens(record), record.contextTokens], file).toEqual([usage.totalTokens, usage.totalTokens]);
    }
  });

  it.each([['copilot-cli', 5], ['grok-build', 5], ['grok-unified', 3]])('leaves what %s states as it is', (agent, more) => {
    const recorded = answers(agent);
    expect(recorded.length).toBeGreaterThan(more);
    for (const { file, usage } of recorded) {
      const { inputTokens, outputTokens, cachedReadTokens, totalTokens } = usage;
      const record = recordOf(agent, usage);
      expect(record, file).toMatchObject({ aggregate: true, inputTokens, outputTokens, cachedInputTokens: cachedReadTokens });
      expect(spentTokens(record), file).toBe(totalTokens);
    }
  });

  it.each<[string, string, AcpTokenUsage, Partial<UsageRecord>]>([
    ['nothing of its cache', 'copilot-cli', { outputTokens: 5, cachedReadTokens: null, cachedWriteTokens: null }, { outputTokens: 5 }],
    ['only what it read from its cache', 'antigravity-cli', { cachedReadTokens: 10 }, { inputTokens: 10, cachedInputTokens: 10 }],
    ['only what it wrote to its cache beside its output', 'antigravity-cli', { outputTokens: 2, cachedWriteTokens: 10 }, { inputTokens: 10, outputTokens: 2 }],
    ['thoughts and no output', 'gemini-cli', { inputTokens: 10, thoughtTokens: 3 }, { inputTokens: 10, outputTokens: 3 }],
    ['no thoughts', 'gemini-cli', { inputTokens: 10, outputTokens: 1 }, { inputTokens: 10, outputTokens: 1 }],
    ['a last call of input alone', 'goose', { inputTokens: 10 }, { inputTokens: 10, contextTokens: 10 }],
    ['a last call of output alone', 'goose', { outputTokens: 4 }, { outputTokens: 4, contextTokens: 4 }],
  ])('keeps what an answer leaves out unknown: %s', (_what, agent, usage, expected) => {
    const { inputTokens, cachedInputTokens, outputTokens, contextTokens } = recordOf(agent, usage);
    expect({ inputTokens, cachedInputTokens, outputTokens, contextTokens }).toEqual(expected);
  });

  it('finds no recorded answer of another agent that states tokens', () => {
    const known = ['antigravity-cli', 'gemini-cli', 'goose', 'copilot-cli', 'grok-build', 'grok-unified'];
    expect(readdirSync(FIXTURES).filter((agent) => !known.includes(agent) && answers(agent).length > 0)).toEqual([]);
  });
});
