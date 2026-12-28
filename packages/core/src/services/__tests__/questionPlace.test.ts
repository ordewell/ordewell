/*
 * A question has one place at every moment (ADR-0053): with a planner that will
 * be told of it, or with the person. Each order in which it can be asked, read,
 * left and paused over is forced here on a fake clock, with no git, so none
 * hangs on how fast the machine is.
 */

import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTask, failInterruptedTasks } from '../../models/Task';
import { FakeWorktreeIsolation } from '../../testing';
import type { IAiService } from '../AiService';
import { WAKE_UP_RATE } from '../LoopGuards';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import { WAKE_DEBOUNCE_MS } from '../Supervisor';
import { closeSessions, fakeFs, makeSession, scriptedPlanner, testWorkspace, type PlannerTurn } from './sessionTestKit';
import { childTask, SUBMIT } from './delegationTestKit';
import { breaks, ctx, heldPlanner, NOW, prose, settled, SPINS, spin, spinnable, supervised, task, until, type Env } from './supervisorTestKit';

const MINUTE = 60_000;
const QUESTION = 'Which rate for uk?';

beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
afterEach(async () => {
  vi.useRealTimers();
  await closeSessions();
});

/** A run at Act with a task to spin on and a subplanner, `d`, that asks once told to; `behind` has a task wait for `d`. */
async function withSubplanner({ behind = false, spins = false } = {}) {
  let ask = () => undefined as void;
  const told = new Promise<void>((resolve) => { ask = resolve; });
  const again: PlannerTurn = async (tools, text) => {
    if (/"Write x" failed/.test(text)) await tools.retryTask!({ task: 'x', from: 'fresh', message: `Try ${Date.now()}.` }, ctx);
  };
  const child = scriptedPlanner([async (tools, text) => {
    if (spins) await SUBMIT([childTask('x', 1), childTask('y', 2, ['x']), childTask('z', 3)])(tools, text);
    await told;
    const reply = await tools.checkpoint!({ question: QUESTION }, ctx);
    if (reply.isError) throw new Error(reply.text);
  }, ...Array.from({ length: 20 }, () => again)]);
  const d = createTask({ id: 'd', order: 4, title: 'Task d', type: 'delegated', goal: 'Look', readOnly: true, budget: { tokens: 2_000_000 } });
  const isolation = new FakeWorktreeIsolation();
  isolation.worktrees = join(testWorkspace, '.ordewell', 'worktrees');
  const env = await supervised([...spinnable(), d, ...(behind ? [task('t5', 5, { dependencies: ['d'] })] : [])], {
    isolation, workspace: testWorkspace, settings: { ...SPINS, delegationTokens: 40_000_000, delegationDepth: 2 }, delegationOffered: true, config: { maxParallelSessions: 8 },
    childDeps: () => ({ aiService: { reset: vi.fn(), ...child.service } as unknown as IAiService, fsAdapter: fakeFs() }),
  });
  await until(() => child.asked.length === 1);
  return {
    ...env,
    asks: async () => {
      ask();
      await until(() => env.session.awaitsCheckpoint('d'));
    },
    /** Its own task fails until its wake-up guard pauses it too. */
    childPauses: async () => {
      for (let i = 0; i <= WAKE_UP_RATE.max; i++) {
        const spawns = env.run.spawnedIds().length;
        env.run.of('x').reportComplete({ status: 'failed', summary: '', reason: `it broke ${i}` });
        await settled();
        await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
        if (i < WAKE_UP_RATE.max) await until(() => env.run.spawnedIds().length === spawns + 1);
      }
    },
  };
}

const withPerson = (env: Env) => env.session.escalations().some((e) => e.kind === 'checkpoint' && e.task?.id === 'd');
const pausedUntil = (env: Env) => env.session.supervisorAwayUntil;
const mentions = (env: Env) => env.planner.calls.filter((call) => call.message.includes(QUESTION) || /"Task d" is still waiting at a checkpoint/.test(call.message)).length;

/** The next turn opens once its wake-up is due, and is left open. */
async function turnOpens(env: Env, open: () => Promise<void>): Promise<number> {
  const turns = env.planner.calls.length;
  await open();
  await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
  await until(() => env.planner.calls.length === turns + 1);
  return turns;
}

async function ends(env: Env, turn: number): Promise<void> {
  env.planner.calls[turn].finish(prose('I leave it.'));
  await settled();
  await settled();
}

const pauses = async (env: Env) => {
  await breaks(env, 'it broke again');
  await until(() => pausedUntil(env) !== undefined);
};

