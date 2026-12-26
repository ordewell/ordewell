import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { E2eStore } from '@ordewell/core';
import { removeDir } from '@ordewell/core/testing';
import { startRelayLink } from '../start';
import { startDaemon } from './linkHarness';
import { TestPhone, until } from './testPhone';
import { TestRelay } from './testRelay';

const files = join(homedir(), '.ordewell', 'e2e');
const settled = (ms = 1_300) => new Promise((resolve) => setTimeout(resolve, ms));

/** A daemon of this computer as `runDaemon` starts one, with `relay` standing in for Ordewell's own. */
async function daemonOn(relay: TestRelay, value?: string) {
  const daemon = await startDaemon();
  const started = startRelayLink(daemon.server, { port: daemon.port, token: daemon.token, tokenFile: 'token' }, (folder) => daemon.pool.isProject(folder), value, relay.url);
  daemon.listen(started.phones);
  return { ...daemon, ...started, end: async () => { started.notices.stop(); await started.stop(); await daemon.close(); } };
}
type Daemon = Awaited<ReturnType<typeof daemonOn>>;

describe('the switch Remote access, on daemons that keep running', () => {
  let relay: TestRelay;
  const running: Daemon[] = [];
  const daemon = async (value?: string) => {
    const one = await daemonOn(relay, value);
    running.push(one);
    return one;
  };
  const pairAt = async ({ phones }: Daemon) => {
    const { uri } = phones.pair();
    // The phone dials what the code names: only ever a relay of this test's.
    expect(decodeURIComponent(uri)).toContain('relay=ws://127.0.0.1:');
    const phone = new TestPhone();
    await phone.pair(uri, 'Mine');
    await until(() => phones.list().phones.length === 1, 'the phone to be listed');
    await phone.connect();
    return phone;
  };

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    relay = await TestRelay.start();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(running.splice(0).map((one) => one.end()));
    await relay.stop();
    await removeDir(files);
  });

  it('asks nothing of the relay and writes nothing until it is turned on, whatever else is asked', async () => {
    const { phones } = await daemon();
    phones.list();
    expect(() => phones.pair()).toThrow('Remote access is off');
    await settled();
    expect(relay.asked).toBe(0);
    expect(existsSync(files)).toBe(false);
  });

  it('pairs a phone once on, cuts it off once off and keeps it listed, and lets it back once on again', async () => {
    const one = await daemon();
    one.phones.turnRemote(true);
    const phone = await pairAt(one);
    expect((await phone.call('GET', '/api/server')).status).toBe(200);

    one.phones.turnRemote(false);
    await until(() => relay.computer === undefined, 'the computer to leave');
    expect(one.phones.list()).toMatchObject({ relay: null, link: 'off', remote: { on: false }, phones: [{ name: 'Mine' }] });
    const asked = relay.asked;
    await settled();
    expect(relay.asked).toBe(asked);

    one.phones.turnRemote(true);
    await until(() => relay.computer !== undefined, 'the computer to be back');
    await phone.connect();
    expect((await phone.call('GET', '/api/server')).status).toBe(200);
  });

  it('leaves when another daemon of the computer turned it off', async () => {
    const [holder, other] = [await daemon(), await daemon()];
    holder.phones.turnRemote(true);
    await pairAt(holder);
    other.phones.turnRemote(false);
    expect(other.phones.list()).toMatchObject({ relay: null, link: 'off' });
    await until(() => relay.computer === undefined, 'the computer to leave');
  });

  it('is still on for a daemon started later', async () => {
    const first = await daemon();
    first.phones.turnRemote(true);
    await pairAt(first);
    await running.shift()!.end();
    await until(() => relay.computer === undefined, 'the first to go');
    const next = await daemon();
    await until(() => relay.computer !== undefined, 'the next to connect');
    expect(next.phones.list()).toMatchObject({ relay: relay.url, remote: { on: true } });
  });

  it('leaves a relay its user named alone: it stays connected, and the switch says what decides', async () => {
    const own = await TestRelay.start();
    try {
      mkdirSync(join(homedir(), '.ordewell'), { recursive: true });
      const envFile = join(homedir(), '.ordewell', '.env');
      writeFileSync(envFile, `ORDEWELL_RELAY_URL=${own.url}\n`);
      const one = await daemon(own.url);
      await pairAt(one);
      expect(one.phones.list()).toMatchObject({ relay: own.url, remote: { on: true, setIn: envFile } });
      for (const on of [true, false]) expect(() => one.phones.turnRemote(on)).toThrow(`ORDEWELL_RELAY_URL is set in ${envFile}`);
      await settled();
      expect(own.computer).toBeDefined();
      expect(relay.asked).toBe(0);
      expect(existsSync(join(files, 'remote-access.json'))).toBe(false);
      writeFileSync(envFile, '');
      expect(one.phones.list().remote).toEqual({ on: true, setIn: 'the environment Ordewell was started in' });
    } finally {
      await running.shift()!.end();
      await own.stop();
      await removeDir(join(homedir(), '.ordewell'));
    }
  });

  it('gives way to a relay named for a daemon started later, while the one on the switch still runs', async () => {
    const own = await TestRelay.start();
    try {
      const old = await daemon();
      old.phones.turnRemote(true);
      old.phones.pair();
      await until(() => relay.computer !== undefined, 'the first to connect');

      const restarted = await daemon(own.url);
      expect(restarted.phones.list()).toMatchObject({ relay: own.url, remote: { on: true, setIn: 'the environment Ordewell was started in' } });
      await pairAt(restarted);
      await until(() => relay.computer === undefined, "the first to leave Ordewell's relay");
      expect(own.computer).toBeDefined();
      expect(old.phones.list()).toMatchObject({ relay: own.url, remote: { on: true, setIn: 'the environment of another Ordewell server' } });
    } finally {
      await Promise.all(running.splice(0).map((one) => one.end()));
      await own.stop();
    }
  });

  it("pairs nobody through Ordewell's relay for a user who named one that cannot be used", async () => {
    const old = await daemon();
    old.phones.turnRemote(true);
    const restarted = await daemon('https://mine.example');
    expect(restarted.phones.list()).toMatchObject({ relay: null, remote: { on: false, setIn: 'the environment Ordewell was started in' } });
    expect(() => restarted.phones.pair()).toThrow('ORDEWELL_RELAY_URL is not a relay');
    expect(() => restarted.phones.turnRemote(false)).toThrow('ORDEWELL_RELAY_URL is set in');
  });

  it.each(['', '{', '{"v":1,"on":"yes"}', '{"v":2,"on":true}', 'null'])('is off for a file that does not plainly say on: %j', async (text) => {
    mkdirSync(files, { recursive: true });
    writeFileSync(join(files, 'remote-access.json'), text);
    const { phones } = await daemon();
    expect(phones.list()).toMatchObject({ relay: null, remote: { on: false } });
    expect(relay.asked).toBe(0);
  });

  it("names Ordewell's own relay when no other is given, and dials it for nobody", () => {
    const store = new E2eStore();
    const daemonless = startRelayLink({} as never, { port: 1, token: 't', tokenFile: 'token' }, () => false, undefined);
    daemonless.phones.turnRemote(true);
    // No phone and no code: the link takes its lease on that address and opens no connection (ADR-0088).
    expect(JSON.parse(readFileSync(join(store.dir, 'link.json'), 'utf8'))).toMatchObject({ relay: 'wss://relay.ordewell.ai', link: 'off' });
    daemonless.notices.stop();
    return daemonless.stop();
  });
});
