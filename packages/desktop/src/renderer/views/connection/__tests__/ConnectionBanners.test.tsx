import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SurfaceTask } from '@ordewell/core';
import type { DaemonCallResult, DaemonStatus } from '../../../../shared/bridge';
import { registerFrameCommands } from '../../../frame/commands';
import { Frame } from '../../../frame/Frame';
import { FrameProvider, FrameStore } from '../../../frame/store';
import { daemonHost, resetDaemonHosts } from '../../../session/DaemonHost';
import { registerViews } from '../../index';
import { resetTaskViews } from '../../task/taskView';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from '../../../session/__tests__/fakeDaemon';

vi.mock('../../../monaco', async () => (await import('../../../test/monacoMock')).fakeMonacoModule());

const WORKSPACE = '/work/acme';
const CONNECTED: DaemonStatus = { state: 'connected', port: 3700, owned: true, daemon: { version: '0.12.3', contract: 1 } };
const AWAY: DaemonStatus = { state: 'reconnecting', port: 3700, attempt: 2, canStart: false };

const PLAN = surfacePlan([
  surfaceTask({ id: 't1', order: 1, title: 'Read the auth module' }),
  surfaceTask({ id: 't2', order: 2, title: 'Add the login button', status: 'failed' }),
]);

const SAVED = {
  meta: { id: 's1', goal: 'Ship the parser' },
  plan: {
    phase: 'executing',
    status: 'running',
    generatedAt: '2026-11-03T09:00:00.000Z',
    lastUpdated: '2026-11-03T09:00:00.000Z',
    runners: ['claude-code'],
    pendingTasks: PLAN.tasks,
    executionLog: [],
  },
} as unknown;

const HELD = {
  holder: {
    hostId: 'other-host',
    pid: 4242,
    host: { kind: 'vscode' },
    since: '2026-11-03T09:00:00.000Z',
    heartbeatAt: '2026-11-03T09:00:00.000Z',
    runnerGroups: [],
  },
};

let offs: Array<() => void> = [];
afterEach(() => {
  for (const off of offs) off();
  offs = [];
  resetDaemonHosts();
  resetTaskViews();
});

interface World {
  daemon: ReturnType<typeof fakeDaemon>;
  setStatus(status: DaemonStatus): void;
  confirm: ReturnType<typeof vi.fn>;
}

/** A bridge whose status the test pushes, with the desktop's other narrow calls stubbed. */
function world(initial: DaemonStatus, answers: Parameters<typeof fakeDaemon>[0] = {}): World {
  const daemon = fakeDaemon({
    'sessions.load': ok({ ok: true, plan: PLAN, goal: 'Ship the parser' }),
    'sessions.get': ok(SAVED),
    ...answers,
  });
  let status = initial;
  const listeners = new Set<(status: DaemonStatus) => void>();
  Object.assign(window.ordewell.daemon, {
    status: async () => status,
    onStatus: (cb: (status: DaemonStatus) => void) => { listeners.add(cb); return () => listeners.delete(cb); },
  });
  const confirm = vi.fn(async () => true);
  const retry = vi.fn(async () => ({ ok: false, message: 'Still no daemon.' }));
  Object.assign(window.ordewell.daemon, {
    status: async () => status,
    onStatus: (cb: (status: DaemonStatus) => void) => { listeners.add(cb); return () => listeners.delete(cb); },
    retry,
  });
  Object.assign(window.ordewell, {
    dialog: { confirm },
    prefs: {
      get: async () => ({ theme: 'system', layouts: {}, notifications: true, keepRunningInTray: false, editorCommand: '' }),
      set: async () => ({ theme: 'system', layouts: {}, notifications: true, keepRunningInTray: false, editorCommand: '' }),
    },
    notify: { show: vi.fn(async () => ({ ok: true })), setBadge: vi.fn(async () => undefined), onClick: () => () => undefined },
  });
  return {
    daemon,
    confirm,
    setStatus: (next) => { status = next; for (const cb of [...listeners]) cb(next); },
  };
}

