import * as fs from 'fs';
import { randomUUID } from 'crypto';

/**
 * A lock held this long belongs to a process that died between its check and
 * its swap: no live holder keeps it for more than a moment.
 */
const LOCK_STALE_MS = 2_000;
/** How long a caller waits for a lock it cannot take before it gives up and says so. */
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_POLL_MS = 5;
const LOCK_POLL_MAX_MS = 100;
/** How many times a removal of the lock, or a release's read of it, is tried while Windows refuses it for a moment; a stale lock's removal is judged again before each. */
const LOCK_REFUSED_TRIES = 6;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * True for a refusal Windows gives for a moment and takes back: a file another
 * process has just removed stays there, its removal pending, until its last
 * handle closes, and until then every open of that name is refused with EPERM
 * (sometimes EACCES or EBUSY), as it is while an antivirus or indexer holds
 * the file. On Windows these mean the lock is in someone's hands, as EEXIST
 * does; elsewhere they are a real refusal, and raised at once.
 */
export function refusedForAMoment(err: unknown): boolean {
  if (process.platform !== 'win32') return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

/**
 * Runs `op`, trying it again a few bounded times while Windows refuses it for a
 * moment (EPERM, EACCES, EBUSY: a removal still pending, a scanner holding the
 * file); the last refusal is raised. Off Windows a refusal is raised at once.
 */
export function retryRefused<T>(op: () => T): T {
  for (let tries = 1, wait = LOCK_POLL_MS; ; tries++, wait = Math.min(wait * 2, LOCK_POLL_MAX_MS)) {
    try {
      return op();
    } catch (err) {
      if (!refusedForAMoment(err) || tries >= LOCK_REFUSED_TRIES) throw err;
    }
    sleepSync(wait);
  }
}

/**
 * Runs `swap` holding `<file>.lock`, created exclusively, so no other process
 * that takes the same lock can change `file` in between `swap`'s look at it
 * and its write. Callers are synchronous, so the wait is too. `doing` names
 * the work in the refusal: "save the settings file".
 *
 * The lock names its holder. A holder frees only its own lock; a waiter may
 * remove one only when two looks a poll apart agree that it is still the same
 * lock — same token, same mtime — and its age says the process that made it
 * died holding it, or, where its date is ahead of this clock and so says
 * nothing, once the waiter has itself seen it unchanged that long. A lock
 * another waiter has since taken over is a different lock, with another token
 * and a fresh mtime, and is left to its holder. The wait is bounded: a lock that is never free is raised after
 * {@link LOCK_TIMEOUT_MS}, and one that cannot be removed is raised at once,
 * rather than retried for ever. On Windows a lock whose open is refused for a
 * moment ({@link refusedForAMoment}) is waited for like a held one, within the
 * same bound, and that refusal is raised when the bound runs out; a holder's
 * removal of its own lock refused so is tried a few more times, while a
 * waiter's removal of a stale lock refused so is waited for and the lock
 * judged again, never retried blind, and raised once that same lock has been
 * refused {@link LOCK_REFUSED_TRIES} times. What that leaves is the known window of a
 * holder that neither dies nor finishes: one stalled past the stale age can
 * still be taken over, and the swaps then overlap.
 */
export function withFileLock<T>(file: string, swap: () => T, doing: string): T {
  const lock = `${file}.lock`;
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  /** The lock as last seen, and since when this caller has watched it unchanged. */
  let last: { token: string; mtimeMs: number; since: number } | null = null;
  /** The stale lock whose removal Windows last refused, and how many times in a row. */
  let refused: { token: string; mtimeMs: number; count: number } | null = null;
  let poll = LOCK_POLL_MS;
  const wait = (): void => {
    sleepSync(poll);
    poll = Math.min(poll * 2, LOCK_POLL_MAX_MS);
  };
  for (;;) {
    let fd: number;
    try {
      fd = fs.openSync(lock, 'wx');
    } catch (err) {
      if (refusedForAMoment(err)) {
        // Another process has the lock in hand, removing it most likely: wait
        // as for a held one, and say what Windows said if it never lets go.
        if (Date.now() >= deadline) throw err;
        last = null;
        wait();
        continue;
      }
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      fd = -1;
    }
    if (fd >= 0) {
      writeToken(fd, lock, token);
      break;
    }
    // Every wait is bounded, whatever it is waiting on: a lock that is never
    // free is said rather than polled for ever.
    if (Date.now() >= deadline) {
      throw new Error(`Cannot ${doing}: ${lock} is still held after ${Math.round(LOCK_TIMEOUT_MS / 1000)} seconds by a process that is not finishing, or it cannot be removed. Check for a process stuck there, and delete the file if there is none.`);
    }
    let holder: string;
    let mtimeMs: number;
    try {
      holder = fs.readFileSync(lock, 'utf8');
      mtimeMs = fs.statSync(lock).mtimeMs;
    } catch (err) {
      if (gone(err)) {
        last = null;
        continue; // released between the calls
      }
      if (refusedForAMoment(err)) {
        last = null;
        wait(); // being released: its removal is pending
        continue;
      }
      throw err;
    }
    const unchanged: number | null = last && last.token === holder && last.mtimeMs === mtimeMs ? last.since : null;
    const since: number = unchanged ?? performance.now();
    const age = Date.now() - mtimeMs;
    // A date well ahead of this clock (set back since, or another machine's)
    // gives no age, so only this caller's own watch can tell a dead holder.
    const stale = age > LOCK_STALE_MS || (age < -LOCK_STALE_MS && performance.now() - since > LOCK_STALE_MS);
    if (unchanged !== null && stale) {
      try {
        fs.unlinkSync(lock);
      } catch (err) {
        if (refusedForAMoment(err)) {
          // Another waiter removed this stale lock first, its removal still
          // pending, and may take a fresh lock the moment that clears: a
          // retry here would remove that one. Wait, and judge again. The
          // same stale lock refused this many times cannot be removed: say so.
          const count: number = refused && refused.token === holder && refused.mtimeMs === mtimeMs ? refused.count + 1 : 1;
          refused = { token: holder, mtimeMs, count };
          if (refused.count >= LOCK_REFUSED_TRIES) throw err;
          last = null;
          wait();
          continue;
        }
        if (!gone(err)) throw err;
      }
      last = null;
      continue;
    }
    last = { token: holder, mtimeMs, since };
    wait();
  }
  try {
    return swap();
  } finally {
    releaseLock(lock, token);
  }
}

/** True for the one error every look at a lock may meet by racing: it is not there any more. */
function gone(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === 'ENOENT';
}

/**
 * Writes this caller's token into the lock it just created. A lock it made
 * but could not name is no lock it can hold, so it is removed before the
 * failure is raised, rather than left for others to wait out as stale.
 */
function writeToken(fd: number, lock: string, token: string): void {
  try {
    try {
      fs.writeSync(fd, token);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    try {
      unlinkLock(lock);
    } catch {
      // The write's failure is the one to say.
    }
    throw err;
  }
}

/** Frees the lock this caller holds, and leaves one another process has taken over. */
function releaseLock(lock: string, token: string): void {
  let holder: string;
  try {
    holder = retryRefused(() => fs.readFileSync(lock, 'utf8'));
  } catch (err) {
    if (gone(err)) return; // already released
    throw err;
  }
  if (holder === token) unlinkLock(lock);
}

/**
 * Removes this caller's own lock, tolerating the race that removed it first; a refusal
 * Windows takes back is tried a few more times, and any other is raised.
 */
function unlinkLock(lock: string): void {
  try {
    retryRefused(() => fs.unlinkSync(lock));
  } catch (err) {
    if (!gone(err)) throw err;
  }
}
