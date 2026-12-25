import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_RUN, RUN_SETTINGS_DEFAULTS, type ChildPlanEntry, type SurfaceTask, type TaskStatus } from '@ordewell/core';
import type { DaemonCallResult } from '../../../shared/bridge';
import type { RouteParams } from '../../../shared/routes';
import { DaemonHost } from '../DaemonHost';
import { ChatSurface } from '../useSession';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from './fakeDaemon';

/*
 * A delegated task's child plan in the desktop window (ADR-0055 D20): asked for
 * in the plan panel, drawn in the planner's tab beside it. Both surfaces are
 * mounted over one host, as the frame mounts them.
 */

let hosts: DaemonHost[] = [];
afterEach(() => {
  for (const host of hosts) host.dispose();
  hosts = [];
});

const delegated = (id: string, title: string, status: TaskStatus): SurfaceTask => surfaceTask({ id, order: 1, title, type: 'delegated', goal: `Goal of ${title}`, status, attempted: true });
const entry = (over: Partial<ChildPlanEntry> & { sessionId: string }): ChildPlanEntry => ({ parent: 's1', node: '0/1', taskId: 'd', title: 'Reports', depth: 1, state: 'working', ...over });

const CHILD = entry({ sessionId: 'child' });
const NESTED = entry({ sessionId: 'nested', parent: 'child', node: '0/1/1', taskId: 'n', title: 'CSV writer', depth: 2 });
const QUESTION = 'Which separator?';

interface Tree { children?: ChildPlanEntry[]; status?: TaskStatus; asking?: boolean }

/** A window on a session with one delegated task, whose child holds a delegated task of its own. */
async function openWindow({ children = [CHILD, NESTED], status = 'in_progress', asking = false }: Tree = {}) {
  const plans: Record<string, SurfaceTask[]> = {
    child: [delegated('n', 'Write the CSV', status)],
    nested: [surfaceTask({ id: 'leaf', order: 1, title: 'Quote the values', status: asking ? 'awaiting_user' : status })],
  };
  const read = (params: RouteParams | undefined): DaemonCallResult => {
    const childId = String(params?.childId);
    const child = children.find((c) => c.sessionId === childId)!;
    const tasks = plans[childId] ?? plans.child!;
    const run = asking && childId === 'nested'
      ? { ...EMPTY_RUN, tasks: [{ id: 'leaf', title: 'Quote the values', status: 'awaiting_user', awaitingReason: 'checkpoint', checkpoint: QUESTION, subtasks: [] }] }
      : EMPTY_RUN;
    return ok({ child, goal: `Goal of ${child.title}`, plan: surfacePlan(tasks), run, position: { stream: `c-${childId}`, seq: 0 } });
  };
  const plan = surfacePlan([delegated('d', 'Part A: reports', status)]);
  const daemon = fakeDaemon({
    'sessions.load': ok({ ok: true, plan, goal: 'Ship the reports' }),
    'settings.get': ok({ orchestratorModel: '', aiProvider: '', plannerThinkingEffort: '', autonomousMode: false, maxParallel: 3, modelAllowlist: {}, run: { ...RUN_SETTINGS_DEFAULTS }, delegationOffered: true }),
    'children.list': ok({ children }),
    'children.get': read,
  });
  const host = new DaemonHost('/work/acme');
  hosts.push(host);
  const navigator = { openTask: vi.fn(), openChildTask: vi.fn(), openFile: vi.fn(), showPlan: vi.fn(), showPlanner: vi.fn() };
  host.setNavigator(navigator);
  render(<>
    <section data-testid="planner"><ChatSurface host={host} layout="conversation" /></section>
    <section data-testid="plan"><ChatSurface host={host} layout="plan" /></section>
  </>);
  await act(() => host.open('s1'));
  await act(async () => {
    daemon.push('s1', { type: 'connected', sessionId: 's1' }, { type: 'run_snapshot', sessionId: 's1', view: { ...EMPTY_RUN, tasks: plan.tasks }, stream: 'd1', seq: 0 });
  });
  const planner = within(screen.getByTestId('planner'));
  const panel = within(screen.getByTestId('plan'));
  const openSubplanner = async () => {
    const button = await panel.findByRole('button', { name: 'Open subplanner' });
    button.focus();
    fireEvent.click(button);
    return button;
  };
  return { daemon, navigator, planner, panel, openSubplanner };
}

