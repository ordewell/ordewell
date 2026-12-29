import { describe, it, expect, vi } from 'vitest';
import { createTask, type DiscoveredModel, type RunnerId, type Task } from '../../models/Task';
import { PlanChangeCheck, planChangeErrorText, requestScope, type CheckedChange, type PassedChange, type PlanChangeScope } from '../PlanChangeCheck';
import { parsePlanJson } from '../PlanValidator';
import type { TaskOp } from '../TaskOps';
import type { SkillInfo } from '../SkillsService';
import type { SkillLookup } from '../taskSkills';
import { rootMandate } from '../Mandate';

const model = (modelId: string): DiscoveredModel => ({ modelId, modelLabel: modelId, variants: [] });

/** A session's live state, which a test moves between a change's submit and its landing. */
function fakeSession(tasks: Task[] = []) {
  const live = {
    tasks,
    enabled: ['claude-code'] as RunnerId[],
    allowlist: {} as Record<string, string[]>,
    handles: new Map<string, string>(),
    skills: undefined as SkillLookup | undefined,
    guard: undefined as PlanChangeScope['guard'],
  };
  const scope: PlanChangeScope = {
    tasks: () => live.tasks,
    runners: (kind) => (kind === 'plan' ? [...live.enabled] : [...new Set([...live.tasks.map((t) => t.assignedRunner), ...live.enabled])]),
    catalog: () => ({ modelsByRunner: { 'claude-code': [model('sonnet'), model('opus')], codex: [model('gpt-5')] }, perRunnerAllowlist: live.allowlist }),
    skills: () => live.skills ?? { findSkill: () => undefined, searchedDirs: () => [] },
    handles: () => live.handles,
    guard: (before, after) => live.guard?.(before, after),
  };
  return { live, scope, check: new PlanChangeCheck(scope) };
}

const raw = (id: string, over: Record<string, unknown> = {}) => ({
  id, order: 1, title: `Task ${id}`, description: 'd', prompt: 'p', sliceType: 'AFK', autonomy: 'AFK', assignedRunner: 'claude-code', ...over,
});

function passed(checked: CheckedChange): PassedChange {
  if (!checked.ok) throw new Error(`refused: ${checked.errors.map(planChangeErrorText).join('; ')}`);
  return checked;
}

