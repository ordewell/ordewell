import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as vscode from 'vscode';
import { createEmptyPlan, createTask, type ChildPlanEntry, type CommandOutcome, type Task } from '@ordewell/core';
import { registerCommands, type CommandDeps } from '../CommandRegistry';

const registerCommand = vscode.commands.registerCommand as unknown as ReturnType<typeof vi.fn>;
const showErrorMessage = vscode.window.showErrorMessage as unknown as ReturnType<typeof vi.fn>;
const showQuickPick = vscode.window.showQuickPick as unknown as ReturnType<typeof vi.fn>;
const showInformationMessage = vscode.window.showInformationMessage as unknown as ReturnType<typeof vi.fn>;
const showWarningMessage = vscode.window.showWarningMessage as unknown as ReturnType<typeof vi.fn>;

function registered(execute: () => Promise<CommandOutcome>, tasks: Task[] = [], plans: ChildPlanEntry[] = []) {
  registerCommand.mockClear();
  const session = { execute: vi.fn(execute), retryTask: vi.fn(), cancelTask: vi.fn(), mergeGate: vi.fn((_id: string) => [] as string[]), planState: { tasks }, rootSessionId: 's1', children: { list: async () => plans } };
  const chatProvider = { clearIsolationHandoff: vi.fn() };
  const persistState = vi.fn();
  const getCurrentPlan = () => ({ ...createEmptyPlan(), tasks });
  registerCommands({ subscriptions: [] } as unknown as vscode.ExtensionContext, { session, chatProvider, persistState, getCurrentPlan } as unknown as CommandDeps);
  const command = (name: string) => registerCommand.mock.calls.find(([id]) => id === name)![1] as (task?: unknown) => Promise<void>;
  return { session, chatProvider, persistState, command };
}

const task = createTask({ id: 't1', order: 1, title: 'Parse JSON' });

describe('the task commands', () => {
  beforeEach(() => showErrorMessage.mockClear());

  it('retry and cancel through the command seam as the user, as the plan pane\'s buttons do (ADR-0029)', async () => {
    const h = registered(async () => ({ ok: true, message: 'done' }));

    await h.command('ordewell.retryTask')(task);
    await h.command('ordewell.cancelTask')(task);

    expect(h.session.execute.mock.calls).toEqual([
      [{ command: 'retry_task', task: 't1', from: 'fresh' }, { kind: 'user' }],
      [{ command: 'stop_task', task: 't1' }, { kind: 'user' }],
    ]);
    expect(h.session.retryTask).not.toHaveBeenCalled();
    expect(h.session.cancelTask).not.toHaveBeenCalled();
    expect(h.persistState).toHaveBeenCalledTimes(2);
  });

  it('asks before a cancel that ends a subplanner\'s plan, as its card does', async () => {
    const delegated = { ...createTask({ id: 'd', order: 1, title: 'Reports' }), type: 'delegated' as const };
    const h = registered(async () => ({ ok: true, message: 'done' }), [delegated], [{ sessionId: 'k1', parent: 's1', node: 'root/1', taskId: 'd', title: 'Reports', depth: 1, state: 'working' }]);
    showWarningMessage.mockResolvedValueOnce(undefined);
    await h.command('ordewell.cancelTask')('d');
    expect(showWarningMessage.mock.lastCall?.[0]).toBe('Stop the plan "Reports"?');
    expect(h.session.execute).not.toHaveBeenCalled();
    showWarningMessage.mockResolvedValueOnce('Stop the plan');
    await h.command('ordewell.cancelTask')('d');
    expect(h.session.execute).toHaveBeenCalledWith({ command: 'stop_task', task: 'd' }, { kind: 'user' });
  });

  it('shows the seam\'s refusal', async () => {
    const h = registered(async () => ({ ok: false, outcome: 'refused', message: 'Task #1 "Parse JSON" is running: stop it first with stop_task, or steer it with message_task.' }));

    await h.command('ordewell.retryTask')(task);

    expect(showErrorMessage).toHaveBeenCalledWith('Task #1 "Parse JSON" is running: stop it first with stop_task, or steer it with message_task.');
  });

  it.each([
    ['ordewell.markTaskComplete', 'mark_complete'],
    ['ordewell.markTaskIncomplete', 'mark_not_done'],
    ['ordewell.forceStartTask', 'force_start'],
  ] as const)('%s goes through the command seam as the user, as the plan pane\'s button does', async (id, name) => {
    const h = registered(async () => ({ ok: true, message: 'done' }));

    await h.command(id)(id === 'ordewell.forceStartTask' ? task : 't1');

    expect(h.session.execute).toHaveBeenCalledWith({ command: name, task: 't1' }, { kind: 'user' });
    expect(h.persistState).toHaveBeenCalled();
  });

  it('force starts from the palette as the plan pane does, clearing the isolation handoff the start moves past', async () => {
    const h = registered(async () => ({ ok: true, message: 'done' }));

    await h.command('ordewell.forceStartTask')(task);

    expect(h.chatProvider.clearIsolationHandoff).toHaveBeenCalled();
  });

  it.each(['ordewell.markTaskComplete', 'ordewell.markTaskIncomplete', 'ordewell.forceStartTask'])('%s shows the seam\'s refusal', async (id) => {
    const h = registered(async () => ({ ok: false, outcome: 'refused', message: 'Task #1 "Parse JSON" is already complete.' }));

    await h.command(id)(id === 'ordewell.forceStartTask' ? task : 't1');

    expect(showErrorMessage).toHaveBeenCalledWith('Task #1 "Parse JSON" is already complete.');
  });
});

