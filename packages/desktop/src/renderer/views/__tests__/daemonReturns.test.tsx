import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_SETTINGS_DEFAULTS } from '@ordewell/core';
import type { DaemonCallResult, DaemonStatus } from '../../../shared/bridge';
import type { RouteId } from '../../../shared/routes';
import type { ViewScope } from '../../frame/api';
import { registerFrameCommands } from '../../frame/commands';
import { Frame } from '../../frame/Frame';
import { FrameProvider, FrameStore } from '../../frame/store';
import { daemonHost, resetDaemonHosts } from '../../session/DaemonHost';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from '../../session/__tests__/fakeDaemon';
import { diffEditors, editors } from '../../test/monacoMock';
import { HANDOFF, runTask, runView, worktree } from '../changes/__tests__/fixtures';
import { checkoutDiffTabId } from '../checkout/checkoutTabs';
import { commitDiffTabId, commitTabId, commitsTabId } from '../git/gitModel';
import { registerViews } from '../index';

// Monaco needs a browser's layout and Vite's workers; a test gives it a string and two callbacks.
vi.mock('../../monaco', async () => (await import('../../test/monacoMock')).fakeMonacoModule());

/**
 * A view that asked while the daemon was away shows why, and fills in by
 * itself once the daemon is back, with no click (main holds what is asked
 * while it is only starting: main/daemon/__tests__/heldReads.test.ts).
 */
const WORKSPACE = '/work/acme';
const AWAY: DaemonCallResult = { ok: false, error: 'The daemon is not running.' };
const FAILED: DaemonStatus = { state: 'failed', port: 3700, message: 'It exited.', logPath: '/log' };
const CONNECTED: DaemonStatus = { state: 'connected', port: 3700, owned: true, daemon: { version: '0.18.6', contract: 1 } };
const SHA = 'a'.repeat(40);
const COMMIT = { sha: SHA, parents: [], refs: ['main'], subject: 'Wire SSO', author: 'Ada', email: 'a@x', date: '2025-01-01T00:00:00Z' };
const PATCH = ['diff --git a/src/sso.ts b/src/sso.ts', '--- a/src/sso.ts', '+++ b/src/sso.ts', '@@ -1,3 +1,3 @@', ' export function login() {', '-  return null;', '+  return okta();', ' }', ''].join('\n');
const TASK = runTask({ id: 't3', order: 3, title: 'Wire SSO', status: 'in_progress', isolation: worktree('active') });
const BRANCH = { name: 'main', sha: SHA, upstream: null, ahead: 0, behind: 0, current: true };

const ANSWERS: Partial<Record<RouteId, DaemonCallResult>> = {
  'sessions.list': ok([]),
  'sessions.load': ok({ ok: true, plan: surfacePlan([surfaceTask({ id: 't3', order: 3, title: 'Wire SSO', status: 'in_progress' })], 'running'), goal: 'Ship SSO' }),
  'files.tree': ok({ dir: '', entries: [{ name: 'README.md', path: 'README.md', kind: 'file', ignored: false }] }),
  'files.find': ok({ matches: [{ path: 'src/sso.ts' }], truncated: false }),
  'files.content': ok({ kind: 'text', text: 'export function login() {\n  return okta();\n}\n', hash: 'h1', size: 45 }),
  'git.repos': ok({ repos: [{ repo: '.', branch: 'main', detached: false, head: SHA, upstream: null, ahead: 0, behind: 0 }] }),
  'git.branches': ok({ repo: '.', current: 'main', detached: false, local: [BRANCH], ordewell: [], remote: [], stashes: [], worktrees: [] }),
  'git.log': ok({ repo: '.', ref: 'HEAD', commits: [COMMIT], cursor: null }),
  'git.show': ok({ commit: { ...COMMIT, body: 'Why it changed.' }, files: [{ path: 'src/sso.ts', status: 'M', added: 1, removed: 1 }], patch: PATCH }),
  'git.diff': ok({ files: [{ path: 'src/sso.ts', status: 'M', added: 1, removed: 1 }], patch: PATCH }),
  'plans.taskDiff': ok({ available: true, text: `[repo .] src/sso.ts: +1 -1\n${PATCH}` }),
  'settings.get': ok({ aiProvider: 'claude-code', orchestratorModel: 'claude-sonnet', plannerThinkingEffort: '', autonomousMode: false, maxParallel: 3, modelAllowlist: {}, run: RUN_SETTINGS_DEFAULTS }),
  'runners.list': ok({ runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true, auth: { state: 'signed-in' } }] }),
  'models.list': ok({ models: [], modelsByRunner: {}, modesByRunner: {}, providers: [], orchestratorModels: [] }),
  'accounts.list': ok({ accounts: [] }),
};