/** The status row's daemon detail, where the lease and a joined daemon are named; it opens on focus or hover. */
function detail(): HTMLElement {
  const item = screen.getByRole('contentinfo').querySelector('.frame-status-daemon');
  if (!(item instanceof HTMLElement)) throw new Error('no daemon item');
  act(() => item.focus());
  return screen.getByRole('tooltip');
}

function mount(daemon: DaemonStatus): { store: FrameStore; host: ReturnType<typeof daemonHost> } {
  const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
  offs.push(registerFrameCommands(store), registerViews(store.api));
  const host = daemonHost(WORKSPACE);
  render(<FrameProvider value={store}><Frame daemon={daemon} /></FrameProvider>);
  return { store, host };
}

const body = (): HTMLElement => document.querySelector('.frame-body') as HTMLElement;

describe('the connection banners', () => {
  it('says how long the daemon has been away, makes the plan read-only, and resyncs when it returns', async () => {
    const w = world(CONNECTED);
    mount(CONNECTED);
    await waitFor(() => expect(body()).not.toHaveAttribute('inert'));
    act(() => w.setStatus(AWAY));

    const banner = await screen.findByRole('region', { name: 'Reconnecting to the daemon…' });
    expect(banner).toHaveClass('frame-banner-warning');
    expect(banner).toHaveTextContent('Last seen');
    expect(body()).toHaveAttribute('inert');

    fireEvent.click(within(banner).getByRole('button', { name: 'Retry now' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Still no daemon.'));

    act(() => w.setStatus(CONNECTED));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Reconnecting to the daemon…' })).not.toBeInTheDocument());
    expect(body()).not.toHaveAttribute('inert');
    expect(screen.getByRole('status')).toHaveTextContent('Reconnected to the daemon.');
  });

  it('says nothing of a reconnection on a first start', async () => {
    const starting: DaemonStatus = { state: 'connecting', port: 3700 };
    const w = world(starting);
    mount(starting);
    await waitFor(() => expect(body()).toHaveAttribute('inert'));

    act(() => w.setStatus(CONNECTED));
    await waitFor(() => expect(body()).not.toHaveAttribute('inert'));
    expect(screen.getByRole('status')).not.toHaveTextContent('Reconnected');
  });

  it('names a version mismatch and what it costs', async () => {
    world({ state: 'mismatch', port: 3700, daemon: { version: '0.12.3', contract: 4 }, app: { version: '0.13.0', contract: 5 } });
    mount({ state: 'mismatch', port: 3700, daemon: { version: '0.12.3', contract: 4 }, app: { version: '0.13.0', contract: 5 } });
    const banner = await screen.findByRole('region', { name: 'The running daemon is another version' });
    expect(banner).toHaveTextContent('contract 4');
    expect(banner).toHaveTextContent('contract 5');
  });
});

describe('a session a VS Code window holds (W16)', () => {
  const held = (): Parameters<typeof world>[1] => ({
    'sessions.load': { ok: false, status: 409, error: 'Conflict', data: { ok: false, error: 'This session is open in VS Code.', code: 'session_held', sessionHeld: HELD } },
    'sessions.get': ok(SAVED),
  });
  const CARD = 'This session is open in a VS Code window';

  it('says the app cannot join it, and shows its saved state read-only with the holder named', async () => {
    world(CONNECTED, held());
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));

    const banner = await screen.findByRole('region', { name: CARD });
    expect(banner).toHaveTextContent(`Since ${new Date(HELD.holder.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} (extension host pid 4242).`);
    expect(banner).toHaveTextContent("The app can't join it there.");
    expect(host.getSnapshot().readOnly).toBe(true);
    expect(screen.getByText('⊡ Read-only · held by VS Code (pid 4242)')).toBeInTheDocument();
    expect(detail()).toHaveTextContent('Lease: held by VS Code (pid 4242) · read-only');
  });

  it('starts a new session here with the held goal in the composer, not sent', async () => {
    const w = world(CONNECTED, held());
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));

    fireEvent.click(within(await screen.findByRole('region', { name: CARD })).getByRole('button', { name: 'Start a new session here' }));

    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message the planner' })).toHaveValue('Ship the parser'));
    expect(host.getSnapshot()).toMatchObject({ held: null, readOnly: false });
    expect(screen.queryByRole('region', { name: CARD })).not.toBeInTheDocument();
    expect(w.daemon.calls('plans.converseMessage')).toEqual([]);
  });

  it('watches read-only on request, reading the saved state again', async () => {
    const w = world(CONNECTED, held());
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));
    const reads = w.daemon.calls('sessions.get').length;

    fireEvent.click(within(await screen.findByRole('region', { name: CARD })).getByRole('button', { name: 'Watch read-only' }));

    await waitFor(() => expect(w.daemon.calls('sessions.get').length).toBeGreaterThan(reads));
  });

  it('shows a refused take over and its reason, and the session stays held', async () => {
    const w = world(CONNECTED, held());
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));

    fireEvent.click(within(await screen.findByRole('region', { name: CARD })).getByRole('button', { name: 'Take over…' }));

    const refusal = await screen.findByRole('region', { name: 'Take over refused' });
    expect(w.confirm).toHaveBeenCalledOnce();
    expect(refusal).toHaveTextContent('VS Code (extension host pid 4242) is still running and holds this session. Close the session there, then take it over again.');
    expect(screen.getByRole('status')).toHaveTextContent('VS Code (extension host pid 4242) is still running');
    expect(screen.getByRole('region', { name: CARD })).toBeInTheDocument();
  });

  it('shows a take over that succeeded', async () => {
    let freed = false;
    const w = world(CONNECTED, {
      ...held(),
      'sessions.load': () => (freed
        ? ok({ ok: true, plan: PLAN, goal: 'Ship the parser' })
        : { ok: false, status: 409, error: 'Conflict', data: { ok: false, error: 'held', code: 'session_held', sessionHeld: HELD } }),
    });
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));
    freed = true;

    fireEvent.click(within(await screen.findByRole('region', { name: CARD })).getByRole('button', { name: 'Take over…' }));

    expect(await screen.findByRole('region', { name: 'Taken over' })).toHaveTextContent('This window now runs the session.');
    expect(screen.queryByRole('region', { name: CARD })).not.toBeInTheDocument();
    expect(w.daemon.calls('sessions.load')).toHaveLength(2);
  });

  it('shows that Refresh ran, and what it found', async () => {
    const w = world(CONNECTED, held());
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));
    const banner = await screen.findByRole('region', { name: CARD });
    expect(banner).not.toHaveTextContent('Checked');

    fireEvent.click(within(banner).getByRole('button', { name: 'Refresh' }));

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Checked again: still held by VS Code (pid 4242).'));
    expect(screen.getByRole('region', { name: CARD })).toHaveTextContent('Checked at');
    expect(w.daemon.calls('sessions.load')).toHaveLength(2);
  });

  it('shows that the read-only chip\'s Refresh ran too', async () => {
    const w = world(CONNECTED, held());
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));
    const banner = await screen.findByRole('region', { name: CARD });
    const chipRefresh = screen.getAllByRole('button', { name: 'Refresh' }).find((button) => !banner.contains(button));
    if (!chipRefresh) throw new Error('no Refresh beside the read-only chip');

    fireEvent.click(chipRefresh);

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Checked again: still held by VS Code (pid 4242).'));
    expect(w.daemon.calls('sessions.load')).toHaveLength(2);
  });
});

