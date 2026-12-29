import { describe, expect, it } from 'vitest';
import { IDLE_ACTIVITY, startAttemptUsage, type RunView } from '@ordewell/core';
import { surfacePlan, surfaceTask } from '../../../session/__tests__/fakeDaemon';
import { describeEdges, graphTasks, planShape, type GraphContext } from '../graphModel';
import { nodesOf, runTask, shapeOf } from './fixtures';

const CTX: GraphContext = { handoffPending: false, now: new Date('2026-11-03T12:00:00Z') };
const lines = (tasks: Parameters<typeof shapeOf>[0]): string[] => [...shapeOf(tasks).dependsOn].flatMap(([id, deps]) => deps.map((dep) => `${dep}->${id}`));

describe('planShape: who waits for whom', () => {
  it('has each top-level task\'s dependencies, and those that depend on it', () => {
    const shape = shapeOf([
      runTask({ id: 'c', order: 3, dependencies: ['a', 'b'] }),
      runTask({ id: 'a', order: 1 }),
      runTask({ id: 'b', order: 2, dependencies: ['a'] }),
    ]);
    expect(shape.order).toEqual(['a', 'b', 'c']);
    expect([...shape.dependsOn.get('c')!].sort()).toEqual(['a', 'b']);
    expect([...shape.dependents.get('a')!].sort()).toEqual(['b', 'c']);
  });

  it('draws a dependency on a subtask as one on the top-level task that holds it', () => {
    expect(lines([
      runTask({ id: 'a', order: 1, subtasks: [runTask({ id: 'a1', order: 1 })] }),
      runTask({ id: 'b', order: 2, dependencies: ['a1'] }),
    ])).toEqual(['a->b']);
  });

  it('reads "*" as every task it stands for, and none of what follows it (ADR-0077)', () => {
    const tasks = [
      runTask({ id: 'a', order: 1 }),
      runTask({ id: 'b', order: 2 }),
      runTask({ id: 'suite', order: 3, dependencies: ['*'] }),
      runTask({ id: 'after', order: 4, dependencies: ['suite'] }),
    ];
    expect(lines(tasks).sort()).toEqual(['a->suite', 'b->suite', 'suite->after']);
    expect([...shapeOf(tasks).afterAll]).toEqual(['suite']);
  });

  it('ignores a dependency on a task that is not in the plan, and on itself', () => {
    expect(lines([runTask({ id: 'a', order: 1, dependencies: ['gone', 'a'] })])).toEqual([]);
  });

  it('refuses to lay out a loop of dependencies and names the tasks in it', () => {
    const read = planShape([
      runTask({ id: 'a', order: 1, dependencies: ['b'] }),
      runTask({ id: 'b', order: 2, dependencies: ['a'] }),
      runTask({ id: 'c', order: 3 }),
    ]);
    expect(read).toEqual({ ok: false, reason: expect.stringContaining('#1, #2') });
  });

  it('has the same key across a status change, and another when a dependency or a task is added', () => {
    const key = (tasks: Parameters<typeof shapeOf>[0]): string => shapeOf(tasks).key;
    const plan = [runTask({ id: 'a', order: 1 }), runTask({ id: 'b', order: 2 })];
    expect(key([{ ...plan[0]!, status: 'completed' }, plan[1]!])).toBe(key(plan));
    expect(new Set([key(plan), key([plan[0]!, { ...plan[1]!, dependencies: ['a'] }]), key([...plan, runTask({ id: 'c', order: 3 })])]).size).toBe(3);
  });
});

describe('graphNodes: stages', () => {
  it('puts a task one stage past the latest of its dependencies, so a long chain and a shortcut agree', () => {
    const nodes = nodesOf([
      runTask({ id: 'a', order: 1 }),
      runTask({ id: 'b', order: 2, dependencies: ['a'] }),
      runTask({ id: 'c', order: 3, dependencies: ['b'] }),
      runTask({ id: 'd', order: 4, dependencies: ['a', 'c'] }),
      runTask({ id: 'e', order: 5 }),
    ], CTX);
    expect(nodes.map((n) => [n.id, n.stage])).toEqual([['a', 1], ['b', 2], ['c', 3], ['d', 4], ['e', 1]]);
  });

  it('stages a task by a dependency on a subtask as one on the task holding it', () => {
    const nodes = nodesOf([
      runTask({ id: 'p', order: 1, subtasks: [runTask({ id: 'p1', order: 1 })] }),
      runTask({ id: 'q', order: 2, dependencies: ['p1'] }),
    ], CTX);
    expect(nodes.map((n) => n.stage)).toEqual([1, 2]);
  });
});

