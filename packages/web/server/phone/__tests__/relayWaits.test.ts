import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LinkLease } from '../linkLease';
import { startComputer, type Computer } from './linkHarness';
import { until } from './testPhone';
import { TestRelay } from './testRelay';

const HOUR = 3_600_000;
const settled = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

let relay: TestRelay;
let computer: Computer;

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  relay = await TestRelay.start();
  computer = await startComputer(relay);
  computer.phones.pair();
  await until(() => relay.told.some(({ type }) => type === 'pairing.open'), 'the computer to connect');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await computer.stopAll();
  await relay.stop();
});

/** Every dial of the computer is refused so from here on. Answers the wait it then sets itself, in milliseconds. */
async function refused(status: number, retryAfter?: string): Promise<number> {
  Object.assign(relay, { refuseWith: status, retryAfter, asked: 0 });
  const timers = vi.spyOn(globalThis, 'setTimeout');
  relay.computer?.terminate();
  await until(() => /refused|wait|resting/.test(computer.phones.list().problem ?? '') && relay.asked > 0, 'the refusal');
  const waits = timers.mock.calls.map(([, ms]) => ms ?? 0);
  timers.mockRestore();
  return Math.max(...waits);
}

it.each([503, 429, 404, 502])('waits as long as a %i asks', async (status) => {
  await refused(status, '2');
  const from = Date.now();
  expect(relay.asked).toBe(1);
  await until(() => relay.asked === 2, 'the next try');
  expect(Date.now() - from).toBeGreaterThanOrEqual(1_900);
});

it('asks again soon after a 503 that names no wait', async () => {
  await refused(503);
  await until(() => relay.asked >= 2, 'the next try', 2_500);
});

it('takes an hour for an hour, spread over the quarter after it', async () => {
  const random = vi.spyOn(Math, 'random').mockReturnValue(0);
  expect(await refused(503, '3600')).toBe(HOUR);
  random.mockReturnValue(1);
  relay.refuseWith = undefined;
  computer.phones.pair();
  await until(() => computer.phones.list().link === 'connected', 'the computer to return');
  expect(await refused(503, '3600')).toBe(HOUR * 1.25);
});

it('waits no longer than that, whatever a relay asks', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(0);
  expect(await refused(503, '999999999999')).toBe(HOUR);
});

// The relay's `day-limit` and `day-full`.
it('waits an hour for a 429 that asks for one', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(0);
  expect(await refused(429, '3600')).toBe(HOUR);
});

it.each(['soon', '-5', '', '1e9'])('takes %j for no wait', async (retryAfter) => {
  expect(await refused(503, retryAfter)).toBeLessThan(60_000);
});

it('says how long the relay asked it to wait', async () => {
  await refused(503, '3600');
  expect(computer.phones.list()).toMatchObject({ link: 'connecting', problem: 'The relay is resting and asked this computer to wait 60 minutes.' });
});

it.each([['3600', '60 minutes'], ['61', '2 minutes'], ['60', 'a minute'], [undefined, 'a minute']])('says how long a 429 makes it wait: %s seconds', async (retryAfter, words) => {
  await refused(429, retryAfter);
  expect(computer.phones.list().problem).toBe(`The relay asked this computer to wait ${words} before it connects again.`);
});

it.each([[429, 'day-limit'], [429, 'day-full'], [503, 'limit-reached']])('says in one sentence that the day is used up: a %i for %s', async (status, reason) => {
  relay.refuseReason = reason;
  Object.assign(relay, { refuseWith: status, retryAfter: '3600', asked: 0 });
  relay.computer?.terminate();
  await until(() => computer.phones.list().problem === "The relay's daily limit is reached, so no phone can connect until 00:00 UTC.", 'the reason');
});

it('tries once at once when a person asks for a new code, and then waits again', async () => {
  await refused(503, '3600');
  computer.phones.pair();
  await until(() => relay.asked === 2, 'the one try', 900);
  await settled(2_500);
  expect(relay.asked).toBe(2);

  relay.refuseWith = undefined;
  computer.phones.pair();
  await until(() => computer.phones.list().link === 'connected', 'the computer to return', 900);
});

it('goes on waiting when the computer wakes too soon, and asks at once when it wakes later', async () => {
  // A phone, not a code: a code would be over by then.
  await computer.pairedPhone();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  await refused(503, '3600');
  const slept = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(slept + HOUR / 2);
  computer.link.look();
  await settled();
  expect(relay.asked).toBe(1);

  clock.mockReturnValue(slept + HOUR + 1_000);
  computer.link.look();
  await until(() => relay.asked === 2, 'the next try', 900);
});

/** Waits armed from now on, longest last. */
function armed(): () => number {
  const timers = vi.spyOn(globalThis, 'setTimeout');
  return () => Math.max(0, ...timers.mock.calls.map(([, ms]) => ms ?? 0));
}

it('waits out one wait, not one more at each wake, after its clock was set back', async () => {
  await computer.pairedPhone();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  await refused(503, '3600');
  const back = Date.now() - 24 * HOUR;
  const clock = vi.spyOn(Date, 'now');
  const wakeAt = (hours: number) => {
    clock.mockReturnValue(back + hours * HOUR);
    computer.link.look();
  };
  wakeAt(0);
  wakeAt(0.5);
  const longest = armed();
  wakeAt(1);
  expect(longest()).toBe(0.75 * HOUR);
  wakeAt(1.8);
  await until(() => relay.asked === 2, 'the next try', 900);
});

it('keeps the wait when the link\'s file could not be written for a moment', async () => {
  await computer.pairedPhone();
  await refused(503, '3600');
  const take = vi.spyOn(LinkLease.prototype, 'take').mockImplementation(() => { throw new Error('locked'); });
  const later = Date.now() + 11_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
  computer.link.look();
  take.mockRestore();
  clock.mockRestore();
  await settled(2_500);
  expect(relay.asked).toBe(1);
  expect(computer.phones.list().problem).toBe('The relay is resting and asked this computer to wait 60 minutes.');
});
