import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { migratePlanState, rejoinPlanTree, type LegacyPlanState, type Task } from '../../models/Task';
import * as sessionStore from '../../utils/sessionStore';
import { resolveTaskRef, taskRefOf } from '../TaskRefs';
import { parsePlanJson } from '../PlanValidator';
import { surfacePlan, surfacePlanState } from '../SessionMessage';
import { EMPTY_RUN, reduceRun } from '../runView';
import { makeSession } from './sessionTestKit';
import { ctx, heldPlanner, plan, supervised, task, until } from './supervisorTestKit';

const body = (reply: { text: string }) => JSON.parse(reply.text) as Record<string, unknown>;
const listed = (tasks: readonly { order: number; title: string }[]) => tasks.map((t) => `#${t.order} ${t.title}`);
const spec = (id: string, title: string, over: Record<string, unknown> = {}) => ({ id, title, description: title, type: 'ai', prompt: `do ${title}`, dependencies: [], sliceType: 'AFK', autonomy: 'AFK', assignedRunner: 'claude-code', ...over });

async function editing(tasks: Task[], over: Partial<LegacyPlanState> = {}) {
  const planner = heldPlanner();
  const session = makeSession({ aiService: planner.aiService });
  session.loadPlan(plan(tasks, { status: 'draft', ...over }), 'build it', process.cwd());
  void session.continueConversation('go on');
  await until(() => planner.calls.length === 1);
  return { session, planner, edit: (...ops: Record<string, unknown>[]) => planner.tools().editPlan!({ ops } as never, ctx), submit: (tasks: unknown[]) => planner.tools().submitPlan!({ tasks } as never, ctx) };
}
const four = () => [task('a', 1), task('b', 2), task('c', 3), task('d', 4)];

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('a number through the session\'s life', () => {
  it('tells the planner the number of what it added, and answers every tool that names a removed one with its title', async () => {
    const { session, planner, edit } = await editing(four());
    await edit({ op: 'remove', taskId: '#2' });
    const added = body(await edit({ op: 'add', task: { title: 'New', prompt: 'new' } }));
    expect(added.added).toEqual([expect.objectContaining({ ref: '#5', title: 'New' })]);

    const said = '#2 was "Task b", which was removed from the plan.';
    const tools = planner.tools();
    expect(body(await tools.taskQuery!({ tasks: ['#2'] }, ctx)).tasks).toEqual([{ ref: '#2', error: said }]);
    expect(body(await tools.taskOutput!({ task: '#2' }, ctx)).error).toBe(said);
    expect(body(await tools.taskDiff!({ task: '#2' }, ctx)).error).toBe(said);
    expect((await tools.readTask!({ task: '#2' }, ctx)).text).toContain('#2 was \\"Task b\\", which was removed from the plan.');
    expect((await tools.runTask!({ task: '#2' }, ctx)).text).toContain('which was removed from the plan.');
    expect(body(await edit({ op: 'add', task: { title: 'After', prompt: 'x', dependencies: ['#2'] } })).errors).toEqual([expect.objectContaining({ message: expect.stringContaining(said) })]);
    expect(listed(session.planTasks)).toEqual(['#1 Task a', '#3 Task c', '#4 Task d', '#5 New']);
  });

  it('puts a fix ahead of what waits without changing a number', async () => {
    const { session, edit } = await editing(four());
    const reply = await edit({ op: 'add', task: { title: 'Fix', prompt: 'fix' }, handle: 'fix' }, { op: 'reorder', taskIds: ['fix', '#1', '#2', '#3', '#4'] });
    expect(reply.isError).toBeFalsy();
    expect(listed(session.planTasks)).toEqual(['#5 Fix', '#1 Task a', '#2 Task b', '#3 Task c', '#4 Task d']);
  });

  it('keeps the number of each task a whole-plan rewrite keeps, in the order it was written', async () => {
    const { session, submit } = await editing(four());
    const reply = await submit([spec('d', 'Task d'), spec('n', 'New'), spec('a', 'Task a')]);
    expect(body(reply).tasks).toEqual([{ id: 'd', ref: '#4', title: 'Task d' }, { id: 'n', ref: '#5', title: 'New' }, { id: 'a', ref: '#1', title: 'Task a' }]);
    expect(session.planState!.taskNumbers!.gone.map((g) => [g.number, g.how])).toEqual([['2', 'rewritten'], ['3', 'rewritten']]);
  });

  it('goes on from the highest number where a submitted plan starts over, though it uses the same ids again', async () => {
    const { session, planner, submit } = await editing([task('task-1', 1), task('task-2', 2)]);
    await submit([spec('task-1', 'Write docs'), spec('task-2', 'Publish docs', { dependencies: ['task-1'] })]);
    expect(listed(session.planTasks)).toEqual(['#3 Write docs', '#4 Publish docs']);
    expect(body(await planner.tools().taskQuery!({ tasks: ['#1'] }, ctx)).tasks).toEqual([{ ref: '#1', error: '#1 was "Task task-1", which was left out when the plan was rewritten.' }]);
  });
});

