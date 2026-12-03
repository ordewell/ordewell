import { describe, it, expect, vi } from 'vitest';
import type * as vscode from 'vscode';
import { addRunnerAccount, type Task, type TaskIsolation, type TaskLogEvent } from '@ordewell/core';
import { createFakeWebviewPanel } from '../../test/vscode.mock';
import { TaskLogPanel, type TaskLogSession } from '../TaskLogPanel';
import type { HostToTaskLog } from '@ordewell/ui/protocol';

// The plan stores a runner for every task it holds, whatever its type.
const task = (over: Partial<Task>): Task => ({
  id: 't1', order: 1, title: 'Ship it', description: '', type: 'ai', status: 'pending', dependencies: [], subtasks: [], assignedRunner: 'opencode', ...over,
});

function openedStatus(t: Task, events: readonly TaskLogEvent[] = [], idleSince?: (taskId: string) => string | null, isolation?: TaskIsolation) {
  const panel = createFakeWebviewPanel('ordewell.taskLog', 'Task log');
  const session = {
    taskLogAttempts: () => (events.length > 0 ? [1] : []), taskLog: () => events, outstandingApprovals: () => [], execute: vi.fn(), invokeTaskCommand: vi.fn(),
    isolationView: () => (isolation ? { tasks: { [t.id]: isolation }, handoff: { repos: [], landed: [] } } : null),
  } as unknown as TaskLogSession;
  new TaskLogPanel(panel as unknown as vscode.WebviewPanel, t.id, { session, getTask: () => t, openFile: () => undefined, idleSince, log: () => undefined }, { toString: () => 'file:///ext' } as unknown as vscode.Uri, () => undefined);
  panel.__receive({ type: 'ready' });
  const init = panel.webview.postMessage.mock.calls.map(([m]) => m as HostToTaskLog).find((m) => m.type === 'init');
  if (init?.type !== 'init') throw new Error('the panel posted no init');
  return init.status;
}

describe('the task log tab names the runner of an AI task only', () => {
  it('names it on an AI task', () => {
    expect(openedStatus(task({})).runner).toBe('opencode');
  });

  it.each([
    ['script', { type: 'script' as const, commands: [['git', 'push']] }],
    ['manual', { type: 'user' as const }],
  ])('names none on a %s task', (_kind, over) => {
    expect(openedStatus(task(over)).runner).toBe('');
  });
});

// The tab's webview holds no runner list, so an account's name (ADR-0082) has to come with the status.
describe('the task log tab names a runner account', () => {
  it('sends it as the runner lists name it', () => {
    const account = addRunnerAccount({ runner: 'claude-code', label: 'Client A' });
    expect(openedStatus(task({ assignedRunner: account.runnerId })).runnerListedName).toBe('Claude Code · Client A');
  });

  it('sends nothing more for a plain runner, or for an account this machine does not hold', () => {
    expect(openedStatus(task({ assignedRunner: 'claude-code' }))).not.toHaveProperty('runnerListedName');
    expect(openedStatus(task({ assignedRunner: 'claude-code:gone' }))).not.toHaveProperty('runnerListedName');
  });
});

describe('the task log tab tells the webview what its activity line needs', () => {
  it('sends the plan task\'s status, and that the runner is not quiet', () => {
    const status = openedStatus(task({ status: 'in_progress' }));
    expect(status.taskStatus).toBe('in_progress');
    expect(status.idleSince).toBeNull();
  });
});

describe('a task log tab on a delegated task a Stop left with its child', () => {
  it('continues it from the composer, which is the one start that keeps the child (ADR-0055 D17)', () => {
    const stopped = task({ type: 'delegated', status: 'pending', assignedRunner: 'claude-code', runnerSessionId: 'session-child' });

    expect(openedStatus(stopped).header.continuable).toBe(true);
  });
});

describe('a task log tab on a conflict repair waiting to start', () => {
  it('says what it waits for, not that it is to do or in conflict', () => {
    const isolation: TaskIsolation = { state: 'conflict', branch: 'b', worktree: 'w', repos: [], repairWaits: 'slot' };

    expect(openedStatus(task({ status: 'pending' }), [], undefined, isolation).header.state).toEqual({ kind: 'todo', label: 'Repair waits for a free slot' });
  });
});