describe('graphNodes: what a node says', () => {
  it('is named by its order, title and status, and describes its edges', () => {
    const nodes = nodesOf([
      runTask({ id: 'a', order: 1, title: 'Add the route', status: 'completed' }),
      runTask({ id: 'b', order: 2, title: 'Wire it up', dependencies: ['a'] }),
    ], CTX);
    const [a, b] = nodes;
    expect(a!.label).toMatch(/^#1 Add the route, /);
    expect(a!.description).toMatch(/^stage 1; #2 depends on it; /);
    expect(b!.description).toMatch(/^stage 2; depends on #1; /);
  });

  it('says a task behind a failed one is blocked, and a landed one waits for the merge', () => {
    const tasks = [
      runTask({ id: 'a', order: 1, status: 'failed' }),
      runTask({ id: 'b', order: 2, dependencies: ['a'] }),
      runTask({ id: 'c', order: 3, status: 'completed', isolation: { state: 'integrated' } as never }),
    ];
    expect(nodesOf(tasks, { ...CTX, handoffPending: true }).map(({ status }) => status.id)).toEqual(['failed', 'blocked', 'waiting-for-merge']);
    expect(nodesOf(tasks, CTX)[2]!.status.id).toBe('passed');
  });

  it('says the runner, model and effort of an AI task and nothing of a manual one', () => {
    const nodes = nodesOf([
      runTask({ id: 'a', order: 1, type: 'ai', assignedRunner: 'claude-code', assignedModel: { modelId: 'm', modelLabel: 'Opus', thinkingEffort: 'high' } as never }),
      runTask({ id: 'b', order: 2, type: 'user' }),
    ], CTX);
    expect(nodes[0]!.assignment).toBe('Claude Code · Opus · high');
    expect(nodes[0]!.lane).toEqual({ kind: 'ai', runner: 'claude-code', model: 'Opus' });
    expect(nodes[0]!.description).toContain('Claude Code · Opus · high');
    expect(nodes[1]!.assignment).toBeNull();
    expect(nodes[1]!.lane).toEqual({ kind: 'user' });
    expect(nodes[1]!.badges).toEqual([]);
  });

  it('says who does an AI task in the shared words', () => {
    const nodes = nodesOf([
      runTask({ id: 'a', order: 1, type: 'ai', assignedRunner: 'opencode', assignedModel: { modelId: 'opencode-go/deepseek-v4.1-flash', thinkingEffort: 'xhigh' } as never }),
      runTask({ id: 'b', order: 2, type: 'ai', assignedRunner: 'codex' }),
    ], CTX);
    expect(nodes[0]!.lane).toEqual({ kind: 'ai', runner: 'opencode', model: 'opencode-go/deepseek-v4.1-flash' });
    expect(nodes[0]!.assignment).toBe('OpenCode · opencode-go/deepseek-v4.1-flash · extra high');
    expect(nodes[1]!.lane).toEqual({ kind: 'ai', runner: 'codex', model: 'default model' });
  });

  it('flags a card whose runner is signed out, and names the way in', () => {
    const signIn = {
      runner: 'codex', label: 'Codex', action: 'login' as const,
      hint: 'Codex is not signed in. Sign in with /login codex, or run codex login.',
    };
    const nodes = nodesOf([
      runTask({ id: 'a', order: 1, type: 'ai', assignedRunner: 'codex' }),
      runTask({ id: 'b', order: 2, type: 'ai', assignedRunner: 'claude-code' }),
    ], { ...CTX, signInByRunner: { codex: signIn } });
    expect(nodes[0]!.signIn).toEqual(signIn);
    expect(nodes[0]!.lane).toEqual({ kind: 'ai', runner: 'codex', model: 'default model' });
    expect(nodes[0]!.description).toContain('signed out');
    expect(nodes[1]!.signIn).toBeUndefined();
  });

  it('says a script\'s first line of command', () => {
    const nodes = nodesOf([runTask({ id: 'a', order: 1, type: 'script', commands: [['npm', 'test'], ['npm', 'run', 'lint']] })], CTX);
    expect(nodes[0]!.lane).toEqual({ kind: 'script', command: 'npm test' });
    expect(nodes[0]!.assignment).toBeNull();
  });

  it('badges a read-only mode, an ops task and a human-in-the-loop one', () => {
    const ctx: GraphContext = { ...CTX, modesByRunner: { 'claude-code': [{ id: 'build' }, { id: 'plan', readOnly: true }] } };
    const nodes = nodesOf([
      runTask({ id: 'a', order: 1, type: 'ai', assignedRunner: 'claude-code', taskMode: 'plan' }),
      runTask({ id: 'b', order: 2, type: 'ai', assignedRunner: 'claude-code', taskMode: 'build', ops: true }),
      runTask({ id: 'c', order: 3, type: 'ai', assignedRunner: 'claude-code', autonomy: 'HITL' }),
      runTask({ id: 'd', order: 4, type: 'user', autonomy: 'HITL' }),
    ], ctx);
    expect(nodes.map((n) => n.badges.map((b) => b.kind))).toEqual([['read-only'], ['ops'], ['hitl'], []]);
  });

  it('times only the attempt that runs, from its start', () => {
    const started = '2026-11-03T11:58:00Z';
    const nodes = nodesOf([
      runTask({ id: 'a', order: 1, status: 'in_progress', attemptUsage: [startAttemptUsage(1, 'claude-code', started)] }),
      runTask({ id: 'b', order: 2, status: 'completed', attemptUsage: [{ ...startAttemptUsage(1, 'claude-code', started), endedAt: '2026-11-03T12:00:10Z', wallTimeMs: 130_000 }] }),
      runTask({ id: 'c', order: 3 }),
    ], CTX);
    expect(nodes.map((n) => n.since)).toEqual([started, null, null]);
  });

  it('badges a research task', () => {
    const nodes = nodesOf([runTask({ id: 'a', order: 1, type: 'ai', research: true, assignedRunner: 'claude-code' })], CTX);
    expect(nodes[0]!.badges.map((b) => b.label)).toContain('Research');
  });

  it('changes its viewKey exactly when what it draws changes', () => {
    const before = nodesOf([runTask({ id: 'a', order: 1 })], CTX)[0]!;
    const same = nodesOf([runTask({ id: 'a', order: 1 })], CTX)[0]!;
    const after = nodesOf([runTask({ id: 'a', order: 1, status: 'in_progress' })], CTX)[0]!;
    expect(same.viewKey).toBe(before.viewKey);
    expect(after.viewKey).not.toBe(before.viewKey);
  });
});

describe('graphNodes: what a task holds', () => {
  it('counts its subtasks, which have no card of their own', () => {
    const nodes = nodesOf([
      runTask({ id: 'a', order: 1 }),
      runTask({ id: 'p', order: 2, subtasks: [runTask({ id: 'p1', order: 1 }), runTask({ id: 'p2', order: 2 })] }),
    ], CTX);
    expect(nodes.map(({ id, holds }) => [id, holds])).toEqual([['a', null], ['p', '2 subtasks']]);
  });

  it('says how far a delegated task\'s child plan is', () => {
    const [node] = nodesOf([runTask({ id: 'd', order: 1, type: 'delegated', status: 'in_progress', delegation: { tasks: { completed: 2, running: 1, waiting: 0, pending: 1, failed: 0, skipped: 0 }, tokens: { budget: 10, left: 5 } } })], CTX);
    expect(node!.holds).toMatch(/^Child plan · /);
  });
});

describe('graphNodes: loops', () => {
  const tasks = (round?: number) => [
    runTask({ id: 'check', order: 1, status: 'in_progress', loop: { body: ['fix'], maxRounds: 3 }, loopRound: round }),
    runTask({ id: 'fix', order: 2, dependencies: ['check'] }),
  ];

  it('badges the check with its round of the most, and its body with the check it runs for', () => {
    const nodes = nodesOf(tasks(2), CTX);
    expect(nodes[0]!.loop).toMatchObject({ role: 'check', label: '2/3' });
    expect(nodes[1]!.loop).toMatchObject({ role: 'body', label: '#1' });
  });

  it('starts at round 1 and never shows a round past the most', () => {
    expect(nodesOf(tasks(), CTX)[0]!.loop?.label).toBe('1/3');
    expect(nodesOf(tasks(9), CTX)[0]!.loop?.label).toBe('3/3');
  });

  it('has no line back: the body depends on the check and nothing returns', () => {
    expect(lines(tasks(1))).toEqual(['check->fix']);
    expect([...shapeOf(tasks(1)).loopOf]).toEqual([['fix', 'check']]);
  });

  it('badges a task in no loop with nothing', () => {
    expect(nodesOf([runTask({ id: 'a', order: 1 })], CTX)[0]!.loop).toBeNull();
  });
});

describe('describeEdges', () => {
  it('words each case', () => {
    expect(describeEdges([], [])).toBe('no dependencies');
    expect(describeEdges(['#1'], ['#3'])).toBe('depends on #1; #3 depends on it');
    expect(describeEdges([], ['#2', '#3', '#4'])).toBe('#2, #3 and #4 depend on it');
  });

  it('counts what is too much to listen to', () => {
    const many = Array.from({ length: 700 }, (_, i) => `#${i + 1}`);
    expect(describeEdges(many, ['#701'])).toBe('depends on 700 tasks; #701 depends on it');
    expect(describeEdges([], many)).toBe('700 tasks depend on it');
  });
});

describe('graphTasks', () => {
  const plan = surfacePlan([
    surfaceTask({ id: 'a', order: 1, title: 'One' }),
    surfaceTask({ id: 'b', order: 2, title: 'Two', dependencies: ['a'] }),
  ]);
  const idle = { tasks: [], runMerge: null, handoff: null, mergeResult: null, activity: IDLE_ACTIVITY, escalations: [] } as RunView;

  it('draws a plan that has not started, which the run holds nothing of yet', () => {
    expect(graphTasks(plan, idle).map((t) => t.id)).toEqual(['a', 'b']);
  });

  it('takes the run\'s entry where it has one, being the newer word on a task', () => {
    const running = runTask({ id: 'a', order: 1, status: 'in_progress', attempted: true });
    const tasks = graphTasks(plan, { ...idle, tasks: [running] });
    expect(tasks[0]).toBe(running);
    expect(tasks[1]!.id).toBe('b');
  });

  it('falls back to the run alone when there is no plan', () => {
    const only = runTask({ id: 'a', order: 1 });
    expect(graphTasks(null, { ...idle, tasks: [only] })).toEqual([only]);
  });
});