describe('a whole plan, as submitted and as it lands', () => {
  it('lands with the adjustments it was shown at submit, the stray model replaced as the submit said', async () => {
    const { live, check } = fakeSession();
    live.allowlist = { 'claude-code': ['sonnet'] };

    const submitted = passed(await check.check({ kind: 'plan', tasks: [raw('a', { assignedModel: { modelId: 'opus' } })] }, 'submit'));
    const landed = passed(await check.check({ kind: 'plan', tasks: submitted.tasks }, 'land'));

    expect(submitted.tasks[0].assignedModel?.modelId).toBe('opus');
    expect(submitted.adjustments).toEqual([expect.objectContaining({ taskId: 'a', field: 'assignedModel', from: 'opus', to: 'sonnet' })]);
    expect(landed.adjustments).toEqual(submitted.adjustments);
    expect(landed.tasks[0].assignedModel?.modelId).toBe('sonnet');
  });

  it('is refused as it lands for a runner switched off since it was accepted, naming the runners enabled now', async () => {
    const { live, check } = fakeSession();
    live.enabled = ['claude-code', 'codex'];
    const submitted = passed(await check.check({ kind: 'plan', tasks: [raw('a', { assignedRunner: 'codex' })] }, 'submit'));

    live.enabled = ['claude-code'];
    const landed = await check.check({ kind: 'plan', tasks: submitted.tasks }, 'land');

    expect(landed).toEqual({
      ok: false,
      runners: ['claude-code'],
      errors: [{ taskId: 'a', field: 'assignedRunner', message: 'Task "Task a" has invalid assignedRunner "codex". Expected one of: claude-code' }],
    });
  });

  it('is held to the same rules by the envelope\'s parse as by submit_plan: the same tasks pass, the same first error refuses', async () => {
    const { live, check } = fakeSession();
    live.enabled = ['claude-code', 'codex'];
    const good = [raw('a'), raw('b', { order: 2, assignedRunner: 'codex', dependencies: ['a'] })];
    const bad = [raw('a', { assignedRunner: 'opencode' })];
    const { runners, runnerModes, autonomousDefault } = check.intake();

    const viaTool = passed(await check.check({ kind: 'plan', tasks: good }, 'submit'));
    const viaEnvelope = parsePlanJson(JSON.stringify({ tasks: good }), runners, runnerModes, autonomousDefault);
    expect(viaEnvelope).toEqual(viaTool.tasks);

    const refused = await check.check({ kind: 'plan', tasks: bad }, 'submit');
    expect(() => parsePlanJson(JSON.stringify({ tasks: bad }), runners, runnerModes, autonomousDefault))
      .toThrow(refused.ok ? 'not refused' : refused.errors[0].message);
  });

  it('refuses a planner skill at either end, by task and field', async () => {
    const { live, check } = fakeSession();
    const grilling = { name: 'grilling', path: '/g/grilling/SKILL.md', appliesTo: 'planner' } as SkillInfo;
    live.skills = { findSkill: (name) => (name === 'grilling' ? grilling : undefined), searchedDirs: () => [] };

    const refused = await check.check({ kind: 'plan', tasks: [raw('a', { skills: ['grilling'] })] }, 'submit');

    expect(refused).toMatchObject({ ok: false, errors: [{ taskId: 'a', field: 'skills', message: expect.stringContaining('"grilling" is a planner skill') }] });
  });

  it('refuses a skill not found that no task it depends on creates, at submit and as it lands, saying both ways out', async () => {
    const { check } = fakeSession();
    const tasks = [raw('a', { prompt: 'Write the DNS parser.', skills: ['python', 'dns-protocol'] })];

    const submitted = await check.check({ kind: 'plan', tasks }, 'submit');
    const landed = await check.check({ kind: 'plan', tasks: parsePlanJson(JSON.stringify({ tasks }), ['claude-code']) }, 'land');

    const said = (name: string) => `Task "Task a": skill "${name}" is not an installed task skill, and no task it depends on creates it.`
      + ` Remove "${name}" from its skills, or add a task whose prompt says to write .ordewell/skills/${name}/SKILL.md and make Task "Task a" depend on it.`;
    for (const checked of [submitted, landed]) {
      expect(checked).toMatchObject({ ok: false, errors: [{ taskId: 'a', field: 'skills', message: said('python') }, { taskId: 'a', field: 'skills', message: said('dns-protocol') }] });
    }
  });

  it('accepts, with its warning, a skill not found that a task it depends on, directly or not, creates', async () => {
    const { check } = fakeSession();
    const tasks = [
      raw('w', { prompt: 'Write the house style to `.ordewell/skills/house-style/SKILL.md`, applies-to: task.' }),
      raw('m', { order: 2, dependencies: ['w'] }),
      raw('a', { order: 3, dependencies: ['m'], skills: ['house-style'] }),
    ];

    const warned = passed(await check.check({ kind: 'plan', tasks }, 'submit'));

    expect(warned.warnings).toEqual([expect.stringContaining('skill "house-style" not found')]);
  });

  it('does not count a task that creates the skill but is not depended on, nor a longer name that starts with it', async () => {
    const { check } = fakeSession();
    const tasks = [
      raw('w', { prompt: 'Write .ordewell/skills/house-style/SKILL.md.' }),
      raw('v', { order: 2, prompt: 'Write .ordewell/skills/house-style-v2/SKILL.md.' }),
      raw('a', { order: 3, dependencies: ['v'], skills: ['house-style'] }),
    ];

    expect(await check.check({ kind: 'plan', tasks }, 'submit')).toMatchObject({ ok: false, errors: [{ taskId: 'a', field: 'skills' }] });
  });
});

