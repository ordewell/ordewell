import * as fs from 'fs';
import * as path from 'path';
import { withFileLock } from './fileLock';
import { writeFileAtomic } from './fsHelpers';
import { getSettingsPath } from './globalDataDir';

/*
 * The days a deletion of unused sessions counts (ADR-0030). A computer's clock
 * can jump: one that suddenly says a year has passed would make a session used
 * this morning look a year old, and nothing in the session's own times shows
 * it. So the daemon writes down the time as it goes, and only time it saw pass
 * counts. A stretch it did not see, a long absence or a jump alike, counts for
 * nothing: a deletion then comes later than it might, never sooner.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The longest stretch between two looks at the clock that still counts as time
 * passing: a workspace opened once a week keeps counting, and a clock that is
 * wrong by more than this is caught.
 */
const LONGEST_SEEN_MS = 10 * DAY_MS;

/** A look this process took less than this ago stands for the next one, unless the clock went back. */
const LOOK_AGAIN_MS = 60 * 60 * 1000;

/** How far back the clock may move and still be the same clock, set right by the network. */
const SET_RIGHT_MS = DAY_MS;

/** Kept beside the settings file: the clock is the computer's, not a workspace's. */
const CLOCK_FILE = 'session-deletion-clock.json';

interface ClockRecord {
  /** When the record began. Nothing before it counts. */
  start: number;
  /** The last look. */
  seen: number;
  /** The stretches nobody saw pass, oldest first. */
  unseen: Array<[from: number, to: number]>;
}

export function deletionClockFile(settingsPath: string): string {
  return path.join(path.dirname(settingsPath), CLOCK_FILE);
}

/** The record as saved, or null for none and for one that is damaged, which starts afresh; a file that cannot be read at all is raised. */
function readClock(file: string): ClockRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' || err instanceof SyntaxError) return null;
    throw err;
  }
  const { start, seen, unseen } = (parsed ?? {}) as Partial<Record<keyof ClockRecord, unknown>>;
  if (!Array.isArray(unseen)) return null;
  // Times in order, or it is no record of a clock.
  const times = [start, ...unseen.flat(), seen] as number[];
  const inOrder = times.every((at, i) => Number.isFinite(at) && (i === 0 || times[i - 1] <= at));
  return inOrder && unseen.every((stretch) => Array.isArray(stretch) && stretch.length === 2) ? parsed as ClockRecord : null;
}

/**
 * Look at the clock and write down what it says. One set back by more than a
 * day was wrong before or is wrong now, so the record begins again.
 */
export function keepDeletionClock(file: string, now: Date): ClockRecord {
  return withFileLock(file, () => {
    const at = now.getTime();
    const before = readClock(file);
    let record: ClockRecord;
    if (!before || at < before.seen - SET_RIGHT_MS) record = { start: at, seen: at, unseen: [] };
    else if (at <= before.seen) return before;
    else record = { ...before, seen: at, unseen: at - before.seen > LONGEST_SEEN_MS ? [...before.unseen, [before.seen, at]] : before.unseen };
    writeFileAtomic(file, `${JSON.stringify(record)}\n`);
    return record;
  }, 'record the time');
}

/** When this process last looked for {@link lookAtDeletionClock}, by the file it wrote it in. */
const looked = new Map<string, number>();

/**
 * Look at the clock before writing down a session's time, or the time a damaged
 * record was moved aside, once the user has ever had unused sessions deleted. A
 * daemon looks only now and then, so it can miss the whole time a clock was
 * behind, and a session used then would say it was last used long ago. Never raised: a session is saved all the
 * same, and the next one saved looks again.
 */
export function lookAtDeletionClock(): void {
  try {
    const file = deletionClockFile(getSettingsPath());
    const now = new Date();
    const last = looked.get(file);
    if (last !== undefined && now.getTime() >= last && now.getTime() - last < LOOK_AGAIN_MS) return;
    if (!fs.existsSync(file)) return;
    keepDeletionClock(file, now);
    looked.set(file, now.getTime());
  } catch {
    // A record that cannot be read or written lets no session be deleted either.
  }
}

/**
 * The time since which `days` whole days were seen to pass, `now` counted as a
 * look of its own: what was last used at or before it has gone unused for that
 * long. Null while the record does not go back that far.
 */
export function daysSeenSince(file: string, now: Date, days: number): Date | null {
  const { start, unseen } = keepDeletionClock(file, now);
  let left = days * DAY_MS;
  let until = now.getTime();
  for (const [from, to] of [...unseen].reverse()) {
    if (left <= until - to) break;
    left -= Math.max(0, until - to);
    until = from;
  }
  return until - left >= start ? new Date(until - left) : null;
}
