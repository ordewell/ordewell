import { useEffect, useState } from 'react';
import { previewFor } from '../registry';
import type { PreviewFile, ViewerProps } from '../types';

/**
 * The file the sheet viewer draws, read again when the user comes back to the
 * window, as the source is (FileTab.tsx) and the other viewers are: a file
 * changed on disk is drawn anew. Only while what is shown is the file on
 * disk: an unsaved buffer, which the preview of a CSV draws, stays as it is,
 * and the source says the file changed.
 */

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const decode = (data: Uint8Array): string => new TextDecoder('utf-8').decode(data);

export function useLiveSource({ path, file, readBytes }: Pick<ViewerProps, 'path' | 'file' | 'readBytes'>): PreviewFile {
  const [source, setSource] = useState<PreviewFile>(file);
  useEffect(() => { setSource(file); }, [file]);

  useEffect(() => {
    let live = true;
    const limit = previewFor(path)?.maxBytes ?? Number.POSITIVE_INFINITY;
    // What is on disk, kept as the very value shown so the file is held once; undefined while that is not known.
    let disk: string | Uint8Array | undefined = file.kind === 'bytes' ? file.data : undefined;
    if (file.kind === 'text') {
      void readBytes(path).then((read) => {
        if (live && read.kind === 'bytes' && decode(read.data) === file.text) disk = file.text;
      }, () => undefined);
    }
    const onFocus = (): void => {
      if (disk === undefined) return;
      void readBytes(path).then((read) => {
        if (!live || disk === undefined || read.kind !== 'bytes' || read.size > limit) return;
        const same = typeof disk === 'string' ? decode(read.data) === disk : sameBytes(disk, read.data);
        if (same) return;
        disk = read.data;
        setSource({ kind: 'bytes', data: read.data, contentType: read.contentType });
      }, () => { /* a file that went away is reported when the tab is next opened */ });
    };
    window.addEventListener('focus', onFocus);
    return () => {
      live = false;
      window.removeEventListener('focus', onFocus);
    };
  }, [file, path, readBytes]);

  return source;
}
