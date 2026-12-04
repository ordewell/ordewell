import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTask } from '../../models/Task';
import { homeEnv, setEnv } from '../../testEnv';
import { PlanStore } from '../PlanStore';
import { addRunnerAccount } from '../RunnerAccounts';
import { TurnRetries, type RetriedFailure } from '../TurnRetries';

describe('TurnRetries: the notice of a failed turn', () => {
  let restore: () => void;
  beforeEach(() => { restore = setEnv(homeEnv(mkdtempSync(join(tmpdir(), 'ordewell-retries-account-')))); });
  afterEach(() => restore());

  it.each<[RetriedFailure, string]>([
    ['auth', 'Claude Code · Work, or a tool it uses, is signed out'],
    ['funds', "Claude Code · Work's account is out of funds"],
    ['transient', 'its turn on Claude Code · Work failed on a provider or network error'],
    ['usage-limit', 'Claude Code · Work hit its usage limit, and no reset time could be read'],
  ])("names an account's runner as the account on %s, not by its id", async (kind, why) => {
    addRunnerAccount({ runner: 'claude-code', label: 'Work' });
    const store = new PlanStore();
    store.load([{ ...createTask({ id: 't1', order: 1, title: 'Build', prompt: 'p' }), type: 'user' }], ['claude-code']);
    const told: string[] = [];
    const retries = new TurnRetries({
      store, tell: (_level, message) => { told.push(message); }, waitStarted: () => undefined, changed: () => undefined,
      unawaited: () => undefined, leaveWorktree: async () => undefined, settled: async () => undefined, resume: async () => undefined,
    });

    await retries.wait('t1', { runner: 'claude-code:work', kind: { kind: 'change' }, worktree: false }, { message: 'failed' }, kind, '');

    expect(told).toEqual([`Task "Build" stopped: ${why}. It is a manual task now, so it is yours to do.`]);
  });
});
