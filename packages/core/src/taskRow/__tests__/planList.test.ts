import { describe, expect, it } from 'vitest';
import { createTask, type Task } from '../../models/Task';
import type { ChildPlanEntry, RunTask, RunView } from '../../services/SessionMessage';
import type { Escalation } from '../../services/escalations';
import { EMPTY_RUN } from '../../services/runView';
import {
  asksBelow, byStanding, doneNote, filterPlanList, groupOf, isPlanListFilter, planList, planListFilters, planStanding, plansUnder, runningNote, waitsForLabel,
  type PlanGroupId, type PlanListInput,
} from '../planList';
import { progressText } from '../delegated';
import { needsYou } from '../needsYou';
import { planProgressCount } from '../progress';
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

const deep = (tasks: readonly Task[]): Task[] => tasks.flatMap((one) => [one, ...deep(one.subtasks)]);
/** What a daemon lists for a plan none of whose tasks anything else moves on. */
const listed = (tasks: readonly Task[]): Escalation[] => deep(tasks).flatMap((one) => {
  const { awaitingApproval } = one as Over;
  if (awaitingApproval) return Array.from({ length: awaitingApproval }, (_, i) => wait(one.id, { id: `a:${one.id}:${i}`, kind: 'approval' }));
  if (one.status === 'failed') return [wait(one.id, { kind: 'failed' })];
  return one.status === 'awaiting_user' && !one.resumeAt ? [wait(one.id, { kind: one.awaitingReason === 'conflict' ? 'conflict' : one.awaitingReason === 'usage-limit' ? 'usage-limit' : 'checkpoint' })] : [];
});

