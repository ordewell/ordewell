import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, waitFor, act } from '@testing-library/react';
import MarkdownContent from '../MarkdownContent';
import { renderMarkdown } from '../ChatMessage';
import { OpenLinkContext } from '../../openLink';
import { MermaidContext, type MermaidRenderer } from '../../mermaid';

/*
 * The patched DOM must end up exactly what assigning the HTML would have made,
 * whatever it was before: selection retention is the reason it patches, never
 * a licence to show something else.
 */

const shows = (html: string, then: string) => {
  const { container, rerender } = render(<MarkdownContent html={html} />);
  rerender(<MarkdownContent html={then} />);
  const expected = document.createElement('div');
  expected.innerHTML = then;
  return { actual: container.firstElementChild!.innerHTML, expected: expected.innerHTML };
};

describe('MarkdownContent', () => {
  it.each([
    ['text that grows', '<p>one</p>', '<p>one two</p>'],
    ['text that shrinks or changes in the middle', '<p>alpha beta gamma</p>', '<p>alpha delta gamma</p>'],
    ['an element that becomes another', '<p>x</p>', '<h2>x</h2>'],
    ['blocks added', '<p>a</p>', '<p>a</p><ul><li>b</li></ul>'],
    ['blocks removed', '<p>a</p><p>b</p><p>c</p>', '<p>a</p>'],
    ['a link whose target changes', '<a href="https://a.test/">x</a>', '<a href="https://b.test/" title="t">x</a>'],
    ['an attribute that goes away', '<a href="https://a.test/" title="t">x</a>', '<a href="https://a.test/">x</a>'],
    ['everything gone', '<p>a</p>', ''],
  ])('shows %s as a fresh render would', (_name, before, after) => {
    const { actual, expected } = shows(before, after);

    expect(actual).toBe(expected);
  });

  it('keeps a node that did not change, and extends a text that only grew', () => {
    const { container, rerender } = render(<MarkdownContent html="<p>Run <code>npm test</code> now</p>" />);
    const code = container.querySelector('code')!;
    const tail = code.nextSibling!;

    rerender(<MarkdownContent html="<p>Run <code>npm test</code> now, then push</p>" />);

    expect(container.querySelector('code')).toBe(code);
    expect(code.nextSibling).toBe(tail);
    expect(container.textContent).toBe('Run npm test now, then push');
  });

  it('stays inert and escaped for text the markdown renderer escaped', () => {
    const { container } = render(<MarkdownContent html={renderMarkdown('<img src=x onerror=alert(1)> <script>alert(1)</script>')} />);

    expect(container.querySelector('script, img')).toBeNull();
    expect(container.textContent).toContain('<script>alert(1)</script>');
  });

  it('routes a click on a rendered link through OpenLinkContext instead of navigating (#444)', () => {
    const openLink = vi.fn();
    const { container } = render(
      <OpenLinkContext.Provider value={openLink}>
        <MarkdownContent html='<p>See <a href="https://example.test/docs">the docs</a>.</p>' />
      </OpenLinkContext.Provider>,
    );
    const link = container.querySelector('a')!;
    const event = fireEvent.click(link);

    expect(openLink).toHaveBeenCalledWith('https://example.test/docs');
    // preventDefault was called: fireEvent.click returns false when the event's default was prevented.
    expect(event).toBe(false);
  });

  it('does nothing when the click is not on a link', () => {
    const openLink = vi.fn();
    const { container } = render(
      <OpenLinkContext.Provider value={openLink}>
        <MarkdownContent html="<p>plain text, no link</p>" />
      </OpenLinkContext.Provider>,
    );

    fireEvent.click(container.querySelector('p')!);

    expect(openLink).not.toHaveBeenCalled();
  });

  it('leaves a click alone with no provider, so a host that opens links itself is not doubled (#446)', () => {
    const { container } = render(<MarkdownContent html='<a href="https://example.test/">x</a>' />);

    const event = fireEvent.click(container.querySelector('a')!);

    // Not prevented: a host with no provider (VS Code's webview shell, which
    // already opens a clicked link itself) must see its own native handling
    // run, not have this component's own open skipped silently alongside it.
    expect(event).toBe(true);
  });

  it('keeps a code block wrapped while the reply streams on, and copies it without a link provider', () => {
    const exec = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { value: exec, configurable: true });
    const { container, rerender } = render(<MarkdownContent html={renderMarkdown('```\nnpm ci\n```')} streaming />);
    const box = container.querySelector<HTMLInputElement>('.code-wrap input')!;
    fireEvent.click(box);

    rerender(<MarkdownContent html={renderMarkdown('```\nnpm ci\nnpm test\n```\n\nThen push.')} streaming />);

    expect(container.querySelector('.code-wrap input')).toBe(box);
    expect(box.checked).toBe(true);
    expect(container.querySelector('pre')?.textContent).toBe('npm ci\nnpm test\n');

    try {
      fireEvent.click(container.querySelector('.code-copy')!);
      expect(exec).toHaveBeenCalledWith('copy');
      expect(container.querySelector('.code-copy')?.hasAttribute('data-copied')).toBe(true);
    } finally {
      // jsdom has no execCommand of its own.
      Reflect.deleteProperty(document, 'execCommand');
    }
  });

  it('keeps the copied mark while the reply streams on', () => {
    Object.defineProperty(document, 'execCommand', { value: () => true, configurable: true });
    try {
      const { container, rerender } = render(<MarkdownContent html={renderMarkdown('```\nnpm ci\n```')} streaming />);
      fireEvent.click(container.querySelector('.code-copy')!);

      rerender(<MarkdownContent html={renderMarkdown('```\nnpm ci\n```\n\nThen push.')} streaming />);

      expect(container.querySelector('.code-copy')?.hasAttribute('data-copied')).toBe(true);
      expect(container.querySelector('.code-tool-status')?.textContent).toBe('Copied');
    } finally {
      Reflect.deleteProperty(document, 'execCommand');
    }
  });

  it('measures the code blocks again each time the reply is redrawn', () => {
    const observed: Element[] = [];
    vi.stubGlobal('ResizeObserver', class {
      observe(target: Element): void { observed.push(target); }
      disconnect(): void {}
    });
    try {
      const { rerender } = render(<MarkdownContent html={renderMarkdown('```\nnpm ci\n```')} streaming />);
      expect(observed).toHaveLength(1);

      rerender(<MarkdownContent html={renderMarkdown('```\nnpm ci && npm test\n```')} streaming />);

      expect(observed).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe('Mermaid integration', () => {
    const SAMPLE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 30"><text x="5" y="20">Diagram</text></svg>';

    afterEach(() => {
      document.body.className = '';
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('leaves pre > code.language-mermaid untouched when MermaidContext is null', () => {
      const md = 'Intro\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\nOutro';
      const { container } = render(<MarkdownContent html={renderMarkdown(md)} />);

      const code = container.querySelector('pre > code.language-mermaid');
      expect(code).not.toBeNull();
      expect(code?.textContent).toContain('A --> B');
      expect(container.querySelector('.mermaid-diagram')).toBeNull();
    });

    it('replaces pre > code.language-mermaid with a MermaidDiagram when MermaidContext is provided', async () => {
      const renderer = vi.fn<MermaidRenderer>().mockResolvedValue(SAMPLE_SVG);
      const md = 'Intro\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\nOutro';
      const { container } = render(
        <MermaidContext.Provider value={renderer}>
          <MarkdownContent html={renderMarkdown(md)} />
        </MermaidContext.Provider>,
      );

      await waitFor(() => {
        expect(container.querySelector('.mermaid-diagram svg')).not.toBeNull();
      });

      expect(renderer).toHaveBeenCalledWith('flowchart LR\n  A --> B', { dark: false });
      expect(container.querySelector('pre > code.language-mermaid')).toBeNull();
      expect(container.textContent).toContain('Intro');
      expect(container.textContent).toContain('Outro');
    });

    it('keeps already-rendered diagrams and surrounding prose nodes intact across streaming deltas', async () => {
      const renderer = vi.fn<MermaidRenderer>().mockResolvedValue(SAMPLE_SVG);
      const initial = 'Intro prose\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\nTail';
      const { container, rerender } = render(
        <MermaidContext.Provider value={renderer}>
          <MarkdownContent streaming html={renderMarkdown(initial)} />
        </MermaidContext.Provider>,
      );

      await waitFor(() => expect(container.querySelector('.mermaid-diagram svg')).not.toBeNull());

      const diagramEl = container.querySelector('.mermaid-diagram')!;
      const paragraphs = container.querySelectorAll('p');
      const introText = paragraphs[0].firstChild!;
      const tailText = paragraphs[1].firstChild!;

      const next = 'Intro prose\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\nTail with streamed words';
      rerender(
        <MermaidContext.Provider value={renderer}>
          <MarkdownContent streaming html={renderMarkdown(next)} />
        </MermaidContext.Provider>,
      );

      expect(renderer).toHaveBeenCalledTimes(1);
      expect(container.querySelector('.mermaid-diagram')).toBe(diagramEl);
      expect(container.querySelector('.mermaid-diagram svg')).not.toBeNull();
      expect(container.querySelectorAll('p')[0].firstChild).toBe(introText);
      expect(container.querySelectorAll('p')[1].firstChild).toBe(tailText);
      expect(tailText.textContent).toBe('Tail with streamed words');
    });

    it('waits until a trailing streaming mermaid block completes or stabilizes before rendering', async () => {
      vi.useFakeTimers();
      const renderer = vi.fn<MermaidRenderer>().mockResolvedValue(SAMPLE_SVG);
      const { container, rerender } = render(
        <MermaidContext.Provider value={renderer}>
          <MarkdownContent streaming html={renderMarkdown('```mermaid\nflowchart LR\n  A')} />
        </MermaidContext.Provider>,
      );

      // Trailing block while streaming: debounced, not called on partial tokens.
      expect(renderer).not.toHaveBeenCalled();

      act(() => { vi.advanceTimersByTime(100); });
      rerender(
        <MermaidContext.Provider value={renderer}>
          <MarkdownContent streaming html={renderMarkdown('```mermaid\nflowchart LR\n  A -->')} />
        </MermaidContext.Provider>,
      );
      expect(renderer).not.toHaveBeenCalled();

      // Once a following block arrives, the fence is complete so rendering starts immediately.
      rerender(
        <MermaidContext.Provider value={renderer}>
          <MarkdownContent streaming html={renderMarkdown('```mermaid\nflowchart LR\n  A --> B\n```\n\nSummary')} />
        </MermaidContext.Provider>,
      );

      expect(renderer).toHaveBeenCalledTimes(1);
      expect(renderer).toHaveBeenCalledWith('flowchart LR\n  A --> B', { dark: false });

      await act(async () => { await Promise.resolve(); });
      expect(container.querySelector('.mermaid-diagram svg')).not.toBeNull();
    });

    it('re-renders diagrams in the matching theme when host theme changes and leaves non-mermaid code blocks untouched', async () => {
      const darkSvg = '<svg xmlns="http://www.w3.org/2000/svg"><text>DarkDiagram</text></svg>';
      const renderer = vi.fn<MermaidRenderer>(async (_src, { dark }) => (dark ? darkSvg : SAMPLE_SVG));
      const md = '```ts\nconst x = 1;\n```\n\n```mermaid\nflowchart LR\n  X --> Y\n```';
      const { container } = render(
        <MermaidContext.Provider value={renderer}>
          <MarkdownContent html={renderMarkdown(md)} />
        </MermaidContext.Provider>,
      );

      await waitFor(() => expect(container.textContent).toContain('Diagram'));
      expect(container.querySelector('pre > code.language-ts')?.textContent).toContain('const x = 1;');

      act(() => { document.body.classList.add('vscode-dark'); });
      await waitFor(() => expect(container.textContent).toContain('DarkDiagram'));
      expect(renderer).toHaveBeenLastCalledWith('flowchart LR\n  X --> Y', { dark: true });
    });

    it('falls back to plain code block on invalid Mermaid syntax without disturbing surrounding prose', async () => {
      const renderer = vi.fn<MermaidRenderer>().mockRejectedValue(new Error('Syntax error'));
      const md = 'Before\n\n```mermaid\nbad syntax\n```\n\nAfter';
      const { container } = render(
        <MermaidContext.Provider value={renderer}>
          <MarkdownContent html={renderMarkdown(md)} />
        </MermaidContext.Provider>,
      );

      await waitFor(() => expect(renderer).toHaveBeenCalledTimes(1));

      expect(container.querySelector('pre > code.language-mermaid')?.textContent).toBe('bad syntax');
      expect(container.querySelector('.mermaid-toolbar')).toBeNull();
      expect(container.textContent).toContain('Before');
      expect(container.textContent).toContain('After');
    });
  });

  it('draws a fence whose language is not lower case', async () => {
    const renderer = vi.fn<MermaidRenderer>().mockResolvedValue('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>');
    const { container } = render(
      <MermaidContext.Provider value={renderer}>
        <MarkdownContent html={renderMarkdown('```Mermaid\ngraph TD\n```')} />
      </MermaidContext.Provider>,
    );
    await waitFor(() => expect(container.querySelector('.mermaid-stage svg')).not.toBeNull());
  });
});
