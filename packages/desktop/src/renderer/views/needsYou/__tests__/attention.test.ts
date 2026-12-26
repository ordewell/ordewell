// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Escalation } from '@ordewell/core';
import { IDLE_ACTIVITY } from '@ordewell/core/plan-utils';
import { FrameStore } from '../../../frame/store';
import { DaemonHost, daemonHost, resetDaemonHosts } from '../../../session/DaemonHost';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from '../../../session/__tests__/fakeDaemon';
import { checkAgain } from '../../../session/holder';
import { PLANNER_TAB } from '../../../frame/layout';
import { IDLE_LIST_MS, LIVE_LIST_MS, subscribeSessionList } from '../../plan/useSessionList';
import { startAttention } from '../attention';

const WORKSPACE = '/work/acme';
const HELD_BY = {
  ok: false,
  status: 409,
  error: 'Conflict',
  data: {
    ok: false,
    error: 'held',
    code: 'session_held',
    sessionHeld: {
      holder: {
        hostId: 'v1',
        pid: 1,
        host: { kind: 'vscode' },
        since: '2026-01-01T00:00:00.000Z',
        heartbeatAt: '2026-01-01T00:00:00.000Z',
        runnerGroups: [],
      },
    },
  },
} as const;
const RUNNING_PLAN = surfacePlan([
  surfaceTask({ id: 't1', order: 1, title: 'Read the auth module', assignedRunner: 'claude-code' }),
], 'running');

const EXISTING_WAIT: Escalation = {
  id: 'approval:t1:1:a1',
  kind: 'approval',
  task: { id: 't1', ref: '#1', title: 'Read the auth module' },
  attempt: 1,
  approval: 'a1',
  reason: 'Needs approval',
  options: [{ id: 'allow', label: 'Allow' }],
};

const NEW_WAIT: Escalation = {
  id: 'approval:t1:1:a2',
  kind: 'approval',
  task: { id: 't1', ref: '#1', title: 'Read the auth module' },
  attempt: 1,
  approval: 'a2',
  reason: 'Needs second approval',
  options: [{ id: 'allow', label: 'Allow' }],
};

const LIVE_RUN = {
  tasks: RUNNING_PLAN.tasks,
  runMerge: null,
  handoff: null,
  mergeResult: null,
  activity: { ...IDLE_ACTIVITY, running: true },
  escalations: [],
};

const WAITING_RUN = {
  tasks: RUNNING_PLAN.tasks,
  runMerge: null,
  handoff: null,
  mergeResult: null,
  activity: { ...IDLE_ACTIVITY, running: true },
  escalations: [EXISTING_WAIT],
};

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function attachNotify() {
  const show = vi.fn(async () => ({ ok: true }));
  const setBadge = vi.fn(async () => undefined);
  const onClick = vi.fn(() => () => undefined);
  Object.assign(window.ordewell, { notify: { show, setBadge, onClick } });
  return { show, setBadge, onClick };
}

let offs: Array<() => void> = [];
afterEach(() => {
  for (const off of offs) off();
  offs = [];
  vi.useRealTimers();
  delete (document as { visibilityState?: unknown }).visibilityState;
  resetDaemonHosts();
});