describe('a whole plan over a plan that has run, judged as it will land (ADR-0022 P2)', () => {
  const ran = (over: Partial<Task> = {}) => createTask({ id: 'x', order: 2, title: 'Task x', prompt: 'p', assignedRunner: 'claude-code', status: 'completed', dependencies: ['y'], ...over });
  const waiting = () => createTask({ id: 'y', order: 1, title: 'Task y', prompt: 'p', assignedRunner: 'claude-code' });

  it('lands with the execution state the plan holds, not the status the planner wrote', async () => {
    const { check } = fakeSession([waiting(), ran()]);

    const landed = passed(await check.check({ kind: 'plan', tasks: [waiting(), ran({ status: 'pending', title: 'Restated' })] }, 'land'));

    expect(landed.tasks.map((t) => [t.id, t.status, t.title])).toEqual([['y', 'pending', 'Task y'], ['x', 'completed', 'Task x']]);
  });

  it('lands a rewrite in the order it was written, a task ahead of what it waits for included, so no number moves on its own', async () => {
    const { check } = fakeSession([createTask({ ...waiting(), order: 2 }), ran({ order: 1 })]);

    const landed = passed(await check.check({ kind: 'plan', tasks: [ran({ order: 1 }), createTask({ ...waiting(), order: 2 }), createTask({ id: 'n', order: 3, title: 'New', prompt: 'p', assignedRunner: 'claude-code' })] }, 'land'));

    expect(landed.tasks.map((t) => [t.id, t.order, t.status])).toEqual([['x', 1, 'completed'], ['y', 2, 'pending'], ['n', 3, 'pending']]);
  });

  it('refuses a cycle only the finished task\'s kept dependencies make', async () => {
    const { check } = fakeSession([waiting(), ran()]);

    const refused = await check.check({ kind: 'plan', tasks: [ran({ dependencies: [] }), createTask({ ...waiting(), order: 2, dependencies: ['x'] })] }, 'land');

    expect(refused.ok ? [] : refused.errors.map((e) => e.message)).toEqual([expect.stringMatching(/^Dependency cycle detected: /)]);
  });

  it('lists a new plan, whose tasks have no number yet, with each dependency ahead of what waits on it', async () => {
    const { check } = fakeSession();
    const later = createTask({ id: 'b', order: 1, title: 'Task b', prompt: 'p', assignedRunner: 'claude-code', dependencies: ['a'] });
    const first = createTask({ id: 'a', order: 2, title: 'Task a', prompt: 'p', assignedRunner: 'claude-code' });

    const landed = passed(await check.check({ kind: 'plan', tasks: [later, first] }, 'land'));

    expect(landed.tasks.map((t) => [t.id, t.order])).toEqual([['a', 1], ['b', 2]]);
  });
});

describe('a script added below the root, where nothing can seal (ADR-0056 M9)', () => {
  // No `effect` grant: every script a child writes runs sealed, though the planner never said read-only.
  const child = rootMandate({ level: 'act', autorun: false, autonomous: true, delegationTokens: 0, runners: ['claude-code'], models: {} });
  const unsealable = (): PlanChangeScope => ({
    tasks: () => [],
    runners: () => ['claude-code'],
    catalog: () => ({ modelsByRunner: {} }),
    node: () => ({ mandate: child, level: 1, offered: true }),
    canSeal: () => Promise.resolve(false),
  });
  const script = { id: 's', title: 'Lint', description: 'lint', type: 'script' as const, commands: [['npm', 'run', 'lint']], sliceType: 'AFK' as const, dependencies: [] };
  const sealRefusal = 'Task "Lint" is a read-only script task, and this machine has no sandbox to seal one in: make the check a read-only AI task';

  it('is refused by edit_plan, as submit_plan refuses it', async () => {
    const check = new PlanChangeCheck(unsealable());

    const submitted = await check.check({ kind: 'plan', tasks: [script] }, 'submit');
    const edited = await check.check({ kind: 'ops', ops: [{ op: 'add', task: script }] }, 'land');

    expect(submitted.ok ? [] : submitted.errors.map((e) => e.message)).toEqual([sealRefusal]);
    expect(edited.ok ? [] : edited.errors.map((e) => e.message)).toEqual([sealRefusal]);
  });
});

