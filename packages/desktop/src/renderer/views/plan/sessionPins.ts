import { useCallback, useEffect, useSyncExternalStore } from 'react';

/** As main's cap: past this many pins in one workspace the earliest pinned is let go. */
const MAX_PINS = 50;

/**
 * The key a window's pins are kept under in this computer's prefs: its
 * folder's path, or for a remote folder `ssh://host/path`, as main keys the
 * window (ADR-0084 M5), since a remote path can equal a local one.
 */
export function pinKey(workspace: string, host?: string): string {
  return host === undefined ? workspace : `ssh://${host}${workspace.startsWith('/') ? '' : '/'}${workspace}`;
}

/**
 * Each key's pins as last read or written; absent until read. Pins live in
 * main's prefs file, not in the session, so no other surface (TUI, CLI, VS
 * Code) and no other reader of the session list sees them.
 */
const pinned = new Map<string, readonly string[]>();
const reading = new Map<string, Promise<void>>();
const listeners = new Map<string, Set<() => void>>();
const NONE: readonly string[] = [];

/** Tests start from no pins read. */
export function forgetSessionPins(): void {
  pinned.clear();
  reading.clear();
}

function changed(key: string): void {
  for (const listener of [...(listeners.get(key) ?? [])]) listener();
}

/** Reads the key's pins once; a read that failed is tried again by the next use, and leaves them unread meanwhile. */
function read(key: string): Promise<void> {
  const pending = reading.get(key);
  if (pending) return pending;
  const next = Promise.resolve()
    .then(() => window.ordewell.prefs.get())
    .then((prefs) => {
      const saved: unknown = prefs.sessionPins[key];
      pinned.set(key, Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : []);
      changed(key);
    })
    .catch(() => { reading.delete(key); });
  reading.set(key, next);
  return next;
}

/**
 * Pins `id`, or unpins it if pinned, keeping only the pins of sessions the
 * list still holds (`listed`): a session deleted since it was pinned is let go
 * here, on a change the user made, never on a read that may have missed it.
 * Pins it could not read are left alone rather than overwritten blind.
 */
async function toggle(key: string, id: string, listed: readonly string[]): Promise<void> {
  await read(key);
  const current = pinned.get(key);
  if (!current) return;
  const held = new Set(listed);
  const kept = current.filter((pin) => pin !== id && held.has(pin));
  const next = current.includes(id) ? kept : [...kept, id].slice(-MAX_PINS);
  pinned.set(key, next);
  changed(key);
  try {
    await window.ordewell.prefs.set('sessionPins', { [key]: [...next] });
  } catch {
    // main refused or failed the write: show what it holds.
    reading.delete(key);
    await read(key);
  }
}

/** The window's pinned session ids, and a toggle for one; no pins until they are read. */
export function useSessionPins(key: string): { pins: readonly string[]; toggle: (id: string, listed: readonly string[]) => Promise<void> } {
  const subscribe = useCallback((listener: () => void) => {
    const set = listeners.get(key) ?? new Set();
    set.add(listener);
    listeners.set(key, set);
    return () => { set.delete(listener); };
  }, [key]);
  const pins = useSyncExternalStore(subscribe, () => pinned.get(key) ?? NONE);
  useEffect(() => { void read(key); }, [key]);
  return { pins, toggle: useCallback((id: string, listed: readonly string[]) => toggle(key, id, listed), [key]) };
}
