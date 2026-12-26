import { describe, expect, it } from 'vitest';
import { lastSeenWords, remoteAccessWords } from '../phoneWords';

const NOW = Date.parse('2026-12-23T12:00:00.000Z');
const seen = (ago: number) => lastSeenWords({ lastSeen: new Date(NOW - ago).toISOString() }, NOW);
const [MINUTE, HOUR, DAY] = [60_000, 3_600_000, 86_400_000];

describe('lastSeenWords', () => {
  it.each([
    [0, 'Last seen just now'],
    // The daemon writes it down once a minute, so a phone connected now may read as one minute old.
    [90_000, 'Last seen just now'],
    [5 * MINUTE, 'Last seen 5 minutes ago'],
    [HOUR, 'Last seen 1 hour ago'],
    [23 * HOUR, 'Last seen 23 hours ago'],
    [DAY, 'Last seen 1 day ago'],
    [40 * DAY, 'Last seen 40 days ago'],
    // Another machine's clock may be ahead of this one.
    [-HOUR, 'Last seen just now'],
  ])('%i ms ago', (ago, words) => expect(seen(ago)).toBe(words));

  it('says so of a phone that never came back after pairing', () => {
    expect(lastSeenWords({}, NOW)).toBe('Not seen since it was paired');
    expect(lastSeenWords({ lastSeen: 'nonsense' }, NOW)).toBe('Not seen since it was paired');
  });
});

describe('remoteAccessWords', () => {
  const does = "Phones connect through Ordewell's relay, end-to-end encrypted: the relay cannot read what passes.";
  it.each([
    ['off', { relay: null, remote: { on: false } }, does],
    ['on', { relay: 'wss://relay.ordewell.ai', remote: { on: true } }, does],
    ['a relay of their own', { relay: 'wss://mine.example', remote: { on: true, setIn: '/home/me/.ordewell/.env' } }, 'Phones connect through wss://mine.example, set by ORDEWELL_RELAY_URL in /home/me/.ordewell/.env.'],
    ['an address that is none', { relay: null, remote: { on: false, setIn: '/home/me/.ordewell/.env' } }, 'ORDEWELL_RELAY_URL is set in /home/me/.ordewell/.env.'],
  ])('%s', (_what, state, words) => expect(remoteAccessWords(state)).toBe(words));
});
