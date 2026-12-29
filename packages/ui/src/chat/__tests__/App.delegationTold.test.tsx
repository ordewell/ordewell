import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { createTask, RUN_SETTINGS_DEFAULTS } from '@ordewell/core';
import App from '../../test/ChatApp';
import { post as send } from './webview';

/*
 * A webview cannot read its daemon's environment: the host says whether
 * delegation is offered, with the run settings, and the view shows it from
 * that alone (ADR-0056 M9).
 */

const settings = (run: Partial<typeof RUN_SETTINGS_DEFAULTS>, delegationOffered?: boolean, delegationPending?: boolean) => send({
  type: 'setRunSettings', autonomous: true, run: { ...RUN_SETTINGS_DEFAULTS, ...run }, maxParallel: 5,
  ...(delegationOffered === undefined ? {} : { delegationOffered }),
  ...(delegationPending ? { delegationPending } : {}),
} as never);

/** A plan on the dock, whose bar names the run settings. */
const plan = () => {
  const at = '2026-01-01T00:00:00Z';
  send({ type: 'planUpdated', plan: { tasks: [createTask({ id: 't1', order: 1, title: 'One', prompt: 'do it' })], generatedAt: at, lastUpdated: at, status: 'draft', runners: ['claude-code'], conversationHistory: [] } } as never);
};
const bar = () => [...document.querySelectorAll('.plan-dock-summary')].map((el) => el.textContent);

describe('delegation, as the host tells the webview', () => {
  it('shows the Subplanners switch, on by default, once the host says it is offered', () => {
    render(<App />);
    settings({}, true);
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(within(screen.getByRole('group', { name: 'Subplanners' })).getByRole('button', { name: 'On' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('group', { name: 'Limit for each subplanner' })).toHaveTextContent('200M tokens');
  });

  it('shows the limit and the summary once the host says it is offered and Subplanners is on', () => {
    render(<App />);
    settings({ delegationTokens: 5_000_000 }, true);
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(screen.getByRole('group', { name: 'Limit for each subplanner' })).toBeInTheDocument();
  });

  it('takes the fact back when a later reading says the daemon no longer offers it', () => {
    render(<App />);
    settings({ delegationTokens: 5_000_000 }, true);
    settings({ delegationTokens: 5_000_000 }, false);
    expect(screen.queryByText(/subplanners/i)).toBeNull();
  });

  it('says on the plan bar and beside the switch that a change waits for the next message, until it has reached the planner', () => {
    render(<App />);
    plan();
    settings({ delegationTokens: 5_000_000 }, true, true);
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(bar()).toContain('Subplanners on: applies with your next message');
    expect(screen.getByRole('region', { name: 'Run' })).toHaveTextContent('Your change applies with your next message.');

    settings({ delegationTokens: 5_000_000 }, true);
    expect(bar()).toContain('Subplanners on');
    expect(screen.getByRole('region', { name: 'Run' })).not.toHaveTextContent('Your change applies with your next message.');
  });

  it('says so of a switch turned off too, which the planner still plans with', () => {
    render(<App />);
    plan();
    settings({ delegationTokens: 0 }, true, true);
    expect(bar()).toContain('Subplanners off: applies with your next message');
    settings({ delegationTokens: 0 }, true);
    expect(bar().join()).not.toMatch(/subplanners/i);
  });
});
