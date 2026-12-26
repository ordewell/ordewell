import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RelayLink } from '../relayLink';
import { startComputer, type Computer } from './linkHarness';
import { TestPhone, until } from './testPhone';
import { TestRelay } from './testRelay';

const settled = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

let relay: TestRelay;
let computer: Computer;
/** The next daemon of this computer. */
const nextLink = () => new RelayLink({ relay: relay.url, store: computer.store, doors: { } as never, isProject: () => true });
const told = () => relay.told.map((message) => message.type);
const link = () => computer.phones.list().link;

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  relay = await TestRelay.start();
  computer = await startComputer(relay);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await computer.stopAll();
  await relay.stop();
});

describe('a computer nobody reaches from a phone', () => {
  it('does not ask the relay for anything, and still names it', async () => {
    await settled(1_300);
    expect(relay.asked).toBe(0);
    expect(computer.phones.list()).toEqual({ relay: relay.url, link: 'off', remote: { on: true, setIn: 'the environment Ordewell was started in' }, phones: [] });
  });

  it('connects as soon as a code is open, and leaves when it is put away', async () => {
    const { id } = computer.phones.pair();
    await until(() => told().includes('pairing.open'), 'the invite', 900);
    expect(link()).toBe('connected');

    computer.phones.endInvite(id);
    await until(() => relay.computer === undefined, 'the computer to leave', 900);
    expect(told()).toEqual(['allowlist', 'pairing.open', 'pairing.close']);
    expect(link()).toBe('off');
    await settled(1_300);
    expect(relay.asked).toBe(1);
  });

  it('leaves when the code expires', async () => {
    computer.phones.pair();
    await until(() => told().includes('pairing.open'), 'the invite');
    const from = Date.now();
    const clock = vi.spyOn(Date, 'now');
    // In steps, since a clock that jumps is a computer that slept.
    for (let at = 10; at <= 310; at += 10) {
      clock.mockReturnValue(from + at * 1000);
      computer.link.look();
    }
    await until(() => relay.computer === undefined, 'the computer to leave');
    expect(told().at(-1)).toBe('pairing.close');
  });

  it('connects for a code another daemon of this computer made', async () => {
    computer.store.openPairing(Math.floor(Date.now() / 1000));
    await until(() => told().includes('pairing.open'), 'the invite');
  });
});

describe('a computer with a phone', () => {
  it('stays connected with no code open, and connects again after a restart without pairing', async () => {
    const phone = await computer.pairedPhone();
    await settled(1_300);
    expect(relay.asked - relay.phones.size).toBeGreaterThan(0);
    expect(relay.computer).toBeDefined();
    expect((await phone.call('GET', '/api/server')).status).toBe(200);
    await computer.link.stop();
    await until(() => relay.computer === undefined, 'the daemon to go');

    const next = nextLink();
    next.start();
    await until(() => relay.computer !== undefined, 'the next daemon to connect', 900);
    await until(() => told().at(-1) === 'allowlist', 'its list');
    expect(relay.told.at(-1)).toEqual({ type: 'allowlist', phones: [phone.key] });
    await next.stop();
  });

  it('leaves once the last phone is removed, and tells the relay first, so that phone hears it', async () => {
    const [first, last] = [await computer.pairedPhone('First'), await computer.pairedPhone('Last')];
    const idOf = (name: string) => computer.store.phones().find((phone) => phone.name === name)?.id ?? '';
    computer.phones.remove(idOf('First'));
    await until(() => first.socket?.closed === 4003, 'the first to be told');
    await settled(1_300);
    expect(relay.computer).toBeDefined();

    computer.phones.remove(idOf('Last'));
    await until(() => last.socket?.closed === 4003, 'the last to be told');
    await until(() => relay.computer === undefined, 'the computer to leave');
    expect(link()).toBe('off');
    await expect(last.connect()).rejects.toThrow('refused with 403');
  });

  it('still tells a relay that was away when the last phone was removed, then leaves', async () => {
    await computer.pairedPhone();
    relay.refuseWith = 500;
    relay.computer?.terminate();
    await until(() => link() === 'connecting', 'the link to be lost');
    computer.phones.remove(computer.store.phones()[0].id);
    relay.told.length = 0;
    relay.refuseWith = undefined;
    await until(() => relay.told.length > 0, 'the relay to be told');
    expect(relay.told).toEqual([{ type: 'allowlist', phones: [] }]);
    await until(() => relay.computer === undefined, 'the computer to leave');
  });

  it('tells the relay after a restart, when the last phone was removed while it was away', async () => {
    await computer.pairedPhone();
    relay.refuseWith = 500;
    relay.computer?.terminate();
    await until(() => link() === 'connecting', 'the link to be lost');
    computer.phones.remove(computer.store.phones()[0].id);
    await computer.link.stop();
    relay.told.length = 0;
    relay.refuseWith = undefined;

    const next = nextLink();
    next.start();
    await until(() => relay.told.length > 0, 'the relay to be told');
    expect(relay.told).toEqual([{ type: 'allowlist', phones: [] }]);
    await until(() => relay.computer === undefined, 'the computer to leave');
    await next.stop();
  });

  it('does not leave before the relay took in that the last phone was removed', async () => {
    await computer.pairedPhone();
    // A network that went away without a word: what is sent goes nowhere, and nothing answers.
    relay.computer?.pause();
    computer.phones.remove(computer.store.phones()[0].id);
    await settled(1_300);
    expect(link()).toBe('connected');

    relay.told.length = 0;
    relay.computer?.terminate();
    await until(() => told().includes('allowlist'), 'the relay to be told again');
    expect(relay.told.at(-1)).toEqual({ type: 'allowlist', phones: [] });
    await until(() => link() === 'off', 'the computer to leave');
  });

  it('goes on saying it holds the link after its clock was set back', async () => {
    await computer.pairedPhone();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 86_400_000 });
    computer.link.look();
    expect(link()).toBe('connected');
  });

  it('stays while the list cannot be read', async () => {
    await computer.pairedPhone();
    writeFileSync(join(computer.store.dir, 'devices.json'), '{ damaged');
    await settled(1_300);
    expect(relay.computer).toBeDefined();
  });

  it('is reached by its phone while an invite cannot be judged', async () => {
    const phone = await computer.pairedPhone();
    await computer.link.stop();
    await until(() => relay.computer === undefined, 'the daemon to go');
    computer.store.openPairing(Math.floor(Date.now() / 1000));
    vi.spyOn(computer.store, 'pendingPairing').mockImplementation(() => { throw new Error('locked'); });
    const next = nextLink();
    next.start();
    await until(() => relay.told.filter(({ type }) => type === 'allowlist').length === 2, 'the next daemon to connect', 3_000);
    await phone.greet();
    await next.stop();
  });

  it('pairs again after it left', async () => {
    await computer.pairedPhone();
    computer.phones.remove(computer.store.phones()[0].id);
    await until(() => relay.computer === undefined, 'the computer to leave');
    const phone = new TestPhone();
    const { uri } = computer.phones.pair();
    await until(() => relay.told.filter(({ type }) => type === 'pairing.open').length === 2, 'the invite');
    await phone.pair(uri, 'Again');
    await until(() => computer.store.phones().length === 1, 'the phone');
    await phone.connect();
    expect((await phone.call('GET', '/api/server')).status).toBe(200);
  });
});
