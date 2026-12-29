import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ApiClient } from '../../apiClient';
import { handlePlan } from '../plan';
import { handleRun } from '../run';
import { handleStatus } from '../status';

vi.mock('../../utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils')>()),
  saveLastSession: vi.fn(),
}));

/** A script at each depth, as a saved session can hold them: the user approves all three (ADR-0035). */
const TASKS = [
  { id: 'task-0001', order: 1, title: 'Tag', type: 'script', status: 'pending', dependencies: [], commands: [['echo', 'TOP']] },
  {
    id: 'task-0002', order: 2, title: 'Parent', type: 'ai', status: 'pending', dependencies: [], subtasks: [
      {
        id: 'task-0021', order: 1, title: 'Publish', type: 'script', status: 'pending', dependencies: [], script: 'echo NESTED\n\techo TABBED', timeoutMs: 90_000,
        subtasks: [{ id: 'task-0211', order: 1, title: 'Announce', type: 'script', status: 'pending', dependencies: [], commands: [['echo', 'DEEP']] }],
      },
      { id: 'task-0022', order: 2, title: 'Already done', type: 'script', status: 'completed', dependencies: [], commands: [['echo', 'DONE']] },
    ],
  },
  { id: 'task-0003', order: 3, title: 'Clean up', type: 'script', status: 'pending', dependencies: [], commands: [['echo', 'LAST']] },
];

function captured(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line = '') => { lines.push(...String(line).split('\n')); });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  return lines;
}

afterEach(() => { vi.restoreAllMocks(); });

describe('a script task at any depth, before the user approves it (ADR-0035)', () => {
  it('ordewell run prints each one\'s commands in plan order before it starts the plan', async () => {
    const lines = captured();
    let shown: string[] = [];
    const api = {
      getSession: vi.fn().mockResolvedValue({ meta: {}, plan: { pendingTasks: TASKS } }),
      streamExecution: vi.fn((_id: string, onEvent: (e: unknown) => void, onReady?: () => void) => new Promise<void>((resolve) => {
        setTimeout(() => onReady?.(), 0);
        setTimeout(() => {
          onEvent({ type: 'execution_complete', summary: { total: 1, completed: 1, failed: 0, blocked: 0, skipped: 0 } });
          resolve();
        }, 5);
      })),
      executePlan: vi.fn(async () => { shown = [...lines]; return { status: 'running' }; }),
    } as unknown as ApiClient;

    await handleRun(['--session-id', 's1'], api);

    expect(shown.filter((l) => l.includes('Script #') || l.includes('echo'))).toEqual([
      '  Script #1 "Tag":',
      '        echo TOP',
      '  Script #2.1 "Publish":',
      '        echo NESTED',
      '            echo TABBED',
      '  Script #2.1.1 "Announce":',
      '        echo DEEP',
      '  Script #3 "Clean up":',
      '        echo LAST',
    ]);
  });

  it('ordewell run names each by its title as text, whatever the title holds', async () => {
    const lines = captured();
    const api = {
      getSession: vi.fn().mockResolvedValue({ meta: {}, plan: { pendingTasks: [{ ...TASKS[0], title: 'Tag\x1b[8m\nit' }] } }),
      streamExecution: vi.fn((_id: string, onEvent: (e: unknown) => void, onReady?: () => void) => new Promise<void>((resolve) => {
        setTimeout(() => onReady?.(), 0);
        setTimeout(() => { onEvent({ type: 'execution_complete', summary: { total: 1, completed: 1, failed: 0, blocked: 0, skipped: 0 } }); resolve(); }, 5);
      })),
      executePlan: vi.fn().mockResolvedValue({ status: 'running' }),
    } as unknown as ApiClient;

    await handleRun(['--session-id', 's1'], api);

    expect(lines).toContain('  Script #1 "Tag it":');
  });

  it('ordewell plan labels each one [SCR] with its number, its commands under it', async () => {
    const lines = captured();
    // Only a nested script, so the legend cannot come from a top-level one.
    const plan = { tasks: [TASKS[1]], runners: ['claude-code'] };
    const api = {
      getRunners: vi.fn().mockResolvedValue({ runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }] }),
      streamPlanning: vi.fn(() => ({ ready: Promise.resolve(), close: vi.fn() })),
      generatePlan: vi.fn().mockResolvedValue({ plan }),
      updateSettings: vi.fn(),
      getSettings: vi.fn().mockResolvedValue({}),
      getSession: vi.fn().mockResolvedValue({ meta: {}, plan }),
    } as unknown as ApiClient;

    await handlePlan(['--goal', 'ship it', '--no-chat', '--workspace', '/tmp'], { api });

    const at = lines.findIndex((l) => l.includes('Publish'));
    expect(lines.slice(at, at + 7)).toEqual([
      '    2.1. [SCR] Publish',
      '          echo NESTED',
      '              echo TABBED',
      '',
      '          Time limit: 90 seconds.',
      '    2.1.1. [SCR] Announce',
      '          echo DEEP',
    ]);
    expect(lines.join('\n')).toContain('[SCR] = script task');
  });

  it('ordewell status --json carries each one\'s commands', async () => {
    const lines = captured();
    const api = { getSession: vi.fn().mockResolvedValue({ meta: {}, plan: { tasks: TASKS } }) } as unknown as ApiClient;

    await handleStatus(['--session-id', 's1', '--json'], api);

    const printed = JSON.parse(lines.join('\n')) as { plan: { tasks: typeof TASKS } };
    expect(printed.plan.tasks[1].subtasks![0]).toMatchObject({ type: 'script', script: 'echo NESTED\n\techo TABBED' });
  });
});
