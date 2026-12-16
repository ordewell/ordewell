import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Mouse focus targets draw no ring, since a click in the log focuses one before a selection. */
const css = readFileSync(fileURLToPath(new URL('../../styles.css', import.meta.url)), 'utf8');

describe('the task log focus targets', () => {
  it('draw no focus ring on the container or the log body', () => {
    expect(css).toMatch(/\.task-log-container:focus,\s*\.task-log-body:focus\s*\{\s*outline: none;\s*\}/);
  });
});