describe('a read-only task added where nothing can seal', () => {
  const scope = (canSeal: boolean): PlanChangeScope => ({
    tasks: () => [],
    runners: () => ['claude-code'],
    catalog: () => ({ modelsByRunner: {}, runnerModes: { 'claude-code': [{ id: 'build', label: 'Build', description: 'edits' }, { id: 'plan', label: 'Plan', description: 'reads', readOnly: true }] } }),
    canSeal: () => Promise.resolve(canSeal),
  });
  const research = { title: 'Measure the parser', prompt: 'run the parser tests and time them', readOnly: true };
  const said = 'Task "Measure the parser" is read-only, and this machine has no sandbox: it can read and search, and run read-only commands and those the user\'s allowlist covers, but no test, build or script. If it must run code, make it a change task, or a check that runs on the merged tree.';

  it('is said in the edit\'s answer, and not refused: one that only reads is still the right task', async () => {
    const edited = await new PlanChangeCheck(scope(false)).check({ kind: 'ops', ops: [{ op: 'add', task: research }] }, 'land');

    expect(edited).toMatchObject({ ok: true, warnings: [said] });
  });

  it('is not said where a sandbox starts', async () => {
    const edited = await new PlanChangeCheck(scope(true)).check({ kind: 'ops', ops: [{ op: 'add', task: research }] }, 'land');

    expect(edited).toMatchObject({ ok: true, warnings: [] });
  });
});

