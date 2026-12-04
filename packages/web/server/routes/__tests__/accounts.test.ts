import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { WebSocket } from 'ws';
import { ModelResolver, RunnerRegistry, saveSession, type AccountChangeResponse, type AccountLoginResponse, type AccountsResponse, type LegacyPlanState } from '@ordewell/core';
import { homeEnv, setEnv } from '@ordewell/core/testing';
import { OrchestratorPool } from '../../pool/orchestratorPool';
import { WebConfig } from '../../adapters/WebConfig';
import { accountsRoute } from '../accounts';

/*
 * The account endpoints (ADR-0082) against a real pool and the real store
 * under a home of the test's own; only the sign-in probe is stubbed, so no
 * coding agent runs.
 */

let home: string;
let restore: () => void;
const pools: OrchestratorPool[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ordewell-accounts-route-'));
  restore = setEnv(homeEnv(home));
});
afterEach(() => {
  for (const pool of pools.splice(0)) pool.destroyAll();
  restore();
  rmSync(home, { recursive: true, force: true });
});

function daemon(modelResolver?: ModelResolver) {
  const runnerUsability = vi.fn(async (runner: string) => ({
    usable: true,
    auth: { state: 'signed-out' as const, detail: 'not logged in', signIn: { runner, label: runner } },
  }));
  const pool = new OrchestratorPool({
    runnerInstallation: { filterInstalled: async () => [], plannerUsability: async () => ({ usable: true }), runnerUsability },
    accountLimitCollectors: () => [],
    ...(modelResolver ? { modelResolver } : {}),
  });
  pools.push(pool);
  const app = new Hono().route('/api/accounts', accountsRoute(pool));
  const call = (method: string, path: string, body?: unknown) => app.request(`/api/accounts${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { pool, call, runnerUsability };
}

/** The folder variable as the hint sets it on this host: plain on Windows, a POSIX assignment elsewhere. */
function setTo(variable: string, folder: string): string {
  return process.platform === 'win32' ? `${variable} set to ${folder}` : `${variable}=${folder} set`;
}

describe('the runner account endpoints', () => {
  it('lists none at first, with the agents an account can be added for', async () => {
    const { call } = daemon();
    const res = await call('GET', '');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      accounts: [],
      agents: [
        { runner: 'claude-code', label: 'Claude Code', homeVariable: 'CLAUDE_CONFIG_DIR', defaultHome: '~/.claude' },
        { runner: 'codex', label: 'Codex', homeVariable: 'CODEX_HOME', defaultHome: '~/.codex' },
        { runner: 'pi', label: 'Pi', homeVariable: 'PI_CODING_AGENT_DIR', defaultHome: '~/.pi/agent' },
        { runner: 'qwen-code', label: 'Qwen Code', homeVariable: 'QWEN_HOME', defaultHome: '~/.qwen' },
        { runner: 'kimi-code', label: 'Kimi Code', homeVariable: 'KIMI_CODE_HOME', defaultHome: '~/.kimi-code' },
      ],
    } satisfies AccountsResponse);
  });

  it('adds an account, switches its runner on, and tells every open socket', async () => {
    const { pool, call } = daemon();
    const root = mkdtempSync(join(home, 'ws-'));
    mkdirSync(join(root, '.git'));
    const plan: LegacyPlanState = { status: 'approved', tasks: [], runners: ['claude-code'], generatedAt: '', lastUpdated: '' };
    saveSession(plan, 'Goal', root, 's1');
    pool.adoptSavedSession('s1', root);
    const frames: Array<{ type?: string }> = [];
    pool.subscribe('s1', { OPEN: 1, readyState: 1, send: (payload: string) => frames.push(JSON.parse(payload) as { type?: string }) } as unknown as WebSocket);

    const res = await call('POST', '', { runner: 'claude-code', label: 'Work' });

    expect(res.status).toBe(200);
    const body = await res.json() as AccountChangeResponse;
    const folder = join(home, '.ordewell', 'accounts', 'claude-code', 'work');
    expect(body.account).toEqual({
      runner: 'claude-code', id: 'work', runnerId: 'claude-code:work', label: 'Work',
      agentLabel: 'Claude Code', name: 'Claude Code · Work', home: folder, shownHome: join('~', '.ordewell', 'accounts', 'claude-code', 'work'), homeVariable: 'CLAUDE_CONFIG_DIR',
      enabled: true, plans: true,
      auth: { state: 'signed-out', detail: 'not logged in', signIn: { runner: 'claude-code:work', label: 'claude-code:work' } },
    });
    expect(body.accounts).toHaveLength(1);
    expect(existsSync(folder)).toBe(true);
    expect(frames.filter((frame) => frame.type === 'accounts_changed')).toEqual([
      { type: 'accounts_changed', accounts: [{ runner: 'claude-code', id: 'work', runnerId: 'claude-code:work', label: 'Work' }] },
    ]);
  });

  it('shows a folder outside the home as it is', async () => {
    const { call } = daemon();
    const outside = mkdtempSync(join(tmpdir(), 'ordewell-account-folder-'));
    const added = await (await call('POST', '', { runner: 'codex', label: 'Lab', home: outside })).json() as AccountChangeResponse;
    rmSync(outside, { recursive: true, force: true });
    expect(added.account).toMatchObject({ home: outside, shownHome: outside });
  });

  it('renames by the runner id, keeping the id', async () => {
    const { call } = daemon();
    await call('POST', '', { runner: 'codex', label: 'Personal' });
    const res = await call('PATCH', `/${encodeURIComponent('codex:personal')}`, { label: 'Home' });
    expect(res.status).toBe(200);
    expect((await res.json() as AccountChangeResponse).account).toMatchObject({ runnerId: 'codex:personal', label: 'Home', name: 'Codex · Home' });
  });

  it("names the agent's own login and the account's variables for the client's login terminal", async () => {
    const { call } = daemon();
    await call('POST', '', { runner: 'claude-code', label: 'Work' });
    const res = await call('POST', '/claude-code:work/login');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      runner: 'claude-code:work',
      label: 'Claude Code · Work',
      argv: ['claude', 'auth', 'login'],
      env: { CLAUDE_CONFIG_DIR: join(home, '.ordewell', 'accounts', 'claude-code', 'work') },
    } satisfies AccountLoginResponse);
  });

  it('names the sign-in by hand for an agent Ordewell runs no login for, and the login it refuses says it too', async () => {
    const { call } = daemon();
    const added = await (await call('POST', '', { runner: 'qwen-code', label: 'Work' })).json() as AccountChangeResponse;
    const folder = join(home, '.ordewell', 'accounts', 'qwen-code', 'work');
    expect(added.account.byHand).toBe(`With ${setTo('QWEN_HOME', folder)}, run qwen and sign in there.`);
    const pi = await (await call('POST', '', { runner: 'pi', label: 'Work' })).json() as AccountChangeResponse;
    expect(pi.account.byHand).toMatch(process.platform === 'win32' ? /^With PI_CODING_AGENT_DIR set to .*, run pi auth login <provider>/ : /^With PI_CODING_AGENT_DIR=.* set, run pi auth login <provider>/);
    expect(pi.accounts.find((account) => account.runnerId === 'qwen-code:work')?.byHand).toBe(added.account.byHand);

    const login = await call('POST', '/qwen-code:work/login');
    expect(login.status).toBe(400);
    expect(await login.json()).toMatchObject({ error: `Ordewell has no login to run for Qwen Code · Work. With ${setTo('QWEN_HOME', folder)}, run qwen and sign in there.` });
  });

  it('names no sign-in by hand for an agent whose login Ordewell runs', async () => {
    const { call } = daemon();
    const added = await (await call('POST', '', { runner: 'kimi-code', label: 'Work' })).json() as AccountChangeResponse;
    expect(added.account).not.toHaveProperty('byHand');
  });

  it('removes an account, switching its runner off and keeping its folder', async () => {
    const { call } = daemon();
    await call('POST', '', { runner: 'claude-code', label: 'Work' });
    const res = await call('DELETE', '/claude-code:work');
    expect(res.status).toBe(200);
    const body = await res.json() as AccountChangeResponse;
    expect(body.account).toMatchObject({ runnerId: 'claude-code:work', enabled: false });
    expect(body.accounts).toEqual([]);
    expect(existsSync(join(home, '.ordewell', 'accounts', 'claude-code', 'work'))).toBe(true);

    const again = await call('DELETE', '/claude-code:work');
    expect(again.status).toBe(404);
    expect(await again.json()).toMatchObject({ code: 'account_not_found' });
  });

  it('refuses an agent without accounts, a malformed body, and a clash', async () => {
    const { call } = daemon();
    expect((await call('POST', '', { runner: 'opencode', label: 'Work' })).status).toBe(400);
    expect((await call('POST', '', { runner: 'codex' })).status).toBe(400);
    await call('POST', '', { runner: 'codex', label: 'Work', id: 'work' });
    const clash = await call('POST', '', { runner: 'codex', label: 'Other', id: 'work' });
    expect(clash.status).toBe(409);
    expect((await call('POST', '/codex:gone/login')).status).toBe(404);
  });

  it("forgets a removed account's catalog, so the id added again lists what its new sign-in offers", async () => {
    const tokens: string[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const token = (init.headers as Record<string, string>).Authorization.replace('Bearer ', '');
      tokens.push(token);
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'claude-opus-4-8', display_name: `Opus for ${token}` }] }) } as unknown as Response;
    }) as unknown as typeof fetch;
    const resolver = new ModelResolver(new RunnerRegistry(), new WebConfig(), { fetchImpl, execImpl: async () => ({ stdout: '' }), env: async () => ({}) });
    const { call } = daemon(resolver);
    const signedIn = (folder: string, token: string) => {
      mkdirSync(join(home, folder));
      writeFileSync(join(home, folder, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: token } }));
    };
    const offered = async () => (await resolver.modelsForRunners(['claude-code:work']))['claude-code:work']?.[0]?.modelLabel;

    signedIn('first', 'first-token');
    expect((await call('POST', '', { runner: 'claude-code', label: 'Work', home: '~/first' })).status).toBe(200);
    expect(await offered()).toBe('Opus for first-token');

    expect((await call('DELETE', '/claude-code:work')).status).toBe(200);
    signedIn('second', 'second-token');
    expect((await call('POST', '', { runner: 'claude-code', label: 'Work', home: '~/second' })).status).toBe(200);
    expect(await offered()).toBe('Opus for second-token');
    expect(tokens).toEqual(['first-token', 'second-token']);
  });
});
