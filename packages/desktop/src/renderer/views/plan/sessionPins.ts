import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { callDaemon } from '../../session/daemon';

/**
 * The key a window's pins were kept under in this computer's prefs: its
 * folder's path, or for a remote folder `ssh://host/path`, as main keys the
 * window (ADR-0084 M5), since a remote path can equal a local one. The pins
 * themselves live with the workspace's daemon now; the key still tells one
 * window's list (and its old prefs entry) from another's.
 */
export function pinKey(workspace: string, host?: string): string {
  return host === undefined ? workspace : `ssh://${host}${workspace.startsWith('/') ? '' : '/'}${workspace}`;
}

/**
 * Each key's pins as last read or written; absent until read. The daemon
 * keeps one list per workspace, which every surface (TUI, VS Code, another
 * window) reads and changes through its routes; this is only this window's
 * copy, read again whenever the daemon says the list changed.
 */
const pinned = new Map<string, readonly string[]>();
const reading = new Map<string, Promise<void>>();
const listeners = new Map<string, Set<() => void>>();
/** The keys whose prefs pins the daemon has taken in, or that had none: asked about once per window's life. */
const migrated = new Set<string>();
const NONE: readonly string[] = [];

/** Tests start from no pins read. */
export function forgetSessionPins(): void {
  pinned.clear();
  reading.clear();
  migrated.clear();
}

function changed(key: string): void {
  for (const listener of [...(listeners.get(key) ?? [])]) listener();
}

/**
 * The pins this window's prefs kept before the daemon kept them, handed to the
 * daemon once and forgotten here only once it has them: a crash between the
 * two offers them again, which the daemon takes as already done. A failure
 * leaves them where they were, for the next read to offer.
 */
async function migrate(key: string, workspace: string): Promise<void> {
  if (migrated.has(key)) return;
  const saved: unknown = (await window.ordewell.prefs.get()).sessionPins[key];
  const ids = Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : [];
  if (ids.length > 0) {
    await callDaemon('sessions.migratePins', { workspace }, { source: `desktop:${key}`, pins: ids });
    await window.ordewell.prefs.set('sessionPins', { [key]: [] });
  }
  migrated.add(key);
}

/**
 * Reads the key's pins; a read that failed is tried again by the next use, and
 * leaves them unread meanwhile. `fresh`: the daemon said they changed, so a
 * read already under way, which may have been answered before the change, is
 * followed by another.
 */
function read(key: string, workspace: string, fresh = false): Promise<void> {
  const pending = reading.get(key);
  if (pending) return fresh ? pending.then(() => read(key, workspace)) : pending;
  const next = migrate(key, workspace)
    // Pins the prefs could not hand over yet are still the daemon's to show without them.
    .catch(() => undefined)
    .then(() => callDaemon('sessions.pins', { workspace }))
    .then(({ pins }) => {
      pinned.set(key, Array.isArray(pins) ? pins.filter((id): id is string => typeof id === 'string') : []);
      changed(key);
    })
    .catch(() => undefined)
    .finally(() => { if (reading.get(key) === next) reading.delete(key); });
  reading.set(key, next);
  return next;
}

/**
 * Pins `id`, or unpins it if pinned: the user's explicit choice, the only
 * thing that ever removes a pin. Pins it could not read are left alone, since
 * a click cannot then tell a pin from an unpin.
 */
async function toggle(key: string, workspace: string, id: string): Promise<void> {
  if (!pinned.has(key)) await read(key, workspace);
  const current = pinned.get(key);
  if (!current) return;
  const unpin = current.includes(id);
  pinned.set(key, unpin ? current.filter((pin) => pin !== id) : [...current, id]);
  changed(key);
  try {
    const { pins } = await callDaemon(unpin ? 'sessions.unpin' : 'sessions.pin', { id, workspace });
    pinned.set(key, pins);
    changed(key);
  } catch {
    // The daemon refused or failed the change: show what it holds.
    await read(key, workspace);
  }
}

/**
 * The window's pinned session ids, and a toggle for one; no pins until they
 * are read. `revision` moves when the daemon says the workspace's pins
 * changed (another surface pinned or unpinned), and reads them again.
 * `connected` says whether the daemon's socket is up: while it is down no
 * change is heard, so they are read again once it is back.
 */
export function useSessionPins(workspace: string, key: string, revision = 0, connected = true): { pins: readonly string[]; toggle: (id: string) => Promise<void> } {
  const subscribe = useCallback((listener: () => void) => {
    const set = listeners.get(key) ?? new Set();
    set.add(listener);
    listeners.set(key, set);
    return () => { set.delete(listener); };
  }, [key]);
  const pins = useSyncExternalStore(subscribe, () => pinned.get(key) ?? NONE);
  const wasConnected = useRef(connected);
  useEffect(() => {
    const back = connected && !wasConnected.current;
    wasConnected.current = connected;
    if (connected) void read(key, workspace, revision > 0 || back);
  }, [key, workspace, revision, connected]);
  return { pins, toggle: useCallback((id: string) => toggle(key, workspace, id), [key, workspace]) };
}
