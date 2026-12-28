import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { patient, removeDir } from '../../testing';
import { takeCheckouts } from '../checkoutTurn';

let dir: string;
let lock: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-turn-'));
  lock = path.join(dir, 'ordewell-merge.lock');
});
afterEach(() => removeDir(dir));

/** Take the turn, or fail the test. */
async function taken(locks: string[], waitMs?: number): Promise<() => void> {
  const turn = await takeCheckouts(locks, waitMs);
  if ('busy' in turn) throw new Error(`busy: ${turn.busy}`);
  return turn.release;
}

const heldBy = (pid: number, host = os.hostname()) => JSON.stringify({ pid, host, token: 'theirs' });

/** The pid of a process that has ended. */
const endedPid = () => spawnSync(process.execPath, ['-e', '']).pid;

describe('the turn to merge into a checkout', () => {
  it('goes to the next one waiting as it is given back, and leaves no file', async () => {
    const release = await taken([lock]);
    let second = false;
    const next = taken([lock]).then((free) => { second = true; return free; });
    await new Promise((r) => setTimeout(r, 250));
    expect(second).toBe(false);

    release();
    (await next)();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('is given up after the wait, with every other lock it took', async () => {
    const [first, second] = [path.join(dir, 'a.lock'), path.join(dir, 'b.lock')];
    const release = await taken([second]);

    expect(await takeCheckouts([second, first], 200)).toEqual({ busy: second });
    expect(fs.existsSync(first)).toBe(false);
    release();
  });

  it('is taken at once from a process that died holding it', async () => {
    fs.writeFileSync(lock, heldBy(endedPid()));
    (await taken([lock], 1_000))();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('goes to one of several who find the dead one\'s lock together', async () => {
    fs.writeFileSync(lock, heldBy(endedPid()));
    let holding = 0;
    let most = 0;
    await Promise.all(Array.from({ length: 5 }, async () => {
      const release = await taken([lock], 10_000);
      most = Math.max(most, ++holding);
      await new Promise((r) => setTimeout(r, 30));
      holding -= 1;
      release();
    }));
    expect(most).toBe(1);
  });

  it('has a dead one\'s lock removed by one at a time, so that none removes the next holder\'s', async () => {
    const removing = `${lock}.removing`;
    fs.writeFileSync(lock, heldBy(endedPid()));
    fs.writeFileSync(removing, '');
    expect(await takeCheckouts([lock], 300)).toEqual({ busy: lock });

    // Left by one that died removing it.
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(removing, old, old);
    (await taken([lock], 2_000))();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('stays with a holder that slept as the machine did, until it had time to say it lives', async () => {
    fs.writeFileSync(lock, heldBy(process.pid));
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(lock, old, old);
    const now = performance.now.bind(performance);
    let slept = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + slept);
    try {
      let got = false;
      const waiting = taken([lock], 200_000).then((free) => { got = true; return free; });
      await new Promise((r) => setTimeout(r, 300));
      slept = 75_000;
      await new Promise((r) => setTimeout(r, 500));
      expect(got).toBe(false);
      fs.unlinkSync(lock);
      (await waiting)();
    } finally {
      clock.mockRestore();
    }
  });

  it('is not judged by pid where another machine or container holds it', async () => {
    fs.writeFileSync(lock, heldBy(endedPid(), 'another-host'));
    expect(await takeCheckouts([lock], 300)).toEqual({ busy: lock });
  });

  it('is freed when its holder is killed', async () => {
    const holder = spawn(process.execPath, ['-e', `
      require('fs').writeFileSync(process.argv[1], JSON.stringify({ pid: process.pid, host: require('os').hostname(), token: 'x' }));
      console.log('held');
      setInterval(() => {}, 1000);
    `, lock], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((resolve) => holder.stdout.once('data', resolve));
    expect(await takeCheckouts([lock], 200)).toEqual({ busy: lock });
    const ended = new Promise((resolve) => holder.once('exit', resolve));
    holder.kill('SIGKILL');
    await ended;
    (await taken([lock], 1_000))();
  });

  it('does not stop a merge where its file cannot be made', async () => {
    const missing = path.join(dir, 'gone', 'x.lock');
    (await taken([missing], 200))();
    expect(fs.existsSync(missing)).toBe(false);
  });
});

// Each waits out the real silence, so they wait side by side, in a folder each.
describe.concurrent('a holder that may be gone', () => {
  // A pid given to another process since, and a clock set back since.
  it.each([['long ago', -3_600_000], ['in the future', 3_600_000]])('loses the turn where it says nothing, its file dated %s', async (_when, offset) => {
    const own = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-turn-'));
    const file = path.join(own, 'x.lock');
    fs.writeFileSync(file, heldBy(process.pid));
    const at = new Date(Date.now() + offset);
    fs.utimesSync(file, at, at);
    (await taken([file]))();
    expect(fs.readdirSync(own)).toEqual([]);
    await removeDir(own);
  }, patient(30_000));

  it('keeps it while it lives, however old its file was', async () => {
    const own = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-turn-'));
    const file = path.join(own, 'x.lock');
    const release = await taken([file]);
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(file, old, old);
    expect(await takeCheckouts([file])).toEqual({ busy: file });
    release();
    await removeDir(own);
  }, patient(30_000));
});
