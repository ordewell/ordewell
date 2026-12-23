import { describe, expect, it } from 'vitest';
import { buildGraph } from '../graphModel';
import { nodeCommands } from '../nodeCommands';
import { runTask } from './fixtures';
import type { RunTask } from '@ordewell/core';

function commandsOf(task: RunTask, expanded = false): string[] {
  const model = buildGraph([task], { expanded: new Set(), executing: true, handoffPending: false });
  if (!model.ok) throw new Error(model.reason);
  return nodeCommands(model.nodes[0]!, expanded).map((c) => c.id);
}

describe('nodeCommands', () => {
  /** Which task gets which action is core's rule, tested there: the menu only words what the row offers. */
  it.each([
    ['running', { status: 'in_progress', attempted: true }, ['message', 'stop']],
    ['failed', { status: 'failed', attempted: true }, ['message', 'retry', 'skip']],
    ['not started', {}, ['skip']],
  ] as const)('offers a %s task the actions its row has', (_name, over, expected) => {
    expect(commandsOf(runTask({ id: 'a', order: 1, type: 'ai', assignedRunner: 'claude-code', ...over }))).toEqual(expected);
  });

  it('offers no Skip on a parent whose subtask would still run, nor on a loop\'s check', () => {
    expect(commandsOf(runTask({ id: 'p', order: 1, subtasks: [runTask({ id: 'p1', order: 1 })] }))).not.toContain('skip');
    expect(commandsOf(runTask({ id: 'c', order: 1, loop: { body: ['f'], maxRounds: 2 } }))).not.toContain('skip');
  });

  it('offers the diff of a task that worked in isolation', () => {
    expect(commandsOf(runTask({ id: 'a', order: 1, status: 'completed', isolation: { state: 'integrated' } as never }))).toContain('diff');
    expect(commandsOf(runTask({ id: 'a', order: 1, status: 'completed' }))).not.toContain('diff');
  });

  it('offers a fold only to a node that holds something, worded by its state', () => {
    const task = runTask({ id: 'p', order: 1, subtasks: [runTask({ id: 'p1', order: 1 })] });
    const model = buildGraph([task], { expanded: new Set(), executing: false, handoffPending: false });
    if (!model.ok) throw new Error('fixture');
    expect(nodeCommands(model.nodes[0]!, false).find((c) => c.id === 'fold')?.label).toBe('Expand subtasks');
    expect(nodeCommands(model.nodes[0]!, true).find((c) => c.id === 'fold')?.label).toBe('Fold subtasks');
    expect(commandsOf(runTask({ id: 'a', order: 1 }))).not.toContain('fold');
  });

  it('offers a signed-out agent\'s Log in first, or the key entry its way in names', () => {
    const hint = 'Codex is not signed in. Sign in with /login codex, or run codex login.';
    const task = runTask({ id: 'a', order: 1, type: 'ai', assignedRunner: 'codex', status: 'failed', attempted: true });
    const login = buildGraph([task], {
      expanded: new Set(), executing: false, handoffPending: false,
      signInByRunner: { codex: { runner: 'codex', label: 'Codex', hint, action: 'login' } },
    });
    if (!login.ok) throw new Error('fixture');
    expect(nodeCommands(login.nodes[0]!, false)[0]).toEqual({ id: 'login', label: 'Log in' });

    const key = buildGraph([task], {
      expanded: new Set(), executing: false, handoffPending: false,
      signInByRunner: { codex: { runner: 'codex', label: 'Codex', hint, action: 'key', provider: 'openrouter' } },
    });
    if (!key.ok) throw new Error('fixture');
    expect(nodeCommands(key.nodes[0]!, false)[0]).toEqual({ id: 'login', label: 'Set API key…' });
  });
});
