import { describe, it, expect } from 'vitest';
import { applyTaskOps, taskOpsProtocol } from '../TaskOps';
import { taskOpSchema, taskSpecSchema } from '../TaskSpec';
import { replacesRefusals } from '../Replaces';
import { PlanChangeCheck, type PlanChangeScope } from '../PlanChangeCheck';
import { validatePlanTasks } from '../PlanValidator';
import { createTask, type Task, type TaskStatus } from '../../models/Task';

const RUNNERS = ['claude-code'];

/** #1 passed, #2 failed, #3 waits on #2. */
function failedPlan(status: TaskStatus = 'failed'): Task[] {
  return [
    createTask({ id: 'a', order: 1, title: 'Setup', prompt: 'setup', assignedRunner: 'claude-code', status: 'completed' }),
    createTask({ id: 'b', order: 2, title: 'Land PR', prompt: 'land', dependencies: ['a'], assignedRunner: 'claude-code', status }),
    createTask({ id: 'c', order: 3, title: 'Announce', prompt: 'announce', dependencies: ['b'], assignedRunner: 'claude-code' }),
  ];
}

describe('the replaces link in task ops', () => {
  it('links a task an add op makes to the failed task it names, by id', () => {
    const res = applyTaskOps(failedPlan(), [
      { op: 'add', task: { title: 'Land PR again', prompt: 'land the moved head', dependencies: ['#1'], replaces: ['#2'] } },
    ], RUNNERS);
    expect(res.errors).toEqual([]);
    expect(res.tasks.find((t) => t.title === 'Land PR again')?.replaces).toEqual(['b']);
  });

  it('links the task a merge makes, and a split part, to the failed task each names', () => {
    const plan = [...failedPlan(), createTask({ id: 'd', order: 4, title: 'Docs', prompt: 'docs', assignedRunner: 'claude-code' }), createTask({ id: 'e', order: 5, title: 'Notes', prompt: 'notes', assignedRunner: 'claude-code' })];
    const merged = applyTaskOps(plan, [{ op: 'merge', taskIds: ['#4', '#5'], merged: { title: 'Land and write up', replaces: ['#2'] } }], RUNNERS);
    expect(merged.errors).toEqual([]);
    expect(merged.tasks.find((t) => t.title === 'Land and write up')?.replaces).toEqual(['b']);

    const split = applyTaskOps(plan, [{ op: 'split', taskId: '#4', parts: [{ title: 'Land again', replaces: ['#2'] }, { title: 'Write docs' }] }], RUNNERS);
    expect(split.errors).toEqual([]);
    expect(split.tasks.find((t) => t.title === 'Land again')?.replaces).toEqual(['b']);
    expect(split.tasks.find((t) => t.title === 'Write docs')).not.toHaveProperty('replaces');
  });

  it.each([
    ['in_progress', /running/],
    ['pending', /not started/],
    ['completed', /passed/],
    ['skipped', /skipped/],
  ] as const)('refuses to replace a task that is %s, saying why', (status, why) => {
    const plan = failedPlan(status);
    const res = applyTaskOps(plan, [
      { op: 'add', task: { title: 'Land PR again', prompt: 'land', replaces: ['#2'] } },
    ], RUNNERS);
    expect(res.ok).toBe(false);
    expect(res.tasks).toBe(plan);
    expect(res.errors[0]).toMatch(/op 1 \(add\)/);
    expect(res.errors[0]).toMatch(/"replaces"/);
    expect(res.errors[0]).toMatch(why);
  });

  it('links a re-armed task through its changes, and refuses one that names itself', () => {
    const plan = [...failedPlan(), createTask({ id: 'd', order: 4, title: 'Land PR by hand', prompt: 'land', assignedRunner: 'claude-code', status: 'failed' })];
    const res = applyTaskOps(plan, [{ op: 'rearm', taskId: '#4', changes: { prompt: 'land the moved head', replaces: ['#2'] } }], RUNNERS);
    expect(res.errors).toEqual([]);
    expect(res.tasks.find((t) => t.id === 'd')).toMatchObject({ status: 'pending', prompt: 'land the moved head', replaces: ['b'] });

    const self = applyTaskOps(plan, [{ op: 'rearm', taskId: '#4', changes: { replaces: ['#4'] } }], RUNNERS);
    expect(self.ok).toBe(false);
    expect(self.errors[0]).toMatch(/op 1 \(rearm\).*cannot redo itself/);
  });

  it('refuses links that would form a cycle', () => {
    // Two failed tasks a whole plan's rewrite links to each other: each status allows it, the cycle does not.
    const before = [...failedPlan(), createTask({ id: 'd', order: 4, title: 'Redo', prompt: 'redo', assignedRunner: 'claude-code', status: 'failed' })];
    const after = before.map((t) => (t.id === 'b' ? { ...t, replaces: ['d'] } : t.id === 'd' ? { ...t, replaces: ['b'] } : t));
    const refusals = replacesRefusals(before, after);
    expect(refusals.map((r) => r.taskId)).toEqual(['b', 'd']);
    expect(refusals[0].message).toMatch(/cycle/);
  });

  it('refuses a replacement that waits, directly or through others, on the task it redoes', () => {
    const direct = applyTaskOps(failedPlan(), [
      { op: 'add', task: { title: 'Land PR again', prompt: 'land', dependencies: ['#2'], replaces: ['#2'] } },
    ], RUNNERS);
    expect(direct.ok).toBe(false);
    expect(direct.errors[0]).toMatch(/op 1 \(add\).*waits on that task/);

    // #3 waits on the failed #2, so a redo that waits on #3 waits on #2 too.
    const indirect = applyTaskOps(failedPlan(), [
      { op: 'add', task: { title: 'Land PR again', prompt: 'land', dependencies: ['#3'], replaces: ['#2'] } },
    ], RUNNERS);
    expect(indirect.ok).toBe(false);
    expect(indirect.errors[0]).toMatch(/waits on that task/);

    const rearm = applyTaskOps(
      [...failedPlan(), createTask({ id: 'd', order: 4, title: 'Redo', prompt: 'redo', dependencies: ['b'], assignedRunner: 'claude-code', status: 'failed' })],
      [{ op: 'rearm', taskId: '#4', changes: { replaces: ['#2'] } }],
      RUNNERS,
    );
    expect(rearm.ok).toBe(false);
    expect(rearm.errors[0]).toMatch(/op 1 \(rearm\).*waits on that task/);
  });

  it('lets a replacement wait on a skipped task: a skip releases its dependents, whatever it waited on', () => {
    // #3 waits on the failed #2 and was skipped; the redo waits on #3 and so is released.
    const plan = failedPlan().map((t) => (t.id === 'c' ? { ...t, status: 'skipped' as TaskStatus } : t));
    const res = applyTaskOps(plan, [
      { op: 'add', task: { title: 'Land PR again', prompt: 'land', dependencies: ['#3'], replaces: ['#2'] } },
    ], RUNNERS);
    expect(res.errors).toEqual([]);
    expect(res.tasks.find((t) => t.title === 'Land PR again')?.replaces).toEqual(['b']);
  });

  it('refuses a replacement readiness would hold behind a skipped task that waits on a reverted target', () => {
    // #2 is pending and held after a revert; #3 waits on it and was skipped; the redo waits on #3,
    // yet readiness walks through the skip to #2, so it could not start while the link hides #2.
    const plan = failedPlan('pending').map((t) => (t.id === 'b' ? { ...t, reverted: true as const } : t.id === 'c' ? { ...t, status: 'skipped' as TaskStatus } : t));
    const res = applyTaskOps(plan, [
      { op: 'add', task: { title: 'Land PR again', prompt: 'land', dependencies: ['#3'], replaces: ['#2'] } },
    ], RUNNERS);
    expect(res.ok).toBe(false);
    expect(res.errors[0]).toMatch(/op 1 \(add\).*waits on that task/);
  });

  it('refuses a replacement behind a loop check that waits on the replaced body task', () => {
    // #2 is pending and held after a revert, and is the body of #3's loop, which it depends on; #3 failed a
    // round and waits for #2 to land. The redo waits on #3, so it could not start until #2 passes, yet the
    // link would hide #2.
    const plan = failedPlan('pending').map((t) => (t.id === 'b'
      ? { ...t, reverted: true as const, dependencies: ['c'] }
      : t.id === 'c'
        ? { ...t, status: 'failed' as TaskStatus, dependencies: [], loop: { body: ['b'], maxRounds: 3 }, loopRound: 1, verdict: { outcome: 'fail' as const, reported: 'failed' as const, reason: 'wanting', checks: [], decidedAt: 'now' } }
        : t));
    const res = applyTaskOps(plan, [
      { op: 'add', task: { title: 'Land PR again', prompt: 'land', dependencies: ['#3'], replaces: ['#2'] } },
    ], RUNNERS);
    expect(res.ok).toBe(false);
    expect(res.errors[0]).toMatch(/op 1 \(add\).*waits on that task/);
  });

  it('lets a replacement wait on a completed task that waited on the task it redoes', () => {
    // #3 passed and landed, so readiness holds the redo for nothing behind it.
    const plan = failedPlan('pending').map((t) => (t.id === 'b' ? { ...t, reverted: true as const } : t.id === 'c' ? { ...t, status: 'completed' as TaskStatus } : t));
    const res = applyTaskOps(plan, [
      { op: 'add', task: { title: 'Land PR again', prompt: 'land', dependencies: ['#3'], replaces: ['#2'] } },
    ], RUNNERS);
    expect(res.errors).toEqual([]);
    expect(res.tasks.find((t) => t.title === 'Land PR again')?.replaces).toEqual(['b']);
  });

  it('refuses "replaces" on an update: only a task being added or re-armed redoes another', () => {
    const plan = failedPlan();
    const res = applyTaskOps(plan, [{ op: 'update', taskId: '#3', changes: { replaces: ['#2'] } }], RUNNERS);
    expect(res.ok).toBe(false);
    expect(res.errors[0]).toMatch(/op 1 \(update\).*"replaces".*add.*rearm/);
  });

  it('a re-arm of the replaced task takes it out of every link', () => {
    const plan = [
      ...failedPlan(),
      createTask({ id: 'd', order: 4, title: 'Redo', prompt: 'redo', assignedRunner: 'claude-code', replaces: ['b'] }),
    ];
    const res = applyTaskOps(plan, [{ op: 'rearm', taskId: '#2' }], RUNNERS);
    expect(res.errors).toEqual([]);
    expect(res.tasks.find((t) => t.id === 'd')?.replaces).toBeUndefined();
  });
});