describe('a plan that starts over', () => {
  const startedOver = async () => {
    const env = await editing(['1', '2', '3'].map((id) => task(id, Number(id), { title: `Old ${id}` })));
    const written = ['1', '2', '3', '4', '5'].map((id) => spec(id, `New ${id}`, { dependencies: id === '5' ? ['4'] : [] }));
    await env.submit(written);
    return { ...env, written };
  };

  it('gives no task an id that reads as another\'s number', async () => {
    const { session, planner } = await startedOver();
    expect(listed(session.planTasks)).toEqual(['#4 New 1', '#5 New 2', '#6 New 3', '#7 New 4', '#8 New 5']);
    const tasks = session.planTasks as Task[];
    expect(resolveTaskRef(tasks, 5)!.title).toBe('New 2');
    expect(tasks[4].dependencies).toEqual([tasks[3].id]);
    expect(body(await planner.tools().taskQuery!({ tasks: ['2'] }, ctx)).tasks).toEqual([{ ref: '2', error: '#2 was "Old 2", which was left out when the plan was rewritten.' }]);
    expect(await session.execute({ command: 'skip_task', task: '2', reason: 'x' }, { kind: 'user' })).toMatchObject({ ok: false, message: expect.stringContaining('#2 was "Old 2"') });
  });

  it('knows its tasks again when the planner writes the same ids a second time', async () => {
    const { session, submit, written } = await startedOver();
    await submit([...written.slice(1), spec('6', 'New 6', { dependencies: ['2'] })]);
    expect(listed(session.planTasks)).toEqual(['#5 New 2', '#6 New 3', '#7 New 4', '#8 New 5', '#9 New 6']);
    expect(session.planTasks[4].dependencies).toEqual([session.planTasks[0].id]);
  });

  it('gives a new task no id another had, so nothing kept by the id is read as its own, and says so', async () => {
    const { session, submit } = await editing([task('task-1', 1, { title: 'Old one', status: 'failed' }), task('task-2', 2, { title: 'Old two' })]);
    const ids = () => session.planTasks.map((t) => [t.order, t.id, t.title]);
    const first = [spec('task-1', 'Write docs'), spec('task-2', 'Publish docs', { dependencies: ['task-1'] })];
    expect(body(await submit(first)).warnings).toEqual(["An id that was used before, or reads as a task's number, is not given to a new task: \"task-1\" is \"task-1--2\", \"task-2\" is \"task-2--2\"."]);
    expect(ids()).toEqual([[3, 'task-1--2', 'Write docs'], [4, 'task-2--2', 'Publish docs']]);
    // Written again it is the same plan; the ids it was answered with say so as well.
    await submit([first[0], { ...first[1], id: 'task-2--2' }]);
    expect(ids()).toEqual([[3, 'task-1--2', 'Write docs'], [4, 'task-2--2', 'Publish docs']]);
    await submit([spec('task-1', 'A third plan'), spec('task-2--2', 'Its second')]);
    expect(ids()).toEqual([[5, 'task-1--3', 'A third plan'], [6, 'task-2--3', 'Its second']]);
    await session.removeTask('task-2--3');
    await submit([spec('task-1', 'A third plan'), spec('task-2', 'Another')]);
    expect(ids()).toEqual([[5, 'task-1--3', 'A third plan'], [7, 'task-2--4', 'Another']]);
  });

  it.each([
    ['ran', { status: 'completed' }, {}],
    ['failed with a part of it done', { status: 'failed' }, { status: 'completed' }],
  ] as const)('leaves a task that %s as it is, with what hangs under it, and loses none of its own', async (_what, parent, part) => {
    const { session, submit } = await editing([task('task-1', 1, { title: 'Old parent', ...parent, subtasks: [task('s1', 1, { title: 'Old part', ...part }), task('s2', 2, { title: 'Old rest' })] })]);
    await submit([spec('task-1', 'New parent', { subtasks: [spec('s1', 'New part')] }), spec('task-2', 'New two', { dependencies: ['task-1'] })]);
    const shown = (tasks: readonly Task[]) => tasks.map((t) => [t.order, t.id, t.title, t.subtasks.map((s) => [s.order, s.id, s.title])]);
    const held = [1, 'task-1', 'Old parent', [[1, 's1', 'Old part'], [2, 's2', 'Old rest']]];
    expect(shown(session.planTasks as Task[]).sort()).toEqual([held, [2, 'task-1--2', 'New parent', [[1, 's1--2', 'New part']]], [3, 'task-2', 'New two', []]]);
    expect(session.planTasks.find((t) => t.id === 'task-2')!.dependencies).toEqual(['task-1--2']);
    expect(session.planTasks.find((t) => t.id === 'task-1--2')!.status).toBe('approved');
    // The planner writes its plan again as it did before: the same tasks, though the old one's id is among them.
    await submit([spec('task-1', 'New parent, in short'), spec('task-2', 'New two')]);
    expect(session.planTasks.map((t) => [t.order, t.title]).sort()).toEqual([[1, 'Old parent'], [2, 'New parent, in short'], [3, 'New two']]);
  });

  it('keeps a finished task whose dependency leaves the plan', async () => {
    const { session, submit } = await editing([task('task-1', 1, { title: 'Old one', status: 'skipped' }), task('task-2', 2, { title: 'Old two', status: 'completed', dependencies: ['task-1'] })]);
    expect((await submit([spec('task-1', 'New one'), spec('task-2', 'New two', { dependencies: ['task-1'] })])).isError).toBeFalsy();
    expect(session.planTasks.map((t) => [t.order, t.title, t.dependencies]).sort()).toEqual([[2, 'Old two', []], [3, 'New one', []], [4, 'New two', ['task-1--2']]]);
  });

  it('takes an id the planner ended in "--2" itself for no other', async () => {
    const { session, submit } = await editing([task('build--2', 1, { title: 'Build for Windows', status: 'failed' }), task('t', 2, { title: 'T' })]);
    await submit([spec('build', 'Build docs'), spec('t', 'T')]);
    expect(session.planTasks.map((t) => [t.order, t.id])).toEqual([[3, 'build'], [2, 't']]);
  });

  it('starts each of its tasks as a new one, whatever became of the one that had its id', async () => {
    const { session, submit } = await editing([
      task('task-1', 1, { title: 'Run tests', type: 'script', commands: [['npm', 'test']], prompt: undefined, status: 'failed' }),
      task('task-2', 2, { title: 'Old two', status: 'failed' }),
    ]);
    await submit([spec('task-1', 'Write docs'), spec('task-2', 'Publish docs')]);
    expect(session.planTasks.map((t) => [t.order, t.title, t.type, t.status])).toEqual([[3, 'Write docs', 'ai', 'approved'], [4, 'Publish docs', 'ai', 'approved']]);
  });

  it('reads "#5" in a plan written as text as the number it was shown, not as an id like it', async () => {
    const { session, planner, submit } = await editing(['task-1', 'task-2', 'task-3'].map((id, i) => task(id, i + 1, { title: `Old ${id}` })));
    const written = ['task-1', 'task-2', 'task-3', 'task-4', 'task-5'].map((id) => spec(id, `New ${id}`));
    await submit(written);
    expect(listed(session.planTasks)[1]).toBe('#5 New task-2');
    planner.calls[0].finish({ kind: 'message', text: 'Written.', researchLog: [] } as never);
    const read = (deps: string[]) => parsePlanJson(JSON.stringify({ tasks: [...session.planTasks.map((t) => spec(t.id, t.title)), spec('task-6', 'Last', { dependencies: deps })] }), ['claude-code'], undefined, false, undefined, undefined, undefined, session.planTasks as Task[]);
    expect(read(['#5']).at(-1)!.dependencies).toEqual(['task-2--2']);
    expect(() => read(['#2'])).toThrow('Unknown dependency "#2"');
  });
});

