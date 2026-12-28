import { describe, expect, it } from 'vitest';
import { DEFAULT_MODEL_LABEL, effortLabel, modelLabel } from '../assignment';

describe('the words for a model and an effort', () => {
  it('names a model by its label, then its id, then as the runner\'s default', () => {
    expect(modelLabel({ modelId: 'claude-opus-4', modelLabel: 'Opus' })).toBe('Opus');
    expect(modelLabel({ modelId: 'opencode-go/deepseek-v4.1-flash' })).toBe('opencode-go/deepseek-v4.1-flash');
    expect(modelLabel(null)).toBe(DEFAULT_MODEL_LABEL);
  });

  it('writes an effort in words, and keeps the id of one it has no word for', () => {
    expect(effortLabel('xhigh')).toBe('extra high');
    expect(effortLabel('medium')).toBe('medium');
    expect(effortLabel('turbo')).toBe('turbo');
    expect(effortLabel('constructor')).toBe('constructor');
  });
});
