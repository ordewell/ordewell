import { useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';

/** Below this a pane has no room for the logo and all there is to know: the words go first. */
const SHORT_PANE_PX = 420;

/** The space a page was last placed in, and how tall it was there. */
interface Placed { room: number; width: number; content: number; short: boolean }

const differs = (a: number, b: number): boolean => Math.abs(a - b) > 1;

function shownChildren(page: HTMLElement): DOMRect[] {
  return [...page.children].map((child) => child.getBoundingClientRect()).filter((box) => box.height > 0);
}

/** How far down the page's first line is when the page is centred, whatever holds it now. */
function centredTop(page: HTMLElement): number | undefined {
  const { justifyContent, paddingTop } = page.style;
  page.style.justifyContent = '';
  page.style.paddingTop = '';
  const first = shownChildren(page)[0];
  const top = first && first.top - page.getBoundingClientRect().top;
  page.style.justifyContent = justifyContent;
  page.style.paddingTop = paddingTop;
  return top;
}

/**
 * Keeps a page centred in its pane from moving while `held`: its first line
 * stays as far down as it last was, however the composer below it grows or
 * whatever note comes late. It is placed anew only where holding would hide
 * what it says: the window or a panel changed the room it has, or a late note
 * no longer fits. `short` says the pane is, and keeps too: a logo that came or
 * went would move the rest.
 */
export function useHeldPlace(held: boolean): { ref: RefObject<HTMLDivElement>; style?: CSSProperties; short: boolean } {
  const ref = useRef<HTMLDivElement>(null);
  const placed = useRef<Placed | undefined>(undefined);
  const [top, setTop] = useState<number | undefined>(undefined);
  const [short, setShort] = useState(false);

  // After every draw, since anything drawn moves what is centred.
  useLayoutEffect(() => {
    const page = ref.current;
    const pane = page?.parentElement;
    if (!page || !pane) return;
    const place = (): void => {
      const shown = shownChildren(page);
      if (pane.clientHeight === 0 || shown.length === 0) return;
      const frame = pane.getBoundingClientRect();
      const now: Placed = {
        // Down to the end of what holds the pane and the composer, so a composer that grows takes none of it.
        room: (pane.parentElement ?? pane).getBoundingClientRect().bottom - frame.top,
        width: frame.width,
        content: shown[shown.length - 1].bottom - shown[0].top,
        short,
      };
      const was = placed.current;
      if (held && was) {
        const moved = differs(now.room, was.room) || differs(now.width, was.width) || now.short !== was.short;
        const cut = now.content > was.content + 1 && pane.scrollHeight > pane.clientHeight;
        if (!moved && !cut) return;
      }
      placed.current = now;
      setShort(pane.clientHeight < SHORT_PANE_PX);
      setTop(centredTop(page));
    };
    place();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(place);
    observer.observe(page);
    // The pane too: a page longer than it keeps its own size as the pane changes.
    observer.observe(pane);
    return () => observer.disconnect();
  });

  return held && top !== undefined ? { ref, short, style: { justifyContent: 'flex-start', paddingTop: top } } : { ref, short };
}