describe('a session another Ordewell daemon holds (W16)', () => {
  const SINCE = '2026-11-04T10:00:00.000Z';
  const TUI_HELD = { holder: { hostId: 'h1', pid: 48200, host: { kind: 'daemon', port: 49213, ownerPid: 48120 }, since: SINCE, heartbeatAt: SINCE, runnerGroups: [] } };
  const HOLDER = { port: 49213, pid: 48200, ownerPid: 48120, version: '0.12.3', contract: 1, since: SINCE };
  const heldByTui = { ok: false, status: 409, error: 'Conflict', data: { ok: false, error: 'held', code: 'session_held', sessionHeld: TUI_HELD } } as const;

  it('joins it and names the holder in the header, the status bar and nowhere as a refusal', async () => {
    const w = world(CONNECTED, { 'sessions.load': heldByTui, 'sessions.get': ok(SAVED) });
    w.daemon.joinWith({ ok: true, holder: HOLDER });
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));

    const chip = await screen.findByText('⇄ Joined · TUI pid 48120');
    expect(chip).toHaveAttribute('title', expect.stringContaining('port 49213'));
    expect(chip).toHaveAttribute('title', expect.stringContaining('0.12.3'));
    expect(screen.getByText("Live in the TUI's daemon on port 49213 (pid 48200), shared with the TUI.")).toBeInTheDocument();
    expect(detail()).toHaveTextContent('Joined :49213, v0.12.3 (pid 48200)');
    expect(detail()).toHaveTextContent('Lease: held by TUI (pid 48120) · joined');
    expect(screen.queryByRole('region', { name: /held|VS Code/i })).not.toBeInTheDocument();
    expect(host.getSnapshot().readOnly).toBe(false);
    expect(body()).not.toHaveAttribute('inert');
  });

  it('says the holder has exited, and continues the session here when asked', async () => {
    let held = true;
    const w = world(CONNECTED, { 'sessions.load': () => (held ? heldByTui : ok({ ok: true, plan: PLAN, goal: 'Ship the parser' })), 'sessions.get': ok(SAVED) });
    w.daemon.joinWith({ ok: true, holder: HOLDER });
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));

    held = false;
    w.daemon.joinWith({ ok: false, reason: 'free', message: 'Nothing holds this session now.' });
    act(() => w.daemon.close('s1'));

    const gone = await screen.findByRole('region', { name: 'The TUI that held this session has exited.' });
    expect(gone).toHaveTextContent('Nothing is running it now.');
    // Nothing still claims the holder holds it: the chip and the status bar say it exited.
    expect(screen.getByText('⊡ Read-only · the TUI exited')).toBeInTheDocument();
    expect(detail()).toHaveTextContent('Lease: TUI (pid 48120) exited · read-only');
    expect(detail()).not.toHaveTextContent('held by');
    fireEvent.click(within(gone).getByRole('button', { name: 'Continue here' }));

    await waitFor(() => expect(w.daemon.calls('sessions.load')).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'The TUI that held this session has exited.' })).not.toBeInTheDocument());
    expect(screen.queryByText(/⇄ Joined/)).not.toBeInTheDocument();
  });

  it('names the holder\'s port in the Reconnecting bar while its daemon is away, and offers no Continue here', async () => {
    const w = world(CONNECTED, { 'sessions.load': heldByTui, 'sessions.get': ok(SAVED) });
    w.daemon.joinWith({ ok: true, holder: HOLDER });
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));

    w.daemon.joinWith({ ok: false, reason: 'unreachable', message: 'The daemon that holds this session no longer answers on :49213.' });
    act(() => w.daemon.close('s1'));

    const away = await screen.findByRole('region', { name: "Reconnecting to the TUI's daemon on :49213…" });
    expect(away).not.toHaveTextContent(':3700');
    expect(within(away).queryByRole('button', { name: 'Continue here' })).not.toBeInTheDocument();
    // It goes by itself once the daemon answers: nothing to dismiss, and nothing to lose by accident.
    expect(within(away).queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();

    w.daemon.joinWith({ ok: true, holder: HOLDER });
    await waitFor(() => expect(screen.queryByRole('region', { name: /Reconnecting to the TUI/ })).not.toBeInTheDocument(), { timeout: 15_000 });
  });

  it('names why a join was refused, and keeps the saved state on screen read-only', async () => {
    const message = "The TUI's daemon is 0.9.0 (contract 0); this app speaks contract 1, so it can't join.";
    const w = world(CONNECTED, { 'sessions.load': heldByTui, 'sessions.get': ok(SAVED) });
    w.daemon.joinWith({ ok: false, reason: 'mismatch', message });
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));

    const banner = await screen.findByRole('region', { name: "Can't join the TUI (pid 48120)" });
    expect(banner).toHaveTextContent(message);
    expect(within(banner).getByRole('button', { name: 'Watch read-only' })).toBeInTheDocument();
    expect(host.getSnapshot().readOnly).toBe(true);
    expect(detail()).toHaveTextContent('Lease: held by TUI (pid 48120) · read-only');
  });

  it('says a release without desktop join support cannot be joined, then offers Continue here once it exits', async () => {
    let held = true;
    const message = "The TUI's daemon is Ordewell 0.12.6, started by a release without desktop join support, so this app can't join it. Quit it and choose Continue here to carry the session on, or update Ordewell.";
    const w = world(CONNECTED, {
      'sessions.load': () => (held ? heldByTui : ok({ ok: true, plan: PLAN, goal: 'Ship the parser' })),
      'sessions.get': ok(SAVED),
    });
    w.daemon.joinWith(() => (held
      ? { ok: false, reason: 'mismatch', message }
      : { ok: false, reason: 'free', message: 'Nothing holds this session now.' }));
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));

    const refused = await screen.findByRole('region', { name: "Can't join the TUI (pid 48120)" });
    expect(refused).toHaveTextContent('without desktop join support');
    expect(refused).toHaveTextContent('update Ordewell');
    expect(host.getSnapshot().readOnly).toBe(true);

    held = false;
    const gone = await screen.findByRole('region', { name: 'The TUI that held this session has exited.' }, { timeout: 15_000 });
    fireEvent.click(within(gone).getByRole('button', { name: 'Continue here' }));

    await waitFor(() => expect(w.daemon.calls('sessions.load')).toHaveLength(2));
    expect(host.getSnapshot().readOnly).toBe(false);
  });
});

