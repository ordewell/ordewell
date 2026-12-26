import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/*
 * How wide the session page's column is, as stylesheet text, since jsdom has no
 * layout. The sides are the page's one margin: every card, row and field stands
 * inside them.
 */
const css = readFileSync(fileURLToPath(new URL('../phone.css', import.meta.url)), 'utf8');

/** The side margin in points on a screen `width` points wide, at the text size that draws the page at `scale`. */
function side(width: number, scale: number): number {
  const declared = /--phone-side: ([^;]+);/.exec(css)?.[1] ?? '';
  const sum = declared
    .replaceAll('var(--phone-scale)', String(scale))
    .replaceAll('100vw', String(width / scale))
    .replaceAll('px', '')
    .replaceAll('calc(', '(')
    .replaceAll('max(', 'Math.max(');
  return Number(new Function(`return ${sum};`)()) * scale;
}

/** SessionScreen.swift's base, at the smallest, the standard and the largest text size. */
const SCALES = [(17 / 13) * 0.85, 17 / 13, (17 / 13) * 1.9];

describe('the session page\'s side margins', () => {
  it.each(SCALES)('are the system\'s 20 points on a phone and on half an iPad (scale %f)', (scale) => {
    for (const width of [320, 393, 440, 688]) expect(side(width, scale)).toBeCloseTo(20);
  });

  it.each(SCALES)('leave a column of 700 points in the middle of a whole iPad (scale %f)', (scale) => {
    for (const width of [1032, 1376]) expect(width - 2 * side(width, scale)).toBeCloseTo(700);
  });
});
