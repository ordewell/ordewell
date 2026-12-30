import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonHost } from '../../../session/DaemonHost';
import { fakeDaemon, ok, surfacePlan } from '../../../session/__tests__/fakeDaemon';
import { FrameProvider, FrameStore } from '../../../frame/store';
import { forgetSessionLists } from '../useSessionList';
import { Leftovers } from '../Leftovers';

// Monaco needs a browser; this view never opens a file.
vi.mock('../../../monaco', async () => (await import('../../../test/monacoMock')).fakeMonacoModule());

let hosts: DaemonHost[] = [];
afterEach(() => { for (const host of hosts) host.dispose(); hosts = []; forgetSessionLists(); });

const LEFT = {
  unmerged: [{ sessionId: 's0', goal: 'Ship the parser', runId: 'r0', tasks: ['Parse the config', 'Write the docs'], landed: [] as string[], checks: [] as string[] }],
  unreadable: [{ sessionId: 's9', runId: 'r9', path: '/work/acme/.ordewell/worktrees/r9/task-1' }],
};

async function open(answers: Parameters<typeof fakeDaemon>[0]) {
  const daemon = fakeDaemon({ 'sessions.load': () => ok({ ok: true, plan: surfacePlan([], 'draft'), goal: 'Now' }), 'sessions.list': ok([]), ...answers });
  const host = new DaemonHost('/work/acme');
  hosts.push(host);
  await act(() => host.open('s1'));
  render(<FrameProvider value={new FrameStore({ workspace: '/work/acme', platform: 'linux' })}><Leftovers host={host} /></FrameProvider>);
  return Object.assign(daemon, { host });
}

