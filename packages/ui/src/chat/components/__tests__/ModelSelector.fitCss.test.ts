import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * A model's name is one unbroken line, and a task card can be 220px of it.
 * jsdom has no layout, so the rules that let the picker give way are read as
 * text; the desktop tour measures the same thing in a real window.
 */
const css = readFileSync(fileURLToPath(new URL('../../../styles.css', import.meta.url)), 'utf8');
const declarations = (selector: string): string => {
  const match = new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(css);
  expect(match, `no rule for ${selector}`).not.toBeNull();
  return match![1];
};

describe('a model name longer than its task card', () => {
  it('lets the picker shrink below the name, so the label ends in its ellipsis', () => {
    expect(declarations('.model-selector-row > .model-picker')).toContain('min-width: 0;');
    expect(declarations('.model-picker-label')).toContain('text-overflow: ellipsis;');
  });
});
