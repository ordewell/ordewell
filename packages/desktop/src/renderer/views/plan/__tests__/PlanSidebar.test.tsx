import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerFrameCommands } from '../../../frame/commands';
import { Frame } from '../../../frame/Frame';
import { FrameProvider } from '../../../frame/store';
import { DaemonHost, daemonHost, resetDaemonHosts } from '../../../session/DaemonHost';
import { registerViews } from '../../index';
import { resetTaskViews } from '../../task/taskView';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from '../../../session/__tests__/fakeDaemon';
import { runTask } from '../../changes/__tests__/fixtures';
import { FrameStore } from '../../../frame/store';
import { register, relativeTime, Sessions, sessionStatus } from '../PlanSidebar';

// Monaco needs a browser; these views never open a file.
vi.mock('../../../monaco', async () => (await import('../../../test/monacoMock')).fakeMonacoModule());

let hosts: DaemonHost[] = [];
afterEach(() => { for (const host of hosts) host.dispose(); hosts = []; });

const TASKS = [surfaceTask({ id: 't1', order: 1, title: 'Parse the config' })];

describe('Sessions', () => {
  it('shows the open session\'s row as its plan moves on, not as it was first listed', async () => {
    let status = 'draft';
    const daemon = fakeDaemon({
      'sessions.load': () => ok({ ok: true, plan: surfacePlan(TASKS, status === 'draft' ? 'draft' : 'running'), goal: 'Ship the parser' }),
      'sessions.list': () => ok([{ id: 's1', goal: 'Ship the parser', status, taskCount: 1, updatedAt: '2026-11-03T09:00:00.000Z' }]),
    });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    await act(() => host.open('s1'));
    render(<Sessions host={host} />);
    expect(await screen.findByRole('button', { name: /Ship the parser.*Draft/ })).toBeInTheDocument();

    // Approving starts the run: the daemon's row says so, and nothing about the session or its goal changed.
    status = 'running';
    await act(async () => {
      daemon.push('s1', { type: 'connected', sessionId: 's1' }, { type: 'status_update', tasks: [{ id: 't1', status: 'in_progress', verdict: null }], stream: 'd1', seq: 1 });
    });
    expect(await screen.findByRole('button', { name: /Ship the parser.*Running/ })).toBeInTheDocument();
  });

  it('reads the open session\'s live run, Running n/m, where its saved plan still says approved', async () => {
    const daemon = fakeDaemon({
      'sessions.load': () => ok({ ok: true, plan: surfacePlan(TASKS, 'approved'), goal: 'Ship the parser' }),
      // The saved plan's status, which stays approved for as long as its run lasts.
      'sessions.list': () => ok([{ id: 's1', goal: 'Ship the parser', status: 'approved', taskCount: 1, updatedAt: '2026-11-03T09:00:00.000Z' }]),
    });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    await act(() => host.open('s1'));
    render(<Sessions host={host} />);
    expect(await screen.findByRole('button', { name: /Ship the parser.*Started · / })).toBeInTheDocument();

    await act(async () => {
      daemon.push('s1', { type: 'connected', sessionId: 's1' }, {
        type: 'run_snapshot', sessionId: 's1', stream: 'd1', seq: 0,
        view: {
          tasks: [runTask({ id: 't1', order: 1, title: 'Parse the config', status: 'in_progress' })], runMerge: null, handoff: null, mergeResult: null,
          activity: { starting: false, running: true, scheduled: true, resumable: false, advancesOnItsOwn: true },
        },
      });
    });
    expect(await screen.findByRole('button', { name: /Ship the parser.*Running 0\/1/ })).toBeInTheDocument();
  });

  it('reads Needs you, not Running, for the open session while its run waits for the person to say how it starts', async () => {
    const daemon = fakeDaemon({
      'sessions.load': () => ok({ ok: true, plan: surfacePlan(TASKS, 'approved'), goal: 'Ship the parser' }),
      'sessions.list': () => ok([{ id: 's1', goal: 'Ship the parser', status: 'approved', taskCount: 1, updatedAt: '2026-11-03T09:00:00.000Z' }]),
    });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    await act(() => host.open('s1'));
    render(<Sessions host={host} />);
    const snapshot = (waitsOnUser: boolean, seq: number) => ({
      type: 'run_snapshot' as const, sessionId: 's1', stream: 'd1', seq,
      view: {
        tasks: [runTask({ id: 't1', order: 1, title: 'Parse the config', status: 'approved' })], runMerge: null, handoff: null, mergeResult: null,
        activity: { starting: false, running: !waitsOnUser, scheduled: true, resumable: false, advancesOnItsOwn: true, waitsOnUser },
      },
    });
    await act(async () => { daemon.push('s1', { type: 'connected', sessionId: 's1' }, snapshot(true, 0)); });
    expect(await screen.findByRole('button', { name: /Ship the parser.*Needs you/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Running/ })).toBeNull();

    await act(async () => { daemon.push('s1', snapshot(false, 1)); });
    expect(await screen.findByRole('button', { name: /Ship the parser.*Running 0\/1/ })).toBeInTheDocument();
  });

  // First-run review round 2, F5: the daemon lists a run whose tasks all ended as completed.
  it('reads Settled for the open session once its run has finished', async () => {
    let status = 'approved';
    const daemon = fakeDaemon({
      'sessions.load': () => ok({ ok: true, plan: surfacePlan(TASKS, 'approved'), goal: 'Ship the parser' }),
      'sessions.list': () => ok([{ id: 's1', goal: 'Ship the parser', status, taskCount: 1, updatedAt: '2026-11-03T09:00:00.000Z' }]),
    });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    await act(() => host.open('s1'));
    render(<Sessions host={host} />);
    const snapshot = (taskStatus: 'in_progress' | 'completed', running: boolean, seq: number) => ({
      type: 'run_snapshot' as const, sessionId: 's1', stream: 'd1', seq,
      view: {
        tasks: [runTask({ id: 't1', order: 1, title: 'Parse the config', status: taskStatus })], runMerge: null, handoff: null, mergeResult: null,
        activity: { starting: false, running, scheduled: running, resumable: false, advancesOnItsOwn: running },
      },
    });
    await act(async () => { daemon.push('s1', { type: 'connected', sessionId: 's1' }, snapshot('in_progress', true, 0)); });
    expect(await screen.findByRole('button', { name: /Ship the parser.*Running 0\/1/ })).toBeInTheDocument();

    status = 'completed';
    await act(async () => { daemon.push('s1', snapshot('completed', false, 1)); });

    expect(await screen.findByRole('button', { name: /Ship the parser.*Settled · 1 task/ })).toBeInTheDocument();
  });

  // First-run review round 2, F6: a first turn that failed or was stopped keeps its session, with nothing drafted.
  it('reads No plan yet, not Draft, for a kept session the planner drafted nothing in', async () => {
    fakeDaemon({ 'sessions.list': () => ok([{ id: 's2', goal: 'Ship the parser', status: 'draft', taskCount: 0, updatedAt: '2026-11-03T09:00:00.000Z' }]) });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);

    const row = await screen.findByRole('button', { name: /Ship the parser/ });
    expect(row).toHaveAccessibleName(expect.stringMatching(/No plan yet · 0 tasks/));
    expect(row).not.toHaveAccessibleName(expect.stringMatching(/Draft/));
  });

  it('reads Planning, not Draft, for the open session while the planner works on its first message', async () => {
    let sessionId = '';
    const daemon = fakeDaemon({
      // The daemon admits the goal and holds the turn: it lists the session as a draft with no tasks.
      'plans.converseStart': (params) => new Promise(() => {
        sessionId = (params as { sessionId: string }).sessionId;
        daemon.push(sessionId, { type: 'planner_turn_started', turnId: 'turn-1', prompt: 'Ship the parser', startedAt: new Date().toISOString(), sessionId, stream: 'd1', seq: 1 });
      }),
      'sessions.list': () => ok(sessionId ? [{ id: sessionId, goal: 'Ship the parser', status: 'draft', taskCount: 0, updatedAt: '2026-11-03T09:00:00.000Z' }] : []),
    });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);

    void host.handle({ type: 'sendMessage', text: 'Ship the parser', typed: true });

    expect(await screen.findByRole('button', { name: /Ship the parser.*Planning · 0 tasks/ })).toBeInTheDocument();
  });

  it('says what each session holds on disk, as the daemon measured its data dir', async () => {
    fakeDaemon({
      'sessions.list': () => ok([
        { id: 's1', goal: 'Ship the parser', status: 'draft', taskCount: 1, updatedAt: '2026-11-03T09:00:00.000Z', dataBytes: 3 * 1024 * 1024 },
        { id: 's2', goal: 'Older daemon', status: 'draft', taskCount: 1, updatedAt: '2026-11-02T09:00:00.000Z' },
      ]),
    });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);

    expect(await screen.findByRole('button', { name: /Ship the parser.*Draft · 1 task · 3\.0 MB/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Older daemon/ }).textContent).not.toMatch(/\d B\b|KB|MB/);
  });

  it('reads Planning on the open session while the planner works on a plan that already has tasks, and Running once a run is live', async () => {
    const daemon = fakeDaemon({
      'sessions.load': () => ok({ ok: true, plan: surfacePlan(TASKS, 'draft'), goal: 'Ship the parser' }),
      'sessions.list': () => ok([{ id: 's1', goal: 'Ship the parser', status: 'draft', taskCount: 1, updatedAt: '2026-11-03T09:00:00.000Z' }]),
    });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    await act(() => host.open('s1'));
    render(<Sessions host={host} />);
    expect(await screen.findByRole('button', { name: /Ship the parser.*Draft · 1 task/ })).toBeInTheDocument();

    // A reply on the drafted plan: the planner is busy, and the saved status still says draft.
    await act(async () => {
      daemon.push('s1', { type: 'connected', sessionId: 's1' }, { type: 'planner_turn_started', turnId: 'turn-2', prompt: 'Split the first task', startedAt: new Date().toISOString(), sessionId: 's1', stream: 'd1', seq: 1 });
    });
    const row = await screen.findByRole('button', { name: /Ship the parser.*Planning · 1 task/ });
    expect(row.querySelector('.ow-status')).toHaveAttribute('data-status', 'planning');
    expect(row.querySelector('.ow-status')).toHaveClass('ow-status-pulsing');

    // A live run is the row's news, whatever the planner is doing.
    await act(async () => {
      daemon.push('s1', {
        type: 'run_snapshot', sessionId: 's1', stream: 'd1', seq: 2,
        view: {
          tasks: [runTask({ id: 't1', order: 1, title: 'Parse the config', status: 'in_progress' })], runMerge: null, handoff: null, mergeResult: null,
          activity: { starting: false, running: true, scheduled: true, resumable: false, advancesOnItsOwn: true },
        },
      });
    });
    const running = await screen.findByRole('button', { name: /Ship the parser.*Running 0\/1/ });
    expect(running.querySelector('.ow-status')).toHaveAttribute('data-status', 'running');
  });

  // As a daemon from before one file per session could list a draft planned again under its id.
  it('draws one row, the newer, for two entries with one id', async () => {
    fakeDaemon({
      'sessions.list': () => ok([
        { id: 's3', goal: 'We recently…', status: 'draft', taskCount: 0, updatedAt: '2026-12-05T08:37:09.000Z', run: { live: true } },
        { id: 's3', goal: 'Quick note…', status: 'approved', taskCount: 1, updatedAt: '2026-12-05T08:45:00.000Z', run: { live: true } },
      ]),
    });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);

    expect(await screen.findByRole('button', { name: /Quick note…/ })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /We recently…/ })).not.toBeInTheDocument();
  });

  it('says when nothing has been planned yet', async () => {
    fakeDaemon({ 'sessions.list': () => ok([]) });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);
    expect(await screen.findByText('No sessions yet.')).toBeInTheDocument();
  });

  it('keeps the last list, inert, while the daemon is away, and claims no wait of its own (W15)', async () => {
    const daemon = fakeDaemon({ 'sessions.list': () => ok([{ id: 's1', goal: 'Ship the parser', status: 'draft', taskCount: 1 }]) });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);
    expect(await screen.findByRole('button', { name: /Ship the parser/ })).toBeEnabled();

    act(() => daemon.setStatus({ state: 'reconnecting', port: 3700, attempt: 1, canStart: false }));
    expect(screen.getByRole('button', { name: /Ship the parser/ })).toBeDisabled();
    expect(screen.queryByText(/Waiting|Loading/)).not.toBeInTheDocument();
  });

  // UI audit F2: a widened window docks the sidebar again, which mounts the list anew.
  it('draws its last rows at once when drawn again, never saying it is connecting or loading', async () => {
    fakeDaemon({ 'sessions.list': () => ok([{ id: 's1', goal: 'Ship the parser', status: 'draft', taskCount: 1 }]) });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    const first = render(<Sessions host={host} />);
    expect(await screen.findByRole('button', { name: /Ship the parser/ })).toBeInTheDocument();
    first.unmount();

    render(<Sessions host={host} />);
    expect(screen.queryByText(/Connecting to the daemon|Loading sessions/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Ship the parser/ })).toBeInTheDocument();
  });

  it('says the daemon is starting on a first start, before it has listed anything', async () => {
    const daemon = fakeDaemon({ 'sessions.list': () => ok([]) });
    daemon.setStatus({ state: 'connecting', port: 3700, starting: true });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);
    expect(await screen.findByText('The daemon is starting. Sessions show here once it answers.')).toBeInTheDocument();
    expect(screen.queryByText(/once the daemon is back/)).not.toBeInTheDocument();
  });

  it('says it is connecting while it looks for a daemon already running', async () => {
    const daemon = fakeDaemon({ 'sessions.list': () => ok([]) });
    daemon.setStatus({ state: 'connecting', port: 3700 });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);
    expect(await screen.findByText('Connecting to the daemon. Sessions show here once it answers.')).toBeInTheDocument();
  });

  it('says the list comes back with the daemon on a reconnect that has nothing listed', async () => {
    const daemon = fakeDaemon({ 'sessions.list': () => ok([]) });
    daemon.setStatus({ state: 'reconnecting', port: 3700, attempt: 1, canStart: false });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);
    expect(await screen.findByText('Sessions show here once the daemon is back.')).toBeInTheDocument();
  });
});

