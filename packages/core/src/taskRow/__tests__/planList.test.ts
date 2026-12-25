import { describe, expect, it } from 'vitest';
import { createTask, type Task } from '../../models/Task';
import type { ChildPlanEntry, RunTask, RunView } from '../../services/SessionMessage';
import type { Escalation } from '../../services/escalations';
import { EMPTY_RUN } from '../../services/runView';
import {
  asksBelow, byStanding, filterPlanList, groupOf, isPlanListFilter, planList, planListFilters, planStanding, plansUnder, waitsForLabel,
  type PlanGroupId, type PlanListInput,
} from '../planList';
import { progressText } from '../delegated';
import { quietFor } from '../status';

type Over = Partial<Task> & Partial<Pick<RunTask, 'idleSince' | 'awaitingApproval' | 'waitsForApproval' | 'isolation'>>;
const task = (id: string, order: number, over: Over = {}): Task => ({ ...createTask({ id, order, title: id }), subtasks: [], ...over }) as Task;
const at = (minute: number): string => new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString();
const tried = (from: number, to?: number): Over => ({ attempted: true, attemptUsage: [{ attempt: 1, runner: 'codex', startedAt: at(from), ...(to === undefined ? {} : { endedAt: at(to) }), wallTimeMs: 0, totals: {}, byModel: [] }] });
const done = (id: string, order: number, end: number, over: Over = {}): Task => task(id, order, { status: 'completed', ...tried(0, end), ...over });
const asking = (id: string, order: number, from = 0, over: Over = {}): Task => task(id, order, { status: 'awaiting_user', awaitingReason: 'checkpoint', ...tried(from), ...over });
const wait = (id: string, over: Partial<Escalation> = {}): Escalation => ({ id: `w:${id}`, kind: 'checkpoint', task: { id, ref: '#1', title: id }, reason: '', options: [], ...over });
const entry = (sessionId: string, over: Partial<ChildPlanEntry> = {}): ChildPlanEntry => ({ sessionId, node: `root/${sessionId}`, parent: 'root', taskId: sessionId, title: sessionId, depth: 1, state: 'working', ...over });
const delegated = (id: string, order: number, over: Over = {}): Task => task(id, order, { type: 'delegated', goal: id, status: 'in_progress', attempted: true, ...over });

/** The plan with a run that says the same of each task, as a live session's does. */
const list = (tasks: Task[], over: Omit<Partial<PlanListInput<Task>>, 'run'> & { run?: Partial<RunView> } = {}) =>
  planList<Task>({ plans: [], ...over, tasks, run: { ...EMPTY_RUN, tasks: tasks as unknown as RunTask[], ...over.run } });
const drawn = (view: ReturnType<typeof list>): Partial<Record<PlanGroupId, string[]>> =>
  Object.fromEntries(view.groups.filter(({ rows }) => rows.length > 0).map(({ id, rows }) => [id, rows.map((row) => row.task.id)]));
const rowOf = (view: ReturnType<typeof list>, id: string) => view.groups.flatMap(({ rows }) => rows).find((row) => row.task.id === id)!;

