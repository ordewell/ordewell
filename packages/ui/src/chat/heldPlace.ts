import { useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';

/** Below this a pane has no room for the logo and all there is to know: the words go first. */
const SHORT_PANE_PX = 420;

/**
 * Keeps a page centred in its pane from moving while `held`: its first line
 * stays as far down as it last was, however the pane shrinks (a composer that
 * grows) or the page gets longer (a note that comes late). `short` says the
 * pane is, and keeps too: a logo that came or went would move the rest.
 */
export function useHeldPlace(held: boolean): { ref: RefObject<HTMLDivElement>; style?: CSSProperties; short: boolean } {
  const ref = useRef<HTMLDivElement>(null);
  const top = useRef<number | undefined>(undefined);
  const [short, setShort] = useState(false);

  // After every draw, since anything drawn moves what is centred.
  useLayoutEffect(() => {
    const page = ref.current;
    if (!page || (held && top.current !== undefined)) return;
    const measure = (): void => {
      const pane = page.parentElement?.clientHeight ?? 0;
      if (pane > 0) setShort(pane < SHORT_PANE_PX);
      const first = [...page.children].find((child) => child.getBoundingClientRect().height > 0);
      if (first) top.current = first.getBoundingClientRect().top - page.getBoundingClientRect().top;
    };
    measure();
    if (held || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(page);
    // The pane too: a page longer than it keeps its own size as the pane changes.
    if (page.parentElement) observer.observe(page.parentElement);
    return () => observer.disconnect();
  });

  return held && top.current !== undefined ? { ref, short, style: { justifyContent: 'flex-start', paddingTop: top.current } } : { ref, short };
}