let store: FrameStore;
let offs: Array<() => void> = [];
let away: boolean;
let daemon: ReturnType<typeof fakeDaemon>;
beforeEach(async () => {
  offs = [];
  away = false;
  editors.length = 0;
  diffEditors.length = 0;
  daemon = fakeDaemon(Object.fromEntries(Object.entries(ANSWERS).map(([route, answer]) => [route, () => (away ? AWAY : answer)])));
  await act(() => daemonHost(WORKSPACE).open('s1'));
  await act(async () => {
    daemon.push('s1', { type: 'connected', sessionId: 's1' }, { type: 'run_snapshot', sessionId: 's1', view: runView([TASK], HANDOFF), stream: 'd1', seq: 0 });
  });
  store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
  offs.push(registerFrameCommands(store), registerViews(store.api));
  render(<FrameProvider value={store}><Frame daemon={CONNECTED} /></FrameProvider>);
});
afterEach(() => {
  for (const off of offs) off();
  resetDaemonHosts();
  vi.restoreAllMocks();
});

const tab = (kind: string, id: string, scope?: ViewScope) => (): void => {
  store.api.openTab({ kind, id, title: id, ...(scope ? { scope } : {}) } as Parameters<typeof store.api.openTab>[0]);
};
const activity = (id: 'explorer' | 'changes' | 'git') => (): void => store.api.showActivity(id);

describe('a view that asked while the daemon was away', () => {
  it.each<[string, () => void, () => unknown]>([
    ['the Explorer', activity('explorer'), () => screen.getByRole('treeitem', { name: 'README.md' })],
    ['a file', tab('file', 'src/sso.ts'), () => expect(editors).not.toHaveLength(0)],
    ['a file\'s preview', tab('file', 'README.md'), () => screen.getByText(/return okta/)],
    ['the run\'s changes', activity('changes'), () => expect(screen.getAllByRole('button', { name: /sso\.ts/ })).not.toHaveLength(0)],
    ['a task\'s diff', tab('diff', 'src/sso.ts', { kind: 'task', sessionId: 's1', taskId: 't3' }), () => expect(diffEditors).toHaveLength(1)],
    ['a checkout diff', tab('diff', checkoutDiffTabId('.', 'src/sso.ts', 'staged'), { kind: 'checkout' }), () => expect(diffEditors).toHaveLength(1)],
    ['the commit graph', tab('commits', commitsTabId('.')), () => screen.getByRole('button', { name: /^Commit aaaaaaa/ })],
    ['a commit', tab('commit', commitTabId('.', SHA)), () => screen.getByText('Why it changed.')],
    ['Settings', tab('settings', 'settings'), () => screen.getByRole('heading', { name: 'Run' })],
    ['a commit\'s diff', tab('commit-diff', commitDiffTabId('.', SHA, 'src/sso.ts')), () => expect(diffEditors).toHaveLength(1)],
  ])('%s fills in once the daemon is back', async (_view, open, filledIn) => {
    await act(async () => { daemon.setStatus(FAILED); away = true; open(); });
    await waitFor(() => expect(screen.getAllByText(/The daemon is not running\./)).not.toHaveLength(0));

    away = false;
    await act(async () => { daemon.setStatus(CONNECTED); });
    await waitFor(() => { filledIn(); });
    expect(screen.queryByText(/The daemon is not running\./)).not.toBeInTheDocument();
  });

  it('a file search runs again', async () => {
    await act(async () => { activity('explorer')(); });
    await screen.findByRole('treeitem', { name: 'README.md' });
    away = true;
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search file names' }), { target: { value: 'sso' } });
    await screen.findByText('The search could not run');
    away = false;
    await act(async () => { daemon.setStatus(FAILED); daemon.setStatus(CONNECTED); });
    expect(await screen.findByRole('list', { name: 'Search results' })).toHaveTextContent('sso.ts');
  });

  it('a task\'s log is read again once a restarted daemon answers its session\'s socket', async () => {
    let gone = true;
    daemon.answers['sessions.taskLog'] = () => (gone ? AWAY : ok({ attempts: [1] }));
    daemon.answers['sessions.taskLogAttempt'] = ok({ events: [{ type: 'text', text: 'Reading the files' }] });
    const seen: string[] = [];
    const log = daemonHost(WORKSPACE).taskLog('t3');
    offs.push(log.subscribe((message) => { seen.push(JSON.stringify(message)); }));
    log.post({ type: 'ready' });
    await waitFor(() => expect(seen.join()).toContain('The daemon is not running.'));
    gone = false;
    // It does not hold the session until something loads it, so no run snapshot follows.
    await act(async () => { daemon.push('s1', { type: 'connected', sessionId: 's1' }); });
    await waitFor(() => expect(seen.join()).toContain('Reading the files'));
  });

  it('is asked once for each return, not at each heartbeat', async () => {
    await act(async () => { daemon.setStatus(FAILED); away = true; activity('explorer')(); });
    await screen.findByText('The files could not be read');
    // The daemon is back and still cannot read the files.
    const before = daemon.calls('files.tree').length;
    await act(async () => { for (let beat = 0; beat < 4; beat++) daemon.setStatus(CONNECTED); });
    await screen.findByText('The files could not be read');
    expect(daemon.calls('files.tree')).toHaveLength(before + 1);
  });

  it('is not asked again at the first heartbeat of a daemon that never left', async () => {
    away = true;
    await act(async () => { activity('explorer')(); });
    await screen.findByText('The files could not be read');
    const before = daemon.calls('files.tree').length;
    await act(async () => { daemon.setStatus(CONNECTED); });
    expect(daemon.calls('files.tree')).toHaveLength(before);
  });
});
