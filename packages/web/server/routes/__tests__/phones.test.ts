import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { E2eStore, bearerHeaderValue, decodePairingUri, generateEd25519, generateX25519, machineHeaders, thisMachine, toBase64url, type PairedPhone } from '@ordewell/core';
import { removeDir } from '@ordewell/core/testing';
import { createApp } from '../../app';
import { Phones } from '../../phone/phones';
import { LinkLease } from '../../phone/linkLease';
import type { OrchestratorPool } from '../../pool/orchestratorPool';

const TOKEN = 'the-daemons-token';
const RELAY = 'wss://relay.example';
const now = () => Math.floor(Date.now() / 1000);

function phone(name: string): PairedPhone {
  return {
    id: toBase64url(generateX25519().publicKey.subarray(0, 16)), name, pairedAt: '2026-12-23T10:00:00.000Z',
    noise: toBase64url(generateX25519().publicKey), relay: toBase64url(generateEd25519().publicKey),
  };
}

describe('the phones API', () => {
  let dir: string;
  let store: E2eStore;
  beforeEach(() => {
    dir = join(mkdtempSync(join(tmpdir(), 'ordewell-phones-')), 'e2e');
    store = new E2eStore(dir);
  });
  afterEach(() => removeDir(join(dir, '..')));

  function api(relay: string | undefined, changed = vi.fn()) {
    const app = createApp({} as OrchestratorPool, { port: 4711, token: TOKEN, tokenFile: 'token' }, undefined, undefined, undefined, new Phones({ relay, store, changed }));
    const call = async (method: string, path: string, token = TOKEN, body?: unknown) => {
      const res = await app.fetch(new Request(`http://127.0.0.1:4711${path}`, {
        method, headers: { authorization: bearerHeaderValue(token) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };
    const turn = (on: unknown) => call('PUT', '/api/phones/remote', TOKEN, { on });
    return { call, changed, turn };
  }

  it('turns remote access on and off, for every daemon of the computer and the next ones, and keeps the phones listed', async () => {
    store.addPhone(phone('Mine'));
    const [one, other] = [api(undefined), api(undefined)];
    expect((await one.call('GET', '/api/phones')).body).toMatchObject({ relay: null, remote: { on: false } });

    const on = await one.turn(true);
    expect(on.status).toBe(200);
    // Written out: this is the address a phone's app is built with, and nothing here dials it.
    expect(on.body).toMatchObject({ relay: 'wss://relay.ordewell.ai', link: 'off', remote: { on: true }, phones: [{ name: 'Mine' }] });
    expect(one.changed).toHaveBeenCalledTimes(1);
    expect((await other.call('GET', '/api/phones')).body).toMatchObject({ relay: 'wss://relay.ordewell.ai', remote: { on: true } });
    expect((await other.call('POST', '/api/phones/pair')).status).toBe(200);

    expect((await other.turn(false)).body).toMatchObject({ relay: null, remote: { on: false }, phones: [{ name: 'Mine' }] });
    expect((await one.call('GET', '/api/phones')).body).toMatchObject({ relay: null, remote: { on: false } });
    expect((await one.call('POST', '/api/phones/pair')).status).toBe(409);
    expect(store.pendingPairing(now())).toBeUndefined();
  });

  it('is turned by no window on another machine, and by one here', async () => {
    const phones = new Phones({ relay: undefined, store });
    const app = createApp({} as OrchestratorPool, { port: 4711, token: TOKEN, tokenFile: 'token' }, undefined, undefined, undefined, phones);
    const from = (machine: { id: string; name: string }, on: boolean) => app.fetch(new Request('http://127.0.0.1:4711/api/phones/remote', {
      method: 'PUT', headers: { authorization: bearerHeaderValue(TOKEN), ...machineHeaders(machine) }, body: JSON.stringify({ on }),
    }));
    const elsewhere = { id: 'some-other-laptop', name: 'Laptop' };

    const refused = await from(elsewhere, true);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: 'Remote access is turned on or off on the computer itself, not from another machine. Run `ordewell pair on` or `ordewell pair off` there.', code: 'refused' });
    expect(phones.list().remote).toEqual({ on: false });

    expect((await from(thisMachine(), true)).status).toBe(200);
    expect((await from(elsewhere, false)).status).toBe(403);
    expect(phones.list().remote).toEqual({ on: true });
  });

  it('says no relay is set and pairs nothing, touching no file', async () => {
    const { call } = api(undefined);

    expect(await call('GET', '/api/phones')).toEqual({ status: 200, body: { relay: null, link: 'off', remote: { on: false }, phones: [] } });
    const refused = await call('POST', '/api/phones/pair');
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('relay_not_set');
    expect(existsSync(dir)).toBe(false);
  });

  it('says why a relay that is not a usable address cannot be used', async () => {
    const { call } = api('http://relay.example');

    expect((await call('GET', '/api/phones')).body).toMatchObject({ relay: null, link: 'off', problem: expect.stringMatching(/ORDEWELL_RELAY_URL/) });
    expect((await call('POST', '/api/phones/pair')).body).toMatchObject({ code: 'relay_not_set', error: expect.stringMatching(/ORDEWELL_RELAY_URL/) });
  });

  it('answers an invite a phone can read, good for five minutes, and replaces it with the next', async () => {
    const { call, changed } = api(RELAY);

    const first = await call('POST', '/api/phones/pair');
    expect(first.status).toBe(200);
    const invite = decodePairingUri(first.body.uri as string, now());
    if (!invite.ok) throw new Error(invite.error);
    expect(invite.value).toMatchObject({ relay: RELAY, room: store.identity().relay.public, noise: store.identity().noise.public, expires: first.body.expires });
    expect(invite.value.expires - now()).toBeGreaterThan(290);
    expect(invite.value.expires - now()).toBeLessThanOrEqual(300);
    expect(changed).toHaveBeenCalledTimes(1);

    const second = await call('POST', '/api/phones/pair');
    expect(second.body.uri).not.toBe(first.body.uri);
    expect(store.pendingPairing(now())?.id).not.toBe(invite.value.pairing);
  });

  it('ends the invite it is told to, at once, and never a newer one', async () => {
    const { call, changed } = api(RELAY);
    const first = (await call('POST', '/api/phones/pair')).body;
    const second = (await call('POST', '/api/phones/pair')).body;
    changed.mockClear();

    expect(await call('DELETE', `/api/phones/pair/${first.id}`)).toEqual({ status: 200, body: { ended: false } });
    expect(store.pendingPairing(now())?.id).toBe(second.id);
    expect(await call('DELETE', `/api/phones/pair/${second.id}`)).toEqual({ status: 200, body: { ended: true } });
    expect(store.pendingPairing(now())).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('takes nothing but an invite\'s id for one', async () => {
    const { call } = api(RELAY);
    store.addPhone(phone('Mine'));
    for (const id of ['..%2Fdevices', '..%5Cdevices', 'devices', 'A'.repeat(23)]) {
      expect(await call('DELETE', `/api/phones/pair/${id}`)).toEqual({ status: 200, body: { ended: false } });
    }
    expect(store.phones()).toHaveLength(1);
  });

  it.each([
    ['studio', 'studio'],
    ["Ada's Mac\u202e \u00e8\n", "Ada's Mac \u00e8"],
    ['\u{1f4bb}'.repeat(20), '\u{1f4bb}'.repeat(16)],
    ['\u0007', undefined],
  ])('names the computer in the code, within what a name may be: %j', (host, name) => {
    const { uri } = new Phones({ relay: RELAY, store, computer: () => host }).pair();
    const invite = decodePairingUri(uri, now());
    expect(invite.ok && invite.value.name).toBe(name);
  });

  it('lists phones without their keys, and removes one', async () => {
    const { call, changed } = api(RELAY);
    const [mine, old] = [phone('Mine'), phone('Old')];
    store.addPhone(mine);
    store.addPhone(old);

    const list = await call('GET', '/api/phones');
    expect(list.body.phones).toEqual([
      { id: mine.id, name: 'Mine', pairedAt: mine.pairedAt },
      { id: old.id, name: 'Old', pairedAt: old.pairedAt },
    ]);

    expect((await call('DELETE', `/api/phones/${old.id}`)).body).toEqual({ ok: true });
    expect(store.phones().map((p) => p.name)).toEqual(['Mine']);
    expect(changed).toHaveBeenCalledTimes(1);
    const again = await call('DELETE', `/api/phones/${old.id}`);
    expect(again).toMatchObject({ status: 404, body: { code: 'phone_not_found' } });
  });

  it('removes a phone with no relay set, so an old one can still be locked out', async () => {
    store.addPhone(phone('Old'));
    const { call } = api(undefined);
    expect((await call('DELETE', `/api/phones/${store.phones()[0].id}`)).status).toBe(200);
    expect(store.phones()).toEqual([]);
  });

  it('invites through the relay of the daemon that holds the link, and says how that link stands', async () => {
    const holder = new LinkLease(dir, 'wss://holder.example');
    expect(holder.take()).toBe(true);
    holder.say({ link: 'connecting', problem: 'The relay did not answer.' });

    const { call } = api(RELAY);
    expect((await call('GET', '/api/phones')).body).toMatchObject({ relay: 'wss://holder.example', link: 'connecting', problem: 'The relay did not answer.' });
    const { body } = await call('POST', '/api/phones/pair');
    expect(body).toMatchObject({ link: 'connecting', problem: 'The relay did not answer.' });
    expect(decodePairingUri(body.uri as string, now())).toMatchObject({ ok: true, value: { relay: 'wss://holder.example' } });
  });

  it('answers a damaged list as a fault, never as no phones', async () => {
    store.addPhone(phone('Mine'));
    writeFileSync(join(dir, 'devices.json'), '{');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await api(RELAY).call('GET', '/api/phones')).status).toBe(500);
  });

  it('is behind the daemon token like every route', async () => {
    expect((await api(RELAY).call('POST', '/api/phones/pair', 'another')).status).toBe(401);
    expect(existsSync(dir)).toBe(false);
    expect(homedir()).not.toBe(dir);
  });
});
