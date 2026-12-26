import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(fileURLToPath(new URL('../changes.css', import.meta.url)), 'utf8');

/** jsdom has no layout: beside Revert and Show in plan, one line left the runner a 12px sliver. */
describe("a review group's row", () => {
  it('gives its buttons a line of their own rather than squeezing out who ran it', () => {
    expect(css).toMatch(/\.changes-group-head \.task-row-status \{[^}]*flex-wrap: wrap/);
  });
});
