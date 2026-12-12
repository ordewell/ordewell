import { describe, it, expect } from 'vitest';
import { validatePlanTasks } from '../PlanValidator';
import { applyTaskOps, type TaskOp } from '../TaskOps';
import { createTask, type Task } from '../../models/Task';
import { PlanChangeCheck, requestScope, type PlanChangeScope } from '../PlanChangeCheck';
import { classifyPlannerReply, generatePlanWithRepair } from '../PlanRepair';
import { declaredWrites } from '../plannerModes';

/**
 * A change task may name the repos of its group it writes (`repos`), held on
 * every route a planner writes one: submit_plan's intake and edit_plan's ops.
 * Left out, it may write every repo (D48); a list narrows that.
 */

const GROUP = ['api', 'web'];
const runners = ['claude-code'];
const modes = { 'claude-code': [{ id: 'plan', label: 'Plan', description: '', readOnly: true }, { id: 'build', label: 'Build', description: '' }] };

const spec = (id: string, over: Record<string, unknown> = {}) => ({
  id, order: 1, title: `Task ${id}`, description: id, type: 'ai', prompt: `do ${id}`, sliceType: 'AFK', autonomy: 'AFK', dependencies: [], ...over,
});

function submitted(tasks: Record<string, unknown>[], group: readonly string[] | null = GROUP) {
  return validatePlanTasks({ tasks }, runners, modes, false, group ? { repos: group } : {});
}

function refusals(tasks: Record<string, unknown>[], group?: readonly string[] | null): { field: string; message: string }[] {
  const result = submitted(tasks, group);
  if (result.ok) throw new Error('expected a refusal');
  return result.errors.map(({ field, message }) => ({ field, message }));
}

const EMPTY = (title: string) => `Task "${title}" has an empty "repos", which says neither: leave it out for a task that may write every repo, or list the repos it writes, from api, web`;

