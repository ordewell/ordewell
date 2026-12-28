import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { patient, removeDir } from '@ordewell/core/testing';
import { LastSeen } from '../lastSeen';
import { NoticeMemory, type Kept } from '../noticeMemory';
import { NoticeTroubles } from '../noticeTroubles';

/** How many entries each process leaves in a file: enough that the two write at the same time many times over. */
const ROUNDS = 150;

let built: string;
let dir: string;

beforeAll(async () => {
  built = mkdtempSync(join(tmpdir(), 'ordewell-notes-built-'));
  await build({
    stdin: { contents: "export * from './noticeMemory'; export * from './noticeTroubles'; export * from './lastSeen'; export * from './phoneNotices';", resolveDir: join(__dirname, '..'), loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', outfile: join(built, 'notes.cjs'), logLevel: 'silent',
  });
  return () => removeDir(built);
}, patient(30_000));
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ordewell-notes-')); });
afterEach(() => removeDir(dir));

/** Runs `body` once a round in two processes at once, as two daemons of one computer. It sees `notes`, `dir`, `who`, `i` and what `first` made. */
async function twoDaemons(body: string, first = ''): Promise<void> {
  const script = `
    const { existsSync, writeFileSync } = require('node:fs');
    const { join } = require('node:path');
    const [bundle, dir, who, rounds] = process.argv.slice(1);
    const notes = require(bundle);
    ${first}
    writeFileSync(join(dir, 'ready-' + who), '');
    const late = Date.now() + 10000;
    while (!existsSync(join(dir, 'ready-' + (1 - who))) && Date.now() < late) { /* spin until the other is here */ }
    for (let i = 0; i < Number(rounds); i += 1) { ${body} }
  `;
  await Promise.all([0, 1].map((who) => new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script, join(built, 'notes.cjs'), dir, String(who), String(ROUNDS)], { stdio: ['ignore', 'ignore', 'inherit'] });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`a daemon exited ${code}`))));
  })));
}

const written = [0, 1].flatMap((who) => Array.from({ length: ROUNDS }, (_, i) => `kept-${who}-${i}`)).sort();
const inFile = (name: string, under: 'sessions' | 'phones'): string[] => Object.keys((JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, object>)[under] ?? {}).sort();

describe('the notes two daemons of one computer share', () => {
  it('keeps what each wrote of when a session rang, and forgets what each forgot', async () => {
    await twoDaemons(`
      const memory = new notes.NoticeMemory(dir);
      const rang = { workspace: 'w', phones: { phone: { at: Date.now(), ids: ['wait'] } } };
      memory.keep('kept-' + who + '-' + i, rang);
      memory.keep('gone-' + who + '-' + i, rang);
      memory.keep('gone-' + who + '-' + i, undefined);
    `);

    expect(inFile('rang.json', 'sessions')).toEqual(written);
  }, patient(60_000));

  it('keeps what each wrote of the phones that were not told, and forgets what each forgot', async () => {
    await twoDaemons(`
      const troubles = new notes.NoticeTroubles(dir);
      troubles.missed('kept-' + who + '-' + i);
      troubles.note('told-' + who + '-' + i, 'apple', 1000);
      troubles.over('told-' + who + '-' + i);
      troubles.note('off-' + who + '-' + i, 'apple', 1000);
      troubles.clear('off-' + who + '-' + i);
    `);

    expect(inFile('notices.json', 'phones')).toEqual(written);
  }, patient(60_000));

  it('keeps when each last saw its phone', async () => {
    await twoDaemons(`
      const paired = [0, 1].flatMap((one) => Array.from({ length: Number(rounds) }, (_, n) => 'kept-' + one + '-' + n));
      new notes.LastSeen(dir).note(['kept-' + who + '-' + i], paired, Date.now());
    `);

    expect(inFile('seen.json', 'phones')).toEqual(written);
  }, patient(60_000));
});

/** A daemon's notices, to which every session is held by one, so that none is taken for left behind. */
const NOTICES = `const daemon = new notes.PhoneNotices({ phones: { hasRelay: () => false, lastActive: () => undefined }, store: { dir, phones: () => [] }, holder: () => 1 });`;
/** Phone `kept-<who>-<i>` has just been told of session `s`. */
const RANG = `daemon.rang('kept-' + who + '-' + i, { sessionId: 's', ids: ['wait'] });`;

const seed = (phones: Kept['phones']): void => new NoticeMemory(dir).keep('s', { workspace: 'w', phones });
const phonesOfSession = (): Kept['phones'] => new NoticeMemory(dir).of('s')?.phones ?? {};

describe('the phones of one session, in two daemons of one computer', () => {
  it('each keeps the other\'s when it rang for a session neither has open', async () => {
    seed({ before: { at: Date.now(), ids: ['wait'] } });

    await twoDaemons(RANG, NOTICES);

    expect(Object.keys(phonesOfSession()).sort()).toEqual(['before', ...written]);
  }, patient(60_000));

  it('each keeps the other\'s when it rang for a session both have open', async () => {
    await twoDaemons(RANG, `${NOTICES}
      daemon.opened('s', 'w', { currentGoal: 'goal', escalations: () => [], plannerAtWork: false, supervisorActs: false, waitsForPerson: false });
    `);

    expect(Object.keys(phonesOfSession()).sort()).toEqual(written);
  }, patient(60_000));

  it('each keeps the other\'s marks of what it took on to tell', async () => {
    const owed = { ids: ['wait'], words: { kind: 'needs-you' as const, title: 'title', body: 'body' } };
    seed(Object.fromEntries(written.map((phone) => [phone, { at: Date.now(), ids: [], owed }])));

    await twoDaemons(`daemon.take('kept-' + who + '-' + i, 's', Date.now());`, NOTICES);

    expect(Object.entries(phonesOfSession()).filter(([, told]) => told.owed?.taken === undefined)).toEqual([]);
  }, patient(60_000));
});

/** Every writer of the three files, once. */
function writeAll(): void {
  new NoticeMemory(dir).keep('session', { workspace: 'w', phones: { phone: { at: Date.now(), ids: ['wait'] } } });
  new NoticeTroubles(dir).note('phone', 'apple', 1000);
  new LastSeen(dir).note(['phone'], ['phone'], Date.now());
}
const LOCKS = ['rang.json.lock', 'notices.json.lock', 'seen.json.lock'];
const allWritten = () => [inFile('rang.json', 'sessions'), inFile('notices.json', 'phones'), inFile('seen.json', 'phones')];

describe('a lock on one of those files', () => {
  it('is taken over from a daemon that died holding it', () => {
    for (const lock of LOCKS) {
      writeFileSync(join(dir, lock), 'a daemon that is gone');
      utimesSync(join(dir, lock), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    }

    writeAll();

    expect(allWritten()).toEqual([['session'], ['phone'], ['phone']]);
    expect(LOCKS.filter((lock) => existsSync(join(dir, lock)))).toEqual([]);
  });

  it('dated in the future holds up no note', () => {
    for (const lock of LOCKS) {
      writeFileSync(join(dir, lock), 'a daemon that is gone');
      utimesSync(join(dir, lock), new Date(Date.now() + 3_600_000), new Date(Date.now() + 3_600_000));
    }
    const began = Date.now();

    writeAll();

    // Waiting one such lock out takes ten seconds, and there are three.
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(allWritten()).toEqual([['session'], ['phone'], ['phone']]);
  }, patient(60_000));

  it('that cannot be had stops no note from being written', () => {
    for (const lock of LOCKS) mkdirSync(join(dir, lock));

    writeAll();

    expect(allWritten()).toEqual([['session'], ['phone'], ['phone']]);
  });
});
