import { uiText } from '@ordewell/core/plan-utils';
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { ZoomIn, ZoomOut } from 'lucide-react';
import { Button, IconButton } from '@ordewell/ui/design';
import { formatSize } from '../../fileView';
import { EmptyFile, extensionOf, fileName, MediaBar, useBlobUrl, useLiveBytes } from '../media';
import type { ViewerProps } from '../types';

/**
 * An image, from a blob: URL of its bytes in an <img>: an SVG too, so its
 * scripts never run and it reaches nothing outside itself. It opens fitted to
 * the view, centred, over a checkerboard that shows its transparency; the bar
 * zooms it, and so do +, - and 0 while it has focus. Zoomed past the view, it
 * scrolls and drags.
 */

/** By extension: the daemon calls an SVG text, and <img> draws one only as image/svg+xml. */
const TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
};

/** The zoom levels the buttons and keys step through. */
const STEPS = [0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8, 12, 16];
const MIN = STEPS[0] as number;
const MAX = STEPS[STEPS.length - 1] as number;

type Zoom = 'fit' | number;

interface Size { width: number; height: number }

export default function ImageViewer({ path, file, readBytes, onError }: ViewerProps): JSX.Element {
  const bytes = useLiveBytes({ path, file, readBytes });
  const name = fileName(path);
  const url = useBlobUrl(bytes, TYPES[extensionOf(path)] ?? (file.kind === 'bytes' ? file.contentType : ''));
  const [natural, setNatural] = useState<Size>();
  const [zoom, setZoom] = useState<Zoom>('fit');
  const stage = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  // Where the view's centre was in the image before a zoom, kept there after it.
  const anchor = useRef<{ x: number; y: number }>();
  const drag = useRef<{ x: number; y: number; left: number; top: number; pointer: number }>();

  useLayoutEffect(() => {
    const el = stage.current;
    const at = anchor.current;
    anchor.current = undefined;
    if (!el || !at) return;
    el.scrollLeft = at.x * el.scrollWidth - el.clientWidth / 2;
    el.scrollTop = at.y * el.scrollHeight - el.clientHeight / 2;
  }, [zoom]);

  if (bytes !== undefined && bytes.length === 0) return <EmptyFile kind="image" />;

  /** The scale the image is drawn at: a fitted one's is what the view made of it. */
  const scaleNow = (): number => {
    if (zoom !== 'fit') return zoom;
    const drawn = image.current?.clientWidth ?? 0;
    return natural && natural.width > 0 && drawn > 0 ? drawn / natural.width : 1;
  };
  const zoomTo = (next: Zoom): void => {
    const el = stage.current;
    if (el && el.scrollWidth > 0 && el.scrollHeight > 0) {
      anchor.current = {
        x: (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth,
        y: (el.scrollTop + el.clientHeight / 2) / el.scrollHeight,
      };
    }
    setZoom(next);
  };
  const scale = scaleNow();
  const sized = natural !== undefined && natural.width > 0 && natural.height > 0;
  const zoomIn = (): void => zoomTo(STEPS.find((step) => step > scale * 1.001) ?? MAX);
  const zoomOut = (): void => zoomTo([...STEPS].reverse().find((step) => step < scale * 0.999) ?? MIN);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!sized || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === '+' || event.key === '=') zoomIn();
    else if (event.key === '-' || event.key === '_') zoomOut();
    else if (event.key === '0') zoomTo('fit');
    else if (event.key === '1') zoomTo(1);
    else return;
    event.preventDefault();
  };

  const pannable = (el: HTMLDivElement): boolean => el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight;
  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    const el = stage.current;
    if (!el || event.button !== 0 || !pannable(el)) return;
    drag.current = { x: event.clientX, y: event.clientY, left: el.scrollLeft, top: el.scrollTop, pointer: event.pointerId };
    el.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const el = stage.current;
    const from = drag.current;
    if (!el || !from || from.pointer !== event.pointerId) return;
    el.scrollLeft = from.left - (event.clientX - from.x);
    el.scrollTop = from.top - (event.clientY - from.y);
  };
  const endDrag = (event: PointerEvent<HTMLDivElement>): void => {
    if (drag.current?.pointer !== event.pointerId) return;
    drag.current = undefined;
    stage.current?.releasePointerCapture?.(event.pointerId);
  };

  const fitted = zoom === 'fit' || !sized;
  const style = fitted || !natural ? undefined : { width: natural.width * zoom, height: natural.height * zoom };

  return (
    <div className="pv-media pv-image">
      <MediaBar
        label={uiText("Image")}
        facts={[sized ? uiText('{width} × {height} px', { width: natural.width, height: natural.height }) : undefined, bytes ? formatSize(bytes.length) : undefined]}
      >
        <span className="pv-image-zoom" role="status" aria-label={uiText("Zoom")}>{fitted ? 'Fit' : `${Math.round(scale * 100)}%`}</span>
        <IconButton icon={ZoomOut} label={uiText('Zoom out (-)')} disabled={!sized || scale <= MIN} onClick={zoomOut} />
        <IconButton icon={ZoomIn} label={uiText('Zoom in (+)')} disabled={!sized || scale >= MAX} onClick={zoomIn} />
        <Button size="sm" variant="ghost" title={uiText('Fit to the view (0)')} aria-pressed={fitted} disabled={!sized} onClick={() => zoomTo('fit')}>{uiText('Fit')}</Button>
        <Button size="sm" variant="ghost" title={uiText('Actual size (1)')} aria-pressed={!fitted && zoom === 1} disabled={!sized} onClick={() => zoomTo(1)}>100%</Button>
      </MediaBar>
      <div
        ref={stage}
        className={`pv-image-stage${fitted ? ' pv-image-fitted' : ' pv-image-zoomed'}`}
        role="group"
        aria-label={uiText('{name}, image', { name })}
        aria-keyshortcuts="+ - 0 1"
        tabIndex={0}
        onKeyDown={onKeyDown}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        {url && (
          <img
            ref={image}
            key={url}
            className="pv-image-img preview-foreign"
            src={url}
            alt={name}
            style={style}
            draggable={false}
            onLoad={(event) => setNatural({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
            onError={() => onError(uiText('This image could not be decoded. It may be damaged, or in a format this app cannot show.'))}
          />
        )}
      </div>
    </div>
  );
}
