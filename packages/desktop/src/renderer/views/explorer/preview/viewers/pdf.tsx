import { uiText } from '@ordewell/core/plan-utils';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronDown, ChevronUp, MoveHorizontal, ZoomIn, ZoomOut } from 'lucide-react';
import { IconButton } from '@ordewell/ui/design';
import { Segmented } from '../../fileView';
import { openPdf, type PdfDocument, type PdfLink, type PdfPage, type PdfTask } from '../pdf/document';
import { changedBytes, digestOf } from '../live';
import { canvasRatio, fitWidth, MAX_SCALE, MIN_SCALE, pageAt, pagesToDraw, pageTops, PAD, zoomIn, zoomOut, type Size } from '../pdf/layout';
import type { ViewerProps } from '../types';
import '../pdf/pdf.css';

/**
 * A PDF, page under page, drawn by pdf.js (pdf/document.ts) at fit width
 * unless zoomed. Only the pages in view and one each side are drawn, each to a
 * canvas at the screen's pixel ratio with its text laid over it to select;
 * the rest keep their room empty, so a long document scrolls and its memory
 * stays that of a few pages. The tab's bytes go to pdf.js's worker, which
 * owns them from then on; looking back at the window reads the file again and
 * shows it anew if it changed.
 */

type Zoom = 'fit' | number;

interface Opened { doc: PdfDocument; sizes: Size[]; digest: string }

/** Buffers already moved to pdf.js's worker, which a second open (StrictMode's, say) cannot use again. */
const handedOver = new WeakSet<ArrayBuffer>();


const UNREADABLE = uiText('This file is not a readable PDF.');
const message = (error: unknown): string => (error instanceof Error ? error.message : UNREADABLE);

