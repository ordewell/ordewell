import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * How many rows a closed block may take, as stylesheet text, since jsdom has no
 * layout: the text these hold comes from a model or a tool and may be thousands
 * of words on one line, so only a cut in the stylesheet bounds it.
 */
const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
const css = read('../../styles.css');
const phone = read('../../phone/phone.css');
function block(source: string, selector: string): string {
  const at = source.indexOf(`\n${selector} {`);
  expect(at, `no rule for ${selector}`).toBeGreaterThan(-1);
  return source.slice(source.indexOf('{', at), source.indexOf('}', at));
}

describe('a closed block', () => {
  it('is three rows for a subagent at most: one line of what it is, two of what it said', () => {
    for (const selector of ['.subagent-card-brief', '.subagent-card-model']) {
      expect(block(css, selector)).toMatch(/white-space: nowrap/);
      expect(block(css, selector)).toMatch(/text-overflow: ellipsis/);
    }
    expect(block(css, '.subagent-card-preview')).toMatch(/-webkit-line-clamp: 2;[^}]*overflow: hidden/);
    expect(block(css, ".subagent-card[data-status='running'] .subagent-card-preview")).toMatch(/-webkit-line-clamp: 1;/);
  });

  it('leaves the model out of the phone\'s closed block, and of one too narrow for it', () => {
    expect(phone).toMatch(/\n\.phone \.subagent-card:not\(\.expanded\) :is\(\.subagent-card-title, \.subagent-card-model\) \{[^}]*clip-path/);
    expect(css).toMatch(/@container \(max-width: 20em\) \{[\s\S]*?:is\(\.subagent-card-title, \.subagent-card-model\) \{[^}]*clip-path/);
    expect(css).toMatch(/@container \(max-width: 13em\) \{\s*\.subagent-card \.subagent-card-preview \{ -webkit-line-clamp: 1;/);
  });

  it('spends one row of the phone on an answer, and both on a failure', () => {
    expect(block(phone, ".phone .subagent-card:not([data-status='failed']) .subagent-card-preview")).toMatch(/-webkit-line-clamp: 1;/);
  });

  it('never wraps a line of a tool\'s output, nor lets one line of an edit fill the screen', () => {
    expect(css).toMatch(/\n\.cmd-row-preview \{[^}]*text-overflow: ellipsis;\s*white-space: pre;/);
    expect(block(css, '.cmd-row:not(.expanded) .diff-text')).toMatch(/-webkit-line-clamp: 3;/);
  });
});