describe('the four groups of a plan', () => {
  it('puts every task in one group: what needs the person, what works, what is next, what is over', () => {
    const view = list([
      task('todo', 1), task('works', 2, { status: 'in_progress' }), done('passed', 3, 5), asking('asks', 4), task('failed', 5, { status: 'failed' }),
      task('skipped', 6, { status: 'skipped' }), task('held-up', 7, { dependencies: ['failed'] }), task('given', 8, { type: 'delegated', goal: 'g', status: 'in_progress' }),
    ]);
    expect(drawn(view)).toEqual({ 'needs-you': ['asks', 'failed'], running: ['given', 'works'], next: ['todo', 'held-up'], done: ['passed', 'skipped'] });
    expect(view.counts).toEqual({ all: 8, 'needs-you': 2, running: 2, next: 2, done: 2, subplanners: 1 });
    expect(rowOf(view, 'held-up').row.blockedBy).toEqual(['#5']);
  });

  it('orders what needs the person: answers and approvals, then what failed or is stuck, the longest wait first', () => {
    const view = list([
      task('failed-late', 1, { status: 'failed', ...tried(0, 40) }), task('failed-early', 2, { status: 'failed', ...tried(0, 10) }), task('failed-undated', 3, { status: 'failed' }),
      asking('asks-late', 4, 30), asking('asks-early', 5, 20), asking('conflict', 6, 1, { awaitingReason: 'conflict' }), task('failed-undated-too', 7, { status: 'failed' }),
      task('approval', 8, { status: 'in_progress', awaitingApproval: 1, ...tried(25) }),
    ]);
    expect(drawn(view)['needs-you']).toEqual(['asks-early', 'approval', 'asks-late', 'conflict', 'failed-early', 'failed-late', 'failed-undated', 'failed-undated-too']);
  });

  it('runs subplanners first and a quiet task last, and never counts it as needing anyone', () => {
    const view = list([task('quiet', 1, { status: 'in_progress', idleSince: at(0) }), task('works', 2, { status: 'in_progress' }), delegated('sub', 3)]);
    expect(drawn(view)).toEqual({ running: ['sub', 'works', 'quiet'] });
    expect(view.counts).toMatchObject({ running: 3, 'needs-you': 0 });
  });

  it('counts a quiet task that also waits for an answer as needing the person', () => {
    expect(drawn(list([task('quiet', 1, { status: 'in_progress', idleSince: at(0), awaitingApproval: 1 })]))).toEqual({ 'needs-you': ['quiet'] });
  });

  it('keeps next in the plan\'s order, and says what a waiting row waits for', () => {
    const view = list([done('a', 1, 1), task('c', 3, { dependencies: ['a', 'b'] }), task('b', 2, { status: 'in_progress' }), task('d', 4, { dependencies: ['a'] })]);
    expect(drawn(view).next).toEqual(['c', 'd']);
    expect(rowOf(view, 'c').waitsFor).toEqual(['#2']);
    expect(rowOf(view, 'd').waitsFor).toEqual([]);
  });

  it('shows what ended last first, then what has no time by its number', () => {
    expect(drawn(list([done('early', 1, 5), done('late', 2, 50), task('s1', 3, { status: 'skipped' }), task('s2', 4, { status: 'skipped' })])).done).toEqual(['late', 'early', 's2', 's1']);
    expect(rowOf(list([task('v', 1, { status: 'completed', verdict: { outcome: 'pass', reason: '', checks: [], decidedAt: at(7) } })]), 'v').since).toBe(Date.parse(at(7)));
    expect(rowOf(list([task('v', 1, { status: 'completed', verdict: { outcome: 'pass', reason: '', checks: [], decidedAt: 'never' } })]), 'v').since).toBe(0);
  });

  it('keeps finished work that is not merged under done, and says so', () => {
    const tasks = [done('a', 1, 1, { isolation: { state: 'integrated' } } as Over), done('b', 2, 2)];
    const open = list(tasks, { run: { runMerge: { landed: ['a'] } as unknown as RunView['runMerge'] } });
    expect(drawn(open)).toEqual({ done: ['b', 'a'] });
    expect([rowOf(open, 'a').unmerged, rowOf(open, 'b').unmerged]).toEqual([true, false]);
    expect(rowOf(list(tasks), 'a').unmerged).toBe(false);
    expect(rowOf(list(tasks, { run: { handoff: {} as RunView['handoff'] } }), 'a').unmerged).toBe(true);
    expect(rowOf(list(tasks, { run: { handoff: {} as RunView['handoff'] }, child: entry('c') }), 'a').unmerged).toBe(false);
  });

  it('leaves what goes on by itself to go on', () => {
    const view = list([
      asking('limit', 1, 0, { awaitingReason: 'usage-limit', resumeAt: '2999-01-01T00:00:00.000Z' }), asking('limit-off', 2, 0, { awaitingReason: 'usage-limit' }),
      task('redone', 3, { status: 'failed' }), task('redo', 4, { replaces: ['redone'], status: 'in_progress' }),
    ]);
    expect(drawn(view)).toEqual({ 'needs-you': ['limit-off'], running: ['redo'], next: ['limit', 'redone'] });
  });

  it('asks for a task that has not started once the run says only the person can start it', () => {
    const tasks = [task('added', 1, { waitsForApproval: true }), task('gate', 2), task('other', 3)];
    expect(drawn(list(tasks, { run: { escalations: [wait('gate', { kind: 'merge-gate' }), wait('added', { kind: 'unapproved' })] } }))).toEqual({ 'needs-you': ['added', 'gate'], next: ['other'] });
  });

  it('finds a task by the most urgent of its subtasks, until it is over itself', () => {
    const sub = (over: Over) => task('sub', 1, { subtasks: [task('deep', 1, over)] });
    const failing = list([task('p', 1, { status: 'in_progress', subtasks: [sub({ status: 'failed' })] })]);
    expect(rowOf(failing, 'p')).toMatchObject({ group: 'needs-you', standing: 'stuck', forSubtask: true });
    expect(rowOf(list([task('p', 1, { subtasks: [sub({ status: 'in_progress' })] })]), 'p')).toMatchObject({ group: 'running', forSubtask: true });
    expect(rowOf(list([task('p', 1, { status: 'in_progress', subtasks: [sub({ status: 'completed' })] })]), 'p')).toMatchObject({ group: 'running', forSubtask: false });
    expect(rowOf(list([task('p', 1, { status: 'completed', subtasks: [sub({ status: 'failed' })] })]), 'p').group).toBe('done');
  });

  it('reads the run over the plan, which is sent less often', () => {
    const plan = [task('a', 1)];
    const view = planList<Task>({ tasks: plan, run: { ...EMPTY_RUN, tasks: [{ ...plan[0], status: 'in_progress' } as unknown as RunTask] } });
    expect(drawn(view)).toEqual({ running: ['a'] });
    expect(view.groups[1]!.rows[0]!.task).toBe(plan[0]);
    expect(drawn(planList<Task>({ tasks: plan, run: EMPTY_RUN }))).toEqual({ next: ['a'] });
  });

  it('calls a plan started once anything of it has', () => {
    expect(list([task('a', 1), task('b', 2, { status: 'approved' })]).started).toBe(false);
    expect(list([task('a', 1, { attempted: true })]).started).toBe(true);
    expect(list([task('a', 1, { subtasks: [task('s', 1, { status: 'completed' })] })]).started).toBe(true);
  });
});