describe('pinning sessions', () => {
  // Today's order, newest first: c, b, a.
  const LISTED = [
    { id: 'a', goal: 'Old goal', status: 'draft', taskCount: 1, updatedAt: '2026-11-01T09:00:00.000Z' },
    { id: 'b', goal: 'Middle goal', status: 'draft', taskCount: 1, updatedAt: '2026-11-02T09:00:00.000Z' },
    { id: 'c', goal: 'New goal', status: 'draft', taskCount: 1, updatedAt: '2026-11-03T09:00:00.000Z' },
  ];
  const goals = (): string[] => screen.getAllByRole('listitem').map((li) => li.querySelector('.session-goal')?.textContent ?? '');
  const pinOf = (goal: string): HTMLElement => {
    const item = screen.getAllByRole('listitem').find((li) => li.querySelector('.session-goal')?.textContent === goal);
    if (!item) throw new Error(`no row for ${goal}`);
    return within(item).getByRole('button', { name: /^(Pin|Unpin)$/ });
  };

  it('pins a row to the top from its Pin button, through the daemon, and unpins it back to its place', async () => {
    const daemon = fakeDaemon({ 'sessions.list': () => ok(LISTED) });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);
    expect(await screen.findByRole('button', { name: /Old goal/ })).toBeInTheDocument();
    expect(goals()).toEqual(['New goal', 'Middle goal', 'Old goal']);

    const pin = pinOf('Old goal');
    expect(pin).toHaveAccessibleName('Pin');
    expect(pin).toHaveAccessibleDescription('Old goal');
    pin.focus();
    fireEvent.click(pin);
    await vi.waitFor(() => expect(goals()).toEqual(['Old goal', 'New goal', 'Middle goal']));
    expect(daemon.calls('sessions.pin')).toEqual([[{ id: 'a', workspace: '/work/acme' }, undefined]]);
    expect(daemon.daemonPins).toEqual({ '/work/acme': ['a'] });
    // Only the daemon keeps pins now: the window writes none to its prefs.
    expect(daemon.prefsSet).not.toHaveBeenCalled();
    expect(pinOf('Old goal')).toHaveAccessibleName('Unpin');
    expect(pinOf('Old goal').closest('li')).toHaveClass('session-pinned');
    // The button keeps the keyboard's place though its row moved.
    expect(pinOf('Old goal')).toHaveFocus();

    fireEvent.click(pinOf('Old goal'));
    await vi.waitFor(() => expect(goals()).toEqual(['New goal', 'Middle goal', 'Old goal']));
    expect(daemon.calls('sessions.unpin')).toEqual([[{ id: 'a', workspace: '/work/acme' }, undefined]]);
    expect(daemon.daemonPins).toEqual({ '/work/acme': [] });
    expect(pinOf('Old goal')).toHaveAccessibleName('Pin');
    expect(pinOf('Old goal')).toHaveFocus();
  });

  it('orders pinned rows newest first among themselves, whatever order they were pinned in', async () => {
    fakeDaemon({ 'sessions.list': () => ok(LISTED) });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);
    expect(await screen.findByRole('button', { name: /Old goal/ })).toBeInTheDocument();

    fireEvent.click(pinOf('Old goal'));
    await vi.waitFor(() => expect(goals()[0]).toBe('Old goal'));
    fireEvent.click(pinOf('Middle goal'));
    await vi.waitFor(() => expect(goals()).toEqual(['Middle goal', 'Old goal', 'New goal']));
  });

  it('starts from the daemon\'s pins, keeping one whose session is gone: only an unpin lets a pin go', async () => {
    const daemon = fakeDaemon({ 'sessions.list': () => ok(LISTED) });
    daemon.daemonPins['/work/acme'] = ['gone', 'a'];
    // Another workspace's pins are its own: they neither order this list nor are touched by it.
    daemon.daemonPins['/work/other'] = ['c'];
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);
    await vi.waitFor(() => expect(goals()).toEqual(['Old goal', 'New goal', 'Middle goal']));
    expect(pinOf('Old goal')).toHaveAccessibleName('Unpin');

    fireEvent.click(pinOf('Middle goal'));
    await vi.waitFor(() => expect(goals()).toEqual(['Middle goal', 'Old goal', 'New goal']));
    expect(daemon.daemonPins).toEqual({ '/work/acme': ['gone', 'a', 'b'], '/work/other': ['c'] });
  });

  it('takes the pins its prefs kept into the daemon once, and forgets them there only after', async () => {
    const daemon = fakeDaemon({ 'sessions.list': () => ok(LISTED) });
    daemon.daemonPins['/work/acme'] = ['c'];
    daemon.sessionPins['/work/acme'] = ['gone', 'a'];
    daemon.sessionPins['/work/other'] = ['b'];
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);
    await vi.waitFor(() => expect(goals()).toEqual(['New goal', 'Old goal', 'Middle goal']));

    expect(daemon.calls('sessions.migratePins')).toEqual([[{ workspace: '/work/acme' }, { source: 'desktop:/work/acme', pins: ['gone', 'a'] }]]);
    expect(daemon.daemonPins['/work/acme']).toEqual(['c', 'gone', 'a']);
    // Another window's pins wait for that window, which knows its daemon.
    await vi.waitFor(() => expect(daemon.sessionPins).toEqual({ '/work/other': ['b'] }));
    const migrated = daemon.call.mock.invocationCallOrder[daemon.call.mock.calls.findIndex(([route]) => route === 'sessions.migratePins')]!;
    expect(daemon.prefsSet.mock.invocationCallOrder[0]).toBeGreaterThan(migrated);
  });

  it('keeps the prefs\' pins, offering them again next time, when the daemon could not take them in', async () => {
    const daemon = fakeDaemon({
      'sessions.list': () => ok(LISTED),
      'sessions.migratePins': { ok: false, status: 500, error: 'disk full' },
    });
    daemon.sessionPins['/work/acme'] = ['a'];
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);
    expect(await screen.findByRole('button', { name: /Old goal/ })).toBeInTheDocument();
    await vi.waitFor(() => expect(daemon.calls('sessions.migratePins')).toHaveLength(1));
    await act(async () => { await Promise.resolve(); });
    expect(daemon.prefsSet).not.toHaveBeenCalled();
    expect(daemon.sessionPins).toEqual({ '/work/acme': ['a'] });
  });

  it('draws the list in its own order, with nothing pinned, when the pins cannot be read', async () => {
    const daemon = fakeDaemon({ 'sessions.list': () => ok(LISTED), 'sessions.pins': { ok: false, status: 500, error: 'unreadable' } });
    daemon.daemonPins['/work/acme'] = ['a'];
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);
    expect(await screen.findByRole('button', { name: /Old goal/ })).toBeInTheDocument();
    await act(async () => { await Promise.resolve(); });
    expect(goals()).toEqual(['New goal', 'Middle goal', 'Old goal']);
    // Not knowing what is pinned, a click cannot tell a pin from an unpin: it sends neither.
    fireEvent.click(pinOf('New goal'));
    await act(async () => { await Promise.resolve(); });
    expect(daemon.calls('sessions.pin')).toEqual([]);
    expect(daemon.calls('sessions.unpin')).toEqual([]);
  });

  it('reads the pins again when its socket says another surface changed them', async () => {
    const daemon = fakeDaemon({ 'sessions.list': () => ok(LISTED) });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);
    expect(await screen.findByRole('button', { name: /Old goal/ })).toBeInTheDocument();
    expect(goals()).toEqual(['New goal', 'Middle goal', 'Old goal']);

    // The TUI pinned it.
    daemon.daemonPins['/work/acme'] = ['a'];
    await act(async () => { daemon.push(host.sessionId, { type: 'sessions_changed', workspace: '/work/acme', change: 'pins' }); });
    await vi.waitFor(() => expect(goals()).toEqual(['Old goal', 'New goal', 'Middle goal']));

    daemon.daemonPins['/work/acme'] = [];
    await act(async () => { daemon.push(host.sessionId, { type: 'sessions_changed', workspace: '/work/acme', change: 'pins' }); });
    await vi.waitFor(() => expect(goals()).toEqual(['New goal', 'Middle goal', 'Old goal']));
  });

  // No socket, no word of a change: a pin made elsewhere meanwhile is read once the daemon is back.
  it('reads the pins again once the daemon is back after a disconnect', async () => {
    const daemon = fakeDaemon({ 'sessions.list': () => ok(LISTED) });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);
    expect(await screen.findByRole('button', { name: /Old goal/ })).toBeInTheDocument();
    expect(goals()).toEqual(['New goal', 'Middle goal', 'Old goal']);

    act(() => daemon.setStatus({ state: 'reconnecting', port: 3700, attempt: 1, canStart: false }));
    // The TUI pinned it while this window could not hear of it.
    daemon.daemonPins['/work/acme'] = ['a'];
    act(() => daemon.setStatus({ state: 'connected', port: 3700, owned: true, daemon: { version: '0.12.3', contract: 1 } }));

    await vi.waitFor(() => expect(goals()).toEqual(['Old goal', 'New goal', 'Middle goal']));
  });

  it('tells the daemon a session was opened when its row is clicked, and only then', async () => {
    const daemon = fakeDaemon({
      'sessions.list': () => ok(LISTED),
      'sessions.load': () => ok({ ok: true, plan: surfacePlan(TASKS, 'draft'), goal: 'Old goal' }),
    });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);
    expect(await screen.findByRole('button', { name: /Old goal/ })).toBeInTheDocument();
    expect(daemon.calls('sessions.open')).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: /Old goal/ }));

    await vi.waitFor(() => expect(daemon.calls('sessions.open')).toEqual([[{ id: 'a', workspace: '/work/acme' }, undefined]]));
  });

  it('offers no pin while the daemon is away, as the rest of the list', async () => {
    const daemon = fakeDaemon({ 'sessions.list': () => ok(LISTED) });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    render(<Sessions host={host} />);
    expect(await screen.findByRole('button', { name: /Old goal/ })).toBeInTheDocument();
    act(() => daemon.setStatus({ state: 'reconnecting', port: 3700, attempt: 1, canStart: false }));
    expect(pinOf('Old goal')).toBeDisabled();
  });
});

