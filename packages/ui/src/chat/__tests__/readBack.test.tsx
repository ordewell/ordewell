import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DisplayBlock } from '@ordewell/core';
import type { ReadingBack } from '../../shared/readingBack';
import { ReadBackSign, useReadBack } from '../readBack';

/** Each line is 100px high on a 400px screen: jsdom has no layout of its own. */
const LINE = 100;
const SCREEN = 400;
const blocks = (from: number, to: number): DisplayBlock[] => Array.from({ length: to - from }, (_, i) => ({ type: 'message', id: `b${from + i}`, role: 'user', text: `M${from + i}` }) as DisplayBlock);

function Log({ lines, state, onLoad }: { lines: DisplayBlock[]; state: ReadingBack | undefined; onLoad: () => void }) {
  const { shown, sign, list } = useReadBack<HTMLDivElement>(lines, state && { state, onLoad });
  return <div data-testid="log" ref={list}><ReadBackSign back={sign} of="messages" />{shown.map((b) => <p key={b.id} data-line="">{b.type === 'message' && b.text}</p>)}</div>;
}

describe('a log read back a page at a time', () => {
  let top = 0;
  let hidden = false;
  const onLoad = vi.fn();
  let show: (lines: DisplayBlock[], state: ReadingBack | undefined) => void;
  beforeEach(() => {
    vi.useFakeTimers();
    onLoad.mockClear();
    hidden = false;
    const height = (el: HTMLElement) => el.querySelectorAll('[data-line]').length * LINE;
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => (hidden ? 0 : SCREEN));
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return hidden ? 0 : height(this); });
    // An element with no box takes no scroll place, and has the one it had once it is shown again.
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', { configurable: true, get: () => (hidden ? 0 : top), set: (v: number) => { if (!hidden) top = v; } });
    const view = render(<Log lines={blocks(20, 40)} state="more" onLoad={onLoad} />);
    top = 1600;
    show = (lines, state) => view.rerender(<Log lines={lines} state={state} onLoad={onLoad} />);
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); delete (HTMLElement.prototype as { scrollTop?: number }).scrollTop; });

  const log = () => screen.getByTestId('log');
  const drawn = () => [...log().querySelectorAll('[data-line]')].map(({ textContent }) => textContent);
  /** The line at the top edge of the screen, and how far into it that edge is. */
  const under = () => `${drawn()[Math.floor(top / LINE)]}+${top % LINE}`;
  const scrollTo = (to: number) => { top = to; act(() => { fireEvent.scroll(log()); }); };
  const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

  it('asks for nothing while its end is read, and for the next page well before the top', () => {
    pass(500);
    expect(onLoad).not.toHaveBeenCalled();
    scrollTo(1200);
    expect(onLoad).not.toHaveBeenCalled();
    scrollTo(900);
    expect(onLoad).toHaveBeenCalled();
  });

  it('draws a page once nothing moves, and the line under the thumb stays where it is', () => {
    act(() => { fireEvent.touchStart(log()); });
    scrollTo(730);
    show(blocks(0, 40), 'more');
    pass(1000);
    expect(drawn()[0]).toBe('M20');
    expect(under()).toBe('M27+30');
    // Lifted, it runs on by itself.
    act(() => { fireEvent.touchEnd(log(), { touches: [] }); });
    for (const to of [650, 560, 510]) { scrollTo(to); pass(60); expect(drawn()[0]).toBe('M20'); }
    expect(under()).toBe('M25+10');
    pass(200);
    expect(drawn()[0]).toBe('M0');
    expect(under()).toBe('M25+10');
  });

  it('says that a page is on its way until it is drawn, and only then where the beginning is', () => {
    act(() => { fireEvent.touchStart(log()); });
    show(blocks(20, 40), 'loading');
    expect(screen.getByRole('status')).toHaveTextContent('Loading earlier messages…');
    show(blocks(0, 40), 'start');
    expect(screen.queryByText('Start of the conversation')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Loading earlier messages…');
    act(() => { fireEvent.touchEnd(log(), { touches: [] }); });
    pass(200);
    expect(screen.getByText('Start of the conversation')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  // A log read again after a reconnect drops what has to be read once more, while what was said meanwhile comes in under it.
  it('keeps the line under the thumb when what is above it is dropped', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const at = [...(this.parentElement?.querySelectorAll(':scope > [data-line]') ?? [])].indexOf(this);
      const from = at < 0 ? 0 : at * LINE - top;
      return { top: from, bottom: at < 0 ? 0 : from + LINE } as DOMRect;
    });
    show(blocks(0, 40), 'more');
    pass(200);
    scrollTo(2030);
    expect(under()).toBe('M20+30');
    show(blocks(10, 41), 'more');
    expect(under()).toBe('M20+30');
  });

  it('does not name the beginning ahead of the page that has it, whichever is told first', () => {
    show(blocks(20, 40), 'loading');
    show(blocks(20, 40), 'start');
    expect(screen.queryByText('Start of the conversation')).toBeNull();
    show(blocks(0, 40), 'start');
    pass(200);
    expect(screen.getByText('Start of the conversation')).toBeTruthy();
  });

  it('keeps its place while new lines come below, before and after a page', () => {
    scrollTo(850);
    show(blocks(20, 43), 'loading');
    expect(under()).toBe('M28+50');
    show(blocks(10, 44), 'more');
    pass(200);
    expect(drawn()).toHaveLength(34);
    expect(under()).toBe('M28+50');
  });

  it('draws a page while a reply streams below it without a pause', () => {
    scrollTo(850);
    show(blocks(20, 40), 'loading');
    for (let i = 0; i < 20; i++) { show(blocks(0, 41 + i), 'more'); pass(50); }
    expect(drawn()[0]).toBe('M0');
    expect(under()).toBe('M28+50');
  });

  it('waits with a page for a list that is not on screen, and has its place when it is again', () => {
    scrollTo(530);
    show(blocks(20, 40), 'loading');
    hidden = true;
    show(blocks(0, 40), 'more');
    pass(500);
    hidden = false;
    expect(under()).toBe('M25+30');
    show(blocks(0, 41), 'more');
    pass(200);
    expect(drawn()[0]).toBe('M0');
    expect(under()).toBe('M25+30');
  });

  it('goes on by itself while the top is still near, and stops at a page that failed until asked', () => {
    scrollTo(100);
    onLoad.mockClear();
    show(blocks(18, 40), 'more');
    pass(200);
    expect(onLoad).toHaveBeenCalled();
    onLoad.mockClear();
    show(blocks(18, 40), 'failed');
    scrollTo(0);
    pass(500);
    expect(onLoad).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Earlier messages did not load.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onLoad).toHaveBeenCalledTimes(1);
  });

  it('fills a screen that its end alone does not', () => {
    top = 0;
    show(blocks(37, 40), 'more');
    pass(200);
    expect(onLoad).toHaveBeenCalled();
  });

  it('fetches no more than two pages for a screen they do not fill, until the person pulls at it or asks', () => {
    top = 0;
    for (let i = 0; i < 5; i++) { show(blocks(37, 40), 'loading'); pass(200); show(blocks(37, 40), 'more'); pass(200); }
    expect(onLoad).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Show earlier messages' }));
    expect(onLoad).toHaveBeenCalledTimes(3);
    act(() => { fireEvent.touchStart(log()); fireEvent.touchMove(log()); });
    pass(200);
    expect(onLoad).toHaveBeenCalledTimes(4);
  });

  it('does not wait for a finger that was lifted off something that is gone', () => {
    act(() => { fireEvent.touchStart(log()); });
    scrollTo(500);
    show(blocks(0, 40), 'more');
    pass(4000);
    expect(drawn()[0]).toBe('M0');
    expect(under()).toBe('M25+0');
  });

  it('is drawn as it is, with no line above it, where there are no pages', () => {
    show(blocks(20, 40), undefined);
    show(blocks(0, 40), undefined);
    expect(drawn()[0]).toBe('M0');
    expect(log().querySelector('.read-back')).toBeNull();
  });
});
