import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { BUILTIN_MANIFESTS } from '../builtin';
import { runnerPlans } from '../../services/harness/connectors';

const COUNT_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];

// CONTEXT.md's "ACP runner" entry says how many ACP runners are admitted as
// planners; it has to agree with the built-in manifests and their connectors.
describe('CONTEXT.md ACP runner entry', () => {
  it('counts every built-in ACP runner that plans', () => {
    const context = readFileSync(join(__dirname, '../../../../../CONTEXT.md'), 'utf8');
    const entry = context.slice(context.indexOf('**ACP runner**'));
    const stated = /(\w+) (?:are|is) admitted so far/.exec(entry)?.[1]?.toLowerCase();
    const acpPlanners = BUILTIN_MANIFESTS.filter(
      // Grok Build is an ACP runner whose models are listed from OpenRouter, not asked over ACP.
      (manifest) => (manifest.modelDiscovery?.method === 'acp' || manifest.name === 'grok-build') && runnerPlans(manifest.name),
    );
    expect(acpPlanners.map((manifest) => manifest.name)).toEqual([
      'copilot-cli', 'qwen-code', 'cline', 'gemini-cli', 'cursor-agent', 'goose', 'antigravity-cli', 'deepseek-harness', 'grok-build', 'kimi-code',
    ]);
    expect(stated).toBe(COUNT_WORDS[acpPlanners.length]);
  });
});
