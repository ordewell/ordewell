import { describe, expect, it } from 'vitest';
import { textHead, textTail } from '../textCut';

describe('textHead', () => {
  it('keeps a character past U+FFFF whole or leaves it out', () => {
    expect(textHead('ab😀cd', 2)).toBe('ab');
    expect(textHead('ab😀cd', 3)).toBe('ab');
    expect(textHead('ab😀cd', 4)).toBe('ab😀');
    expect(textHead('abc', 10)).toBe('abc');
    expect(textHead('abc', -1)).toBe('');
  });
});

describe('textTail', () => {
  it('keeps a character past U+FFFF whole or leaves it out', () => {
    expect(textTail('ab😀cd', 2)).toBe('cd');
    expect(textTail('ab😀cd', 3)).toBe('cd');
    expect(textTail('ab😀cd', 4)).toBe('😀cd');
    expect(textTail('abc', 10)).toBe('abc');
    expect(textTail('abc', 0)).toBe('');
  });
});
