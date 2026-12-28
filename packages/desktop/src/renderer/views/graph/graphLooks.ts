import type { DaemonHost } from '../../session/DaemonHost';

/** How a session's graph was last looked at: which picture, and the card that stood first in view with its place there. */
export interface GraphLook {
  whole: boolean;
  /** Null where it had not been scrolled, so it opens at the present work. */
  at: { id: string; left: number; top: number } | null;
}

const looks = new WeakMap<DaemonHost, Map<string | null, GraphLook>>();

/** The graph is drawn only while its tab is in front: this brings it back as it was left, for as long as the window is open. */
export function graphLooks(host: DaemonHost): Map<string | null, GraphLook> {
  let mine = looks.get(host);
  if (!mine) looks.set(host, mine = new Map());
  return mine;
}
