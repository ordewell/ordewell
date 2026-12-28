import { join } from 'node:path';
import { ensurePrivateDir, withFileLock } from '@ordewell/core';

/**
 * Runs `change`, which reads a file that every daemon of this computer shares
 * (ADR-0088) and writes it back, holding that file's lock, so that no daemon
 * writes over what another has just put in. These files only help notices
 * along: where the lock cannot be had, `change` runs without it.
 */
export function changeShared(dir: string, name: string, change: () => void): void {
  ensurePrivateDir(dir);
  let began = false;
  let done = false;
  try {
    withFileLock(join(dir, name), () => {
      began = true;
      change();
      done = true;
    }, `write ${name}`);
  } catch (error) {
    // Only the lock could not be removed: it goes stale by itself.
    if (done) return;
    if (began) throw error;
    change();
  }
}
