import { useCallback, useLayoutEffect, useRef } from 'react';

/** How far above the bottom still counts as reading the newest output. */
const PIN_SLACK_PX = 50;

export interface FollowOutputOptions {
  /**
   * Whether this surface follows its newest line right now. A first screen is
   * not a log — it has a hero at its top — so its host turns following off
   * until there is output to follow.
   */
  follow?: boolean;
  /**
   * How many messages the reader has sent from this surface. Each new one goes
   * to the bottom, wherever they had scrolled: theirs and its answer are there.
   */
  sent?: number;
}

/**
 * Keeps a live log on its newest output while the reader is at the bottom,
 * and leaves it where it is once they scroll up to read back. Every log in the
 * webviews that grows under the reader follows through this one hook.
 *
 * Returns the ref for the element that scrolls. `content` is what, on change,
 * may have added output. A newly attached element starts at its bottom, unless
 * `follow` is off: then it stays where it is, at the top a first screen opens on.
 */
export function useFollowOutput<T extends HTMLElement>(
  content: unknown[],
  { follow = true, sent = 0 }: FollowOutputOptions = {},
): (el: T | null) => void {
  const elRef = useRef<T | null>(null);
  const pinnedRef = useRef(true);
  /** Where we last put it. */
  const stuckAtRef = useRef<number | null>(null);
  const followRef = useRef(follow);
  // Output arriving after a first screen follows again, whatever the reader
  // did with the screen that came before it.
  if (follow !== followRef.current) {
    followRef.current = follow;
    if (follow) pinnedRef.current = true;
  }
  const sentRef = useRef(sent);
  if (sent !== sentRef.current) {
    sentRef.current = sent;
    pinnedRef.current = true;
  }
  const observeContentRef = useRef<(() => void) | null>(null);
  const detachRef = useRef<(() => void) | null>(null);

  // Instant, never smooth: a smooth scroll fires scroll events mid-animation
  // that read as "scrolled away" when a large block lands, which unpins it.
  const stick = useCallback(() => {
    const el = elRef.current;
    if (!el || !followRef.current || !pinnedRef.current) return;
    el.scrollTop = el.scrollHeight;
    stuckAtRef.current = el.scrollTop;
  }, []);

  const attach = useCallback((el: T | null) => {
    detachRef.current?.();
    detachRef.current = null;
    elRef.current = el;
    if (!el) return;

    pinnedRef.current = true;
    const reread = (): void => {
      pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < PIN_SLACK_PX;
    };
    // The event of our own scroll can come after more has grown below it: a log
    // still where we left it is no reader leaving the bottom.
    const onScroll = (): void => {
      if (!pinnedRef.current || el.scrollTop !== stuckAtRef.current) reread();
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    // A disclosure opened at the bottom grows the log below the reader without
    // a scroll event; re-read where they are once it has drawn, so the next
    // output does not carry them past what they opened.
    let disclosed: ReturnType<typeof setTimeout> | undefined;
    const onClick = (event: MouseEvent): void => {
      if (!(event.target instanceof Element) || !event.target.closest('[aria-expanded]')) return;
      // A resize can arrive before the timer re-reads the expanded row.
      pinnedRef.current = false;
      clearTimeout(disclosed);
      disclosed = setTimeout(reread, 0);
    };
    el.addEventListener('click', onClick);
    // What shares the view with the log (a composer, a dock, a banner) takes
    // height from it without a scroll event, pushing the newest lines out.
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(stick);
    observer?.observe(el);
    // Diagrams can finish after the last message. A session switch replaces
    // the conversation without replacing its scroller.
    let conversation: Element | null = null;
    observeContentRef.current = () => {
      const next = el.querySelector(':scope > .conversation');
      if (next === conversation) return;
      if (conversation) observer?.unobserve(conversation);
      conversation = next;
      if (conversation) observer?.observe(conversation);
    };
    detachRef.current = () => {
      observeContentRef.current = null;
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('click', onClick);
      clearTimeout(disclosed);
      observer?.disconnect();
    };
    stick();
  }, [stick]);

  useLayoutEffect(() => { observeContentRef.current?.(); });
  useLayoutEffect(stick, [...content, sent]);
  // The scroller outlives the log it held, and its place in that log is no place on a first screen.
  useLayoutEffect(() => { if (!follow && elRef.current) elRef.current.scrollTop = 0; }, [follow]);

  return attach;
}