describe('a submitted plan in a repo group', () => {
  it('takes a change task that leaves its repos out, as one that may write every repo, on every kind of change task', () => {
    const manual = { id: 'u', order: 1, title: 'Task u', description: 'u', type: 'user', sliceType: 'HITL', userSteps: [{ instruction: 'look' }] };
    const result = submitted([spec('a'), spec('o', { ops: true }), spec('h', { sliceType: 'HITL', autonomy: 'HITL' }), manual]);

    if (!result.ok) throw new Error(result.errors.map((e) => e.message).join('; '));
    expect(result.tasks.map((t) => t.repos)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('refuses an empty list, which says neither every repo nor any', () => {
    expect(refusals([spec('a', { repos: [] })])).toEqual([{ field: 'repos', message: EMPTY('Task a') }]);
    const manual = { id: 'u', order: 1, title: 'Task u', description: 'u', type: 'user', sliceType: 'HITL', userSteps: [{ instruction: 'look' }], repos: [] };
    expect(refusals([manual])).toEqual([{ field: 'repos', message: EMPTY('Task u') }]);
  });

  it('keeps the repos a change task declares on the task', () => {
    const result = submitted([spec('a', { repos: ['web'] }), spec('b', { repos: ['api', 'web'] })]);

    if (!result.ok) throw new Error(result.errors.map((e) => e.message).join('; '));
    expect(result.tasks.map((t) => t.repos)).toEqual([['web'], ['api', 'web']]);
  });

  it('refuses a name that is not a repo of the group', () => {
    expect(refusals([spec('a', { repos: ['api', 'mobile'] })])).toEqual([
      { field: 'repos', message: 'Task "Task a" has "repos" "mobile", which is no repo of the group: use api, web' },
    ]);
  });

  it('refuses a list that is not one, by its shape', () => {
    expect(refusals([spec('a', { repos: 'api' })])[0]).toEqual({ field: 'repos', message: 'Task "Task a" has "repos" "api", which must be a list of repos, as ["<repo>"]' });
  });

  it('refuses repos on a script or a delegated task, as a field its kind may not hold', () => {
    const script = { id: 's', order: 1, title: 'Task s', description: 's', type: 'script', sliceType: 'AFK', commands: [['npm', 'test']], repos: ['api'] };
    expect(refusals([script])).toEqual([{ field: 'repos', message: 'Task "Task s" is a script task, which runs its "commands" or "script" with no model: leave out "repos"' }]);

    const delegated = {
      id: 'd', order: 1, title: 'Task d', description: 'd', type: 'delegated', goal: 'reach d', sliceType: 'AFK', budget: { tokens: 500_000 }, protectedPaths: ['tests/'], repos: ['api'],
    };
    const result = validatePlanTasks({ tasks: [delegated, spec('c', { readOnly: true, dependencies: ['d'] })] }, runners, modes, false, { delegationRefusal: null, repos: GROUP });
    if (result.ok) throw new Error('expected a refusal');
    expect(result.errors.map((e) => e.field)).toEqual(['repos']);
    expect(result.errors[0].message).toMatch(/^Task "Task d" is a delegated task.*"repos"/);
  });

  it('refuses repos on a read-only or a research task, and asks none of either', () => {
    expect(refusals([spec('r', { readOnly: true, repos: ['api'] })])).toEqual([
      { field: 'repos', message: 'Task "Task r" is a read-only task, which writes no repo: leave "repos" out' },
    ]);
    expect(refusals([spec('q', { readOnly: true, research: true, repos: ['api'] })])).toEqual([
      { field: 'repos', message: 'Task "Task q" is a research task, which writes no repo: leave "repos" out' },
    ]);
    expect(refusals([spec('r', { readOnly: true, repos: [] })])).toEqual([
      { field: 'repos', message: 'Task "Task r" is a read-only task, which writes no repo: leave "repos" out' },
    ]);
    expect(submitted([spec('r', { readOnly: true }), spec('q', { readOnly: true, research: true })]).ok).toBe(true);
  });

  it('asks none of an ops task or a manual task', () => {
    const manual = { id: 'u', order: 1, title: 'Task u', description: 'u', type: 'user', sliceType: 'HITL', userSteps: [{ instruction: 'look' }] };
    expect(submitted([spec('o', { ops: true }), manual]).ok).toBe(true);
  });

  it('gives a subtask that names none its parent\'s list, and keeps one a subtask names', () => {
    const result = submitted([spec('a', { repos: ['api'], subtasks: [spec('a1'), spec('a2', { repos: ['web'] })] })]);

    if (!result.ok) throw new Error(result.errors.map((e) => e.message).join('; '));
    expect(result.tasks[0].subtasks.map((t) => t.repos)).toEqual([['api'], ['web']]);
  });

  it('gives a subtask that names none its parent\'s absence of a list, and holds one it names to the group', () => {
    const result = submitted([spec('a', { subtasks: [spec('a1'), spec('a2', { repos: ['web'] })] })]);

    if (!result.ok) throw new Error(result.errors.map((e) => e.message).join('; '));
    expect(result.tasks[0].repos).toBeUndefined();
    expect(result.tasks[0].subtasks.map((t) => t.repos)).toEqual([undefined, ['web']]);
    expect(refusals([spec('a', { subtasks: [spec('a1', { repos: [] })] })]).map((e) => e.message)).toEqual([
      'subtask "Task a1" of "Task a" has an empty "repos", which says neither: leave it out for a task that may write every repo, or list the repos it writes, from api, web',
    ]);
  });

  it('asks none of a read-only task\'s subtasks, which are read-only too', () => {
    expect(submitted([spec('r', { readOnly: true, subtasks: [spec('r1')] })]).ok).toBe(true);
  });

  it('gives a read-only subtask of a change task none of its parent\'s list', () => {
    const result = submitted([spec('a', { repos: ['api'], subtasks: [spec('a1', { readOnly: true }), spec('a2')] })]);

    if (!result.ok) throw new Error(result.errors.map((e) => e.message).join('; '));
    expect(result.tasks[0].subtasks.map((t) => t.repos)).toEqual([undefined, ['api']]);
  });
});

describe('a submitted plan with no repo group', () => {
  it('asks no repos where tasks share the workspace root, or of a lone repository', () => {
    expect(submitted([spec('a')], null).ok).toBe(true);
    expect(submitted([spec('a')], ['.']).ok).toBe(true);
  });

  it('takes both forms in a group that holds one repo, and still holds a list to it', () => {
    expect(submitted([spec('a')], ['api']).ok).toBe(true);
    expect(submitted([spec('a', { repos: ['api'] })], ['api']).ok).toBe(true);
    expect(refusals([spec('a', { repos: ['web'] })], ['api'])).toEqual([
      { field: 'repos', message: 'Task "Task a" has "repos" "web", which is no repo of the group: use api' },
    ]);
  });

  it('still holds a lone repository\'s names to it', () => {
    expect(refusals([spec('a', { repos: ['api'] })], ['.'])).toEqual([
      { field: 'repos', message: 'Task "Task a" has "repos" "api", which is no repo of the group: use .' },
    ]);
  });
});

describe('an edit in a repo group', () => {
  // A plan saved before tasks declared repos: a change task with none.
  const plan = (): Task[] => [
    createTask({ id: 'a', order: 1, title: 'Task a', prompt: 'do a', assignedRunner: 'claude-code', taskMode: 'build', sliceType: 'AFK', autonomy: 'AFK', repos: ['api'] }),
    createTask({ id: 'old', order: 2, title: 'Task old', prompt: 'do old', assignedRunner: 'claude-code', taskMode: 'build', sliceType: 'AFK', autonomy: 'AFK' }),
  ];
  const edit = (ops: unknown[], group: readonly string[] = GROUP) =>
    applyTaskOps(plan(), ops as TaskOp[], runners, { modelsByRunner: {}, runnerModes: modes }, undefined, { repos: group });

  it('takes an added change task that names no repos, or one that does, and refuses an empty list', () => {
    const omitted = edit([{ op: 'add', task: spec('n') }]);
    expect(omitted.ok).toBe(true);
    expect(omitted.tasks.find((t) => t.title === 'Task n')?.repos).toBeUndefined();
    const refused = edit([{ op: 'add', task: spec('n', { repos: [] }) }]);
    expect(refused.ok).toBe(false);
    expect(refused.errors.join('\n')).toContain('has an empty "repos", which says neither');

    const added = edit([{ op: 'add', task: spec('n', { repos: ['web'] }) }]);
    expect(added.ok).toBe(true);
    expect(added.tasks.find((t) => t.title === 'Task n')?.repos).toEqual(['web']);
  });
});

describe('an edit to the tasks a plan holds, in a repo group', () => {
  const plan = (): Task[] => [
    createTask({ id: 'a', order: 1, title: 'Task a', prompt: 'do a', assignedRunner: 'claude-code', taskMode: 'build', sliceType: 'AFK', autonomy: 'AFK', repos: ['api'] }),
    createTask({ id: 'b', order: 2, title: 'Task b', prompt: 'do b', assignedRunner: 'claude-code', taskMode: 'build', sliceType: 'AFK', autonomy: 'AFK', repos: ['web'] }),
    // Saved before tasks declared repos.
    createTask({ id: 'old', order: 3, title: 'Task old', prompt: 'do old', assignedRunner: 'claude-code', taskMode: 'build', sliceType: 'AFK', autonomy: 'AFK' }),
  ];
  const edit = (ops: unknown[]) => applyTaskOps(plan(), ops as TaskOp[], runners, { modelsByRunner: {}, runnerModes: modes }, undefined, { repos: GROUP });
  const refusal = (ops: unknown[]): string => {
    const result = edit(ops);
    if (result.ok) throw new Error('expected a refusal');
    return result.errors.join('\n');
  };

  it('takes an edit to a task saved with none that leaves its repos alone, and one that declares them', () => {
    expect(edit([{ op: 'update', taskId: 'old', changes: { title: 'Task older' } }]).ok).toBe(true);
    const declared = edit([{ op: 'update', taskId: 'old', changes: { repos: ['api', 'web'] } }]);
    expect(declared.ok).toBe(true);
    expect(declared.tasks.find((t) => t.id === 'old')?.repos).toEqual(['api', 'web']);
  });

  it('refuses an update that names a repo outside the group, even on a task saved with none', () => {
    expect(refusal([{ op: 'update', taskId: 'a', changes: { repos: ['mobile'] } }])).toContain('has "repos" "mobile", which is no repo of the group: use api, web');
    expect(refusal([{ op: 'update', taskId: 'old', changes: { repos: ['mobile'] } }])).toContain('has "repos" "mobile"');
  });

  it('refuses an update to an empty list, and takes one that leaves the list out, as a task that may write every repo', () => {
    expect(refusal([{ op: 'update', taskId: 'a', changes: { repos: [] } }])).toContain('has an empty "repos", which says neither');
    const cleared = edit([{ op: 'update', taskId: 'a', changes: { repos: null } }]);
    expect(cleared.ok).toBe(true);
    expect(cleared.tasks.find((t) => t.id === 'a')?.repos).toBeUndefined();
  });

  it('refuses making a task read-only while it still declares repos, and takes it with them cleared', () => {
    expect(refusal([{ op: 'update', taskId: 'a', changes: { readOnly: true } }])).toContain('is a read-only task, which writes no repo: leave "repos" out');
    const readOnly = edit([{ op: 'update', taskId: 'a', changes: { readOnly: true, repos: null } }]);
    expect(readOnly.ok).toBe(true);
    expect(readOnly.tasks.find((t) => t.id === 'a')).not.toHaveProperty('repos', null);
  });

  it('refuses repos on a task turned into a script', () => {
    expect(refusal([{ op: 'update', taskId: 'a', changes: { type: 'script', commands: [['npm', 'test']], repos: ['api'] } }])).toContain('leave out "repos"');
    const flipped = edit([{ op: 'update', taskId: 'a', changes: { type: 'script', commands: [['npm', 'test']] } }]);
    expect(flipped.ok).toBe(true);
    expect(flipped.tasks.find((t) => t.id === 'a')?.repos).toBeUndefined();
  });

  it('gives each part of a split the task\'s repos, unless the part names its own', () => {
    const split = edit([{ op: 'split', taskId: 'a', parts: [{ title: 'Part 1', prompt: 'one', sliceType: 'AFK', autonomy: 'AFK' }, { title: 'Part 2', prompt: 'two', sliceType: 'AFK', autonomy: 'AFK', repos: ['web'] }] }]);

    if (!split.ok) throw new Error(split.errors.join('; '));
    expect(split.tasks.filter((t) => t.title.startsWith('Part')).map((t) => t.repos)).toEqual([['api'], ['web']]);
  });

  it('gives a read-only part of a split none of the task\'s repos', () => {
    const split = edit([{ op: 'split', taskId: 'a', parts: [{ title: 'Look', prompt: 'look', sliceType: 'AFK', autonomy: 'AFK', readOnly: true }, { title: 'Change', prompt: 'change', sliceType: 'AFK', autonomy: 'AFK' }] }]);

    if (!split.ok) throw new Error(split.errors.join('; '));
    expect(split.tasks.filter((t) => t.title === 'Look' || t.title === 'Change').map((t) => t.repos)).toEqual([undefined, ['api']]);
  });
  it('gives a merged task every repo the merged tasks declared', () => {
    const merged = edit([{ op: 'merge', taskIds: ['a', 'b'], merged: { title: 'Both', sliceType: 'AFK', autonomy: 'AFK' } }]);

    if (!merged.ok) throw new Error(merged.errors.join('; '));
    expect(merged.tasks.find((t) => t.title === 'Both')?.repos).toEqual(['api', 'web']);
  });

  it('gives a merged task every repo when a merged change task names none, and ignores a read-only one, which names none either', () => {
    const merged = edit([{ op: 'merge', taskIds: ['a', 'old'], merged: { title: 'Both', sliceType: 'AFK', autonomy: 'AFK' } }]);

    if (!merged.ok) throw new Error(merged.errors.join('; '));
    const both = merged.tasks.find((t) => t.title === 'Both')!;
    expect(both.repos).toBeUndefined();
    expect(declaredWrites(both, GROUP)).toBeUndefined();

    const look = createTask({ id: 'look', order: 4, title: 'Task look', prompt: 'look', assignedRunner: 'claude-code', taskMode: 'plan', sliceType: 'AFK', autonomy: 'AFK' });
    const withLook = applyTaskOps([...plan(), look], [{ op: 'merge', taskIds: ['a', 'look'], merged: { title: 'Both', sliceType: 'AFK', autonomy: 'AFK' } }] as TaskOp[], runners, { modelsByRunner: {}, runnerModes: modes }, undefined, { repos: GROUP });
    if (!withLook.ok) throw new Error(withLook.errors.join('; '));
    expect(withLook.tasks.find((t) => t.title === 'Both')?.repos).toEqual(['api']);
  });
});

describe('the one check a planner\'s change meets, in a repo group', () => {
  const scope = (): PlanChangeScope => ({ ...requestScope({ runners, runnerModes: modes }), repos: () => GROUP });
  const messages = (checked: Awaited<ReturnType<PlanChangeCheck['check']>>) => (checked.ok ? [] : checked.errors.map((e) => e.message));
  const outside = 'Task "Task a" has "repos" "mobile", which is no repo of the group: use api, web';
  const mobile = () => spec('a', { repos: ['mobile'] });

  it('takes a change task with no repos, and refuses a list outside the group, as submit_plan submits it, as a reply\'s plan lands, and as edit_plan adds it', async () => {
    const check = new PlanChangeCheck(scope());

    expect(messages(await check.check({ kind: 'plan', tasks: [mobile()] }, 'submit'))).toEqual([outside]);
    const parsed = validatePlanTasks({ tasks: [mobile()] }, runners, modes);
    if (!parsed.ok) throw new Error('the plan parses with no group');
    expect(messages(await check.check({ kind: 'plan', tasks: parsed.tasks }, 'land'))).toEqual([outside]);
    expect(messages(await check.check({ kind: 'ops', ops: [{ op: 'add', task: mobile() }] as TaskOp[] }, 'land')).join('\n')).toContain(outside);
    expect((await check.check({ kind: 'plan', tasks: [spec('a')] }, 'submit')).ok).toBe(true);
    expect((await check.check({ kind: 'ops', ops: [{ op: 'add', task: spec('a') }] as TaskOp[] }, 'land')).ok).toBe(true);
    expect((await check.check({ kind: 'plan', tasks: [spec('a', { repos: ['api'] })] }, 'submit')).ok).toBe(true);
  });

  it('reads the group from the one-shot planner\'s request', async () => {
    const check = new PlanChangeCheck(requestScope({ runners, runnerModes: modes, isolatedExecution: { repos: GROUP, shared: [] } }));
    expect(messages(await check.check({ kind: 'plan', tasks: [mobile()] }, 'submit'))).toEqual([outside]);
    const shared = new PlanChangeCheck(requestScope({ runners, runnerModes: modes, isolatedExecution: false }));
    expect((await shared.check({ kind: 'plan', tasks: [mobile()] }, 'submit')).ok).toBe(true);
  });
});

describe('an edit to a delegated task, in a repo group', () => {
  it('refuses repos on it, as a field its kind may not hold', () => {
    const plan = [
      createTask({ id: 'd', order: 1, title: 'Task d', type: 'delegated', goal: 'reach d', sliceType: 'AFK', assignedRunner: 'claude-code', budget: { tokens: 500_000 }, protectedPaths: ['tests/'] }),
      createTask({ id: 'c', order: 2, title: 'Task c', prompt: 'check d', dependencies: ['d'], assignedRunner: 'claude-code', taskMode: 'plan', sliceType: 'AFK', autonomy: 'AFK' }),
    ];
    const result = applyTaskOps(plan, [{ op: 'update', taskId: 'd', changes: { repos: ['api'] } }] as TaskOp[], runners, { modelsByRunner: {}, runnerModes: modes }, undefined, { delegationRefusal: null, repos: GROUP });

    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toMatch(/Task "Task d" is a delegated task.*"repos"/);
  });
});

describe('a plan written as text, in a repo group', () => {
  const reply = (over: Record<string, unknown> = {}) => JSON.stringify({ tasks: [{ ...spec('a'), assignedRunner: 'claude-code', ...over }] });

  it('asks a one-shot planner again, naming the rule, for an empty list, and takes one with none', async () => {
    const hints: (string | undefined)[] = [];
    const replies = [reply({ repos: [] }), reply({ repos: ['api'] })];
    const tasks = await generatePlanWithRepair(async (hint) => { hints.push(hint); return replies[hints.length - 1]; }, runners, 2, modes, false, undefined, GROUP);

    expect(tasks[0].repos).toEqual(['api']);
    expect(hints[1]).toContain('Task "Task a" has an empty "repos", which says neither');
    const omitted = await generatePlanWithRepair(async () => reply(), runners, 1, modes, false, undefined, GROUP);
    expect(omitted[0].repos).toBeUndefined();
  });

  it('reads a conversation\'s reply with a list outside the group as a broken plan, which is asked for again', () => {
    expect(classifyPlannerReply(reply({ repos: ['mobile'] }), { runners, runnerModes: modes, repos: GROUP }).kind).toBe('broken_plan');
    expect(classifyPlannerReply(reply(), { runners, runnerModes: modes, repos: GROUP }).kind).toBe('plan');
    expect(classifyPlannerReply(reply({ repos: ['web'] }), { runners, runnerModes: modes, repos: GROUP }).kind).toBe('plan');
  });

  it('is told the group by the session\'s intake', () => {
    const check = new PlanChangeCheck({ ...requestScope({ runners, runnerModes: modes }), repos: () => GROUP });
    expect(check.intake().repos).toEqual(GROUP);
  });
});

// What a sealed run may write, which repos a task gets a worktree of, and what its landing is held to all read this.
describe('what a task may write, in a repo group', () => {
  const change = (repos?: string[]) => createTask({ id: 'a', order: 1, title: 'Task a', prompt: 'do a', ...(repos ? { repos } : {}) });

  it('limits nothing for a task that leaves its repos out, and narrows to a list it declares', () => {
    expect(declaredWrites(change(), GROUP)).toBeUndefined();
    expect(declaredWrites(change(['web']), GROUP)).toEqual(['web']);
    expect(declaredWrites(change(['.']), ['.'])).toBeUndefined();
  });
});
