/**
 * Where the PDF viewer's pages sit, worked out from their sizes alone rather
 * than measured, so the pages not drawn take their room before they are, and
 * the viewer knows which ones a scroll position shows.
 */

/** The room around the pages and between two of them, in CSS pixels: pdf.css spaces them the same. */
export const PAD = 16;
export const GAP = 16;

export const MIN_SCALE = 0.25;
export const MAX_SCALE = 4;
/** The zoom levels the buttons step through, as most PDF readers offer them. */
const STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];

export interface Size { width: number; height: number }

const clamp = (scale: number): number => Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));

/** The scale at which the widest page fills the scroller's width, inside its padding. */
export function fitWidth(viewWidth: number, sizes: readonly Size[]): number {
  const widest = Math.max(0, ...sizes.map((size) => size.width));
  if (viewWidth <= 0 || widest <= 0) return 1;
  return clamp((viewWidth - 2 * PAD) / widest);
}

export function zoomIn(scale: number): number {
  return STEPS.find((step) => step > scale + 0.001) ?? MAX_SCALE;
}

export function zoomOut(scale: number): number {
  return [...STEPS].reverse().find((step) => step < scale - 0.001) ?? MIN_SCALE;
}

/**
 * The most pixels one page's canvas holds, as pdf.js's own viewer caps it
 * (`maxCanvasPixels`): past it a page at a high zoom on a dense screen would
 * take hundreds of megabytes, or more than Chromium draws at all.
 */
export const MAX_CANVAS_PIXELS = 2 ** 25;

/**
 * The pixel ratio to draw a page of `size` at `scale` with: the screen's, or
 * less where that would pass {@link MAX_CANVAS_PIXELS}. The canvas fills the
 * page's room whatever its pixels, so a capped page is only less sharp.
 */
export function canvasRatio(size: Size, scale: number, ratio: number): number {
  const pixels = size.width * scale * ratio * size.height * scale * ratio;
  return pixels <= MAX_CANVAS_PIXELS ? ratio : ratio * Math.sqrt(MAX_CANVAS_PIXELS / pixels);
}

/** Each page's top edge in the scroller's content at `scale`. */
export function pageTops(sizes: readonly Size[], scale: number): number[] {
  const tops: number[] = [];
  let y = PAD;
  for (const size of sizes) {
    tops.push(y);
    y += size.height * scale + GAP;
  }
  return tops;
}

/** The page, from 1, at the top of a scroller scrolled to `scrollTop`: the last whose top is above that edge. */
export function pageAt(tops: readonly number[], scrollTop: number): number {
  const edge = scrollTop + PAD + 1;
  let page = 1;
  for (let i = 0; i < tops.length && tops[i] <= edge; i++) page = i + 1;
  return page;
}

/**
 * The pages to draw, from 1: those the scroller shows, one more on each side
 * so a scroll finds the next one ready, and the page `current` and its
 * neighbours, which a jump has just asked for.
 */
export function pagesToDraw(sizes: readonly Size[], scale: number, scrollTop: number, viewHeight: number, current: number): Set<number> {
  const tops = pageTops(sizes, scale);
  const shown: number[] = [];
  tops.forEach((top, i) => {
    const bottom = top + sizes[i].height * scale;
    if (bottom >= scrollTop && top <= scrollTop + viewHeight) shown.push(i + 1);
  });
  const pages = new Set<number>();
  const around = (page: number): void => {
    for (const n of [page - 1, page, page + 1]) if (n >= 1 && n <= sizes.length) pages.add(n);
  };
  shown.forEach(around);
  around(current);
  return pages;
}
