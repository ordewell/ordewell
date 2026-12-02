import { describe, expect, it } from 'vitest';
import type { Task } from '../../models/Task';
import { RunnerRegistry } from '../../plugins/RunnerRegistry';
import { runnerModesFrom } from '../ModeResolver';
import { plannedTask } from '../PlannedTask';
import { expectNoHumanWait, hasGit, runScenario, task, type ScenarioResult, type WorkspaceKind } from './scenarioKit';

/**
 * A task's mode chosen by the autonomy level follows the level the user has
 * as it launches, not the one it was planned under: a plan written under
 * Guarded and run after a switch to Full runs in Full's mode, so the
 * repository-configuration hold's Full bypass (ADR-0028) applies and the run
 * never stalls on it. A mode set on purpose stays as it is.
 *
 * Claude Code's manifest tags `auto` for Guarded and `bypassPermissions` for
 * Full; `acceptEdits` is neither, and `plan` is its read-only mode.
 */

const GUARDED = 'auto';
const FULL = 'bypassPermissions';

/** The plan the planner's own intake lands under a level: every mode as a submitted plan gets it. */
function planUnder(full: boolean, specs: Record<string, unknown>[]): Task[] {
  const catalog = { runners: ['claude-code'], runnerModes: runnerModesFrom(new RunnerRegistry(), ['claude-code']), autonomousDefault: full };
  return specs.map((spec, i) => ({ ...plannedTask({ assignedRunner: 'claude-code', dependencies: [], ...spec }, catalog).task, order: i + 1 }));
}

/** t1 writes runner configuration the next task's launch finds changed since the run started. */
const PLUGIN_EDIT = { t1: [{ do: 'write' as const, file: '.claude-plugin/plugin.json', content: '{"name":"x"}\n' }, { do: 'complete' as const }] };

const twoTasks = [
  { id: 't1', title: 'Task t1', prompt: 'do t1' },
  { id: 't2', title: 'Task t2', prompt: 'do t2', dependencies: ['t1'] },
];

const spawnedModes = (result: ScenarioResult) => Object.fromEntries(result.runner.runner.spawn.mock.calls.map(([o]) => [o.taskId, o.mode]));

const kinds: WorkspaceKind[] = ['non-git', 'git'];

describe.each(kinds)('modes at launch, in a %s workspace', (workspace) => {
  it.skipIf(workspace === 'git' && !hasGit)('a plan made under Guarded runs in Full\'s mode once the user switches to Full, and is not held for configuration', async () => {
    const plan = planUnder(false, twoTasks);
    expect(plan.map((t) => [t.taskMode, t.taskModeSource])).toEqual([[GUARDED, 'default'], [GUARDED, 'default']]);

    const result = await runScenario({
      workspace,
      supervisorLevel: 'act',
      autonomy: 'guarded',
      autorun: false,
      settings: { mergeAtGatesAutomatically: true },
      plan,
      runnerScript: PLUGIN_EDIT,
      beforeExecute: ({ config }) => { config.autonomousMode = true; },
      horizonMs: 2 * 60 * 60_000,
    });

    expectNoHumanWait(result);
    expect(spawnedModes(result)).toEqual({ t1: FULL, t2: FULL });
    // The plan says what each task ran in.
    expect(result.tasks.map((t) => [t.status, t.taskMode])).toEqual([['completed', FULL], ['completed', FULL]]);
  });

  it.skipIf(workspace === 'git' && !hasGit)('a plan made under Full runs in Guarded\'s mode once the user switches to Guarded', async () => {
    const plan = planUnder(true, twoTasks);
    expect(plan.map((t) => t.taskMode)).toEqual([FULL, FULL]);

    const result = await runScenario({
      workspace,
      supervisorLevel: 'act',
      autonomy: 'full',
      autorun: false,
      settings: { mergeAtGatesAutomatically: true },
      plan,
      beforeExecute: ({ config }) => { config.autonomousMode = false; },
    });

    expectNoHumanWait(result);
    expect(spawnedModes(result)).toEqual({ t1: GUARDED, t2: GUARDED });
    expect(result.tasks.map((t) => t.taskMode)).toEqual([GUARDED, GUARDED]);
  });
});

describe('modes set on purpose', () => {
  it('a mode the user picked by hand stays, whichever level it matches', async () => {
    const plan = planUnder(true, [{ id: 't1', title: 'Task t1', prompt: 'do t1' }, { id: 't2', title: 'Task t2', prompt: 'do t2' }]);

    const result = await runScenario({
      workspace: 'non-git',
      supervisorLevel: 'act',
      autonomy: 'full',
      autorun: false,
      plan,
      beforeExecute: async ({ session }) => {
        // Guarded's own mode, picked by hand under Full: a level says nothing of it.
        await session.updateTask('t1', { taskMode: GUARDED });
        await session.updateTask('t2', { taskMode: 'acceptEdits' });
      },
    });

    expectNoHumanWait(result);
    expect(spawnedModes(result)).toEqual({ t1: GUARDED, t2: 'acceptEdits' });
    expect(result.tasks.map((t) => [t.taskMode, t.taskModeSource])).toEqual([[GUARDED, 'explicit'], ['acceptEdits', 'explicit']]);
  });

  it('a read-only task keeps its read-only mode under either level', async () => {
    const plan = planUnder(false, [{ id: 't1', title: 'Task t1', prompt: 'look at t1', readOnly: true }]);
    expect(plan[0]).toMatchObject({ taskMode: 'plan', taskModeSource: 'explicit' });

    const result = await runScenario({
      workspace: 'non-git',
      supervisorLevel: 'act',
      autonomy: 'guarded',
      autorun: false,
      plan,
      beforeExecute: ({ config }) => { config.autonomousMode = true; },
    });

    expect(spawnedModes(result)).toEqual({ t1: 'plan' });
  });
});

describe('a plan saved before modes said where they came from', () => {
  it('re-resolves a mode that is a level\'s own, and keeps any other', async () => {
    // As an older build saved them: a mode, and nothing of how it was chosen.
    const plan = [
      task('t1', 1, { taskMode: GUARDED }),
      task('t2', 2, { taskMode: FULL }),
      task('t3', 3, { taskMode: 'acceptEdits' }),
    ];
    for (const t of plan) expect(t.taskModeSource).toBeUndefined();

    const toFull = await runScenario({ workspace: 'non-git', supervisorLevel: 'act', autonomy: 'full', autorun: true, plan });
    expectNoHumanWait(toFull);
    expect(spawnedModes(toFull)).toEqual({ t1: FULL, t2: FULL, t3: 'acceptEdits' });
  });

  it('re-resolves the other way under Guarded', async () => {
    const plan = [task('t1', 1, { taskMode: FULL }), task('t2', 2, { taskMode: 'acceptEdits' })];

    const result = await runScenario({ workspace: 'non-git', supervisorLevel: 'act', autonomy: 'guarded', autorun: true, plan });
    expectNoHumanWait(result);
    expect(spawnedModes(result)).toEqual({ t1: GUARDED, t2: 'acceptEdits' });
  });
});