describe('a task log tab opened on a runner that is already quiet', () => {
  it('learns it at once, as no update need follow a silent task', () => {
    const quiet = '2026-10-30T10:05:00.000Z';
    const status = openedStatus(task({ status: 'in_progress' }), [], (id) => (id === 't1' ? quiet : null));
    expect(status.idleSince).toBe(quiet);
  });

  it('stays quiet across a status update that leaves the task out, as one that has not moved', () => {
    const quiet = '2026-10-30T10:05:00.000Z';
    const panel = createFakeWebviewPanel('ordewell.taskLog', 'Task log');
    const session = { taskLogAttempts: () => [], taskLog: () => [], outstandingApprovals: () => [], isolationView: () => null } as unknown as TaskLogSession;
    const t = task({ status: 'in_progress' });
    const log = new TaskLogPanel(panel as unknown as vscode.WebviewPanel, t.id, { session, getTask: () => t, openFile: () => undefined, idleSince: () => quiet, log: () => undefined }, { toString: () => 'file:///ext' } as unknown as vscode.Uri, () => undefined);
    panel.__receive({ type: 'ready' });

    log.receive({ type: 'status_update', tasks: [{ id: 'another', status: 'in_progress', verdict: null }] });

    expect(panel.webview.postMessage.mock.calls.map(([m]) => m as HostToTaskLog).filter((m) => m.type === 'status')).toEqual([]);
  });
});

describe('the task log tab tells the webview when the open turn began (#81)', () => {
  it('sends the start of the turn a reload replays as still open', () => {
    const status = openedStatus(task({ status: 'in_progress' }), [{ type: 'turn_start', message: 'go', startedAt: '2026-10-30T10:00:00.000Z' }]);
    expect(status.turnStartedAt).toBe('2026-10-30T10:00:00.000Z');
  });

  it('sends none for a log saved before turns were dated, or between turns', () => {
    expect(openedStatus(task({ status: 'in_progress' }), [{ type: 'turn_start', message: 'go' }]).turnStartedAt).toBeNull();
    expect(openedStatus(task({ status: 'in_progress' }), [
      { type: 'turn_start', message: 'go', startedAt: '2026-10-30T10:00:00.000Z' }, { type: 'turn_end', reason: 'completed' },
    ]).turnStartedAt).toBeNull();
  });
});

describe('the task log tab tells the webview how the last turn ended', () => {
  it('sends the end of a finished turn, and none before one has ended', () => {
    expect(openedStatus(task({ status: 'in_progress' }), [{ type: 'turn_start', message: 'go' }]).lastTurnEnd).toBeNull();
    expect(openedStatus(task({ status: 'in_progress' }), [{ type: 'turn_start', message: 'go' }, { type: 'turn_end', reason: 'interrupted' }]).lastTurnEnd).toBe('interrupted');
  });
});

describe('a task log tab opened on a first message whose parts were logged', () => {
  it('hands the webview the sections whole, with the brief as the message', () => {
    const first = '## Prior task outputs\nTask 1 added the lexer.\n\nWire the parser in.';
    const brief = 'Wire the parser in.';
    const events: TaskLogEvent[] = [{
      type: 'turn_start', message: first,
      parts: [
        { kind: 'priorOutputs', title: 'Prior task outputs', start: 0, end: first.indexOf('\n\n') },
        { kind: 'brief', title: 'Brief', start: first.indexOf(brief), end: first.length },
      ],
    }];
    const panel = createFakeWebviewPanel('ordewell.taskLog', 'Task log');
    const session = { taskLogAttempts: () => [1], taskLog: () => events, outstandingApprovals: () => [], isolationView: () => null } as unknown as TaskLogSession;
    const t = task({});
    new TaskLogPanel(panel as unknown as vscode.WebviewPanel, t.id, { session, getTask: () => t, openFile: () => undefined, log: () => undefined }, { toString: () => 'file:///ext' } as unknown as vscode.Uri, () => undefined);
    panel.__receive({ type: 'ready' });

    const init = panel.webview.postMessage.mock.calls.map(([m]) => m as HostToTaskLog).find((m) => m.type === 'init');
    if (init?.type !== 'init') throw new Error('the panel posted no init');
    expect(init.blocks).toEqual([expect.objectContaining({
      role: 'user', text: brief,
      sections: [{ title: 'Handoffs from earlier tasks', sections: [{ kind: 'priorOutputs', title: 'Prior task outputs', text: 'Task 1 added the lexer.' }] }],
    })]);
  });
});