describe('Open subplanner in the plan panel', () => {
  it('opens the log of a child plan\'s task in a tab', async () => {
    const { navigator, planner, openSubplanner } = await openWindow({ status: 'completed' });
    await openSubplanner();
    fireEvent.click(await planner.findByRole('button', { name: 'Open chat of #1 Write the CSV, in Reports' }));
    await waitFor(() => expect(navigator.openChildTask).toHaveBeenCalledWith('child', 'n', '1:#1 Write the CSV'));
  });

  it('opens the child plan in the planner tab, brought to the front, with its tasks and a way back', async () => {
    const { navigator, planner, panel, openSubplanner } = await openWindow();
    await openSubplanner();

    expect(await planner.findByRole('heading', { name: 'Reports' })).toBeInTheDocument();
    expect(planner.getByText('Goal of Reports')).toBeInTheDocument();
    expect(planner.getByText(/Write the CSV/)).toBeInTheDocument();
    expect(planner.getByRole('button', { name: 'Back to parent' })).toBeInTheDocument();
    expect(navigator.showPlanner).toHaveBeenCalled();
    // The root's plan stays where it is, beside the child's.
    expect(panel.getByText('Part A: reports')).toBeInTheDocument();
  });

  it('goes back to the planner\'s conversation, and opens the child again after that', async () => {
    const { planner, openSubplanner } = await openWindow();
    const button = await openSubplanner();
    fireEvent.click(await planner.findByRole('button', { name: 'Back to parent' }));

    expect(planner.queryByRole('heading', { name: 'Reports' })).toBeNull();
    expect(planner.getByRole('textbox', { name: 'Message the planner' })).toBeVisible();
    expect(button).toHaveFocus();

    await openSubplanner();
    expect(await planner.findByRole('heading', { name: 'Reports' })).toBeInTheDocument();
  });

  it('opens a child of the child, two levels down, and goes back one level at a time', async () => {
    const { planner, openSubplanner } = await openWindow();
    await openSubplanner();
    fireEvent.click(await planner.findByRole('button', { name: /Open subplanner: CSV writer/ }));

    expect(await planner.findByRole('heading', { name: 'CSV writer' })).toBeInTheDocument();
    expect(planner.getByText(/Quote the values/)).toBeInTheDocument();

    fireEvent.click(planner.getByRole('button', { name: 'Back to Reports' }));
    expect(await planner.findByRole('heading', { name: 'Reports' })).toBeInTheDocument();
    fireEvent.click(planner.getByRole('button', { name: 'Back to parent' }));
    await waitFor(() => expect(planner.queryByRole('button', { name: 'Back to parent' })).toBeNull());
  });

  it('answers the question a nested child waits on, on that child\'s own route', async () => {
    const { daemon, planner, openSubplanner } = await openWindow({ children: [CHILD, { ...NESTED, checkpoints: ['leaf'] }], asking: true });
    await openSubplanner();
    fireEvent.click(await planner.findByRole('button', { name: /Open subplanner: CSV writer/ }));
    expect(await planner.findByText(QUESTION)).toBeInTheDocument();
    fireEvent.click(planner.getByRole('button', { name: /Approve/ }));
    await waitFor(() => expect(daemon.calls('children.checkpointApprove')).toEqual([[{ id: 's1', childId: 'nested', taskId: 'leaf' }, { question: QUESTION }]]));
  });

  it('opens both levels of a finished run, to read only', async () => {
    const { planner, openSubplanner } = await openWindow({ status: 'completed', children: [{ ...CHILD, state: 'ended' }, { ...NESTED, state: 'ended' }] });
    await openSubplanner();
    expect(await planner.findByRole('heading', { name: 'Reports' })).toBeInTheDocument();
    expect(planner.getByText('View only')).toBeInTheDocument();
    fireEvent.click(planner.getByRole('button', { name: /Open subplanner: CSV writer/ }));
    expect(await planner.findByRole('heading', { name: 'CSV writer' })).toBeInTheDocument();
    expect(planner.getByText('View only')).toBeInTheDocument();
  });

  it('lets a retried task\'s child plans be picked from in the plan panel', async () => {
    const { planner, panel, openSubplanner } = await openWindow({ children: [{ ...CHILD, sessionId: 'first', state: 'ended' }, CHILD] });
    const button = await openSubplanner();
    const choice = within(await panel.findByRole('region', { name: 'Subplanner sessions' }));
    expect(planner.queryByRole('button', { name: 'Back to parent' })).toBeNull();
    fireEvent.click(choice.getByRole('button', { name: 'Reports · attempt 1, ended' }));

    expect(await planner.findByText('View only')).toBeInTheDocument();
    expect(panel.queryByRole('region', { name: 'Subplanner sessions' })).toBeNull();
    fireEvent.click(planner.getByRole('button', { name: 'Back to parent' }));
    expect(button).toHaveFocus();
  });

  it('says in the plan panel when no child plan has started, and asks the daemon again', async () => {
    const { daemon, panel, openSubplanner } = await openWindow({ children: [] });
    const button = await openSubplanner();
    expect(await panel.findByText('No child plan has started.')).toBeInTheDocument();
    daemon.answers['children.list'] = ok({ children: [CHILD] });
    fireEvent.click(button);
    expect(await panel.findByRole('button', { name: 'Reports · working' })).toBeInTheDocument();
  });
});
