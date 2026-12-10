import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { FileText } from 'lucide-react';
import { EmptyState } from '@ordewell/ui/design';
import { discardDocument, DocxError, linkTarget, prepareDocument, showDocument } from '../docxDocument';
import { changedBytes, digestOf, type ChangedBytes } from '../live';
import { PreviewSkeleton, useWebLink } from '../shell';
import type { ViewerProps } from '../types';
import './docx.css';

/**
 * A Word document, read-only (docs/adr/surfaces/0064, Previews). docx-preview
 * lays it out as pages, and the pages live in a shadow root, so the
 * document's styles and the app's never meet. A link opens in the browser
 * through main, a web link only; a link to a place in the document scrolls
 * there. The document is drawn again when the window regains focus and the
 * file's bytes have changed, as the source view reloads a changed file.
 */

type Status = 'drawing' | 'drawn' | 'plain' | 'empty';

export default function DocxViewer({ path, file, readBytes, onError }: ViewerProps): JSX.Element {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const host = useRef<HTMLDivElement>(null);
  const root = useRef<ShadowRoot>();
  const [status, setStatus] = useState<Status>('drawing');
  // A refresh's bytes, held only until the next draw takes them: the shell keeps the first read, nothing keeps two.
  const fresh = useRef<ChangedBytes>();
  // The hash of what is drawn, which a focus asks the daemon against (live.ts).
  const shown = useRef<Promise<string>>();
  const [version, setVersion] = useState(0);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const web = useWebLink();
  const openWeb = useRef(web.open);
  openWeb.current = web.open;

  useLayoutEffect(() => {
    const el = host.current as HTMLDivElement;
    const shadow = el.shadowRoot ?? el.attachShadow({ mode: 'open' });
    root.current = shadow;
    const follow = (event: Event): void => {
      const anchor = event.target instanceof Element ? event.target.closest('a') : null;
      if (!anchor) return;
      // Nothing in the document navigates the window, whatever its link says.
      event.preventDefault();
      const target = linkTarget(anchor.getAttribute('href') ?? '');
      if (event.type !== 'click' || !target) return;
      if ('web' in target) openWeb.current(target.web);
      else (shadow.getElementById(target.anchor) ?? shadow.querySelector(`[name="${CSS.escape(target.anchor)}"]`))?.scrollIntoView({ block: 'start' });
    };
    shadow.addEventListener('click', follow);
    shadow.addEventListener('auxclick', follow);
    return () => {
      shadow.removeEventListener('click', follow);
      shadow.removeEventListener('auxclick', follow);
    };
  }, []);

  useEffect(() => {
    const shadow = root.current as ShadowRoot;
    if (file.kind !== 'bytes') {
      onErrorRef.current('This file could not be read as a Word document.');
      return undefined;
    }
    const data = fresh.current?.data ?? file.data;
    const hash = fresh.current?.hash ?? file.hash;
    fresh.current = undefined;
    shown.current = hash !== undefined ? Promise.resolve(hash) : digestOf(data);
    if (data.length === 0) {
      shadow.replaceChildren();
      setStatus('empty');
      return undefined;
    }
    let live = true;
    let hide: (() => void) | undefined;
    setStatus('drawing');
    prepareDocument(data).then(
      (prepared) => {
        if (!live) { discardDocument(prepared); return; }
        hide = showDocument(shadow, prepared);
        setStatus(prepared.plain ? 'plain' : 'drawn');
      },
      (error: unknown) => {
        if (live) onErrorRef.current(error instanceof DocxError ? error.message : 'This file is not a Word document the preview can read.');
      },
    );
    return () => {
      live = false;
      hide?.();
    };
  }, [file, version]);

  useEffect(() => {
    let live = true;
    const onFocus = (): void => {
      const drawn = shown.current;
      if (drawn === undefined) return;
      drawn.then((hash) => changedBytes(readBytes, path, hash)).then((read) => {
        if (!live || read === undefined) return;
        fresh.current = read;
        setVersion((at) => at + 1);
      }, () => { /* a file that went away keeps its last drawing */ });
    };
    window.addEventListener('focus', onFocus);
    return () => {
      live = false;
      window.removeEventListener('focus', onFocus);
    };
  }, [path, readBytes]);

  return (
    <div className="pv-docx">
      {web.notice}
      {status === 'plain' && <p className="pv-docx-note" role="status">Part of this document could not be laid out, so it is shown as plain text.</p>}
      {status === 'drawing' && <PreviewSkeleton label={`Drawing ${name}`} />}
      {status === 'empty' && (
        <div className="fv-state"><EmptyState icon={FileText} title="This document is empty" body={`${name} has no content to show.`} /></div>
      )}
      <div
        ref={host}
        className="pv-docx-document preview-foreign"
        role="document"
        aria-label={name}
        tabIndex={0}
        hidden={status === 'drawing' || status === 'empty'}
      />
    </div>
  );
}
