import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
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
const at = '2026-01-01T00:00:00Z';
const plan = (status: 'running' | 'completed') => send({ type: 'planUpdated', plan: { tasks: [createTask({ id: 't1', order: 1, title: 'One', prompt: 'do it' })], generatedAt: at, lastUpdated: at, status, runners: ['claude-code'], conversationHistory: [] } } as never);

/** An opened session has had its moment to say that a run is under way. */
const opened = () => act(() => { vi.advanceTimersByTime(1_000); });

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
afterEach(() => { vi.useRealTimers(); hostApi.post.mockClear(); vi.restoreAllMocks(); });

describe('the note on subplanners', () => {
  it('is shown as a session opens with an agent on that may be billed per token, once the computer owes it', async () => {
    render(<App />);
    settings();
    runners(claude, router());
    opened();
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
    opened();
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
    opened();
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
    plan('running');
    runners(claude, router());
    opened();
    expect(claims()).toEqual([]);
  });

  it('does not come as a session is opened whose run is under way, nor before the host has said whether one is', () => {
    render(<App />);
    settings();
    runners(claude, router(false));
    send({ type: 'restoreChat', loading: true } as never);
    runners(claude, router());
    opened();
    expect(claims()).toEqual([]);
    plan('running');
    opened();
    expect(claims()).toEqual([]);
    send({ type: 'restoreChat', loading: true } as never);
    plan('completed');
    opened();
    expect(claims()).toHaveLength(1);
  });

  it('takes the run\'s own word, which follows a plan that still reads approved', () => {
    render(<App />);
    settings();
    runners(claude, router());
    const activity = (on: boolean) => send({ type: 'runActivity', activity: { starting: false, running: on, scheduled: on, resumable: false, advancesOnItsOwn: on } } as never);
    send({ type: 'restoreChat', loading: true } as never);
    plan('completed');
    activity(true);
    opened();
    expect(claims()).toEqual([]);
    activity(false);
    opened();
    expect(claims()).toHaveLength(1);
  });

  it('waits while the chat is behind another tab: nobody has seen it there', () => {
    let tell: (shown: boolean) => void = () => undefined;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) { tell = (isIntersecting) => act(() => callback([{ isIntersecting }])); }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    try {
      render(<App />);
      settings();
      runners(router());
      tell(false);
      opened();
      expect(claims()).toEqual([]);
      tell(true);
      opened();
      expect(claims()).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('waits until somebody can see it', async () => {
    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    render(<App />);
    settings();
    runners(router());
    opened();
    expect(claims()).toEqual([]);
    state.mockReturnValue('visible');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    opened();
    expect(claims()).toHaveLength(1);
  });

  it('closes on OK and changes nothing', async () => {
    render(<App />);
    settings();
    runners(router());
    opened();
    await answer(true);
    fireEvent.click(within(note()!).getByRole('button', { name: 'OK' }));
    expect(note()).toBeNull();
    expect(posted('changeSettings')).toEqual([]);
  });

  it('turns subplanners off on its other choice', async () => {
    render(<App />);
    settings();
    runners(router());
    opened();
    await answer(true);
    fireEvent.click(within(note()!).getByRole('button', { name: 'Turn subplanners off' }));
    expect(posted('changeSettings')).toEqual([{ type: 'changeSettings', change: { run: { delegationTokens: 0 } } }]);
  });

  it('says they are off, and what a subplanner at work does, only once the change is saved', async () => {
    render(<App />);
    settings();
    runners(router());
    opened();
    await answer(true);
    fireEvent.click(within(note()!).getByRole('button', { name: 'Turn subplanners off' }));
    // Not saved, or refused: they are on, and the note says so.
    expect(note()).toHaveTextContent(TEXT);
    settings({ delegationTokens: 0 });
    const off = screen.getByRole('status', { name: 'Subplanners are off' });
    expect(off).toHaveTextContent('A subplanner already at work finishes what it is running, then ends.');
    expect(note()).toBeNull();
    fireEvent.click(within(off).getByRole('button', { name: 'OK' }));
    expect(screen.queryByRole('status', { name: 'Subplanners are off' })).toBeNull();
    expect(claims()).toHaveLength(1);
  });

  it('lets the limit it names be changed where it stands', async () => {
    render(<App />);
    settings();
    runners(router());
    opened();
    await answer(true);
    fireEvent.click(within(note()!).getByRole('button', { name: 'Change limit' }));
    fireEvent.click(within(note()!).getByRole('button', { name: 'Change' }));
    fireEvent.change(within(note()!).getByRole('textbox'), { target: { value: '50' } });
    fireEvent.click(within(note()!).getByRole('button', { name: 'Save' }));
    expect(posted('changeSettings')).toEqual([{ type: 'changeSettings', change: { run: { delegationTokens: 50_000_000 } } }]);
    settings({ delegationTokens: 50_000_000 });
    expect(note()).toHaveTextContent('Each one stops and asks you at 50M tokens.');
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
