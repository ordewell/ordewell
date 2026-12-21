import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import App from '../../test/ChatApp';
import { post } from './webview';

/*
 * The owner's Desktop, OpenRouter picked as planner with its key saved, after
 * the daemon asked for OpenRouter's list before Wi-Fi was up, read:
 *   "No models available. Add an API key with /key-set, or pick a coding agent above.
 *    ⚠ Couldn't load models for OpenRouter (fetch failed). Check the API key / base URL: those models are omitted."
 * The key was there and fine; the network was not. Fails on main at 639095447.
 */
function openrouterPlansButItsListFailed(error: string): void {
  render(<App />);
  post({ type: 'setConfiguredProviders', providers: ['openrouter'] });
  post({
    type: 'setPlannerBackends',
    backends: [
      { id: 'codex', label: 'Codex', kind: 'harness', runner: 'codex', usable: true },
      { id: 'openrouter', label: 'OpenRouter', kind: 'vendor', usable: true },
    ],
    provider: 'openrouter',
  });
  post({ type: 'setModelOptions', modelOptions: [] });
  post({ type: 'setModelConfig', modelConfig: { orchestrator: 'deepseek/deepseek-chat' } });
  post({ type: 'setModelDiscoveryErrors', errors: { openrouter: error }, runnerErrors: {} });
  post({ type: 'modelDiscovery', state: 'ready' });
}

describe('an API planner whose key is saved but whose model list failed to load', () => {
  it('is not told to add an API key it already has', () => {
    openrouterPlansButItsListFailed('fetch failed');

    expect(screen.queryByText(/Add an API key with/)).toBeNull();
    expect(screen.queryByText(/No models available/)).toBeNull();
  });

  it('says OpenRouter\'s list could not be loaded, with a Retry', () => {
    openrouterPlansButItsListFailed('fetch failed');

    const alert = screen.getAllByRole('alert').find((node) => /OpenRouter/.test(node.textContent ?? ''));
    expect(alert).toBeDefined();
    expect(alert?.querySelector('button')?.textContent).toBe('Retry');
  });

  it('is not told to check the key or base URL when the network failed', () => {
    openrouterPlansButItsListFailed('fetch failed (getaddrinfo ENOTFOUND openrouter.ai)');

    expect(screen.queryByText(/Check the API key/)).toBeNull();
  });

  it('still shows the saved planner model, not an empty pick', () => {
    openrouterPlansButItsListFailed('fetch failed');

    expect(screen.queryByText('Select model...')).toBeNull();
    expect(screen.getAllByText(/deepseek\/deepseek-chat|DeepSeek/).length).toBeGreaterThan(0);
  });
});
