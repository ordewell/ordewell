import { describe, it, expect } from 'vitest';
import { applyTaskOps, taskOpsProtocol } from '../TaskOps';
import { taskOpSchema, taskSpecSchema } from '../TaskSpec';
import { hiddenTargets, hidesTarget, replacements, replacesRefusals } from '../Replaces';
import type { StartWait } from '../readiness';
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

  it('lets a replacement wait on the task it redoes, directly or through others: it just hides nothing while it waits', () => {
    // No graph analysis guards the link: a replacement that cannot start never takes its task out of Needs you.
    const direct = applyTaskOps(failedPlan(), [
      { op: 'add', task: { title: 'Land PR again', prompt: 'land', dependencies: ['#2'], replaces: ['#2'] } },
    ], RUNNERS);
    expect(direct.errors).toEqual([]);
    expect(direct.tasks.find((t) => t.title === 'Land PR again')?.replaces).toEqual(['b']);

    const indirect = applyTaskOps(failedPlan(), [
      { op: 'add', task: { title: 'Land PR again', prompt: 'land', dependencies: ['#3'], replaces: ['#2'] } },
    ], RUNNERS);
    expect(indirect.errors).toEqual([]);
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

describe('when a replacement hides the task it redoes (hidesTarget)', () => {
  const wait: StartWait[] = [{ kind: 'dependencies', waiting: ['x'] }];

  it.each([
    ['in_progress', undefined, true],
    ['in_progress', wait, true],
    ['pending', [], true],
    ['approved', undefined, true],
    ['pending', wait, false],
    ['approved', wait, false],
    ['awaiting_user', [], false],
    ['failed', [], false],
    ['skipped', [], false],
    ['completed', [], false],
  ] as const)('a replacement %s with waits %j hides: %s', (status, waits, hides) => {
    expect(hidesTarget({ id: 'r', status }, waits)).toBe(hides);
  });

  it('reads each replacement against its own waits, and hides every task it redoes', () => {
    const tasks = [
      { id: 'r1', status: 'pending', replaces: ['a', 'b'] },
      { id: 'r2', status: 'pending', replaces: ['c'] },
      { id: 'r3', status: 'in_progress', replaces: ['d'] },
      { id: 'r4', status: 'awaiting_user', replaces: ['e'] },
    ];
    const waits = new Map([['r2', wait]]);
    expect([...hiddenTargets(tasks, waits)].sort()).toEqual(['a', 'b', 'd']);
  });
});

describe('who is redoing a task (replacements)', () => {
  const loop = { body: ['fix'], maxRounds: 3 };
  const verdict = { outcome: 'fail', reported: 'failed' };

  it.each(['pending', 'approved', 'in_progress', 'awaiting_user'])('lists a replacement %s', (status) => {
    expect(replacements([{ id: 'r', status, replaces: ['a'] }]).get('a')?.id).toBe('r');
  });

  it.each(['failed', 'skipped', 'completed'])('lists none %s', (status) => {
    expect(replacements([{ id: 'r', status, replaces: ['a'] }]).size).toBe(0);
  });

  it('lists a loop check between rounds, failed with its link kept, yet leaves the task showing', () => {
    const check = { id: 'r', status: 'failed', replaces: ['a'], loop, loopRound: 1, verdict };
    expect(replacements([check]).get('a')?.id).toBe('r');
    expect([...hiddenTargets([check], new Map())]).toEqual([]);
  });

  it('lists none for a check out of rounds, or one that could not run', () => {
    expect(replacements([{ id: 'r', status: 'failed', replaces: ['a'], loop, loopRound: 3, verdict }]).size).toBe(0);
    expect(replacements([{ id: 'r', status: 'failed', replaces: ['a'], loop, loopRound: 1, verdict: { outcome: 'fail', reported: 'blocked' } }]).size).toBe(0);
  });
});
