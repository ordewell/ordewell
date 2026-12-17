import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { FrameApi } from '../../frame/api';
import type { Tab } from '../../frame/layout';
import { TaskTab } from '../../views/task/TaskTab';
import { requestTaskView, resetTaskViews } from '../../views/task/taskView';
import { DaemonHost } from '../DaemonHost';
import { ChatSurface } from '../useSession';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from './fakeDaemon';

const WORKSPACE = '/work/acme';
const SINCE = '2026-11-04T10:02:00.000Z';
const HELD_BY = { ok: false, status: 409, error: 'Conflict', data: { ok: false, error: 'held', code: 'session_held', sessionHeld: { holder: { hostId: 'v1', pid: 1, host: { kind: 'vscode' }, since: SINCE, heartbeatAt: SINCE, runnerGroups: [] } } } } as const;
const TASK = surfaceTask({ id: 't1', order: 1, title: 'Parse the config', assignedRunner: 'claude-code', status: 'completed' });
const TAB: Tab = { kind: 'task', id: 't1', title: 'Parse the config', key: 'task::t1', preview: false, fixed: false };

let hosts: DaemonHost[] = [];
afterEach(() => {
  for (const host of hosts) host.dispose();
  hosts = [];
  resetTaskViews();
});

function hostOf(): DaemonHost {
  const host = new DaemonHost(WORKSPACE, async () => null, { watchMs: 60_000 });
  hosts.push(host);
  return host;
}

/**
 * A chat link opens in the browser through the window's own API (#444): the
 * providers around the planner's chat and a task's chat are what route it
 * there, so each is drawn here as the app draws it.
 */
describe('a link in a chat', () => {
  it('in the planner chat opens its page once, and the page does not navigate', async () => {
    const daemon = fakeDaemon({
      'sessions.load': HELD_BY,
      'sessions.get': ok({
        meta: { id: 's1', goal: 'Add SSO login' },
        plan: { status: 'approved', phase: 'planning', pendingTasks: [TASK] },
        conversation: { conversationHistory: [
          { role: 'user', content: 'Where are the docs?', timestamp: SINCE },
          { role: 'assistant', content: 'Read [the docs](http://example.com/docs).', timestamp: SINCE },
        ] },
      }),
    });
    const host = hostOf();
    render(<ChatSurface host={host} layout="conversation" />);
    await act(() => host.open('s1'));

    const link = await screen.findByRole('link', { name: 'the docs' });

    expect(fireEvent.click(link)).toBe(false);
    expect(daemon.openExternal.mock.calls).toEqual([['http://example.com/docs']]);
  });

  it('in a task chat opens its page once, and the page does not navigate', async () => {
    const daemon = fakeDaemon({
      'sessions.load': ok({ ok: true, plan: surfacePlan([TASK]), goal: 'Ship the parser' }),
      'sessions.taskLog': ok({ attempts: [1] }),
      'sessions.taskLogAttempt': ok({ attempt: 1, events: [
        { type: 'text', runId: 'r1', text: 'See [the spec](http://example.com/spec) first.' },
      ] }),
    });
    const host = hostOf();
    await act(() => host.open('s1'));
    await act(async () => { daemon.push('s1', { type: 'connected', sessionId: 's1' }); });
    render(<TaskTab tab={TAB} host={host} api={{ openTab: () => undefined, announce: () => undefined } as unknown as FrameApi} />);
    act(() => requestTaskView('t1', 'chat'));

    const link = await screen.findByRole('link', { name: 'the spec' });

    expect(fireEvent.click(link)).toBe(false);
    expect(daemon.openExternal.mock.calls).toEqual([['http://example.com/spec']]);
  });
});
