import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { RUN_SETTINGS_DEFAULTS } from '@ordewell/core';
import App from '../../test/ChatApp';
import { post as send } from './webview';

/*
 * A webview cannot read its daemon's environment: the host says whether
 * delegation is offered, with the run settings, and the view shows it from
 * that alone (ADR-0056 M9).
 */

const settings = (run: Partial<typeof RUN_SETTINGS_DEFAULTS>, delegationOffered?: boolean) => send({
  type: 'setRunSettings', autonomous: true, run: { ...RUN_SETTINGS_DEFAULTS, ...run }, maxParallel: 5,
  ...(delegationOffered === undefined ? {} : { delegationOffered }),
} as never);

describe('delegation, as the host tells the webview', () => {
  it('shows the Subplanners switch, off by default, once the host says it is offered', () => {
    render(<App />);
    settings({}, true);
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(within(screen.getByRole('group', { name: 'Subplanners' })).getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('spinbutton', { name: 'Tree budget' })).toBeNull();
  });

  it('shows the Tree budget and the summary once the host says it is offered and a budget is set', () => {
    render(<App />);
    settings({ delegationTokens: 5_000_000 }, true);
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(screen.getByRole('spinbutton', { name: 'Tree budget' })).toBeInTheDocument();
  });

  it('takes the fact back when a later reading says the daemon no longer offers it', () => {
    render(<App />);
    settings({ delegationTokens: 5_000_000 }, true);
    settings({ delegationTokens: 5_000_000 }, false);
    expect(screen.queryByText(/delegation/i)).toBeNull();
  });
});
