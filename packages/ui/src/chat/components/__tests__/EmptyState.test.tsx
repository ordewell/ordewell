import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { RUN_SETTINGS_DEFAULTS, type LastGoal } from '@ordewell/core';
import EmptyState from '../EmptyState';

const withAutorun = (autorun: boolean) => ({ autonomous: false, run: { ...RUN_SETTINGS_DEFAULTS, autorun } });

describe('EmptyState — hero', () => {
  it('keeps the wordmark and the question, with the description split into a lead and its explanation', () => {
    const { container } = render(<EmptyState />);

    expect(container.querySelector('.empty-state-wordmark')).not.toBeNull();
    expect(container.querySelector('h2')?.textContent).toBe('What would you like to build?');
    expect(container.querySelector('.empty-state-lead')?.textContent).toBe('Describe your goal.');
    expect(container.querySelector('.empty-state-support')?.textContent)
      .toBe('Ordewell researches your codebase and writes a plan.');
  });
});

describe('EmptyState — signed-out planners', () => {
  it('lists every signed-out agent in one sentence each, with the dot the pill also uses', () => {
    const { container } = render(
      <EmptyState signedOut={[
        { runner: 'claude-code', label: 'Claude Code' },
        { runner: 'codex', label: 'Codex' },
      ]} />,
    );
    const region = container.querySelector('.planner-auth-rows');
    expect(region?.getAttribute('role')).toBe('status');
    expect(region?.getAttribute('aria-live')).toBe('polite');
    const rows = [...container.querySelectorAll<HTMLElement>('.planner-auth-row')];
    expect(rows.map((r) => r.dataset.runner)).toEqual(['claude-code', 'codex']);
    expect(rows[0].querySelector('.planner-auth-warning-text')?.textContent).toBe('Claude Code is not signed in.');
    expect(rows[1].querySelector('.planner-auth-warning-text')?.textContent).toBe('Codex is not signed in.');
    expect(rows[0].querySelector('.planner-auth-dot')?.getAttribute('aria-hidden')).toBe('true');
    expect(rows[1].querySelector('.planner-auth-dot')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('leads with signing in while no agent is ready, and sits last once one is', () => {
    const signedOut = [{ runner: 'codex', label: 'Codex' }];
    const before = (container: HTMLElement) => {
      const [rows, note] = [container.querySelector('.planner-auth-rows')!, container.querySelector('.plan-approval-note')!];
      return Boolean(rows.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING);
    };
    expect(before(render(<EmptyState signedOut={signedOut} signInFirst runSettings={withAutorun(false)} />).container)).toBe(true);
    expect(before(render(<EmptyState signedOut={signedOut} runSettings={withAutorun(false)} />).container)).toBe(false);
  });

  it('offers the agent\'s own command to copy, only where there is one', () => {
    const { getAllByRole } = render(<EmptyState signedOut={[{ runner: 'codex', label: 'Codex', command: 'codex login' }, { runner: 'gemini-cli', label: 'Gemini CLI' }]} />);
    expect(getAllByRole('button', { name: /^Copy the/ }).map((b) => b.getAttribute('aria-label'))).toEqual(['Copy the Codex sign-in command']);
  });

  it('says nothing when every planner is signed in', () => {
    const { container } = render(<EmptyState />);
    expect(container.querySelector('.planner-auth-rows')).toBeNull();
  });

  it('offers each row its own login, naming its agent, and shows what it is doing while it runs', () => {
    const claudeLogin = vi.fn();
    const codexLogin = vi.fn();
    const { container, rerender } = render(
      <EmptyState signedOut={[
        { runner: 'claude-code', label: 'Claude Code', onLogIn: claudeLogin },
        { runner: 'codex', label: 'Codex', onLogIn: codexLogin },
      ]} />,
    );
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('.planner-login-btn')];
    expect(buttons.map((b) => b.textContent)).toEqual(['Log in', 'Log in']);
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual(['Log in to Claude Code', 'Log in to Codex']);
    expect(buttons.every((b) => !b.disabled)).toBe(true);
    expect(buttons.every((b) => b.getAttribute('aria-busy') === null)).toBe(true);

    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[1]);
    expect(claudeLogin).toHaveBeenCalledTimes(1);
    expect(codexLogin).toHaveBeenCalledTimes(1);

    rerender(
      <EmptyState signedOut={[
        { runner: 'claude-code', label: 'Claude Code', onLogIn: claudeLogin, pending: true },
        { runner: 'codex', label: 'Codex', onLogIn: codexLogin },
      ]} />,
    );
    const pending = container.querySelector<HTMLButtonElement>('.planner-auth-row[data-runner="claude-code"] .planner-login-btn')!;
    expect(pending.textContent).toContain('Signing in…');
    expect(pending.getAttribute('aria-label')).toBe('Signing in to Claude Code');
    expect(pending).toBeDisabled();
    expect(pending.getAttribute('aria-busy')).toBe('true');
    expect(pending.querySelector('.planner-login-spinner')).toBeTruthy();
    // Only the agent whose login runs waits.
    expect(container.querySelector<HTMLButtonElement>('.planner-auth-row[data-runner="codex"] .planner-login-btn')).not.toBeDisabled();
  });

  it('says why a sign-in did not finish in that agent\'s line, with the same button to retry', () => {
    const { container } = render(
      <EmptyState signedOut={[
        { runner: 'claude-code', label: 'Claude Code', onLogIn: () => {}, failure: 'The terminal closed before sign-in finished.' },
        { runner: 'codex', label: 'Codex', onLogIn: () => {} },
      ]} />,
    );

    const claude = container.querySelector('.planner-auth-row[data-runner="claude-code"]')!;
    expect(claude.querySelector('.planner-auth-failure')?.textContent).toBe('The terminal closed before sign-in finished.');
    // The result takes that row's sentence slot rather than adding a line.
    expect(claude.querySelector('.planner-auth-warning-text')).toBeNull();
    expect(claude.querySelector<HTMLButtonElement>('.planner-login-btn')).not.toBeDisabled();
    expect(container.querySelector('.planner-auth-row[data-runner="codex"] .planner-auth-failure')).toBeNull();
  });

  it('gives the row one dot, one sentence and one action, in that order', () => {
    const { container } = render(
      <EmptyState signedOut={[{ runner: 'claude-code', label: 'Claude Code', onLogIn: () => {} }]} />,
    );

    const rowEl = container.querySelector('.planner-auth-row')!;
    expect([...rowEl.children].map((el) => el.className)).toEqual([
      'planner-auth-dot',
      'planner-auth-warning-body',
      'planner-login planner-login-btn',
    ]);
  });

  it('gives a signed-out agent with no way to press a row and no button', () => {
    const { container } = render(<EmptyState signedOut={[{ runner: 'codex', label: 'Codex' }]} />);

    expect(container.querySelector('.planner-auth-row[data-runner="codex"] .planner-auth-warning-text')?.textContent)
      .toBe('Codex is not signed in.');
    expect(container.querySelector('.planner-login-btn')).toBeNull();
  });

  it('names each agent\'s way in on its row, its name set apart', () => {
    const { container } = render(
      <EmptyState signedOut={[
        { runner: 'cursor-agent', label: 'Cursor', hint: 'Cursor is not signed in. Sign in with /login cursor-agent, or run cursor-agent login.', onLogIn: () => {} },
        { runner: 'gemini-cli', label: 'Gemini CLI', hint: 'Gemini CLI is not signed in. Run /key-set and choose Google Gemini to hand it a key, or run gemini and choose how it signs in.' },
      ]} />,
    );

    const cursor = container.querySelector('.planner-auth-row[data-runner="cursor-agent"] .planner-auth-warning-text');
    expect(cursor?.textContent).toBe('Cursor is not signed in. Sign in with /login cursor-agent, or run cursor-agent login.');
    expect(cursor?.querySelector('.planner-auth-warning-agent')?.textContent).toBe('Cursor');
    expect(container.querySelector('.planner-auth-row[data-runner="gemini-cli"] .planner-auth-warning-text')?.textContent)
      .toBe('Gemini CLI is not signed in. Run /key-set and choose Google Gemini to hand it a key, or run gemini and choose how it signs in.');
  });
});

describe('EmptyState — plan approval', () => {
  it('says neither before the host has sent run settings, since autorun may be on', () => {
    for (const runSettings of [undefined, null]) {
      const { container, unmount } = render(<EmptyState runSettings={runSettings} />);
      expect(container.textContent).not.toContain('Nothing runs until');
      expect(container.textContent).not.toContain('Autorun is on');
      unmount();
    }
  });

  it('says it while autorun is off, as the same row in neutral grey', () => {
    const { container } = render(<EmptyState runSettings={withAutorun(false)} />);
    expect(container.textContent).toContain('Nothing runs until you run the plan.');
    const row = container.querySelector('.plan-approval-note');
    expect(row?.getAttribute('data-autorun')).toBe('off');
    expect(row?.classList.contains('warn')).toBe(false);
    expect(row?.querySelector('.command-token')).toBeNull();
  });

  it('warns instead of promising approval while autorun is on, and sets /settings as a command', () => {
    const { container } = render(<EmptyState runSettings={withAutorun(true)} />);
    expect(container.textContent).not.toContain('Nothing runs until');
    const row = container.querySelector('.plan-approval-note');
    expect(row?.getAttribute('data-autorun')).toBe('on');
    expect(row?.classList.contains('warn')).toBe(true);
    // The command is a token, not the grey prose it used to be part of.
    expect(row?.querySelector('.command-token')?.textContent).toBe('/settings');
    expect(row?.querySelector('.plan-approval-text')?.textContent).toBe(
      'Autorun is on. A plan starts as soon as the planner submits it. Change it in /settings.',
    );
  });

  it('sets the setup commands and the note\'s /settings as the same command token', () => {
    const { container } = render(<EmptyState runSettings={withAutorun(true)} />);
    const setup = [...container.querySelectorAll('.empty-state-setup .command-token')];

    expect(setup.map((token) => token.textContent)).toEqual(['/settings', '/settings']);
    expect(container.querySelector('.plan-approval-note .command-token')?.classList.contains('command-token')).toBe(true);
  });
});

describe('EmptyState — example goals', () => {
  const goals = ['Review this project', 'Add tests'];

  it('offers each as a button that hands its words over', () => {
    const onChoose = vi.fn();
    const { getByRole, getAllByRole } = render(<EmptyState examples={{ goals, onChoose, hidden: false }} />);
    expect(getByRole('group', { name: 'Example goals' })).toBeTruthy();
    expect(getAllByRole('button').map((b) => b.textContent)).toEqual(goals);
    fireEvent.click(getByRole('button', { name: 'Add tests' }));
    expect(onChoose.mock.calls).toEqual([['Add tests']]);
  });

  it('keeps its place while hidden, and draws nothing with no goals', () => {
    const { container, rerender } = render(<EmptyState examples={{ goals, onChoose: vi.fn(), hidden: true }} />);
    expect(container.querySelector('.empty-state-examples')?.classList.contains('hidden')).toBe(true);
    rerender(<EmptyState examples={{ goals: [], onChoose: vi.fn(), hidden: false }} />);
    expect(container.querySelector('.empty-state-examples')).toBeNull();
  });
});

describe('EmptyState — the last session', () => {
  const LAST: LastGoal = { sessionId: 'session-1', goal: 'Add rate limiting', done: 4, total: 4, passed: true, merge: 'unmerged' };
  const row = (container: HTMLElement) => container.querySelector<HTMLButtonElement>('button.empty-state-last');

  it('is one button that says its goal and one state, and opens it', () => {
    const onOpen = vi.fn();
    const { container, getByRole } = render(<EmptyState last={{ goal: LAST, onOpen }} />);

    const button = getByRole('button', { name: 'Last: Add rate limiting Not merged' });
    expect(button).toBe(row(container));
    expect(button.title).toBe('Add rate limiting\n4 of 4 passed, not merged');
    fireEvent.click(button);
    expect(onOpen).toHaveBeenCalledWith('session-1');
  });

  it('is not there without an earlier session', () => {
    expect(row(render(<EmptyState onLoadSession={vi.fn()} last={{ goal: null, onOpen: vi.fn() }} />).container)).toBeNull();
  });

  it('draws a goal as text, never as markup, and one with no goal by a name', () => {
    const { container, rerender } = render(<EmptyState last={{ goal: { ...LAST, goal: '<img src=x onerror=alert(1)> **bold**' }, onOpen: vi.fn() }} />);
    expect(container.querySelector('img, strong')).toBeNull();
    expect(row(container)?.textContent).toContain('<img src=x onerror=alert(1)> **bold**');

    rerender(<EmptyState last={{ goal: { ...LAST, goal: '' }, onOpen: vi.fn() }} />);
    expect(row(container)?.textContent).toContain('untitled');
  });
});
