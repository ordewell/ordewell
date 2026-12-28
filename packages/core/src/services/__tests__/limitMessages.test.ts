import { describe, expect, it } from 'vitest';
import { CONNECTORS } from '../harness/connectors';
import { limitInReply } from '../harness/limitMessages';
import { classifyRunnerStop, classifyTurnFailure, readUsageLimitReset, withDeclaredLimit } from '../runnerExit';

const NOW = new Date('2026-12-28T12:00:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const failed = (runner: string, message: string) => withDeclaredLimit(runner, { message }, NOW);
const local = (...at: [number, number, number, number?, number?]) => new Date(at[0], at[1] - 1, at[2], at[3] ?? 0, at[4] ?? 0).toISOString();
const later = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

describe('every runner\'s limit messages', () => {
  const runners = Object.entries(CONNECTORS);

  // A new runner lands here first: record what it says at its limit, or write down why nothing is.
  it.each(runners)('%s declares what it says at its usage limit, or why nothing is declared', (_id, { limits }) => {
    const known = limits.messages.filter((m) => m.means === 'usage-limit');
    expect(known.length > 0 || (limits.none ?? '').length > 20).toBe(true);
    for (const m of limits.messages) expect(m.source.length, m.example).toBeGreaterThan(10);
  });

  const messages = runners.flatMap(([id, { limits }]) => limits.messages.map((m) => [id, m.means, m.example] as const));
  it.each(messages)('%s: reads as %s: %j', (id, means, example) => {
    const failure = failed(id, example);
    expect(classifyRunnerStop(failure)).toBe({ 'usage-limit': 'usage-limit', throttle: 'transient', funds: 'stopped', plan: 'stopped' }[means]);
    expect(classifyTurnFailure(failure)).toBe({ 'usage-limit': 'usage-limit', throttle: 'transient', funds: 'funds', plan: 'other' }[means]);
  });
});

describe('the reported misses', () => {
  it('pauses on Gemini CLI\'s daily quota, which names no time', () => {
    const failure = failed('gemini-cli', 'Gemini CLI could not run the turn: You have exhausted your daily quota on this model.');
    expect(classifyRunnerStop(failure)).toBe('usage-limit');
    expect(readUsageLimitReset('gemini-cli', failure, NOW)).toBeNull();
  });

  it('reads the same words on an account\'s runner as on its agent', () => {
    expect(classifyRunnerStop(failed('gemini-cli:work', 'You have exhausted your daily quota on this model.'))).toBe('usage-limit');
  });
});

describe('when a declared limit ends', () => {
  it.each([
    ['gemini-cli', 'You have exhausted your capacity on this model. Your quota will reset after 7h38m7s.', later(7 * HOUR + 38 * MINUTE + 7_000)],
    ['antigravity-cli', 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h6m59s.', later(3 * HOUR + 6 * MINUTE + 59_000)],
    ['copilot-cli', "You've hit your rate limit. Please wait for your limit to reset in 3 hours 49 minutes or switch to auto model to continue.", later(3 * HOUR + 49 * MINUTE)],
    ['copilot-cli', "You've reached your weekly rate limit. Please wait for your limit to reset on January 2, 2027 at 2:15 PM or switch to auto model to continue.", local(2027, 1, 2, 14, 15)],
    ['opencode', 'OpenCode Go usage limit reached (weekly, resets in 1d 21h). To keep going now, turn on Extra Usage.', later(45 * HOUR)],
    ['cline', 'You have reached your weekly Clinepass limit. The limit resets in 7d, please try again later.', later(7 * 24 * HOUR)],
    ['cursor-agent', 'Weekly usage limit reached. It resets in 3 days. Buy credits to keep going now.', later(3 * 24 * HOUR)],
    ['cursor-agent', 'Your team has reached its usage limit Please reach out to an admin to enable on-demand usage, or return on 1/15/2027 when your limit resets.', local(2027, 1, 15)],
    ['pi', 'You have hit your ChatGPT usage limit (plus plan). Try again in ~42 min.', later(42 * MINUTE)],
    ['qwen-code', 'Quota exhausted: Your token-plan 1-week quota has been exhausted. The quota will reset at 12-30 09:25:00 UTC.\nPlease retry after the reset time, or switch to another API key / auth method.', '2026-12-30T09:25:00.000Z'],
    ['qwen-code', 'Quota exhausted: Your quota is exhausted. Reset at 2027-08-01 00:00 UTC.', '2027-08-01T00:00:00.000Z'],
    // Printed before New Year for a day after it.
    ['qwen-code', 'Quota exhausted: Your token-plan 1-week quota has been exhausted. The quota will reset at 01-02 09:25:00 UTC.', '2027-01-02T09:25:00.000Z'],
  ])('%s: %s', (id, message, ends) => {
    expect(readUsageLimitReset(id, failed(id, message), NOW)?.toISOString()).toBe(ends);
  });

  it('reads Claude Code\'s extra usage as the plan\'s limit where it names the reset, and as a balance where it does not', () => {
    const failure = failed('claude-code', "You're out of extra usage · resets 6pm (America/Toronto)");
    expect(classifyRunnerStop(failure)).toBe('usage-limit');
    expect(readUsageLimitReset('claude-code', failure, NOW)?.toISOString()).toBe('2026-12-28T23:00:00.000Z');
    expect(classifyTurnFailure(failed('claude-code', "You're out of extra usage"))).toBe('funds');
  });

  it('takes a date with no year as the nearest one, just before New Year too', () => {
    const after = new Date('2027-01-01T00:00:05Z');
    const failure = withDeclaredLimit('qwen-code', { message: 'Quota exhausted: x. The quota will reset at 12-31 23:59:50 UTC.' }, after);
    expect(readUsageLimitReset('qwen-code', failure, after)?.toISOString()).toBe('2026-12-31T23:59:00.000Z');
  });

  it.each([
    ['copilot-cli', "You've hit your rate limit. Please wait for your limit to reset on Smarch 2, 2027 at 2:15 PM."],
    ['qwen-code', 'Quota exhausted: hour allocated quota exceeded'],
  ])('guesses no time %s did not name: %s', (id, message) => {
    const failure = failed(id, message);
    expect(classifyRunnerStop(failure)).toBe('usage-limit');
    expect(readUsageLimitReset(id, failure, NOW)).toBeNull();
  });

  it('is fixed as the failure is heard, not when it is acted on', () => {
    const failure = failed('gemini-cli', 'You have exhausted your capacity on this model. Your quota will reset after 2h.');
    expect(readUsageLimitReset('gemini-cli', failure, new Date(NOW.getTime() + HOUR))?.toISOString()).toBe(later(2 * HOUR));
  });

  it('retries a limit that ends within moments instead of pausing on it', () => {
    expect(classifyRunnerStop(failed('gemini-cli', 'You have exhausted your capacity on this model. Your quota will reset after 5s.'))).toBe('transient');
    expect(classifyRunnerStop(failed('gemini-cli', 'You have exhausted your capacity on this model. Your quota will reset after 500ms.'))).toBe('transient');
    expect(classifyRunnerStop(failed('copilot-cli', "You've hit your rate limit. Please wait for your limit to reset in under a minute."))).toBe('transient');
  });
});

describe('a limit notice as the last line of a reply', () => {
  const read = (id: string, reply: string) => limitInReply(CONNECTORS[id].limits, reply);

  it.each([
    ['antigravity-cli', '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h6m59s.'],
    ['antigravity-cli', '⚠ You have exhausted your quota on this model.'],
    ['cursor-agent', 'Upgrade your plan to continue'],
    ['cursor-agent', 'Error: RetriableError: [resource_exhausted] Error'],
    ['cursor-agent', 'Weekly usage limit reached. It resets in 3 days. Buy credits to keep going now.'],
    ['cursor-agent', "You've hit your usage limit for Opus"],
    ['cursor-agent', 'Your team has reached its usage limit Please reach out to an admin to enable on-demand usage, or return on 11/15/2026 when your limit resets.'],
    ['copilot-cli', "✗ You've hit your rate limit. Please wait for your limit to reset in 3 hours 49 minutes or switch to auto model to continue. Learn More (https://docs.github.com/copilot/concepts/rate-limits)."],
    ['copilot-cli', "You've run out of your included AI credits for the month. Manage budget: https://github.com/settings/copilot/features"],
  ])('%s: is read from %j', (id, line) => {
    expect(read(id, `Done so far.\n\n${line}\n`)).toBe(line.replace(/^(?:⚠|✗|Error:) /, ''));
  });

  it.each([
    ['antigravity-cli', '⚠ Individual quota reached is the string I now translate.'],
    ['cursor-agent', 'Weekly usage limit reached now shows a banner with a link.'],
    ['cursor-agent', 'Weekly usage limit reached. The banner now says so.'],
    ['cursor-agent', "You've hit your usage limit is the text the new dialog shows."],
    ['copilot-cli', 'You have no quota rows left in the table, so the migration is complete.'],
    ['copilot-cli', "You've hit your rate limit handler with 40 calls and it held."],
  ])('%s: an answer that opens its last line with the words stays an answer: %j', (id, line) => {
    expect(read(id, line)).toBeNull();
  });
});

describe('what is no usage limit', () => {
  it('finds Claude Code\'s limit after output that quotes its other messages', () => {
    const tail = "README: \"You're out of usage credits. Run /usage-credits to keep using\"\nYou've hit your session limit · resets 11pm (Europe/Rome)";
    expect(classifyRunnerStop(failed('claude-code', tail))).toBe('usage-limit');
  });

  it.each([
    'I added a daily quota per user and a test for the usage page.',
    'The quota table is exhausted only when every row is used.',
  ])('leaves a failure that only talks about limits as it was: %j', (message) => {
    for (const id of Object.keys(CONNECTORS)) expect(failed(id, message)).toEqual({ message });
  });

  it('does not read one runner\'s words on another', () => {
    expect(failed('claude-code', 'You have exhausted your daily quota on this model.')).toEqual({ message: 'You have exhausted your daily quota on this model.' });
  });

  it('believes a runner\'s own field over the declared words', () => {
    const failure = { message: 'You have exhausted your daily quota on this model.', usageLimit: false as const };
    expect(withDeclaredLimit('gemini-cli', failure, NOW)).toBe(failure);
  });
});
