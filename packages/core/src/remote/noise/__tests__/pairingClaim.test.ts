import * as fs from 'node:fs';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { homeEnv, removeDir, setEnv } from '../../../testEnv';
import { E2eStore } from '../store';

/**
 * Windows as a pairing file meets it there. A file removed (or renamed away)
 * while something else holds it open stays under its name, its removal
 * pending, until that handle closes, and every open, rename or removal of
 * that name is refused with EPERM meanwhile: `pendingAfterRemoval` such
 * refusals follow each removal. `held` is a file an antivirus or indexer holds
 * for a moment: its removal and rename are refused with `code` the next
 * `times` calls. Only `<id>.json` files in the pairing directory are touched;
 * only while process.platform says win32.
 */
let pendingAfterRemoval = 0;
let held: { code: string; times: number } | undefined;
/** A file system without hard links: every link is refused, as FAT and some network shares do. */
let noHardLinks = false;
const refusing = new Map<string, number>();

const isPairingFile = (p: fs.PathLike): boolean => {
  const name = basename(String(p));
  return basename(dirname(String(p))) === 'pairing' && name.endsWith('.json') && !name.startsWith('.');
};

function errno(code: string, operation: string, target: fs.PathLike): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`${code}: operation not permitted, ${operation} '${String(target)}'`);
  err.code = code;
  return err;
}

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  /** Refuses `operation` on a pairing file whose removal is pending, as Windows does. */
  const pending = (p: fs.PathLike, operation: string): void => {
    if (process.platform !== 'win32' || !isPairingFile(p)) return;
    const left = refusing.get(String(p)) ?? 0;
    if (left <= 0) return;
    refusing.set(String(p), left - 1);
    throw errno('EPERM', operation, p);
  };
  /** Refuses removing `p` while another process holds it. */
  const holding = (p: fs.PathLike, operation: string): void => {
    if (!isPairingFile(p) || !held || held.times <= 0) return;
    held.times--;
    throw errno(held.code, operation, p);
  };
  /** Marks `p`, just removed, as pending removal for the next few looks. */
  const removed = (p: fs.PathLike): void => {
    if (process.platform === 'win32' && isPairingFile(p)) refusing.set(String(p), pendingAfterRemoval);
  };
  const mocked = {
    ...actual,
    linkSync: ((existing: fs.PathLike, target: fs.PathLike) => {
      if (noHardLinks) throw errno('EPERM', 'link', target);
      actual.linkSync(existing, target);
    }) as typeof actual.linkSync,
    readFileSync: ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof p !== 'number') pending(p as fs.PathLike, 'open');
      return (actual.readFileSync as (...args: unknown[]) => unknown)(p, ...rest);
    }) as typeof actual.readFileSync,
    openSync: ((p: fs.PathLike, ...rest: unknown[]) => {
      pending(p, 'open');
      return (actual.openSync as (...args: unknown[]) => number)(p, ...rest);
    }) as typeof actual.openSync,
    unlinkSync: ((p: fs.PathLike) => {
      pending(p, 'unlink');
      holding(p, 'unlink');
      actual.unlinkSync(p);
      removed(p);
    }) as typeof actual.unlinkSync,
    renameSync: ((from: fs.PathLike, to: fs.PathLike) => {
      pending(from, 'rename');
      holding(from, 'rename');
      actual.renameSync(from, to);
      removed(from);
    }) as typeof actual.renameSync,
  };
  return { ...mocked, default: mocked };
});

let home: string;
let restore: () => void;
const realPlatform = process.platform;
const pairingDir = () => join(home, '.ordewell', 'e2e', 'pairing');
const NOW = 1_797_500_000;

function onPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ordewell-claim-'));
  restore = setEnv(homeEnv(home));
});
afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: realPlatform });
  pendingAfterRemoval = 0;
  noHardLinks = false;
  held = undefined;
  refusing.clear();
  restore();
  await removeDir(home);
});

describe('consuming a pending pairing on win32', () => {
  it('is exclusive while the taken file is still pending removal: the second taker gets false, not a crash', () => {
    onPlatform('win32');
    const pairing = new E2eStore().openPairing(NOW);
    pendingAfterRemoval = 3;
    expect(new E2eStore().consumePairing(pairing.id)).toBe(true);
    expect(new E2eStore().consumePairing(pairing.id)).toBe(false);
    expect(readdirSync(pairingDir())).toEqual([]);
  });

  it.each(['EPERM', 'EACCES', 'EBUSY'])('waits out a pairing file held for a moment (%s), then takes it once', (code) => {
    onPlatform('win32');
    const pairing = new E2eStore().openPairing(NOW);
    held = { code, times: 2 };
    expect(new E2eStore().consumePairing(pairing.id)).toBe(true);
    expect(new E2eStore().consumePairing(pairing.id)).toBe(false);
    expect(readdirSync(pairingDir())).toEqual([]);
  });

  it('raises a refusal that never clears rather than call the pairing taken', () => {
    onPlatform('win32');
    const pairing = new E2eStore().openPairing(NOW);
    held = { code: 'EPERM', times: Infinity };
    expect(() => new E2eStore().consumePairing(pairing.id)).toThrow(/EPERM/);
    held = undefined;
    expect(new E2eStore().consumePairing(pairing.id)).toBe(true);
  });
});

describe('consuming a pending pairing off win32', () => {
  it('raises a refused claim at once', () => {
    onPlatform('linux');
    const pairing = new E2eStore().openPairing(NOW);
    held = { code: 'EPERM', times: 1 };
    expect(() => new E2eStore().consumePairing(pairing.id)).toThrow(/EPERM/);
    expect(new E2eStore().consumePairing(pairing.id)).toBe(true);
  });
});

describe('the computer identity on a file system without hard links', () => {
  it('is made once and kept, with no lock or temp file left beside it', () => {
    noHardLinks = true;
    const identity = new E2eStore().identity();
    expect(new E2eStore().identity()).toEqual(identity);
    expect(readdirSync(join(home, '.ordewell', 'e2e'))).toEqual(['identity.json']);
  });
});
