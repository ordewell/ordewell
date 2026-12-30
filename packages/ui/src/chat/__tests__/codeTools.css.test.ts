import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Where the code tools stand, as stylesheet text, since jsdom has no layout. */
const css = readFileSync(fileURLToPath(new URL('../../styles.css', import.meta.url)), 'utf8');
const rule = (selector: string): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\n)[ \\t]*${escaped}[ \\t]*\\{([^}]*)\\}`).exec(css)?.[1] ?? '';
};
const touch = css.slice(css.indexOf('@media (hover: none) {\n  .code-block {'));

describe('a code block\'s tools', () => {
  it('have a gutter of their own, so they are never over the code', () => {
    expect(rule('.code-block')).toContain('padding-right: calc(var(--code-tool-size) + 8px);');
    expect(rule('.code-tools')).toContain('flex-direction: column;');
  });

  it('are always drawn, and larger, where there is no pointer to hover with', () => {
    expect(touch).toMatch(/^@media \(hover: none\) \{\n {2}\.code-block \{\s*--code-tool-size: var\(--ow-hit-icon, 28px\);\s*\}\s*\.code-tools \{\s*opacity: 1;/);
  });

  it('offer wrapping only on a block with a line wider than itself', () => {
    expect(rule('.code-wrap')).toContain('display: none;');
    expect(css).toContain('.code-block[data-wide] > .code-tools .code-wrap,\n.code-wrap:has(input:checked) {\n  display: inline-flex;');
  });
});
