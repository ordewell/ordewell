import { describe, expect, it } from 'vitest';
import type { ConversationMessage } from '../../models/Task';
import { boundedReplay } from '../boundedReplay';

const LIMITS = { maxChars: 1_000, userShare: 0.25, userMessageChars: 50 };
const timestamp = '2026-01-01T00:00:00Z';
const user = (content: string): ConversationMessage => ({ role: 'user', content, timestamp });
const planner = (content: string): ConversationMessage => ({ role: 'assistant', content, timestamp });
const size = (sent: readonly ConversationMessage[]) => sent.reduce((n, { content }) => n + content.length, 0);

describe('a transcript replayed into one message', () => {
  it('goes whole while it fits', () => {
    const whole = [user('goal'), planner('plan')];
    expect(boundedReplay(whole, LIMITS)).toBe(whole);
  });

  it('past the limit keeps the first, the newest, and the user\'s own words between, and says how many it left out', () => {
    const sent = boundedReplay([user('goal'), ...Array.from({ length: 20 }, (_, i) => [user(`rule ${i}`), planner('x'.repeat(300))]).flat(), user('now this')], LIMITS);

    expect(size(sent)).toBeLessThan(1_500);
    expect(sent[0]).toEqual(user('goal'));
    expect(sent[1].content).toMatch(/^\[Ordewell left \d+ earlier messages out here/);
    expect(sent).toContainEqual(user('rule 10'));
    expect(sent.at(-1)).toEqual(user('now this'));
  });

  it('keeps the start of a newest message that is past the limit alone', () => {
    const sent = boundedReplay([user('goal'), planner('y'.repeat(5_000))], LIMITS);

    expect(sent.at(-1)!.content).toMatch(/^y{500}/);
    expect(size(sent)).toBeLessThan(1_500);
  });

  it('gives the user\'s share to no wake-up, and never cuts a skill short', () => {
    const wakeUp = (i: number): ConversationMessage => ({ ...user(`task ${i} ended`), kind: 'wake_up' });
    const skill = { ...planner('tdd skill loaded by planner'), kind: 'skill_load', skill: { name: 'tdd', invokedBy: 'planner', source: 'workspace', path: '/skills/tdd/SKILL.md', content: 'z'.repeat(900) } } as ConversationMessage;
    const sent = boundedReplay([user('goal'), user('Never touch the lexer.'), skill, ...Array.from({ length: 100 }, (_, i) => wakeUp(i)), planner('x'.repeat(400))], LIMITS);

    expect(sent).toContainEqual(user('Never touch the lexer.'));
    expect(sent.some((m) => m.kind === 'skill_load')).toBe(false);
  });
});
