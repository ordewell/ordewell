import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { RUNNER_CATALOG } from '@ordewell/core/plan-utils';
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

const chooseAgent = () => fireEvent.click(screen.getByRole('button', { name: 'Choose a coding agent' }));
const agentButton = (name: string) => within(card()).getByRole('button', { name: new RegExp(`^${name}`) });

/**
 * With no coding agent and no key the first screen of the desktop app and of
 * VS Code is the only way on: what is missing in one sentence, and two ways to
 * get it, neither above the other.
 */
describe('the first screen when nothing can plan', () => {
  beforeEach(() => {
    api.post.mockClear();
    render(<App />);
    nothingCanPlan();
  });

  it('is one sentence, two buttons of the same look and a quiet link to the film, and nothing else', () => {
    const buttons = within(card()).getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['Choose a coding agent', 'Add an API key']);
    expect(new Set(buttons.map((b) => b.className)).size).toBe(1);
    expect(card().textContent).toBe('Ordewell needs a coding agent or an API key to start.Choose a coding agentAdd an API keyWatch the film');
  });

  it('opens the film in the browser, and leaves it out of the list of agents', () => {
    fireEvent.click(within(card()).getByRole('link', { name: 'Watch the film' }));
    expect(sent()).toContainEqual({ type: 'openLink', url: 'https://ordewell.ai/#run' });
    chooseAgent();
    expect(within(card()).queryByRole('link')).toBeNull();
  });

  it('gives the message box one plain word until something can plan', () => {
    const box = screen.getByRole('textbox', { name: 'Message the planner' }) as HTMLTextAreaElement;
    post({ type: 'setRunners', runners: [] });
    expect(box.placeholder).toBe('Message');
    fireEvent.change(box, { target: { value: 'x' } });
    fireEvent.change(box, { target: { value: '' } });
    expect(box.placeholder).toBe('Message');
    post({ type: 'setPlannerBackends', backends: [{ ...CLAUDE, usable: true }, CODEX], provider: 'claude-code', runner: 'claude-code' });
    expect(box.placeholder).toBe('Describe what you want to build, or type / for commands');
  });

  it('keeps the settings folded, which can start nothing yet, and opens them once something can plan', () => {
    const settings = () => screen.getByRole('button', { name: /Settings/ });
    expect(settings()).toHaveAttribute('aria-expanded', 'false');
    post({ type: 'setPlannerBackends', backends: [{ ...CLAUDE, usable: true }, CODEX], provider: 'claude-code', runner: 'claude-code' });
    expect(settings()).toHaveAttribute('aria-expanded', 'true');
  });

  it('lists every agent by name behind Choose a coding agent, with the account it needs and no command yet', () => {
    chooseAgent();
    const names = [...card().querySelectorAll('.agent-choice-name')].map((name) => name.textContent);
    expect(names).toEqual(RUNNER_CATALOG.map((runner) => runner.label));
    expect(agentButton('Codex').textContent).toBe('CodexChatGPT plan or API key');
    expect(card().querySelector('code')).toBeNull();
  });

  it('shows the chosen agent\'s command, guide and what is left, and closes the one before', () => {
    chooseAgent();
    fireEvent.click(agentButton('Claude Code'));
    fireEvent.click(agentButton('OpenCode'));
    expect(agentButton('OpenCode')).toHaveAttribute('aria-expanded', 'true');
    expect(agentButton('Claude Code')).toHaveAttribute('aria-expanded', 'false');
    expect([...card().querySelectorAll('code')].map((code) => code.textContent)).toEqual(['curl -fsSL https://opencode.ai/v2/install | bash']);
    expect(card().textContent).toContain('Some of its free models may use what you send to improve them.');
    expect(card().textContent).toContain('Then start it once in a terminal and sign in if it asks.');
    expect(within(card()).getByRole('link', { name: 'OpenCode install guide' })).toHaveAttribute('href', 'https://opencode.ai/docs');
    fireEvent.click(agentButton('OpenCode'));
    expect(card().querySelector('code')).toBeNull();
  });

  it('brings what a chosen agent opened into view, which for the last ones is below the edge of the list', () => {
    const scrolled: Element[] = [];
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { scrolled.push(this); });
    chooseAgent();
    fireEvent.click(agentButton('Kimi Code'));
    scroll.mockRestore();
    expect(scrolled).toEqual([agentButton('Kimi Code').closest('li')]);
  });

  it('gives only the guide where the vendor gives no single command', () => {
    chooseAgent();
    fireEvent.click(agentButton('Cursor'));
    expect(card().querySelector('code')).toBeNull();
    expect(within(card()).queryByRole('button', { name: /^Copy/ })).toBeNull();
    expect(within(card()).getByRole('link', { name: 'Cursor install guide' })).toBeInTheDocument();
  });

  it('asks the host to open a guide, since a desktop window does not follow links itself', () => {
    chooseAgent();
    fireEvent.click(agentButton('Codex'));
    fireEvent.click(within(card()).getByRole('link', { name: 'Codex install guide' }));
    expect(sent()).toContainEqual({ type: 'openLink', url: 'https://github.com/openai/codex' });
  });

  it('copies an install command, and says so', () => {
    let copied = '';
    document.execCommand = vi.fn(() => { copied = (document.activeElement as HTMLTextAreaElement).value; return true; });
    chooseAgent();
    fireEvent.click(agentButton('Codex'));
    const copy = within(card()).getByRole('button', { name: 'Copy the Codex install command' });
    copy.focus();
    fireEvent.click(copy);
    expect(copied).toBe('curl -fsSL https://chatgpt.com/codex/install.sh | sh');
    expect(copy.textContent).toBe('Copied');
    expect(document.activeElement).toBe(copy);
  });

  it('goes back to the two ways, with the focus following the person both times', () => {
    chooseAgent();
    const back = screen.getByRole('button', { name: 'Back' });
    expect(document.activeElement).toBe(back);
    fireEvent.click(back);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Choose a coding agent' }));
  });

  it('leaves the first screen once an agent is found, from the list too', () => {
    chooseAgent();
    post({ type: 'setPlannerBackends', backends: [{ ...CLAUDE, usable: true }, CODEX], provider: 'claude-code', runner: 'claude-code' });
    expect(document.querySelector('.get-started')).toBeNull();
    expect(screen.getByText('What would you like to build?')).toBeInTheDocument();
  });

  it('opens the key entry on Add an API key', () => {
    fireEvent.click(screen.getByRole('button', { name: 'Add an API key' }));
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
    chooseAgent();
    fireEvent.click(agentButton('Claude Code'));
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
