import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createTask, RUN_SETTINGS_DEFAULTS } from '@ordewell/core';
import App from '../../test/ChatApp';
import { hostApi } from '../../test/hostApi';
import { post as send } from './webview';

/** The note to who may pay per token that subplanners are on (ADR-0055 D22), in the chat every React surface draws. */

const TEXT = 'They can use many tokens, and OpenRouter may be billed per token. Each one stops and asks you at 200M tokens.';
const settings = (run: Partial<typeof RUN_SETTINGS_DEFAULTS> = {}, delegationOffered = true) => send({
  type: 'setRunSettings', autonomous: false, run: { ...RUN_SETTINGS_DEFAULTS, ...run }, maxParallel: 5, delegationOffered,
} as never);
const claude = { id: 'claude-code', displayName: 'Claude Code', enabled: true };
const router = (enabled = true) => ({ id: 'openrouter', displayName: 'OpenRouter', enabled, perToken: true });
const runners = (...list: object[]) => send({ type: 'setRunners', runners: list } as never);
const claims = () => hostApi.post.mock.calls.map(([msg]) => msg).filter((msg) => msg.type === 'claimSubplannerNote');
const posted = (type: string) => hostApi.post.mock.calls.map(([msg]) => msg).filter((msg) => msg.type === type);
/** The computer's record answers the last claim. */
const answer = async (show: boolean) => { await act(async () => { send({ type: 'subplannerNoteClaimed', requestId: claims().at(-1)!.requestId, show } as never); }); };
const note = () => screen.queryByRole('status', { name: 'Subplanners are on' });

afterEach(() => { hostApi.post.mockClear(); vi.restoreAllMocks(); });

describe('the note on subplanners', () => {
  it('is shown as a session opens with an agent on that may be billed per token, once the computer owes it', async () => {
    render(<App />);
    settings();
    runners(claude, router());
    expect(claims()).toEqual([{ type: 'claimSubplannerNote', runners: ['openrouter'], requestId: expect.any(String) }]);
    expect(note()).toBeNull();
    await answer(true);
    expect(note()).toHaveTextContent(TEXT);
    expect(note()!.contains(document.activeElement)).toBe(false);
  });

  it('is not shown where another surface has shown it', async () => {
    render(<App />);
    settings();
    runners(router());
    await answer(false);
    expect(note()).toBeNull();
  });

  it.each([
    ['only subscriptions are on', () => { settings(); runners(claude, router(false)); }],
    ['subplanners are off', () => { settings({ delegationTokens: 0 }); runners(router()); }],
    ['the daemon offers none', () => { settings({}, false); runners(router()); }],
  ])('is not even asked for while %s', (_name, given) => {
    render(<App />);
    given();
    expect(claims()).toEqual([]);
  });

  it('is shown beside the switch of the agent a person turns on, and names it alone', async () => {
    render(<App />);
    settings();
    runners(claude, router(false));
    fireEvent.click(within(document.querySelector('[data-runner="openrouter"].runner-pill-item') as HTMLElement).getByRole('button', { name: /OpenRouter/ }));
    await answer(true);
    expect(note()).toHaveTextContent(TEXT);
    expect(note()!.closest('section.setup-block')).not.toBeNull();
  });

  it('never comes in the middle of a run: an agent found to be billed then waits for the next session opened', async () => {
    render(<App />);
    settings();
    runners(claude, { ...router(), perToken: undefined });
    const at = '2026-01-01T00:00:00Z';
    send({ type: 'planUpdated', plan: { tasks: [createTask({ id: 't1', order: 1, title: 'One', prompt: 'do it' })], generatedAt: at, lastUpdated: at, status: 'running', runners: ['claude-code'], conversationHistory: [] } } as never);
    runners(claude, router());
    expect(claims()).toEqual([]);
  });

  it('waits until somebody can see it', async () => {
    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    render(<App />);
    settings();
    runners(router());
    expect(claims()).toEqual([]);
    state.mockReturnValue('visible');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(claims()).toHaveLength(1);
  });

  it('closes on OK and changes nothing', async () => {
    render(<App />);
    settings();
    runners(router());
    await answer(true);
    fireEvent.click(within(note()!).getByRole('button', { name: 'OK' }));
    expect(note()).toBeNull();
    expect(posted('changeSettings')).toEqual([]);
  });

  it('turns subplanners off on its other choice', async () => {
    render(<App />);
    settings();
    runners(router());
    await answer(true);
    fireEvent.click(within(note()!).getByRole('button', { name: 'Turn subplanners off' }));
    expect(posted('changeSettings')).toEqual([{ type: 'changeSettings', change: { run: { delegationTokens: 0 } } }]);
    expect(note()).toBeNull();
  });

  it('lets the limit it names be changed where it stands', async () => {
    render(<App />);
    settings();
    runners(router());
    await answer(true);
    fireEvent.click(within(note()!).getByRole('button', { name: 'Change limit' }));
    fireEvent.click(within(note()!).getByRole('button', { name: 'Change' }));
    fireEvent.change(within(note()!).getByRole('textbox'), { target: { value: '50' } });
    fireEvent.click(within(note()!).getByRole('button', { name: 'Save' }));
    expect(posted('changeSettings')).toEqual([{ type: 'changeSettings', change: { run: { delegationTokens: 50_000_000 } } }]);
    settings({ delegationTokens: 50_000_000 });
    await waitFor(() => expect(note()).toHaveTextContent('Each one stops and asks you at 50M tokens.'));
  });

  it('leaves the settings row one sentence while such an agent is on, and none otherwise', () => {
    render(<App />);
    settings();
    runners(claude, router());
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(screen.getByRole('region', { name: 'Run' })).toHaveTextContent('OpenRouter may be billed per token.');
    runners(claude, router(false));
    expect(screen.getByRole('region', { name: 'Run' })).not.toHaveTextContent('billed per token');
  });
});