describe('the Sessions sidebar in the frame', () => {
  let offs: Array<() => void> = [];
  afterEach(() => { for (const off of offs) off(); offs = []; resetDaemonHosts(); resetTaskViews(); });

  it('folds Sessions by its header while Needs you stays open and New session stays offered, and keeps the choice across an activity switch', async () => {
    const daemon = fakeDaemon({
      'sessions.load': ok({ ok: true, plan: surfacePlan(TASKS, 'running'), goal: 'Ship the parser' }),
      'sessions.list': () => ok([{ id: 's1', goal: 'Ship the parser', status: 'running', taskCount: 1 }]),
    });
    const store = new FrameStore({ workspace: '/work/acme', platform: 'linux' });
    offs.push(registerFrameCommands(store), registerViews(store.api));
    const host = daemonHost('/work/acme');
    render(<FrameProvider value={store}><Frame daemon={{ state: 'connected', port: 3700, owned: true, daemon: { version: '0.12.3', contract: 1 } }} /></FrameProvider>);
    await act(() => host.open('s1'));
    await act(async () => {
      daemon.push('s1', { type: 'connected', sessionId: 's1' }, {
        type: 'run_snapshot', sessionId: 's1', stream: 'd1', seq: 0,
        view: {
          tasks: [runTask({ id: 't1', order: 1, title: 'Parse the config', status: 'in_progress' })], runMerge: null, handoff: null, mergeResult: null,
          escalations: [{ id: 'failed:t1:1', kind: 'failed', task: { id: 't1', ref: '#1', title: 'Parse the config' }, attempt: 1, reason: 'Tests failed (exit 1).', options: [{ id: 'retry', label: 'Retry' }] }],
        },
      });
    });
    const sidebar = (): ReturnType<typeof within> => within(screen.getByRole('navigation', { name: 'Sessions' }));
    const sessions = (): HTMLElement => sidebar().getByRole('button', { name: 'Sessions' });
    const needsYou = (): HTMLElement => sidebar().getByRole('button', { name: /^Needs you/ });
    expect(await sidebar().findByRole('button', { name: /Ship the parser/ })).toBeInTheDocument();
    expect(sessions()).toHaveAttribute('aria-expanded', 'true');
    expect(needsYou()).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(sessions());
    expect(sessions()).toHaveAttribute('aria-expanded', 'false');
    expect(sidebar().queryByRole('button', { name: /Ship the parser/ })).not.toBeInTheDocument();
    expect(needsYou()).toHaveAttribute('aria-expanded', 'true');
    expect(sidebar().getByText('Tests failed (exit 1).')).toBeInTheDocument();
    const newSession = vi.spyOn(host, 'newSession').mockImplementation(() => {});
    fireEvent.click(sidebar().getByRole('button', { name: 'New session' }));
    expect(newSession).toHaveBeenCalledOnce();

    const views = within(screen.getByRole('tablist', { name: 'Views' }));
    fireEvent.click(views.getByRole('tab', { name: 'Explorer' }));
    expect(screen.queryByRole('navigation', { name: 'Sessions' })).not.toBeInTheDocument();
    fireEvent.click(views.getByRole('tab', { name: /^Sessions/ }));
    expect(sessions()).toHaveAttribute('aria-expanded', 'false');
    expect(needsYou()).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(sessions());
    expect(await sidebar().findByRole('button', { name: /Ship the parser/ })).toBeInTheDocument();
  });
});

