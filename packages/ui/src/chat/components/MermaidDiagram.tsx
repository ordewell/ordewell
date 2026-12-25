import React, { useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import { sanitizeMermaidSvg } from '../../mermaid/sanitize';
import {
  getCachedMermaidSvg,
  MermaidContext,
  setCachedMermaidSvg,
  useDarkTheme,
  type MermaidRenderer,
} from '../mermaid';

const BASE_ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;
const MIN_ZOOM = BASE_ZOOM_STEPS[0];
const BASE_MAX_ZOOM = BASE_ZOOM_STEPS[BASE_ZOOM_STEPS.length - 1];

export interface MermaidDiagramProps {
  /** Mermaid diagram source text. */
  source: string;
  /** Optional explicit renderer override; defaults to `MermaidContext`. */
  renderer?: MermaidRenderer | null;
  /** Optional explicit light/dark override; defaults to host theme detection. */
  dark?: boolean;
  /** Optional debounce delay (ms) before calling the renderer while streaming. */
  debounceMs?: number;
  /** The source may still be growing: a failed render keeps the last diagram instead of falling back to code. */
  incomplete?: boolean;
  /** Optional extra class name for the outer container. */
  className?: string;
}

function buildZoomSteps(maxZoom: number): number[] {
  const steps: number[] = [...BASE_ZOOM_STEPS];
  let next = BASE_MAX_ZOOM * 2;
  while (next < maxZoom * 0.999) {
    steps.push(next);
    next *= 2;
  }
  if (maxZoom > BASE_MAX_ZOOM * 1.001) {
    steps.push(maxZoom);
  }
  return steps;
}

function clampZoom(value: number, maxZoom: number): number {
  const clamped = Math.min(maxZoom, Math.max(MIN_ZOOM, value));
  return Math.round(clamped * 100) / 100;
}

function nextZoomIn(current: number, maxZoom: number): number {
  const steps = buildZoomSteps(maxZoom);
  return steps.find((step) => step > current * 1.001) ?? maxZoom;
}

function nextZoomOut(current: number, maxZoom: number): number {
  const steps = buildZoomSteps(maxZoom);
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i] < current * 0.999) return steps[i];
  }
  return MIN_ZOOM;
}

function readViewBoxWidth(svgEl: SVGSVGElement): number | null {
  const raw = svgEl.getAttribute('viewBox');
  if (!raw) return null;
  const parts = raw.trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 4 || !Number.isFinite(parts[2]) || parts[2] <= 0) return null;
  return parts[2];
}

/** The zoom limit, or null while the diagram has no width to measure (a hidden tab). */
function computeMaxZoom(svgEl: SVGSVGElement, currentZoom: number): number | null {
  const viewBoxWidth = readViewBoxWidth(svgEl);
  if (viewBoxWidth === null) return BASE_MAX_ZOOM;
  const rectWidth = svgEl.getBoundingClientRect().width;
  const fittedWidth = rectWidth > 0 && currentZoom > 0
    ? rectWidth / currentZoom
    : svgEl.clientWidth;
  if (!Number.isFinite(fittedWidth) || fittedWidth <= 0) return null;
  return Math.round(Math.max(BASE_MAX_ZOOM, (2 * viewBoxWidth) / fittedWidth) * 100) / 100;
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
  incomplete = false,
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
  const [maxZoom, setMaxZoom] = useState<number>(BASE_MAX_ZOOM);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const maxZoomRef = useRef(maxZoom);
  maxZoomRef.current = maxZoom;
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
    const fail = (): void => {
      if (incomplete) return;
      setSvg(null);
      setFailed(true);
    };
    const invoke = (): void => {
      void renderer(source, { dark }).then(
        (raw) => {
          if (cancelled) return;
          const clean = sanitizeMermaidSvg(raw);
          if (!clean) {
            fail();
            return;
          }
          setCachedMermaidSvg(renderer, source, dark, clean);
          setSvg(clean);
          setFailed(false);
        },
        () => {
          if (!cancelled) fail();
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
  }, [renderer, source, dark, debounceMs, incomplete]);

  // Very wide diagrams shrink well below natural size at 100% fit, so raise their
  // zoom cap to twice natural width; re-measure whenever the stage resizes.
  useLayoutEffect(() => {
    if (!svg) {
      setMaxZoom(BASE_MAX_ZOOM);
      return;
    }
    const measure = (): void => {
      const svgEl = canvasRef.current?.querySelector('svg');
      const nextMax = svgEl ? computeMaxZoom(svgEl, zoomRef.current) : BASE_MAX_ZOOM;
      // Hosts hide unselected tabs with display: none; keep the reader's zoom until it is shown again.
      if (nextMax === null) return;
      setMaxZoom(nextMax);
      setZoom((prev) => (prev > nextMax ? nextMax : prev));
    };
    measure();
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [svg]);

  // Attach a non-passive wheel listener so Ctrl/Meta + wheel zooms the diagram
  // without triggering browser zoom, while normal wheel keeps scrolling the host.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent): void => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      if (event.deltaY === 0) return;
      setZoom((prev) => clampZoom(event.deltaY < 0 ? prev * 1.15 : prev / 1.15, maxZoomRef.current));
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

  const handleZoomIn = (): void => setZoom((prev) => nextZoomIn(prev, maxZoomRef.current));
  const handleZoomOut = (): void => setZoom((prev) => nextZoomOut(prev, maxZoomRef.current));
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
    // preventDefault below also cancels the focus a click gives, which the zoom keys need.
    stage.focus({ preventScroll: true });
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
          disabled={zoom >= maxZoom}
          onClick={handleZoomIn}
        >
          <ZoomIn size={14} strokeWidth={1.5} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="mermaid-btn"
          aria-label="Reset zoom"
          title="Reset zoom (0)"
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
          ref={canvasRef}
          className="mermaid-canvas"
          style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
    </div>
  );
}