export default function PdfViewer({ path, file, readBytes, onError }: ViewerProps): JSX.Element {
  const [source, setSource] = useState(() => (file.kind === 'bytes' ? file.data : undefined));
  const [opened, setOpened] = useState<Opened>();
  const digest = useRef<string>();

  useEffect(() => {
    if (file.kind !== 'bytes') onError(UNREADABLE);
  }, [file.kind, onError]);

  useEffect(() => {
    if (!source) return;
    let live = true;
    // An open this effect started and has not handed on; once shown, the document is freed with what shows it.
    let pending: (() => Promise<void>) | undefined;
    void (async () => {
      try {
        let data = source;
        if (handedOver.has(data.buffer)) {
          const read = await readBytes(path);
          if (!live) return;
          if (read.kind !== 'bytes') throw new Error(UNREADABLE);
          data = read.data;
        }
        const hash = await digestOf(data);
        if (!live) return;
        const load = openPdf(data);
        handedOver.add(data.buffer);
        pending = load.destroy;
        const doc = await load.promise;
        const first = await doc.page(1).catch(() => { throw new Error(UNREADABLE); });
        if (!live) return;
        pending = undefined;
        digest.current = hash;
        setOpened({ doc, digest: hash, sizes: Array.from({ length: doc.pages }, () => ({ width: first.width, height: first.height })) });
      } catch (error) {
        if (live) onError(message(error));
      }
    })();
    return () => {
      live = false;
      void pending?.();
    };
  }, [source, path, readBytes, onError]);

  // Frees a document when another replaces it or the tab closes: its worker, the bytes, and every page pdf.js kept.
  useEffect(() => (opened ? () => { void opened.doc.destroy(); } : undefined), [opened]);

  // The file may change on disk while the window is in the background: look again when it comes back.
  useEffect(() => {
    let reading = false;
    const onFocus = (): void => {
      const shown = digest.current;
      if (reading || shown === undefined) return;
      reading = true;
      void (async () => {
        try {
          const read = await changedBytes(readBytes, path, shown);
          if (read) setSource(read.data);
        } catch { /* a file gone or refused keeps the pages already shown */ } finally {
          reading = false;
        }
      })();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [path, readBytes]);

  if (!opened) return <div className="pv-pdf pv-pdf-opening" role="status" aria-label={uiText('Opening the PDF')} aria-busy="true" />;
  return <PdfPages key={opened.digest} opened={opened} />;
}

function PdfPages({ opened }: { opened: Opened }): JSX.Element {
  const { doc } = opened;
  const scroller = useRef<HTMLDivElement>(null);
  const [sizes, setSizes] = useState(opened.sizes);
  const [zoom, setZoom] = useState<Zoom>('fit');
  const [view, setView] = useState<Size>({ width: 0, height: 0 });
  const [scrollTop, setScrollTop] = useState(0);
  const [current, setCurrent] = useState(1);
  const [notice, setNotice] = useState<string>();
  // Where a jump left the scroller: the scroll it causes is the jump's, not the reader's.
  const pinned = useRef<number>();
  // The page at the top and how far into it, kept across a zoom so the reader stays where they were.
  const anchor = useRef({ page: 1, into: 0 });

  const scale = zoom === 'fit' ? fitWidth(view.width, sizes) : zoom;
  const tops = useMemo(() => pageTops(sizes, scale), [sizes, scale]);
  const drawn = useMemo(() => pagesToDraw(sizes, scale, scrollTop, view.height, current), [sizes, scale, scrollTop, view.height, current]);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return undefined;
    const measure = (): void => setView({ width: element.clientWidth, height: element.clientHeight });
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // A new scale moves every page: put the anchored one back under the top edge.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const { page, into } = anchor.current;
    element.scrollTop = Math.max(0, tops[page - 1] + into * sizes[page - 1].height * scale - PAD);
    pinned.current = element.scrollTop;
    setScrollTop(element.scrollTop);
    // Only a change of scale re-anchors; a page's size settling is the same place.
  }, [scale]);

  const onScroll = (): void => {
    const element = scroller.current;
    if (!element) return;
    const top = element.scrollTop;
    setScrollTop(top);
    if (pinned.current !== undefined && Math.abs(top - pinned.current) <= 1) return;
    pinned.current = undefined;
    const page = pageAt(tops, top);
    anchor.current = { page, into: Math.max(0, (top + PAD - tops[page - 1]) / (sizes[page - 1].height * scale)) };
    setCurrent(page);
  };

  const goTo = useCallback((page: number): void => {
    const target = Math.min(doc.pages, Math.max(1, page));
    anchor.current = { page: target, into: 0 };
    setCurrent(target);
    const element = scroller.current;
    if (!element) return;
    element.scrollTop = Math.max(0, tops[target - 1] - PAD);
    pinned.current = element.scrollTop;
    setScrollTop(element.scrollTop);
  }, [doc.pages, tops]);

  const onSize = useCallback((page: number, size: Size): void => {
    setSizes((now) => {
      const was = now[page - 1];
      if (was.width === size.width && was.height === size.height) return now;
      const next = now.slice();
      next[page - 1] = size;
      return next;
    });
  }, []);

  const onLink = useCallback((link: PdfLink): void => {
    if ('page' in link) { goTo(link.page); return; }
    void window.ordewell.shell.openExternal(link.url).then(
      (result) => setNotice(result.ok ? undefined : result.message ?? uiText('That link did not open.')),
      () => setNotice(uiText('That link did not open.')),
    );
  }, [goTo]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const jump = { PageDown: current + 1, PageUp: current - 1, Home: 1, End: doc.pages }[event.key];
    if (jump === undefined) return;
    event.preventDefault();
    goTo(jump);
  };

  return (
    <div className="pv-pdf" onKeyDown={onKeyDown}>
      <div className="pv-pdf-bar" role="toolbar" aria-label="PDF">
        <Segmented label={uiText("Zoom")}>
          <IconButton icon={ZoomOut} label={uiText("Zoom out")} disabled={scale <= MIN_SCALE} onClick={() => setZoom(zoomOut(scale))} />
          <IconButton icon={MoveHorizontal} label={uiText('Fit width')} active={zoom === 'fit'} aria-pressed={zoom === 'fit'} onClick={() => setZoom('fit')} />
          <IconButton icon={ZoomIn} label={uiText("Zoom in")} disabled={scale >= MAX_SCALE} onClick={() => setZoom(zoomIn(scale))} />
        </Segmented>
        <span className="pv-pdf-zoom" aria-label={uiText('Zoom level')}>{Math.round(scale * 100)}%</span>
        {notice && <span className="pv-pdf-notice" role="alert">{notice}</span>}
        <span className="pv-pdf-spacer" />
        <Segmented label={uiText("Pages")}>
          <IconButton icon={ChevronUp} label={uiText("Previous page")} disabled={current <= 1} onClick={() => goTo(current - 1)} />
          <IconButton icon={ChevronDown} label={uiText("Next page")} disabled={current >= doc.pages} onClick={() => goTo(current + 1)} />
        </Segmented>
        <span className="pv-pdf-count" role="status" aria-label={`Page ${current} of ${doc.pages}`}>{uiText('{current} of {pages}', { current: current, pages: doc.pages })}</span>
      </div>
      {/* Focusable, so the arrow keys scroll it and PageUp, PageDown, Home and End move by page. */}
      <div ref={scroller} className="pv-pdf-scroll" tabIndex={0} aria-label={uiText('PDF pages')} onScroll={onScroll}>
        <div className="pv-pdf-pages">
          {sizes.map((size, i) => (
            <PdfPageView
              key={i + 1}
              doc={doc}
              page={i + 1}
              pages={doc.pages}
              size={size}
              scale={scale}
              drawn={drawn.has(i + 1)}
              onSize={onSize}
              onLink={onLink}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

interface PageViewProps {
  doc: PdfDocument;
  page: number;
  pages: number;
  size: Size;
  scale: number;
  drawn: boolean;
  onSize(page: number, size: Size): void;
  onLink(link: PdfLink): void;
}

/** One page's room, and while it is near the view its canvas, text and links. */
function PdfPageView({ doc, page, pages, size, scale, drawn, onSize, onLink }: PageViewProps): JSX.Element {
  const canvasHost = useRef<HTMLDivElement>(null);
  const textHost = useRef<HTMLDivElement>(null);
  const loaded = useRef<PdfPage>();
  const [links, setLinks] = useState<PdfLink[]>([]);
  const [failed, setFailed] = useState(false);

  // Leaving the view frees the page: its canvas's pixels, its text, and what pdf.js kept to draw it.
  useEffect(() => {
    if (!drawn) return undefined;
    return () => {
      const canvas = canvasHost.current?.querySelector('canvas');
      if (canvas) { canvas.width = 0; canvas.height = 0; }
      canvasHost.current?.replaceChildren();
      textHost.current?.replaceChildren();
      setLinks([]);
      loaded.current?.release();
      loaded.current = undefined;
    };
  }, [drawn, doc, page]);

  useEffect(() => {
    if (!drawn) return undefined;
    let live = true;
    const tasks: PdfTask[] = [];
    void (async () => {
      try {
        const proxy = loaded.current ?? await doc.page(page);
        if (!live) return;
        loaded.current = proxy;
        onSize(page, { width: proxy.width, height: proxy.height });
        // Drawn off to the side and swapped in, so a zoom never shows a blank page while it draws.
        const canvas = document.createElement('canvas');
        canvas.className = 'pv-pdf-canvas';
        canvas.setAttribute('aria-hidden', 'true');
        const drawing = proxy.render(canvas, scale, canvasRatio(proxy, scale, window.devicePixelRatio || 1));
        tasks.push(drawing);
        await drawing.promise;
        if (!live) { canvas.width = 0; return; }
        const old = canvasHost.current?.querySelector('canvas');
        if (old) { old.width = 0; old.height = 0; }
        canvasHost.current?.replaceChildren(canvas);
        setFailed(false);
        const text = textHost.current;
        if (text) {
          text.replaceChildren();
          const laying = proxy.text(text, scale);
          tasks.push(laying);
          // A page whose text does not lay out is still a page to look at.
          await laying.promise.catch(() => undefined);
        }
        const found = await proxy.links();
        if (live) setLinks(found);
      } catch {
        if (live) setFailed(true);
      }
    })();
    return () => {
      live = false;
      for (const task of tasks) task.cancel();
    };
  }, [drawn, doc, page, scale, onSize]);

  return (
    <section
      className="pv-pdf-page preview-foreign"
      aria-label={`Page ${page} of ${pages}`}
      style={{ width: size.width * scale, height: size.height * scale }}
    >
      <div ref={canvasHost} className="pv-pdf-canvas-host" />
      <div ref={textHost} className="pv-pdf-text textLayer" />
      {links.length > 0 && (
        <div className="pv-pdf-links">
          {links.map((link, i) => (
            <a
              key={i}
              className="pv-pdf-link"
              href={'url' in link ? link.url : `#page-${link.page}`}
              title={'url' in link ? link.url : `Page ${link.page}`}
              style={{ left: link.left * scale, top: link.top * scale, width: link.width * scale, height: link.height * scale }}
              onClick={(event) => { event.preventDefault(); onLink(link); }}
            >
              <span className="pv-pdf-link-label">{'url' in link ? `Open ${link.url}` : `Go to page ${link.page}`}</span>
            </a>
          ))}
        </div>
      )}
      {failed && <span className="pv-pdf-page-failed" role="alert">{uiText('This page could not be drawn.')}</span>}
    </section>
  );
}
