import * as fs from 'fs';
import * as path from 'path';
import { getSessionsDir, type KnownProject } from '@ordewell/core';

/**
 * The folders this computer has saved sessions in, the last used first: what a
 * phone may start a session in. A saved session is what counts, not an
 * `.ordewell` folder, which a pin or a leftover makes too: a session's file is
 * written by the daemon alone, so a phone cannot make a folder a project.
 *
 * Judged by the files' names and times: a session can be megabytes, and this
 * is asked for on every start.
 */
export function knownProjects(folders: Iterable<string>): KnownProject[] {
  const found: { path: string; at: number }[] = [];
  for (const folder of new Set(folders)) {
    const at = path.isAbsolute(folder) ? lastSaved(getSessionsDir(folder)) : undefined;
    if (at !== undefined) found.push({ path: folder, at });
  }
  return found
    .sort((a, b) => b.at - a.at || (a.path < b.path ? -1 : 1))
    .map(({ path: folder, at }) => ({ path: folder, lastUsedAt: new Date(at).toISOString() }));
}

function lastSaved(sessions: string): number | undefined {
  let latest: number | undefined;
  try {
    for (const entry of fs.readdirSync(sessions, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      latest = Math.max(latest ?? 0, fs.statSync(path.join(sessions, entry.name)).mtimeMs);
    }
  } catch {
    // Gone, or not to be read: no project of anyone's.
  }
  return latest;
}
