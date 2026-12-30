import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { withFileLock } from '../fileLock';

/**
 * How the lock file misbehaves, as Windows makes it: an exclusive open, or a
 * removal, refused with `code` for the next `times` calls (Infinity: always);
 * a refused removal first runs `meanwhile`, what another process does then.
 * `beforeOpen` runs before each exclusive open of the lock, once `opens` counts
 * it. Reset after each test.
 */
let refuse: { open?: { code: string; times: number }; unlink?: { code: string; times: number; meanwhile?: () => void }; write?: string } = {};
let beforeOpen: (() => void) | undefined;
let opens = 0;
let unlinks = 0;

function errno(code: string, operation: string, target: fs.PathLike): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`${code}: operation not permitted, ${operation} '${String(target)}'`);
  err.code = code;
  return err;
}

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const isLock = (p: fs.PathLike): boolean => String(p).endsWith('.lock');
  return {
    ...actual,
    openSync: ((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      if (isLock(p)) {
        opens++;
        beforeOpen?.();
        if (refuse.open && refuse.open.times > 0) {
          refuse.open.times--;
          throw errno(refuse.open.code, 'open', p);
        }
      }
      return actual.openSync(p, flags, mode);
    }) as typeof actual.openSync,
    writeSync: ((fd: number, ...rest: unknown[]) => {
      if (refuse.write) throw errno(refuse.write, 'write', `fd ${fd}`);
      return (actual.writeSync as (...args: unknown[]) => number)(fd, ...rest);
    }) as typeof actual.writeSync,
    unlinkSync: ((p: fs.PathLike) => {
      if (isLock(p)) {
        unlinks++;
        if (refuse.unlink && refuse.unlink.times > 0) {
          refuse.unlink.times--;
          refuse.unlink.meanwhile?.();
          throw errno(refuse.unlink.code, 'unlink', p);
        }
      }
      return actual.unlinkSync(p);
    }) as typeof actual.unlinkSync,
  };
});

const realPlatform = process.platform;
function onPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform });
}

