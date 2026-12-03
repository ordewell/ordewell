import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * A title-bar popover hangs over whatever the centre shows, and a Monaco editor
 * does not contain its own z-index: a diff's split sash is stacked against the
 * whole window. jsdom has no layout, so the two stylesheets are read as text.
 */
const zIndexOf = (path: string, selector: string): number => {
  const match = new RegExp(`(?:^|\\n)\\${selector}\\s*\\{[^}]*?z-index:\\s*(\\d+)`).exec(readFileSync(path, 'utf8'));
  expect(match, `no z-index on ${selector}`).not.toBeNull();
  return Number(match![1]);
};

describe('a title-bar popover over an editor', () => {
  it("is stacked above Monaco's split sash, so the sash never covers its buttons", () => {
    // Read from the installed package, whose export map offers no stylesheet to resolve.
    const monaco = fileURLToPath(new URL('../../../../../../node_modules/monaco-editor/esm/vs/base/browser/ui/sash/sash.css', import.meta.url));
    const frame = fileURLToPath(new URL('../frame.css', import.meta.url));
    expect(zIndexOf(frame, '.frame-popover')).toBeGreaterThan(zIndexOf(monaco, '.monaco-sash'));
  });
});