describe('an edit, as it commits', () => {
  const plan = () => [createTask({ id: 't1', order: 1, title: 'Build', prompt: 'p', assignedRunner: 'claude-code', assignedModel: { modelId: 'sonnet', modelLabel: 'sonnet' } })];

  it('names a task an earlier batch of its turn added by the handle that batch gave it', async () => {
    const { live, check } = fakeSession([...plan(), createTask({ id: 'x2', order: 2, title: 'Ship', prompt: 'ship', assignedRunner: 'claude-code' })]);
    live.handles = new Map([['ship', 'x2']]);
    const rename: TaskOp = { op: 'update', taskId: 'ship', changes: { title: 'Ship it' } };

    const landed = passed(await check.check({ kind: 'ops', ops: [rename] }, 'land'));

    expect(landed.tasks.map((t) => [t.id, t.title])).toEqual([['t1', 'Build'], ['x2', 'Ship it']]);
  });

  it('refuses a handle an earlier batch of its turn gave, naming the op as data', async () => {
    const { live, check } = fakeSession(plan());
    live.handles = new Map([['ship', 'x2']]);

    const refused = await check.check({ kind: 'ops', ops: [{ op: 'add', task: { title: 'Ship again', prompt: 'p' }, handle: 'ship' }] }, 'land');

    expect(refused).toMatchObject({ ok: false, errors: [{ op: { number: 1, kind: 'add' } }] });
    expect(refused.ok ? [] : refused.errors.map(planChangeErrorText)).toEqual([expect.stringMatching(/^op 1 \(add\): handle "ship" already names a task an earlier edit/)]);
  });

  it('pins a planner skill an op attaches to that op', async () => {
    const { live, check } = fakeSession(plan());
    const grilling = { name: 'grilling', path: '/g/grilling/SKILL.md', appliesTo: 'planner' } as SkillInfo;
    live.skills = { findSkill: (name) => (name === 'grilling' ? grilling : undefined), searchedDirs: () => [] };

    const refused = await check.check({ kind: 'ops', ops: [{ op: 'add', task: { title: 'A' } }, { op: 'update', taskId: '#1', changes: { skills: ['grilling'] } }] }, 'submit');

    expect(refused).toMatchObject({ ok: false, errors: [{ field: 'skills', op: { number: 2, kind: 'update' } }] });
    expect(refused.ok ? '' : planChangeErrorText(refused.errors[0])).toMatch(/^op 2 \(update\): "grilling" is a planner skill/);
  });

  it('refuses an edit that attaches a skill not found that nothing upstream creates, naming the task, the skill and both ways out', async () => {
    const { check } = fakeSession(plan());

    const refused = await check.check({ kind: 'ops', ops: [{ op: 'update', taskId: '#1', changes: { skills: ['python'] } }] }, 'land');

    expect(refused).toMatchObject({ ok: false, errors: [{ taskId: 't1', field: 'skills' }] });
    expect(refused.ok ? '' : planChangeErrorText(refused.errors[0])).toBe(
      'Task "Build": skill "python" is not an installed task skill, and no task it depends on creates it.'
      + ' Remove "python" from its skills, or add a task whose prompt says to write .ordewell/skills/python/SKILL.md and make Task "Build" depend on it.',
    );
  });

  it('accepts the same skill, with its warning, once the edit adds the task that writes it and the dependency on it', async () => {
    const { check } = fakeSession(plan());

    const checked = passed(await check.check({ kind: 'ops', ops: [
      { op: 'add', task: { title: 'Write the skill', prompt: 'Write .ordewell/skills/python/SKILL.md for this repo.' }, handle: 'writer' },
      { op: 'update', taskId: '#1', changes: { skills: ['python'], dependencies: ['writer'] } },
    ] }, 'land'));

    expect(checked.tasks.find((t) => t.id === 't1')?.skills).toEqual(['python']);
    expect(checked.warnings).toEqual([expect.stringContaining('skill "python" not found')]);
  });

  it('lets an edit to a saved plan that already names an unknown skill through, and lets one take the skill off', async () => {
    const saved = [createTask({ ...plan()[0], skills: ['python'] })];
    const { check } = fakeSession(saved);

    passed(await check.check({ kind: 'ops', ops: [{ op: 'update', taskId: '#1', changes: { title: 'Build it' } }] }, 'land'));
    const removed = passed(await check.check({ kind: 'ops', ops: [{ op: 'update', taskId: '#1', changes: { skills: [] } }] }, 'land'));

    expect(removed.tasks[0].skills ?? []).toEqual([]);
  });

  it('lets a merge or split carry an unknown skill already standing on the saved task, even through a later op of the batch', async () => {
    const saved = [
      createTask({ ...plan()[0], skills: ['python'] }),
      createTask({ id: 't2', order: 2, title: 'Ship', prompt: 'ship', assignedRunner: 'claude-code' }),
    ];
    const { check } = fakeSession(saved);

    const merged = passed(await check.check({ kind: 'ops', ops: [{ op: 'merge', taskIds: ['#1', '#2'], merged: { title: 'Build and ship', prompt: 'p' } }] }, 'land'));
    const split = passed(await check.check({ kind: 'ops', ops: [{ op: 'split', taskId: '#1', parts: [{ title: 'Build A', prompt: 'p' }, { title: 'Build B', prompt: 'p' }] }] }, 'land'));
    const chained = passed(await check.check({ kind: 'ops', ops: [
      { op: 'split', taskId: '#1', handle: 'tail', parts: [{ title: 'Build A', prompt: 'p' }, { title: 'Build B', prompt: 'p' }] },
      { op: 'merge', taskIds: ['tail', '#2'], merged: { title: 'Build B and ship', prompt: 'p' } },
    ] }, 'land'));

    expect(merged.tasks.map((t) => [t.title, t.skills])).toEqual([['Build and ship', ['python']]]);
    expect(split.tasks.map((t) => [t.title, t.skills])).toEqual([['Build A', ['python']], ['Build B', ['python']], ['Ship', undefined]]);
    expect(chained.tasks.map((t) => [t.title, t.skills])).toEqual([['Build A', ['python']], ['Build B and ship', ['python']]]);
  });

  it('still refuses an unknown skill a merge brings that none of the merged tasks held', async () => {
    const saved = [
      createTask({ ...plan()[0], skills: ['python'] }),
      createTask({ id: 't2', order: 2, title: 'Ship', prompt: 'ship', assignedRunner: 'claude-code' }),
    ];
    const { check } = fakeSession(saved);

    const refused = await check.check({ kind: 'ops', ops: [{ op: 'merge', taskIds: ['#1', '#2'], merged: { title: 'Build and ship', prompt: 'p', skills: ['python', 'rust'] } }] }, 'land');

    expect(refused.ok ? [] : refused.errors.map(planChangeErrorText)).toEqual([expect.stringMatching(/^Task "Build and ship": skill "rust" is not an installed task skill/)]);
  });

  it('refuses what the guard refuses, after the applier passed it', async () => {
    const { live, check } = fakeSession(plan());
    live.guard = () => 'the supervisor has changed this task too often';

    expect(await check.check({ kind: 'ops', ops: [{ op: 'update', taskId: '#1', changes: { title: 'x' } }] }, 'land'))
      .toMatchObject({ ok: false, errors: [{ message: 'the supervisor has changed this task too often' }] });
  });

  it('reads the plan after its one wait, the skill lookup, and hands only what passed to `then`', async () => {
    const { live, check } = fakeSession(plan());
    const asked = vi.fn();
    let release = () => {};
    const tdd = { name: 'tdd', path: '/g/tdd/SKILL.md', appliesTo: 'task', source: 'global', content: 'Red, green.' } as SkillInfo;
    live.skills = {
      findSkill: (name) => (name === 'tdd' ? tdd : undefined),
      searchedDirs: () => [],
      uncommitted: () => new Promise((resolve) => {
        asked();
        release = () => resolve(new Map());
      }),
    };
    const then = vi.fn();

    const pending = check.check({ kind: 'ops', ops: [{ op: 'update', taskId: '#1', changes: { skills: ['tdd'] } }] }, 'land', then);
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    live.tasks = [{ ...live.tasks[0], title: 'Renamed meanwhile' }];
    release();
    const checked = passed(await pending);
    await check.check({ kind: 'ops', ops: [{ op: 'remove', taskId: '#9' }] }, 'land', then);

    expect(checked.tasks.map((t) => [t.title, t.skills])).toEqual([['Renamed meanwhile', ['tdd']]]);
    expect(then).toHaveBeenCalledTimes(1);
    expect(then).toHaveBeenCalledWith(checked);
  });
});

