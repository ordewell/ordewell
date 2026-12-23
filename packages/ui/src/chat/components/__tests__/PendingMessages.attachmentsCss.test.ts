import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const css = readFileSync(fileURLToPath(new URL('../../../styles.css', import.meta.url)), 'utf8');
const declarations = (selector: string): string => {
  const match = new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(css);
  expect(match, `no rule for ${selector}`).not.toBeNull();
  return match![1];
};

describe('the attachments of a queued message in a narrow panel', () => {
  it('shares one line equally up to each name, so a short name stays whole beside a long one', () => {
    const row = declarations('.pending-message .chat-msg-attachments');
    expect(row).toContain('display: grid;');
    expect(row).toContain('grid-auto-flow: column;');
    expect(row).toContain('grid-auto-columns: minmax(18px, max-content);');
    expect(row).toContain('overflow: hidden;');
  });

  it('lets a long name shrink to its share', () => {
    expect(declarations('.pending-message .chat-msg-attachment')).toContain('min-width: 0;');
  });
});
