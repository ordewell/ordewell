import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { expectNoHumanWait, hasGit, runScenario, task, type WorkspaceKind } from './scenarioKit';

/**
 * The scenario harness on what works today: a plan whose runner completes
 * each task runs to its end with nobody asked, in a repository and in a
 * folder that is none (ADR-0071), where every task runs in place.
 */

const kinds: WorkspaceKind[] = ['non-git', 'git'];

describe.each(kinds)('a run whose runner completes, in a %s workspace', (workspace) => {
  it.skipIf(workspace === 'git' && !hasGit)('ends with every task done and no wait for a person', async () => {
    const result = await runScenario({
      workspace,
      supervisorLevel: 'act',
      autonomy: 'full',
      autorun: true,
      settings: { mergeAtGatesAutomatically: true },
      plan: [task('t1', 1)],
      runnerScript: { t1: [{ do: 'write', file: 'one.txt' }, { do: 'complete' }] },
    });

    expectNoHumanWait(result);
    expect(result.tasks.map((t) => t.status)).toEqual(['completed']);
    expect(result.runner.spawnedIds()).toEqual(['t1']);
    // The work is in the workspace at the end: written in place, or landed from its worktree.
    expect(readFileSync(join(result.workspace, 'one.txt'), 'utf8')).toBe('written by t1\n');
    const cwd = result.runner.log.find((e) => e.kind === 'spawn' && e.taskId === 't1');
    // A folder that is no repository runs each task in place; a repository in a worktree of its own.
    if (workspace === 'non-git') expect(cwd).toMatchObject({ cwd: result.workspace });
    else expect(cwd).not.toMatchObject({ cwd: result.workspace });
  });
});

describe('what the harness records', () => {
  it('records a turn that ended without task_complete as a Mark complete wait, still open', async () => {
    const result = await runScenario({
      workspace: 'non-git',
      supervisorLevel: 'off',
      autonomy: 'full',
      autorun: true,
      plan: [task('t1', 1)],
      runnerScript: { t1: [{ do: 'end-turn' }, { do: 'end-turn' }] },
      horizonMs: 60 * 60_000,
    });

    expect(result.openWaits).toContainEqual(expect.objectContaining({ kind: 'mark-complete', taskId: 't1' }));
    expect(() => expectNoHumanWait(result)).toThrow(/mark-complete/);
  });

  it('records the Execute a person pressed when autorun is off', async () => {
    const result = await runScenario({
      workspace: 'non-git',
      supervisorLevel: 'off',
      autonomy: 'full',
      autorun: false,
      plan: [task('t1', 1)],
    });

    expect(result.concluded).toBe(true);
    expect(result.waits).toContainEqual(expect.objectContaining({ kind: 'awaiting-user', source: 'execute' }));
    expect(() => expectNoHumanWait(result, { strict: true })).toThrow(/execute/);
  });

  it('records a Bash permission with its command and cwd as an approval card nobody answers', async () => {
    const result = await runScenario({
      workspace: 'non-git',
      supervisorLevel: 'off',
      autonomy: 'guarded',
      autorun: true,
      plan: [task('t1', 1)],
      runnerScript: { t1: [{ do: 'permission', command: 'rm -rf build' }, { do: 'complete' }] },
      horizonMs: 60 * 60_000,
    });

    expect(result.openWaits).toContainEqual(expect.objectContaining({ kind: 'approval-card', taskId: 't1' }));
    expect(result.runner.log).toContainEqual(expect.objectContaining({ kind: 'permission', command: 'rm -rf build', cwd: result.workspace, answer: 'open' }));
    expect(result.runner.sessions[0].answers).toEqual([]);
    expect(result.runner.left('t1')).toEqual([{ do: 'complete' }]);
  });

  it('moves the clock past a provider error\'s backoff, and the retried turn completes', async () => {
    const result = await runScenario({
      workspace: 'non-git',
      supervisorLevel: 'off',
      autonomy: 'full',
      autorun: true,
      plan: [task('t1', 1)],
      runnerScript: { t1: [{ do: 'fail-turn', error: 'transient' }, { do: 'complete' }] },
    });

    expectNoHumanWait(result);
    expect(result.elapsedMs).toBeGreaterThan(0);
    expect(result.tasks[0].status).toBe('completed');
  });

  it('records a usage limit with no known reset as a wait', async () => {
    const result = await runScenario({
      workspace: 'non-git',
      supervisorLevel: 'off',
      autonomy: 'full',
      autorun: true,
      plan: [task('t1', 1)],
      runnerScript: { t1: [{ do: 'usage-limit' }, { do: 'complete' }] },
      horizonMs: 60 * 60_000,
    });

    expect(result.openWaits.map((w) => w.source)).toContain('usage-limit');
  });
});
