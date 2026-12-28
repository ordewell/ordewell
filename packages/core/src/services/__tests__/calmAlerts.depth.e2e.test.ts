/*
 * What a subplanner is told of the health of the plans below it (ADR-0057 R4),
 * on real repositories: the same rule at every depth, each plan's own planner
 * first.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LeaseHost } from '../sessionLease';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import type { IAiService } from '../AiService';
import type { IRunner } from '../../interfaces/IRunner';
import { fakeConfig, FakeRunnerSession, patient, removeDir } from '../../testing';
import { saveSession } from '../../utils/sessionStore';
import { openTaskLog } from '../../utils/taskLogStore';
import { closeSessions, fakeFs, makeSession, scriptedPlanner, type PlannerTurn as Turn } from './sessionTestKit';
import { check, childTask, delegated, isolation, planOf, repo, roots, SUBMIT } from './delegatedTaskKit';

const WAIT = { timeout: 15_000 };

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true }); });
afterEach(async () => {
  vi.useRealTimers();
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});
const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000);

/** The root hands `d` a plan, which hands `e` one with ten million tokens, whose task `long` never ends. */
async function twoLevels() {
  const root = repo();
  const long: { session?: FakeRunnerSession } = {};
  const runner: IRunner = {
    spawn: vi.fn(async (opts) => {
      const session = new FakeRunnerSession(`s-${opts.taskId}`, opts.taskId);
      if (opts.taskId === 'long') long.session = session;
      return session;
    }),
    stop: vi.fn(), stopAll: vi.fn(), activeCount: 0,
  };
  const handsOut: Turn = SUBMIT([
    { id: 'e', order: 1, title: 'Level two', description: 'e', type: 'delegated', goal: 'Go on', budget: { tokens: 10_000_000 }, protectedPaths: ['tests/'], sliceType: 'AFK', dependencies: [] },
    { id: 'check-e', order: 2, title: 'Check e', description: 'check', type: 'ai', prompt: 'read it', readOnly: true, sliceType: 'AFK', autonomy: 'AFK', dependencies: ['e'] },
  ]);
  const planners = {
    d: scriptedPlanner([handsOut]),
    e: scriptedPlanner([SUBMIT([childTask('long', 1), childTask('after', 2, ['long'])])]),
  };
  const parent = makeSession({
    runner, isolation: isolation(), workspaceRoot: () => root, saveSession, openTaskLog, leaseHost: new LeaseHost(), sessionId: 'session-root',
    aiService: scriptedPlanner([]).service as IAiService,
    config: fakeConfig({ maxParallelSessions: 8 }),
    settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act', delegationTokens: 40_000_000, delegationDepth: 4 } }),
    delegationOffered: true,
    childDeps: (task) => ({ aiService: { reset: vi.fn(), ...planners[task.id as keyof typeof planners].service } as unknown as IAiService, fsAdapter: { ...fakeFs(), getWorkspaceRoot: () => root } }),
  });
  parent.loadPlan(planOf([delegated({ title: 'Level one', grants: ['delegate'], budget: { tokens: 30_000_000 } }), check()]), 'the root goal', root, { sessionId: 'session-root' });
  await parent.execute({ command: 'run_plan' }, { kind: 'user' });
  await vi.waitFor(() => expect(long.session).toBeDefined(), WAIT);
  return { parent, ...planners, long: long.session! };
}

describe('the health of a plan two levels down', () => {
  it('wakes the plan above it once its spending has run away from its work, and not before', async () => {
    const { d, long } = await twoLevels();
    const spends = (inputTokens: number) => long.emitEvent({ type: 'usage', record: { source: 'claude-code', inputTokens, outputTokens: 0, aggregate: true } });
    const told = () => d.asked.filter((text) => text.includes('spends faster than its work gets done'));

    spends(3_000_000);
    await minutes(1);
    expect(told()).toEqual([]);

    spends(2_500_000);
    await minutes(1);
    await vi.waitFor(() => expect(told()).toHaveLength(1), WAIT);
    expect(told()[0]).toMatch(/"Level two" spends faster than its work gets done: 5\.5M of its 10M tokens are spent with 0 of 2 tasks finished/);
  }, patient(60_000));

  it('leaves a silent task to its own planner while something runs there', async () => {
    const { d, e } = await twoLevels();
    const quiet = (asked: string[]) => asked.filter((text) => text.includes('has gone quiet'));

    // Ten minutes of silence, and four held.
    await minutes(15);
    await vi.waitFor(() => expect(quiet(e.asked)).toHaveLength(1), WAIT);
    await minutes(40);

    expect(quiet(d.asked)).toEqual([]);
  }, patient(60_000));
});
