import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * A task card clips what sticks out (`.task-card { overflow: hidden }`), so text
 * in it has to wrap: a guide step with a long path such as
 * `/Applications/Xcode.app/Contents/Developer` was cut at the card edge. jsdom
 * does no layout, so this reads the stylesheet as text, as
 * TaskCheck.ringCss.adversarial.test.ts does.
 */
const css = readFileSync(fileURLToPath(new URL('../../../styles.css', import.meta.url)), 'utf8');

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The declaration block of the rule whose selector is exactly `selector`. */
function block(selector: string): string {
  const match = new RegExp(`(?:^|\\n)${escape(selector)}\\s*\\{([^}]*)\\}`).exec(css);
  expect(match, `no rule for ${selector}`).not.toBeNull();
  return match![1];
}

describe('task card text wraps inside the card', () => {
  it.each(['.user-step-text', '.step-text'])('lets %s, a flex child, shrink and break a long word', (selector) => {
    const rule = block(selector);
    expect(rule).toContain('min-width: 0;');
    expect(rule).toContain('overflow-wrap: anywhere;');
  });

  it('keeps the executing step text filling its row', () => {
    expect(block('.step-text')).toContain('flex: 1;');
  });

  it.each(['.task-description', '.task-review-summary', '.check-detail'])('breaks a long word in %s', (selector) => {
    expect(block(selector)).toContain('overflow-wrap: anywhere;');
  });

  it('still clips the card itself, which also rounds its corners', () => {
    expect(block('.task-card')).toContain('overflow: hidden;');
  });
});