describe('what a planner still has', () => {
  it('leaves a subplanner\'s question with the planner above until the run lists it', () => {
    const tasks = [delegated('sub', 1, { status: 'awaiting_user', awaitingReason: 'checkpoint' })];
    expect(rowOf(list(tasks, { run: { escalations: [] } }), 'sub')).toMatchObject({ group: 'running', standing: 'with-planner' });
    expect(rowOf(list(tasks, { run: { escalations: [wait('sub')] } }), 'sub').standing).toBe('asks');
    // An older daemon sends no list: then the status is all there is.
    expect(rowOf(planList<Task>({ tasks, run: { ...EMPTY_RUN, escalations: undefined, tasks: tasks as unknown as RunTask[] } }), 'sub').standing).toBe('asks');
  });

  it('leaves a failure with the planner while its turn is on it', () => {
    const tasks = [task('f', 1, { status: 'failed' })];
    expect(rowOf(list(tasks, { run: { escalations: [wait('f', { kind: 'failed', withPlanner: true })] } }), 'f').group).toBe('running');
    expect(rowOf(list(tasks, { run: { escalations: [wait('f', { kind: 'failed' })] } }), 'f').group).toBe('needs-you');
  });

  it('never takes a wait of a plan below for one of the root\'s', () => {
    const below = wait('a', { plan: { sessionId: 'c', node: '1', titles: ['c'] } });
    expect(rowOf(list([task('a', 1)], { run: { escalations: [below, wait('x', { task: undefined })] } }), 'a').group).toBe('next');
  });
});

