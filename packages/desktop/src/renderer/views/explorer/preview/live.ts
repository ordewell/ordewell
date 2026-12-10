import { useEffect, useRef } from 'react';
import type { FileBytes } from '../../../files/api';
import { previewFor } from './registry';
import type { PreviewFile, ViewerProps } from './types';

/**
 * How a viewer learns that its file changed on disk while the window was in
 * the background, as the source view does on focus (FileTab.tsx). It asks
 * the daemon with the hash of what it shows, and the daemon answers
 * `unchanged` without the bytes while that is still the file, so a focus
 * sends no file across the bridge for nothing.
 */

export type ChangedBytes = Extract<FileBytes, { kind: 'bytes' }> & { hash: string };

/** The sha256 of bytes, as the daemon writes a file's hash. */
export async function digestOf(data: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The hash of what a viewer was handed, undefined for an unsaved buffer. */
export async function hashOf(file: PreviewFile): Promise<string | undefined> {
  if (file.hash !== undefined) return file.hash;
  return file.kind === 'bytes' ? digestOf(file.data) : undefined;
}

/**
 * The file's bytes when they are no longer those hashing to `shown`, at most
 * `limit` of them; undefined when they are, or the read has no bytes to give.
 */
export async function changedBytes(readBytes: ViewerProps['readBytes'], path: string, shown: string, limit = Number.POSITIVE_INFINITY): Promise<ChangedBytes | undefined> {
  const read = await readBytes(path, shown);
  if (read.kind !== 'bytes' || read.size > limit) return undefined;
  // A daemon that sent the bytes anyway, as one older than `unlessHash` does, is told apart by their hash.
  const hash = read.hash ?? await digestOf(read.data);
  return hash === shown ? undefined : { ...read, hash };
}

/**
 * Calls `onChanged` with the file's newer bytes when the window regains focus
 * and the file on disk is no longer the one shown, up to its viewer's cap. A
 * read that fails or is over the cap keeps what is shown, and a file shown
 * from an unsaved buffer is never replaced: the source says it changed.
 */
export function useChangesOnDisk({ path, file, readBytes }: Pick<ViewerProps, 'path' | 'file' | 'readBytes'>, onChanged: (read: ChangedBytes) => void): void {
  const callback = useRef(onChanged);
  callback.current = onChanged;
  useEffect(() => {
    let live = true;
    // Worked out on the first focus, as only bytes without the daemon's hash need hashing here.
    let shown: Promise<string | undefined> | undefined;
    const limit = previewFor(path)?.maxBytes ?? Number.POSITIVE_INFINITY;
    const onFocus = (): void => {
      void (async () => {
        shown ??= hashOf(file);
        const hash = await shown;
        const read = hash === undefined ? undefined : await changedBytes(readBytes, path, hash, limit);
        if (!live || read === undefined) return;
        shown = Promise.resolve(read.hash);
        callback.current(read);
      })().catch(() => { /* a file that went away is reported when the tab is next opened */ });
    };
    window.addEventListener('focus', onFocus);
    return () => {
      live = false;
      window.removeEventListener('focus', onFocus);
    };
  }, [file, path, readBytes]);
}
