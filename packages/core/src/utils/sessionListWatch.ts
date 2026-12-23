import * as fs from 'fs';
import * as path from 'path';
import { getStateDir } from './fsHelpers';

/**
 * Hears a workspace's pins (`pins.json`) or opens (`opened.json`) change on
 * disk, whoever wrote them. The daemon tells its sockets of its own writes as
 * it makes them (`sessions_changed`); this is how the rest is heard: VS Code,
 * which runs core in its own process and holds no daemon socket, and the
 * daemon itself, for what VS Code or another daemon wrote.
 */

export type SessionListChange = 'pins' | 'opened';

const FILES: Readonly<Record<SessionListChange, string>> = { pins: 'pins.json', opened: 'opened.json' };

/** One save is several events (the temp file, the rename): heard once they settle. */
const SETTLE_MS = 50;
/**
 * When a new watch looks at the files without being told to, as the settings
 * watch does (`WATCH_CATCH_UP_MS` in SettingsService): macOS arms a directory
 * watch in the background, tens of milliseconds after `fs.watch` returns and
 * past a second on a loaded machine, and never reports a save made before that.
 */
const CATCH_UP_MS = [500, 2_000, 10_000];
/** How often a workspace with no state folder yet is looked at for one. */
const FOLDER_POLL_MS = 1_000;

function stamp(file: string): string {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  } catch {
    return 'none';
  }
}

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Undefined, watching nothing, only when no watch can be had (no handles
 * left). A workspace with no state folder yet is looked at for one each
 * {@link FOLDER_POLL_MS}: a picker opened there creates none, and another
 * process (VS Code, another daemon) may be the first to pin, making the folder
 * and the file at once. Once the folder is there its files are watched, and
 * whatever came with it is heard as any later change. A look, not a watch of
 * the workspace: that would wake for every file saved at its top, and on
 * macOS a watch started a moment before the folder is made can miss it.
 */
export function watchSessionList(workspace: string, listener: (change: SessionListChange) => void): { dispose(): void } | undefined {
  const dir = getStateDir(workspace);
  const changes = Object.keys(FILES) as SessionListChange[];
  const seen = new Map(changes.map((change) => [change, stamp(path.join(dir, FILES[change]))]));
  let timer: NodeJS.Timeout | undefined;
  let looking: NodeJS.Timeout | undefined;
  let dead = false;
  let watcher: fs.FSWatcher | undefined;
  let catchUps: NodeJS.Timeout[] = [];

  const look = (): void => {
    for (const change of changes) {
      const now = stamp(path.join(dir, FILES[change]));
      if (now === seen.get(change)) continue;
      seen.set(change, now);
      listener(change);
    }
  };
  const settle = (): void => {
    clearTimeout(timer);
    timer = setTimeout(look, SETTLE_MS);
  };
  const stop = (): void => {
    if (dead) return;
    dead = true;
    clearTimeout(timer);
    for (const catchUp of catchUps) clearTimeout(catchUp);
    clearInterval(looking);
    try {
      watcher?.close();
    } catch {
      // Already unusable.
    }
  };
  const watch = (): boolean => {
    try {
      watcher = fs.watch(dir, (_event, name) => {
        if (dead) return;
        // macOS can name the watched directory rather than the replaced file.
        if (name && !changes.some((change) => FILES[change] === name) && name !== path.basename(dir)) return;
        settle();
      });
    } catch {
      return false;
    }
    // An 'error' with no listener takes the whole process down; a lost watch is not worth that.
    watcher.on('error', stop);
    catchUps = CATCH_UP_MS.map((ms) => setTimeout(look, ms));
    // A look at the files is no reason to keep a process alive.
    for (const catchUp of catchUps) catchUp.unref();
    return true;
  };

  if (isDirectory(dir)) return watch() ? { dispose: stop } : undefined;
  looking = setInterval(() => {
    if (dead || !isDirectory(dir)) return;
    clearInterval(looking);
    looking = undefined;
    if (watch()) settle();
    else stop();
  }, FOLDER_POLL_MS);
  // A look for a folder is no reason to keep a process alive.
  looking.unref();
  return { dispose: stop };
}
