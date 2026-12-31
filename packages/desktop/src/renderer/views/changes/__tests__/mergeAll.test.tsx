import { act, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MergePreflightResponse } from '@ordewell/core';
import type { WindowConfirmation } from '../../../session/ConfirmDialog';
import { Sidebar } from '../../../frame/Sidebar';
import { FrameProvider, FrameStore } from '../../../frame/store';
import { DaemonHost, daemonHost, resetDaemonHosts } from '../../../session/DaemonHost';
import { fakeDaemon, ok, surfacePlan } from '../../../session/__tests__/fakeDaemon';
import { register } from '../ChangesSidebar';
import { FOCUS_COMMIT_COMMAND, mergeAll, stashAndMerge } from '../mergeAll';
import type { PreflightChoice } from '../preflight';
import { HANDOFF, runTask, runView, worktree } from './fixtures';

const WORKSPACE = '/work/acme';
const SHA = '9c1e5b7d2a4f60318e5d7c9b1a2f3e4d5c6b7a80';

const CLEAN: MergePreflightResponse = { runId: 'r1', stashMessage: 'ordewell: before merging r1', repos: [{ repo: '.', branch: 'main', overlap: [], otherDirty: false }] };
const OVERLAP: MergePreflightResponse = { ...CLEAN, repos: [{ repo: '.', branch: 'main', overlap: ['src/login.tsx'], otherDirty: true }] };

let hosts: DaemonHost[] = [];
afterEach(() => { for (const host of hosts) host.dispose(); hosts = []; resetDaemonHosts(); vi.restoreAllMocks(); });

async function setup(preflight: MergePreflightResponse | null, choice: PreflightChoice | null, extra: Parameters<typeof fakeDaemon>[0] = {}, hostAsk: ConstructorParameters<typeof DaemonHost>[1] = async () => null, tasks = [runTask({ id: 't1', order: 1, title: 'Add the login button', status: 'completed', isolation: worktree('integrated') })]) {
  const daemon = fakeDaemon({
    'sessions.load': ok({ ok: true, plan: surfacePlan([]), goal: 'Ship SSO' }),
    'plans.mergePreflight': preflight ? ok(preflight) : { ok: false, status: 409, error: 'The run has nothing to merge.' },
    'git.stash': (_params, body) => ok({ repo: { repo: '.', branch: 'main' }, stash: { sha: SHA, message: (body as { message: string }).message } }),
    'git.stashPop': ok({ repo: { repo: '.', branch: 'main' } }),
    ...extra,
  });
  const host = new DaemonHost(WORKSPACE, hostAsk);
  hosts.push(host);
  await act(() => host.open('s1'));
  await act(async () => {
    daemon.push('s1', { type: 'connected', sessionId: 's1' }, { type: 'run_snapshot', sessionId: 's1', view: runView(tasks, HANDOFF), stream: 'd1', seq: 0 });
  });
  const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
  const asked: Array<{ request: WindowConfirmation<PreflightChoice>; body: JSX.Element }> = [];
  const ask = async (request: WindowConfirmation<PreflightChoice>, body: JSX.Element) => { asked.push({ request, body }); return choice; };
  const run = () => act(() => mergeAll(store.api, host, ask));
  return { daemon, host, store, asked, run };
}

function banner(store: FrameStore, id: string) {
  return store.getSnapshot().banners.find((b) => b.id === id);
}

