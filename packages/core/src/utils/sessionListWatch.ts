import * as fs from 'fs';
import * as path from 'path';
import { getStateDir } from './fsHelpers';

/**
 * Hears a workspace's pins (`pins.json`) or opens (`opened.json`) change on
 * disk, whoever wrote them. The daemon tells its sockets of its own writes as
 * it makes them (`sessions_changed`); this is how the rest is heard: VS Code,
 * which runs core in its own process and holds no daemon socket, and the
 * daemon itself, for what VS Code wrote.
 */

export type SessionListChange = 'pins' | 'opened';

const FILES: Readonly<Record<SessionListChange, string>> = { pins: 'pins.json', opened: 'opened.json' };

/** One save is several events (the temp file, the rename): heard once they settle. */
const SETTLE_MS = 50;

function stamp(file: string): string {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  } catch {
    return 'none';
  }
}

/**
 * Undefined, watching nothing, for a folder with no state folder yet: a
 * picker opened there creates none, and has no session to pin. A caller that
 * wants to hear the first pins asks again once there is one.
 */
export function watchSessionList(workspace: string, listener: (change: SessionListChange) => void): { dispose(): void } | undefined {
  const dir = getStateDir(workspace);
  const changes = Object.keys(FILES) as SessionListChange[];
  const seen = new Map(changes.map((change) => [change, stamp(path.join(dir, FILES[change]))]));
  let timer: NodeJS.Timeout | undefined;
  let dead = false;
  let watcher: fs.FSWatcher;
  try {
    watcher = fs.watch(dir, (_event, name) => {
      if (dead) return;
      // macOS can name the watched directory rather than the replaced file.
      if (name && !changes.some((change) => FILES[change] === name) && name !== path.basename(dir)) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        for (const change of changes) {
          const now = stamp(path.join(dir, FILES[change]));
          if (now === seen.get(change)) continue;
          seen.set(change, now);
          listener(change);
        }
      }, SETTLE_MS);
    });
  } catch {
    // No watch to be had (no such folder, no handles left): the list is read afresh each time it is opened all the same.
    return undefined;
  }
  const stop = (): void => {
    if (dead) return;
    dead = true;
    clearTimeout(timer);
    try {
      watcher.close();
    } catch {
      // Already unusable.
    }
  };
  // An 'error' with no listener takes the whole process down; a lost watch is not worth that.
  watcher.on('error', stop);
  return { dispose: stop };
}
