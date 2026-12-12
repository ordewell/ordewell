import { useEffect, useState } from 'react';
import { useChangesOnDisk } from '../live';
import type { PreviewFile, ViewerProps } from '../types';

/**
 * The file the sheet viewer draws, read again when the user comes back to the
 * window and the file on disk is no longer the one shown (live.ts), as the
 * source is (FileTab.tsx) and the other viewers are. Only while what is shown
 * is the file on disk: an unsaved buffer, which the preview of a CSV draws,
 * stays as it is, and the source says the file changed.
 */
export function useLiveSource({ path, file, readBytes }: Pick<ViewerProps, 'path' | 'file' | 'readBytes'>): PreviewFile {
  const [source, setSource] = useState<PreviewFile>(file);
  useEffect(() => { setSource(file); }, [file]);
  useChangesOnDisk({ path, file, readBytes }, (read) => setSource({ kind: 'bytes', data: read.data, contentType: read.contentType, hash: read.hash }));
  return source;
}
