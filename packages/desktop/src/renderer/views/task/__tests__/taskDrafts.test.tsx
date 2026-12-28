import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_RUN, type ChildPlanEntry } from '@ordewell/core';
import type { FrameApi } from '../../../frame/api';
import type { Tab } from '../../../frame/layout';
import type { DaemonCallResult } from '../../../../shared/bridge';
import { DaemonHost } from '../../../session/DaemonHost';
import { fakeDaemon, ok, surfacePlan, surfaceTask } from '../../../session/__tests__/fakeDaemon';
import { ChildTaskTab, childTaskTab } from '../ChildTaskTab';
import { TaskTab } from '../TaskTab';
import { requestTaskView, resetTaskViews } from '../taskView';

/* What is typed to a task and not sent outlives its chat, which is drawn only while it is looked at. */

const TASKS = [
  surfaceTask({ id: 't1', order: 1, title: 'Parse the config', assignedRunner: 'claude-code', status: 'in_progress' }),
  surfaceTask({ id: 't2', order: 2, title: 'Write the docs', assignedRunner: 'claude-code', status: 'in_progress' }),
];
const CHILD: ChildPlanEntry = { sessionId: 'c1', parent: 's1', node: 'root/1', taskId: 'd', title: 'Reports', depth: 1, state: 'working' };
const API = { openTab: vi.fn(), announce: vi.fn() } as unknown as FrameApi;

let session = 0;
let host: DaemonHost;
afterEach(() => { host.dispose(); resetTaskViews(); });

/** Sessions of its own for each test, as ids are never used twice. */
async function opened() {
  const [a, b] = [`s${++session}`, `s${++session}`];
  let refuse: (() => void) | undefined;
  const refused = () => new Promise<DaemonCallResult>((resolve) => { refuse = () => resolve({ ok: false, status: 409, error: 'The task is not running.' }); });
  const daemon = fakeDaemon({
    'sessions.load': ok({ ok: true, plan: surfacePlan(TASKS, 'running'), goal: 'Ship' }),
    'sessions.taskLog': ok({ attempts: [] }),
    'plans.executeCommand': refused,
    'children.list': ok({ children: [CHILD] }),
    'children.get': ok({ child: CHILD, plan: surfacePlan(TASKS), run: { ...EMPTY_RUN, tasks: TASKS }, position: { stream: 'c', seq: 1 } }),
    'children.taskLog': ok({ attempts: [] }),
    'children.taskMessage': refused,
  });
  host = new DaemonHost('/work/acme');
  const open = async (id: string): Promise<void> => {
    await act(() => host.open(id));
    await act(async () => { daemon.push(id, { type: 'connected', sessionId: id }); });
  };
  await open(a);
  return { a, b, open, refuse: async () => { await waitFor(() => expect(refuse).toBeDefined()); await act(async () => { refuse!(); }); } };
}

function task(id: string): JSX.Element {
  const tab: Tab = { kind: 'task', id, title: id, key: `task::${id}`, preview: false, fixed: false };
  requestTaskView(id, 'chat');
  return <TaskTab tab={tab} host={host} api={API} />;
}

function childTask(sessionId: string, id: string): JSX.Element {
  return <ChildTaskTab tab={{ ...childTaskTab(sessionId, 'c1', id, id), key: id, preview: false, fixed: false }} host={host} api={API} />;
}

const box = (): Promise<HTMLElement> => screen.findByRole('textbox', { name: /^Message / });
const type = async (value: string): Promise<void> => { fireEvent.change(await box(), { target: { value } }); };
const send = async (): Promise<void> => { fireEvent.keyDown(await box(), { key: 'Enter' }); };
const look = (name: string): void => { fireEvent.click(screen.getByRole('tab', { name })); };

describe('words typed to a task', () => {
  it('are there again after a look at its details', async () => {
    await opened();
    render(task('t1'));
    await type('Use the lexer, and also');
    look('Details');
    look('Chat');
    expect(await box()).toHaveValue('Use the lexer, and also');
  });

  it('are there again after a look at another tab', async () => {
    await opened();
    const tab = render(task('t1'));
    await type('Use the lexer');
    tab.unmount();
    render(task('t1'));
    expect(await box()).toHaveValue('Use the lexer');
  });

  it('are there again for a task of a subplanner\'s plan', async () => {
    const { a } = await opened();
    render(childTask(a, 't1'));
    await type('Quote only text');
    look('Details');
    look('Chat');
    expect(await box()).toHaveValue('Quote only text');
  });

  it('stay with their own task, plan and session', async () => {
    const { a, b, open } = await opened();
    const tab = render(task('t1'));
    await type('Use the lexer');
    tab.rerender(task('t2'));
    expect(await box()).toHaveValue('');
    tab.rerender(childTask(a, 't1'));
    expect(await box()).toHaveValue('');
    tab.rerender(task('t1'));
    expect(await box()).toHaveValue('Use the lexer');
    await open(b);
    expect(await box()).toHaveValue('');
    await open(a);
    expect(await box()).toHaveValue('Use the lexer');
  });

  it('are gone once sent', async () => {
    await opened();
    render(task('t1'));
    await type('Use the lexer');
    await send();
    look('Details');
    look('Chat');
    expect(await box()).toHaveValue('');
  });
});

describe('words a task refused while its chat was not drawn', () => {
  it('are in its box, and in no other task\'s', async () => {
    const { refuse } = await opened();
    const tab = render(task('t1'));
    await type('Use the lexer');
    await send();
    tab.rerender(task('t2'));
    await refuse();
    expect(await box()).toHaveValue('');
    tab.rerender(task('t1'));
    expect(await box()).toHaveValue('Use the lexer');
  });

  it('are in the box of a subplanner\'s task', async () => {
    const { a, refuse } = await opened();
    render(childTask(a, 't1'));
    await type('Quote only text');
    await send();
    look('Details');
    await refuse();
    look('Chat');
    expect(await box()).toHaveValue('Quote only text');
  });

  it('reach the box drawn again since, after another session was looked at', async () => {
    const { a, b, open, refuse } = await opened();
    render(task('t1'));
    await type('Use the lexer');
    await send();
    await open(b);
    await open(a);
    expect(await box()).toHaveValue('');
    await refuse();
    expect(await box()).toHaveValue('Use the lexer');
  });

  it('do not replace what was typed since', async () => {
    const { a, b, open, refuse } = await opened();
    render(task('t1'));
    await type('Use the lexer');
    await send();
    await type('Or the parser');
    await open(b);
    await refuse();
    await open(a);
    expect(await box()).toHaveValue('Or the parser');
  });
});
