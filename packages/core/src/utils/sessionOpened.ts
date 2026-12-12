import * as fs from 'fs';
import * as path from 'path';
import { ensureStateDirIgnored, getStateDir, writeFileAtomic } from './fsHelpers';

/**
 * When the user last opened each session of a workspace, as a surface says
 * through the daemon's open route. Kept apart from the session files on
 * purpose: every save stamps a session's `updatedAt`, and a save rewrites its
 * whole meta, so a time kept there would move with saves no one opened, or be
 * lost to the next save of a session another host holds.
 */

const OPENED_FILE = 'opened.json';

function openedPath(workspace: string): string {
  return path.join(getStateDir(workspace), OPENED_FILE);
}

/** Each session's last open, by id; an unreadable file reads as none opened, and the next open writes a fresh one. */
export function lastOpenedTimes(workspace: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(openedPath(workspace), 'utf8'));
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  const times: Record<string, string> = {};
  for (const [id, at] of Object.entries(parsed)) {
    if (typeof at === 'string' && !Number.isNaN(Date.parse(at))) Object.defineProperty(times, id, { value: at, enumerable: true, writable: true, configurable: true });
  }
  return times;
}

/** Records that the user opened `id` now; answers the time recorded. One step on the daemon's thread, as a pin is. */
export function markSessionOpened(workspace: string, id: string, at: Date = new Date()): string {
  const times = lastOpenedTimes(workspace);
  const stamp = at.toISOString();
  Object.defineProperty(times, id, { value: stamp, enumerable: true, writable: true, configurable: true });
  ensureStateDirIgnored(workspace);
  writeFileAtomic(openedPath(workspace), `${JSON.stringify(times, null, 2)}\n`);
  return stamp;
}
