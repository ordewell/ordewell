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

/** The sidebar scrolls whole, so a row at its end was below the window's edge with one task of five files. */
describe('Merge all in the sidebar', () => {
  it('stays at the foot of what is in view, however long the lists above it', () => {
    expect(css).toMatch(/\.frame-sidebar-section:has\(> \.changes-merge\) \{[^}]*position: sticky;[^}]*bottom: 0/);
  });
});
