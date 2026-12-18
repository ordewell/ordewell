import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetOrdewellEnv } from '@ordewell/core/testing';
import { globalEnvFile, loadEnvFileInto, writeEnvFileVars, type AccountChangeResponse, type AccountsResponse, type AddAccountRequest, type RunnerAccountEntry, type RunnersResponse } from '@ordewell/core';
import type { ApiClient } from '../../apiClient';
import { handleAccounts } from '../accounts';

const WORK: RunnerAccountEntry = {
  runner: 'claude-code', id: 'work', runnerId: 'claude-code:work', label: 'Work', agentLabel: 'Claude Code', name: 'Claude Code · Work',
  home: '/home/me/.ordewell/accounts/claude-code/work', homeVariable: 'CLAUDE_CONFIG_DIR', enabled: true, plans: true,
  auth: { state: 'signed-out', detail: 'not logged in' },
};
const QWEN: RunnerAccountEntry = {
  runner: 'qwen-code', id: 'work', runnerId: 'qwen-code:work', label: 'Work', agentLabel: 'Qwen Code', name: 'Qwen Code · Work',
  home: '/home/me/.ordewell/accounts/qwen-code/work', homeVariable: 'QWEN_HOME', enabled: true, plans: true,
  auth: { state: 'signed-out', detail: 'not signed in' },
  byHand: 'With QWEN_HOME=/home/me/.ordewell/accounts/qwen-code/work set, run qwen and sign in there.',
};
const AGENTS: AccountsResponse['agents'] = [
  { runner: 'claude-code', label: 'Claude Code', homeVariable: 'CLAUDE_CONFIG_DIR', defaultHome: '~/.claude' },
  { runner: 'codex', label: 'Codex', homeVariable: 'CODEX_HOME', defaultHome: '~/.codex' },
];

function daemon(accounts: RunnerAccountEntry[], signedIn = true, added_ = WORK) {
  const added: AddAccountRequest[] = [];
  const removed: string[] = [];
  const rechecked: string[] = [];
  const change = (account: RunnerAccountEntry): AccountChangeResponse => ({ account, accounts, agents: AGENTS });
  const api = {
    listAccounts: async (): Promise<AccountsResponse> => ({ accounts, agents: AGENTS }),
    addAccount: async (request: AddAccountRequest) => { added.push(request); return change(added_); },
    renameAccount: async (_id: string, label: string) => change({ ...WORK, label, name: `Claude Code · ${label}` }),
    removeAccount: async (id: string) => { removed.push(id); return change({ ...WORK, enabled: false }); },
    accountLogin: async (id: string) => ({ runner: id, label: 'Claude Code · Work', argv: ['claude', 'auth', 'login'], env: { CLAUDE_CONFIG_DIR: WORK.home } }),
    getRunners: async (_workspace: string | undefined, options?: { recheck?: string }): Promise<RunnersResponse> => {
      rechecked.push(options?.recheck ?? '');
      return { orchestratorModel: '', runners: [{ id: 'claude-code:work', name: 'Claude Code · Work', enabled: true, auth: { state: signedIn ? 'signed-in' : 'signed-out' } }] };
    },
  } as unknown as ApiClient;
  return { api, added, removed, rechecked };
}

