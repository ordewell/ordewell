import { describe, expect, it } from 'vitest';
import { listPriceOf } from '../ListPrice';
import { ModelDetailsStore, trimModelsDev } from '../ModelDetails';

/** In models.dev's own shape, with the prices it stated on 2026-12-28. */
const RAW = {
  anthropic: { models: {
    'claude-sonnet-5': { id: 'claude-sonnet-5', cost: { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 } },
    'claude-haiku-5-5': { id: 'claude-haiku-5-5', cost: { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125, tiers: [{ input: 0.5, output: 2.5, cache_read: 0.05, cache_write: 0.625, tier: { type: 'context', size: 100_000 } }] } },
    'claude-fable-5-2': { id: 'claude-fable-5-2', cost: { input: 8, output: 40, cache_read: 0.2, cache_write: 10 }, experimental: { modes: { fast: { cost: { input: 16, output: 80, cache_read: 0.4, cache_write: 20 } } } } },
  } },
  openai: { models: {
    'gpt-6.2-sol': { id: 'gpt-6.2-sol', cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5, tiers: [{ input: 4, output: 15, cache_read: 0.2, cache_write: 5, tier: { type: 'context', size: 272_000 } }] } },
    'gpt-5.5-pro': { id: 'gpt-5.5-pro', cost: { input: 30, output: 180 } },
  } },
  google: { models: { 'gemini-4-hydrogen': { id: 'gemini-4-hydrogen', cost: { input: 1.5, output: 7.5, cache_read: 0.075 } }, 'gemma-4-31b-it': { id: 'gemma-4-31b-it', cost: { input: 0, output: 0 } } } },
  deepseek: { models: { 'deepseek-v4-pro': { id: 'deepseek-v4-pro', cost: { input: 0.66, output: 1.98, cache_read: 0.022 } } } },
  openrouter: { models: { 'openai/gpt-4.1': { id: 'openai/gpt-4.1', cost: { input: 2, output: 8, cache_read: 0.5 } } } },
  moonshotai: { models: { 'kimi-k3': { id: 'kimi-k3', cost: { input: 3, output: 15, cache_read: 0.3 } } } },
  'alibaba-cn': { models: { thinker: { id: 'thinker', cost: { input: 1, output: 2, reasoning: 6 } } } },
};
const details = new ModelDetailsStore({ snapshot: trimModelsDev(RAW), cacheDir: () => '/nonexistent', env: { ORDEWELL_NO_MODELS_DEV: '1' } });
const at = (source: string, model: string, tokens: Partial<Parameters<typeof listPriceOf>[0]['tokens']>, more: { aggregate?: boolean; baseUrl?: string } = {}) =>
  listPriceOf({ source, model, tokens: { freshInput: 0, cacheRead: 0, output: 0, ...tokens }, ...(more.aggregate ? { aggregate: true } : {}) }, { details, baseUrlOf: () => more.baseUrl ?? '' });

describe('listPriceOf', () => {
  it('comes to what Claude Code itself stated for the same tokens', () => {
    // fixtures/harness/claude-code/stream-tool-rounds.jsonl: its result says 0.049754.
    expect(at('claude-code', 'claude-sonnet-5', { freshInput: 4, cacheRead: 28_030, cacheWrite: 10_595, cacheWriteHour: 10_595, output: 176 })).toBeCloseTo(0.049754, 9);
    expect(at('claude-code', 'claude-sonnet-5[1m]', { output: 1_000_000 })).toBe(10);
  });

  it('prices cached tokens as cached, and gives none where that price is not stated', () => {
    expect(at('codex', 'gpt-6.2-sol', { cacheRead: 200_000 })).toBeCloseTo(0.02);
    expect(at('codex', 'gpt-5.5-pro', { freshInput: 1000, cacheRead: 1 })).toBeUndefined();
    expect(at('codex', 'gpt-5.5-pro', { freshInput: 1000 })).toBeCloseTo(0.03);
  });

  it('prices every token of a long prompt at the long-context price', () => {
    expect(at('codex', 'gpt-6.2-sol', { freshInput: 72_000, cacheRead: 200_000, output: 1000 })).toBeCloseTo(0.144 + 0.02 + 0.01);
    expect(at('codex', 'gpt-6.2-sol', { freshInput: 72_001, cacheRead: 200_000, output: 1000 })).toBeCloseTo(0.288004 + 0.04 + 0.015);
    expect(at('claude-code', 'claude-haiku-5-5', { cacheRead: 100_001 })).toBeCloseTo(0.00500005);
  });

  it('gives none for a sum of calls that may or may not have been long ones', () => {
    expect(at('codex', 'gpt-6.2-sol', { freshInput: 300_000 }, { aggregate: true })).toBeUndefined();
    expect(at('codex', 'gpt-6.2-sol', { freshInput: 100_000 }, { aggregate: true })).toBeCloseTo(0.2);
  });

  it('prices fast mode at its own price, or not at all', () => {
    expect(at('claude-code', 'claude-fable-5-2', { output: 1000, fast: true })).toBeCloseTo(0.08);
    expect(at('claude-code', 'claude-sonnet-5', { output: 1000, fast: true })).toBeUndefined();
  });

  it('finds a model by how its reporter names it', () => {
    expect(at('openai', 'gpt-6.2-sol', { output: 1000 })).toBeCloseTo(0.01);
    expect(at('ordewell', 'kimi:kimi-k3', { output: 1000 })).toBeCloseTo(0.015);
    expect(at('opencode', 'moonshotai/kimi-k3', { output: 1000 })).toBeCloseTo(0.015);
    expect(at('grok-build', 'openai/gpt-4.1', { output: 1000 })).toBeCloseTo(0.008);
    expect(at('antigravity-cli', 'gemini-4-hydrogen-high', { output: 1000 })).toBeCloseTo(0.0075);
    expect(at('copilot-cli', 'gpt-6.2-sol', { output: 1000 })).toBeCloseTo(0.01);
  });

  it('never guesses: an unknown model, a price of nothing, an hourly price, one for thoughts apart, an endpoint of the user\'s own', () => {
    expect(at('codex', 'gpt-99', { output: 1000 })).toBeUndefined();
    expect(at('claude-code', 'gpt-6.2-sol', { output: 1000 })).toBeUndefined();
    expect(at('opencode', 'opencode/some-free', { output: 1000 })).toBeUndefined();
    expect(at('google', 'gemma-4-31b-it', { output: 1000 })).toBeUndefined();
    expect(at('deepseek', 'deepseek-v4-pro', { output: 1000 })).toBeUndefined();
    expect(at('opencode', 'deepseek/deepseek-v4-pro', { output: 1000 })).toBeUndefined();
    expect(at('qwen', 'thinker', { output: 1000 })).toBeUndefined();
    expect(at('google', 'gemini-4-hydrogen', { output: 1000 }, { baseUrl: 'https://proxy.example/v1' })).toBeUndefined();
  });
});
