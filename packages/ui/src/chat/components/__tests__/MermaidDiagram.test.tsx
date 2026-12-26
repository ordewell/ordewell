import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MermaidContext, type MermaidRenderer } from '../../mermaid';
import MermaidDiagram from '../MermaidDiagram';

const SAMPLE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40"><rect width="100" height="40"/><text x="10" y="25">Hello</text></svg>';
const DARK_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40"><rect width="100" height="40" fill="#111"/><text x="10" y="25">Dark</text></svg>';

// jsdom 25 has no PointerEvent, so fireEvent drops drag coordinates without a MouseEvent-backed shim.
class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 0;
  }
}
window.PointerEvent ??= TestPointerEvent as unknown as typeof PointerEvent;

afterEach(() => {
  document.body.className = '';
  vi.restoreAllMocks();
});

describe('MermaidDiagram', () => {
  it('keeps the source until the block comes near the viewport', async () => {
    let intersect!: (visible: boolean) => void;
    const disconnect = vi.fn();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) {
        intersect = (isIntersecting) => callback([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      observe = vi.fn();
      disconnect = disconnect;
    });
    try {
      const renderer = vi.fn<MermaidRenderer>().mockResolvedValue(SAMPLE_SVG);
      const { container } = render(<MermaidDiagram source="graph TD" renderer={renderer} />);
      act(() => intersect(false));
      expect(container.querySelector('pre')).toHaveTextContent('graph TD');
      expect(renderer).not.toHaveBeenCalled();
      act(() => intersect(true));
      await screen.findByRole('group', { name: 'Mermaid diagram' });
      expect(disconnect).toHaveBeenCalled();
      expect(renderer).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('lets a drawing go once the reader is far from it, at the same height and zoom, and draws it again without rendering', async () => {
    let intersect!: (visible: boolean) => void;
    let margins: unknown;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        margins = options;
        intersect = (isIntersecting) => callback([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      observe = vi.fn();
      disconnect = vi.fn();
    });
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(420);
    try {
      const renderer = vi.fn<MermaidRenderer>().mockResolvedValue(SAMPLE_SVG);
      render(<MermaidDiagram source="graph TD" renderer={renderer} />);
      act(() => intersect(true));
      // Without scrollMargin a diagram draws only once it is in view of its scroller, and the page jumps.
      expect(margins).toMatchObject({ scrollMargin: '300px 0px' });
      const stage = await screen.findByRole('group', { name: 'Mermaid diagram' });
      fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));

      act(() => intersect(false));
      expect(stage.querySelector('svg')).toBeNull();
      expect(stage).toHaveStyle({ height: '420px' });

      act(() => intersect(true));
      expect(stage.querySelector('svg')).not.toBeNull();
      expect(stage.style.height).toBe('');
      expect(screen.getByRole('status', { name: 'Zoom' })).toHaveTextContent('125%');
      expect(renderer).toHaveBeenCalledTimes(1);

      // A hidden tab has no height to hold: its drawing stays.
      height.mockReturnValue(0);
      act(() => intersect(false));
      expect(stage.querySelector('svg')).not.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('renders the diagram SVG inside a bounded viewer with zoom/reset controls and no code toggle', async () => {
    const renderer = vi.fn<MermaidRenderer>().mockResolvedValue(SAMPLE_SVG);
    const { container } = render(
      <MermaidContext.Provider value={renderer}>
        <MermaidDiagram source={'flowchart LR\n  A --> B'} />
      </MermaidContext.Provider>,
    );

    await waitFor(() => {
      expect(container.querySelector('.mermaid-stage svg')).not.toBeNull();
    });

    expect(renderer).toHaveBeenCalledWith('flowchart LR\n  A --> B', { dark: false });
    expect(screen.getByRole('button', { name: /zoom in/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /zoom out/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /reset|fit/i })).toHaveAttribute('title', 'Reset zoom (0)');
    expect(screen.getByRole('status', { name: /zoom/i })).toHaveTextContent('100%');
    expect(screen.getByRole('button', { name: 'Copy source' })).toBeInTheDocument();
  });

  it('supports zoom in, zoom out, reset/fit buttons, and keyboard shortcuts', async () => {
    const renderer = vi.fn<MermaidRenderer>().mockResolvedValue(SAMPLE_SVG);
    const { container } = render(
      <MermaidContext.Provider value={renderer}>
        <MermaidDiagram source="graph TD\nA-->B" />
      </MermaidContext.Provider>,
    );

    await waitFor(() => expect(container.querySelector('.mermaid-stage svg')).not.toBeNull());

    const zoomIn = screen.getByRole('button', { name: /zoom in/i });
    const zoomOut = screen.getByRole('button', { name: /zoom out/i });
    const reset = screen.getByRole('button', { name: /reset/i });
    const status = screen.getByRole('status', { name: /zoom/i });
    const stage = container.querySelector('.mermaid-stage') as HTMLElement;

    fireEvent.click(zoomIn);
    expect(status).toHaveTextContent('125%');

    fireEvent.click(zoomOut);
    expect(status).toHaveTextContent('100%');

    fireEvent.keyDown(stage, { key: '+' });
    expect(status).toHaveTextContent('125%');

    fireEvent.click(reset);
    expect(status).toHaveTextContent('100%');
  });

  it('zooms on Ctrl/Meta + wheel while letting plain wheel scroll normally', async () => {
    const renderer = vi.fn<MermaidRenderer>().mockResolvedValue(SAMPLE_SVG);
    const { container } = render(
      <MermaidContext.Provider value={renderer}>
        <MermaidDiagram source="graph LR\nX-->Y" />
      </MermaidContext.Provider>,
    );

    await waitFor(() => expect(container.querySelector('.mermaid-stage svg')).not.toBeNull());

    const stage = container.querySelector('.mermaid-stage') as HTMLElement;
    const status = screen.getByRole('status', { name: /zoom/i });

    // Plain wheel: must not preventDefault or alter zoom.
    const plainWheel = new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true });
    act(() => { stage.dispatchEvent(plainWheel); });
    expect(plainWheel.defaultPrevented).toBe(false);
    expect(status).toHaveTextContent('100%');

    // Ctrl + wheel up: zooms in and prevents default browser zoom.
    const ctrlWheelIn = new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true });
    act(() => { stage.dispatchEvent(ctrlWheelIn); });
    expect(ctrlWheelIn.defaultPrevented).toBe(true);
    expect(status).toHaveTextContent('115%');

    // Meta + wheel down: zooms out and prevents default.
    const metaWheelOut = new WheelEvent('wheel', { deltaY: 100, metaKey: true, bubbles: true, cancelable: true });
    act(() => { stage.dispatchEvent(metaWheelOut); });
    expect(metaWheelOut.defaultPrevented).toBe(true);
    expect(status).toHaveTextContent('100%');
  });

  it('supports pointer drag-to-pan and resets pan alongside zoom', async () => {
    const renderer = vi.fn<MermaidRenderer>().mockResolvedValue(SAMPLE_SVG);
    const { container } = render(
      <MermaidContext.Provider value={renderer}>
        <MermaidDiagram source="graph LR\nP-->Q" />
      </MermaidContext.Provider>,
    );

    await waitFor(() => expect(container.querySelector('.mermaid-stage svg')).not.toBeNull());

    const stage = container.querySelector('.mermaid-stage') as HTMLElement;
    const canvas = container.querySelector('.mermaid-canvas') as HTMLElement;

    fireEvent.pointerDown(stage, { button: 0, pointerId: 1, clientX: 50, clientY: 60 });
    fireEvent.pointerMove(stage, { pointerId: 1, clientX: 90, clientY: 85 });
    fireEvent.pointerUp(stage, { pointerId: 1, clientX: 90, clientY: 85 });

    expect(canvas.style.transform).toBe('translate(40px, 25px) scale(1)');

    fireEvent.click(screen.getByRole('button', { name: /reset/i }));
    expect(canvas.style.transform).toBe('translate(0px, 0px) scale(1)');
  });

  it('falls back cleanly to plain <pre><code> on render error', async () => {
    const renderer = vi.fn<MermaidRenderer>().mockRejectedValue(new Error('Parse error'));
    const source = 'not valid mermaid {{{';
    const { container } = render(
      <MermaidContext.Provider value={renderer}>
        <MermaidDiagram source={source} />
      </MermaidContext.Provider>,
    );

    await waitFor(() => expect(renderer).toHaveBeenCalledTimes(1));

    const code = container.querySelector('pre > code.language-mermaid');
    expect(code).not.toBeNull();
    expect(code?.textContent).toBe(source);
    expect(container.querySelector('.mermaid-toolbar')).toBeNull();
    expect(container.querySelector('svg')).toBeNull();
  });

  it('sanitizes dangerous SVG markup returned by a renderer before injecting it', async () => {
    const malicious = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><a href="javascript:alert(3)"><text onclick="alert(4)">Safe</text></a></svg>';
    const renderer = vi.fn<MermaidRenderer>().mockResolvedValue(malicious);
    const { container } = render(
      <MermaidContext.Provider value={renderer}>
        <MermaidDiagram source="graph LR\nS-->T" />
      </MermaidContext.Provider>,
    );

    await waitFor(() => expect(container.querySelector('.mermaid-stage svg')).not.toBeNull());

    const svgEl = container.querySelector('.mermaid-stage svg')!;
    expect(svgEl.getAttribute('onload')).toBeNull();
    expect(svgEl.querySelector('script')).toBeNull();
    expect(svgEl.querySelector('a')?.getAttribute('href')).toBeNull();
    expect(svgEl.querySelector('text')?.getAttribute('onclick')).toBeNull();
    expect(svgEl.textContent).toContain('Safe');
  });

  it('reacts to prefers-color-scheme and VS Code theme body classes and caches by (source, dark)', async () => {
    const scheme = Object.assign(new EventTarget(), {
      matches: false,
      media: '(prefers-color-scheme: dark)',
    });
    vi.stubGlobal('matchMedia', vi.fn(() => scheme));

    const renderer = vi.fn<MermaidRenderer>(async (_src, { dark }) => (dark ? DARK_SVG : SAMPLE_SVG));
    const { container } = render(
      <MermaidContext.Provider value={renderer}>
        <MermaidDiagram source={'graph LR\nTheme-->Check'} />
      </MermaidContext.Provider>,
    );

    await waitFor(() => expect(container.textContent).toContain('Hello'));
    expect(renderer).toHaveBeenLastCalledWith('graph LR\nTheme-->Check', { dark: false });

    // Flip prefers-color-scheme to dark.
    act(() => {
      scheme.matches = true;
      scheme.dispatchEvent(new Event('change'));
    });
    await waitFor(() => expect(container.textContent).toContain('Dark'));
    expect(renderer).toHaveBeenLastCalledWith('graph LR\nTheme-->Check', { dark: true });

    // VS Code body class overrides prefers-color-scheme back to light and hits cache.
    act(() => {
      document.body.classList.add('vscode-light');
    });
    await waitFor(() => expect(container.textContent).toContain('Hello'));
    expect(renderer).toHaveBeenCalledTimes(2);
  });

  it('keeps the last diagram while a growing source is invalid, and falls back once it is complete', async () => {
    const renderer = vi.fn<MermaidRenderer>((source) => (
      source.endsWith('-->') ? Promise.reject(new Error('incomplete')) : Promise.resolve(SAMPLE_SVG)
    ));
    const draw = (source: string, incomplete: boolean): JSX.Element => (
      <MermaidDiagram source={source} renderer={renderer} incomplete={incomplete} />
    );
    const { container, rerender } = render(draw('graph TD\nA-->B', true));
    await waitFor(() => expect(container.querySelector('.mermaid-stage svg')).not.toBeNull());

    rerender(draw('graph TD\nA-->B\nB -->', true));
    await act(async () => { await Promise.resolve(); });
    expect(renderer).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.mermaid-stage svg')).not.toBeNull();

    rerender(draw('graph TD\nA-->B\nB -->', false));
    await waitFor(() => expect(container.querySelector('.mermaid-fallback')).not.toBeNull());
  });

  it('focuses the stage on a click, so the zoom keys work', async () => {
    const renderer = vi.fn<MermaidRenderer>().mockResolvedValue(SAMPLE_SVG);
    const { container } = render(<MermaidDiagram source="graph TD" renderer={renderer} />);
    await waitFor(() => expect(container.querySelector('.mermaid-stage svg')).not.toBeNull());
    const stage = container.querySelector('.mermaid-stage') as HTMLElement;
    fireEvent.pointerDown(stage, { button: 0, pointerId: 1 });
    expect(stage).toHaveFocus();
  });

  it('raises the zoom limit for wide diagrams and steps by powers of two beyond 400%', async () => {
    const wideSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2000 100"><rect width="2000" height="100"/></svg>';
    // Fitted width 400px for a 2000px viewBox -> maxZoom = max(4, 2 * 2000 / 400) = 10 (1000%).
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, top: 0, left: 0, bottom: 20, right: 400, width: 400, height: 20,
      toJSON: () => ({}),
    } as DOMRect);

    const renderer = vi.fn<MermaidRenderer>().mockResolvedValue(wideSvg);
    const { container } = render(<MermaidDiagram source="flowchart LR\nA-->B" renderer={renderer} />);
    await waitFor(() => expect(container.querySelector('.mermaid-stage svg')).not.toBeNull());

    const zoomIn = screen.getByRole('button', { name: 'Zoom in' });
    const zoomOut = screen.getByRole('button', { name: 'Zoom out' });
    const status = screen.getByRole('status', { name: 'Zoom' });

    const expectedUp = ['125%', '150%', '200%', '300%', '400%', '800%', '1000%'];
    for (const label of expectedUp) {
      expect(zoomIn).not.toBeDisabled();
      fireEvent.click(zoomIn);
      expect(status).toHaveTextContent(label);
    }
    expect(zoomIn).toBeDisabled();

    // Zooming out retraces the exact same steps above 400%.
    for (const label of ['800%', '400%', '300%']) {
      fireEvent.click(zoomOut);
      expect(status).toHaveTextContent(label);
    }
    expect(zoomIn).not.toBeDisabled();

    // Ctrl + wheel zooms past 400% and clamps at 1000%.
    const stage = container.querySelector('.mermaid-stage') as HTMLElement;
    for (let i = 0; i < 15; i++) {
      act(() => {
        stage.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true }));
      });
    }
    expect(status).toHaveTextContent('1000%');
    expect(zoomIn).toBeDisabled();
  });

  it('keeps the 400% zoom limit when viewBox is missing or width is zero', async () => {
    const noViewBoxSvg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="2000" height="100"/></svg>';
    const renderer = vi.fn<MermaidRenderer>().mockResolvedValue(noViewBoxSvg);
    const { container } = render(<MermaidDiagram source="flowchart LR\nC-->D" renderer={renderer} />);
    await waitFor(() => expect(container.querySelector('.mermaid-stage svg')).not.toBeNull());

    const zoomIn = screen.getByRole('button', { name: 'Zoom in' });
    const status = screen.getByRole('status', { name: 'Zoom' });
    for (let i = 0; i < 5; i++) fireEvent.click(zoomIn);
    expect(status).toHaveTextContent('400%');
    expect(zoomIn).toBeDisabled();
  });

  it('keeps a zoom above 400% while its tab is hidden', async () => {
    let resized = (): void => undefined;
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resized = callback; }
      observe(): void { /* driven by the test */ }
      disconnect(): void { /* driven by the test */ }
    });
    try {
      const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ width: 400 } as DOMRect);
      const wideSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2000 100"><rect width="2000" height="100"/></svg>';
      const renderer = vi.fn<MermaidRenderer>().mockResolvedValue(wideSvg);
      const { container } = render(<MermaidDiagram source="flowchart LR\nE-->F" renderer={renderer} />);
      await waitFor(() => expect(container.querySelector('.mermaid-stage svg')).not.toBeNull());
      for (let i = 0; i < 7; i++) fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
      const status = screen.getByRole('status', { name: 'Zoom' });
      expect(status).toHaveTextContent('1000%');

      rect.mockReturnValue({ width: 0 } as DOMRect);
      act(() => resized());
      expect(status).toHaveTextContent('1000%');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
