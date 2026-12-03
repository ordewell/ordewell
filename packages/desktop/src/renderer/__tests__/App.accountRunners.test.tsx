import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_SETTINGS_DEFAULTS } from '@ordewell/core';
import type { FrameApi, Tab } from '../frame/api';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from '../session/__tests__/fakeDaemon';
import { daemonHost, resetDaemonHosts } from '../session/DaemonHost';
import { PlanGraph } from '../views/graph/PlanGraph';
import { TaskTab } from '../views/task/TaskTab';
import { RunnerNames } from '../session/RunnerNames';
import { App } from '../App';

/*
 * A task on a runner account (ADR-0082) is named by its agent and the account,
 * as the daemon's runner list names it, wherever the window draws it.
 */
vi.mock('../views', () => ({ registerViews: () => () => undefined }));
vi.mock('../frame/commands', () => ({ registerFrameCommands: () => () => undefined }));
vi.mock('../frame/Frame', async () => {
  const { RunnerBadge: Badge } = await import('@ordewell/ui/design');
  return { Frame: () => <Badge runner="claude-code:work" /> };
});

const WORKSPACE = '/work/acme';
const PLAN = surfacePlan([surfaceTask({ id: 't1', order: 1, title: 'Parse the config', assignedRunner: 'claude-code:work' })]);
const TAB: Tab = { kind: 'task', id: 't1', title: 'Parse the config', key: 'task::t1', preview: false, fixed: false };

function daemonWithAccount() {
  return fakeDaemon({
    'runners.list': ok({ runners: [
      { id: 'claude-code', name: 'Claude Code', enabled: true, plans: true, auth: { state: 'signed-in' } },
      { id: 'claude-code:work', name: 'Claude Code · Client A', enabled: true, plans: true, auth: { state: 'signed-in' } },
    ], orchestratorModel: '' }),
    'models.list': ok({ models: [], modelsByRunner: {}, modesByRunner: {}, orchestratorModel: '', providers: [], orchestratorModels: [], providerErrors: {} }),
    'settings.get': ok({ orchestratorModel: '', aiProvider: 'claude-code', plannerThinkingEffort: '', autonomousMode: false, maxParallel: 3, modelAllowlist: {}, run: { ...RUN_SETTINGS_DEFAULTS } }),
    'sessions.load': ok({ ok: true, plan: PLAN, goal: 'Ship it' }),
    'sessions.taskLog': ok({ attempts: [] }),
  });
}

/** The window's host with its session open and its runners read, as a mounted chat leaves it. */
async function openedHost() {
  const daemon = daemonWithAccount();
  const host = daemonHost(WORKSPACE);
  await act(() => host.open('s1'));
  await act(async () => { daemon.push('s1', { type: 'connected', sessionId: 's1' }); });
  await act(() => host.handle({ type: 'ready' }));
  await waitFor(() => expect(host.getSnapshot().state.runnerList.length).toBeGreaterThan(0));
  return host;
}

afterEach(() => resetDaemonHosts());

describe('an account\'s runner in the desktop window', () => {
  it('is named as the daemon lists it by every view of the workspace window', async () => {
    await openedHost();
    Object.assign(window.ordewell.app, {
      context: async () => ({ kind: 'workspace', path: WORKSPACE }),
      info: async () => ({ platform: 'darwin' }),
      onMenuCommand: () => () => undefined,
    });
    Object.assign(window.ordewell, { prefs: { get: async () => ({ layouts: {} }) } });

    render(<App />);

    expect(await screen.findByTitle('Claude Code · Client A')).toHaveClass('ow-runner-claude-code');
  });

  it('is named so in the task tab\'s badge, assignment and composer', async () => {
    const host = await openedHost();
    render(<RunnerNames host={host}><TaskTab tab={TAB} host={host} api={{ openTab: vi.fn(), announce: vi.fn() } as unknown as FrameApi} /></RunnerNames>);

    expect(await screen.findByTitle('Claude Code · Client A')).toHaveClass('ow-runner-claude-code');
    expect(screen.getByRole('region', { name: 'Assignment' })).toHaveTextContent('Claude Code · Client A · default model');
    fireEvent.click(screen.getByRole('tab', { name: 'Chat' }));
    expect(await screen.findByRole('textbox', { name: 'Message #1 · Claude Code · Client A' })).toBeInTheDocument();
  });

  it('is named so on its graph card, in the badge and in what a screen reader is told', async () => {
    const host = await openedHost();
    render(<RunnerNames host={host}><PlanGraph host={host} api={{ openTab: vi.fn(), announce: vi.fn() } as unknown as FrameApi} onCannotDraw={vi.fn()} /></RunnerNames>);

    const card = await screen.findByRole('button', { name: /^#1 Parse the config, / });
    expect(card.getAttribute('aria-description')).toContain('Claude Code · Client A · ');
    expect(screen.getByTitle('Claude Code · Client A')).toHaveClass('ow-runner-claude-code');
  });
});
