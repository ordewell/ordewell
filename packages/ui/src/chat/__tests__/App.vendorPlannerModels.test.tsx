import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';
import App from '../../test/ChatApp';
import { api, post } from './webview';
import type { ModelOption, PlannerBackend } from '../../shared/protocol';

/**
 * A pick for one planner is not another's, vendors included (ADR-0009). With
 * an OpenRouter key and an Anthropic key, the model picker under the
 * Anthropic pill offered every configured vendor's models, opened on
 * OpenRouter's, and a pick sent the model alone, which the daemon paired with
 * the session's Anthropic planner.
 */
const BACKENDS: PlannerBackend[] = [
  { id: 'openrouter', label: 'OpenRouter', kind: 'vendor', usable: true },
  { id: 'anthropic', label: 'Anthropic', kind: 'vendor', usable: true },
];

const MODEL_OPTIONS: ModelOption[] = [
  { id: 'anthropic/claude-sonnet-4', label: 'Anthropic: Claude Sonnet 4', provider: 'Anthropic', apiProvider: 'openrouter' },
  { id: 'openai/gpt-5', label: 'OpenAI: GPT-5', provider: 'OpenAI', apiProvider: 'openrouter' },
  { id: 'anthropic:claude-sonnet-4-5', label: 'Claude Sonnet 4.5', provider: 'Anthropic', apiProvider: 'anthropic' },
  { id: 'anthropic:claude-opus-4-1', label: 'Claude Opus 4.1', provider: 'Anthropic', apiProvider: 'anthropic' },
];

const trigger = () => document.querySelector<HTMLElement>('.model-selector .model-picker-trigger')!;
const offeredModels = () => {
  fireEvent.click(trigger());
  const labels = [...document.querySelectorAll('.model-picker-item-label')].map((n) => n.textContent);
  if (document.querySelector('.model-picker-dropdown')) fireEvent.click(trigger());
  return labels;
};
const posted = (type: string) => api.post.mock.calls.map(([m]) => m as { type: string }).filter((m) => m.type === type);

function plansWith(provider: 'openrouter' | 'anthropic') {
  post({ type: 'setConfiguredProviders', providers: ['openrouter', 'anthropic'] });
  post({ type: 'setModelOptions', modelOptions: MODEL_OPTIONS });
  post({ type: 'setModelConfig', modelConfig: { orchestrator: '' } });
  post({ type: 'setPlannerBackends', backends: BACKENDS, provider });
}

describe('the model picker under a vendor\'s planner pill', () => {
  beforeEach(() => {
    render(<App />);
  });

  it('offers that vendor\'s own models alone', () => {
    act(() => plansWith('anthropic'));
    expect(offeredModels()).toEqual(['Claude Sonnet 4.5', 'Claude Opus 4.1']);

    act(() => plansWith('openrouter'));
    expect(offeredModels()).toEqual(['Anthropic: Claude Sonnet 4', 'OpenAI: GPT-5']);
  });

  it('sends the vendor with the model picked, so the host never pairs it with another', () => {
    act(() => plansWith('anthropic'));
    api.post.mockClear();
    fireEvent.click(trigger());
    const opus = [...document.querySelectorAll<HTMLElement>('.model-picker-item')].find((n) => n.textContent?.includes('Claude Opus 4.1'))!;
    fireEvent.click(opus);

    expect(posted('setPlannerModel')).toEqual([{ type: 'setPlannerModel', provider: 'anthropic', modelId: 'anthropic:claude-opus-4-1', effort: undefined }]);
  });
});
