import * as fs from 'fs';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { refusedForAMoment, retryRefused } from '../utils/fileLock';
import { processAlive } from '../utils/processTree';

/**
 * The turn sessions take to merge into one checkout (ADR-0013), across
 * processes: a lock file in the checkout's own git directory, held from Merge
 * all's preflight to its last merge and for nothing else.
 *
 * Not `withFileLock`: that one blocks the process while it waits and takes any
 * lock two seconds old for a dead one's, and a merge runs the user's hooks,
 * for minutes if they do. So a holder says it lives by touching its file, and
 * nobody waits for one longer than {@link WAIT_MS}.
 */
export const CHECKOUT_LOCK = 'ordewell-merge.lock';

/** How long a session waits before it says a merge is in progress there and looks again later. */
const WAIT_MS = 10_000;
const POLL_MS = 100;
const BEAT_MS = 2_000;
/** Beats missed, and a file this far from now either way, tell a pid another process has since been given. */
const SILENT_MS = 4 * BEAT_MS;
const SILENT_AGE_MS = 60_000;

export type CheckoutTurn = { release: () => void } | { busy: string };

/**
 * Take the turn at every one of `locks`, or at none: `busy` names one another
 * session kept. Taken in one order whoever asks, so two groups that share
 * repositories never hold what the other waits for.
 */
export async function takeCheckouts(locks: readonly string[], waitMs = WAIT_MS): Promise<CheckoutTurn> {
  const deadline = performance.now() + waitMs;
  const held: Array<() => void> = [];
  const release = () => { for (const free of held.splice(0)) free(); };
  for (const lock of [...new Set(locks)].sort()) {
    const free = await take(lock, deadline);
    if (!free) {
      release();
      return { busy: lock };
    }
    held.push(free);
  }
  return { release };
}

async function take(lock: string, deadline: number): Promise<(() => void) | null> {
  const mine = JSON.stringify({ pid: process.pid, host: os.hostname(), token: randomUUID() });
  let seen: { state: string; at: number; silentMs: number } | undefined;
  for (;;) {
    try {
      fs.writeFileSync(lock, mine, { flag: 'wx' });
      return hold(lock, mine);
    } catch (err) {
      // A git directory nothing can be written in takes no merge either, and git says so better.
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' && !refusedForAMoment(err)) return () => undefined;
    }
    const found = read(lock);
    if (found) {
      const state = `${found.mtimeMs} ${found.text}`;
      const at = performance.now();
      // A gap between two looks counts as one short wait: the machine slept, and the holder with it.
      seen = seen?.state === state ? { state, at, silentMs: seen.silentMs + Math.min(at - seen.at, 2 * POLL_MS) } : { state, at, silentMs: 0 };
      const silent = seen.silentMs >= SILENT_MS && farFromNow(found);
      if ((silent || holderDied(found.text)) && removeDead(lock, found)) continue;
    }
    if (performance.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

function hold(lock: string, mine: string): () => void {
  const beat = setInterval(() => {
    try {
      if (read(lock)?.text === mine) fs.utimesSync(lock, new Date(), new Date());
    } catch {
      // The next beat tries again; a holder is not judged by one.
    }
  }, BEAT_MS);
  beat.unref();
  return () => {
    clearInterval(beat);
    try {
      if (read(lock)?.text === mine) retryRefused(() => fs.unlinkSync(lock));
    } catch {
      // The merge is done and its answer stands; the file goes as a silent one.
    }
  };
}

interface Found { text: string; mtimeMs: number }

const farFromNow = (found: Found): boolean => Math.abs(Date.now() - found.mtimeMs) > SILENT_AGE_MS;

function read(lock: string): Found | null {
  try {
    return { text: fs.readFileSync(lock, 'utf8'), mtimeMs: fs.statSync(lock).mtimeMs };
  } catch {
    return null;
  }
}

/** Only a process of this machine can be asked after: a container that shares the folder has pids of its own. */
function holderDied(text: string): boolean {
  try {
    const { pid, host } = JSON.parse(text) as { pid?: unknown; host?: unknown };
    return typeof pid === 'number' && host === os.hostname() && !processAlive(pid);
  } catch {
    return false;
  }
}

/**
 * Remove the lock found as `dead`; false where it stayed. One waiter at a time, each looking again once
 * it is its turn: two who found the same dead one would otherwise remove the lock the first then took.
 */
function removeDead(lock: string, dead: Found): boolean {
  const removing = `${lock}.removing`;
  try {
    fs.writeFileSync(removing, '', { flag: 'wx' });
  } catch {
    const left = read(removing);
    // Held for a moment only, so an old one is of a process that died with it.
    if (left && farFromNow(left)) removeQuietly(removing);
    return false;
  }
  try {
    const now = read(lock);
    if (now?.text !== dead.text || now.mtimeMs !== dead.mtimeMs) return false;
    fs.unlinkSync(lock);
    return true;
  } catch {
    return false;
  } finally {
    removeQuietly(removing);
  }
}

function removeQuietly(file: string): void {
  try {
    retryRefused(() => fs.rmSync(file, { force: true }));
  } catch {
    // It goes as an old one, at a later look.
  }
}