describe('subplanners in the list', () => {
  const tree = [entry('one'), entry('two', { parent: 'one', depth: 2 }), entry('three', { parent: 'two', depth: 3, leftToPerson: ['q', 'r'] }), entry('other')];

  it('needs the person for what any plan below left to them, and names that plan', () => {
    const view = list([delegated('other', 1), delegated('one', 2)], { plans: tree });
    expect(drawn(view)).toEqual({ 'needs-you': ['one'], running: ['other'] });
    expect(rowOf(view, 'one')).toMatchObject({ standing: 'asks', asks: { count: 2, plan: { sessionId: 'three' } }, forSubtask: false });
  });

  it('does not for a question its planner has not passed up', () => {
    const view = list([delegated('one', 1)], { plans: [entry('one', { checkpoints: ['q'] })] });
    expect(rowOf(view, 'one')).toMatchObject({ group: 'running' });
    expect(rowOf(view, 'one').asks).toBeUndefined();
  });

  it('are no such thing where delegation is not offered', () => {
    const view = list([delegated('one', 1)], { plans: undefined });
    expect(view.counts.subplanners).toBe(0);
    expect(rowOf(view, 'one').subplanner).toBe(false);
  });

  it('counts what waits in several plans once each, naming the nearest', () => {
    const plans = [entry('one', { leftToPerson: ['a'] }), entry('two', { parent: 'one', depth: 2, leftToPerson: ['b'] })];
    expect(asksBelow(plans[0]!, plans)).toMatchObject({ count: 2, plan: { sessionId: 'one' } });
    expect(asksBelow(entry('x'), plans)).toBeUndefined();
  });

  it('is over with its task, whatever its plan last said', () => {
    expect(rowOf(list([delegated('one', 1, { status: 'completed' })], { plans: [entry('one', { leftToPerson: ['q'] })] }), 'one').group).toBe('done');
  });

  it('keeps the plan that stands for a retried task', () => {
    const plans = [entry('old', { taskId: 't', state: 'ended' }), entry('new', { taskId: 't' }), entry('late', { taskId: 't', state: 'ended' }), entry('loose', { taskId: undefined }), entry('below', { parent: 'new', depth: 2 })];
    expect(plansUnder('root', plans).map(({ sessionId }) => sessionId)).toEqual(['new', 'loose']);
  });

  it('places a child plan\'s own tasks: what its subplanner has is work, what it left is the person\'s', () => {
    const tasks = [asking('left', 1), asking('held', 2), task('failed', 3, { status: 'failed' }), asking('unsaid', 4), delegated('two', 5)];
    const child = entry('one', { checkpoints: ['left', 'held'], leftToPerson: ['left'] });
    const plans = [child, entry('two', { parent: 'one', depth: 2, leftToPerson: ['x'] })];
    expect(drawn(list(tasks, { child, plans }))).toEqual({ 'needs-you': ['left', 'unsaid', 'two'], running: ['held', 'failed'] });
  });

  it('asks nobody in a plan that is over', () => {
    expect(drawn(list([asking('a', 1), task('f', 2, { status: 'failed' }), task('t', 3)], { child: entry('one', { state: 'ended' }) }))).toEqual({ next: ['t'], done: ['a', 'f'] });
  });

  it('says how a plan below stands, before and after the tree is read', () => {
    const row = (over: object) => ({ status: 'in_progress', state: 'parked', ...over }) as never;
    expect(planStanding(entry('a'), undefined, true)).toEqual({ standing: 'asks', kind: 'awaiting' });
    expect(planStanding(entry('a'), undefined, false)).toEqual({ standing: 'runs', kind: 'running' });
    expect(planStanding(entry('a', { state: 'ended' }), undefined, false)).toEqual({ standing: 'over', kind: 'done' });
    expect(planStanding(entry('a'), row({ state: 'ended', status: 'failed' }), false).kind).toBe('failed');
    expect(planStanding(entry('a'), row({ state: 'ended', status: 'skipped' }), false).kind).toBe('skipped');
    expect(planStanding(entry('a'), row({ waitsFor: 'an answer' }), false)).toEqual({ standing: 'waits', kind: 'todo' });
    expect(planStanding(entry('a'), row({ waitsFor: 'an answer', tasks: { running: 1 } }), false).standing).toBe('runs');
    expect(byStanding(['over', 'runs', 'asks', 'quiet', 'stuck'] as const, (of) => of)).toEqual(['asks', 'stuck', 'runs', 'quiet', 'over']);
    expect(groupOf('quiet')).toBe('running');
  });
});

