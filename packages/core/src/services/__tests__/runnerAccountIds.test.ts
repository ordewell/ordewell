import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_ID,
  accountIdFor,
  accountRunnerId,
  accountRunnerLabel,
  baseRunnerOf,
  isAccountRunnerId,
  splitRunnerId,
} from '../runnerAccountIds';

describe('splitRunnerId', () => {
  it('keeps a plain runner id whole', () => {
    expect(splitRunnerId('claude-code')).toEqual({ runner: 'claude-code' });
  });

  it('splits an account runner id into its agent and account', () => {
    expect(splitRunnerId('claude-code:work')).toEqual({ runner: 'claude-code', account: 'work' });
  });

  it.each(['claude-code:', ':work', 'claude-code:Work', 'claude-code:-x', 'claude-code:x-', 'claude-code:a:b'])(
    'reads %j as a runner with no account',
    (runnerId) => {
      expect(splitRunnerId(runnerId)).toEqual({ runner: runnerId });
    },
  );

  it('takes an account of 32 characters and not of 33', () => {
    expect(splitRunnerId(`codex:${'a'.repeat(32)}`)).toEqual({ runner: 'codex', account: 'a'.repeat(32) });
    expect(splitRunnerId(`codex:${'a'.repeat(33)}`)).toEqual({ runner: `codex:${'a'.repeat(33)}` });
  });

  it('round-trips the id accountRunnerId builds', () => {
    expect(splitRunnerId(accountRunnerId('codex', 'personal-login'))).toEqual({ runner: 'codex', account: 'personal-login' });
  });
});

describe('baseRunnerOf and isAccountRunnerId', () => {
  it.each([
    ['claude-code', 'claude-code', false],
    ['claude-code:work', 'claude-code', true],
    ['claude-code:', 'claude-code:', false],
    [':work', ':work', false],
    ['claude-code:Work', 'claude-code:Work', false],
    ['claude-code:-x', 'claude-code:-x', false],
  ])('%j has base runner %j and is an account runner: %s', (runnerId, base, isAccount) => {
    expect(baseRunnerOf(runnerId)).toBe(base);
    expect(isAccountRunnerId(runnerId)).toBe(isAccount);
    expect(baseRunnerOf(runnerId)).toBe(splitRunnerId(runnerId).runner);
  });
});

describe('accountIdFor', () => {
  it.each([
    ['Work Laptop', 'work-laptop'],
    [' Café!! ', 'cafe'],
    ['!!!', 'account'],
    ['', 'account'],
    ['Work  --  2', 'work-2'],
  ])('turns %j into %j', (label, id) => {
    expect(accountIdFor(label)).toBe(id);
  });

  // Pins what the code does today, not what it should do: RunnerAccounts then
  // adds -2, -3 so ids never collide, but they no longer say which account they are.
  it('currently turns a label with no Latin letters or digits into account', () => {
    expect(accountIdFor('日本語')).toBe('account');
  });

  it('cuts a 40 letter label to 32', () => {
    expect(accountIdFor('a'.repeat(40))).toBe('a'.repeat(32));
  });

  it('drops a dash the cut leaves at the end', () => {
    const label = `${'a'.repeat(31)} ${'b'.repeat(8)}`;
    expect(label).toHaveLength(40);
    expect(accountIdFor(label)).toBe('a'.repeat(31));
  });

  it.each(['Work Laptop', ' Café!! ', '!!!', 'a'.repeat(40), `${'a'.repeat(31)} ${'b'.repeat(8)}`, '日本語', 'Ünïcödé Ñame'])(
    'gives an id that ACCOUNT_ID accepts for %j',
    (label) => {
      expect(accountIdFor(label)).toMatch(ACCOUNT_ID);
    },
  );
});

describe('accountRunnerLabel', () => {
  it('joins the agent and account labels with a middle dot', () => {
    expect(accountRunnerLabel('Claude Code', 'Work')).toBe('Claude Code · Work');
  });
});
