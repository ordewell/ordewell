import * as fs from 'fs';
import * as path from 'path';
import { defaultLogger, type ILogger } from '../interfaces/ILogger';
import { withFileLock } from './fileLock';
import { ensureStateDirIgnored, getStateDir, writeFileAtomic } from './fsHelpers';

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

/**
 * The file as saved. One that will not parse is moved aside rather than
 * written over: its bytes may be the only record of what was pinned.
 */
function read(workspace: string, logger: ILogger): PinsRecord {
  const file = pinsPath(workspace);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { pins: [], migrated: [] };
    if (!(err instanceof SyntaxError)) throw err;
    const aside = `${file}.${Date.now()}.corrupt`;
    try {
      fs.renameSync(file, aside);
    } catch (moving) {
      // A reader that takes no lock (a list) moved it aside first.
      if ((moving as NodeJS.ErrnoException).code !== 'ENOENT') throw moving;
      return { pins: [], migrated: [] };
    }
    logger.warn('sessionPins', `${PINS_FILE} is not valid JSON; moved aside to ${path.basename(aside)} rather than overwritten`);
    return { pins: [], migrated: [] };
  }
  const record = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {};
  return { pins: strings(record.pins, isPinnableId), migrated: strings(record.migrated, anyString) };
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
    const record = read(workspace, logger);
    if (change(record)) writeFileAtomic(pinsPath(workspace), `${JSON.stringify(record, null, 2)}\n`);
    return record;
  }, 'save the pinned sessions');
}

/** The workspace's pinned session ids, the most recently pinned last. */
export function listPins(workspace: string, logger: ILogger = defaultLogger): string[] {
  return read(workspace, logger).pins;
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

/** Unpins `id`, the one way a pin goes. Answers the list as it now stands. */
export function unpinSession(workspace: string, id: string, logger: ILogger = defaultLogger): string[] {
  // Nothing is pinned where there is no state folder, and an unpin makes none.
  if (!fs.existsSync(getStateDir(workspace))) return [];
  return update(workspace, logger, (record) => {
    if (!record.pins.includes(id)) return false;
    record.pins = record.pins.filter((pin) => pin !== id);
    return true;
  }).pins;
}
