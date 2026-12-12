import { getProviderMeta, type RunnerAccountEntry } from '@ordewell/core';
import { describe, expect, it } from 'vitest';
import { missingAccount, signInWord } from '../accountWords';

/** A complete entry with every field the daemon sends; each test overrides only what it changes. */
function entry(over: Partial<RunnerAccountEntry> = {}): RunnerAccountEntry {
  return {
    runner: 'claude-code',
    id: 'work',
    runnerId: 'claude-code:work',
    label: 'Work',
    agentLabel: 'Claude Code',
    name: 'Claude Code · Work',
    home: '/home/me/.claude-accounts/work',
    homeVariable: 'CLAUDE_CONFIG_DIR',
    enabled: true,
    plans: true,
    ...over,
  };
}

describe('signInWord', () => {
  it('lets a reason win over the sign-in state', () => {
    expect(signInWord(entry({ reason: 'Claude Code is not installed.', auth: { state: 'signed-in' } })))
      .toBe('Claude Code is not installed.');
  });

  it('says signed in for a signed-in account', () => {
    expect(signInWord(entry({ auth: { state: 'signed-in' } }))).toBe('signed in');
  });

  it('says not signed in for a signed-out account', () => {
    expect(signInWord(entry({ auth: { state: 'signed-out', loginCommand: ['claude', 'auth', 'login'], detail: 'not logged in' } })))
      .toBe('not signed in');
  });

  it('says the sign-in was not checked when the agent sends no auth', () => {
    expect(signInWord(entry())).toBe('sign-in not checked');
  });
});

describe('missingAccount', () => {
  it('returns null for a plain runner id with no account part', () => {
    expect(missingAccount('claude-code')).toBeNull();
  });

  it('names the runner by its real provider label for an account id that is missing', () => {
    const label = getProviderMeta('claude-code')?.label ?? 'claude-code';
    expect(missingAccount('claude-code:work')).toBe(`No account "work" for ${label} on this machine.`);
  });

  it('returns null when the account part is not a valid account id', () => {
    expect(missingAccount('claude-code:Bad Name')).toBeNull();
  });

  it('falls back to the runner id itself for an unknown runner', () => {
    expect(missingAccount('unknown-runner:work')).toBe('No account "work" for unknown-runner on this machine.');
  });
});
