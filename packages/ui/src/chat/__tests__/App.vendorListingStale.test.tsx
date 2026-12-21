import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import App from '../../test/ChatApp';
import { post } from './webview';
import { loadedWhen, vendorListingWarning } from '../vendorListing';

/*
 * The vendor-list warning past the plain failure (ADR-0040, 2026-12-19): a
 * stale list says so and since when, the advice to check the key comes from
 * the host's words alone, and "Add an API key" is kept for a machine with no
 * key and no usable agent.
 */

const OPENROUTER_OPTION = { id: 'deepseek/deepseek-chat', label: 'DeepSeek Chat', provider: 'Deepseek', apiProvider: 'openrouter' };

function apiPlanner({ providers, agentUsable, options, errors, stale }: {
  providers: string[];
  agentUsable: boolean;
  options: unknown[];
  errors: Record<string, string>;
  stale?: Record<string, number>;
}): void {
  render(<App />);
  post({ type: 'setConfiguredProviders', providers: providers as never });
  post({
    type: 'setPlannerBackends',
    backends: [
      { id: 'codex', label: 'Codex', kind: 'harness', runner: 'codex', usable: agentUsable },
      { id: 'openrouter', label: 'OpenRouter', kind: 'vendor', usable: providers.includes('openrouter') },
    ],
    provider: 'openrouter',
  });
  post({ type: 'setModelOptions', modelOptions: options as never });
  post({ type: 'setModelConfig', modelConfig: { orchestrator: 'deepseek/deepseek-chat' } });
  post({ type: 'setModelDiscoveryErrors', errors, ...(stale ? { stale } : {}), runnerErrors: {} });
  post({ type: 'modelDiscovery', state: 'ready' });
}

describe('a vendor list that is stale', () => {
  it('says the list shown is the last one loaded, since when, and why reloading failed, with a Retry', () => {
    const loadedAt = Date.now() - 60 * 60 * 1000;
    apiPlanner({ providers: ['openrouter'], agentUsable: true, options: [OPENROUTER_OPTION], errors: { openrouter: 'could not reach openrouter.ai (ENOTFOUND: the name did not resolve: offline, or DNS not ready)' }, stale: { openrouter: loadedAt } });

    const alert = screen.getAllByRole('alert').find((node) => node.getAttribute('data-provider') === 'openrouter');
    expect(alert?.textContent).toContain(`Showing OpenRouter's model list from ${loadedWhen(loadedAt)}: reloading it failed: could not reach openrouter.ai (ENOTFOUND`);
    expect(alert?.querySelector('button')?.textContent).toBe('Retry');
    expect(alert?.textContent).not.toMatch(/Check the API key/);
  });
});

describe('the advice to check the key', () => {
  it('is shown when the host says the key was rejected', () => {
    apiPlanner({ providers: ['openrouter'], agentUsable: false, options: [], errors: { openrouter: 'the key was rejected (HTTP 401 Unauthorized). Check the API key / base URL' } });

    expect(screen.getByText(/Couldn't load models for OpenRouter: the key was rejected \(HTTP 401 Unauthorized\)\. Check the API key \/ base URL\./)).toBeTruthy();
  });
});

describe('"No models available. Add an API key"', () => {
  it('is left to a machine with no saved key and no usable agent, which is asked to add a key', () => {
    apiPlanner({ providers: [], agentUsable: false, options: [], errors: {} });

    expect(document.body.textContent).toMatch(/No planner available — install .*, or add a key with \/key-set/);
  });

  it('is not said when a key is saved and its list is merely empty: the provider is named, with a Retry', () => {
    apiPlanner({ providers: ['openrouter'], agentUsable: false, options: [], errors: {} });

    expect(screen.queryByText(/Add an API key with/)).toBeNull();
    const alert = screen.getAllByRole('alert').find((node) => /No models listed for OpenRouter/.test(node.textContent ?? ''));
    expect(alert?.querySelector('button')?.textContent).toBe('Retry');
  });
});

describe('vendorListingWarning', () => {
  it('names the day as well when the list is from another day', () => {
    const now = new Date(2026, 11, 19, 9, 0).getTime();
    const yesterday = new Date(2026, 11, 18, 23, 30).getTime();

    expect(vendorListingWarning('OpenRouter', 'timed out after 10 s waiting for openrouter.ai', yesterday, now))
      .toBe(`⚠ Showing OpenRouter's model list from ${loadedWhen(yesterday, now)}: reloading it failed: timed out after 10 s waiting for openrouter.ai.`);
    expect(loadedWhen(yesterday, now)).toMatch(/Dec.*18|18.*Dec/);
  });
});
