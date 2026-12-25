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
    expect(screen.getByRole('button', { name: /reset|fit/i })).toBeInTheDocument();
    expect(screen.getByRole('status', { name: /zoom/i })).toHaveTextContent('100%');
    // View-only: no button to toggle to raw source code.
    expect(screen.queryByRole('button', { name: /code|source|raw/i })).toBeNull();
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
});
