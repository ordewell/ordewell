import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_RUN, type ChildPlanEntry, type SurfaceTask } from '@ordewell/core';
import type { FrameApi } from '../../../frame/api';
import type { Tab } from '../../../frame/layout';
import { DaemonHost } from '../../../session/DaemonHost';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from '../../../session/__tests__/fakeDaemon';
import { ChildTaskTab, childTaskTab } from '../ChildTaskTab';

/* A task of a subplanner's plan in a tab of its own: its log, a message to its runner, and a stop, always by the plan's name. */

const CHILD: ChildPlanEntry = { sessionId: 'c1', parent: 's1', node: 'root/1', taskId: 'd', title: 'Reports', depth: 1, state: 'working' };

let hosts: DaemonHost[] = [];
afterEach(() => { for (const host of hosts) host.dispose(); hosts = []; });

async function opened(
  over: Partial<SurfaceTask> = {},
  child: Partial<ChildPlanEntry> = {},
  events: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: 'Quoting every value.' }],
) {
  const task = surfaceTask({ id: 'csv', order: 2, title: 'Write the CSV', prompt: 'Write rows as CSV.', assignedRunner: 'codex', status: 'in_progress', ...over });
  const viewOf = (now: SurfaceTask) => ({ child: { ...CHILD, ...child }, plan: surfacePlan([now]), run: { ...EMPTY_RUN, tasks: [now] }, position: { stream: 'c', seq: 1 } });
  let view = viewOf(task);
  const daemon = fakeDaemon({
    'sessions.load': ok({ ok: true, plan: surfacePlan([surfaceTask({ id: 'd', order: 1, title: 'Reports', type: 'delegated' })]), goal: 'Ship' }),
    'children.list': ok({ children: [view.child] }),
    'children.get': () => ok(view),
    'children.taskLog': ok({ attempts: [1], position: { stream: 'c', seq: 1 } }),
    'children.taskLogAttempt': ok({ attempt: 1, events, position: { stream: 'c', seq: 1 } }),
    'children.taskMessage': ok({ message: 'Sent.' }),
    'children.taskStop': ok({ message: 'Stopped #2 "Write the CSV".' }),
  });
  const host = new DaemonHost('/work/acme');
  hosts.push(host);
  const showPlanner = vi.fn();
  host.setNavigator({ openTask: vi.fn(), openFile: vi.fn(), showPlan: vi.fn(), showPlanner });
  await act(() => host.open('s1'));
  await act(async () => { daemon.push('s1', { type: 'connected', sessionId: 's1' }); });
  const ref = childTaskTab('s1', 'c1', 'csv', '#2 Write the CSV');
  const tab: Tab = { ...ref, key: 'k', preview: false, fixed: false };
  render(<ChildTaskTab tab={tab} host={host} api={{ openTab: vi.fn() } as unknown as FrameApi} />);
  return { daemon, host, showPlanner, move: (next: Partial<SurfaceTask>) => { view = viewOf({ ...task, ...next }); } };
}