describe('the restored-session banner', () => {
  const RESUMED = {
    message: 'unused: the banner words the result itself',
    result: {
      landed: [{ id: 'a', ref: '#1', title: 'Read the auth module' }],
      continued: [{ id: 'b', ref: '#2', title: 'Add the login button' }],
      queued: [{ id: 'd', ref: '#4', title: 'Write the docs' }],
      started: [{ id: 'c', ref: '#3', title: 'Write the tests' }],
      left: [],
    },
  };
  const LEFT = {
    landed: [],
    continued: [],
    started: [{ id: 'c', ref: '#3', title: 'Write the tests' }],
    left: [
      { id: 'd', ref: '#4', title: 'Run the migration', kind: 'script', reason: 'It was cut off when Ordewell stopped, and a script is never run again by itself: look at what it did, then retry it or mark it complete.' },
      { id: 'e', ref: '#5', title: 'Deploy the preview', kind: 'ops', reason: 'It was cut off while it worked beyond your checkout: look at what it did, then retry it or mark it complete.' },
    ],
  };
  const restored = (answers: Parameters<typeof world>[1]) => world(CONNECTED, {
    'sessions.get': ok(SAVED),
    'sessions.load': ok({ ok: true, plan: PLAN, goal: 'Ship the parser' }),
    ...answers,
  });

  it('says the run is not finished, and resumes it through resume_run', async () => {
    const w = restored({ 'plans.resumeRun': ok(RESUMED) });
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));

    const banner = await screen.findByRole('region', { name: 'This run is not finished' });
    expect(banner).toHaveTextContent('Resume run goes on with what was cut off and what has not started.');
    fireEvent.click(within(banner).getByRole('button', { name: 'Resume run' }));
    await waitFor(() => expect(w.daemon.calls('plans.resumeRun')).toHaveLength(1));
    expect(w.daemon.calls('plans.resumeRun')[0]?.[0]).toMatchObject({ sessionId: 's1', workspace: WORKSPACE });
    expect(w.daemon.calls('plans.execute')).toHaveLength(0);
    await waitFor(() => expect(screen.queryByRole('region', { name: 'This run is not finished' })).not.toBeInTheDocument());
  });

  it.each<[string, Array<Partial<SurfaceTask> & { id: string }>, boolean]>([
    ['every task passed', [{ id: 't1', status: 'completed' }, { id: 't2', status: 'skipped' }], false],
    ['one failed for a reason of its own, with nothing behind it', [{ id: 't1', status: 'completed' }, { id: 't2', status: 'failed' }], false],
    ['one was cut off', [{ id: 't1', status: 'completed' }, { id: 't2', status: 'failed', verdict: { outcome: 'fail', reason: 'It was interrupted when Ordewell stopped, and nothing is running it now.', checks: [], decidedAt: '2026-11-03T09:00:00.000Z' } }], true],
    ['one has not started', [{ id: 't1', status: 'completed' }, { id: 't2', status: 'pending' }], true],
  ])('where %s, says so only if something is left to do', async (_what, tasks, said) => {
    restored({ 'sessions.load': ok({ ok: true, plan: surfacePlan(tasks.map((one, i) => surfaceTask({ order: i + 1, title: `Task ${i + 1}`, ...one })), 'completed'), goal: 'Ship the parser' }) });
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));
    expect(host.getSnapshot().restored).toBe(said);
    expect(screen.queryAllByRole('region', { name: 'This run is not finished' })).toHaveLength(said ? 1 : 0);
    expect(screen.queryAllByRole('button', { name: 'Resume run' })).toHaveLength(said ? 1 : 0);
  });

  it('goes once the run goes on, however it was started', async () => {
    const w = restored({});
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));
    await screen.findByRole('region', { name: 'This run is not finished' });
    await act(async () => { w.daemon.push('s1', { type: 'connected', sessionId: 's1' }, {
      type: 'run_snapshot', sessionId: 's1', stream: 'd1', seq: 0,
      view: { tasks: PLAN.tasks, runMerge: null, handoff: null, mergeResult: null, activity: { starting: false, running: true, scheduled: true, resumable: false, advancesOnItsOwn: true } },
    }); });
    await waitFor(() => expect(screen.queryByRole('region', { name: 'This run is not finished' })).not.toBeInTheDocument());
  });

  it('names what waits for the user and what they had stopped, which it left as they were', async () => {
    const left = [
      { id: 'w', ref: '#6', title: 'Pick a region', kind: 'waiting', reason: 'It was waiting for you.' },
      { id: 's', ref: '#7', title: 'Old spike', kind: 'stopped', reason: 'It stays stopped.' },
    ];
    restored({ 'plans.resumeRun': ok({ message: '', result: { landed: [], continued: [], started: [], left } }) });
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));
    fireEvent.click(within(await screen.findByRole('region', { name: 'This run is not finished' })).getByRole('button', { name: 'Resume run' }));

    const banner = await screen.findByRole('region', { name: 'Tasks left for you' });
    expect(banner).toHaveTextContent('#6 Pick a region (waiting for you): It was waiting for you.');
    expect(banner).toHaveTextContent('#7 Old spike (stopped): It stays stopped.');
  });

  it('shows what was landed, continued in its saved session and started', async () => {
    restored({ 'plans.resumeRun': ok(RESUMED) });
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));
    fireEvent.click(within(await screen.findByRole('region', { name: 'This run is not finished' })).getByRole('button', { name: 'Resume run' }));

    const done = await screen.findByRole('region', { name: 'Run resumed' });
    expect(done).toHaveTextContent('Landed: #1 Read the auth module');
    expect(done).toHaveTextContent('Continued in its saved session: #2 Add the login button');
    expect(done).toHaveTextContent('Continues once a running task ends: #4 Write the docs.');
    expect(done).toHaveTextContent('Started: #3 Write the tests');
    expect(done).not.toHaveTextContent('Not re-run');
    expect(done.textContent).not.toContain('\u2014');
    fireEvent.click(within(done).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Run resumed' })).not.toBeInTheDocument());
  });

  it.each([
    ['takes Run resumed away once that run ends', ok(RESUMED), 'Run resumed', false],
    ['leaves the tasks that wait for the person once that run ends', ok({ message: '', result: LEFT }), 'Run resumed, with tasks left for you', true],
  ])('%s', async (_what, answer, name, stays) => {
    const w = restored({ 'plans.resumeRun': answer });
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));
    fireEvent.click(within(await screen.findByRole('region', { name: 'This run is not finished' })).getByRole('button', { name: 'Resume run' }));
    await screen.findByRole('region', { name });
    let seq = 0;
    const run = (on: boolean) => act(async () => { w.daemon.push('s1', { type: 'connected', sessionId: 's1' }, {
      type: 'run_snapshot', sessionId: 's1', stream: 'd1', seq: seq++,
      view: { tasks: PLAN.tasks, runMerge: null, handoff: null, mergeResult: null, activity: { starting: false, running: on, scheduled: on, resumable: false, advancesOnItsOwn: on } },
    }); });
    await run(false);
    expect(screen.getByRole('region', { name })).toBeInTheDocument();
    await run(true);
    expect(screen.getByRole('region', { name })).toBeInTheDocument();
    await run(false);
    expect(screen.queryAllByRole('region', { name })).toHaveLength(stays ? 1 : 0);
  });

  it('removes the Resume run outcome when the user opens another session', async () => {
    restored({ 'plans.resumeRun': ok(RESUMED) });
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));
    fireEvent.click(within(await screen.findByRole('region', { name: 'This run is not finished' })).getByRole('button', { name: 'Resume run' }));
    await screen.findByRole('region', { name: 'Run resumed' });

    await act(() => host.open('s2'));

    expect(screen.queryByRole('region', { name: 'Run resumed' })).not.toBeInTheDocument();
  });

  it.each([
    ['a successful reply', ok(RESUMED)],
    ['a reply from an older daemon', { ok: false, status: 404, error: 'Not Found', data: '404 Not Found' }],
  ] as const)('ignores %s to Resume run after switching sessions', async (_label, answer) => {
    let reply!: (result: DaemonCallResult) => void;
    const pending = new Promise<DaemonCallResult>((resolve) => { reply = resolve; });
    const w = restored({ 'plans.resumeRun': pending });
    const { host } = mount(CONNECTED);
    const handle = vi.spyOn(host, 'handle');
    await act(() => host.open('s1'));
    fireEvent.click(within(await screen.findByRole('region', { name: 'This run is not finished' })).getByRole('button', { name: 'Resume run' }));
    await waitFor(() => expect(w.daemon.calls('plans.resumeRun')).toHaveLength(1));

    await act(() => host.open('s2'));
    await act(async () => { reply(answer); });

    expect(screen.queryByRole('region', { name: 'Run resumed' })).not.toBeInTheDocument();
    expect(handle).not.toHaveBeenCalledWith({ type: 'sendSystemCommand', command: 'executePlan' });
  });

  it('lists the tasks it did not re-run with their reasons, each with a way to open it', async () => {
    restored({ 'plans.resumeRun': ok({ message: '', result: LEFT }) });
    const { host } = mount(CONNECTED);
    const openTask = vi.spyOn(host, 'openTask');
    await act(() => host.open('s1'));
    fireEvent.click(within(await screen.findByRole('region', { name: 'This run is not finished' })).getByRole('button', { name: 'Resume run' }));

    const done = await screen.findByRole('region', { name: 'Run resumed, with tasks left for you' });
    expect(done).toHaveTextContent('Not re-run');
    expect(done).toHaveTextContent('#4 Run the migration (script)');
    expect(done).toHaveTextContent('a script is never run again by itself');
    expect(done).toHaveTextContent('#5 Deploy the preview (ops)');
    expect(done).toHaveTextContent('beyond your checkout');
    fireEvent.click(within(done).getByRole('button', { name: 'Open #5' }));
    expect(openTask).toHaveBeenCalledWith('e', 'chat');
  });

  it('says nothing started when a dirty checkout held the run, never that tasks started', async () => {
    const blocked = 'Nothing started: your checkout has uncommitted changes. Stash them, or run without isolation.';
    restored({ 'plans.resumeRun': ok({ message: blocked, result: { landed: [], continued: [], started: [], left: [], blocked } }) });
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));
    fireEvent.click(within(await screen.findByRole('region', { name: 'This run is not finished' })).getByRole('button', { name: 'Resume run' }));

    const held = await screen.findByRole('region', { name: 'Run not started' });
    expect(held).toHaveTextContent(blocked);
    expect(held).not.toHaveTextContent('Started:');
    expect(screen.queryByRole('region', { name: 'Nothing to resume' })).not.toBeInTheDocument();
  });

  it('says so when there was nothing to resume', async () => {
    restored({ 'plans.resumeRun': ok({ message: 'Nothing was left to resume.', result: { landed: [], continued: [], started: [], left: [] } }) });
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));
    fireEvent.click(within(await screen.findByRole('region', { name: 'This run is not finished' })).getByRole('button', { name: 'Resume run' }));
    expect(await screen.findByRole('region', { name: 'Nothing to resume' })).toHaveTextContent('Nothing was left to resume.');
  });

  it('shows the daemon\'s refusal and keeps the way to try again', async () => {
    const w = restored({ 'plans.resumeRun': { ok: false, status: 400, error: 'Bad Request', data: { error: 'A planner turn is under way.', code: 'refused' } } });
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));
    fireEvent.click(within(await screen.findByRole('region', { name: 'This run is not finished' })).getByRole('button', { name: 'Resume run' }));

    const refused = await screen.findByRole('region', { name: 'Resume run refused' });
    expect(refused).toHaveTextContent('A planner turn is under way.');
    expect(w.daemon.calls('plans.execute')).toHaveLength(0);
  });

  it('falls back to starting the run when an older daemon has no resume route', async () => {
    const w = restored({ 'plans.resumeRun': { ok: false, status: 404, error: 'Not Found', data: '404 Not Found' } });
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));
    fireEvent.click(within(await screen.findByRole('region', { name: 'This run is not finished' })).getByRole('button', { name: 'Resume run' }));

    await waitFor(() => expect(w.daemon.calls('plans.execute')).toHaveLength(1));
    expect(screen.queryByRole('region', { name: 'Resume run refused' })).not.toBeInTheDocument();
  });

  it('can be dismissed without resuming anything', async () => {
    const w = world(CONNECTED, {
      'sessions.get': ok(SAVED),
      'sessions.load': ok({ ok: true, plan: PLAN, goal: 'Ship the parser' }),
    });
    const { host } = mount(CONNECTED);
    await act(() => host.open('s1'));
    const banner = await screen.findByRole('region', { name: 'This run is not finished' });
    fireEvent.click(within(banner).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'This run is not finished' })).not.toBeInTheDocument());
    expect(w.daemon.calls('plans.execute')).toHaveLength(0);
  });
});
