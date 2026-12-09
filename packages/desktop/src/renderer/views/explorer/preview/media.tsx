import { useEffect, useRef, useState, type ReactNode } from 'react';
import { FileQuestion } from 'lucide-react';
import { EmptyState, Toolbar } from '@ordewell/ui/design';
import { previewFor } from './registry';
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

function sameBytes(a: Bytes, b: Bytes): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * The file's bytes, read again when the user comes back to the window, as the
 * text view is (FileTab.tsx): a file changed on disk is drawn anew. The newer
 * bytes replace the older only when they differ, and a read that fails or is
 * now over the cap keeps what is drawn.
 */
export function useLiveBytes({ path, file, readBytes }: Pick<ViewerProps, 'path' | 'file' | 'readBytes'>): Bytes | undefined {
  const initial = file.kind === 'bytes' ? file.data : undefined;
  const [bytes, setBytes] = useState<Bytes | undefined>(initial);
  const current = useRef(bytes);
  current.current = bytes;

  // A new file from the tab (another read) is drawn as it is.
  useEffect(() => { setBytes(initial); }, [initial]);

  useEffect(() => {
    let live = true;
    const limit = previewFor(path)?.maxBytes ?? Number.POSITIVE_INFINITY;
    const onFocus = (): void => {
      void readBytes(path).then((read) => {
        if (!live || read.kind !== 'bytes' || read.size > limit) return;
        const now = current.current;
        if (now === undefined || !sameBytes(now, read.data)) setBytes(read.data);
      }, () => { /* the tab reports a file that went away when it is next opened */ });
    };
    window.addEventListener('focus', onFocus);
    return () => {
      live = false;
      window.removeEventListener('focus', onFocus);
    };
  }, [path, readBytes]);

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