describe('the replaces link in a whole plan', () => {
  function session(tasks: Task[]) {
    const scope: PlanChangeScope = {
      tasks: () => tasks,
      runners: () => ['claude-code'],
      catalog: () => ({ modelsByRunner: {} }),
    };
    return new PlanChangeCheck(scope);
  }
  const restated = (t: Task) => ({ id: t.id, title: t.title, description: t.title, prompt: t.prompt, dependencies: t.dependencies, sliceType: 'AFK', autonomy: 'AFK', assignedRunner: 'claude-code' });

  it('lands a new task\'s link to the failed task it names by #order, as its id', async () => {
    const plan = failedPlan();
    const check = session(plan);
    const tasks = [...plan.map(restated), { ...restated(plan[1]), id: 'redo', title: 'Land PR again', replaces: ['#2'] }];
    const submitted = await check.check({ kind: 'plan', tasks }, 'submit');
    expect(submitted.ok).toBe(true);
    const landed = await check.check({ kind: 'plan', tasks: submitted.ok ? submitted.tasks : [] }, 'land');
    expect(landed.ok ? landed.tasks.find((t) => t.id === 'redo')?.replaces : landed.errors).toEqual(['b']);
  });

  it('refuses, as it lands, a link to a task that passed', async () => {
    const plan = failedPlan();
    const check = session(plan);
    const tasks = [...plan.map(restated), { ...restated(plan[1]), id: 'redo', title: 'Land PR again', replaces: ['a'] }];
    const landed = await check.check({ kind: 'plan', tasks: validatePlanTasks({ tasks }, ['claude-code']).ok ? (validatePlanTasks({ tasks }, ['claude-code']) as { tasks: Task[] }).tasks : [] }, 'land');
    expect(landed.ok).toBe(false);
    expect(landed.ok ? '' : landed.errors[0].message).toMatch(/"replaces".*passed/);
  });

  it('keeps a link the rewrite leaves unstated', async () => {
    const plan = [...failedPlan(), createTask({ id: 'redo', order: 4, title: 'Land PR again', prompt: 'land', assignedRunner: 'claude-code', replaces: ['b'] })];
    const check = session(plan);
    const tasks = validatePlanTasks({ tasks: plan.map(restated) }, ['claude-code']);
    const landed = await check.check({ kind: 'plan', tasks: tasks.ok ? tasks.tasks : [] }, 'land');
    expect(landed.ok ? landed.tasks.find((t) => t.id === 'redo')?.replaces : landed.errors).toEqual(['b']);
  });
});

describe('the replaces link as the planner is taught it', () => {
  it.each([false, true])('tells the planner, tools %s, to set "replaces" whenever a task it adds or re-arms redoes a failed one', (tools) => {
    const text = taskOpsProtocol('', tools).join('\n');
    expect(text).toMatch(/Whenever a task you add .* or re-arm redoes a failed.*set "replaces"/);
    expect(text).toMatch(/"op":"rearm".*"replaces"\?/);
  });

  it('takes "replaces" in edit_plan\'s ops and submit_plan\'s tasks, and refuses a misshapen one', () => {
    expect(taskOpSchema().safeParse({ op: 'add', task: { title: 'Redo', replaces: ['#2'] } }).success).toBe(true);
    expect(taskOpSchema().safeParse({ op: 'rearm', taskId: '#4', changes: { replaces: ['#2'] } }).success).toBe(true);
    expect(taskOpSchema().safeParse({ op: 'add', task: { title: 'Redo', replaces: '#2' } }).success).toBe(false);
    expect(taskSpecSchema().safeParse({ title: 'Redo', replaces: ['#2'] }).success).toBe(true);
  });
});
