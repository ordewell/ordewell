import { describe, it, expect, vi } from 'vitest';
import type { ApiClient } from '../../apiClient';
import { handleRun } from '../run';
import { EMPTY_RUN, type RunView } from '@ordewell/core';

type Event = Parameters<Parameters<ApiClient['streamExecution']>[1]>[0];

const handoff = {
  summary: 'The cache key omits the tenant.',
  findings: [
    { id: 'F1', severity: 'blocker' as const, title: 'Cache key leaks across tenants' },
    { id: 'F2', severity: 'major' as const, title: 'No regression test' },
  ],
  findingCount: 2,
  artifacts: [{ kind: 'file' as const, path: 'src/cache.ts', line: 42 }],
};

/** Follow a run fed the status stream directly, by a daemon whose plan holds these tasks: none, unless said. */
async function run(script: Event[], pendingTasks: object[] = []): Promise<string> {
  const api = {
    getSession: vi.fn().mockResolvedValue({ meta: {}, plan: { pendingTasks } }),
    streamExecution: vi.fn((_id: string, onEvent: (e: Event) => void, onReady?: (error?: Error) => void) => new Promise<void>((resolve) => {
      setTimeout(() => onReady?.(), 0);
      setTimeout(() => { script.forEach(onEvent); resolve(); }, 5);
    })),
    executePlan: vi.fn().mockResolvedValue({ status: 'running' }),
  } as unknown as ApiClient;
  const written: string[] = [];
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await handleRun(['--session-id', 's1'], api);
  } finally {
    stderr.mockRestore();
    log.mockRestore();
  }
  return written.join('');
}

describe('ordewell run joining a run', () => {
  it('keeps every task on its lines, though an update carries only the task that moved', async () => {
    const task = (id: string, status: 'completed' | 'pending') => ({ id, order: Number(id.slice(-1)), title: id, description: '', prompt: '', type: 'task' as const, status, verdict: null, subtasks: [] });
    const view = { ...EMPTY_RUN, tasks: [task('task-0001', 'completed'), task('task-0002', 'pending')] } as unknown as RunView;

    const out = await run([
      { type: 'run_snapshot', sessionId: 's1', view },
      { type: 'status_update', tasks: [{ id: 'task-0002', status: 'completed', verdict: null }] },
    ]);

    expect(out).toContain('#1 task-0001 · completed');
    expect(out).toContain('#2 task-0002 · completed');
  });
});

describe('ordewell run prints a task\'s handoff when it ends (ADR-0047)', () => {
  it('puts the summary, finding titles and artifacts under the task, before the next task\'s line', async () => {
    const out = await run([
      { type: 'status_update', tasks: [
        { id: 'task-0001', status: 'completed', verdict: null, handoff },
        { id: 'task-0002', status: 'pending', verdict: null },
      ] },
      { type: 'execution_complete', summary: { total: 2, completed: 1, failed: 0, blocked: 0, skipped: 0 } },
    ]);

    const lines = out.split('\n');
    const row = lines.findIndex((l) => l.includes('#0001'));
    expect(lines.slice(row + 1, row + 5)).toEqual([
      '      ↳ Handoff: The cache key omits the tenant.',
      '      F1 [blocker] Cache key leaks across tenants',
      '      F2 [major] No regression test',
      '      Artifacts: src/cache.ts:42 (unresolved)',
    ]);
    expect(lines[row + 5]).toContain('#0002');
    expect(lines[row + 5]).toContain('pending');
  });

  it('prints a script task\'s derived summary and keeps its [SCR] tag', async () => {
    const out = await run([
      { type: 'status_update', tasks: [
        { id: 'task-0002', type: 'script', status: 'failed', verdict: null, handoff: { summary: 'exited 1 in 0.4 s', findings: [{ id: 'F1', severity: 'blocker', title: 'Script exited 1' }], findingCount: 1 } },
      ] },
      { type: 'execution_complete', summary: { total: 1, completed: 0, failed: 1, blocked: 0, skipped: 0 } },
    ]);

    const lines = out.split('\n');
    const row = lines.findIndex((l) => l.includes('#0002'));
    expect(lines[row]).toContain('[SCR]');
    expect(lines.slice(row + 1, row + 3)).toEqual([
      '      ↳ Handoff: exited 1 in 0.4 s',
      '      F1 [blocker] Script exited 1',
    ]);
  });
});

