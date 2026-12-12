import * as fs from 'fs';
import * as path from 'path';
import { defaultLogger, type ILogger } from '../interfaces/ILogger';
import { ensureStateDirIgnored, getStateDir, writeFileAtomic } from './fsHelpers';

/**
 * A workspace's pinned sessions, one list every surface shares: the desktop
 * and the TUI read and change it through the daemon; VS Code, which runs core
 * in its own process as it does for sessions, changes it here and is heard by
 * the daemon from the file (`watchSessionList`). Its ids are the user's choice
 * alone: a pin goes only when the user unpins it, never because a session went
 * missing from a list, was deleted, or the list grew long.
 *
 * Every change is a read, a change and an atomic write in one synchronous
 * step: the daemon runs them one at a time on its one thread, so two surfaces
 * pinning through it at once each land on the list the other left. A VS Code
 * change in the same instant as the daemon's could still lose one of the two.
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
    fs.renameSync(file, aside);
    logger.warn('sessionPins', `${PINS_FILE} is not valid JSON; moved aside to ${path.basename(aside)} rather than overwritten`);
    return { pins: [], migrated: [] };
  }
  const record = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {};
  return { pins: strings(record.pins, isPinnableId), migrated: strings(record.migrated, anyString) };
}

function write(workspace: string, record: PinsRecord): void {
  ensureStateDirIgnored(workspace);
  writeFileAtomic(pinsPath(workspace), `${JSON.stringify(record, null, 2)}\n`);
}

/** The workspace's pinned session ids, the most recently pinned last. */
export function listPins(workspace: string, logger: ILogger = defaultLogger): string[] {
  return read(workspace, logger).pins;
}

/**
 * A session list's order once the pins are laid over it, as every surface
 * shows it: the pinned rows first, then the rest, each part keeping the
 * list's own order. A pin of a session the list does not hold is ignored.
 */
export function pinnedFirst<T extends { id: string }>(rows: readonly T[], pins: readonly string[]): T[] {
  if (pins.length === 0) return [...rows];
  const pinned = new Set(pins);
  return [...rows.filter((row) => pinned.has(row.id)), ...rows.filter((row) => !pinned.has(row.id))];
}

/** Pins `id`; one already pinned keeps its place. Answers the list as it now stands. */
export function pinSession(workspace: string, id: string, logger: ILogger = defaultLogger): string[] {
  if (!isPinnableId(id)) throw new Error('Not a session id');
  const record = read(workspace, logger);
  if (record.pins.includes(id)) return record.pins;
  record.pins.push(id);
  write(workspace, record);
  return record.pins;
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
  const record = read(workspace, logger);
  if (record.migrated.includes(source)) return { migrated: false, pins: record.pins };
  record.pins = [...new Set([...record.pins, ...ids])];
  record.migrated.push(source);
  write(workspace, record);
  return { migrated: true, pins: record.pins };
}

/** Unpins `id`, the one way a pin goes. Answers the list as it now stands. */
export function unpinSession(workspace: string, id: string, logger: ILogger = defaultLogger): string[] {
  const record = read(workspace, logger);
  if (!record.pins.includes(id)) return record.pins;
  record.pins = record.pins.filter((pin) => pin !== id);
  write(workspace, record);
  return record.pins;
}
