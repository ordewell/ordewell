import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { FileQuestion } from 'lucide-react';
import { EmptyState, Toolbar } from '@ordewell/ui/design';
import { useChangesOnDisk } from './live';
import type { ViewerProps } from './types';
import './media.css';

/**
 * What the image and video viewers share: the file's bytes kept fresh, a
 * blob: URL made from them and revoked with them, and the bar over the file.
 * Both draw the bytes only through the URL, so a file is never put in the DOM
 * as markup (an SVG's scripts never run) and never read from the local disk.
 */

export type Bytes = Uint8Array<ArrayBuffer>;

/** `img/logo.png` → `logo.png`. */
export function fileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function extensionOf(path: string): string {
  const name = fileName(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/**
 * The file's bytes, read again when the user comes back to the window and the
 * file on disk is no longer the one drawn (live.ts), as the text view is
 * (FileTab.tsx). A read that fails or is now over the cap keeps what is
 * drawn. An SVG's unsaved buffer, handed over as its text, is drawn as it is
 * and never replaced by the file on disk.
 */
export function useLiveBytes({ path, file, readBytes }: Pick<ViewerProps, 'path' | 'file' | 'readBytes'>): Bytes | undefined {
  const initial = useMemo(() => (file.kind === 'bytes' ? file.data : new TextEncoder().encode(file.text)), [file]);
  const [bytes, setBytes] = useState<Bytes | undefined>(initial);

  // A new file from the tab (another read) is drawn as it is.
  useEffect(() => { setBytes(initial); }, [initial]);

  useChangesOnDisk({ path, file, readBytes }, (read) => setBytes(read.data));

  return bytes;
}

/** A blob: URL of the bytes, revoked when they change or the viewer goes. Undefined until it is made. */
export function useBlobUrl(bytes: Bytes | undefined, type: string): string | undefined {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (bytes === undefined || bytes.length === 0) {
      setUrl(undefined);
      return undefined;
    }
    const made = URL.createObjectURL(new Blob([bytes], { type }));
    setUrl(made);
    return () => {
      URL.revokeObjectURL(made);
      setUrl((now) => (now === made ? undefined : now));
    };
  }, [bytes, type]);
  return url;
}

/** The bar over the file: what it is (pixels, length, size), then its controls at the end. */
export function MediaBar({ label, facts, children }: { label: string; facts: Array<string | undefined>; children?: ReactNode }): JSX.Element {
  const shown = facts.filter((fact): fact is string => fact !== undefined && fact !== '');
  return (
    <Toolbar label={label} className="pv-media-bar">
      <span className="pv-media-facts">
        {shown.map((fact) => <span key={fact} className="pv-media-fact">{fact}</span>)}
      </span>
      <span className="ow-toolbar-spacer" />
      {children}
    </Toolbar>
  );
}

/** A file with no bytes: nothing to decode, and nothing wrong. */
export function EmptyFile({ kind }: { kind: string }): JSX.Element {
  return (
    <div className="fv-state">
      <EmptyState icon={FileQuestion} title="This file is empty" body={`There is no ${kind} to show.`} />
    </div>
  );
}