describe('a run under way', () => {
  it('keeps a running subtask where it stands when an edit lands', async () => {
    const env = await supervised([task('p', 1, { subtasks: [task('s1', 1), task('s2', 2)] }), task('q', 2, { dependencies: ['p'] })]);
    await until(() => env.run.spawnedIds().length > 0);
    const live = env.session.planTasks[0].subtasks.map((t) => [t.id, t.order, t.status]);
    void env.session.continueConversation('go on').catch(() => {});
    await until(() => env.planner.calls.length > 0);
    await env.planner.tools().editPlan!({ ops: [{ op: 'add', task: { title: 'New', prompt: 'n' } }] } as never, ctx);
    expect(listed(env.session.planTasks)).toEqual(['#1 Task p', '#2 Task q', '#3 New']);
    expect(env.session.planTasks[0].subtasks.map((t) => [t.id, t.order, t.status])).toEqual(live);
    expect(live.map((t) => t[2])).toContain('in_progress');
  });

  it('sends a finished task that was removed no longer', async () => {
    const env = await supervised([task('a', 1), task('b', 2, { dependencies: ['a'] })]);
    await until(() => env.run.spawnedIds().includes('a'));
    env.run.of('a').emitExit(0);
    await until(() => env.session.planTasks[0].status === 'failed');
    env.session.stopExecution();
    await env.session.removeTask('a');
    const sent = env.session.currentPlanState!;
    expect(listed([...(sent.phase === 'executing' ? sent.executionLog : []), ...sent.pendingTasks])).toEqual(['#2 Task b']);
  });
});

