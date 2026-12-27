/*
 * Parallel tasks limits the working tasks of a whole tree and nothing else
 * (ADR-0055 D18): real trees two levels deep, on real repositories, with only
 * the runners and the planners' models faked.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { LeaseHost } from '../sessionLease';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import type { IAiService } from '../AiService';
import type { IRunner } from '../../interfaces/IRunner';
import { createTask, type Task } from '../../models/Task';
import { fakeConfig, FakeRunnerSession, patient, removeDir } from '../../testing';
import { saveSession } from '../../utils/sessionStore';
import { openTaskLog } from '../../utils/taskLogStore';
import { closeSessions, fakeFs, makeSession, scriptedPlanner, type PlannerTurn as Turn } from './sessionTestKit';
import { roots, repo, heldTasks, isolation, planOf, delegated, check, SUBMIT, childTask, DONE, statusOf } from './delegatedTaskKit';

afterEach(async () => {
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});

const quiet = () => ({ signal: new AbortController().signal });
const deeper = { id: 'e', order: 1, title: 'Deeper subtree', description: 'deeper', type: 'delegated', goal: 'Write a', budget: { tokens: 3_000_000 }, protectedPaths: ['tests/'], sliceType: 'AFK', dependencies: [] };
const deeperCheck = { id: 'f', order: 2, title: 'Check the deeper subtree', description: 'check', type: 'ai', prompt: 'read it', readOnly: true, sliceType: 'AFK', autonomy: 'AFK', dependencies: ['e'] };
const BLOCKED: Turn = async (tools) => { await tools.taskComplete!({ status: 'blocked', summary: 'Not now.', reason: 'Not now.' }, quiet()); };

/** A root with work of its own beside a delegated task `d`, whose plan delegates `e`. */
function twoLevels({ outer, inner, runner, parallel, beside }: { outer: Turn[]; inner: Turn[]; runner: IRunner; parallel: number; beside: Task[] }) {
  const root = repo();
  const planners = { d: scriptedPlanner(outer), e: scriptedPlanner(inner) };
  const parent = makeSession({
    runner, isolation: isolation(), workspaceRoot: () => root, saveSession, openTaskLog, leaseHost: new LeaseHost(), sessionId: 'session-root',
    config: fakeConfig({ maxParallelSessions: parallel }),
    settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', delegationTokens: 5_000_000 } }),
    delegationOffered: true,
    childDeps: (task) => ({ aiService: { reset: vi.fn(), ...planners[task.id as 'd' | 'e'].service } as unknown as IAiService, fsAdapter: { ...fakeFs(), getWorkspaceRoot: () => root } }),
  });
  const tasks = [...beside, delegated({ order: 8, grants: ['delegate'], budget: { tokens: 4_000_000 } }), check({ order: 9 })];
  parent.loadPlan({ ...planOf(tasks), runners: ['claude-code'] }, 'the root goal', root, { sessionId: 'session-root' });
  return { parent, planners };
}

describe('Parallel tasks counts the working tasks of a whole tree, and nothing else', () => {
  it('limit 1, one long task: subplanners open, one answers the other\'s question, and both end while it still runs', async () => {
    const held = heldTasks({}, ['long']);
    let answered = '';
    const { parent } = twoLevels({
      parallel: 1,
      runner: held.runner,
      beside: [createTask({ id: 'long', order: 1, title: 'A long task', prompt: 'take long' })],
      outer: [
        SUBMIT([deeper, deeperCheck]),
        async (tools, text) => {
          expect(text).toContain('Which file?');
          const reply = await tools.answerCheckpoint!({ task: 'e', answer: 'reject', reason: 'a.txt', raiseTokens: undefined }, quiet());
          if (reply.isError) throw new Error(reply.text);
        },
        BLOCKED,
      ],
      inner: [
        async (tools) => { await tools.checkpoint!({ question: 'Which file?' }, quiet()); },
        async (tools, text) => { answered = text; await BLOCKED(tools, text); },
      ],
    });
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });

    await vi.waitFor(() => expect(statusOf(parent, 'd')).toBe('failed'), { timeout: 20_000 });

    expect(answered).toContain('a.txt');
    expect(held.runner.spawned).toEqual(['long']);
    expect(statusOf(parent, 'long')).toBe('in_progress');
  }, patient(40_000));

  it('never has more than the limit at work across three plans, and all of it gets done', async () => {
    const atWork = new Set<string>();
    let most = 0;
    const done: string[] = [];
    const runner: IRunner = {
      spawn: vi.fn(async (opts) => {
        const session = new FakeRunnerSession(`s-${opts.taskId}`, opts.taskId);
        atWork.add(opts.taskId);
        most = Math.max(most, atWork.size);
        // Not before two have been at work: where readying the next worktree outlasts a task, two would never meet.
        const finish = (): void => {
          if (most < 2) { setTimeout(finish, 50); return; }
          atWork.delete(opts.taskId);
          done.push(opts.taskId);
          session.reportComplete({ status: 'done', summary: 'Done.' });
        };
        setTimeout(finish, 600);
        return session;
      }),
      stop: vi.fn(), stopAll: vi.fn(), activeCount: 0,
    };
    const { parent } = twoLevels({
      parallel: 2,
      runner,
      beside: ['r1', 'r2', 'r3'].map((id, i) => createTask({ id, order: i + 1, title: id, prompt: id })),
      outer: [SUBMIT([deeper, deeperCheck, childTask('s1', 3), childTask('s2', 4)]), DONE],
      inner: [SUBMIT([childTask('a', 1), childTask('b', 2), childTask('g', 3)]), DONE],
    });
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });

    await vi.waitFor(() => expect([...done].sort()).toEqual(expect.arrayContaining(['a', 'b', 'g', 'r1', 'r2', 'r3', 's1', 's2'])), { timeout: 40_000 });

    expect(most).toBe(2);
  }, patient(60_000));
});
