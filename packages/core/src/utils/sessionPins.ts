import * as fs from 'fs';
import * as path from 'path';
import { defaultLogger, type ILogger } from '../interfaces/ILogger';
import { lookAtDeletionClock } from './deletionClock';
import { withFileLock } from './fileLock';
import { ensureStateDirIgnored, getStateDir, writeFileAtomic } from './fsHelpers';
import { movedAsideSince, moveAsideDamaged } from './movedAside';
import { markSessionOpened } from './sessionOpened';

/**
 * A workspace's pinned sessions, one list every surface shares: the desktop
 * and the TUI read and change it through the daemon; VS Code, which runs core
 * in its own process as it does for sessions, changes it here and is heard by
 * the daemon from the file (`watchSessionList`). Its ids are the user's choice
 * alone: a pin goes only when the user unpins it, never because a session went
 * missing from a list, was deleted, or the list grew long.
 *
 * Every change is a read, a change and an atomic write under the file's lock
 * (`withFileLock`): several processes write it (each TUI starts a daemon of
 * its own, the desktop uses another, VS Code writes from its own), and each
 * change lands on the list the one before it left.
 */

const PINS_FILE = 'pins.json';

/** Longer than any id a session store has written (`session-` and 32 hex): a corrupt or hostile request. */
const MAX_SESSION_ID = 256;

interface PinsRecord {
  pins: string[];
  /** The sources whose pins were taken in once (see {@link migratePins}), so a second offer of them adds nothing. */
  migrated: string[];
}

export function isPinnableId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_SESSION_ID && !id.includes('\0');
}

function pinsPath(workspace: string): string {
  return path.join(getStateDir(workspace), PINS_FILE);
}

function strings(value: unknown, valid: (item: unknown) => item is string): string[] {
  return Array.isArray(value) ? [...new Set(value.filter(valid))] : [];
}

const anyString = (item: unknown): item is string => typeof item === 'string' && item.length > 0;

/** The list as saved, none for no file, or `malformed` for one that is not a pin list; `whole` unless a pin in it is no session id. A file that cannot be read at all is raised. */
function readRecord(workspace: string): PinsRecord & { whole: boolean } | 'malformed' {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(pinsPath(workspace), 'utf8'));
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { pins: [], migrated: [], whole: true };
    if (err instanceof SyntaxError) return 'malformed';
    throw err;
  }
  const record = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {};
  if (!Array.isArray(record.pins)) return 'malformed';
  return { pins: strings(record.pins, isPinnableId), migrated: strings(record.migrated, anyString), whole: record.pins.every(isPinnableId) };
}

/**
 * The list, read holding the file's lock. A damaged file is moved aside rather
 * than written over: its bytes may be the only record of what was pinned.
 */
function readLocked(workspace: string, logger: ILogger): PinsRecord & { whole: boolean } {
  const record = readRecord(workspace);
  if (record !== 'malformed') return record;
  setAside(workspace, logger);
  return { pins: [], migrated: [], whole: true };
}

/** The name it gets says when its pins were lost, so the clock that date comes from is looked at first. */
function setAside(workspace: string, logger: ILogger): void {
  lookAtDeletionClock();
  const aside = moveAsideDamaged(pinsPath(workspace), new Date());
  logger.warn('sessionPins', `${PINS_FILE} is not a valid list of pins; moved aside to ${aside} rather than overwritten`);
}

/**
 * Reads the list, changes it and saves it, holding the file's lock
 * throughout, so a change another process makes meanwhile is waited for and
 * built on rather than written over. `change` answers whether it changed
 * anything; the list is saved only then.
 */
function update(workspace: string, logger: ILogger, change: (record: PinsRecord) => boolean): PinsRecord {
  // The lock sits beside the file, so the folder comes first.
  ensureStateDirIgnored(workspace);
  return withFileLock(pinsPath(workspace), () => {
    const record = readLocked(workspace, logger);
    if (change(record)) {
      // The write drops a pin that could not be read, so the file that held it is kept.
      if (!record.whole) setAside(workspace, logger);
      const { pins, migrated } = record;
      writeFileAtomic(pinsPath(workspace), `${JSON.stringify({ pins, migrated }, null, 2)}\n`);
    }
    return record;
  }, 'save the pinned sessions');
}

/**
 * The workspace's pinned session ids, the most recently pinned last. A list
 * takes no lock until it finds the file damaged, and then reads it again
 * under one: another process may have started a fresh list meanwhile, which
 * must not be moved aside in its place.
 */
export function listPins(workspace: string, logger: ILogger = defaultLogger): string[] {
  const record = readRecord(workspace);
  if (record !== 'malformed') return record.pins;
  return withFileLock(pinsPath(workspace), () => readLocked(workspace, logger), 'read the pinned sessions').pins;
}

/**
 * Whether every pin in force since `since` is on record, as a trim must know
 * before it judges a session unpinned: not while the list or a pin in it cannot be read, nor
 * while a damaged one was moved aside at or after `since`. That ends by
 * itself once the window has passed the damage, as `opensRecordedSince` does:
 * by then the user has had the whole window to pin those sessions again.
 */
export function pinsRecordedSince(workspace: string, since: Date): boolean {
  try {
    const record = readRecord(workspace);
    if (record === 'malformed' || !record.whole) return false;
  } catch {
    return false;
  }
  return !movedAsideSince(pinsPath(workspace), since);
}

export { pinnedFirst } from './pinnedFirst';

/** Pins `id`; one already pinned keeps its place. Answers the list as it now stands. */
export function pinSession(workspace: string, id: string, logger: ILogger = defaultLogger): string[] {
  if (!isPinnableId(id)) throw new Error('Not a session id');
  return update(workspace, logger, (record) => {
    if (record.pins.includes(id)) return false;
    record.pins.push(id);
    return true;
  }).pins;
}

/**
 * Takes in, once, the pins a surface kept on its own before this list
 * existed (the desktop's prefs, per window): they join after the pins already
 * here, none lost on either side. `source` names where they came from, and a
 * source already taken in adds nothing, so a surface that offers its pins
 * again (it crashed before forgetting them) cannot bring back one unpinned
 * since. `migrated` is false for that second offer.
 */
export function migratePins(workspace: string, source: string, ids: readonly string[], logger: ILogger = defaultLogger): { migrated: boolean; pins: string[] } {
  if (!anyString(source) || !ids.every(isPinnableId)) throw new Error('Not a session id');
  let migrated = false;
  const { pins } = update(workspace, logger, (record) => {
    if (record.migrated.includes(source)) return false;
    record.pins = [...new Set([...record.pins, ...ids])];
    record.migrated.push(source);
    migrated = true;
    return true;
  });
  return { migrated, pins };
}

/** Unpins `id`, the one way a pin goes, and starts its cleanup window again. Answers the list as it now stands. */
export function unpinSession(workspace: string, id: string, logger: ILogger = defaultLogger): string[] {
  // Nothing is pinned where there is no state folder, and an unpin makes none.
  if (!fs.existsSync(getStateDir(workspace))) return [];
  return update(workspace, logger, (record) => {
    if (!record.pins.includes(id)) return false;
    markSessionOpened(workspace, id, new Date(), logger);
    record.pins = record.pins.filter((pin) => pin !== id);
    return true;
  }).pins;
}
