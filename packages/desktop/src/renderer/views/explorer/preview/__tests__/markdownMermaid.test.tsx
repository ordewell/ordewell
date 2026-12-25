import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileBytes } from '../../../../files/api';
import type { ViewerProps } from '../types';
import MarkdownViewer from '../viewers/markdown';

const colorize = vi.fn(async (text: string, language: string) => `<span class="mtk5" data-colorized="${language}">${text.replace(/</g, '&lt;')}</span>`);
const loadMonaco = vi.fn(async () => ({
  editor: { colorize },
  languages: { getLanguages: () => [{ id: 'typescript', aliases: ['TypeScript', 'ts'], extensions: ['.ts'] }] },
}));

vi.mock('../../../../monaco', () => ({
  loadMonaco: () => loadMonaco(),
}));

const missing = (): Promise<FileBytes> => Promise.reject(new Error('That file does not exist.'));

// jsdom 25 has no PointerEvent, so fireEvent drops drag coordinates without a MouseEvent-backed shim.
class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 0;
  }
}
window.PointerEvent ??= TestPointerEvent as unknown as typeof PointerEvent;

function draw(text: string, overrides: Partial<ViewerProps> = {}) {
  const props: ViewerProps = {
    path: 'docs/diagram.md',
    file: { kind: 'text', text },
    readBytes: vi.fn(missing),
    onError: vi.fn(),
    fallback: null,
    openFile: vi.fn(),
    ...overrides,
  };
  const view = render(<MarkdownViewer {...props} />);
  return {
    container: view.container,
    props,
    rerender: (next: string) => view.rerender(<MarkdownViewer {...props} file={{ kind: 'text', text: next }} />),
    unmount: view.unmount,
  };
}

const doc = (): HTMLElement => screen.getByRole('document', { name: 'Markdown preview' });

