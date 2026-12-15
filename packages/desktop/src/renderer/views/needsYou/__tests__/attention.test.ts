// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Escalation } from '@ordewell/core';
import { IDLE_ACTIVITY } from '@ordewell/core/plan-utils';
import { FrameStore } from '../../../frame/store';
import { daemonHost, resetDaemonHosts } from '../../../session/DaemonHost';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from '../../../session/__tests__/fakeDaemon';
import { startAttention } from '../attention';

const WORKSPACE = '/work/acme';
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
});
