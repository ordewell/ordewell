import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import type { IsolationPreview, LastGoal } from '@ordewell/core';
import EmptyState from '../EmptyState';

describe('EmptyState — before any run', () => {
  const CLEAN: IsolationPreview = { status: 'ready', shared: [], repos: [{ path: '.', head: { kind: 'branch', branch: 'main', commit: 'a1b2c3d' }, dirty: false }] };

  it('is the question, who plans, and goals to try, and nothing else', () => {
    const { container } = render(
      <EmptyState
        planner="Claude Code · agent default"
        autorun={false}
        isolationPreview={CLEAN}
        examples={{ goals: ['Review this project'], onChoose: vi.fn() }}
        onLoadSession={vi.fn()}
        last={{ goal: null, onOpen: vi.fn() }}
      />,
    );
    expect(container.querySelector('.empty-state-wordmark')).not.toBeNull();
    expect(container.textContent).toBe('What would you like to build?Planner: Claude Code · agent defaultFor exampleReview this project');
  });

  const DIRTY: IsolationPreview = { ...CLEAN, status: 'dirty', repos: [{ ...CLEAN.repos[0], dirty: true }] };

  it('says what is uncommitted in one line, and only while something is', () => {
    const { container, rerender } = render(<EmptyState isolationPreview={DIRTY} supervisorLevel="act" />);
    expect(container.querySelector('[data-note="uncommitted"]')?.textContent).toBe('Uncommitted changes on main. A run starts from your last commit, without them.');
    expect(container.querySelector('.isolation-notice')).toBeNull();
    for (const preview of [CLEAN, null, { ...CLEAN, status: 'no-repo', repos: [] } as IsolationPreview]) {
      rerender(<EmptyState isolationPreview={preview} supervisorLevel="act" />);
      expect(container.querySelector('[data-note]')).toBeNull();
    }
  });

  it('puts the goals to try right under the question, then what to know, then the way back', () => {
    const { container } = render(
      <EmptyState
        planner="Codex · GPT"
        autorun
        isolationPreview={DIRTY}
        supervisorLevel="watch"
        examples={{ goals: ['Review this project'], onChoose: vi.fn() }}
        onLoadSession={vi.fn()}
        last={{ goal: { sessionId: 's', goal: 'Add rate limiting', done: 4, total: 4, passed: true, merge: 'merged' }, onOpen: vi.fn() }}
      />,
    );
    const said = container.textContent!;
    const at = ['What would you like', 'Planner: Codex', 'For example', 'Review this project', 'Autorun is on', 'Uncommitted changes on main', 'Last:', 'Load Previous Session'].map((words) => said.indexOf(words));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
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
      const [rows, note] = [container.querySelector('.planner-auth-rows')!, container.querySelector('.empty-state-examples')!];
      return Boolean(rows.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING);
    };
    const examples = { goals: ['Review this project'], onChoose: vi.fn() };
    expect(before(render(<EmptyState signedOut={signedOut} signInFirst examples={examples} />).container)).toBe(true);
    expect(before(render(<EmptyState signedOut={signedOut} examples={examples} />).container)).toBe(false);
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

  it('names an agent\'s way in only where no button is it, its name set apart', () => {
    const { container } = render(
      <EmptyState signedOut={[
        { runner: 'cursor-agent', label: 'Cursor', hint: 'Cursor is not signed in. Sign in with /login cursor-agent, or run cursor-agent login.', onLogIn: () => {} },
        { runner: 'gemini-cli', label: 'Gemini CLI', hint: 'Gemini CLI is not signed in. Run /key-set and choose Google Gemini to hand it a key, or run gemini and choose how it signs in.' },
      ]} />,
    );

    const cursor = container.querySelector('.planner-auth-row[data-runner="cursor-agent"] .planner-auth-warning-text');
    expect(cursor?.textContent).toBe('Cursor is not signed in.');
    expect(cursor?.querySelector('.planner-auth-warning-agent')?.textContent).toBe('Cursor');
    expect(container.querySelector('.planner-auth-row[data-runner="gemini-cli"] .planner-auth-warning-text')?.textContent)
      .toBe('Gemini CLI is not signed in. Run /key-set and choose Google Gemini to hand it a key, or run gemini and choose how it signs in.');
  });
});

describe('EmptyState — what goes ahead unasked', () => {
  it('is one warning when both are on', () => {
    const { container } = render(<EmptyState autorun autonomous />);
    expect([...container.querySelectorAll('.plan-approval-note.warn')].map((note) => note.textContent)).toEqual([
      'Autorun and Full autonomy are on: plans start and agents work without asking. Change in /settings.',
    ]);
  });

  it('warns that a plan starts unasked, and sets /settings as a command', () => {
    const { container } = render(<EmptyState autorun />);
    const row = container.querySelector('.plan-approval-note');
    expect(row?.classList.contains('warn')).toBe(true);
    expect(row?.querySelector('.command-token')?.textContent).toBe('/settings');
    expect(row?.querySelector('.plan-approval-text')?.textContent).toBe(
      'Autorun is on: plans start without asking. Change in /settings.',
    );
  });
});

describe('EmptyState — example goals', () => {
  const goals = ['Review this project', 'Add tests'];

  it('offers each as a button that hands its words over', () => {
    const onChoose = vi.fn();
    const { getByRole, getAllByRole } = render(<EmptyState examples={{ goals, onChoose }} />);
    expect(getByRole('group', { name: 'Example goals' })).toBeTruthy();
    expect(getAllByRole('button').map((b) => b.textContent)).toEqual(goals);
    fireEvent.click(getByRole('button', { name: 'Add tests' }));
    expect(onChoose.mock.calls).toEqual([['Add tests']]);
  });

  it('draws nothing with no goals', () => {
    const { container } = render(<EmptyState examples={{ goals: [], onChoose: vi.fn() }} />);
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

  it('comes with the way to the earlier ones, and neither is there without a session', () => {
    const { container, queryByRole, rerender } = render(<EmptyState onLoadSession={vi.fn()} last={{ goal: LAST, onOpen: vi.fn() }} />);
    expect(queryByRole('button', { name: 'Load Previous Session' })).not.toBeNull();
    rerender(<EmptyState onLoadSession={vi.fn()} last={{ goal: null, onOpen: vi.fn() }} />);
    expect(row(container)).toBeNull();
    expect(queryByRole('button', { name: 'Load Previous Session' })).toBeNull();
  });

  it('draws a goal as text, never as markup, and one with no goal by a name', () => {
    const { container, rerender } = render(<EmptyState last={{ goal: { ...LAST, goal: '<img src=x onerror=alert(1)> **bold**' }, onOpen: vi.fn() }} />);
    expect(container.querySelector('img, strong')).toBeNull();
    expect(row(container)?.textContent).toContain('<img src=x onerror=alert(1)> **bold**');

    rerender(<EmptyState last={{ goal: { ...LAST, goal: '' }, onOpen: vi.fn() }} />);
    expect(row(container)?.textContent).toContain('untitled');
  });
});