/** The plan with a run that says the same of each task, as a live session's does. */
const list = (tasks: Task[], over: Omit<Partial<PlanListInput<Task>>, 'run'> & { run?: Partial<RunView> } = {}) =>
  planList<Task>({ plans: [], ...over, tasks, run: { ...EMPTY_RUN, tasks: tasks as unknown as RunTask[], escalations: over.child ? [] : listed(tasks), ...over.run } });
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

  it('puts what can start now first in next, then the plan\'s order, and says what a waiting row waits for', () => {
    const view = list([done('a', 1, 1), task('c', 3, { dependencies: ['a', 'b'] }), task('b', 2, { status: 'in_progress' }), task('d', 4, { dependencies: ['a'] })]);
    expect(drawn(view).next).toEqual(['d', 'c']);
    const held = list([
      task('held', 1, { holdReason: 'you put it aside' } as Over), task('gated', 2, { mergeGate: ['held'] } as Over), task('approve', 3, { waitsForApproval: true }), task('poor', 4, { roomWait: 'budget' } as Over),
      task('behind', 5, { dependencies: ['held'] }), task('placed', 6, { roomWait: 'place' } as Over), task('free', 7),
    ]);
    expect(drawn(held).next).toEqual(['placed', 'free', 'held', 'gated', 'approve', 'poor', 'behind']);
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
    ], { run: { escalations: [wait('limit-off', { kind: 'usage-limit' })] } });
    expect(drawn(view)).toEqual({ 'needs-you': ['limit-off'], running: ['redo'], next: ['limit', 'redone'] });
  });

  it('asks for a task that has not started once the run says only the person can start it', () => {
    const tasks = [task('added', 1, { waitsForApproval: true }), task('gate', 2), task('other', 3)];
    expect(drawn(list(tasks, { run: { escalations: [wait('gate', { kind: 'merge-gate' }), wait('added', { kind: 'unapproved' })] } }))).toEqual({ 'needs-you': ['added', 'gate'], next: ['other'] });
  });

  it('finds a task by the most urgent of its unfinished subtasks, over itself or not', () => {
    const sub = (over: Over) => task('sub', 1, { subtasks: [task('deep', 1, over)] });
    const failing = list([task('p', 1, { status: 'in_progress', subtasks: [sub({ status: 'failed' })] })]);
    expect(rowOf(failing, 'p')).toMatchObject({ group: 'needs-you', standing: 'stuck', forSubtask: true });
    expect(rowOf(list([task('p', 1, { subtasks: [sub({ status: 'in_progress' })] })]), 'p')).toMatchObject({ group: 'running', forSubtask: true });
    expect(rowOf(list([task('p', 1, { status: 'in_progress', subtasks: [sub({ status: 'completed' })] })]), 'p')).toMatchObject({ group: 'running', forSubtask: false });
    for (const status of ['completed', 'skipped'] as const) {
      const under = (over: Over) => rowOf(list([task('p', 1, { status, subtasks: [sub(over)] })]), 'p');
      expect(under({ status: 'failed' })).toMatchObject({ group: 'needs-you', waits: 1, forSubtask: true, within: ['deep'] });
      expect(under({ status: 'awaiting_user', awaitingReason: 'checkpoint' })).toMatchObject({ group: 'needs-you', standing: 'asks', waits: 1 });
      expect(under({ status: 'in_progress' })).toMatchObject({ group: 'running', forSubtask: true });
      expect(under({ status: 'completed' })).toMatchObject({ group: 'next' });
      expect(rowOf(list([task('p', 1, { status, subtasks: [task('s', 1, { status: 'completed' })] })]), 'p')).toMatchObject({ group: 'done', within: [] });
    }
  });

  it('says how far a task with subtasks is, and counts and names the ones that run', () => {
    const view = list([task('p', 1, { status: 'in_progress', subtasks: [task('a', 1, { status: 'completed' }), task('b', 2, { status: 'in_progress', subtasks: [task('c', 1, { status: 'in_progress' })] }), task('d', 3)] }), task('q', 2)]);
    expect(rowOf(view, 'p')).toMatchObject({ progress: '1 of 4', within: ['b', 'c'], forSubtask: false });
    expect(rowOf(view, 'q').progress).toBeNull();
    // Every task and subtask once, as the plan's own header counts them.
    expect(view.counts).toMatchObject({ all: planProgressCount([...view.groups.flatMap(({ rows }) => rows.map(({ task: one }) => one))]).total, running: 3, next: 1 });
    expect(view.counts.all).toBe(6);
    expect(list([task('p', 1, { subtasks: [task('a', 1, { status: 'in_progress' })] })]).counts.running).toBe(1);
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

  it('calls it started too once the run waits on the person, whatever has run', () => {
    expect(list([task('a', 1)], { run: { escalations: [wait('', { kind: 'blocked-run', task: undefined })] } }).started).toBe(true);
    expect(list([task('a', 1, { type: 'user' })], { run: { escalations: [wait('a', { kind: 'by-hand' })] } }).started).toBe(true);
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

  it('says that planner answers it, and while its guard has it paused, until when', () => {
    const tasks = [delegated('sub', 1, { status: 'awaiting_user', awaitingReason: 'checkpoint' })];
    const answeredBy = (pausedUntil?: number) => rowOf(list(tasks, { run: { escalations: [], runSettings: { mergeAtGatesAutomatically: false, pausedUntil } } }), 'sub').answeredBy;
    const later = new Date();
    later.setHours(23, 58, 0, 0);

    expect(answeredBy()).toBe('Its planner answers');
    expect(answeredBy(later.getTime())).toBe('Its planner answers, paused until 11:58pm');
    // One left to the person is theirs, and says nothing of a planner.
    expect(rowOf(list(tasks, { run: { escalations: [wait('sub')] } }), 'sub').answeredBy).toBeUndefined();
  });

  it('leaves a failure with the planner while its turn is on it', () => {
    const tasks = [task('f', 1, { status: 'failed' })];
    expect(rowOf(list(tasks, { run: { escalations: [wait('f', { kind: 'failed', withPlanner: true })] } }), 'f').group).toBe('running');
    expect(rowOf(list(tasks, { run: { escalations: [wait('f', { kind: 'failed' })] } }), 'f').group).toBe('needs-you');
  });

  it('never takes a wait of a plan below for one of the root\'s', () => {
    const below = wait('a', { plan: { sessionId: 'c', node: '1', titles: ['c'] } });
    const view = list([task('a', 1)], { run: { escalations: [below] } });
    expect(rowOf(view, 'a').group).toBe('next');
    expect(view.waits).toEqual([below]);
  });
});

describe('one number for what needs the person', () => {
  const plan = (id: string): Escalation['plan'] => ({ sessionId: id, node: '1', titles: [id] });
  const same = (tasks: Task[], escalations: Escalation[], plans: ChildPlanEntry[] = []) => {
    const view = list(tasks, { plans, run: { escalations } });
    expect(view.counts['needs-you']).toBe(needsYou(escalations)?.count ?? 0);
    // Nothing is counted that no row and no line of the group stands for.
    expect(view.groups[0]!.rows.reduce((sum, row) => sum + row.waits, 0) + view.waits.length).toBe(view.counts['needs-you']);
    return view;
  };

  it('has a line for each wait no task owns: the merge, the planner\'s question, a run that could not start', () => {
    const own = [wait('', { kind: 'blocked-run', task: undefined }), wait('', { kind: 'merge-all', task: undefined }), wait('', { kind: 'planner', task: undefined })];
    const view = same([done('a', 1, 1)], own);
    expect(view.waits).toEqual(own);
    expect(drawn(view)).toEqual({ done: ['a'] });
    expect(same([done('a', 1, 1)], [wait('gone')]).waits).toHaveLength(1);
  });

  it('counts two waits of one row as two, and says so on the row', () => {
    const parent = (over: Over, other: Over) => task('p', 1, { status: 'in_progress', subtasks: [task('a', 1, over), task('b', 2, other)] });
    const failures = [parent({ status: 'failed' }, { status: 'failed' })];
    expect(rowOf(same(failures, listed(failures)), 'p')).toMatchObject({ waits: 2, waitsText: '2 failed', standing: 'stuck' });
    const mixed = [parent({ status: 'failed' }, { status: 'awaiting_user', awaitingReason: 'checkpoint' })];
    expect(rowOf(same(mixed, listed(mixed)), 'p')).toMatchObject({ waits: 2, waitsText: '1 question, 1 failed', standing: 'asks' });
    const approvals = [task('r', 1, { status: 'in_progress', awaitingApproval: 2 })];
    expect(rowOf(same(approvals, listed(approvals)), 'r')).toMatchObject({ waits: 2, waitsText: '2 questions' });
    expect(rowOf(same([asking('one', 1)], [wait('one')]), 'one')).toMatchObject({ waits: 1, waitsText: null });
    // Nothing else on such a row says what it wants of the person.
    expect(rowOf(same([task('hand', 1, { type: 'user' })], [wait('hand', { kind: 'by-hand' })]), 'hand')).toMatchObject({ waits: 1, waitsText: 'yours to do' });
    expect(rowOf(same([task('empty', 1)], [wait('empty', { kind: 'no-prompt' })]), 'empty')).toMatchObject({ waits: 1, waitsText: 'nothing to run' });
    const other = [wait('g', { kind: 'merge-gate' }), wait('g', { id: 'x', kind: 'on-hold' })];
    expect(rowOf(same([task('g', 1)], other), 'g')).toMatchObject({ waits: 2, waitsText: '2 waiting', standing: 'stuck' });
  });

  it('finds the row of a question at any depth below it, and lets the list take one away too', () => {
    const plans = [entry('one'), entry('two', { parent: 'one', depth: 2, leftToPerson: ['q', 'r'] }), entry('other', { leftToPerson: ['s'] })];
    const tasks = [delegated('one', 1), delegated('other', 2)];
    const view = same(tasks, [wait('q', { plan: plan('two') }), wait('r', { plan: plan('two') })], plans);
    expect(rowOf(view, 'one')).toMatchObject({ group: 'needs-you', waits: 2, waitsText: '2 questions', asks: { count: 2, plan: { sessionId: 'two' }, taskId: 'q' } });
    expect(rowOf(view, 'other').group).toBe('running');
    // A plan the tree has not told of yet: its question is a line of its own.
    expect(same(tasks, [wait('q', { plan: plan('unknown') })], plans).waits).toHaveLength(1);
    expect(list(tasks, { plans: undefined, run: { escalations: [wait('q', { plan: plan('two') })] } }).waits).toHaveLength(1);
  });

  it('asks nobody for what another task is on: a conflict being resolved, a check whose fix failed', () => {
    const conflict = asking('c', 1, 0, { awaitingReason: 'conflict', isolation: { state: 'conflict', resolver: 'r' } } as Over);
    expect(drawn(same([conflict, task('r', 2, { status: 'in_progress' })], []))).toEqual({ running: ['r'], next: ['c'] });
    expect(drawn(same([task('check', 1, { status: 'failed' }), task('fix', 2, { status: 'failed' })], [wait('fix', { kind: 'failed' })]))).toEqual({ 'needs-you': ['fix'], next: ['check'] });
  });
});

describe('subplanners in the list', () => {
  const tree = [entry('one'), entry('two', { parent: 'one', depth: 2 }), entry('three', { parent: 'two', depth: 3, leftToPerson: ['q', 'r'] }), entry('other')];

  it('needs the person for what any plan below left to them, and names that plan', () => {
    const view = list([delegated('other', 1), delegated('one', 2)], { plans: tree, run: { escalations: undefined } });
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
    expect(rowOf(list([delegated('one', 1, { status: 'completed' })], { plans: [entry('one', { leftToPerson: ['q'] })], run: { escalations: undefined } }), 'one').group).toBe('done');
  });

  it('counts those of every level, and not the ones a retried task left behind', () => {
    const plans = [entry('old', { taskId: 'one', state: 'ended' }), entry('one'), entry('two', { parent: 'one', depth: 2 }), entry('three', { parent: 'two', depth: 3 }), entry('stale', { parent: 'old', depth: 2 })];
    expect(list([delegated('one', 1), delegated('later', 2, { status: 'pending', attempted: undefined })], { plans }).counts.subplanners).toBe(4);
    expect(list([delegated('two', 1), task('a', 2)], { child: plans[1]!, plans }).counts.subplanners).toBe(2);
  });

  it('keeps the plan that stands for a retried task', () => {
    const plans = [entry('old', { taskId: 't', state: 'ended' }), entry('new', { taskId: 't' }), entry('late', { taskId: 't', state: 'ended' }), entry('loose', { taskId: undefined }), entry('below', { parent: 'new', depth: 2 })];
    expect(plansUnder('root', plans).map(({ sessionId }) => sessionId)).toEqual(['new', 'loose']);
  });

  it('places a child plan\'s own tasks: what its subplanner has is work, what it left is the person\'s', () => {
    const tasks = [asking('left', 1), asking('held', 2), task('failed', 3, { status: 'failed' }), asking('unsaid', 4), delegated('two', 5)];
    const child = entry('one', { checkpoints: ['left', 'held'], leftToPerson: ['left'] });
    const plans = [child, entry('two', { parent: 'one', depth: 2, leftToPerson: ['x'] })];
    const view = list(tasks, { child, plans });
    expect(drawn(view)).toEqual({ 'needs-you': ['left', 'two'], running: ['failed', 'held', 'unsaid'] });
    expect(view.counts['needs-you']).toBe(2);
    expect(rowOf(view, 'failed').standing).toBe('with-planner');
  });

  it('puts all of a plan that is over under done, and says there what failed and what never ran', () => {
    const over = list([asking('a', 1), task('f', 2, { status: 'failed' }), task('t', 3), task('b', 4, { dependencies: ['f'] }), task('ok', 5, { status: 'completed' })], { child: entry('one', { state: 'ended' }) });
    expect(Object.keys(drawn(over))).toEqual(['done']);
    expect(rowOf(over, 'b').waitsFor).toEqual([]);
    expect(doneNote(over)).toBe('1 failed, 3 not run');
    const part = list([task('p', 1, { status: 'completed', subtasks: [task('s', 1, { status: 'failed' })] })], { child: entry('one', { state: 'ended' }) });
    expect(doneNote(part)).toBe('1 failed inside');
  });

  it('says beside done what waits for merge and what failed inside, and nothing while there is none', () => {
    const integrated = { isolation: { state: 'integrated' } } as Over;
    const open = { run: { runMerge: { landed: ['a'] } as unknown as RunView['runMerge'] } };
    expect(doneNote(list([done('a', 1, 1, integrated), done('b', 2, 2, integrated)], open))).toBe('2 wait for merge');
    const inside = done('s', 2, 2, { type: 'delegated', goal: 's', delegation: { tasks: { completed: 1, running: 0, waiting: 0, pending: 0, failed: 1, skipped: 0 } } } as Over);
    expect(doneNote(list([done('a', 1, 1, integrated), inside], open))).toBe('1 waits for merge, 1 failed inside');
    expect(doneNote(list([done('a', 1, 1)]))).toBeNull();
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
    { plans: [entry('sub-asks', { leftToPerson: ['q'] })], run: { escalations: [wait('asks'), wait('q', { plan: { sessionId: 'sub-asks', node: '1', titles: [] } })] } });
  const left = (filter?: Parameters<typeof filterPlanList>[1]) => filterPlanList(view, filter).flatMap(({ rows }) => rows.map((row) => row.task.id));

  it.each([
    ['needs-you', ['asks', 'sub-asks']], ['running', ['sub-asks', 'sub', 'works']], ['next', ['next', 'sub-next']], ['done', ['done', 'sub-done']], ['subplanners', ['sub-asks', 'sub', 'sub-next', 'sub-done']],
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

describe('what runs beside what needs the person', () => {
  const inFilter = (view: ReturnType<typeof list>, id: Parameters<typeof filterPlanList>[1]) => filterPlanList(view, id).flatMap(({ rows }) => rows.map((row) => row.task.id));

  it('counts a running task whose subtask asks, and keeps it under the Running filter', () => {
    const view = list([task('p', 1, { status: 'in_progress', subtasks: [asking('q', 1), task('works', 2, { status: 'in_progress' }), task('later', 3)] }), task('other', 2, { status: 'in_progress' })]);
    expect(view.counts).toMatchObject({ 'needs-you': 1, running: 3 });
    expect(rowOf(view, 'p')).toMatchObject({ group: 'needs-you', runs: 2, within: ['q', 'works'] });
    expect(inFilter(view, 'running')).toEqual(['p', 'other']);
    expect(filterPlanList(view, 'running')[0]!.count).toBe(3);
    expect(runningNote(view)).toBe('2 under Needs you');
  });

  it('counts a running subtask whose parent failed, and says where it is when Running has no row of its own', () => {
    const view = list([task('p', 1, { status: 'failed', subtasks: [task('works', 1, { status: 'in_progress' })] })]);
    expect(view.counts).toMatchObject({ 'needs-you': 1, running: 1 });
    expect(rowOf(view, 'p').within).toEqual(['works']);
    expect(runningNote(view)).toBe('under Needs you');
    expect(filterPlanList(view, undefined).map(({ id, rows, count }) => [id, rows.length, count])).toEqual([['needs-you', 1, 1], ['running', 0, 1]]);
    expect(inFilter(view, 'running')).toEqual(['p']);
  });

  it('counts a subplanner at work that asks inside, and not a task that itself waits for an answer', () => {
    const tasks = [delegated('sub', 1), task('approval', 2, { status: 'in_progress', awaitingApproval: 1 })];
    const view = list(tasks, { plans: [entry('sub', { leftToPerson: ['q'] })], run: { escalations: [...listed(tasks), wait('q', { plan: { sessionId: 'sub', node: '1', titles: [] } })] } });
    expect(view.counts).toMatchObject({ 'needs-you': 2, running: 1 });
    expect(inFilter(view, 'running')).toEqual(['sub']);
    expect(filterPlanList(view, 'subplanners').map(({ id, count }) => [id, count])).toEqual([['needs-you', 1], ['running', 1]]);
  });

  it('holds for 5000 plans made at random: nothing that runs is missing, and nothing is counted that is not shown', () => {
    let seed = 7;
    const roll = (n: number): number => { seed = (seed * 48271) % 2147483647; return seed % n; };
    const pick = <V,>(of: readonly V[]): V => of[roll(of.length)]!;
    for (let round = 0; round < 5000; round++) {
      let n = 0;
      const make = (order: number, depth: number): Task => {
        const type = depth === 0 && roll(6) === 0 ? 'delegated' : 'ai';
        const status = pick(['pending', 'pending', 'in_progress', 'in_progress', 'completed', 'failed', 'skipped', 'awaiting_user'] as const);
        return task(`t${++n}`, order, {
          type, status, attempted: status !== 'pending', ...(type === 'delegated' ? { goal: 'g' } : {}),
          ...(status === 'awaiting_user' ? { awaitingReason: pick(['checkpoint', 'conflict', 'usage-limit'] as const) } : {}),
          ...(status === 'in_progress' ? { idleSince: roll(4) === 0 ? at(0) : null, awaitingApproval: roll(5) === 0 ? 1 + roll(2) : 0 } : {}),
          subtasks: type === 'delegated' || depth > 1 ? [] : Array.from({ length: Math.max(0, roll(6) - 2) }, (_, i) => make(i + 1, depth + 1)),
        } as Over);
      };
      const tasks = Array.from({ length: 1 + roll(7) }, (_, i) => make(i + 1, 0));
      const plans = tasks.filter(({ type }) => type === 'delegated').map(({ id }) => entry(id));
      const waits = [
        ...listed(tasks), ...(roll(4) === 0 ? [wait('', { kind: 'merge-all', task: undefined })] : []),
        ...plans.filter(({ taskId }) => tasks.find(({ id }) => id === taskId)!.status === 'in_progress' && roll(2) === 0).map(({ sessionId }) => wait('below', { id: `b:${sessionId}`, plan: { sessionId, node: '1', titles: [] } })),
      ];
      const view = list(tasks, { plans, run: { escalations: waits } });
      const all = view.groups.flatMap(({ rows }) => rows);
      const asked = new Set(waits.flatMap(({ task: of, plan }) => (of && !plan ? [of.id] : [])));
      const works = deep(tasks).filter(({ id, status }) => status === 'in_progress' && !asked.has(id)).map(({ id }) => id).sort();

      expect(all.map((row) => row.task.id).sort()).toEqual(tasks.map(({ id }) => id).sort());
      expect(view.counts.running).toBe(works.length);
      expect(view.counts['needs-you']).toBe(waits.length);
      expect(all.reduce((sum, { waits: own }) => sum + own, view.waits.length)).toBe(waits.length);
      const shownRunning = (rows: typeof all): string[] => rows.flatMap((row) => [row.task.id, ...row.within]).filter((id) => works.includes(id)).sort();
      for (const filter of [undefined, 'running'] as const) {
        const groups = filterPlanList(view, filter);
        expect(shownRunning(groups.flatMap(({ rows }) => rows))).toEqual(works);
        expect(groups.find(({ id }) => id === 'running')?.count ?? 0).toBe(works.length);
      }
      // The filter keeps no row without anything running in it.
      for (const row of filterPlanList(view, 'running').flatMap(({ rows }) => rows)) expect(shownRunning([row])).not.toEqual([]);
      for (const id of ['needs-you', 'next', 'done'] as const) expect(filterPlanList(view, id)[0]?.count ?? 0).toBe(view.counts[id]);
    }
  });
});