describe('ordewell run names tasks as status does', () => {
  const FIRST = '8b1f6c1e-0d52-4f0e-9d3b-5a7c2e913f2a';
  const SECOND = 'c4a9d7b2-61e8-4c35-8a0f-2d9b7e1043c7';
  const task = (id: string, order: number, title: string, over: object = {}) => ({ id, order, title, type: 'ai', status: 'pending', dependencies: [], subtasks: [], ...over });
  const update = (id: string, over: object = {}) => ({ id, status: 'pending' as const, verdict: null, ...over });

  it('prints the task number and title, and a command that works as typed', async () => {
    const out = await run([
      { type: 'status_update', tasks: [update(FIRST, { status: 'in_progress' }), update(SECOND, { waitsForApproval: true })] },
    ], [task(FIRST, 1, 'Write the greeting file'), task(SECOND, 2, 'Add a test')]);
    expect(out).toContain('#1 Write the greeting file · in_progress');
    expect(out).toContain('#2 Add a test · pending: waits for your approval: `ordewell force-start 2` approves it');
    expect(out).not.toMatch(/#3f2a|<id>/);
  });

  it('gives a subtask its full number, and puts the kind after a long title cut to one line', async () => {
    const out = await run([
      { type: 'status_update', tasks: [update(SECOND, { type: 'script' })] },
    ], [task(FIRST, 1, 'Release', { subtasks: [task(SECOND, 2, 'Tag the release\nand push it to every mirror we keep')] })]);
    expect(out).toContain('#1.2 Tag the release and push it to every mi… [SCR] · pending');
  });

  it('names a loop\'s check by its number', async () => {
    const out = await run([
      { type: 'status_update', tasks: [update(FIRST, { loop: { body: [SECOND], maxRounds: 3 } }), update(SECOND)] },
    ], [task(FIRST, 1, 'Check'), task(SECOND, 2, 'Fix')]);
    expect(out).toContain('#2 Fix · pending · ↻ runs if #1 fails');
  });

  it('names a task added during the run once the new plan arrives', async () => {
    const added = [task(FIRST, 1, 'Write the greeting file'), task(SECOND, 2, 'Add a test')];
    const out = await run([
      { type: 'status_update', tasks: [update(SECOND)] },
      { type: 'plan_generated', plan: { tasks: added }, goal: '', runners: [] } as unknown as Event,
    ], added.slice(0, 1));
    expect(out).toContain('#2 Add a test · pending');
  });

  it('drops a removed task and renumbers the rest when the plan follows the status update', async () => {
    const out = await run([
      { type: 'status_update', tasks: [update(FIRST), update(SECOND, { waitsForApproval: true })] },
      { type: 'plan_generated', plan: { tasks: [task(SECOND, 1, 'Add a test')] }, goal: '', runners: [] } as unknown as Event,
    ], [task(FIRST, 1, 'Write the greeting file'), task(SECOND, 2, 'Add a test')]);
    const last = out.slice(out.lastIndexOf('#1 Add a test'));
    expect(last).toContain('`ordewell force-start 1`');
    expect(last).not.toContain('Write the greeting file');
  });

  it('keeps the tail of the id, and no made-up command, for a task no plan holds', async () => {
    const out = await run([{ type: 'status_update', tasks: [update(SECOND, { waitsForApproval: true })] }]);
    expect(out).toContain('#43c7 pending: waits for your approval: `ordewell force-start <id>` approves it');
  });
});
