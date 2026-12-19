import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { homeEnv, patient, removeDir, setEnv } from '../../../testEnv';
import { decodePendingPairing } from '../../relay';
import { E2eStore } from '../store';

let home: string;
let restore: () => void;
const pairingDir = () => join(home, '.ordewell', 'e2e', 'pairing');
const NOW = 1_797_500_000;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ordewell-pairing-'));
  restore = setEnv(homeEnv(home));
});
afterEach(async () => {
  restore();
  await removeDir(home);
});

describe('a pending pairing', () => {
  it('is written to pairing/<id>.json, valid five minutes, in the format wire.json pins', () => {
    const pairing = new E2eStore().openPairing(NOW);
    expect(pairing.expires).toBe(NOW + 300);
    const decoded = decodePendingPairing(readFileSync(join(pairingDir(), `${pairing.id}.json`), 'utf8'));
    expect(decoded.ok && decoded.value).toEqual(pairing);
  });

  it('is usable by any daemon until it expires', () => {
    const pairing = new E2eStore().openPairing(NOW);
    expect(new E2eStore().pendingPairing(NOW + 299)).toEqual(pairing);
  });

  it('is refused, and deleted, once expired by the computer\'s own clock', () => {
    new E2eStore().openPairing(NOW);
    expect(new E2eStore().pendingPairing(NOW + 300)).toBeUndefined();
    expect(readdirSync(pairingDir())).toEqual([]);
  });

  it('is refused when it expires further ahead than a pairing lives (the clock went back)', () => {
    new E2eStore().openPairing(NOW);
    expect(new E2eStore().pendingPairing(NOW - 60)).toBeUndefined();
  });

  it('is refused when its file does not decode or names another id', () => {
    const store = new E2eStore();
    const pairing = store.openPairing(NOW);
    const file = join(pairingDir(), `${pairing.id}.json`);
    writeFileSync(file, readFileSync(file, 'utf8').replace(pairing.id, 'AAAAAAAAAAAAAAAAAAAAAA'));
    expect(store.pendingPairing(NOW)).toBeUndefined();
  });

  it('is one at a time: a new pairing replaces the last', () => {
    const store = new E2eStore();
    const first = store.openPairing(NOW);
    const second = store.openPairing(NOW + 10);
    expect(store.pendingPairing(NOW + 10)).toEqual(second);
    expect(readdirSync(pairingDir())).toEqual([`${second.id}.json`]);
    expect(store.consumePairing(first.id)).toBe(false);
  });

  it('is consumed once: the second taker gets false and the file is gone', () => {
    const pairing = new E2eStore().openPairing(NOW);
    expect(new E2eStore().consumePairing(pairing.id)).toBe(true);
    expect(new E2eStore().consumePairing(pairing.id)).toBe(false);
    expect(readdirSync(pairingDir())).toEqual([]);
    expect(new E2eStore().pendingPairing(NOW)).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('is 0600 in a 0700 directory (POSIX modes)', () => {
    const pairing = new E2eStore().openPairing(NOW);
    expect(statSync(pairingDir()).mode & 0o777).toBe(0o700);
    expect(statSync(join(pairingDir(), `${pairing.id}.json`)).mode & 0o777).toBe(0o600);
  });

  it('is won by exactly one of two processes racing to consume it, and both agree on one identity', async () => {
    const pairing = new E2eStore().openPairing(NOW);
    const bundle = join(home, 'store.cjs');
    await build({ entryPoints: [join(__dirname, '../store.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'silent' });
    // Both wait for the same instant, so neither has finished before the other starts.
    const startAt = Date.now() + 750;
    const racer = () => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', `
        const { E2eStore } = require(process.argv[1]);
        const [id, startAt] = [process.argv[2], Number(process.argv[3])];
        while (Date.now() < startAt) { /* spin to the start */ }
        const store = new E2eStore();
        const identity = store.identity().noise.public;
        process.stdout.write(JSON.stringify({ won: store.consumePairing(id), identity }));
      `, bundle, pairing.id, String(startAt)], { env: { ...process.env, ...homeEnv(home) }, stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`racer exited ${code}`))));
    });
    const results = (await Promise.all([racer(), racer()])).map((out) => JSON.parse(out) as { won: boolean; identity: string });
    expect(results.map((result) => result.won).sort()).toEqual([false, true]);
    expect(results[0].identity).toBe(results[1].identity);
    expect(readdirSync(pairingDir())).toEqual([]);
  }, patient(30_000));
});

describe('devices.json across daemons', () => {
  it('never brings back a phone one daemon removed while another wrote the list', async () => {
    const bundle = join(home, 'store.cjs');
    await build({ entryPoints: [join(__dirname, '../store.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'silent' });
    // Each racer pairs a phone of its own and removes it, over and over, both
    // from the same instant. A write made from a list read before the other's
    // Remove would list that removed phone again, and nothing removes it after.
    const startAt = Date.now() + 750;
    const rounds = 500;
    const racer = (who: number) => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', `
        const { E2eStore } = require(process.argv[1]);
        const [who, startAt, rounds] = process.argv.slice(2).map(Number);
        // Bytes unique to this racer, round and field.
        const tag = (length, field, i) => Buffer.concat([Buffer.from([field, who, i >> 8, i & 255]), Buffer.alloc(length - 4, 7)]).toString('base64url');
        while (Date.now() < startAt) { /* spin to the start */ }
        const store = new E2eStore();
        for (let i = 0; i < rounds; i++) {
          const id = tag(16, 0, i);
          store.addPhone({ id, name: 'Racer', noise: tag(32, 1, i), relay: tag(32, 2, i), pairedAt: '2026-12-19T10:00:00.000Z' });
          store.removePhone(id);
        }
      `, bundle, String(who), String(startAt), String(rounds)], { env: { ...process.env, ...homeEnv(home) }, stdio: ['ignore', 'ignore', 'inherit'] });
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`racer exited ${code}`))));
    });
    await Promise.all([racer(1), racer(2)]);
    expect(new E2eStore().phones()).toEqual([]);
  }, patient(60_000));
});
