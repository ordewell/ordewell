import { qrCode } from '@ordewell/core';

/** A scanner is owed four light modules around the code; two are enough in practice, and fit a narrower window. */
const MARGIN = 4;
const LEAST_MARGIN = 2;

/**
 * Colours of the 256 colour cube, which a theme does not repaint as it does
 * the sixteen named ones, so the code is dark on light on a dark terminal too.
 */
const DARK = 16;
const LIGHT = 231;

/**
 * `text` as lines to print, each holding two rows of modules: the upper is the
 * half block, the lower its background. Both are always painted, NO_COLOR or
 * not: without its colours there is no code. The one character used is in every
 * Windows console font. Undefined when `columns` cannot hold it.
 */
export function terminalQr(text: string, columns: number): string[] | undefined {
  const modules = qrCode(text);
  const margin = Math.min(MARGIN, Math.floor((columns - modules.length) / 2));
  if (margin < LEAST_MARGIN) return undefined;
  const colour = (y: number, x: number): number => (modules[y - margin]?.[x - margin] ? DARK : LIGHT);
  const side = modules.length + 2 * margin;
  const lines: string[] = [];
  for (let y = 0; y < side; y += 2) {
    let line = '';
    let painted = '';
    for (let x = 0; x < side; x += 1) {
      const paint = `\x1b[38;5;${colour(y, x)};48;5;${colour(y + 1, x)}m`;
      line += paint === painted ? '▀' : `${paint}▀`;
      painted = paint;
    }
    lines.push(`${line}\x1b[0m`);
  }
  return lines;
}

/** The columns {@link terminalQr} needs for `text`. */
export function terminalQrColumns(text: string): number {
  return qrCode(text).length + 2 * LEAST_MARGIN;
}
