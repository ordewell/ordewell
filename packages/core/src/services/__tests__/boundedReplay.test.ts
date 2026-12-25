import { describe, expect, it } from 'vitest';
import { boundedReplay } from '../boundedReplay';

const LIMITS = { maxChars: 1_000, userShare: 0.25, userMessageChars: 50 };
const user = (text: string) => ({ user: true, text: `User: ${text}` });
const planner = (text: string) => ({ user: false, text: `You: ${text}` });

describe('a transcript replayed into one message', () => {
  it('goes whole while it fits', () => {
    expect(boundedReplay([user('goal'), planner('plan')], LIMITS)).toEqual(['User: goal', 'You: plan']);
  });

  it('past the limit keeps the first, the newest, and the user\'s own words between, and says how many it left out', () => {
    const sent = boundedReplay([user('goal'), ...Array.from({ length: 20 }, (_, i) => [user(`rule ${i}`), planner('x'.repeat(300))]).flat(), user('now this')], LIMITS);

    expect(sent.join('\n\n').length).toBeLessThan(1_500);
    expect(sent[0]).toBe('User: goal');
    expect(sent[1]).toMatch(/^\[Ordewell left \d+ earlier messages out here/);
    expect(sent).toContain('User: rule 10');
    expect(sent.at(-1)).toBe('User: now this');
  });

  it('keeps the start of a newest message that is past the limit alone', () => {
    const sent = boundedReplay([user('goal'), planner('y'.repeat(5_000))], LIMITS);

    expect(sent.at(-1)).toMatch(/^You: y{500}/);
    expect(sent.join('').length).toBeLessThan(1_500);
  });
});
