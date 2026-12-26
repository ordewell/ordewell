import { describe, expect, it } from 'vitest';
import { addAttemptUsage, resumedContext, startAttemptUsage, type AttemptUsage } from '../Usage';

const T = '2026-12-25T10:00:00Z';
const attempt = (n: number, context?: number): AttemptUsage => {
  const usage = { ...startAttemptUsage(n, 'cline', T), sessionId: 's' };
  return context === undefined ? usage : addAttemptUsage(usage, { source: 'cline', estimate: { tokens: 10, context } }, T);
};

describe('the context a continue goes on from (ADR-0056 M5)', () => {
  it('is what the session last held, past an attempt that measured nothing', () => {
    expect(resumedContext([attempt(1, 300_000), attempt(2), attempt(3)], 3, 's')).toBe(300_000);
    expect(resumedContext([attempt(1, 300_000)], 2, 'another')).toBeUndefined();
  });

  it('is what the agent said of its context where it says so', () => {
    const said = addAttemptUsage(attempt(1, 20_000), { source: 'kimi-code', contextTokens: 80_000 }, T);
    expect(resumedContext([said], 2, 's')).toBe(80_000);
  });

  it('leaves the meter and the cost line alone', () => {
    const { lastPromptTokens, totals, byModel } = attempt(1, 300_000);
    expect({ lastPromptTokens, totals, byModel }).toEqual({ lastPromptTokens: undefined, totals: { estimatedTokens: 10 }, byModel: [] });
  });
});
