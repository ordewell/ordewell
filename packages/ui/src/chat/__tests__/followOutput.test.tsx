import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, fireEvent, cleanup } from '@testing-library/react';
import { useFollowOutput } from '../followOutput';

// jsdom has no layout, so the log's geometry is faked: a 100px view onto `content` px.
interface Geometry { content: number; top: number }

function Log({ lines, follow = true, sent }: { lines: string[]; follow?: boolean; sent?: number }) {
  const ref = useFollowOutput<HTMLDivElement>([lines], { follow, sent });
  return (
    <div data-testid="log" ref={ref}>
      <div className="conversation">{lines.map((l) => <p key={l}>{l}</p>)}</div>
      <button type="button" aria-expanded="false">details</button>
    </div>
  );
}

function fake(el: HTMLElement, geometry: Geometry): void {
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 100 });
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => geometry.content });
  Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => geometry.top, set: (v: number) => { geometry.top = v; } });
}

describe('following a live log', () => {
  let geometry: Geometry;
  let rerender: (lines: string[], sent?: number) => void;
  let log: HTMLElement;

  let resize: () => void;
  const observe = vi.fn();
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    cleanup();
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback; }
      observe = observe;
      disconnect = vi.fn();
    });
    geometry = { content: 100, top: 0 };
    const view = render(<Log lines={['one']} />);
    log = view.getByTestId('log');
    fake(log, geometry);
    rerender = (lines, sent) => view.rerender(<Log lines={lines} sent={sent} />);
  });

  const readerScrollsTo = (top: number): void => {
    geometry.top = top;
    act(() => { fireEvent.scroll(log); });
  };

  it('keeps the newest output in view while the reader is at the bottom', () => {
    geometry.content = 600;
    rerender(['one', 'two']);
    expect(geometry.top).toBe(600);
  });

  it('follows late diagram growth only while pinned', () => {
    expect(observe).toHaveBeenCalledWith(log.querySelector('.conversation'));
    geometry.content = 600;
    act(resize);
    expect(geometry.top).toBe(600);
    readerScrollsTo(100);
    geometry.content = 900;
    act(resize);
    expect(geometry.top).toBe(100);
  });

  it('is not taken for a reader leaving when the event of its own scroll comes after more has grown', () => {
    geometry.content = 600;
    rerender(['one', 'two']);
    geometry.content = 900;
    act(() => { fireEvent.scroll(log); });
    rerender(['one', 'two', 'three']);
    expect(geometry.top).toBe(900);
  });

  it('stays put once the reader scrolls up to read back', () => {
    geometry.content = 600;
    readerScrollsTo(100);

    geometry.content = 900;
    rerender(['one', 'two']);
    expect(geometry.top).toBe(100);
  });

  it('goes to the newest output when the reader sends something of their own, and follows what comes of it', () => {
    geometry.content = 600;
    readerScrollsTo(100);
    rerender(['one'], 1);
    expect(geometry.top).toBe(600);
    geometry.content = 900;
    rerender(['one', 'two'], 1);
    expect(geometry.top).toBe(900);
  });

  it('follows again once the reader is back near the bottom', () => {
    geometry.content = 600;
    readerScrollsTo(100);
    readerScrollsTo(480);

    geometry.content = 900;
    rerender(['one', 'two']);
    expect(geometry.top).toBe(900);
  });

  it('leaves a reader at the bottom where they opened a disclosure, so newer output does not pull them past it', async () => {
    geometry.content = 600;
    rerender(['one', 'two']);
    expect(geometry.top).toBe(600);

    act(() => { fireEvent.click(log.querySelector('button')!); });
    geometry.content = 900; // what the disclosure opened, below the fold, with no scroll
    act(resize);
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    geometry.content = 1000;
    rerender(['one', 'two', 'three']);
    expect(geometry.top).toBe(600);
  });

  it('keeps following when a click opens nothing below the fold', async () => {
    geometry.content = 600;
    rerender(['one', 'two']);
    act(() => { fireEvent.click(log.querySelector('button')!); });
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    geometry.content = 700;
    rerender(['one', 'two', 'three']);
    expect(geometry.top).toBe(700);
  });
});

describe('a surface that is not a log', () => {
  it('opens at its top, and follows again once output arrives', () => {
    cleanup();
    const geometry: Geometry = { content: 600, top: 0 };
    const view = render(<Log lines={['hero']} follow={false} />);
    const log = view.getByTestId('log');
    fake(log, geometry);

    // The first screen is taller than the view, and still shows its hero.
    expect(geometry.top).toBe(0);

    view.rerender(<Log lines={['hero', 'first reply']} follow />);
    expect(geometry.top).toBe(600);
  });
});

describe('a first screen that comes back after a log', () => {
  it('opens at its top, not where the log was left', () => {
    const geometry = { content: 600, top: 0 };
    const view = render(<Log lines={['one', 'two']} />);
    fake(view.getByTestId('log'), geometry);
    view.rerender(<Log lines={['one', 'two', 'three']} />);
    expect(geometry.top).toBe(600);

    view.rerender(<Log lines={[]} follow={false} />);
    expect(geometry.top).toBe(0);

    // Where the reader takes it from there is theirs.
    geometry.top = 80;
    view.rerender(<Log lines={[]} follow={false} />);
    expect(geometry.top).toBe(80);
  });
});
