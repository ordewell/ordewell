/*
 * Three levels of child plans end to end, on real repositories (ADR-0055 D19,
 * ADR-0056 M2, M5): a subplanner delegates again by default while its depth
 * lasts, each level lands into its parent's branch, only the root touches the
 * user's branch, and the level with no depth left is told nothing of delegation
 * and refused one.
 */

// Helpers: delegatedTaskKit.ts

import { describe, it, expect, afterEach, vi } from 'vitest';
import { existsSync } from 'fs';
import { join } from 'path';
import { LeaseHost } from '../sessionLease';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import type { IAiService } from '../AiService';
import { fakeConfig, patient, removeDir } from '../../testing';
import { saveSession } from '../../utils/sessionStore';
import { openTaskLog } from '../../utils/taskLogStore';
import { closeSessions, fakeFs, makeSession, scriptedPlanner, type PlannerTurn as Turn } from './sessionTestKit';
import { git, roots, repo, writingRunner, isolation, planOf, delegated, check, SUBMIT, childTask, statusOf } from './delegatedTaskKit';

afterEach(async () => {
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});

const quiet = () => ({ signal: new AbortController().signal });

/** A delegated task as a subplanner writes it, asking for no grants: what it hands down is the default. */
const subtree = (id: string, tokens: number) => ({ id, order: 1, title: `Subtree ${id}`, description: id, type: 'delegated', goal: 'Write a', budget: { tokens }, protectedPaths: ['tests/'], sliceType: 'AFK', dependencies: [] });
const checkOf = (id: string, of: string) => ({ id, order: 2, title: `Check ${of}`, description: 'check', type: 'ai', prompt: 'read it', readOnly: true, sliceType: 'AFK', autonomy: 'AFK', dependencies: [of] });

const landed = (subject: string): Turn => async (tools) => {
  const reply = await tools.taskComplete!({ status: 'done', summary: 'Written.', commit: { subject } }, quiet());
  if (reply.isError) throw new Error(reply.text);
};

describe('three levels down, at a depth limit of 3 (ADR-0055 D19, ADR-0056 M2)', () => {
  it('nests by default, lands each level into its parent\'s branch, and refuses a fourth', async () => {
    const root = repo();
    const refused: string[] = [];
    const planners = {
      d: scriptedPlanner([SUBMIT([subtree('e', 10_000_000), checkOf('f', 'e')]), landed('Land level 1')]),
      e: scriptedPlanner([
        async (tools, text) => {
          // A level can never hand a child more than it has.
          const past = await tools.submitPlan!({ tasks: [subtree('g', 10_000_001), checkOf('h', 'g')] as never }, quiet());
          refused.push(past.isError ? past.text : 'accepted');
          await SUBMIT([subtree('g', 4_000_000), checkOf('h', 'g')])(tools, text);
        },
        landed('Land level 2'),
      ]),
      g: scriptedPlanner([
        async (tools, text) => {
          const deeper = await tools.submitPlan!({ tasks: [subtree('z', 3_000_000), checkOf('y', 'z')] as never }, quiet());
          refused.push(deeper.isError ? deeper.text : 'accepted');
          await SUBMIT([childTask('a', 1)])(tools, text);
        },
        landed('Land level 3'),
      ]),
    };
    const parent = makeSession({
      runner: writingRunner({ a: ['a.txt'] }), isolation: isolation(), workspaceRoot: () => root, saveSession, openTaskLog, leaseHost: new LeaseHost(), sessionId: 'session-root',
      config: fakeConfig({ maxParallelSessions: 3 }),
      settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', delegationTokens: 50_000_000, delegationDepth: 3 } }),
      delegationOffered: true,
      childDeps: (task) => ({ aiService: { reset: vi.fn(), ...planners[task.id as 'd' | 'e' | 'g'].service } as unknown as IAiService, fsAdapter: { ...fakeFs(), getWorkspaceRoot: () => root } }),
    });
    parent.loadPlan({ ...planOf([delegated({ budget: { tokens: 20_000_000 } }), check()]), runners: ['claude-code'] }, 'the root goal', root, { sessionId: 'session-root' });
    const main = git(root, 'rev-parse', 'main');

    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(statusOf(parent, 'c')).toBe('completed'), { timeout: 90_000 });

    // Each level is told how deep it may still go; the bottom one is told nothing of delegation, but still its plan's size.
    expect(planners.d.requests[0].delegation).toMatchObject({ depth: 2, delegatedTasks: 8, tasksPerPlan: 30, grantable: ['delegate', 'research'] });
    expect(planners.e.requests[0].delegation).toMatchObject({ depth: 1, grantable: ['research'] });
    expect(planners.g.requests[0].delegation).toBeUndefined();
    expect(planners.g.requests[0].plannerTools?.delegates).toBeUndefined();
    expect(planners.g.requests[0].subplanner?.tasksPerPlan).toBe(30);
    expect(refused).toEqual([
      expect.stringContaining('Level 2 refused limits.tokens'),
      expect.stringContaining('Level 3 refused limits.depth: asked a child, and there is no depth left.'),
    ]);

    // Each level's work came up through its parent's branch to the root's integration branch.
    const integration = parent.planState?.isolation?.run.repos[0].integrationBranch ?? '';
    expect(git(root, 'ls-tree', '-r', '--name-only', integration).split('\n')).toEqual(['README.md', 'a.txt', 'tests/guard.txt']);
    const subjects = git(root, 'log', '--format=%s', integration).split('\n');
    for (const level of ['Land level 1', 'Land level 2', 'Land level 3']) expect(subjects).toContain(`Merge: ${level}`);
    // Only the root touches the user's branch.
    expect(git(root, 'rev-parse', 'main')).toBe(main);
    expect(existsSync(join(root, 'a.txt'))).toBe(false);
    parent.destroy();
  }, patient(120_000));
});