describe('ChildTaskTab', () => {
  it('shows the task\'s log and names the subplanner it belongs to, which opens from there', async () => {
    const { daemon, showPlanner } = await opened();
    expect(await screen.findByRole('heading', { name: '1:#2 Write the CSV' })).toBeInTheDocument();
    expect(await screen.findByText('Quoting every value.')).toBeInTheDocument();
    expect(daemon.calls('children.taskLogAttempt')).toEqual([[{ id: 's1', childId: 'c1', taskId: 'csv', attempt: '1' }, undefined]]);
    fireEvent.click(screen.getByRole('button', { name: 'Open subplanner: Reports' }));
    await waitFor(() => expect(showPlanner).toHaveBeenCalled());
  });

  it('takes the focus onto the task\'s name when its opener is hidden behind it, and never from a control in use', async () => {
    const planner = document.createElement('div');
    planner.innerHTML = '<button>Open chat</button>';
    document.body.append(planner);
    try {
      planner.querySelector('button')!.focus();
      planner.hidden = true;
      await opened();
      await waitFor(() => expect(screen.getByRole('heading', { name: '1:#2 Write the CSV' })).toHaveFocus());
      cleanup();
      planner.hidden = false;
      planner.querySelector('button')!.focus();
      await opened();
      await screen.findByRole('heading', { name: '1:#2 Write the CSV' });
      expect(planner.querySelector('button')).toHaveFocus();
    } finally {
      planner.remove();
    }
  });

  it('messages the runner on the child\'s own route', async () => {
    const { daemon } = await opened();
    const box = await screen.findByRole('textbox', { name: 'Message 1:#2 · Codex, in Reports' });
    fireEvent.change(box, { target: { value: 'Quote only text.' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(daemon.calls('children.taskMessage')).toEqual([[{ id: 's1', childId: 'c1', taskId: 'csv' }, { message: 'Quote only text.' }]]));
  });

  it('stops the task there, and says what was stopped', async () => {
    const { daemon } = await opened();
    fireEvent.click(await screen.findByRole('button', { name: 'Stop 1:#2 Write the CSV, in Reports' }));
    expect(await screen.findByText('Stopped #2 "Write the CSV".')).toBeInTheDocument();
    expect(daemon.calls('children.taskStop')).toEqual([[{ id: 's1', childId: 'c1', taskId: 'csv' }, {}]]);
  });

  it('says only what is about its own task, and lets it be dismissed', async () => {
    const { host } = await opened();
    await screen.findByRole('heading', { name: '1:#2 Write the CSV' });
    await act(() => host.handle({ type: 'stopChildTask', childId: 'c1', taskId: 'other' }));
    expect(screen.queryByText(/^Stopped/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Stop 1:#2/ }));
    await screen.findByText(/^Stopped/);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/^Stopped/)).toBeNull();
    expect(screen.getByRole('heading', { name: '1:#2 Write the CSV' })).toHaveFocus();
  });

  it('keeps the log and the words being written when the daemon lets the plan go, and leaves the focus on the task when its stop goes', async () => {
    const { daemon, move } = await opened();
    const box = await screen.findByRole('textbox');
    fireEvent.change(box, { target: { value: 'Quote only text.' } });
    screen.getByRole('button', { name: /^Stop 1:#2/ }).focus();
    act(() => daemon.closeChild('c1', 1001));
    expect(await screen.findByText('The child plan is no longer open.')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('Quote only text.');
    move({ status: 'completed' });
    act(() => daemon.push('s1', { type: 'child_tree', sessionId: 's1', children: [CHILD] }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Stop/ })).toBeNull());
    expect(screen.queryByText('The child plan is no longer open.')).toBeNull();
    expect(screen.getByRole('heading', { name: '1:#2 Write the CSV' })).toHaveFocus();
  });

  it('offers no stop where the task resumes by itself', async () => {
    await opened({ status: 'awaiting_user', awaitingReason: 'usage-limit', resumeAt: new Date(Date.now() + 3_600_000).toISOString() });
    expect(await screen.findByText('It resumes by itself. Stopping this plan ends it.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Stop/ })).toBeNull();
  });

  it('only reads once the plan has ended, and says why', async () => {
    await opened({ status: 'completed' }, { state: 'ended' });
    expect(await screen.findByText('This child plan has ended, so it only reads.')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Stop/ })).toBeNull();
  });

  it('shows what the task was asked beside its chat', async () => {
    await opened();
    fireEvent.click(await screen.findByRole('tab', { name: 'Details' }));
    expect(within(screen.getByRole('region', { name: 'Prompt' })).getByText('Write rows as CSV.')).toBeInTheDocument();
  });

  it('renders Mermaid diagrams in the child task log', async () => {
    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = (() => null) as unknown as typeof originalGetContext;
    try {
      await opened({}, {}, [{ type: 'text', text: '```mermaid\nflowchart LR\n  A[Read] --> B[Write]\n```' }]);
      await waitFor(() => {
        const svg = document.querySelector('.mermaid-canvas svg');
        expect(svg).not.toBeNull();
        expect(svg?.textContent).toContain('Read');
      });
    } finally {
      HTMLCanvasElement.prototype.getContext = originalGetContext;
    }
  });
});
