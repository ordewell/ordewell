import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { RUN_SETTINGS_DEFAULTS } from '@ordewell/core';
import App from '../../test/ChatApp';
import { post as send } from './webview';

/**
 * Delegation shows only where the host says its daemon offers it (ADR-0056
 * M9). A budget stored in the run settings is not enough: a daemon that does
 * not say, as one older than the field, or one under the kill switch, has the
 * panel offer no control for it and no surface show it.
 */
describe('delegation in the chat, where the daemon does not offer it', () => {
  const stored = { ...RUN_SETTINGS_DEFAULTS, delegationTokens: 5_000_000 };

  it('shows nothing about it in the welcome screen or the Settings panel, even with a budget stored', () => {
    render(<App />);
    send({ type: 'setRunSettings', autonomous: true, run: stored, maxParallel: 5 });

    expect(screen.queryByText(/delegation/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));

    expect(screen.getByRole('group', { name: 'Autonomy' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Limit for each subplanner' })).toBeNull();
    expect(screen.queryByText(/delegation/i)).toBeNull();
    expect(screen.getByText(/Supervisor, automerge and autorun apply to this session/)).toBeInTheDocument();
  });

  it('shows nothing of it when the daemon says it is not offered', () => {
    render(<App />);
    send({ type: 'setRunSettings', autonomous: true, run: stored, maxParallel: 5, delegationOffered: false });
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(screen.queryByRole('group', { name: 'Limit for each subplanner' })).toBeNull();
    expect(screen.queryByText(/delegation/i)).toBeNull();
  });
});
