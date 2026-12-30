import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const css = readFileSync(fileURLToPath(new URL('../../styles.css', import.meta.url)), 'utf8');

/**
 * In VS Code's dark theme the accent is the button's fill, 3.6:1 as text on the
 * editor's background; the theme's link colour is the one made to be read.
 */
describe('the start screen\'s text buttons and links', () => {
  it.each(['.start-back', '.agent-choice-actions a,\n.copy-command'])('%s is drawn in the link colour, not the accent', (selector) => {
    const at = css.indexOf(`\n${selector} {`);
    expect(at).toBeGreaterThan(-1);
    expect(css.slice(at, css.indexOf('}', at))).toContain('color: var(--ow-fg-link, var(--accent));');
  });
});
