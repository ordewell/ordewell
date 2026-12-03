import { describe, expect, it } from 'vitest';
import { HeldSecrets } from '../../services/HeldSecrets';
import { redactAgentText } from '../redactSecrets';

/**
 * A provider's error can name the key it refused by its management page: an
 * identifier, not the key, but one that ties the account to the run. Grok
 * Build printed one on an OpenRouter 402, and its stderr reaches a runner's
 * failure tail. Every id is fake, assembled at runtime.
 */
const id = ['3f9a1c', '7be2d4', '0a5c88', 'e1f2'].join('');

describe('a key-management URL in agent text', () => {
  for (const url of [
    `https://openrouter.ai/settings/keys/${id}`,
    `https://openrouter.ai/settings/key/${id}`,
    `https://openrouter.ai/api/v1/keys/${id}`,
  ]) {
    it(`hides the key id in ${url.replace(id, '<id>')}, keeping the page`, () => {
      const text = `Grok: 402 Payment Required: {"error":{"message":"Key limit exceeded. Manage it at ${url}.","code":402}}`;
      const out = redactAgentText(text);
      expect(out).not.toContain(id);
      expect(out).toContain(url.slice(0, url.length - id.length));
      expect(out).toContain('","code":402}}');
    });
  }

  it('hides it in a failure tail, which redacts what the runner was handed and every shape rule', () => {
    const held = new HeldSecrets();
    held.hold(['sk-or-v1-', 'f'.repeat(40)].join(''));
    expect(held.redact(`error: see https://openrouter.ai/settings/keys/${id}\n`)).not.toContain(id);
  });

  it('leaves the keys page with no id as it is', () => {
    const text = 'To increase, visit https://openrouter.ai/settings/keys and create a key with a higher total limit';
    expect(redactAgentText(text)).toBe(text);
  });
});