describe('Merge all', () => {
  it('asks the preflight first, and on Cancel moves nothing', async () => {
    const { daemon, asked, run } = await setup(OVERLAP, null);
    await run();
    expect(daemon.calls('plans.mergePreflight')).toEqual([[{ sessionId: 's1', workspace: WORKSPACE }, undefined]]);
    expect(asked).toHaveLength(1);
    expect(daemon.calls('git.stash')).toEqual([]);
    expect(daemon.calls('plans.isolationMerge')).toEqual([]);
  });

  it('merges straight away when nothing of the person\'s is in the way, saying where it lands', async () => {
    const { daemon, asked, run } = await setup(CLEAN, 'merge');
    await run();
    expect(asked[0]!.request.choices.map((c) => c.id)).toEqual(['merge']);
    render(asked[0]!.body);
    expect(screen.getByRole('list', { name: 'Where it lands' })).toHaveTextContent('Lands on main in the workspace');
    expect(daemon.calls('plans.isolationMerge')).toEqual([[{ sessionId: 's1' }, {}]]);
  });

  it('is at the foot of the sidebar, where no row of the lists can be under it', async () => {
    const { daemon, store } = await setup(CLEAN, null);
    register(store.api);
    await act(() => daemonHost(WORKSPACE).open('s1'));
    await act(async () => { daemon.push('s1', { type: 'connected', sessionId: 's1' }, { type: 'run_snapshot', sessionId: 's1', view: runView([], HANDOFF), stream: 'd1', seq: 0 }); });
    act(() => store.api.showActivity('changes'));
    render(<FrameProvider value={store}><Sidebar /></FrameProvider>);
    const button = screen.getByRole('button', { name: 'Merge all' });
    expect(button.closest('.frame-sidebar')).not.toBeNull();
    expect(button.closest('.frame-sidebar-body')).toBeNull();
    expect(screen.getByRole('searchbox', { name: 'Filter changed files' }).closest('.frame-sidebar-body')).not.toBeNull();
  });

  it('asks once for a double click, and merges once', async () => {
    const { daemon, host, store } = await setup(CLEAN, null);
    let answer: (choice: PreflightChoice | null) => void = () => undefined;
    const ask = vi.fn(() => new Promise<PreflightChoice | null>((resolve) => { answer = resolve; }));
    let both: Promise<unknown> = Promise.resolve();
    await act(async () => { both = Promise.all([mergeAll(store.api, host, ask), mergeAll(store.api, host, ask)]); });
    expect(ask).toHaveBeenCalledTimes(1);
    await act(async () => { answer('merge'); await both; });
    expect(daemon.calls('plans.isolationMerge')).toHaveLength(1);

    // The next press asks again.
    await act(async () => { void mergeAll(store.api, host, ask); });
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('says which branch is checked out where the merge would be refused, and does not call it clean', async () => {
    const { asked, run } = await setup({ ...CLEAN, repos: [{ repo: 'api', branch: 'main', overlap: [], otherDirty: false, checkedOut: 'other' }, { repo: 'web', branch: 'trunk', overlap: [], otherDirty: false, checkedOut: null }, { repo: 'docs', branch: 'main', overlap: [], otherDirty: false }] }, null);
    await run();
    render(asked[0]!.body);
    const [api, web, docs] = [...screen.getByRole('list', { name: 'Where it lands' }).children];
    expect(api).toHaveTextContent('Your checkout is on other now. Check out main first: until then nothing is merged.');
    expect(api).not.toHaveTextContent('clean');
    expect(web).toHaveTextContent('on no branch (a detached HEAD) now. Check out trunk first');
    expect(docs).toHaveTextContent('clean');
  });

  describe('the line Ordewell ends its commits with (ADR-0030)', () => {
    const LINE = 'This commit will end with Planned-with: Ordewell. `ordewell trailer off` removes it.';
    const owes = { 'settings.trailerNote': ok({ line: LINE }) };

    it('is named in the confirmation of the first merge that would write it', async () => {
      const { asked, run } = await setup(CLEAN, null, owes);
      await run();
      expect(asked[0]!.request.detail).toContain(LINE);
    });

    it('is not claimed where the dialog offers no merge, or none is shown', async () => {
      const deploy = runTask({ id: 't3', order: 3, title: 'Deploy', status: 'in_progress', ops: true });
      const { daemon, asked, run } = await setup(OVERLAP, null, owes, async () => null, [deploy]);
      await run();
      expect(asked[0]!.request.choices.map((c) => c.id)).toEqual(['commit']);
      expect(daemon.calls('settings.trailerNote')).toEqual([]);

      const other = await setup(OVERLAP, null, owes);
      await act(() => stashAndMerge(other.store.api, other.host));
      expect(other.daemon.calls('settings.trailerNote')).toEqual([]);
    });

    it('is left out by a daemon that does not know it, and the merge is asked for all the same', async () => {
      const { asked, run } = await setup(CLEAN, null, { 'settings.trailerNote': { ok: false, status: 404, error: 'Not Found', data: '404 Not Found' } });
      await run();
      expect(asked).toHaveLength(1);
    });
  });

  it('labels an overlapping file agents load when they start, and no other', async () => {
    const { asked, run } = await setup({ ...CLEAN, repos: [{ repo: '.', branch: 'main', overlap: ['.claude/settings.json', 'src/login.tsx'], otherDirty: false }] }, null);
    await run();
    render(asked[0]!.body);
    const [settings, login] = within(screen.getByRole('list', { name: 'Your uncommitted files in the workspace the run also changed' })).getAllByRole('listitem');
    expect(settings).toHaveTextContent('.claude/settings.json');
    expect(within(settings!).getByText('agent settings').closest('[title]')).toHaveAttribute('title', 'Agents load this file when they start. Review it before you merge.');
    expect(login).toHaveTextContent('src/login.tsx');
    expect(within(login!).queryByText('agent settings')).not.toBeInTheDocument();
  });

  it('stashes only the overlapping files, merges, then gives them back by the stash it made', async () => {
    const { daemon, store, asked, run } = await setup(OVERLAP, 'stash');
    await run();
    expect(asked[0]!.request.choices.map((c) => c.id)).toEqual(['stash', 'commit']);
    render(asked[0]!.body);
    expect(screen.getByRole('list', { name: 'Your uncommitted files in the workspace the run also changed' })).toHaveTextContent('src/login.tsx');

    expect(daemon.calls('git.stash')).toEqual([[{}, { workspace: WORKSPACE, repo: '.', paths: ['src/login.tsx'], message: 'ordewell: before merging r1' }]]);
    expect(daemon.calls('plans.isolationMerge')).toEqual([[{ sessionId: 's1' }, {}]]);
    const restore = banner(store, 'changes.restoreStash');
    expect(restore?.title).toBe('The run merged. Your uncommitted changes are stashed.');

    await act(async () => { await restore!.actions![0]!.run(); });
    expect(daemon.calls('git.stashPop')).toEqual([[{}, { workspace: WORKSPACE, repo: '.', stash: SHA }]]);
    expect(banner(store, 'changes.restoreStash')).toBeUndefined();
  });

  it.each([
    ['Nothing was brought back. Your stashed edits are safe: they are kept in stash@{0} (' + SHA.slice(0, 12) + ').', ''],
    ['The connection was lost.', ` Your changes are kept in stash ${SHA.slice(0, 12)}.`],
  ])('names the stash once when it cannot be restored (%s)', async (error, added) => {
    const { store, run } = await setup(OVERLAP, 'stash', { 'git.stashPop': { ok: false, status: 409, error } });
    await run();
    await act(async () => { await banner(store, 'changes.restoreStash')!.actions![0]!.run(); });
    expect(banner(store, 'changes.restoreStash')?.body).toBe(`${error}${added}`);
  });

  it('stops before the merge when the stash fails, and says so', async () => {
    const { daemon, store, run } = await setup(OVERLAP, 'stash', { 'git.stash': { ok: false, status: 500, error: 'index.lock exists' } });
    await run();
    expect(daemon.calls('plans.isolationMerge')).toEqual([]);
    expect(banner(store, 'changes.mergeAll')?.title).toBe('Merge all stopped: your changes could not be stashed');
  });

  it.each([['merge', CLEAN], ['stash', OVERLAP]] as const)('merges and stashes nothing when another session came on screen before the answer (%s)', async (choice, preflight) => {
    const { daemon, host, store } = await setup(preflight, choice);
    await act(() => mergeAll(store.api, host, async () => { await host.open('s2'); return choice; }));
    expect(host.sessionId).toBe('s2');
    expect(daemon.calls('git.stash')).toEqual([]);
    expect(daemon.calls('plans.isolationMerge')).toEqual([]);
    expect(store.getSnapshot().banners).toEqual([]);
  });

  it('asks nothing when another session came on screen while the checkout was read', async () => {
    let leave = async (): Promise<void> => undefined;
    const { daemon, host, asked, run } = await setup(null, 'merge', { 'plans.mergePreflight': async () => { await leave(); return ok(CLEAN); } });
    leave = () => host.open('s2');
    await run();
    expect(asked).toEqual([]);
    expect(daemon.calls('plans.isolationMerge')).toEqual([]);
  });

  it('offers the stash back, and merges nothing, when another session came on screen while it was made', async () => {
    let leave = async (): Promise<void> => undefined;
    const { daemon, host, store, run } = await setup(OVERLAP, 'stash', {
      'git.stash': async () => { await leave(); return ok({ repo: { repo: '.', branch: 'main' }, stash: { sha: SHA, message: 'm' } }); },
    });
    leave = () => host.open('s2');
    await run();
    expect(daemon.calls('plans.isolationMerge')).toEqual([]);
    expect(banner(store, 'changes.restoreStash')?.title).toBe('The run did not merge. Your uncommitted changes are stashed.');
  });

  it('hands Commit first over to the checkout\'s commit box with the overlapping files staged', async () => {
    const { daemon, store, run } = await setup(OVERLAP, 'commit', { 'git.stage': ok({ repo: { repo: '.', branch: 'main' } }) });
    const runCommand = vi.spyOn(store.api, 'runCommand');
    const showActivity = vi.spyOn(store.api, 'showActivity');
    await run();
    expect(daemon.calls('git.stage')).toEqual([[{}, { workspace: WORKSPACE, repo: '.', paths: ['src/login.tsx'] }]]);
    expect(showActivity).toHaveBeenCalledWith('changes');
    expect(runCommand).toHaveBeenCalledWith(FOCUS_COMMIT_COMMAND);
    expect(daemon.calls('plans.isolationMerge')).toEqual([]);
  });

  it('still opens the commit box when staging fails, and says what is not staged', async () => {
    const { daemon, store, run } = await setup(OVERLAP, 'commit', { 'git.stage': { ok: false, status: 500, error: 'index.lock exists' } });
    const runCommand = vi.spyOn(store.api, 'runCommand');
    await run();
    expect(runCommand).toHaveBeenCalledWith(FOCUS_COMMIT_COMMAND);
    expect(banner(store, 'changes.mergeAll')?.title).toBe('Your overlapping files could not be staged');
    // The workspace's own repository needs no name, as in the restore notice.
    expect(banner(store, 'changes.mergeAll')?.body).toBe('Index.lock exists');
    expect(daemon.calls('plans.isolationMerge')).toEqual([]);
  });

  it.each<[string, Parameters<typeof setup>, 'run' | 'stashAndMerge']>([
    ['Your overlapping files could not be staged', [OVERLAP, 'commit', { 'git.stage': { ok: false, status: 500, error: 'index.lock exists' } }], 'run'],
    ['Merge all could not check your checkout', [null, 'merge'], 'run'],
    ['Merge all stopped: your changes could not be stashed', [OVERLAP, 'stash', { 'git.stash': { ok: false, status: 500, error: 'index.lock exists' } }], 'run'],
    ['Stash and merge is not offered now', [OVERLAP, null, {}, async () => null, [runTask({ id: 't3', order: 3, title: 'Deploy', status: 'in_progress', ops: true })]], 'stashAndMerge'],
  ])('lets "%s" be dismissed', async (title, args, by) => {
    const { store, host, run } = await setup(...args);
    if (by === 'run') await run();
    else await act(() => stashAndMerge(store.api, host));
    const said = banner(store, 'changes.mergeAll')!;
    expect(said.title).toBe(title);
    expect(said.actions?.map((action) => action.label)).toEqual(['Dismiss']);
    await act(async () => { await said.actions![0]!.run(); });
    expect(banner(store, 'changes.mergeAll')).toBeUndefined();
  });

  it('asks again beside a running ops task, in a dialog, and sends each yes it was given (ADR-0020)', async () => {
    const held = (code: string, error: string) => ({ ok: false, status: 409, error, data: { ok: false, error, code } }) as const;
    const answers = [held('merge_past_check', 'This merges work no check has passed: #2 "Check" has not.'), held('merge_beside_ops', 'Ops task #3 "Deploy" is running in your checkout.'), ok({ ok: true })];
    const questions: string[] = [];
    const { daemon, run } = await setup(CLEAN, 'merge', { 'plans.isolationMerge': () => answers.shift()! }, async (request) => { questions.push(request.message); return request.choices[0]!.id; });
    await run();
    expect(questions).toEqual([
      'This merges work no check has passed: #2 "Check" has not. Merge main anyway?',
      'Ops task #3 "Deploy" is running in your checkout. Merge main anyway?',
    ]);
    expect(daemon.calls('plans.isolationMerge').map(([, body]) => body)).toEqual([{}, { pastChecks: true }, { pastChecks: true, besideOps: true }]);
  });

  it('merges nothing beside a running ops task when the person says no', async () => {
    const held = { ok: false, status: 409, error: 'Ops task #3 "Deploy" is running in your checkout.', data: { ok: false, error: 'Ops task #3 "Deploy" is running in your checkout.', code: 'merge_beside_ops' } } as const;
    const { daemon, run } = await setup(CLEAN, 'merge', { 'plans.isolationMerge': held }, async () => null);
    await run();
    expect(daemon.calls('plans.isolationMerge').map(([, body]) => body)).toEqual([{}]);
  });

  it('offers no Stash while an ops task runs in the checkout', async () => {
    const deploy = runTask({ id: 't3', order: 3, title: 'Deploy', status: 'in_progress', ops: true });
    const { asked, run } = await setup(OVERLAP, null, {}, async () => null, [runTask({ id: 't1', order: 1, title: 'Add the login button', status: 'completed', isolation: worktree('integrated') }), deploy]);
    await run();
    expect(asked[0]!.request.choices.map((c) => c.id)).toEqual(['commit']);
    expect(asked[0]!.request.detail).toMatch(/ops task #3 "Deploy" is running/);
  });

  it('shows a preflight it could not run, and merges nothing', async () => {
    const { daemon, store, asked, run } = await setup(null, 'merge');
    await run();
    expect(asked).toEqual([]);
    expect(banner(store, 'changes.mergeAll')?.title).toBe('Merge all could not check your checkout');
    expect(daemon.calls('plans.isolationMerge')).toEqual([]);
  });
});

describe('Stash and merge, where a merge is held by the checkout', () => {
  it('runs Merge all\'s preflight and its Stash without asking again, merges, then offers Restore my changes', async () => {
    const { daemon, store, asked, host } = await setup(OVERLAP, null);
    await act(() => stashAndMerge(store.api, host));
    expect(asked).toEqual([]);
    expect(daemon.calls('plans.mergePreflight')).toHaveLength(1);
    expect(daemon.calls('git.stash')).toEqual([[{}, { workspace: WORKSPACE, repo: '.', paths: ['src/login.tsx'], message: 'ordewell: before merging r1' }]]);
    expect(daemon.calls('plans.isolationMerge')).toEqual([[{ sessionId: 's1' }, {}]]);
    const restore = banner(store, 'changes.restoreStash');
    expect(restore?.title).toBe('The run merged. Your uncommitted changes are stashed.');
    await act(async () => { await restore!.actions![0]!.run(); });
    expect(daemon.calls('git.stashPop')).toEqual([[{}, { workspace: WORKSPACE, repo: '.', stash: SHA }]]);
  });

  it('sets aside the files in each repository the preflight names, as Merge all does', async () => {
    const several: MergePreflightResponse = { ...CLEAN, repos: [{ repo: '.', branch: 'main', overlap: [], otherDirty: true }, { repo: 'web', branch: 'main', overlap: ['app.ts'], otherDirty: false }] };
    const { daemon, store, host } = await setup(several, null);
    await act(() => stashAndMerge(store.api, host));
    expect(daemon.calls('git.stash')).toEqual([[{}, { workspace: WORKSPACE, repo: 'web', paths: ['app.ts'], message: 'ordewell: before merging r1' }]]);
    expect(daemon.calls('plans.isolationMerge')).toHaveLength(1);
  });

  it('merges without a stash once nothing of the person\'s is in the way any more', async () => {
    const { daemon, store, host } = await setup(CLEAN, null);
    await act(() => stashAndMerge(store.api, host));
    expect(daemon.calls('git.stash')).toEqual([]);
    expect(daemon.calls('plans.isolationMerge')).toEqual([[{ sessionId: 's1' }, {}]]);
    expect(banner(store, 'changes.restoreStash')).toBeUndefined();
  });

  it('moves nothing, and says why, when an ops task has started in the checkout since', async () => {
    const deploy = runTask({ id: 't3', order: 3, title: 'Deploy', status: 'in_progress', ops: true });
    const { daemon, store, host } = await setup(OVERLAP, null, {}, async () => null, [runTask({ id: 't1', order: 1, title: 'Add the login button', status: 'completed', isolation: worktree('integrated') }), deploy]);
    await act(() => stashAndMerge(store.api, host));
    expect(daemon.calls('git.stash')).toEqual([]);
    expect(daemon.calls('plans.isolationMerge')).toEqual([]);
    expect(banner(store, 'changes.mergeAll')?.body).toMatch(/ops task #3 "Deploy" is running/);
  });

  it('starts no second merge while one runs, from any button', async () => {
    const merges: Array<() => void> = [];
    const { daemon, store, host } = await setup(OVERLAP, null, {
      'plans.isolationMerge': () => new Promise((resolve) => { merges.push(() => resolve(ok({ ok: true }))); }),
    });
    let first!: Promise<void>;
    let second!: Promise<void>;
    await act(async () => { first = stashAndMerge(store.api, host); });
    await act(async () => { second = stashAndMerge(store.api, host); });
    expect(daemon.calls('plans.mergePreflight')).toHaveLength(1);
    expect(daemon.calls('git.stash')).toHaveLength(1);
    expect(daemon.calls('plans.isolationMerge')).toHaveLength(1);
    await act(async () => { for (const merged of merges) merged(); await Promise.all([first, second]); });
    expect(daemon.calls('plans.isolationMerge')).toHaveLength(1);
    expect(banner(store, 'changes.mergeAll')).toBeUndefined();
  });

  it('adds each Stash and merge\'s stash to the Restore my changes it offers, until the person restores them', async () => {
    const shas = ['1'.repeat(40), '2'.repeat(40), '3'.repeat(40)];
    let next = 0;
    const { daemon, store, host } = await setup(OVERLAP, null, {
      'git.stash': (_params, body) => ok({ repo: { repo: '.', branch: 'main' }, stash: { sha: shas[next++]!, message: (body as { message: string }).message } }),
    });
    await act(() => stashAndMerge(store.api, host));
    await act(() => stashAndMerge(store.api, host));

    const restore = store.getSnapshot().banners.filter((b) => b.id === 'changes.restoreStash');
    expect(restore).toHaveLength(1);
    expect(restore[0]!.body).toBe('Restore my changes gives back both stashes, the oldest first.');
    await act(async () => { await restore[0]!.actions![0]!.run(); });
    expect(daemon.calls('git.stashPop').map(([, body]) => (body as { stash: string }).stash)).toEqual([shas[0], shas[1]]);
    expect(banner(store, 'changes.restoreStash')).toBeUndefined();

    // Restored: the next offer gives back only its own.
    await act(() => stashAndMerge(store.api, host));
    expect(banner(store, 'changes.restoreStash')?.body).toBeUndefined();
    await act(async () => { await banner(store, 'changes.restoreStash')!.actions![0]!.run(); });
    expect(daemon.calls('git.stashPop').map(([, body]) => (body as { stash: string }).stash)).toEqual([shas[0], shas[1], shas[2]]);
  });
});

describe('the session\'s Merge all', () => {
  it('opens the Changes view, and sends every Merge all through the preflight once the view is registered', async () => {
    const daemon = fakeDaemon({ 'sessions.load': ok({ ok: true, plan: surfacePlan([]), goal: 'g' }), 'plans.mergePreflight': ok(CLEAN) });
    const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
    const showActivity = vi.spyOn(store.api, 'showActivity');
    const host = daemonHost(WORKSPACE);
    const off = register(store.api);

    await act(() => host.handle({ type: 'isolationAction', action: 'reviewDiff' }));
    expect(showActivity).toHaveBeenCalledWith('changes');

    // The window's own confirm is a dialog: the preflight reached is what this checks.
    void host.handle({ type: 'isolationAction', action: 'merge' });
    await vi.waitFor(() => expect(daemon.calls('plans.mergePreflight')).toHaveLength(1));
    expect(daemon.calls('plans.isolationMerge')).toEqual([]);

    off();
  });
});
