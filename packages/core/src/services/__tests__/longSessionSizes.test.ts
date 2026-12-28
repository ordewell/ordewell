import { describe, it, expect } from 'vitest';
import type { TaskLogEvent } from '../../models/TaskLog';
import type { HandoffDigest } from '../../models/Handoff';
import { createTask, type Task } from '../../models/Task';
import type { TaskOp } from '../TaskOps';
import { plannerToolHandler, type PlannerToolsHost } from '../plannerTools';
import { readTask } from '../readTask';
import { longHandoff, longPlan, planTexts, titleOf } from './fixtures/longSession';
import { FakeRunnerSession, fakeConfig, makeSession, testWorkspace } from './sessionTestKit';
import type { IRunner } from '../../interfaces/IRunner';

/**
 * What Ordewell adds to a planner's context over a long session, in
 * characters. Each budget sits just above today's size, as in
 * `promptSizeBudgets.test.ts`: raise one only with what the words buy.
 */

const within = (text: string, size: number, budget: number): void => {
  expect(size, `"${text}" is ${size} characters, over its budget of ${budget}`).toBeLessThanOrEqual(budget);
};

const CONTEXT = { signal: new AbortController().signal };

/** A handler over `host`, with what no test here reads left out. */
const handlerOver = (host: Partial<PlannerToolsHost>) => plannerToolHandler({
  turnId: () => 'turn', numbers: () => ({ next: 1, gone: [] }), read: async (_signature: string, answer: () => Promise<unknown>) => ({ status: 'ok', value: await answer(), landNow: false }), ...host,
} as unknown as PlannerToolsHost);

describe('what Ordewell adds to a planner\'s context over a long session', () => {
  it('keeps the plan and its changes within budget over 109 turns of a plan with 760 tasks', () => {
    const texts = planTexts(longPlan());

    within('plan: first block', texts[0].length, 14_000);
    within('plan: 109 turns', texts.join('').length, 84_600);
  });

  it('keeps the answer to an edit that adds five tasks within budget', async () => {
    const added = [1, 2, 3, 4, 5].map((n) => ({ id: `00000000-0000-4000-8000-00000000000${n}`, ref: `#${760 + n}`, title: titleOf(n) }));
    const said = new Set<string>();
    const handler = handlerOver({
      firstInAnswer: (text) => !said.has(text) && Boolean(said.add(text)),
      editPlan: async () => ({ ok: true, summary: added.map((t) => `Added "${t.title}"`), tasks: added, handles: Object.fromEntries(added.map((t, i) => [`step-${i + 1}`, t])) }),
    });
    const ops = added.map((t) => ({ op: 'add', task: { title: t.title, prompt: 'x' } })) as unknown as TaskOp[];

    within('edit_plan: first of a context', (await handler.editPlan!({ ops }, CONTEXT)).text.length, 420);
    within('edit_plan: every later one', (await handler.editPlan!({ ops }, CONTEXT)).text.length, 200);
  });

  it('keeps the answer to a run_plan with ten tasks running within budget', async () => {
    const runner = { spawn: async (opts: { taskId: string }) => new FakeRunnerSession(opts.taskId, opts.taskId), stop: () => {}, stopAll: () => {}, activeCount: 0 } as unknown as IRunner;
    const session = makeSession({ runner, config: fakeConfig({ autonomousMode: true, maxParallelSessions: 10 }) });
    const now = new Date().toISOString();
    const tasks = Array.from({ length: 12 }, (_, i) => createTask({ id: `t${i + 1}`, order: i + 1, title: titleOf(i + 1), prompt: 'x', assignedRunner: 'claude-code', taskMode: 'acceptEdits' }));
    session.loadPlan({ tasks, generatedAt: now, status: 'approved', runners: ['claude-code'], lastUpdated: now }, 'goal', testWorkspace, { persist: false });

    within('run_plan: ten started', (await session.execute({ command: 'run_plan' }, { kind: 'planner-turn' })).message.length, 160);
    within('run_plan: ten running', (await session.execute({ command: 'run_plan' }, { kind: 'planner-turn' })).message.length, 170);
  });

  it('keeps a handoff a planner reads within budget', async () => {
    const task: Task = createTask({ id: 't1', order: 1, title: 'Keep the queue', prompt: 'x', status: 'completed', handoff: { ...longHandoff(), report: undefined } as HandoffDigest });
    const events: TaskLogEvent[] = [{ type: 'handoff', timestamp: '2026-01-01T00:00:00Z', handoff: longHandoff() } as unknown as TaskLogEvent];
    const handler = handlerOver({ tasks: () => [task], taskLogAttempts: () => [1], taskLog: () => events, liveOutput: () => null, lastAttempt: () => null });

    within('handoff: task_query', (await handler.taskQuery!({ tasks: ['#1'], fields: ['handoff'] }, CONTEXT)).text.length, 3_950);
    within('handoff: task_output', (await handler.taskOutput!({ task: '#1' }, CONTEXT)).text.length, 4_120);
    within('handoff: read', readTask({ task: '#1' }, undefined, [task], { attempts: () => [1], events: () => events }).text.length, 3_580);
  });
});
