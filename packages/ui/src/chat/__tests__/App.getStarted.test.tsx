import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import App from '../../test/ChatApp';
import { api, post } from './webview';

const CLAUDE = { id: 'claude-code', label: 'Claude Code', kind: 'harness' as const, runner: 'claude-code', usable: false };
const CODEX = { id: 'codex', label: 'Codex', kind: 'harness' as const, runner: 'codex', usable: false };

/** What the host says when it found no coding agent and no key. */
function nothingCanPlan(): void {
  post({ type: 'setConfiguredProviders', providers: [] });
  post({ type: 'setPlannerBackends', backends: [CLAUDE, CODEX], provider: 'openrouter' });
}

const sent = () => api.post.mock.calls.map(([message]) => message as { type: string; text?: string; url?: string });
const card = () => document.querySelector<HTMLElement>('.get-started')!;

/**
 * First-run audit F2: with no coding agent and no key the first screen of the
 * desktop app and of VS Code is the only way on, so it says exactly how to get
 * a planner and lets the user check again without leaving it.
 */
describe('the first screen when nothing can plan', () => {
  beforeEach(() => {
    api.post.mockClear();
    render(<App />);
    nothingCanPlan();
  });

  it('gives the install command and the install page for Claude Code and for Codex', () => {
    const text = card().textContent ?? '';
    expect(text).toContain('curl -fsSL https://claude.ai/install.sh | bash');
    expect(text).toContain('curl -fsSL https://chatgpt.com/codex/install.sh | sh');
    expect(within(card()).getByRole('link', { name: 'Claude Code install guide' }).getAttribute('href')).toBe('https://code.claude.com/docs/en/setup');
    expect(within(card()).getByRole('link', { name: 'Codex install guide' }).getAttribute('href')).toBe('https://github.com/openai/codex');
  });

  it('asks the host to open an install page, since a desktop window does not follow links itself', () => {
    fireEvent.click(within(card()).getByRole('link', { name: 'Codex install guide' }));
    expect(sent()).toContainEqual({ type: 'openLink', url: 'https://github.com/openai/codex' });
  });

  it('says where the command goes and that nothing is left to click after it', () => {
    expect(card().textContent).toContain('Paste one into a terminal. This screen moves on by itself once the agent is installed.');
  });

  it('copies an install command, and says so', () => {
    let copied = '';
    document.execCommand = vi.fn(() => { copied = (document.activeElement as HTMLTextAreaElement).value; return true; });
    const copy = within(card()).getByRole('button', { name: 'Copy the Codex install command' });
    copy.focus();
    fireEvent.click(copy);
    expect(copied).toBe('curl -fsSL https://chatgpt.com/codex/install.sh | sh');
    expect(copy.textContent).toBe('Copied');
    expect(document.activeElement).toBe(copy);
  });

  it('shows the film to someone who is just looking, and says how to play the demo', () => {
    expect(card().textContent).toContain('Just looking? Watch the film. With Node and git installed, npx ordewell demo plays a run in a terminal.');
    fireEvent.click(within(card()).getByRole('link', { name: 'Watch the film' }));
    expect(sent()).toContainEqual({ type: 'openLink', url: 'https://ordewell.ai/#run' });
  });

  it('offers Detect again first and Add API key as the second route', () => {
    const buttons = within(card()).getAllByRole('button').map((b) => b.textContent);
    expect(buttons).toEqual(['Copy', 'Copy', 'Detect again', 'Add API key']);
  });

  it('runs detection again on Detect again, and says so until the host answers', () => {
    fireEvent.click(screen.getByRole('button', { name: 'Detect again' }));
    expect(sent()).toContainEqual({ type: 'refreshModels', rediscover: true });
    expect(screen.getByRole('button', { name: 'Detecting…' })).toBeDisabled();

    nothingCanPlan();
    expect(screen.getByRole('button', { name: 'Detect again' })).toBeEnabled();
    expect(card().textContent).toContain('Still no coding agent found.');
  });

  it('leaves the first screen once detection finds an agent', () => {
    fireEvent.click(screen.getByRole('button', { name: 'Detect again' }));
    post({ type: 'setPlannerBackends', backends: [{ ...CLAUDE, usable: true }, CODEX], provider: 'claude-code', runner: 'claude-code' });
    expect(document.querySelector('.get-started')).toBeNull();
    expect(screen.getByText('What would you like to build?')).toBeInTheDocument();
  });

  it('opens the key entry on Add API key', () => {
    fireEvent.click(screen.getByRole('button', { name: 'Add API key' }));
    expect(sent()).toContainEqual(expect.objectContaining({ type: 'sendMessage', text: '/key-set' }));
  });
});

