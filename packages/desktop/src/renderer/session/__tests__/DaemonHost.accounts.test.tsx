import { act, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_SETTINGS_DEFAULTS } from '@ordewell/core';
import { DaemonHost } from '../DaemonHost';
import { fakeDaemon, ok, surfacePlan } from './fakeDaemon';

/*
 * Runner accounts (ADR-0082) reach the chat's pickers: an account added
 * anywhere (another window, the CLI) arrives as `accounts_changed` on the
 * session socket, and the window reads its runners again, the account's
 * planner and runner labelled as its agent's with the account's name.
 */
const WORKSPACE = '/work/acme';
const MODELS = ok({ models: [], modelsByRunner: {}, modesByRunner: {}, orchestratorModel: '', providers: [], orchestratorModels: [], providerErrors: {} });
const SETTINGS = ok({ orchestratorModel: '', aiProvider: 'claude-code', plannerThinkingEffort: '', autonomousMode: false, maxParallel: 3, modelAllowlist: {}, run: { ...RUN_SETTINGS_DEFAULTS } });
const CLAUDE = { id: 'claude-code', name: 'Claude Code', enabled: true, plans: true, auth: { state: 'signed-in' } };
const CODEX = { id: 'codex', name: 'Codex', enabled: true, plans: true, auth: { state: 'signed-in' } };
const WORK = {
  id: 'claude-code:work', name: 'Claude Code · Work', enabled: true, plans: true, auth: { state: 'signed-out' },
  account: { runner: 'claude-code', id: 'work', runnerId: 'claude-code:work', label: 'Work' },
};

let hosts: DaemonHost[] = [];
afterEach(() => { for (const host of hosts) host.dispose(); hosts = []; });

describe('runner accounts in the chat', () => {
  it('reads the runners again on accounts_changed, offering the account right after its agent', async () => {
    let runners: unknown[] = [CLAUDE, CODEX];
    const daemon = fakeDaemon({
      'runners.list': () => ok({ runners, orchestratorModel: '' }),
      'models.list': MODELS,
      'settings.get': SETTINGS,
      'sessions.load': () => ok({ ok: true, plan: surfacePlan([]), goal: 'Ship it' }),
    });
    const host = new DaemonHost(WORKSPACE, async () => null, {});
    hosts.push(host);
    const catalog = vi.fn();
    host.onCatalogChange(catalog);
    await act(() => host.open('s1'));
    await act(async () => { daemon.push('s1', { type: 'connected', sessionId: 's1' }); });
    await act(() => host.handle({ type: 'ready' }));
    await waitFor(() => expect(host.getSnapshot().state.planner.backends.length).toBeGreaterThan(0));
    const before = daemon.calls('runners.list').length;

    runners = [CLAUDE, WORK, CODEX];
    await act(async () => {
      daemon.push('s1', { type: 'accounts_changed', accounts: [WORK.account] });
    });

    await waitFor(() => expect(host.getSnapshot().state.planner.backends.map((b) => b.label).slice(0, 3)).toEqual(['Claude Code', 'Claude Code · Work', 'Codex']));
    expect(daemon.calls('runners.list').length).toBeGreaterThan(before);
    expect(catalog).toHaveBeenCalled();
    expect(host.getSnapshot().state.runnerList.map((r) => r.displayName)).toContain('Claude Code · Work');
  });
});
