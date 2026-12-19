import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import App from '../../test/ChatApp';
import { api, post } from './webview';
import type { PlannerBackend } from '../../shared/protocol';

/**
 * A model id typed into the planner picker's search box (#483): every planner
 * takes one, a provider with no model list (Doubao's `ep-` endpoint ids) first
 * of all, and it is saved with the planner it was typed for and offered again.
 */
const BACKENDS: PlannerBackend[] = [
  { id: 'doubao', label: 'Doubao', kind: 'vendor', usable: true },
  { id: 'anthropic', label: 'Anthropic', kind: 'vendor', usable: true },
  { id: 'codex', label: 'Codex', kind: 'harness', runner: 'codex', usable: true },
];

const trigger = () => document.querySelector<HTMLElement>('.model-selector .model-picker-trigger')!;
const posted = (type: string) => api.post.mock.calls.map(([m]) => m as { type: string }).filter((m) => m.type === type);
const type = (text: string) => fireEvent.change(screen.getByPlaceholderText('Search models...'), { target: { value: text } });
const rows = () => [...document.querySelectorAll('.model-picker-item-label')].map((n) => n.textContent);

describe('the planner picker, given an id typed in its search box', () => {
  beforeEach(() => {
    render(<App />);
  });

  it('saves a typed id for a vendor with no model list under that vendor\'s prefix, for the planner it was typed for', () => {
    act(() => {
      post({ type: 'setConfiguredProviders', providers: ['doubao'] });
      post({ type: 'setModelOptions', modelOptions: [] });
      post({ type: 'setModelConfig', modelConfig: { orchestrator: '' } });
      post({ type: 'setPlannerBackends', backends: BACKENDS, provider: 'doubao' });
    });
    api.post.mockClear();
    fireEvent.click(trigger());
    type('ep-20260101-abcde');
    fireEvent.click(screen.getByRole('button', { name: 'Use model "ep-20260101-abcde"' }));

    expect(posted('setPlannerModel')).toEqual([{ type: 'setPlannerModel', provider: 'doubao', modelId: 'doubao:ep-20260101-abcde', effort: undefined }]);
  });

  it('takes an id the vendor does not list, since the user\'s own pick is never refused', () => {
    act(() => {
      post({ type: 'setConfiguredProviders', providers: ['anthropic'] });
      post({ type: 'setModelOptions', modelOptions: [{ id: 'anthropic:claude-opus-4-1', label: 'Claude Opus 4.1', provider: 'Anthropic', apiProvider: 'anthropic' }] });
      post({ type: 'setModelConfig', modelConfig: { orchestrator: '' } });
      post({ type: 'setPlannerBackends', backends: BACKENDS, provider: 'anthropic' });
    });
    api.post.mockClear();
    fireEvent.click(trigger());
    type('claude-opus-9');
    fireEvent.keyDown(screen.getByPlaceholderText('Search models...'), { key: 'Enter' });

    expect(posted('setPlannerModel')).toEqual([{ type: 'setPlannerModel', provider: 'anthropic', modelId: 'anthropic:claude-opus-9', effort: undefined }]);
  });

  it('sends a coding agent\'s typed id as typed', () => {
    act(() => {
      post({ type: 'setConfiguredProviders', providers: [] });
      post({ type: 'setPlannerBackends', backends: BACKENDS, provider: 'codex', runner: 'codex' });
      post({ type: 'setModelsByRunner', modelsByRunner: { codex: [{ modelId: 'gpt-5', modelLabel: 'GPT-5', variants: [] }] } });
    });
    api.post.mockClear();
    fireEvent.click(trigger());
    type(' gpt-9-preview ');
    fireEvent.click(screen.getByRole('button', { name: 'Use model "gpt-9-preview"' }));

    expect(posted('setPlannerModel')).toEqual([{ type: 'setPlannerModel', provider: 'codex', modelId: 'gpt-9-preview', effort: undefined }]);
  });

  it('offers the saved typed id again as a row of its own, where the list holds none', () => {
    act(() => {
      post({ type: 'setConfiguredProviders', providers: ['doubao'] });
      post({ type: 'setModelOptions', modelOptions: [] });
      post({ type: 'setModelConfig', modelConfig: { orchestrator: 'doubao:ep-20260101-abcde' } });
      post({ type: 'setPlannerBackends', backends: BACKENDS, provider: 'doubao' });
    });
    fireEvent.click(trigger());

    expect(rows()).toEqual(['ep-20260101-abcde']);
    expect(screen.queryByText('No models found')).toBeNull();
  });
});

describe('the planner picker\'s empty-list alert, for a planner with a model saved', () => {
  const claude: PlannerBackend = { id: 'claude-code', label: 'Claude Code', kind: 'harness', runner: 'claude-code', usable: true, auth: { state: 'signed-in' }, readiness: { kind: 'ready' } };
  const pi: PlannerBackend = { id: 'pi', label: 'Pi', kind: 'harness', runner: 'pi', usable: true, auth: { state: 'unknown' }, readiness: { kind: 'discovery-failed' } };
  const alerts = () => [...document.querySelectorAll<HTMLElement>('.model-discovery-error')].map((a) => a.textContent);

  // The saved model is a row of the picker, but it is no model the list holds: a list that failed to load still says so.
  it('still says the list did not load, though the model picked from it earlier is a row', () => {
    render(<App />);
    act(() => {
      post({ type: 'setConfiguredProviders', providers: [] });
      post({ type: 'setModelsByRunner', modelsByRunner: {} });
      post({ type: 'setModelConfig', modelConfig: { orchestrator: 'pi-model-picked-before' } });
      post({ type: 'setPlannerBackends', backends: [claude, pi], provider: 'pi', runner: 'pi' });
    });
    expect(alerts()).toEqual(["Couldn't load models for Pi. Retry"]);
  });
});

describe('the planner picker while the model catalog is pending, for a planner with an unlisted model saved', () => {
  it('shows the saved model and the loading progress, and keeps the saved model once the catalog answers without it', () => {
    render(<App />);
    act(() => {
      post({ type: 'modelDiscovery', state: 'loading' });
      post({ type: 'setConfiguredProviders', providers: ['doubao'] });
      post({ type: 'setModelOptions', modelOptions: [] });
      post({ type: 'setModelConfig', modelConfig: { orchestrator: 'doubao:ep-20260101-abcde' } });
      post({ type: 'setPlannerBackends', backends: BACKENDS, provider: 'doubao' });
    });

    expect(screen.getByText('Loading models…')).toBeInTheDocument();
    expect(trigger().textContent).toContain('ep-20260101-abcde');

    act(() => { post({ type: 'modelDiscovery', state: 'ready' }); });

    expect(screen.queryByText('Loading models…')).toBeNull();
    expect(trigger().textContent).toContain('ep-20260101-abcde');
  });
});