describe('where a question is as the wake-up guard pauses its planner', () => {
  it('is the person\'s through the pause once it was read and left before it', async () => {
    const env = await withSubplanner();
    const turn = await turnOpens(env, env.asks);
    expect(withPerson(env)).toBe(false);
    await ends(env, turn);
    expect(withPerson(env)).toBe(true);

    await spin(env, WAKE_UP_RATE.max);
    await pauses(env);

    expect(withPerson(env)).toBe(true);
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(withPerson(env)).toBe(true);
  });

  it('is the person\'s as soon as a turn in the pause has read and left it, with no reminder to come', async () => {
    const env = await withSubplanner();
    await spin(env, WAKE_UP_RATE.max);
    await pauses(env);

    const turn = await turnOpens(env, env.asks);
    expect(withPerson(env)).toBe(false);
    await ends(env, turn);

    expect(pausedUntil(env)).toBeDefined();
    expect(withPerson(env)).toBe(true);

    await vi.advanceTimersByTimeAsync(pausedUntil(env)! - Date.now() + WAKE_DEBOUNCE_MS);
    await until(() => env.planner.calls.length === turn + 2);
    expect(mentions(env)).toBe(1);
    expect(withPerson(env)).toBe(true);
  });

  it('is the planner\'s while its reminder waits for the pause\'s end, which then brings it, and the person\'s once that is left too', async () => {
    const env = await withSubplanner({ behind: true });
    await spin(env, WAKE_UP_RATE.max);
    await pauses(env);
    await ends(env, await turnOpens(env, env.asks));
    expect(mentions(env)).toBe(1);
    expect(withPerson(env)).toBe(false);

    await vi.advanceTimersByTimeAsync(pausedUntil(env)! - Date.now());
    await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
    await until(() => mentions(env) === 2);
    expect(pausedUntil(env)).toBeUndefined();
    await ends(env, env.planner.calls.length - 1);

    expect(withPerson(env)).toBe(true);
  });

  it('is the planner\'s while the turn that reads it runs on into the pause, and the person\'s once that has left it', async () => {
    const env = await withSubplanner();
    await spin(env, WAKE_UP_RATE.max);
    const turn = await turnOpens(env, env.asks);
    await pauses(env);
    expect(withPerson(env)).toBe(false);

    await ends(env, turn);

    expect(pausedUntil(env)).toBeDefined();
    expect(withPerson(env)).toBe(true);
  });

  it('stays the person\'s when other news of its task waits for the pause\'s end', async () => {
    const env = await withSubplanner({ spins: true });
    await ends(env, await turnOpens(env, env.asks));
    await spin(env, WAKE_UP_RATE.max);
    await pauses(env);
    expect(withPerson(env)).toBe(true);

    await env.childPauses();

    expect(env.session.planState!.supervision!.wake!.policy.attention.map((e) => e.kind)).toContain('plan_paused');
    expect(withPerson(env)).toBe(true);
  });

  it('is the person\'s in the pause when the planner is paused on its context as well, which only they end', async () => {
    const env = await withSubplanner();
    await spin(env, WAKE_UP_RATE.max);
    await pauses(env);
    env.session.planState!.plannerContextPause = { at: new Date().toISOString() } as never;

    await env.asks();
    await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
    await settled();

    expect(mentions(env)).toBe(0);
    expect(withPerson(env)).toBe(true);
  });

  it('is the person\'s after a restart in the pause, which ends the child that asked and not the pause', async () => {
    const env = await withSubplanner();
    await spin(env, WAKE_UP_RATE.max);
    await pauses(env);
    const turn = await turnOpens(env, env.asks);
    const saved = structuredClone(env.session.planState!);
    failInterruptedTasks(saved.tasks, new Date().toISOString());
    await ends(env, turn);

    const again = makeSession({ aiService: heldPlanner().aiService, settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, ...SPINS } }) });
    again.loadPlan(saved, 'build it', testWorkspace);

    expect(again.supervisorAwayUntil).toBe(pausedUntil(env));
    expect(again.escalations().find((e) => e.task?.id === 'd')).toMatchObject({ kind: 'checkpoint', reason: expect.stringContaining(QUESTION) });
  });
});

describe('where a question is while its one reminder is on its way', () => {
  it('is the planner\'s through a reminder\'s turn that fails and is tried again, and the person\'s once that has left it', async () => {
    const env = await withSubplanner({ behind: true });
    const turn = await turnOpens(env, env.asks);
    env.planner.calls[turn].finish(prose('I leave it.'));
    await until(() => mentions(env) === 2);
    expect(withPerson(env)).toBe(false);

    env.planner.calls[turn + 1].fail(new Error('the provider is down'));
    await until(() => env.planner.calls.length === turn + 3);
    expect(withPerson(env)).toBe(false);
    await ends(env, turn + 2);

    expect(withPerson(env)).toBe(true);
  });
});