/** VS Code over WSL or SSH, or a desktop window on another machine: the agents run on the host, not where the view is drawn. */
describe('which system the install commands are for', () => {
  const POSIX = 'curl -fsSL https://claude.ai/install.sh | bash';
  const WINDOWS = 'irm https://claude.ai/install.ps1';
  const open = (userAgent: string, platform?: string) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
    render(<App />);
    post({ type: 'setRunners', runners: [], ...(platform ? { platform } : {}) });
    nothingCanPlan();
  };
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([
    ['a Windows view on a Linux host', 'Windows NT 10.0', 'linux', POSIX],
    ['a Mac view on a Windows host', 'Macintosh', 'win32', WINDOWS],
    ['a Windows view told nothing', 'Windows NT 10.0', undefined, WINDOWS],
    ['a Mac view told nothing', 'Macintosh', undefined, POSIX],
  ])('%s', (_name, userAgent, platform, command) => {
    open(userAgent, platform);
    expect(card().textContent).toContain(command);
  });
});

/** An install and a sign-in both end outside the window: the screen looks by itself until one agent can plan. */
describe('waiting for an agent to become ready', () => {
  const looks = () => sent().filter((message) => message.type === 'lookForAgents').length;
  const signedOut = { ...CLAUDE, usable: true, auth: { state: 'signed-out' as const, loginCommand: ['claude', 'auth', 'login'] } };
  const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  beforeEach(() => {
    vi.useFakeTimers();
    api.post.mockClear();
    render(<App />);
    nothingCanPlan();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('looks while nothing is installed, goes on while the one installed is signed out, and stops once it is ready', () => {
    wait(11_000);
    expect(looks()).toBe(2);

    post({ type: 'setPlannerBackends', backends: [signedOut, CODEX], provider: 'claude-code', runner: 'claude-code' });
    api.post.mockClear();
    wait(11_000);
    expect(looks()).toBe(2);

    post({ type: 'setPlannerBackends', backends: [{ ...signedOut, auth: { state: 'signed-in' } }, CODEX], provider: 'claude-code', runner: 'claude-code' });
    api.post.mockClear();
    wait(60_000);
    expect(looks()).toBe(0);
  });

  it('looks at once when the person comes back to the window', () => {
    fireEvent.focus(window);
    expect(looks()).toBe(1);
  });

  it('does not look when an API key can plan', () => {
    post({ type: 'setConfiguredProviders', providers: ['openrouter'] });
    wait(60_000);
    expect(looks()).toBe(0);
  });
});

/**
 * The refusal of a goal when no planner is ready names the way out, which
 * often happens outside the window (an agent installed, a sign-in): its Try
 * Again asks the host to look again, not only clears the box.
 */
describe('Try Again on a no-planner error', () => {
  beforeEach(() => {
    api.post.mockClear();
    render(<App />);
    post({ type: 'setConfiguredProviders', providers: [] });
    post({ type: 'setPlannerBackends', backends: [{ ...CLAUDE, usable: true }], provider: 'claude-code', runner: 'claude-code' });
  });

  it('runs agent detection again and clears the error', () => {
    post({ type: 'showError', error: 'No planner is ready. Pick one with /planner.', code: 'planner_not_ready' });
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    expect(sent()).toContainEqual({ type: 'refreshModels', rediscover: true });
    expect(screen.queryByText('No planner is ready. Pick one with /planner.')).toBeNull();
  });

  it('only clears any other error', () => {
    post({ type: 'showError', error: 'Planner failed: socket hang up' });
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    expect(sent()).not.toContainEqual({ type: 'refreshModels', rediscover: true });
    expect(screen.queryByText('Planner failed: socket hang up')).toBeNull();
  });
});
