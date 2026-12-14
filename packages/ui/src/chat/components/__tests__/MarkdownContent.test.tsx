import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import MarkdownContent from '../MarkdownContent';
import { renderMarkdown } from '../ChatMessage';
import { OpenLinkContext } from '../../openLink';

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
});
