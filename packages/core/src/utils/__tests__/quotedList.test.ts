import { describe, expect, it } from 'vitest';
import { quotedList } from '../quotedList';

describe('quotedList', () => {
  it('returns an empty string for no items', () => {
    expect(quotedList([])).toBe('');
  });

  it('quotes a single item without a conjunction', () => {
    expect(quotedList(['A'])).toBe('"A"');
  });

  it('joins two items with " and "', () => {
    expect(quotedList(['A', 'B'])).toBe('"A" and "B"');
  });

  it('joins three or more items with commas and a final " and "', () => {
    expect(quotedList(['A', 'B', 'C'])).toBe('"A", "B" and "C"');
    expect(quotedList(['A', 'B', 'C', 'D'])).toBe('"A", "B", "C" and "D"');
  });

  it('does not escape double quotes inside an item (current behaviour)', () => {
    expect(quotedList(['He said "hi"'])).toBe('"He said "hi""');
  });
});
