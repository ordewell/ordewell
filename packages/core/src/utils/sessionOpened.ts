import * as fs from 'fs';
import * as path from 'path';
import { defaultLogger, type ILogger } from '../interfaces/ILogger';
import { lookAtDeletionClock } from './deletionClock';
import { withFileLock } from './fileLock';
import { ensureStateDirIgnored, getStateDir, writeFileAtomic } from './fsHelpers';
import { movedAsideSince, moveAsideDamaged } from './movedAside';

/**
 * When the user last opened each session of a workspace, as a surface says
 * through the daemon's open route. Kept apart from the session files on
 * purpose: every save stamps a session's `updatedAt`, and a save rewrites its
 * whole meta, so a time kept there would move with saves no one opened, or be
 * lost to the next save of a session another host holds.
 *
 * Several processes record opens (each TUI starts a daemon of its own), so an
 * open is a read, a change and an atomic write under the file's lock, as a
 * pin is. The record is what the inactivity trim judges by, so a file that cannot
 * be read is never written over: one that will not parse is moved aside, its
 * bytes kept, and one that cannot be read at all refuses the open.
 */

const OPENED_FILE = 'opened.json';

function openedPath(workspace: string): string {
  return path.join(getStateDir(workspace), OPENED_FILE);
}

/** The times as saved, none for no file, and whether the file is `damaged`: no record at all, or one with entries that are no time. A file that cannot be read at all is raised. */
function readTimes(workspace: string): { times: Record<string, string>; damaged: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(openedPath(workspace), 'utf8'));
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { times: {}, damaged: false };
    if (err instanceof SyntaxError) return { times: {}, damaged: true };
    throw err;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { times: {}, damaged: true };
  const times: Record<string, string> = {};
  let damaged = false;
  for (const [id, at] of Object.entries(parsed)) {
    if (typeof at === 'string' && !Number.isNaN(Date.parse(at))) Object.defineProperty(times, id, { value: at, enumerable: true, writable: true, configurable: true });
    else damaged = true;
  }
  return { times, damaged };
}

/** Each session's last open, by id; a file that cannot be read lists none, and is left as it is. */
export function lastOpenedTimes(workspace: string): Record<string, string> {
  try {
    return readTimes(workspace).times;
  } catch {
    return {};
  }
}

/**
 * Records that the user opened `id` at `at`; answers the time recorded. A
 * damaged record is moved aside and one of the times it still held started; one that
 * cannot be read at all (its mode, a folder in its place) is raised, nothing
 * written over it.
 */
export function markSessionOpened(workspace: string, id: string, at: Date = new Date(), logger: ILogger = defaultLogger): string {
  const stamp = at.toISOString();
  const file = openedPath(workspace);
  ensureStateDirIgnored(workspace);
  lookAtDeletionClock();
  withFileLock(file, () => {
    const { times, damaged } = readTimes(workspace);
    if (damaged) {
      const aside = moveAsideDamaged(file, at);
      logger.warn('sessionOpened', `${OPENED_FILE} is damaged; moved aside to ${aside} rather than overwritten`);
    }
    Object.defineProperty(times, id, { value: stamp, enumerable: true, writable: true, configurable: true });
    writeFileAtomic(file, `${JSON.stringify(times, null, 2)}\n`);
  }, 'record the session open');
  return stamp;
}

/**
 * Whether every open since `since` is on record, as a trim must know before
 * it judges a session unopened: not while the record or an entry in it cannot be read, nor
 * while one moved aside at or after `since` may have held an open.
 */
export function opensRecordedSince(workspace: string, since: Date): boolean {
  try {
    if (readTimes(workspace).damaged) return false;
  } catch {
    return false;
  }
  return !movedAsideSince(openedPath(workspace), since);
}