describe("a remote window's sessions", () => {
  let offs: Array<() => void> = [];
  afterEach(() => { for (const off of offs) off(); offs = []; resetDaemonHosts(); resetTaskViews(); });

  const rows = ok([
    { id: 's1', goal: 'Add SSO login', status: 'approved', taskCount: 2, run: { live: true }, heldBy: { pid: 48200, host: { kind: 'daemon', port: 49213, ownerPid: 48120 } } },
    { id: 's2', goal: 'Tidy the docs', status: 'draft', taskCount: 1, heldBy: { pid: 77, host: { kind: 'vscode' } } },
    { id: 's3', goal: 'Ship the parser', status: 'draft', taskCount: 1 },
  ]);

  const open = (host?: string, prefsPins: Record<string, string[]> = {}): ReturnType<typeof fakeDaemon> => {
    const daemon = fakeDaemon({ 'sessions.list': rows });
    Object.assign(daemon.sessionPins, prefsPins);
    const store = new FrameStore({ workspace: '/work/acme', platform: 'linux', ...(host !== undefined ? { host } : {}) });
    offs.push(registerFrameCommands(store), registerViews(store.api));
    render(<FrameProvider value={store}><Frame daemon={{ state: 'connected', port: 3742, owned: false, daemon: { version: '0.16.0', contract: 6 } }} /></FrameProvider>);
    return daemon;
  };

  it('says who holds each live session on that machine', async () => {
    open('me@devbox');

    expect(await screen.findByRole('button', { name: /Add SSO login.*Running.*Held by TUI \(pid 48120\)/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Tidy the docs.*Held by VS Code \(pid 77\)/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Ship the parser/ })).not.toHaveTextContent('Held by');
  });

  it('keeps its pins with the machine\'s daemon, and takes in only the prefs kept for that machine', async () => {
    // A local folder at the same path is another workspace: its window takes its own pins in.
    const daemon = open('me@devbox', { 'ssh://me@devbox/work/acme': ['s1'], '/work/acme': ['s2'] });
    expect(await screen.findByRole('button', { name: /Ship the parser/ })).toBeInTheDocument();
    const rowsOf = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('.sessions > li')];
    await vi.waitFor(() => expect(rowsOf()[0]).toHaveTextContent('Add SSO login'));
    expect(daemon.calls('sessions.migratePins')).toEqual([[{ workspace: '/work/acme' }, { source: 'desktop:ssh://me@devbox/work/acme', pins: ['s1'] }]]);
    await vi.waitFor(() => expect(daemon.sessionPins).toEqual({ '/work/acme': ['s2'] }));

    const item = rowsOf().find((li) => li.textContent?.includes('Ship the parser'));
    fireEvent.click(within(item!).getByRole('button', { name: 'Pin' }));
    await vi.waitFor(() => expect(rowsOf().map((li) => li.classList.contains('session-pinned'))).toEqual([true, true, false]));
    expect(rowsOf()[1]).toHaveTextContent('Ship the parser');
    expect(daemon.calls('sessions.pin')).toEqual([[{ id: 's3', workspace: '/work/acme' }, undefined]]);
  });

  it('leaves a local window as it was', async () => {
    open();

    expect(await screen.findByRole('button', { name: /Add SSO login/ })).not.toHaveTextContent('Held by');
  });
});

