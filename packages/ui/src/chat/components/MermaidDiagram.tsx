import React, { useContext, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import { sanitizeMermaidSvg } from '../../mermaid/sanitize';
import {
  getCachedMermaidSvg,
  MermaidContext,
  setCachedMermaidSvg,
  useDarkTheme,
  type MermaidRenderer,
} from '../mermaid';

const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;
const MIN_ZOOM = ZOOM_STEPS[0];
const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1];

export interface MermaidDiagramProps {
  /** Mermaid diagram source text. */
  source: string;
  /** Optional explicit renderer override; defaults to `MermaidContext`. */
  renderer?: MermaidRenderer | null;
  /** Optional explicit light/dark override; defaults to host theme detection. */
  dark?: boolean;
  /** Optional debounce delay (ms) before calling the renderer while streaming. */
  debounceMs?: number;
  /** Optional extra class name for the outer container. */
  className?: string;
}

function clampZoom(value: number): number {
  const clamped = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
  return Math.round(clamped * 100) / 100;
}

function nextZoomIn(current: number): number {
  return ZOOM_STEPS.find((step) => step > current * 1.001) ?? MAX_ZOOM;
}

function nextZoomOut(current: number): number {
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i--) {
    if (ZOOM_STEPS[i] < current * 0.999) return ZOOM_STEPS[i];
  }
  return MIN_ZOOM;
}

/**
 * View-only interactive Mermaid diagram frame with zoom/pan controls and clean
 * fallback to plain `<pre><code>` when syntax is invalid or rendering fails.
 */
export default function MermaidDiagram({
  source,
  renderer: rendererProp,
  dark: darkProp,
  debounceMs = 0,
  className,
}: MermaidDiagramProps): JSX.Element {
  const contextRenderer = useContext(MermaidContext);
  const renderer = rendererProp !== undefined ? rendererProp : contextRenderer;
  const dark = useDarkTheme(darkProp);

  const [svg, setSvg] = useState<string | null>(() => (
    renderer ? (getCachedMermaidSvg(renderer, source, dark) ?? null) : null
  ));
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);

  const stageRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number } | null>(null);

  useEffect(() => {
    if (!renderer) {
      setSvg(null);
      setFailed(false);
      return;
    }

    const cached = getCachedMermaidSvg(renderer, source, dark);
    if (cached !== undefined) {
      setSvg(cached);
      setFailed(false);
      return;
    }

    let cancelled = false;
    const invoke = (): void => {
      void renderer(source, { dark }).then(
        (raw) => {
          if (cancelled) return;
          const clean = sanitizeMermaidSvg(raw);
          if (!clean) {
            setSvg(null);
            setFailed(true);
            return;
          }
          setCachedMermaidSvg(renderer, source, dark, clean);
          setSvg(clean);
          setFailed(false);
        },
        () => {
          if (cancelled) return;
          setSvg(null);
          setFailed(true);
        },
      );
    };

    if (debounceMs > 0) {
      const timer = setTimeout(invoke, debounceMs);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }

    invoke();
    return () => {
      cancelled = true;
    };
  }, [renderer, source, dark, debounceMs]);

  // Attach a non-passive wheel listener so Ctrl/Meta + wheel zooms the diagram
  // without triggering browser zoom, while normal wheel keeps scrolling the host.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent): void => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      if (event.deltaY === 0) return;
      setZoom((prev) => clampZoom(event.deltaY < 0 ? prev * 1.15 : prev / 1.15));
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [svg]);

  if (!renderer || failed || svg === null) {
    return (
      <pre className={className ? `mermaid-fallback ${className}` : 'mermaid-fallback'}>
        <code className="language-mermaid">{source}</code>
      </pre>
    );
  }

  const handleZoomIn = (): void => setZoom((prev) => nextZoomIn(prev));
  const handleZoomOut = (): void => setZoom((prev) => nextZoomOut(prev));
  const handleReset = (): void => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === '+' || event.key === '=') handleZoomIn();
    else if (event.key === '-' || event.key === '_') handleZoomOut();
    else if (event.key === '0') handleReset();
    else return;
    event.preventDefault();
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    const stage = stageRef.current;
    if (!stage) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: pan.x,
      originY: pan.y,
    };
    setDragging(true);
    stage.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setPan({
      x: drag.originX + (event.clientX - drag.startX),
      y: drag.originY + (event.clientY - drag.startY),
    });
  };

  const endDrag = (event: PointerEvent<HTMLDivElement>): void => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    stageRef.current?.releasePointerCapture?.(event.pointerId);
  };

  const rootClass = className ? `mermaid-diagram ${className}` : 'mermaid-diagram';

  return (
    <div className={rootClass}>
      <div className="mermaid-toolbar" role="toolbar" aria-label="Diagram zoom controls">
        <span className="mermaid-zoom-label" role="status" aria-label="Zoom">
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          className="mermaid-btn"
          aria-label="Zoom out"
          title="Zoom out (-)"
          disabled={zoom <= MIN_ZOOM}
          onClick={handleZoomOut}
        >
          <ZoomOut size={14} strokeWidth={1.5} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="mermaid-btn"
          aria-label="Zoom in"
          title="Zoom in (+)"
          disabled={zoom >= MAX_ZOOM}
          onClick={handleZoomIn}
        >
          <ZoomIn size={14} strokeWidth={1.5} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="mermaid-btn"
          aria-label="Reset zoom"
          title="Reset zoom and fit (0)"
          onClick={handleReset}
        >
          <RotateCcw size={14} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>
      <div
        ref={stageRef}
        className={`mermaid-stage${dragging ? ' dragging' : ''}`}
        role="group"
        aria-label="Mermaid diagram"
        aria-keyshortcuts="+ - 0"
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <div
          className="mermaid-canvas"
          style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
    </div>
  );
}
