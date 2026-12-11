import { watchSessionList } from '@ordewell/core';
import type { Dispatch } from './inbound';

/*
 * A TUI that follows no session holds no socket, so the daemon's
 * `sessions_changed` cannot reach it: a pin made in the desktop or VS Code
 * would not move a row of its open /sessions picker. A local TUI hears the
 * workspace's pins and opens from the files instead, as VS Code does, and as
 * it hears the settings. A TUI on another machine has no such file here; it
 * hears the change only on a session's socket.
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
