import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** jsdom has no layout, so the rule is read as text: the column would stretch the button over the whole row. */
it('keeps the suggested tree budget button as wide as its words', () => {
  const css = readFileSync(fileURLToPath(new URL('../settings.css', import.meta.url)), 'utf8');
  expect(/\.settings-subplanners > \.ow-button \{([^}]*)\}/.exec(css)?.[1]).toContain('align-self: flex-start');
});
