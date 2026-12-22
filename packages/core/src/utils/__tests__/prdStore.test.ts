import { describe, expect, it } from 'vitest';
import { extractPrdBlock, sanitizeSlug } from '../prdStore';

describe('sanitizeSlug', () => {
  it('collapses runs of hyphens produced by spaces and dashes', () => {
    expect(sanitizeSlug('Fix bug - part 2')).toBe('fix-bug-part-2');
  });

  it('returns an empty slug for punctuation only', () => {
    expect(sanitizeSlug('!? -- ...')).toBe('');
  });

  it('cuts a long input to 80 characters', () => {
    expect(sanitizeSlug('a'.repeat(100))).toBe('a'.repeat(80));
  });

  it('lowercases uppercase letters and trims edge separators', () => {
    expect(sanitizeSlug('  My   Feature  ')).toBe('my-feature');
  });
});

describe('extractPrdBlock', () => {
  it('sanitizes the declared slug and trims the markdown', () => {
    const text = [
      'Before',
      '<!-- ORDEWELL_PRD_START slug="X Y" -->',
      '# Title',
      '',
      'Body',
      '<!-- ORDEWELL_PRD_END -->',
      'After',
    ].join('\n');

    expect(extractPrdBlock(text)).toEqual({
      slug: 'x-y',
      markdown: '# Title\n\nBody',
    });
  });

  it('returns null without a complete block or with an empty slug', () => {
    expect(extractPrdBlock('no block here')).toBeNull();
    expect(
      extractPrdBlock(
        '<!-- ORDEWELL_PRD_START slug="!?" -->\nBody\n<!-- ORDEWELL_PRD_END -->',
      ),
    ).toBeNull();
  });
});
