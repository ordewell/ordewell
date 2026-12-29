/*
 * A question has one place at every moment (ADR-0053), whatever order things
 * happen in: seeded orders of what can happen to it and to its planner, on a
 * fake clock with no git. questionPlace.test.ts holds the orders that matter by name.
 */

import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTask } from '../../models/Task';
import { FakeWorktreeIsolation, patient } from '../../testing';
import type { IAiService } from '../AiService';
import { PLANNER_DECISION_MS } from '../RunnerApprovals';
import { WAKE_UP_RATE } from '../LoopGuards';
import { WAKE_DEBOUNCE_MS } from '../Supervisor';
import { closeSessions, fakeFs, scriptedPlanner, testWorkspace } from './sessionTestKit';
import { ctx, NOW, prose, settled, SPINS, spin, spinnable, supervised, task, until } from './supervisorTestKit';

const SEEDS = Array.from({ length: 12 }, (_, i) => i + 1);
const STEPS = 60;
const SECOND = 1_000;
const CHILDREN = ['d', 'e'] as const;

const letGo: (() => void)[] = [];

beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
afterEach(async () => {
  // A child's turn still waiting to be told would keep its session open.
  letGo.splice(0).forEach((go) => go());
  vi.useRealTimers();
  await closeSessions();
});

/** The same numbers from the same seed on every machine. */
function numbers(seed: number): () => number {
  let state = seed * 2654435761;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A run at Act with a failing task and two subplanners, each of which asks a new question whenever it is told to and has none waiting. */
async function run() {
  const children = Object.fromEntries(CHILDREN.map((id) => {
    let asked = 0;
    let open = () => undefined as void;
    let over = false;
    letGo.push(() => { over = true; open(); });
    const turn = async (tools: Parameters<Parameters<typeof scriptedPlanner>[0][number]>[0]) => {
      if (!over) await new Promise<void>((resolve) => { open = resolve; });
      open = () => undefined;
      if (over) return;
      await tools.checkpoint!({ question: `Which rate, ${id} ${++asked}?` }, ctx);
    };
    return [id, { ask: () => open(), planner: scriptedPlanner(Array.from({ length: 80 }, () => turn)) }];
  }));
  const isolation = new FakeWorktreeIsolation();
  isolation.worktrees = join(testWorkspace, '.ordewell', 'worktrees');
  const env = await supervised([
    ...spinnable(),
    ...CHILDREN.map((id, i) => createTask({ id, order: 4 + i, title: `Task ${id}`, type: 'delegated', goal: 'Look', readOnly: true, budget: { tokens: 2_000_000 } })),
    task('t6', 6, { dependencies: ['d'] }),
  ], {
    isolation, workspace: testWorkspace, settings: { ...SPINS, delegationTokens: 40_000_000, delegationDepth: 2 }, delegationOffered: true, config: { maxParallelSessions: 8 },
    childDeps: (of) => ({ aiService: { reset: vi.fn(), ...children[of.id].planner.service } as unknown as IAiService, fsAdapter: fakeFs() }),
  });
  await until(() => CHILDREN.every((id) => children[id].planner.asked.length === 1));
  return { env, children };
}

async function play(seed: number): Promise<{ log: string[]; hidden: number; paused: number; turns: number }> {
  const { env, children } = await run();
  const next = numbers(seed);
  const log: string[] = [];
  // Every other order starts one idle turn short of a pause.
  if (seed % 2 === 0) await spin(env, WAKE_UP_RATE.max);
  const over = new Set<number>(env.planner.calls.keys());
  const failed = new Set<number>();
  const live = () => env.planner.calls.findIndex((_, i) => !over.has(i));
  const plan = () => env.session.planState!;
  const pausedUntil = () => env.session.supervisorAwayUntil;
  const end = (how: (call: (typeof env.planner.calls)[number]) => void) => {
    const at = live();
    if (at === -1) return;
    over.add(at);
    how(env.planner.calls[at]);
  };
  const clock = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); };
  const actions: [string, number, () => unknown][] = [
    ['d asks', 3, () => children.d.ask()],
    ['e asks', 3, () => children.e.ask()],
    ['t1 fails', 5, () => { if (plan().tasks.find((t) => t.id === 't1')?.status === 'in_progress') env.run.of('t1').reportComplete({ status: 'failed', summary: '', reason: `it broke ${log.length}` }); }],
    ['the planner starts t1 again', 5, async () => { if (live() !== -1) await env.planner.tools().retryTask!({ task: '1', from: 'fresh', message: `Try ${log.length}.` }, ctx); }],
    ['the planner leaves it', 8, () => end((call) => call.finish(prose('I leave it.')))],
    ['the planner answers one', 1, async () => {
      if (live() === -1) return;
      const id = CHILDREN.find((of) => env.session.awaitsCheckpoint(of));
      if (id) await env.planner.tools().answerCheckpoint!({ task: id, answer: 'approve', reason: 'The low one.' }, ctx);
    }],
    ['the turn fails', 1, () => end((call) => { failed.add(env.planner.calls.indexOf(call)); call.fail(new Error('the provider is down')); })],
    ['the user stops the turn', 1, () => { const at = live(); if (at !== -1) { over.add(at); env.session.stopPlanner(); } }],
    ['its context pauses it, or goes on', 1, () => {
      if (plan().plannerContextPause) delete plan().plannerContextPause;
      else if (live() === -1) plan().plannerContextPause = { at: new Date().toISOString() } as never;
    }],
    ['a moment', 8, () => clock(WAKE_DEBOUNCE_MS)],
    ['a minute', 3, () => clock(60 * SECOND)],
    ['six minutes', 1, () => clock(360 * SECOND)],
    ['the pause ends', 1, () => { const at = pausedUntil(); return at === undefined ? undefined : clock(at - Date.now()); }],
  ];
  const total = actions.reduce((sum, [, weight]) => sum + weight, 0);
  const alone = new Map<string, number>();
  let hidden = 0;
  let paused = 0;
  for (let step = 0; step < STEPS; step++) {
    let pick = next() * total;
    const [name, , act] = actions.find(([, weight]) => (pick -= weight) < 0)!;
    log.push(`${step} ${name}`);
    await act();
    await settled();
    await settled();
    if (pausedUntil() !== undefined) paused++;
    const list = env.session.escalations().filter((e) => e.kind === 'checkpoint').map((e) => e.task?.id);
    expect(new Set(list).size, `listed twice\n${log.join('\n')}`).toBe(list.length);
    for (const id of CHILDREN) {
      if (!env.session.awaitsCheckpoint(id) || list.includes(id)) {
        alone.delete(id);
        continue;
      }
      hidden++;
      const gathered = plan().supervision?.wake?.policy.attention.some((e) => (e.kind === 'waiting_input' && e.taskId === id)
        || ((e.kind === 'failure_standing' || e.kind === 'run_held') && (e.taskId === id || e.taskIds?.includes(id)))) ?? false;
      const sent = plan().pendingTurns?.some((t) => t.asks?.includes(id) || t.reminds?.includes(id)) ?? false;
      const reading = live() !== -1 && [`Which rate, ${id} `, `"Task ${id}" is still`].some((words) => env.planner.calls[live()].message.includes(words));
      const where = `${id} is hidden: gathered ${gathered}, sent ${sent}, reading ${reading}, paused ${pausedUntil() !== undefined}, on its context ${plan().plannerContextPause !== undefined}\n${log.join('\n')}`;
      expect(gathered || sent || reading, `nobody will be told: ${where}`).toBe(true);
      expect(plan().plannerContextPause !== undefined && !reading, `no turn can open: ${where}`).toBe(false);
      // Only a pause may keep it longer than its planner's half of its time, and only what the pause holds.
      if (gathered && pausedUntil() !== undefined) alone.delete(id);
      else if (!alone.has(id)) alone.set(id, Date.now());
      else expect(Date.now() - alone.get(id)!, `for too long: ${where}`).toBeLessThanOrEqual(PLANNER_DECISION_MS);
    }
  }
  const update = (at: number) => env.planner.calls[at]?.message.split('Run update:')[1];
  // A turn that failed or ran out of time is tried again on the same update.
  const triedAgain = (at: number) => update(at)?.startsWith(update(at - 1)?.split('\n\n')[0] ?? 'none') === true && (failed.has(at - 1) || env.planner.calls[at - 1]?.signal?.aborted === true);
  for (const id of CHILDREN) {
    const reminders = [...env.planner.calls.keys()].filter((at) => update(at)?.includes(`"Task ${id}" is still waiting at a checkpoint`) && !triedAgain(at)).length;
    const asked = children[id].planner.asked.length;
    expect(reminders, `reminded of ${id} more than once a question\n${log.join('\n')}`).toBeLessThanOrEqual(asked);
  }
  return { log, hidden, paused, turns: env.planner.calls.length };
}

describe('where a question is in any order of events', () => {
  it.each(SEEDS)('is with a planner that will be told of it, or with the person: order %i', async (seed) => {
    const { log } = await play(seed);
    expect(log).toHaveLength(STEPS);
  }, patient(60_000));
});
