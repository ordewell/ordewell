import * as fs from 'fs';
import * as path from 'path';
import { defaultLogger, type ILogger } from '../interfaces/ILogger';
import { withFileLock } from './fileLock';
import { ensureStateDirIgnored, getStateDir, writeFileAtomic } from './fsHelpers';

/**
 * When the user last opened each session of a workspace, as a surface says
 * through the daemon's open route. Kept apart from the session files on
 * purpose: every save stamps a session's `updatedAt`, and a save rewrites its
 * whole meta, so a time kept there would move with saves no one opened, or be
 * lost to the next save of a session another host holds.
 *
 * Several processes record opens (each TUI starts a daemon of its own), so an
 * open is a read, a change and an atomic write under the file's lock, as a
 * pin is. The record is what the 60-day trim judges by, so a file that cannot
 * be read is never written over: one that will not parse is moved aside, its
 * bytes kept, and one that cannot be read at all refuses the open.
 */

const OPENED_FILE = 'opened.json';
/** `opened.json.<ms>.corrupt`: a record that would not parse, moved aside at that time. */
const MOVED_ASIDE = /^opened\.json\.(\d+)\.corrupt$/;

function openedPath(workspace: string): string {
  return path.join(getStateDir(workspace), OPENED_FILE);
}

/** The record as saved, none for no file, or `malformed` for one that is not a record; a file that cannot be read at all is raised. */
function readTimes(workspace: string): Record<string, string> | 'malformed' {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(openedPath(workspace), 'utf8'));
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    if (err instanceof SyntaxError) return 'malformed';
    throw err;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'malformed';
  const times: Record<string, string> = {};
  for (const [id, at] of Object.entries(parsed)) {
    if (typeof at === 'string' && !Number.isNaN(Date.parse(at))) Object.defineProperty(times, id, { value: at, enumerable: true, writable: true, configurable: true });
  }
  return times;
}

/** Each session's last open, by id; a file that cannot be read lists none, and is left as it is. */
export function lastOpenedTimes(workspace: string): Record<string, string> {
  try {
    const times = readTimes(workspace);
    return times === 'malformed' ? {} : times;
  } catch {
    return {};
  }
}

/**
 * Records that the user opened `id` at `at`; answers the time recorded. A
 * record that will not parse is moved aside and a fresh one started; one that
 * cannot be read at all (its mode, a folder in its place) is raised, nothing
 * written over it.
 */
export function markSessionOpened(workspace: string, id: string, at: Date = new Date(), logger: ILogger = defaultLogger): string {
  const stamp = at.toISOString();
  const file = openedPath(workspace);
  ensureStateDirIgnored(workspace);
  withFileLock(file, () => {
    let times = readTimes(workspace);
    if (times === 'malformed') {
      const aside = `${file}.${at.getTime()}.corrupt`;
      fs.renameSync(file, aside);
      logger.warn('sessionOpened', `${OPENED_FILE} is not valid JSON; moved aside to ${path.basename(aside)} rather than overwritten`);
      times = {};
    }
    Object.defineProperty(times, id, { value: stamp, enumerable: true, writable: true, configurable: true });
    writeFileAtomic(file, `${JSON.stringify(times, null, 2)}\n`);
  }, 'record the session open');
  return stamp;
}

/**
 * Whether every open since `since` is on record, as a trim must know before
 * it judges a session unopened: not while the record cannot be read, nor
 * while one moved aside at or after `since` may have held an open.
 */
export function opensRecordedSince(workspace: string, since: Date): boolean {
  try {
    if (readTimes(workspace) === 'malformed') return false;
  } catch {
    return false;
  }
  let names: string[];
  try {
    names = fs.readdirSync(getStateDir(workspace));
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
  return !names.some((name) => {
    const moved = MOVED_ASIDE.exec(name);
    return moved !== null && Number(moved[1]) >= since.getTime();
  });
}