// The Command Palette passes no task, and no menu passes one.
describe('the task commands from the Command Palette', () => {
  beforeEach(() => { showQuickPick.mockReset(); showInformationMessage.mockClear(); });

  const failed = createTask({ id: 't1', order: 1, title: 'Parse JSON', status: 'failed' });
  const running = createTask({ id: 't2', order: 2, title: 'Write docs', status: 'in_progress' });
  const queued = createTask({ id: 't3', order: 3, title: 'Ship', status: 'pending' });
  const failedSub = createTask({ id: 's1', order: 1, title: 'Lint', status: 'failed' });
  const parent = createTask({ id: 't4', order: 4, title: 'Polish', status: 'in_progress', subtasks: [failedSub] });

  it.each([
    ['ordewell.retryTask', ['1. Parse JSON', '4.1. Lint'], { command: 'retry_task', task: 't1', from: 'fresh' }],
    ['ordewell.cancelTask', ['2. Write docs', '4. Polish'], { command: 'stop_task', task: 't1' }],
    // A task not started is offered too, as its card offers it (ADR-0029).
    ['ordewell.skipTask', ['1. Parse JSON', '3. Ship', '4.1. Lint'], { command: 'skip_task', task: 't1' }],
    ['ordewell.forceStartTask', ['3. Ship'], { command: 'force_start', task: 't1' }],
  ] as const)('%s asks which task, offering only those it applies to', async (id, offered, sent) => {
    const h = registered(async () => ({ ok: true, message: 'done' }), [failed, running, queued, parent]);
    showQuickPick.mockImplementationOnce(async () => ({ label: 'picked', description: 't1' }));

    await h.command(id)();

    expect((showQuickPick.mock.calls[0]![0] as { label: string }[]).map((i) => i.label)).toEqual(offered);
    expect(h.session.execute).toHaveBeenCalledWith(sent, { kind: 'user' });
  });

  it('skips a task not started from the palette, asking first only when a task waits on it', async () => {
    const build = createTask({ id: 'b1', order: 1, title: 'Build' });
    const ship = createTask({ id: 'b2', order: 2, title: 'Ship', dependencies: ['b1'] });
    const h = registered(async () => ({ ok: true, message: 'done' }), [build, ship]);
    showWarningMessage.mockReset();
    showWarningMessage.mockResolvedValueOnce('Skip');

    await h.command('ordewell.skipTask')('b1');
    await h.command('ordewell.skipTask')('b2');

    expect(showWarningMessage).toHaveBeenCalledTimes(1);
    expect(showWarningMessage).toHaveBeenCalledWith('Skip #1 Build? #2 Ship depends on it and will go ahead without it.', { modal: true }, 'Skip');
    expect(h.session.execute.mock.calls).toEqual([
      [{ command: 'skip_task', task: 'b1' }, { kind: 'user' }],
      [{ command: 'skip_task', task: 'b2' }, { kind: 'user' }],
    ]);
  });

  it('does not offer Skip on an ops task waiting at its merge gate, as its card does not (ADR-0053)', async () => {
    const build = createTask({ id: 'b1', order: 1, title: 'Build', status: 'completed' });
    const deploy = createTask({ id: 'b2', order: 2, title: 'Deploy', ops: true, dependencies: ['b1'] });
    const docs = createTask({ id: 'b3', order: 3, title: 'Docs' });
    const h = registered(async () => ({ ok: true, message: 'done' }), [build, deploy, docs]);
    h.session.mergeGate.mockImplementation((id: string) => (id === 'b2' ? ['b1'] : []));
    showQuickPick.mockImplementationOnce(async () => undefined);

    await h.command('ordewell.skipTask')();

    expect((showQuickPick.mock.calls[0]![0] as { label: string }[]).map((i) => i.label)).toEqual(['3. Docs']);
  });

  it('skips nothing when its question is dismissed', async () => {
    const build = createTask({ id: 'b1', order: 1, title: 'Build' });
    const ship = createTask({ id: 'b2', order: 2, title: 'Ship', dependencies: ['b1'] });
    const h = registered(async () => ({ ok: true, message: 'done' }), [build, ship]);
    showWarningMessage.mockReset();
    showWarningMessage.mockResolvedValueOnce(undefined);

    await h.command('ordewell.skipTask')('b1');

    expect(h.session.execute).not.toHaveBeenCalled();
  });

  it('says so when no task fits, and sends nothing', async () => {
    const h = registered(async () => ({ ok: true, message: 'done' }), [queued]);

    await h.command('ordewell.retryTask')();

    expect(showQuickPick).not.toHaveBeenCalled();
    expect(showInformationMessage).toHaveBeenCalledWith('No failed tasks to retry.');
    expect(h.session.execute).not.toHaveBeenCalled();
  });

  it('sends nothing when the pick is dismissed', async () => {
    const h = registered(async () => ({ ok: true, message: 'done' }), [failed]);
    showQuickPick.mockImplementationOnce(async () => undefined);

    await h.command('ordewell.retryTask')();

    expect(h.session.execute).not.toHaveBeenCalled();
  });
});
