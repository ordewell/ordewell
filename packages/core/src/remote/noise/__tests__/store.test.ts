import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { homeEnv, removeDir, setEnv } from '../../../testEnv';
import { decodeComputerIdentity, decodePairedPhones, fromBase64url, toBase64url } from '../../relay';
import { x25519PublicKey } from '../crypto';
import { E2eStore } from '../store';

let home: string;
let restore: () => void;
const e2eDir = () => join(home, '.ordewell', 'e2e');
const modeOf = (path: string) => statSync(path).mode & 0o777;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ordewell-e2e-'));
  restore = setEnv(homeEnv(home));
});
afterEach(async () => {
  restore();
  await removeDir(home);
});

const phone = (n: number) => ({
  id: toBase64url(new Uint8Array(16).fill(n)),
  name: `Phone ${n}`,
  noise: toBase64url(new Uint8Array(32).fill(n)),
  relay: toBase64url(new Uint8Array(32).fill(0x80 + n)),
  pairedAt: '2026-12-19T10:00:00.000Z',
});

describe('the computer identity', () => {
  it('is made once, under ~/.ordewell/e2e/identity.json, in the format wire.json pins', () => {
    const identity = new E2eStore().identity();
    const text = readFileSync(join(e2eDir(), 'identity.json'), 'utf8');
    const decoded = decodeComputerIdentity(text);
    expect(decoded.ok).toBe(true);
    expect(decoded.ok && decoded.value).toEqual(identity);
    expect(new E2eStore().identity()).toEqual(identity);
  });

  it('holds an X25519 Noise key pair and an Ed25519 relay key pair', () => {
    const identity = new E2eStore().identity();
    const noisePrivate = fromBase64url(identity.noise.private) as Uint8Array;
    expect(toBase64url(x25519PublicKey(noisePrivate))).toBe(identity.noise.public);
    const seed = Buffer.from(fromBase64url(identity.relay.private) as Uint8Array);
    const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
    const publicDer = createPublicKey(key).export({ format: 'der', type: 'spki' });
    expect(toBase64url(publicDer.subarray(12))).toBe(identity.relay.public);
    const signature = sign(null, Buffer.from('room'), key);
    expect(verify(null, Buffer.from('room'), createPublicKey(key), signature)).toBe(true);
  });

  it('is the same for every store on the computer, however many make it at once', () => {
    const stores = Array.from({ length: 5 }, () => new E2eStore());
    const identities = stores.map((store) => store.identity());
    expect(new Set(identities.map((identity) => identity.noise.public)).size).toBe(1);
    expect(readdirSync(e2eDir())).toEqual(['identity.json']);
  });

  it('refuses a damaged identity file rather than replacing the keys', () => {
    new E2eStore().identity();
    writeFileSync(join(e2eDir(), 'identity.json'), '{"v":1}');
    expect(() => new E2eStore().identity()).toThrow(/identity\.json/);
    expect(readFileSync(join(e2eDir(), 'identity.json'), 'utf8')).toBe('{"v":1}');
  });

  it.skipIf(process.platform === 'win32')('is 0600 in a 0700 directory (POSIX modes)', () => {
    new E2eStore().identity();
    expect(modeOf(e2eDir())).toBe(0o700);
    expect(modeOf(join(e2eDir(), 'identity.json'))).toBe(0o600);
  });
});

describe('the paired phones', () => {
  it('are none before a phone pairs', () => {
    expect(new E2eStore().phones()).toEqual([]);
  });

  it('are written to devices.json and read back by any store', () => {
    new E2eStore().addPhone(phone(1));
    new E2eStore().addPhone(phone(2));
    expect(new E2eStore().phones()).toEqual([phone(1), phone(2)]);
    const decoded = decodePairedPhones(readFileSync(join(e2eDir(), 'devices.json'), 'utf8'));
    expect(decoded.ok && decoded.value.phones).toEqual([phone(1), phone(2)]);
  });

  it('are re-read on every call, so a phone removed by another daemon is gone at once', () => {
    const daemon = new E2eStore();
    daemon.addPhone(phone(1));
    expect(daemon.findPhone(fromBase64url(phone(1).noise) as Uint8Array)).toEqual(phone(1));
    expect(new E2eStore().removePhone(phone(1).id)).toBe(true);
    expect(daemon.findPhone(fromBase64url(phone(1).noise) as Uint8Array)).toBeUndefined();
    expect(daemon.phones()).toEqual([]);
  });

  it('replaces a phone that pairs again with the same keys', () => {
    const store = new E2eStore();
    store.addPhone(phone(1));
    store.addPhone({ ...phone(1), id: phone(9).id, name: 'Renamed' });
    expect(store.phones()).toEqual([{ ...phone(1), id: phone(9).id, name: 'Renamed' }]);
  });

  it('refuses a ninth phone', () => {
    const store = new E2eStore();
    for (let n = 1; n <= 8; n++) store.addPhone(phone(n));
    expect(() => store.addPhone(phone(9))).toThrow(/8 phones/);
    expect(store.phones()).toHaveLength(8);
  });

  it('says false when removing a phone that is not there', () => {
    expect(new E2eStore().removePhone(phone(1).id)).toBe(false);
  });

  it('keeps a phone\'s push credential with that phone alone, and forgets it with the phone', () => {
    const store = new E2eStore();
    const [one, two] = ['pc1_YGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3', 'pc1_gGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3'];
    store.addPhone(phone(1));
    store.addPhone(phone(2));
    expect(store.setPush(phone(1).id, one)).toBe(true);
    expect(new E2eStore().phones()).toEqual([{ ...phone(1), push: one }, phone(2)]);
    expect(store.setPush(phone(3).id, one)).toBe(false);
    expect(() => store.setPush(phone(2).id, 'short')).toThrow(/bad-field/);

    // The endpoint refused the first one as the phone handed over the second.
    store.setPush(phone(1).id, two);
    expect(store.dropPush(phone(1).id, one)).toBe(true);
    expect(store.phones()).toEqual([{ ...phone(1), push: two }, phone(2)]);
    expect(store.dropPush(phone(1).id, two)).toBe(true);
    expect(store.dropPush(phone(1).id)).toBe(true);
    expect(store.phones()).toEqual([phone(1), phone(2)]);
    expect(store.dropPush(phone(3).id)).toBe(false);

    store.setPush(phone(1).id, one);
    store.removePhone(phone(1).id);
    store.addPhone({ ...phone(1), id: phone(4).id });
    expect(store.phones()).toEqual([phone(2), { ...phone(1), id: phone(4).id }]);
  });

  it('refuses every phone when devices.json is damaged, rather than reading it as empty', () => {
    const store = new E2eStore();
    store.addPhone(phone(1));
    writeFileSync(join(e2eDir(), 'devices.json'), '{"v":1,"phones":[{"id":"x"}]}');
    expect(() => store.findPhone(fromBase64url(phone(1).noise) as Uint8Array)).toThrow(/devices\.json/);
  });

  it.skipIf(process.platform === 'win32')('is 0600 (POSIX modes)', () => {
    new E2eStore().addPhone(phone(1));
    expect(modeOf(join(e2eDir(), 'devices.json'))).toBe(0o600);
    expect(existsSync(join(e2eDir(), 'identity.json'))).toBe(false);
  });
});
