import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateEd25519, toBase64url } from '@ordewell/core';
import { RelayConnection } from '../relayConnection';
import { until } from './testPhone';
import { TestRelay } from './testRelay';

const HOUR = 3_600_000;
/** Enough failed dials that the next wait is the longest one. */
const FAILED = 6;

let relay: TestRelay;
let connection: RelayConnection;
let refused: number;
let closed: number;

beforeEach(async () => {
  refused = 0;
  closed = 0;
  relay = await TestRelay.start();
  const key = generateEd25519();
  connection = new RelayConnection(relay.url, { public: toBase64url(key.publicKey), private: toBase64url(key.privateKey) }, {
    opened: () => undefined,
    frame: () => true,
    closed: () => { closed += 1; },
    word: ({ link }) => { if (link === 'connecting') refused += 1; },
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await connection.stop();
  await relay.stop();
});

async function connectedAfterFailures(): Promise<void> {
  relay.refuseWith = 502;
  connection.start();
  for (let tried = 1; tried <= FAILED; tried += 1) {
    await until(() => refused === tried, 'a refused dial');
    if (tried === FAILED) relay.refuseWith = undefined;
    connection.tryNow();
  }
  await until(() => connection.isOpen && relay.computer !== undefined, 'the connection');
}

const LOSSES: Array<[string, () => void]> = [
  ['the relay sends what is not in the protocol', () => relay.toComputer('hello')],
  ['the connection drops', () => relay.computer?.terminate()],
];

it.each(LOSSES)('dials again soon after a connection that lasted, when %s', async (_how, lose) => {
  await connectedAfterFailures();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3 * HOUR);
  lose();
  await until(() => closed === 1, 'the loss');
  clock.mockRestore();

  await until(() => relay.asked === FAILED + 2, 'the next dial', 2_500);
});

it.each(LOSSES)('goes on waiting long after a connection that did not last, when %s', async (_how, lose) => {
  await connectedAfterFailures();
  lose();
  await until(() => closed === 1, 'the loss');
  await new Promise((resolve) => setTimeout(resolve, 2_000));

  expect(relay.asked).toBe(FAILED + 1);
});