describe('ordewell accounts', () => {
  let out: string[];
  let err: string[];

  beforeEach(() => {
    out = [];
    err = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => { out.push(line); });
    vi.spyOn(console, 'error').mockImplementation((line: string) => { err.push(line); });
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('says how to add one when there are none', async () => {
    await handleAccounts([], daemon([]).api);
    expect(out.join('\n')).toContain('No runner accounts. Add one with `ordewell accounts add <runner> <name>`, for claude-code (Claude Code) or codex (Codex).');
  });

  it("lists each account's runner id, name, sign-in and folder", async () => {
    await handleAccounts(['list'], daemon([WORK]).api);
    const text = out.join('\n');
    expect(text).toContain('claude-code:work');
    expect(text).toContain('Claude Code · Work');
    expect(text).toContain('not signed in');
    expect(text).toContain(`CLAUDE_CONFIG_DIR=${WORK.home}`);
  });

  it('adds one with a name of several words, an id and a folder of its own', async () => {
    const { api, added } = daemon([]);
    await handleAccounts(['add', 'claude-code', 'Day', 'job', '--id', 'job', '--home', '~/.claude-job'], api);
    expect(added).toEqual([{ runner: 'claude-code', label: 'Day job', id: 'job', home: '~/.claude-job' }]);
    expect(out.join('\n')).toContain('ordewell accounts login claude-code:work');
  });

  it('says how to sign in by hand, and offers no login, for an agent Ordewell runs none for', async () => {
    await handleAccounts(['add', 'qwen-code', 'Work'], daemon([], true, QWEN).api);
    const text = out.join('\n');
    expect(text).toContain('Sign it in by hand: With QWEN_HOME=/home/me/.ordewell/accounts/qwen-code/work set, run qwen and sign in there.');
    expect(text).not.toContain('ordewell accounts login');
  });

  it('lists the sign-in by hand under such an account, and offers the login only where one runs', async () => {
    await handleAccounts(['list'], daemon([QWEN]).api);
    const text = out.join('\n');
    expect(text).toContain(QWEN.byHand);
    expect(text).not.toContain('ordewell accounts login');
  });

  it('removes one and says its folder is left', async () => {
    const { api, removed } = daemon([WORK]);
    await handleAccounts(['remove', 'claude-code:work'], api);
    expect(removed).toEqual(['claude-code:work']);
    expect(out.join('\n')).toContain('are left as they are');
  });

  it("runs the agent's login here under the account's folder, then asks the daemon to recheck it", async () => {
    const { api, rechecked } = daemon([WORK]);
    const spawn = vi.fn((_file: string, _args: string[], _opts: { env: NodeJS.ProcessEnv }) => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 0, null));
      return child;
    });
    await handleAccounts(['login', 'claude-code:work'], api, { spawn: spawn as never });
    expect(spawn.mock.calls[0][2].env.CLAUDE_CONFIG_DIR).toBe(WORK.home);
    expect(rechecked).toEqual(['claude-code:work']);
    expect(out.join('\n')).toContain('Claude Code · Work is signed in.');
  });

  it("runs the login without the provider key Ordewell saved, so the agent signs in to its own account (#511)", async () => {
    const { api } = daemon([WORK]);
    const spawn = vi.fn((_file: string, _args: string[], _opts: { env: NodeJS.ProcessEnv }) => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 0, null));
      return child;
    });
    writeEnvFileVars(globalEnvFile(), { ANTHROPIC_API_KEY: 'sk-ant-saved-synthetic' });
    vi.stubEnv('ANTHROPIC_API_KEY', undefined);
    loadEnvFileInto(process.env, globalEnvFile());
    try {
      await handleAccounts(['login', 'claude-code:work'], api, { spawn: spawn as never });
    } finally {
      forgetOrdewellEnv();
      vi.unstubAllEnvs();
      writeEnvFileVars(globalEnvFile(), { ANTHROPIC_API_KEY: undefined });
    }
    expect(spawn.mock.calls[0][2].env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(spawn.mock.calls[0][2].env.CLAUDE_CONFIG_DIR).toBe(WORK.home);
  });

  it('fails when the login ended and the account still reads signed out', async () => {
    const spawn = vi.fn(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 1, null));
      return child;
    });
    await expect(handleAccounts(['login', 'claude-code:work'], daemon([WORK], false).api, { spawn: spawn as never })).rejects.toThrow('exit 1');
    expect(err.join('\n')).toContain('Claude Code · Work still reports not signed in (its login exited with 1).');
  });

  it('refuses an unknown action', async () => {
    await expect(handleAccounts(['frobnicate'], daemon([]).api)).rejects.toThrow('exit 1');
    expect(err[0]).toContain('Unknown accounts action');
  });
});
