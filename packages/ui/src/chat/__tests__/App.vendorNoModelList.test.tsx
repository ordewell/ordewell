import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import App from '../../test/ChatApp';
import { post } from './webview';

/*
 * An API planner whose provider has no model list, and no models.dev
 * suggestion either (Hunyuan, or Perplexity, which has no runner), read "No
 * models listed for Hunyuan yet. Retry": a Retry that can never succeed
 * (ADR-0089, #481). It has no list, which is said as that, with no Retry.
 */
function plansWithAVendorThatHasNoList(provider: string, label: string): void {
  render(<App />);
  post({ type: 'setConfiguredProviders', providers: [provider] });
  post({
    type: 'setPlannerBackends',
    backends: [
      { id: 'codex', label: 'Codex', kind: 'harness', runner: 'codex', usable: true },
      { id: provider, label, kind: 'vendor', usable: true },
    ],
    provider,
  });
  post({ type: 'setModelOptions', modelOptions: [] });
  post({ type: 'setModelDiscoveryErrors', errors: {}, runnerErrors: {} });
  post({ type: 'modelDiscovery', state: 'ready' });
}

describe('an API planner whose provider has no model list', () => {
  it.each([
    ['hunyuan', 'Tencent Hunyuan'],
    ['perplexity', 'Perplexity'],
  ])('%s says it has no model list, with no Retry', (provider, label) => {
    plansWithAVendorThatHasNoList(provider, label);

    expect(screen.queryByText(/No models listed for/)).toBeNull();
    const alert = screen.getAllByRole('alert').find((node) => /has no model list/.test(node.textContent ?? ''));
    expect(alert?.textContent).toMatch(/has no model list: type a model id to use one\./);
    expect(alert?.querySelector('button')).toBeNull();
  });
});
