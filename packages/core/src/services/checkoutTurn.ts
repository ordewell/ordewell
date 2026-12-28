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
  let seen: { state: string; since: number } | undefined;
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
      if (seen?.state !== state) seen = { state, since: performance.now() };
      const silent = performance.now() - seen.since >= SILENT_MS && Math.abs(Date.now() - found.mtimeMs) > SILENT_AGE_MS;
      if ((silent || holderDied(found.text)) && removeDead(lock, found.text)) continue;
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

function read(lock: string): { text: string; mtimeMs: number } | null {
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
 * Remove the lock that says `dead`; false where it stayed. Moved aside before it goes, since another
 * waiter may have removed it first and hold the name now: its lock is put back.
 */
function removeDead(lock: string, dead: string): boolean {
  const aside = `${lock}.${randomUUID()}`;
  try {
    fs.renameSync(lock, aside);
  } catch {
    return false;
  }
  try {
    if (fs.readFileSync(aside, 'utf8') !== dead) fs.copyFileSync(aside, lock, fs.constants.COPYFILE_EXCL);
    fs.rmSync(aside, { force: true });
  } catch {
    // Another took the name in between, or the file aside is held open: neither keeps this one from asking again.
  }
  return true;
}
