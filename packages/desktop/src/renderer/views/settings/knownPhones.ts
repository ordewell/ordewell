import { windowStore } from '../../session/desktopHostEnv';

/** Phones the user was told of and has seen to, on whichever computer: an id is random, so it names one phone anywhere. */
const KEY = 'ordewell.knownPhones';
/** Many times the phones a computer may have: the oldest are long gone. */
const KEPT = 200;
const listeners = new Set<() => void>();

/** Read each time: another window may have added to it. */
export function knownPhones(): ReadonlySet<string> {
  try {
    const kept: unknown = JSON.parse(windowStore.get(KEY) ?? '[]');
    return new Set(Array.isArray(kept) ? kept.filter((id): id is string => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

export function knowPhone(id: string): void {
  windowStore.set(KEY, JSON.stringify([...knownPhones(), id].slice(-KEPT)));
  for (const listener of listeners) listener();
}

export function onKnownPhone(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
