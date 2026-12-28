import { describe, expect, it } from 'vitest';
import { limitField, limitTokens, parseDelegation, parseLimit } from '../runSettingsText';

/** A subplanner's limit is typed and shown in millions of tokens on every surface, and kept as a plain count (ADR-0055 D19). */

describe('a limit as a surface words it', () => {
  it.each([
    [200_000_000, '200M tokens'], [7_500_000, '7.5M tokens'], [1_000_000, '1M tokens'], [750_000, '0.75M tokens'],
    [123_456_789, '123.456789M tokens'], [1_500_000_000, '1,500M tokens'], [5_000, '5,000 tokens'], [1, '1 token'],
  ])('%d is %s', (tokens, words) => { expect(limitTokens(tokens)).toBe(words); });
});

describe('a limit typed in a field that reads "million tokens"', () => {
  it.each([
    ['200', 200_000_000], ['7.5', 7_500_000], ['0.000001', 1], [' 200 ', 200_000_000], ['7,5', 7_500_000], ['.5', 500_000], ['200M', 200_000_000], ['7.5m', 7_500_000], ['4.35', 4_350_000],
  ])('reads %s as millions', (text, tokens) => { expect(parseLimit(text)).toBe(tokens); });

  it.each([
    ['200000000', 200_000_000], ['200,000,000', 200_000_000], ['3000000', 3_000_000], ['100000', 100_000], ['750,000', 750_000],
  ])('reads %s, a full count, as tokens and never as millions of millions', (text, tokens) => { expect(parseLimit(text)).toBe(tokens); });

  it.each(['', '0', '0.0', '-5', 'many', '1e6', '1.2.3', '1.2345678', '200000000M', '100000.5', '99999999999999999999'])('takes no limit from %j', (text) => {
    expect(parseLimit(text)).toBeNull();
  });

  it('takes none from a comma that could be a decimal or a thousands one', () => { expect(parseLimit('1,500')).toBeNull(); });

  it('shows a saved limit as text that reads back as that very limit', () => {
    expect([200_000_000, 7_500_000, 100].map(limitField)).toEqual(['200', '7.5', '0.0001']);
    for (const tokens of [1, 100, 99_999, 2_999_999, 7_500_000, 100_000_000, 99_999_999_999, 100_000_000_000, 200_000_000_000, Number.MAX_SAFE_INTEGER]) {
      expect(parseLimit(limitField(tokens))).toBe(tokens);
    }
  });
});

describe('a limit on the command line', () => {
  it('keeps a plain number as tokens, for scripts, and takes millions only with an M', () => {
    expect(['200', '200000000', '200M', '200m', '7.5M', 'off'].map((arg) => parseDelegation(arg)?.delegationTokens)).toEqual([200, 200_000_000, 200_000_000, 200_000_000, 7_500_000, 0]);
  });

  it('has a word for no limit, a choice of its own beside any number', () => {
    expect(parseDelegation('no-limit')).toEqual({ delegationUnlimited: true });
  });

  it.each(['0', '1.5', '7,5M', 'M', '0M', '-1M', '200 M', '1.2345678M', '200000000M', '200MM', '200k'])('refuses %j', (arg) => { expect(parseDelegation(arg)).toBeNull(); });
});
