import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { homeEnv, setEnv } from '../../../testEnv';
import { addRunnerAccount, listRunnerAccounts } from '../../RunnerAccounts';
import { runnerAccountLimitCollectors } from '../runnerAccountLimits';

let restore: () => void;
beforeEach(() => { restore = setEnv(homeEnv(mkdtempSync(join(tmpdir(), 'ordewell-account-limits-')))); });
afterEach(() => restore());

const host = { workspaceRoot: () => '/repo', isInstalled: async () => false };
const named = (collectors: ReturnType<typeof runnerAccountLimitCollectors>) => collectors.map(({ harness, label }) => [harness, label]);

describe('the account-limit collectors a host registers', () => {
  it('has one for each runner whose connector reads limits, in picker order', () => {
    expect(named(runnerAccountLimitCollectors(host))).toEqual([
      ['claude-code', 'Claude Code'], ['codex', 'Codex'], ['opencode', 'OpenCode Go'],
    ]);
  });

  it("adds each account's own, for the agents that read an account's, under its runner and folder (ADR-0082)", () => {
    const work = addRunnerAccount({ runner: 'claude-code', label: 'Work' });
    addRunnerAccount({ runner: 'codex', label: 'Home' });
    addRunnerAccount({ runner: 'pi', label: 'Lab' });
    const collectors = runnerAccountLimitCollectors({ ...host, accounts: listRunnerAccounts() });
    expect(named(collectors).slice(3)).toEqual([['claude-code:work', 'Claude Code · Work'], ['codex:home', 'Codex · Home']]);
    expect(collectors[3].scope()).toContain(work.home);
  });

  it('asks the host whether the agent is installed, by the agent itself for an account of it', async () => {
    addRunnerAccount({ runner: 'codex', label: 'Home' });
    const isInstalled = vi.fn(async () => false);
    const collectors = runnerAccountLimitCollectors({ ...host, isInstalled, accounts: listRunnerAccounts() });
    for (const collector of collectors) expect(await collector.acquire(new AbortController().signal)).toEqual({ kind: 'not_installed' });
    expect(isInstalled.mock.calls).toEqual([['claude-code'], ['codex'], ['opencode'], ['codex']]);
  });
});