describe('Left over', () => {
  it('lists an earlier run whose work never landed, to open or discard, and a folder git cannot read, with Remove', async () => {
    await open({ 'workspaces.leftovers': () => ok(LEFT) });

    expect(await screen.findByText('Ship the parser')).toBeInTheDocument();
    expect(screen.getByText('2 tasks did not land: Parse the config, Write the docs.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Merge/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Ship the parser' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Discard Ship the parser' })).toBeInTheDocument();
    expect(screen.getByText('/work/acme/.ordewell/worktrees/r9/task-1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove /work/acme/.ordewell/worktrees/r9/task-1' })).toBeInTheDocument();
  });

  it('leaves work that waits to be merged to Needs you, and is not drawn with nothing else to say', async () => {
    const daemon = await open({
      'workspaces.leftovers': () => ok({ unmerged: [{ ...LEFT.unmerged[0], tasks: [], landed: ['Parse the config'] }], unreadable: [] }),
      'sessions.list': ok([{ id: 's0', goal: 'Ship the parser', status: 'completed', taskCount: 1, updatedAt: '2026-12-01T10:00:00.000Z', unmerged: true, needsYou: { count: 1 } }]),
    });
    await vi.waitFor(() => expect(daemon.calls('sessions.list').length).toBeGreaterThan(0));
    await act(async () => undefined);
    expect(screen.queryByText('Ship the parser')).not.toBeInTheDocument();
    expect(screen.queryByText('Left over')).not.toBeInTheDocument();
  });

  it('still lists it where the daemon is too old to say so in its session list', async () => {
    await open({ 'workspaces.leftovers': () => ok({ unmerged: [{ ...LEFT.unmerged[0], tasks: [], landed: ['Parse the config'] }], unreadable: [] }) });
    expect(await screen.findByText('1 task landed but not in your branch: Parse the config.')).toBeInTheDocument();
  });

  it('opens a run in its own session', async () => {
    const daemon = await open({ 'workspaces.leftovers': () => ok(LEFT) });
    { const button = await screen.findByRole('button', { name: 'Open Ship the parser' }); await act(async () => { fireEvent.click(button); }); }
    await vi.waitFor(() => expect(daemon.host.sessionId).toBe('s0'));
  });

  it('asks before it discards, and names the branch unlanded work was kept on', async () => {
    const daemon = await open({
      'workspaces.leftovers': () => ok(LEFT),
      'workspaces.leftoverDiscard': () => ok({ preserved: ['ordewell-preserved/r0/task-1'] }),
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Discard Ship the parser' }));
    expect(daemon.call).not.toHaveBeenCalledWith('workspaces.leftoverDiscard', expect.anything(), undefined);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm discard of Ship the parser' }));

    expect(await screen.findByText(/ordewell-preserved\/r0\/task-1/)).toBeInTheDocument();
    expect(daemon.call).toHaveBeenCalledWith('workspaces.leftoverDiscard', { sessionId: 's0', workspace: '/work/acme' }, undefined);
  });

  it('asks before it removes a folder, and sends its path', async () => {
    const daemon = await open({ 'workspaces.leftovers': () => ok(LEFT), 'workspaces.leftoverRemove': () => ok({ ok: true }) });

    fireEvent.click(await screen.findByRole('button', { name: 'Remove /work/acme/.ordewell/worktrees/r9/task-1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm removal of /work/acme/.ordewell/worktrees/r9/task-1' }));

    await vi.waitFor(() => expect(daemon.call).toHaveBeenCalledWith('workspaces.leftoverRemove', { workspace: '/work/acme' }, { path: '/work/acme/.ordewell/worktrees/r9/task-1' }));
  });

  it('says what the daemon\'s sweep freed, and reads the list again when it says so', async () => {
    let left: typeof LEFT = { unmerged: [], unreadable: [] };
    const daemon = await open({ 'workspaces.leftovers': () => ok(left) });
    await vi.waitFor(() => expect(daemon.calls('workspaces.leftovers').length).toBeGreaterThan(0));
    expect(screen.queryByText('Left over')).not.toBeInTheDocument();

    left = LEFT;
    await act(async () => {
      daemon.push('s1', { type: 'connected', sessionId: 's1' }, { type: 'leftovers_swept', workspace: '/work/acme', freed: { bytes: 3 * 1024 * 1024, runs: 2 }, unmerged: 1, unreadable: 1 });
    });

    expect(await screen.findByText('Freed 3.0 MB from 2 earlier runs.')).toBeInTheDocument();
    expect(await screen.findByText('Ship the parser')).toBeInTheDocument();
  });

  it('says what the sweep freed of landed tasks\' worktrees in runs it kept, with no whole run freed', async () => {
    const daemon = await open({ 'workspaces.leftovers': () => ok(LEFT) });
    expect(await screen.findByText('Ship the parser')).toBeInTheDocument();

    await act(async () => {
      daemon.push('s1', { type: 'connected', sessionId: 's1' }, { type: 'leftovers_swept', workspace: '/work/acme', freed: { bytes: 2 * 1024 * 1024, runs: 0, worktrees: 1 }, unmerged: 1, unreadable: 1 });
    });

    expect(await screen.findByText('Freed 2.0 MB from 1 landed task\'s worktree.')).toBeInTheDocument();
  });

  it('says how many unused sessions the sweep deleted, and still says so after a sweep that deleted none', async () => {
    const daemon = await open({ 'workspaces.leftovers': () => ok({ unmerged: [], unreadable: [] }) });
    await vi.waitFor(() => expect(daemon.calls('workspaces.leftovers').length).toBeGreaterThan(0));
    expect(screen.queryByText('Left over')).not.toBeInTheDocument();
    expect(screen.queryByText(/^Deleted/)).toBeNull();
    const swept = { type: 'leftovers_swept', workspace: '/work/acme', freed: { bytes: 0, runs: 0 }, unmerged: 0, unreadable: 0 };

    await act(async () => { daemon.push('s1', { type: 'connected', sessionId: 's1' }, { ...swept, deleted: { sessions: 3, days: 90 } }); });
    expect(await screen.findByText('Deleted 3 sessions unused for 90 days.')).toBeInTheDocument();

    await act(async () => { daemon.push('s1', swept); });
    expect(screen.getByText('Deleted 3 sessions unused for 90 days.')).toBeInTheDocument();
  });
});