describe('MarkdownViewer Mermaid diagrams', () => {
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  beforeAll(() => {
    HTMLCanvasElement.prototype.getContext = (() => null) as unknown as typeof originalGetContext;
  });
  afterAll(() => {
    HTMLCanvasElement.prototype.getContext = originalGetContext;
  });

  beforeEach(() => {
    colorize.mockClear();
    loadMonaco.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders a valid mermaid fenced block as a diagram and skips Monaco colorize for it', async () => {
    draw('# Flow\n\n```mermaid\nflowchart LR\n  A[Start] --> B[Finish]\n```\n\n```ts\nconst x = 1;\n```\n');

    await waitFor(() => {
      const svg = doc().querySelector('.mermaid-canvas svg');
      expect(svg).not.toBeNull();
      expect(svg?.textContent).toContain('Start');
      expect(svg?.textContent).toContain('Finish');
    });

    await waitFor(() => expect(doc().querySelector('[data-colorized="typescript"]')?.textContent).toBe('const x = 1;'));
    expect(colorize).toHaveBeenCalledTimes(1);
    expect(colorize).toHaveBeenCalledWith('const x = 1;', 'typescript', { tabSize: 4 });
  });

  it('handles case-insensitive mermaid language tags without loading Monaco', async () => {
    draw('```MERMAID\nflowchart TD\n  X[Upper] --> Y[Case]\n```\n');

    await waitFor(() => {
      const svg = doc().querySelector('.mermaid-canvas svg');
      expect(svg).not.toBeNull();
      expect(svg?.textContent).toContain('Upper');
    });

    expect(loadMonaco).not.toHaveBeenCalled();
    expect(colorize).not.toHaveBeenCalled();
  });

  it('supports view-only zoom and pan interaction inside the preview', async () => {
    draw('```mermaid\nflowchart LR\n  A[Alpha] --> B[Beta]\n```\n');

    await waitFor(() => expect(doc().querySelector('.mermaid-canvas svg')).not.toBeNull());

    const toolbar = within(doc()).getByRole('toolbar', { name: 'Diagram zoom controls' });
    const buttons = within(toolbar).getAllByRole('button');
    // View-only: only zoom out, zoom in, and reset controls (no source-code toggle).
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual(['Zoom out', 'Zoom in', 'Reset zoom']);

    const zoomStatus = within(toolbar).getByRole('status', { name: 'Zoom' });
    expect(zoomStatus).toHaveTextContent('100%');

    fireEvent.click(within(toolbar).getByRole('button', { name: 'Zoom in' }));
    expect(zoomStatus).toHaveTextContent('125%');

    const canvas = doc().querySelector<HTMLElement>('.mermaid-canvas')!;
    expect(canvas.style.transform).toContain('scale(1.25)');

    const stage = within(doc()).getByRole('group', { name: 'Mermaid diagram' });
    fireEvent.pointerDown(stage, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(stage, { pointerId: 1, clientX: 135, clientY: 80 });
    fireEvent.pointerUp(stage, { pointerId: 1, clientX: 135, clientY: 80 });
    expect(canvas.style.transform).toContain('translate(35px, -20px)');

    fireEvent.click(within(toolbar).getByRole('button', { name: 'Zoom out' }));
    expect(zoomStatus).toHaveTextContent('100%');

    fireEvent.click(within(toolbar).getByRole('button', { name: 'Reset zoom' }));
    expect(zoomStatus).toHaveTextContent('100%');
    expect(canvas.style.transform).toBe('translate(0px, 0px) scale(1)');
  });

  it('re-renders the diagram when prefers-color-scheme toggles between light and dark', async () => {
    const scheme = Object.assign(new EventTarget(), { matches: false, media: '(prefers-color-scheme: dark)' });
    vi.spyOn(window, 'matchMedia').mockReturnValue(scheme as unknown as MediaQueryList);

    draw('```mermaid\nflowchart TD\n  L[Light] --> D[Dark]\n```\n');

    await waitFor(() => expect(doc().querySelector('.mermaid-canvas svg')).not.toBeNull());
    const lightSvg = doc().querySelector('.mermaid-canvas')!.innerHTML;

    act(() => {
      scheme.matches = true;
      scheme.dispatchEvent(new Event('change'));
    });

    await waitFor(() => {
      const darkSvg = doc().querySelector('.mermaid-canvas')?.innerHTML ?? '';
      expect(darkSvg).toContain('<svg');
      expect(darkSvg).not.toBe(lightSvg);
    });
  });

  it('falls back cleanly to a plain pre/code block on invalid Mermaid syntax', async () => {
    const { props } = draw('```mermaid\nflowchart LR\n  A --> --> --> {{{\n```\n');

    await waitFor(() => {
      const fallback = doc().querySelector('pre.mermaid-fallback code.language-mermaid');
      expect(fallback).not.toBeNull();
      expect(fallback?.textContent).toBe('flowchart LR\n  A --> --> --> {{{');
    });

    expect(doc().querySelector('.mermaid-diagram')).toBeNull();
    expect(props.onError).not.toHaveBeenCalled();
    expect(loadMonaco).not.toHaveBeenCalled();
  });

  it('removes diagram portals cleanly when the document updates away from mermaid', async () => {
    const view = draw('```mermaid\nflowchart LR\n  A[One] --> B[Two]\n```\n');

    await waitFor(() => expect(doc().querySelector('.mermaid-canvas svg')).not.toBeNull());

    view.rerender('# Plain heading\n\nNo diagrams here.\n');

    await waitFor(() => expect(doc().querySelector('.mermaid-diagram')).toBeNull());
    expect(screen.getByRole('heading', { level: 1, name: 'Plain heading' })).toBeInTheDocument();
  });

  it('draws the diagram under StrictMode, which runs the slot effect twice', async () => {
    render(
      <StrictMode>
        <MarkdownViewer
          path="docs/strict.md"
          file={{ kind: 'text', text: '```mermaid\nflowchart LR\n  A[Start] --> B[End]\n```\n' }}
          readBytes={vi.fn(missing)}
          onError={vi.fn()}
          fallback={null}
          openFile={vi.fn()}
        />
      </StrictMode>,
    );
    await waitFor(() => expect(doc().querySelectorAll('.mermaid-canvas svg')).toHaveLength(1));
  });
});
