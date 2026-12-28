import * as fs from 'fs';
import * as path from 'path';
import { getStateDir } from './fsHelpers';

/**
 * Where sessions keep their state, apart from the store that reads it: a
 * client that is no host (the desktop app's main process) finds a session's
 * lease here without loading the plan model the store brings with it.
 */

export const SESSIONS_SUBDIR = 'sessions';

export function getSessionsDir(baseDir?: string): string {
  return path.join(getStateDir(baseDir), SESSIONS_SUBDIR);
}

/**
 * A path segment for an id that came from outside — a session id from a URL,
 * a task id a planner wrote. A plain id is used as is; anything that could
 * climb out of its directory, or is not portable as a file name, is hex-encoded.
 */
export function idSegment(id: string): string {
  return /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(id) ? id : `~${Buffer.from(id, 'utf-8').toString('hex')}`;
}

/**
 * Whether what is kept beside a session's file is under exactly this id. A disk
 * that ignores letter case opens another session's folder for an id in the
 * wrong case, so a delete asks this before it touches one.
 */
export function hasOwnDataDir(sessionId: string, baseDir?: string): boolean {
  try {
    return fs.readdirSync(getSessionsDir(baseDir)).includes(idSegment(sessionId));
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}