describe('the filter', () => {
  const view = list([asking('asks', 1), task('works', 2, { status: 'in_progress' }), delegated('sub-asks', 3), delegated('sub', 4), task('next', 5), task('sub-next', 6, { type: 'delegated', goal: 'g' }), done('done', 7, 1), delegated('sub-done', 8, { status: 'completed' })],
    { plans: [entry('sub-asks', { leftToPerson: ['q'] })] });
  const left = (filter?: Parameters<typeof filterPlanList>[1]) => filterPlanList(view, filter).flatMap(({ rows }) => rows.map((row) => row.task.id));

  it.each([
    ['needs-you', ['asks', 'sub-asks']], ['running', ['sub', 'works']], ['next', ['next', 'sub-next']], ['done', ['done', 'sub-done']], ['subplanners', ['sub-asks', 'sub', 'sub-next', 'sub-done']],
  ] as const)('%s leaves its tasks and its subplanners, as many as it counts', (filter, ids) => {
    expect(left(filter)).toEqual(ids);
    expect(view.counts[filter]).toBe(ids.length);
  });

  it('leaves everything with none, and no empty group', () => {
    expect(left()).toHaveLength(view.counts.all);
    expect(filterPlanList(list([task('a', 1)]), undefined).map(({ id }) => id)).toEqual(['next']);
    expect(filterPlanList(list([task('a', 1)]), 'done')).toEqual([]);
  });

  it('is offered with the same words always, and subplanners only where there are any or they are chosen', () => {
    const none = list([task('a', 1)]).counts;
    expect(planListFilters(none)).toEqual(['needs-you', 'running', 'next', 'done']);
    expect(planListFilters(none, 'subplanners')).toContain('subplanners');
    expect(planListFilters(view.counts)).toEqual(['needs-you', 'running', 'next', 'done', 'subplanners']);
    expect(['done', 'subplanners', 'passed', 3, 'toString'].map(isPlanListFilter)).toEqual([true, true, false, false, false]);
  });
});

describe('a row\'s few words', () => {
  it('says how far a plan is', () => {
    expect(progressText({ completed: 10, skipped: 2, running: 3, waiting: 0, pending: 15, failed: 0 })).toBe('12 of 30');
    expect(progressText({ completed: 0, skipped: 0, running: 0, waiting: 0, pending: 0, failed: 0 })).toBeNull();
    expect(progressText(undefined)).toBeNull();
  });

  it('names what it waits for, a few of many', () => {
    expect(waitsForLabel([])).toBeNull();
    expect(waitsForLabel(['#1', '#2', '#3'])).toBe('Waits for #1, #2, #3');
    expect(waitsForLabel(['#1', '#2', '#3', '#4'])).toBe('Waits for #1, #2 and 2 more');
  });

  it('says calmly how long a task has been quiet', () => {
    const now = Date.parse(at(12));
    expect(quietFor(at(0), now)).toBe('quiet for 12 min');
    expect(quietFor(at(12), now)).toBe('quiet for 1 min');
    expect(quietFor(at(0), now + 2 * 3_600_000)).toBe('quiet for 2 h');
    expect([quietFor(null, now), quietFor(at(30), now), quietFor('never', now)]).toEqual(['', '', '']);
  });
});
