import { uiText } from '@ordewell/core/plan-utils';
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef } from 'react';
import { flushSync } from 'react-dom';
import type { DisplayBlock } from '@ordewell/core';
import { LoadingState } from '../design/LoadingState';
import type { ReadingBack } from '../shared/readingBack';

export interface ReadBack {
  state: ReadingBack;
  /** Asks for the page before the oldest line. */
  onLoad(): void;
}

/** A page is asked for this many screens before the person would reach its place. */
const AHEAD_SCREENS = 2.5;
/** A log scrolls no more once it has said nothing of it for so long. */
const SETTLED_MS = 120;
/** A finger that lifted off something taken away meanwhile is never told of: one that moved nothing for so long is no longer waited for. */
const HELD_MS = 3_000;
const AT_END_PX = 50;
/** Pages fetched for a screen that is not full, with nobody asking: a planner's hundred steps are one closed line, and may be all there is for many. */
const MOST_UNASKED = 2;

/** The elements from the top edge of a log down, the innermost first: one of them outlives a redraw. */
function linesUnder(list: Element): Element[] {
  const edge = list.getBoundingClientRect().top;
  const found: Element[] = [];
  for (let at: Element | undefined = list; (at = [...at.children].find((child) => child.getBoundingClientRect().bottom > edge));) {
    found.unshift(at, ...(at.nextElementSibling ? [at.nextElementSibling] : []));
  }
  return found;
}

/**
 * Reads a log back a page at a time under the person's thumb. The next page is
 * asked for before they reach the top, and is drawn only once nothing moves:
 * to set the scroll place while a finger or its momentum moves it would stop
 * the one or be undone by the other. Then what is on screen stays where it is,
 * since the page takes its room above it.
 *
 * `shown` is what to draw of `blocks`, `sign` what to say above it, and `list`
 * the ref of the element that scrolls. Without `back` a log has no pages, and
 * is drawn as it is.
 */
