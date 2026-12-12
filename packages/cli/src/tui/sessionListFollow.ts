import { watchSessionList } from '@ordewell/core';
import type { Dispatch } from './inbound';

/*
 * A TUI that follows no session holds no socket, so the daemon's
 * `sessions_changed` cannot reach it: a pin made in the desktop or VS Code
 * would not move a row of its open /sessions picker. A local TUI hears the
 * workspace's pins and opens from the files instead, as VS Code does, and as
 * it hears the settings. A TUI on another machine has no such file here: it
 * hears the change on a session's socket, and with none open, by reading an
 * open picker's list again (pollSessionList).
 */

export interface SessionListFollow {
  /** Watches the workspace's pins and opens, if not watching already. Asked again each time a list is read, so a state folder made after launch is watched from the next read. */
  ensure(): void;
  dispose(): void;
}

export function followSessionList(
  workspace: string,
  dispatch: Dispatch,
  watch: typeof watchSessionList = watchSessionList,
): SessionListFollow {
  let watching: { dispose(): void } | undefined;
  let closed = false;
  return {
    ensure() {
      if (closed || watching) return;
      // The reducer reads the list again only while a session picker is open.
      watching = watch(workspace, () => dispatch({ type: 'sessionsChanged' }));
    },
    dispose() {
      closed = true;
      watching?.dispose();
      watching = undefined;
    },
  };
}

/** How long a remote TUI's open session picker waits before reading its list again. */
export const SESSION_LIST_POLL_MS = 3000;

/**
 * A TUI on another machine has no pins file here to watch, and one following
 * no session holds no socket for the daemon's `sessions_changed`. Each list
 * read that succeeded asks for one `sessionsChanged` a little later; the
 * reducer reads again only while a session picker is open, and that read asks
 * again, so the re-reading lasts as long as the picker and stops after a read
 * that failed.
 */
export function pollSessionList(dispatch: Dispatch, everyMs = SESSION_LIST_POLL_MS): SessionListFollow {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  return {
    ensure() {
      if (closed || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (!closed) dispatch({ type: 'sessionsChanged' });
      }, everyMs);
      // Never what keeps the process open.
      timer.unref?.();
    },
    dispose() {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}
