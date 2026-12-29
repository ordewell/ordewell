import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonHost } from '../../../session/DaemonHost';
import { fakeDaemon, ok, surfacePlan } from '../../../session/__tests__/fakeDaemon';
import { Leftovers } from '../Leftovers';

// Monaco needs a browser; this view never opens a file.
vi.mock('../../../monaco', async () => (await import('../../../test/monacoMock')).fakeMonacoModule());

let hosts: DaemonHost[] = [];
afterEach(() => { for (const host of hosts) host.dispose(); hosts = []; });

const LEFT = {
  unmerged: [{ sessionId: 's0', goal: 'Ship the parser', runId: 'r0', tasks: ['Parse the config', 'Write the docs'], landed: [] as string[], checks: [] as string[] }],
  unreadable: [{ sessionId: 's9', runId: 'r9', path: '/work/acme/.ordewell/worktrees/r9/task-1' }],
};

async function open(answers: Parameters<typeof fakeDaemon>[0]) {
  const daemon = fakeDaemon({ 'sessions.load': () => ok({ ok: true, plan: surfacePlan([], 'draft'), goal: 'Now' }), ...answers });
  const host = new DaemonHost('/work/acme');
  hosts.push(host);
  await act(() => host.open('s1'));
  render(<Leftovers host={host} />);
  return daemon;
}

describe('Left over', () => {
  it('lists an earlier run holding unmerged work, with Merge and Discard, and a folder git cannot read, with Remove', async () => {
    await open({ 'workspaces.leftovers': () => ok(LEFT) });

    expect(await screen.findByText('Ship the parser')).toBeInTheDocument();
    expect(screen.getByText('2 tasks did not land: Parse the config, Write the docs.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Merge Ship the parser' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Discard Ship the parser' })).toBeInTheDocument();
    expect(screen.getByText('/work/acme/.ordewell/worktrees/r9/task-1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove /work/acme/.ordewell/worktrees/r9/task-1' })).toBeInTheDocument();
  });

  it('merges a run when asked, says how it went, and reads the list again', async () => {
    let left = LEFT;
    const daemon = await open({
      'workspaces.leftovers': () => ok(left),
      'workspaces.leftoverMerge': () => { left = { ...LEFT, unmerged: [] }; return ok({ result: { outcome: 'merged' }, freed: true }); },
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Merge Ship the parser' }));

    expect(await screen.findByText(/Merged into your branch/)).toBeInTheDocument();
    expect(daemon.call).toHaveBeenCalledWith('workspaces.leftoverMerge', { sessionId: 's0', workspace: '/work/acme' }, undefined);
    expect(screen.queryByRole('button', { name: 'Merge Ship the parser' })).not.toBeInTheDocument();
  });

  it('never says "Merged" when the branch had it all already', async () => {
    await open({
      'workspaces.leftovers': () => ok(LEFT),
      'workspaces.leftoverMerge': () => ok({ result: { outcome: 'merged', nothing: true }, freed: false }),
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Merge Ship the parser' }));

    expect(await screen.findByText('Nothing was merged: no landed work is waiting for your branch.')).toBeInTheDocument();
  });

  it.each([
    ['.', 'Not merged: git stopped with a conflict in your checkout. Nothing of yours was changed.'],
    ['api', 'Not merged: git stopped with a conflict in api. Nothing of yours was changed.'],
  ])('names the repo a Merge stopped in, a workspace that is one repo as your checkout, never "." (%s)', async (repo, said) => {
    await open({
      'workspaces.leftovers': () => ok(LEFT),
      'workspaces.leftoverMerge': () => ok({ result: { outcome: 'conflict', repo, files: ['src/a.ts'] }, freed: false }),
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Merge Ship the parser' }));

    expect(await screen.findByText(said)).toBeInTheDocument();
  });

  it('names landed work its branch lacks as what Merge brings in, never as nothing unmerged', async () => {
    await open({ 'workspaces.leftovers': () => ok({ unmerged: [{ ...LEFT.unmerged[0], tasks: [], landed: ['Parse the config'] }], unreadable: [] }) });

    expect(await screen.findByText('1 task landed but not in your branch: Parse the config.')).toBeInTheDocument();
    expect(screen.queryByText(/0 tasks/)).not.toBeInTheDocument();
  });

  it('asks before it merges past a check that has not passed, the check named, and merges once the user says so', async () => {
    const message = 'This merges work no check has passed: #2 "Check it" has not.';
    const daemon = await open({
      'workspaces.leftovers': () => ok({ unmerged: [{ ...LEFT.unmerged[0], tasks: [], landed: ['Parse the config'], checks: ['#2 "Check it"'] }], unreadable: [] }),
      'workspaces.leftoverMerge': (_params, body) => (body ? ok({ result: { outcome: 'merged' }, freed: true }) : { ok: false, status: 409, error: message, data: { ok: false, error: message, code: 'merge_past_check' } }),
    });
    expect(await screen.findByText('Not passed: #2 "Check it".')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Merge Ship the parser' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(`${message} Merge anyway?`);
    expect(screen.queryByText(/Merged into your branch/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Merge Ship the parser anyway' }));

    expect(await screen.findByText(/Merged into your branch/)).toBeInTheDocument();
    expect(daemon.call).toHaveBeenCalledWith('workspaces.leftoverMerge', { sessionId: 's0', workspace: '/work/acme' }, { pastChecks: true });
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
    expect(await screen.findByText('Nothing left over needs you.')).toBeInTheDocument();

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
    expect(await screen.findByText('Nothing left over needs you.')).toBeInTheDocument();
    expect(screen.queryByText(/^Deleted/)).toBeNull();
    const swept = { type: 'leftovers_swept', workspace: '/work/acme', freed: { bytes: 0, runs: 0 }, unmerged: 0, unreadable: 0 };

    await act(async () => { daemon.push('s1', { type: 'connected', sessionId: 's1' }, { ...swept, deleted: { sessions: 3, days: 90 } }); });
    expect(await screen.findByText('Deleted 3 sessions unused for 90 days.')).toBeInTheDocument();

    await act(async () => { daemon.push('s1', swept); });
    expect(screen.getByText('Deleted 3 sessions unused for 90 days.')).toBeInTheDocument();
  });
});