describe('a one-shot plan, checked against its request', () => {
  it('replaces a stray model as it lands, as a session\'s plan lands', async () => {
    const check = new PlanChangeCheck(requestScope({ runners: ['claude-code'], modelsByRunner: { 'claude-code': [model('sonnet'), model('opus')] }, perRunnerAllowlist: { 'claude-code': ['sonnet'] } }));
    const submitted = passed(await check.check({ kind: 'plan', tasks: [raw('a', { assignedModel: { modelId: 'opus' } })] }, 'submit'));

    const landed = passed(await check.check({ kind: 'plan', tasks: submitted.tasks }, 'land'));

    expect(landed.tasks[0].assignedModel?.modelId).toBe('sonnet');
    expect(landed.adjustments).toEqual(submitted.adjustments);
  });
});

describe('a goal that names what its child cannot read', () => {
  const given = (goal: string) => raw('d', { type: 'delegated', prompt: undefined, goal, budget: { tokens: 5_000_000 }, protectedPaths: ['tests/'] });
  const judge = raw('c', { order: 2, readOnly: true, dependencies: ['d'] });
  const check = new PlanChangeCheck({
    tasks: () => [], runners: () => ['claude-code'], catalog: () => ({ modelsByRunner: { 'claude-code': [model('sonnet')] }, perRunnerAllowlist: {} }),
    node: () => ({ mandate: rootMandate({ level: 'act', autorun: true, autonomous: true, delegationTokens: 50_000_000, runners: ['claude-code'], models: {} }), level: 0, offered: true }),
  });
  const warned = async (goal: string) => passed(await check.check({ kind: 'plan', tasks: [given(goal), judge] }, 'submit')).warnings.join('\n');

  it('is warned of, naming each path once', async () => {
    const said = await warned('Follow /Users/me/notes/spec.md, ~/todo.md and .ordewell/prd.md. Then `/Users/me/notes/spec.md` again.');
    expect(said).toContain('names /Users/me/notes/spec.md, ~/todo.md, .ordewell/prd.md, which its child plan cannot read');
  });

  it('is not for a route, a path of the repository, a URL or a committed skill', async () => {
    expect(await warned('Serve /users and /api/v2/home from src/tmp/x.ts, as https://example.com/home/x says; use .ordewell/skills/tdd/SKILL.md')).toBe('');
  });
});