describe('withFileLock — Windows refusing a lock whose removal is still pending', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-file-lock-'));
    file = path.join(dir, 'devices.json');
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform });
    vi.restoreAllMocks();
    refuse = {};
    beforeOpen = undefined;
    opens = 0;
    unlinks = 0;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each(['EPERM', 'EACCES', 'EBUSY'])('waits out a lock open refused with %s on win32, then takes the lock once', (code) => {
    onPlatform('win32');
    refuse = { open: { code, times: 3 } };
    let swaps = 0;

    const result = withFileLock(file, () => {
      swaps++;
      expect(fs.existsSync(`${file}.lock`)).toBe(true);
      return 'swapped';
    }, 'save the devices');

    expect(result).toBe('swapped');
    expect(swaps).toBe(1);
    expect(opens).toBe(4);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('raises the original refusal when it lasts past the wait bound on win32', () => {
    onPlatform('win32');
    refuse = { open: { code: 'EPERM', times: Infinity } };
    // Each look at the clock is a second later, so the ten-second bound runs
    // out after a handful of polls rather than ten real seconds.
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1_000));
    let swaps = 0;

    let raised: unknown;
    try {
      withFileLock(file, () => { swaps++; }, 'save the devices');
    } catch (err) {
      raised = err;
    }

    expect((raised as NodeJS.ErrnoException).code).toBe('EPERM');
    expect((raised as Error).message).toMatch(/^EPERM: operation not permitted, open/);
    expect(swaps).toBe(0);
    expect(opens).toBeGreaterThan(1);
    expect(opens).toBeLessThan(20);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it.each(['linux', 'darwin'] as const)('raises a refused lock open at once on %s', (platform) => {
    onPlatform(platform);
    refuse = { open: { code: 'EPERM', times: Infinity } };

    expect(() => withFileLock(file, () => 'swapped', 'save the devices')).toThrow(/^EPERM/);
    expect(opens).toBe(1);
  });

  it('retries a lock removal refused for a moment on win32, leaving no lock behind', () => {
    onPlatform('win32');
    refuse = { unlink: { code: 'EBUSY', times: 2 } };

    expect(withFileLock(file, () => 'swapped', 'save the devices')).toBe('swapped');
    expect(unlinks).toBe(3);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('leaves the lock another waiter took while its own removal of a stale lock was refused on win32', () => {
    onPlatform('win32');
    const lock = `${file}.lock`;
    fs.writeFileSync(lock, 'dead:1');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    // Waiter W1 judged the dead holder's lock stale too and removed it first:
    // our removal meets its pending delete, which then clears, and W1 takes
    // the lock. W1 lets go at the fourth open, noting whether its lock lasted.
    let w1Holds = false;
    let w1LockLasted = false;
    refuse = {
      unlink: {
        code: 'EPERM',
        times: 1,
        meanwhile: () => {
          fs.rmSync(lock);
          fs.writeFileSync(lock, 'w1:2');
          w1Holds = true;
        },
      },
    };
    beforeOpen = () => {
      if (!w1Holds || opens < 4) return;
      w1LockLasted = fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === 'w1:2';
      fs.rmSync(lock, { force: true });
      w1Holds = false;
    };
    let swapsWhileW1Held = 0;
    let seen = '';

    withFileLock(file, () => {
      if (w1Holds) swapsWhileW1Held++;
      seen = fs.readFileSync(lock, 'utf8');
    }, 'save the devices');

    expect(swapsWhileW1Held).toBe(0);
    expect(w1LockLasted).toBe(true);
    expect(seen.startsWith(`${process.pid}:`)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('raises the refusal of a stale lock it is refused removing again and again on win32', () => {
    onPlatform('win32');
    const lock = `${file}.lock`;
    fs.writeFileSync(lock, 'dead:1');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    refuse = { unlink: { code: 'EPERM', times: Infinity } };
    let swaps = 0;

    let raised: unknown;
    try {
      withFileLock(file, () => { swaps++; }, 'save the devices');
    } catch (err) {
      raised = err;
    }

    expect((raised as Error).message).toMatch(/^EPERM: operation not permitted, unlink/);
    expect(swaps).toBe(0);
    expect(unlinks).toBeGreaterThan(1);
    expect(opens).toBeLessThan(40);
    expect(fs.readFileSync(lock, 'utf8')).toBe('dead:1');
  });

  it('raises a lock removal refused past its few retries on win32', () => {
    onPlatform('win32');
    refuse = { unlink: { code: 'EPERM', times: Infinity } };

    expect(() => withFileLock(file, () => 'swapped', 'save the devices')).toThrow(/^EPERM: operation not permitted, unlink/);
    expect(unlinks).toBeGreaterThan(1);
    expect(unlinks).toBeLessThan(10);
  });

  it('removes a lock it created but could not write its name into, then raises', () => {
    refuse = { write: 'ENOSPC' };
    let swaps = 0;

    expect(() => withFileLock(file, () => { swaps++; }, 'save the devices')).toThrow(/^ENOSPC/);
    expect(swaps).toBe(0);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('raises a refused lock removal at once off win32', () => {
    onPlatform('linux');
    refuse = { unlink: { code: 'EPERM', times: Infinity } };

    expect(() => withFileLock(file, () => 'swapped', 'save the devices')).toThrow(/^EPERM/);
    expect(unlinks).toBe(1);
  });
});

/** A lock whose date is ahead of this clock: its holder died and the clock was then set back, or it is another machine's. */
describe('withFileLock — a lock dated in the future', () => {
  let dir: string;
  let file: string;
  let lock: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-file-lock-'));
    file = path.join(dir, 'devices.json');
    lock = `${file}.lock`;
  });

  afterEach(() => {
    beforeOpen = undefined;
    opens = 0;
    unlinks = 0;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function lockDatedAhead(token: string): void {
    fs.writeFileSync(lock, token);
    const ahead = new Date(Date.now() + 3_600_000);
    fs.utimesSync(lock, ahead, ahead);
  }

  it('takes over one nobody has touched for as long as a dead holder is waited for', () => {
    lockDatedAhead('dead:1');

    expect(withFileLock(file, () => 'swapped', 'save the devices')).toBe('swapped');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('leaves one whose holder is alive, however far ahead it is dated', () => {
    lockDatedAhead('live:1');
    // The holder lets go at the eighth open, a few hundred milliseconds in.
    let lasted = false;
    beforeOpen = () => {
      if (opens !== 8) return;
      lasted = fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === 'live:1';
      fs.rmSync(lock, { force: true });
    };

    withFileLock(file, () => 'swapped', 'save the devices');

    expect(lasted).toBe(true);
    // The one removal is this caller freeing its own lock.
    expect(unlinks).toBe(1);
  });
});
