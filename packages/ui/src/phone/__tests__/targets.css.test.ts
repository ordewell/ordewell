import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/*
 * What a finger can hit, as stylesheet text, since jsdom has no layout. A button
 * is drawn small and reaches further by its `::after`, in the page's own
 * pixels, which the app draws smaller or larger with the person's text size.
 */
const css = readFileSync(fileURLToPath(new URL('../phone.css', import.meta.url)), 'utf8');

/** The page's scale at the smallest text size: SessionScreen.swift's base and its floor. */
const SMALLEST = (17 / 13) * 0.85;

/** A length of `inset` at `scale`, in page pixels: `px`, `0`, `calc()`, `min()` and `var(--phone-scale)`. */
function length(value: string, scale: number): number {
  const sum = value.replaceAll('var(--phone-scale)', String(scale)).replaceAll('px', '').replaceAll('calc(', '(').replaceAll('min(', 'Math.min(');
  return Number(new Function(`return ${sum};`)());
}

/** `inset`'s values, each a word or a call with its brackets. */
function values(inset: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let word = '';
  for (const c of `${inset} `) {
    depth += c === '(' ? 1 : c === ')' ? -1 : 0;
    if (c === ' ' && depth === 0) {
      if (word) out.push(word);
      word = '';
    } else word += c;
  }
  return out;
}

/** The points a button can be hit across and down at `scale`. */
function reach(button: string, scale: number): { width: number; height: number } {
  const drawn = Number(new RegExp(`\\.phone \\.${button} \\{[^}]*?width: (\\d+)px; height: (\\d+)px`).exec(css)?.[1]);
  const inset = new RegExp(`\\.phone \\.${button}::after \\{[^}]*?inset: ([^;]+);`).exec(css)?.[1];
  const [top, side, bottom] = values(inset!).map((v) => length(v, scale)) as [number, number, number];
  return { width: (drawn - 2 * side) * scale, height: (drawn - top - bottom) * scale };
}

describe('the composer\'s round buttons on a phone', () => {
  it.each(['add-files', 'send-btn'])('.%s can be hit across 44 points at every text size', (button) => {
    for (const scale of [SMALLEST, 17 / 13, (17 / 13) * 1.9]) {
      const { width, height } = reach(button, scale);
      expect(width).toBeGreaterThanOrEqual(44 - 1e-9);
      expect(height).toBeGreaterThanOrEqual(44 - 1e-9);
    }
  });
});