describe('startAttention', () => {
  it('does not notify Run ended when switching sessions or opening a new session while a run is live', async () => {
    const daemon = fakeDaemon({
      'sessions.load': (params) => ok({
        ok: true,
        plan: params?.id === 's1' ? RUNNING_PLAN : surfacePlan([], 'approved'),
        goal: params?.id === 's1' ? 'Add SSO login' : 'Other session',
      }),
    });
    const notify = attachNotify();
    const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
    const host = daemonHost(WORKSPACE);

    await host.open('s1');
    daemon.push(
      's1',
      { type: 'connected', sessionId: 's1' },
      { type: 'run_snapshot', sessionId: 's1', view: LIVE_RUN, stream: 'd1', seq: 0 },
    );
    await tick();

    offs.push(startAttention(store.api, host));
    notify.show.mockClear();

    host.newSession();
    await tick();
    expect(notify.show).not.toHaveBeenCalled();

    await host.open('s1');
    daemon.push(
      's1',
      { type: 'connected', sessionId: 's1' },
      { type: 'run_snapshot', sessionId: 's1', view: LIVE_RUN, stream: 'd1', seq: 1 },
    );
    await tick();
    notify.show.mockClear();

    await host.open('s2');
    await tick();
    expect(notify.show).not.toHaveBeenCalled();
  });

  it('stays quiet for waits already present when opening a session and notifies for new waits after that', async () => {
    const daemon = fakeDaemon({
      'sessions.load': ok({ ok: true, plan: RUNNING_PLAN, goal: 'Add SSO login' }),
    });
    const notify = attachNotify();
    const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
    const host = daemonHost(WORKSPACE);

    offs.push(startAttention(store.api, host));
    notify.show.mockClear();

    await host.open('s1');
    daemon.push(
      's1',
      { type: 'connected', sessionId: 's1' },
      { type: 'run_snapshot', sessionId: 's1', view: WAITING_RUN, stream: 'd1', seq: 0 },
    );
    await tick();
    expect(notify.show).not.toHaveBeenCalled();

    daemon.push(
      's1',
      {
        type: 'run_snapshot',
        sessionId: 's1',
        view: { ...WAITING_RUN, escalations: [EXISTING_WAIT, NEW_WAIT] },
        stream: 'd1',
        seq: 1,
      },
    );
    await tick();
    expect(notify.show).toHaveBeenCalledTimes(1);
    expect(notify.show).toHaveBeenCalledWith(expect.objectContaining({
      id: NEW_WAIT.id,
      sessionId: 's1',
      taskId: 't1',
    }));

    const below: Escalation = { ...NEW_WAIT, id: 'checkpoint:below:1', reason: 'Checkpoint: Which separator?', plan: { sessionId: 'nested', node: '1/2', titles: ['Reports', 'CSV writer'] } };
    daemon.push('s1', { type: 'run_snapshot', sessionId: 's1', view: { ...WAITING_RUN, escalations: [EXISTING_WAIT, NEW_WAIT, below] }, stream: 'd1', seq: 2 });
    await tick();
    expect(notify.show).toHaveBeenLastCalledWith(expect.objectContaining({ taskId: 't1', childId: 'nested', body: 'In plan 1/2: Reports › CSV writer. Checkpoint: Which separator?' }));
  });

  it('says that a runner waits, and never its question, which a locked screen would show', async () => {
    const daemon = fakeDaemon({ 'sessions.load': ok({ ok: true, plan: RUNNING_PLAN, goal: 'Add SSO login' }) });
    const notify = attachNotify();
    const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
    const host = daemonHost(WORKSPACE);
    offs.push(startAttention(store.api, host));
    await host.open('s1');
    daemon.push('s1', { type: 'connected', sessionId: 's1' }, { type: 'run_snapshot', sessionId: 's1', view: LIVE_RUN, stream: 'd1', seq: 0 });
    await tick();
    notify.show.mockClear();
    const asks: Escalation = { ...NEW_WAIT, id: 'input:t1:1', kind: 'input', reason: 'Waiting for your input.', question: { ask: 'Is hunter2 right?', whole: 'I read hunter2. Is hunter2 right?' } };
    daemon.push('s1', { type: 'run_snapshot', sessionId: 's1', view: { ...LIVE_RUN, escalations: [asks] }, stream: 'd1', seq: 1 });
    await tick();
    expect(notify.show).toHaveBeenCalledWith(expect.objectContaining({ id: 'input:t1:1', body: 'Waiting for your input.' }));
    expect(JSON.stringify(notify.show.mock.calls)).not.toContain('hunter2');
  });

  it('leaves a failure the planner is on out of the count, and notifies of it once, when it is left to the person', async () => {
    const daemon = fakeDaemon({ 'sessions.load': ok({ ok: true, plan: RUNNING_PLAN, goal: 'Add SSO login' }) });
    const notify = attachNotify();
    const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
    const host = daemonHost(WORKSPACE);
    offs.push(startAttention(store.api, host));
    await host.open('s1');
    let seq = 0;
    const show = async (...escalations: Escalation[]): Promise<void> => {
      daemon.push('s1', { type: 'run_snapshot', sessionId: 's1', view: { ...WAITING_RUN, escalations }, stream: 'd1', seq: seq++ });
      await tick();
    };
    daemon.push('s1', { type: 'connected', sessionId: 's1' });
    await show(EXISTING_WAIT, { ...NEW_WAIT, withPlanner: true });
    expect(store.getSnapshot().needsYou).toBe(1);
    expect(notify.show).not.toHaveBeenCalled();

    await show(EXISTING_WAIT, NEW_WAIT);
    expect(store.getSnapshot().needsYou).toBe(2);
    expect(notify.show).toHaveBeenCalledTimes(1);

    // Taken up and left again, it is the same wait.
    await show(EXISTING_WAIT, { ...NEW_WAIT, withPlanner: true });
    await show(EXISTING_WAIT, NEW_WAIT);
    expect(notify.show).toHaveBeenCalledTimes(1);
  });

  it('still notifies when a live run genuinely stops in the open session', async () => {
    const daemon = fakeDaemon({
      'sessions.load': ok({ ok: true, plan: surfacePlan(RUNNING_PLAN.tasks, 'approved'), goal: 'Add SSO login' }),
    });
    const notify = attachNotify();
    const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
    const host = daemonHost(WORKSPACE);

    await host.open('s1');
    daemon.push(
      's1',
      { type: 'connected', sessionId: 's1' },
      { type: 'run_snapshot', sessionId: 's1', view: LIVE_RUN, stream: 'd1', seq: 0 },
    );
    await tick();

    offs.push(startAttention(store.api, host));
    notify.show.mockClear();

    daemon.push(
      's1',
      { type: 'run_snapshot', sessionId: 's1', view: { ...LIVE_RUN, activity: IDLE_ACTIVITY }, stream: 'd1', seq: 1 },
    );
    await tick();
    expect(notify.show).toHaveBeenCalledTimes(1);
    expect(notify.show).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Run ended',
      body: 'Add SSO login is no longer running.',
      sessionId: 's1',
    }));
  });

  it('does not notify Run ended when the session already shown is opened again while its run is live, and still notifies its end', async () => {
    const daemon = fakeDaemon({
      'sessions.load': ok({ ok: true, plan: surfacePlan(RUNNING_PLAN.tasks, 'approved'), goal: 'Add SSO login' }),
    });
    const notify = attachNotify();
    const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
    const host = daemonHost(WORKSPACE);

    await host.open('s1');
    daemon.push(
      's1',
      { type: 'connected', sessionId: 's1' },
      { type: 'run_snapshot', sessionId: 's1', view: LIVE_RUN, stream: 'd1', seq: 0 },
    );
    await tick();

    offs.push(startAttention(store.api, host));
    notify.show.mockClear();

    await host.open('s1');
    daemon.push(
      's1',
      { type: 'connected', sessionId: 's1' },
      { type: 'run_snapshot', sessionId: 's1', view: LIVE_RUN, stream: 'd2', seq: 0 },
    );
    await tick();
    expect(notify.show).not.toHaveBeenCalled();

    daemon.push(
      's1',
      { type: 'run_snapshot', sessionId: 's1', view: { ...LIVE_RUN, activity: IDLE_ACTIVITY }, stream: 'd2', seq: 1 },
    );
    await tick();
    expect(notify.show).toHaveBeenCalledTimes(1);
    expect(notify.show).toHaveBeenCalledWith(expect.objectContaining({ title: 'Run ended', sessionId: 's1' }));
  });

  it('does not notify Run ended when Check again reopens a held session whose run is live', async () => {
    fakeDaemon({
      'sessions.load': HELD_BY,
      'sessions.get': () => ok({
        meta: { id: 's1', goal: 'Add SSO login' },
        plan: RUNNING_PLAN,
        run: LIVE_RUN,
      }),
    });
    const notify = attachNotify();
    const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
    const host = new DaemonHost(WORKSPACE, async () => null, { watchMs: 60_000 });
    offs.push(() => host.dispose());

    await host.open('s1');
    await tick();
    offs.push(startAttention(store.api, host));
    notify.show.mockClear();

    expect(await checkAgain(host, 's1')).toMatch(/^Checked again/);
    await tick();
    expect(notify.show).not.toHaveBeenCalled();
  });

  it('notifies the first wait when a held read-only session starts running after being opened', async () => {
    const saved: { run?: typeof WAITING_RUN } = {};
    fakeDaemon({
      'sessions.load': HELD_BY,
      'sessions.get': () => ok({
        meta: { id: 's1', goal: 'Add SSO login' },
        plan: surfacePlan([], 'approved'),
        ...(saved.run ? { run: saved.run } : {}),
      }),
    });
    const notify = attachNotify();
    const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
    const host = new DaemonHost(WORKSPACE, async () => null, { watchMs: 20 });
    offs.push(() => host.dispose());

    await host.open('s1');
    offs.push(startAttention(store.api, host));
    notify.show.mockClear();

    saved.run = WAITING_RUN;
    await vi.waitFor(() => {
      expect(notify.show).toHaveBeenCalledWith(expect.objectContaining({
        id: EXISTING_WAIT.id,
        sessionId: 's1',
        taskId: 't1',
      }));
    });
  });

  it('stays quiet for waits already present when opening a held read-only session', async () => {
    let run = WAITING_RUN;
    fakeDaemon({
      'sessions.load': HELD_BY,
      'sessions.get': () => ok({
        meta: { id: 's1', goal: 'Add SSO login' },
        plan: { ...RUNNING_PLAN, pendingTasks: RUNNING_PLAN.tasks },
        run,
      }),
    });
    const notify = attachNotify();
    const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
    const host = new DaemonHost(WORKSPACE, async () => null, { watchMs: 20 });
    offs.push(() => host.dispose());

    offs.push(startAttention(store.api, host));
    notify.show.mockClear();

    await host.open('s1');
    await tick();
    expect(notify.show).not.toHaveBeenCalled();

    run = { ...WAITING_RUN, escalations: [EXISTING_WAIT, NEW_WAIT] };
    await vi.waitFor(() => {
      expect(notify.show).toHaveBeenCalledTimes(1);
      expect(notify.show).toHaveBeenCalledWith(expect.objectContaining({
        id: NEW_WAIT.id,
        sessionId: 's1',
        taskId: 't1',
      }));
    });
  });

  type SessionsLoad = (params: { id?: string } | undefined) => ReturnType<typeof ok> | typeof SERVER_ERROR;
  const SERVER_ERROR = { ok: false, status: 500, error: 'Internal Server Error' } as const;

  describe('a click on a notification', () => {
    async function shownInAnotherSession(load: SessionsLoad) {
      fakeDaemon({ 'sessions.load': load });
      const notify = attachNotify();
      const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
      const host = daemonHost(WORKSPACE);
      await host.open('s2');
      offs.push(startAttention(store.api, host));
      const [[click]] = notify.onClick.mock.calls as unknown as [[(click: { sessionId?: string; taskId?: string; childId?: string }) => void]];
      const open = vi.spyOn(host, 'open');
      const reveal = vi.spyOn(host, 'revealTask');
      const openTab = vi.spyOn(store.api, 'openTab');
      return { host, click, open, reveal, openTab };
    }
    const loads = (params: { id?: string } | undefined) => ok({
      ok: true,
      plan: params?.id === 's1' ? RUNNING_PLAN : surfacePlan([], 'approved'),
      goal: params?.id === 's1' ? 'Add SSO login' : 'Other session',
    });

    it('opens the session it came from, then shows its task', async () => {
      const { host, click, open, reveal, openTab } = await shownInAnotherSession(loads);

      click({ sessionId: 's1', taskId: 't1' });

      await vi.waitFor(() => expect(reveal).toHaveBeenCalledWith('t1'));
      expect(open).toHaveBeenCalledWith('s1');
      expect(host.sessionId).toBe('s1');
      expect(openTab).not.toHaveBeenCalled();
    });

    it('opens a wait below the root in the plan that holds its task', async () => {
      const { host, click, reveal } = await shownInAnotherSession(loads);
      const handle = vi.spyOn(host, 'handle').mockResolvedValue(undefined);

      click({ sessionId: 's1', taskId: 't1', childId: 'nested' });

      await vi.waitFor(() => expect(handle).toHaveBeenCalledWith({ type: 'openChild', childId: 'nested', taskId: 't1' }));
      expect(host.sessionId).toBe('s1');
      expect(reveal).not.toHaveBeenCalled();
    });

    it('opens the session it came from, then its planner, for a run that ended', async () => {
      const { host, click, open, openTab } = await shownInAnotherSession(loads);

      click({ sessionId: 's1' });

      await vi.waitFor(() => expect(openTab).toHaveBeenCalledWith(PLANNER_TAB));
      expect(open).toHaveBeenCalledWith('s1');
      expect(host.sessionId).toBe('s1');
    });

    it('stays in the session shown when it came from that session', async () => {
      const { click, open, reveal } = await shownInAnotherSession(loads);

      click({ sessionId: 's2', taskId: 't1' });

      expect(reveal).toHaveBeenCalledWith('t1');
      expect(open).not.toHaveBeenCalled();
    });

    it('shows no task when its session cannot be opened', async () => {
      const { host, click, open, reveal } = await shownInAnotherSession((params) =>
        params?.id === 's1' ? SERVER_ERROR : loads(params));

      click({ sessionId: 's1', taskId: 't1' });

      await vi.waitFor(() => expect(open).toHaveBeenCalledWith('s1'));
      await tick();
      expect(host.sessionId).toBe('s2');
      expect(reveal).not.toHaveBeenCalled();
    });
  });

  describe('background sessions', () => {
    const listedSession = (id: string, goal: string, needsYou?: { count: number; failed?: true }) => ({
      id,
      goal,
      status: 'running',
      taskCount: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      ...(needsYou ? { needsYou } : {}),
    });

    it('includes background session waits in the title count and badge without double-counting the open session', async () => {
      const daemon = fakeDaemon({
        'sessions.load': ok({ ok: true, plan: RUNNING_PLAN, goal: 'Open session' }),
        'sessions.list': () => ok([
          listedSession('s1', 'Open session', { count: 1 }),
          listedSession('s2', 'Background billing', { count: 2 }),
        ]),
      });
      const notify = attachNotify();
      const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
      const host = daemonHost(WORKSPACE);

      await host.open('s1');
      daemon.push(
        's1',
        { type: 'connected', sessionId: 's1' },
        { type: 'run_snapshot', sessionId: 's1', view: WAITING_RUN, stream: 'd1', seq: 0 },
      );
      await tick();

      offs.push(startAttention(store.api, host, { pollMs: 20 }));

      await vi.waitFor(() => {
        expect(store.getSnapshot().needsYou).toBe(3);
      });
      expect(notify.setBadge).toHaveBeenLastCalledWith(3);
      // Baseline waits already present at startup do not spam notifications.
      expect(notify.show).not.toHaveBeenCalled();
    });

    it('notifies once when a background session newly needs you, stays quiet on later polls, and opens it on click', async () => {
      const bg: { needsYou?: { count: number; failed?: true } } = {};
      fakeDaemon({
        'sessions.load': (params) => ok({
          ok: true,
          plan: RUNNING_PLAN,
          goal: params?.id === 's2' ? 'Background billing' : 'Open session',
        }),
        'sessions.list': () => ok([
          listedSession('s1', 'Open session'),
          listedSession('s2', 'Background billing', bg.needsYou),
        ]),
      });
      const notify = attachNotify();
      const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
      const host = daemonHost(WORKSPACE);

      await host.open('s1');
      offs.push(startAttention(store.api, host, { pollMs: 15 }));
      await tick();
      expect(store.getSnapshot().needsYou).toBe(0);
      expect(notify.show).not.toHaveBeenCalled();

      bg.needsYou = { count: 1 };
      await vi.waitFor(() => {
        expect(store.getSnapshot().needsYou).toBe(1);
        expect(notify.show).toHaveBeenCalledTimes(1);
      });
      expect(notify.setBadge).toHaveBeenLastCalledWith(1);
      expect(notify.show).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Background billing needs you',
        sessionId: 's2',
      }));

      // Subsequent polls with the same count do not raise duplicate notifications.
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(notify.show).toHaveBeenCalledTimes(1);

      // Clicking the notification opens the background session and avoids double-counting it.
      const [[click]] = notify.onClick.mock.calls as unknown as [[(click: { sessionId?: string; taskId?: string }) => void]];
      const [shown] = notify.show.mock.calls[0] as unknown as [{ sessionId?: string }];
      click({ sessionId: shown.sessionId });

      await vi.waitFor(() => expect(host.sessionId).toBe('s2'));
      expect(store.getSnapshot().needsYou).toBe(0);
    });

    it('does not notify when switching away from a session whose wait was already open, and re-notifies after clearing', async () => {
      let rows = [
        listedSession('s1', 'First session', { count: 1 }),
        listedSession('s2', 'Second session'),
      ];
      const daemon = fakeDaemon({
        'sessions.load': (params) => ok({
          ok: true,
          plan: RUNNING_PLAN,
          goal: params?.id === 's1' ? 'First session' : 'Second session',
        }),
        'sessions.list': () => ok(rows),
      });
      const notify = attachNotify();
      const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
      const host = daemonHost(WORKSPACE);

      await host.open('s1');
      daemon.push(
        's1',
        { type: 'connected', sessionId: 's1' },
        { type: 'run_snapshot', sessionId: 's1', view: WAITING_RUN, stream: 'd1', seq: 0 },
      );
      await tick();

      offs.push(startAttention(store.api, host, { pollMs: 15 }));
      await tick();
      notify.show.mockClear();

      // Switch to s2: s1's already-seen wait stays in the count but does not fire a new notification.
      await host.open('s2');
      await new Promise((resolve) => setTimeout(resolve, 45));
      expect(store.getSnapshot().needsYou).toBe(1);
      expect(notify.show).not.toHaveBeenCalled();

      // Once s1 clears and later gets a fresh wait, it raises one new notification.
      rows = [
        listedSession('s1', 'First session'),
        listedSession('s2', 'Second session'),
      ];
      await vi.waitFor(() => expect(store.getSnapshot().needsYou).toBe(0));

      rows = [
        listedSession('s1', 'First session', { count: 1 }),
        listedSession('s2', 'Second session'),
      ];
      await vi.waitFor(() => expect(notify.show).toHaveBeenCalledTimes(1));
      expect(notify.show).toHaveBeenCalledWith(expect.objectContaining({
        title: 'First session needs you',
        sessionId: 's1',
      }));
    });

    it('shares one sessions.list poller with the sidebar and polls at the idle cadence while hidden', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let visibility: DocumentVisibilityState = 'visible';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });

      const daemon = fakeDaemon({
        'sessions.load': ok({ ok: true, plan: RUNNING_PLAN, goal: 'Open session' }),
        'sessions.list': () => ok([
          listedSession('s1', 'Open session'),
          listedSession('s2', 'Background billing', { count: 1 }),
        ]),
      });
      attachNotify();
      const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
      const host = daemonHost(WORKSPACE);
      await host.open('s1');

      const sidebarSnapshots: number[] = [];
      const sidebarSub = subscribeSessionList(WORKSPACE, {
        ownId: 's1',
        onChange: (snap) => { if (Array.isArray(snap.sidebar)) sidebarSnapshots.push(snap.sidebar.length); },
      });
      offs.push(() => sidebarSub.unsubscribe());
      offs.push(startAttention(store.api, host));

      await vi.waitFor(() => expect(store.getSnapshot().needsYou).toBe(1));
      expect(sidebarSnapshots.length).toBeGreaterThanOrEqual(1);

      // With both attention and the sidebar subscribed, one live interval issues one read, not two.
      const beforeVisible = daemon.calls('sessions.list').length;
      await vi.advanceTimersByTimeAsync(LIVE_LIST_MS);
      expect(daemon.calls('sessions.list').length - beforeVisible).toBe(1);

      // Even after the sidebar unmounts, attention keeps polling while hidden at IDLE_LIST_MS (not LIVE_LIST_MS).
      sidebarSub.unsubscribe();
      visibility = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
      const beforeHidden = daemon.calls('sessions.list').length;
      await vi.advanceTimersByTimeAsync(LIVE_LIST_MS);
      expect(daemon.calls('sessions.list').length - beforeHidden).toBe(0);
      await vi.advanceTimersByTimeAsync(IDLE_LIST_MS - LIVE_LIST_MS);
      expect(daemon.calls('sessions.list').length - beforeHidden).toBe(1);
    });

    it('keeps the last background count across a failed poll and clears it on a real disconnect', async () => {
      const state = { fail: false };
      const daemon = fakeDaemon({
        'sessions.load': ok({ ok: true, plan: RUNNING_PLAN, goal: 'Open session' }),
        'sessions.list': () => (state.fail
          ? { ok: false, status: 500, error: 'transient failure' }
          : ok([
            listedSession('s1', 'Open session'),
            listedSession('s2', 'Background billing', { count: 2 }),
          ])),
      });
      const notify = attachNotify();
      const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
      const host = daemonHost(WORKSPACE);
      await host.open('s1');

      offs.push(startAttention(store.api, host, { pollMs: 15 }));
      await vi.waitFor(() => expect(store.getSnapshot().needsYou).toBe(2));
      notify.setBadge.mockClear();

      // A transient poll failure must not drop the title count or OS badge to zero.
      state.fail = true;
      await new Promise((resolve) => setTimeout(resolve, 45));
      expect(store.getSnapshot().needsYou).toBe(2);
      expect(notify.setBadge).not.toHaveBeenCalledWith(0);

      // A real disconnect clears background counts until the daemon reconnects.
      daemon.setStatus({ state: 'reconnecting', port: 3700, attempt: 1, canStart: false });
      expect(store.getSnapshot().needsYou).toBe(0);
      expect(notify.setBadge).toHaveBeenLastCalledWith(0);
    });

    it('uses unique notification ids across renderer reloads so rises are not dropped', async () => {
      const bg: { needsYou?: { count: number; failed?: true } } = {};
      fakeDaemon({
        'sessions.load': ok({ ok: true, plan: RUNNING_PLAN, goal: 'Open session' }),
        'sessions.list': () => ok([
          listedSession('s1', 'Open session'),
          listedSession('s2', 'Background billing', bg.needsYou),
        ]),
      });
      const notify = attachNotify();
      const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
      const host = daemonHost(WORKSPACE);
      await host.open('s1');

      const offFirst = startAttention(store.api, host, { pollMs: 15 });
      await tick();
      bg.needsYou = { count: 1 };
      await vi.waitFor(() => expect(notify.show).toHaveBeenCalledTimes(1));
      const [first] = notify.show.mock.calls[0] as unknown as [{ id: string }];
      offFirst();

      // Simulate a renderer reload starting from no wait, then rising again on the same session.
      bg.needsYou = undefined;
      notify.show.mockClear();
      offs.push(startAttention(store.api, host, { pollMs: 15 }));
      await new Promise((resolve) => setTimeout(resolve, 30));
      bg.needsYou = { count: 1 };
      await vi.waitFor(() => expect(notify.show).toHaveBeenCalledTimes(1));
      const [second] = notify.show.mock.calls[0] as unknown as [{ id: string }];

      expect(second.id).not.toBe(first.id);
    });

    it('does not re-notify when switching away from a waiting session before its live run snapshot arrives', async () => {
      fakeDaemon({
        'sessions.load': (params) => ok({
          ok: true,
          plan: RUNNING_PLAN,
          goal: params?.id === 's2' ? 'Waiting session' : 'First session',
        }),
        'sessions.list': () => ok([
          listedSession('s1', 'First session'),
          listedSession('s2', 'Waiting session', { count: 1 }),
        ]),
      });
      const notify = attachNotify();
      const store = new FrameStore({ workspace: WORKSPACE, platform: 'linux' });
      const host = daemonHost(WORKSPACE);
      await host.open('s1');

      offs.push(startAttention(store.api, host, { pollMs: 15 }));
      await vi.waitFor(() => expect(store.getSnapshot().needsYou).toBe(1));
      notify.show.mockClear();

      // Switch to s2 without pushing a live run_snapshot (so openCount stays 0), then switch right back to s1.
      await host.open('s2');
      await host.open('s1');
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(store.getSnapshot().needsYou).toBe(1);
      expect(notify.show).not.toHaveBeenCalled();
    });
  });
});