describe('saved and sent', () => {
  let workspace: string;
  beforeEach(() => { workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-numbers-')); });
  afterEach(() => { fs.rmSync(workspace, { recursive: true, force: true }); });

  /** As a release before the plan kept its numbers saved it: sorted by them, with no record. */
  const older = (tasks: Task[]): LegacyPlanState => ({ tasks, generatedAt: '2026-01-01T00:00:00Z', status: 'draft', runners: ['claude-code'], lastUpdated: '2026-01-01T00:00:00Z' });

  it('loads a session an older release saved with the numbers and the order it showed', () => {
    const session = makeSession({});
    // Out of place in the file, and numbered with a gap: every surface sorted by the number.
    session.loadPlan(older([task('c', 5), task('a', 1), task('b', 2, { subtasks: [task('b2', 2), task('b1', 1)] })]), 'goal', workspace, { persist: false });
    expect(listed(session.planTasks)).toEqual(['#1 Task a', '#2 Task b', '#5 Task c']);
    expect(taskRefOf(session.planTasks as Task[], 'b2')).toBe('#2.2');
    expect(session.planTasks[1].subtasks.map((t) => t.id)).toEqual(['b1', 'b2']);
  });

  it('opens a session file of an old release as it was, and saves it so', async () => {
    const file = path.join(__dirname, '../../utils/__tests__/fixtures/terminal-transport-session.json');
    const held = JSON.parse(fs.readFileSync(file, 'utf8')) as { plan: LegacyPlanState };
    fs.mkdirSync(path.join(workspace, '.ordewell', 'sessions'), { recursive: true });
    fs.copyFileSync(file, path.join(workspace, '.ordewell', 'sessions', 'session-0f1e2d3c4b5a6978.json'));
    const session = makeSession({ saveSession: sessionStore.saveSession });
    session.loadPlan(sessionStore.loadSession('session-0f1e2d3c4b5a6978', workspace)!.plan, 'goal', workspace, { sessionId: 'session-0f1e2d3c4b5a6978' });
    const numbered = (tasks: readonly Task[]): unknown => tasks.map((t) => [t.id, t.order, t.title, t.status, numbered(t.subtasks)]);
    expect(numbered(session.planTasks as Task[])).toEqual(numbered(held.plan.tasks));
    await session.removeTask('t2');
    const reopened = sessionStore.loadSession('session-0f1e2d3c4b5a6978', workspace)!.plan;
    expect(reopened.tasks.map((t) => t.order)).toEqual([1, 3]);
    expect(reopened.taskNumbers!.gone.map((g) => [g.number, g.title])).toEqual([['2', 'Parse arrays'], ['2.1', held.plan.tasks[1].subtasks[0].title]]);
  });

  it('remembers over a restart which numbers were given, and the order of the list', async () => {
    const planner = heldPlanner();
    const session = makeSession({ aiService: planner.aiService, saveSession: sessionStore.saveSession });
    session.loadPlan(older(four()), 'goal', workspace, { sessionId: 'session-numbers' });
    await session.removeTask('d');
    void session.continueConversation('the last one first');
    await until(() => planner.calls.length === 1);
    await planner.tools().editPlan!({ ops: [{ op: 'reorder', taskIds: ['#3', '#2', '#1'] }] }, ctx);

    const reopened = makeSession({});
    reopened.loadPlan(sessionStore.loadSession('session-numbers', workspace)!.plan, 'goal', workspace, { persist: false });
    expect(listed(reopened.planTasks)).toEqual(['#3 Task c', '#2 Task b', '#1 Task a']);
    await reopened.addTask({ title: 'Later', type: 'user', userSteps: [{ order: 1, instruction: 'x', completed: false }] });
    expect(listed(reopened.planTasks).at(-1)).toBe('#5 Later');
  });

  it('sends a list split in two so that it is put back in its order, and to an older reader in its numbers\'', () => {
    const saved: LegacyPlanState = { ...older([task('c', 3), task('a', 1, { status: 'completed' }), task('b', 2)]), taskNumbers: { last: 4, gone: [{ number: '4', id: 'd', title: 'Task d', how: 'removed' }] } };
    const sent = JSON.parse(JSON.stringify(surfacePlanState(migratePlanState(saved)))) as ReturnType<typeof surfacePlanState>;
    const run = reduceRun(EMPTY_RUN, { type: 'plan_snapshot', plan: sent });
    expect(listed(run.tasks)).toEqual(['#3 Task c', '#1 Task a', '#2 Task b']);
    expect(run.taskNumbers?.last).toBe(4);
    // The same plan, whatever shape it went in: an edit made on either is made on this one (ADR-0084 M8).
    expect(run.revision).toBe(surfacePlan(saved).revision);
    // A reader from before places sorts by `order`, and an older daemon's plan has no places to read.
    const unplaced = [...sent.pendingTasks].map(({ position: _p, ...t }) => t);
    expect(listed(rejoinPlanTree(unplaced, []))).toEqual(['#2 Task b', '#3 Task c']);
  });
});
