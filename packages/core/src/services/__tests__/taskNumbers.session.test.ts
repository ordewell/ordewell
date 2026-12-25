import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { migratePlanState, rejoinPlanTree, type LegacyPlanState, type Task } from '../../models/Task';
import * as sessionStore from '../../utils/sessionStore';
import { taskRefOf } from '../TaskRefs';
import { surfacePlan, surfacePlanState } from '../SessionMessage';
import { EMPTY_RUN, reduceRun } from '../runView';
import { makeSession } from './sessionTestKit';
import { ctx, heldPlanner, plan, task, until } from './supervisorTestKit';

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