// Three of four areas of one tree built on their searches with no dependency on one, so each brief retyped the findings and each task read the same files again (#769/F3).
describe('a change task that follows finished searches and depends on none', () => {
  const found = (path = 'src/writer.ts') => ({ summary: 'It races.', findings: [{ id: 'F1', severity: 'major' as const, title: 'A race', evidence: [{ kind: 'file' as const, path, line: 12 }] }], findingCount: 1 });
  const search = (over: Partial<Task> = {}) => createTask({ id: 's', order: 1, title: 'Does the writer race?', prompt: 'look', research: true, readOnly: true, status: 'completed', handoff: found(), assignedRunner: 'claude-code', ...over });
  const change = (over: Partial<Task> = {}) => createTask({ id: 'old', order: 2, title: 'Older work', prompt: 'p', status: 'completed', assignedRunner: 'claude-code', ...over });
  const notices = async (before: Task[], ...added: Record<string, unknown>[]) => {
    const { scope } = fakeSession(before);
    const runnerModes = { 'claude-code': [{ id: 'plan', label: 'Plan', description: '', readOnly: true }, { id: 'build', label: 'Build', description: '' }] };
    const check = new PlanChangeCheck({ ...scope, catalog: (runners) => ({ ...scope.catalog(runners), runnerModes }) });
    const ops = added.map((task) => ({ op: 'add', task: { title: 'Fix it', description: 'd', prompt: 'p', sliceType: 'AFK', autonomy: 'AFK', assignedRunner: 'claude-code', ...task } })) as unknown as TaskOp[];
    return passed(await check.check({ kind: 'ops', ops }, 'land')).warnings.filter((said) => said.includes('finished search'));
  };

  it('is told so, once for all of an edit, naming the tasks and the search', async () => {
    const said = await notices([search()], { title: 'Fix the race' }, { title: 'Fix the queue' });
    expect(said).toEqual(['"Fix the race", "Fix the queue" depend on no finished search, and no earlier change task read what these found: #1 Does the writer race?. Where a task rests on one, make it depend on it: it then reads the findings and the map of the code itself, and its brief only names those it acts on.']);
  });

  it('is told so for a delegated task too, and for a whole plan as it lands', async () => {
    const { live, scope } = fakeSession([search()]);
    const mandate = rootMandate({ level: 'watch', autorun: false, autonomous: true, delegationTokens: 10_000_000, runners: live.enabled, models: {} });
    const check = new PlanChangeCheck({ ...scope, node: () => ({ mandate, level: 0, offered: true }) });
    const tasks = [
      search(), createTask({ id: 'n', order: 2, title: 'Fix the race', prompt: 'p', assignedRunner: 'claude-code' }),
      createTask({ id: 'd', order: 3, title: 'Move the queue', type: 'delegated', goal: 'Move it', protectedPaths: ['tests/'], assignedRunner: 'claude-code' }),
      createTask({ id: 'c', order: 4, title: 'Judge the queue', type: 'script', readOnly: true, commands: [['npm', 'test']], dependencies: ['d'] }),
    ];
    expect(passed(await check.check({ kind: 'plan', tasks }, 'land')).warnings).toEqual([expect.stringContaining('"Fix the race", "Move the queue" depend on no finished search')]);
  });

  it('hears nothing where it depends on one, through another task too, or where the search found nothing or still runs', async () => {
    expect(await notices([search()], { dependencies: ['s'] })).toEqual([]);
    expect(await notices([search(), createTask({ id: 'plan', order: 2, title: 'Decide', prompt: 'p', readOnly: true, dependencies: ['s'], assignedRunner: 'claude-code' })], { dependencies: ['plan'] })).toEqual([]);
    expect(await notices([search({ handoff: { summary: 'Nothing.', findings: [], findingCount: 0 } })], {})).toEqual([]);
    expect(await notices([search({ status: 'in_progress', handoff: undefined })], {})).toEqual([]);
    expect(await notices([search()], { title: 'Look further', readOnly: true })).toEqual([]);
    // It does depend on a finished search, one that found nothing, so the notice would be false.
    const empty = search({ id: 'none', order: 2, title: 'Does the reader race?', handoff: { summary: 'Nothing.', findings: [], findingCount: 0 } });
    expect(await notices([search(), empty], { dependencies: ['none'] })).toEqual([]);
  });

  it('is told in a plan that already changed code only where its brief names the search or a file the search cites', async () => {
    const before = [search(), change()];
    expect(await notices(before, { prompt: 'Rename the button.' })).toEqual([]);
    expect(await notices(before, { prompt: 'Close the race in src/writer.ts.' })).toHaveLength(1);
    expect(await notices(before, { prompt: 'Fix #1/F1.' })).toHaveLength(1);
    expect(await notices([search({ handoff: found('app/src/writer.ts') }), change()], { prompt: 'Close the race in src/writer.ts.' })).toHaveLength(1);
    expect(await notices([search(), change({ dependencies: ['s'] })], { prompt: 'Close the race in src/writer.ts.' })).toEqual([]);
  });
});