describe('the New session command', () => {
  it('is offered, and not while the daemon is away (W15)', () => {
    fakeDaemon({ 'sessions.list': () => ok([]) });
    const store = new FrameStore({ workspace: '/work/acme', platform: 'linux' });
    const off = register(store.api);
    try {
      expect(store.enabledCommands().map((command) => command.id)).toContain('session.new');
      act(() => store.api.setReadOnly(true));
      expect(store.enabledCommands().map((command) => command.id)).not.toContain('session.new');
    } finally { off(); }
  });
});

describe('sessionStatus', () => {
  it('names a settled session by the status the rest of the app draws', () => {
    expect(sessionStatus('completed')).toEqual({ status: 'passed', word: 'Settled' });
    expect(sessionStatus('running')).toEqual({ status: 'running', word: 'Running' });
    expect(sessionStatus('paused')).toEqual({ status: 'not-started', word: 'Paused' });
  });

  it('calls a plan that was run Started, never Approved: no plan-level approve is shown (one verb)', () => {
    expect(sessionStatus('approved')).toEqual({ status: 'not-started', word: 'Started' });
  });
});

describe('relativeTime', () => {
  it('says how long ago, in the largest unit that fits', () => {
    const now = Date.parse('2026-11-04T12:00:00.000Z');
    expect(relativeTime('2026-11-04T11:58:00.000Z', now)).toBe('2 minutes ago');
    expect(relativeTime('2026-11-02T12:00:00.000Z', now)).toBe('2 days ago');
  });

  it('marks the row of a session it joined in another daemon with the joined glyph (W16)', async () => {
    const SINCE = '2026-11-04T10:00:00.000Z';
    const sessionHeld = { holder: { hostId: 'h1', pid: 48200, host: { kind: 'daemon', port: 49213, ownerPid: 48120 }, since: SINCE, heartbeatAt: SINCE, runnerGroups: [] } };
    const daemon = fakeDaemon({
      'sessions.load': { ok: false, status: 409, error: 'Conflict', data: { ok: false, error: 'held', code: 'session_held', sessionHeld } },
      'sessions.get': ok({ meta: { id: 's1', goal: 'Add SSO login' }, plan: { status: 'running', phase: 'executing', pendingTasks: TASKS } }),
      'sessions.list': ok([
        { id: 's1', goal: 'Add SSO login', status: 'running', taskCount: 1 },
        { id: 's2', goal: 'Ship the parser', status: 'draft', taskCount: 1 },
      ]),
    });
    daemon.joinWith({ ok: true, holder: { port: 49213, pid: 48200, ownerPid: 48120, version: '0.12.3', contract: 1, since: SINCE } });
    const host = new DaemonHost('/work/acme');
    hosts.push(host);
    await act(() => host.open('s1'));
    render(<Sessions host={host} />);

    expect(await screen.findByRole('button', { name: /Add SSO login Joined · TUI pid 48120/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Ship the parser/ })).not.toHaveTextContent('⇄');
  });
});
