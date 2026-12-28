import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/* A page that is only as it was last known shows nothing at work: jsdom runs no stylesheet, so its text is read. */
const read = (file: string): string => readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** What waits for this phone's own read or tap, which goes on whatever the computer does; the last is no part of the page. */
const OWN = ['.ow-spin', '.ow-loading-mark', '.planner-login-spinner', '.plan-action-spinner', '.loading-pulse', '.rs-pulse', '.rs-loading-dot', '.ow-glide .ow-glide-down', '.ow-glide .ow-glide-up'];

const moving = [...`${read('../../styles.css')}${read('../../design.css')}`.matchAll(/([^{}]+)\{[^{}]*animation:[^;}]*infinite/g)].map(([, selector]) => selector!.trim());
const still = [...read('../phone.css').matchAll(/([^{}]+)\{ animation: none; \}/g)].flatMap(([, selectors]) => selectors!.split(',').map((one) => one.trim()));

describe('the signs of work on a page that is only last known', () => {
  it('all hold still', () => {
    expect(moving.length).toBeGreaterThan(10);
    expect(moving.filter((one) => !OWN.includes(one) && !still.includes(`.phone[data-behind] ${one}`))).toEqual([]);
  });
});