export function useReadBack<T extends HTMLElement>(blocks: readonly DisplayBlock[], back: ReadBack | undefined): { shown: readonly DisplayBlock[]; sign: ReadBack | undefined; list: (el: T | null) => void } {
  const el = useRef<T | null>(null);
  /** The first block drawn, while what is before it waits. */
  const top = useRef<string>();
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const first = blocks[0]?.id;
  const from = back && top.current !== undefined ? Math.max(blocks.findIndex(({ id }) => id === top.current), 0) : 0;
  const shown = useMemo(() => (from > 0 ? blocks.slice(from) : blocks), [blocks, from]);
  const waits = from > 0;

  // What was drawn first is gone: a log read again dropped it, and what stood under it keeps its place.
  // Measured here, while the screen still has what is being dropped.
  const marks = useRef<readonly (readonly [Element, number])[]>([]);
  if (back && el.current && top.current !== undefined && !blocks.some(({ id }) => id === top.current)) {
    marks.current = linesUnder(el.current).map((line) => [line, line.getBoundingClientRect().top] as const);
  }
  useLayoutEffect(() => {
    const [line, at] = marks.current.find(([one]) => one.isConnected) ?? [];
    marks.current = [];
    if (line && el.current) el.current.scrollTop += line.getBoundingClientRect().top - at!;
  });
  useLayoutEffect(() => { if (!waits) top.current = first; }, [waits, first]);

  // The page and the word that it came are told apart: until both had time to be here, it is on its way.
  const said = useRef(back?.state);
  if (said.current !== 'loading' || (back?.state !== 'more' && back?.state !== 'start')) said.current = back?.state;

  const now = useRef({ back, waits, first });
  now.current = { back, waits, first };
  const touched = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const unasked = useRef(0);

  const ask = useCallback(() => {
    const list = el.current;
    const { back: reads, waits: page } = now.current;
    if (!list || page || reads?.state !== 'more' || list.clientHeight === 0) return;
    const { scrollTop, scrollHeight, clientHeight } = list;
    if (scrollTop >= AHEAD_SCREENS * clientHeight) return;
    // At its end it is being followed, not read back, unless the end is all there is to see.
    if (scrollHeight - scrollTop - clientHeight > AT_END_PX) unasked.current = 0;
    else if (scrollHeight >= 1.5 * clientHeight || unasked.current++ >= MOST_UNASKED) return;
    reads.onLoad();
  }, []);

  /** `anew`: something moved, and the wait starts over. What is only drawn below it, a reply as it streams, puts nothing off. */
  const settle = useCallback((anew = false) => {
    if (timer.current !== undefined && !anew) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = undefined;
      const list = el.current;
      if (!list || !now.current.waits) {
        if (said.current !== now.current.back?.state) { said.current = now.current.back?.state; redraw(); }
        ask();
        return;
      }
      // Not on screen it has no height to keep a place by: it is drawn once it is shown.
      if (list.clientHeight === 0) return;
      if (touched.current !== null && Date.now() - touched.current < HELD_MS) { settle(); return; }
      const below = list.scrollHeight - list.scrollTop;
      top.current = now.current.first;
      said.current = now.current.back?.state;
      flushSync(redraw);
      list.scrollTop = list.scrollHeight - below;
      ask();
    }, SETTLED_MS);
  }, [ask]);

  const detach = useRef<() => void>();
  const list = useCallback((next: T | null) => {
    detach.current?.();
    detach.current = undefined;
    el.current = next;
    if (!next) return;
    const onScroll = (): void => { if (touched.current !== null) touched.current = Date.now(); ask(); settle(true); };
    const onTouch = (): void => { touched.current = Date.now(); };
    // What does not scroll is pulled at for more.
    const onPull = (): void => { onTouch(); if (next.scrollHeight <= next.clientHeight + 1) { unasked.current = 0; settle(true); } };
    const onLift = (event: TouchEvent): void => { if (event.touches.length === 0) touched.current = null; settle(true); };
    next.addEventListener('scroll', onScroll, { passive: true });
    next.addEventListener('touchstart', onTouch, { passive: true });
    next.addEventListener('touchmove', onPull, { passive: true });
    next.addEventListener('touchend', onLift, { passive: true });
    next.addEventListener('touchcancel', onLift, { passive: true });
    // Shown again, or given another height, it may have room for more.
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => settle());
    observer?.observe(next);
    detach.current = () => {
      next.removeEventListener('scroll', onScroll);
      next.removeEventListener('touchstart', onTouch);
      next.removeEventListener('touchmove', onPull);
      next.removeEventListener('touchend', onLift);
      next.removeEventListener('touchcancel', onLift);
      observer?.disconnect();
      clearTimeout(timer.current);
      timer.current = undefined;
    };
  }, [ask, settle]);

  const state = back?.state;
  useEffect(() => { if (state !== undefined) settle(); }, [state, blocks, settle]);

  // What is there and waits is still on its way to the person.
  const says = waits ? 'loading' : said.current;
  const sign = useMemo(() => back && says && { ...back, state: says }, [back, says]);
  return { shown, sign, list };
}

const WORDS = {
  messages: { more: uiText('Show earlier messages'), loading: uiText('Loading earlier messages…'), failed: uiText('Earlier messages did not load.'), start: uiText('Start of the conversation'), elsewhere: uiText('Earlier messages are on the computer.') },
  log: { more: uiText('Show the earlier log'), loading: uiText('Loading the earlier log…'), failed: uiText('The earlier log did not load.'), start: uiText('Start of the log'), elsewhere: uiText('The earlier log is on the computer.') },
};

/** The line above the oldest one. It has its room whatever it says, so nothing moves when it changes. */
export function ReadBackSign({ back, of }: { back: ReadBack | undefined; of: keyof typeof WORDS }): JSX.Element | null {
  if (!back) return null;
  const words = WORDS[of];
  return (
    <div className="read-back" data-state={back.state}>
      {back.state === 'more' && <button type="button" className="read-back-again" onClick={back.onLoad}>{words.more}</button>}
      {back.state === 'loading' && <LoadingState inline label={words.loading} />}
      {back.state === 'failed' && <span role="alert">{words.failed} <button type="button" className="read-back-again" onClick={back.onLoad}>{uiText("Try again")}</button></span>}
      {(back.state === 'start' || back.state === 'elsewhere') && <span>{words[back.state]}</span>}
    </div>
  );
}
