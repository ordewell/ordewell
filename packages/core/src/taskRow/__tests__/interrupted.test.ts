import { describe, it, expect } from 'vitest';
import { INTERRUPTED_REASON, UNCHECKED_REASON, isInterrupted, isInterruptedWait, statusName } from '../../models/cutReasons';
import { betweenRounds } from '../../models/Loop';
import { createTask, type Task } from '../../models/Task';
import { escalations, type Escalation, type EscalationInput } from '../../services/escalations';
import { EMPTY_RUN, reduceRun } from '../../services/runView';
import { surfacePlan } from '../../services/SessionMessage';
import { runNotice } from '../../conversation/notices';
import { assignmentConsequence } from '../../services/AssignmentScope';
import { EMPTY_TASK_LOG_FOLLOW } from '../../conversation/taskLogFollow';
import type { RunTask } from '../../services/SessionMessage';
import { doneNote, loopCheckLabel, loopCheckState, needsYou, planList, planStanding, taskLogHeaderView, taskRowView, taskStatusKind, taskStatusLabel } from '..';

const failed = (reason: string) => ({ status: 'failed', verdict: { outcome: 'fail' as const, reason, checks: [], decidedAt: '2026-10-01T00:00:00Z' } });
const row = (task: Record<string, unknown>) => taskRowView({ id: 't1', order: 1, type: 'ai', title: 'Cut', dependencies: [], ...task } as unknown as Parameters<typeof taskRowView>[0]);

describe('a task a restart cut off reads as interrupted (ADR-0081)', () => {
  it('is a status of its own, in its own word', () => {
    const kind = taskStatusKind(failed(INTERRUPTED_REASON));
    expect(kind).toBe('interrupted');
    expect(taskStatusLabel(kind)).toBe('Interrupted');
    expect(row(failed(INTERRUPTED_REASON)).status).toBe('interrupted');
  });

  it('so is a passed ops task cut before its checkout was checked', () => {
    expect(isInterrupted(failed(UNCHECKED_REASON))).toBe(true);
    expect(row({ ...failed(UNCHECKED_REASON), ops: true }).status).toBe('interrupted');
  });

  it('leaves a task that failed as failed', () => {
    expect(taskStatusKind(failed('The tests failed.'))).toBe('failed');
    expect(statusName(failed('The tests failed.'))).toBe('failed');
    expect(statusName(failed(INTERRUPTED_REASON))).toBe('interrupted');
    expect(statusName({ status: 'in_progress' })).toBe('in_progress');
  });

  it('still offers what a failed task offers', () => {
    const cut = row(failed(INTERRUPTED_REASON)).actions;
    expect(cut).toEqual(row(failed('The tests failed.')).actions);
    expect(cut).toContain('retry');
    expect(cut).toContain('skip');
  });
});

const task = (id: string, order: number, over: Partial<Task> = {}): Task => ({ ...createTask({ id, order, title: id, prompt: `do ${id}` }), subtasks: [], ...over }) as Task;
const cutTask = (id: string, order: number, over: Partial<Task> = {}) => task(id, order, { ...failed(INTERRUPTED_REASON), attempted: true, ...over } as Partial<Task>);
const broken = (id: string, order: number, over: Partial<Task> = {}) => task(id, order, { ...failed('The tests failed.'), attempted: true, ...over } as Partial<Task>);

/** The list a daemon builds for these tasks, with nothing running. */
const waitsOf = (tasks: Task[], waits: EscalationInput['waits'] = new Map()): Escalation[] => escalations({
  tasks, waits, approvals: [], attempt: () => 1, live: () => false, checkpoint: () => undefined, turnFailure: () => undefined,
  question: () => undefined, waitsForApproval: () => false, exclusion: () => undefined, startQueued: () => false, resolvable: () => true,
  holdReason: () => undefined, loopRunsOn: () => true, carried: () => false,
  run: { open: true, advancing: false, merging: false, autoMerges: false, mergesAtClose: false, merge: null, mergeHold: [], opsInCheckout: [], id: null, blocked: null },
} as EscalationInput);

const listOf = (tasks: Task[], child?: Parameters<typeof planList<Task>>[0]['child']) =>
  planList<Task>({ tasks, plans: [], ...(child ? { child } : {}), run: { ...EMPTY_RUN, tasks: tasks as unknown as RunTask[], escalations: child ? [] : waitsOf(tasks) } });
const entryOf = (list: ReturnType<typeof listOf>, id: string) => list.groups.flatMap(({ rows }) => rows).find(({ task: t }) => t.id === id)!;

describe('what waits on the person after a restart', () => {
  it('lists a cut task with what a failed one offers, and says it was cut', () => {
    const [cut, broke] = waitsOf([cutTask('cut', 1), broken('broke', 2)]);
    expect(isInterruptedWait(cut)).toBe(true);
    expect(cut.options.map(({ id }) => id)).toEqual(broke.options.map(({ id }) => id));
    expect(isInterruptedWait(broke)).toBe(false);
  });

  it('advises going on, not reading why it failed', () => {
    const [cut] = waitsOf([cutTask('cut', 1)]);
    expect(cut.guide?.recommended).toEqual({ option: 'retry', reason: 'Its runner is gone, so it starts over.' });
    const [script] = waitsOf([cutTask('s', 1, { type: 'script', commands: [['npm', 'publish']] })]);
    expect(script.guide?.recommended.option).toBeNull();
  });

  it('leaves a subplanner that only a fresh start could run to the person, since that gives up what it landed', () => {
    const child = { type: 'delegated' as const, goal: 'g', assignedRunner: 'codex' as const, runnerSessionId: 'child' };
    const [going] = waitsOf([cutTask('d', 1, { ...child, runnerSessionOwner: 'codex' })]);
    expect(going.guide?.recommended.option).toBe('continue');
    const [moved] = waitsOf([cutTask('d', 1, { ...child, runnerSessionOwner: 'claude-code' })]);
    expect(moved.options.map(({ id }) => id)).toContain('retry');
    expect(moved.guide?.recommended).toEqual({ option: null, reason: 'Starting it over gives up what its subplanner did.' });
  });

  it('is no failure in the count behind a session row, and a real one still is', () => {
    expect(needsYou(waitsOf([cutTask('cut', 1)]))).toEqual({ count: 1 });
    expect(needsYou(waitsOf([cutTask('cut', 1), broken('broke', 2)]))).toEqual({ count: 2, failed: true });
  });

  it('keeps its place under Needs you', () => {
    const list = listOf([cutTask('cut', 1)]);
    expect(entryOf(list, 'cut')).toMatchObject({ standing: 'stuck', group: 'needs-you' });
    expect(list.counts['needs-you']).toBe(1);
  });

  it('counts two waits on one row by what they are', () => {
    const parent = (subtasks: Task[]) => task('p', 1, { status: 'completed', subtasks });
    expect(entryOf(listOf([parent([cutTask('a', 1), cutTask('b', 2)])]), 'p').waitsText).toBe('2 interrupted');
    expect(entryOf(listOf([parent([cutTask('a', 1), broken('b', 2)])]), 'p').waitsText).toBe('1 failed, 1 interrupted');
  });

  it('says beside done what was cut, apart from what failed and what never ran', () => {
    const child = { sessionId: 'one', node: 'root/one', parent: 'root', taskId: 'one', title: 'one', depth: 1, state: 'ended' as const };
    expect(doneNote(listOf([cutTask('c', 1), broken('f', 2), task('t', 3)], child))).toBe('1 failed, 1 interrupted, 1 not run');
    expect(doneNote(listOf([task('p', 1, { status: 'completed', subtasks: [cutTask('s', 1)] })], child))).toBe('1 interrupted inside');
  });

  it('still knows a cut one when what it waits on is said after the reason', () => {
    const held: EscalationInput['waits'] = new Map([['cut', [{ kind: 'dependencies', waiting: ['dep'] }]]]);
    const cut = waitsOf([task('dep', 1), cutTask('cut', 2, { dependencies: ['dep'] })], held).find(({ task: of }) => of?.id === 'cut')!;
    expect(cut.reason).not.toBe(INTERRUPTED_REASON);
    expect(isInterruptedWait(cut)).toBe(true);
  });

  it('draws a plan below that was cut as interrupted, by the task it carries out', () => {
    const plan = { sessionId: 'one', node: 'root/one', parent: 'root', taskId: 'one', title: 'one', depth: 1, state: 'ended' as const };
    expect(planStanding(plan, { status: 'failed', state: 'ended' }, false, failed(INTERRUPTED_REASON)).kind).toBe('interrupted');
    expect(planStanding(plan, { status: 'failed', state: 'ended' }, false, failed('The tests failed.')).kind).toBe('failed');
  });
});

describe('the other words a cut task is said in', () => {
  it('heads its log as interrupted', () => {
    const header = taskLogHeaderView(failed(INTERRUPTED_REASON), EMPTY_TASK_LOG_FOLLOW, 0, 1);
    expect(header.state).toEqual({ kind: 'interrupted', label: 'Interrupted' });
  });

  it('says which round a loop\'s check was cut in', () => {
    const check = { id: 'c', ...failed(INTERRUPTED_REASON), loop: { body: ['a'], maxRounds: 3 } };
    expect(loopCheckLabel(check, loopCheckState(check, true))).toBe('Interrupted in round 1 of 3');
  });

  it('says what a retry on another runner would start from', () => {
    expect(assignmentConsequence(failed(INTERRUPTED_REASON))).toBe('interrupted; a retry would run it there unless moved');
    expect(assignmentConsequence(failed('The tests failed.'))).toBe('failed; a retry would run it there unless moved');
  });

  it('counts it apart from the failures in the line a run ends with', () => {
    const run = { ...EMPTY_RUN, tasks: [cutTask('a', 1), broken('b', 2), task('c', 3, { status: 'completed' })] as unknown as RunTask[] };
    const summary = { total: 3, completed: 1, failed: 2, blocked: 0, skipped: 0 };
    expect(runNotice({ type: 'execution_complete', summary } as Parameters<typeof runNotice>[0], run)).toBe('Execution finished: 1/3 tasks complete · 1 failed · 1 interrupted.');
    expect(runNotice({ type: 'execution_stopped' } as Parameters<typeof runNotice>[0], run)).toBe('Execution stopped: 1/3 tasks complete · 1 failed · 1 interrupted.');
  });

  // A saved plan below the root is read with no status update after it, so the verdict has only the plan to come from.
  it('reads as interrupted in a plan read from its saved file', () => {
    const plan = surfacePlan({ tasks: [cutTask('a', 1)], conversationHistory: [] } as unknown as Parameters<typeof surfacePlan>[0]);
    const [held] = reduceRun(EMPTY_RUN, { type: 'plan_snapshot', plan }).tasks;
    expect(taskRowView(held as unknown as Task).status).toBe('interrupted');
    const again = reduceRun({ ...EMPTY_RUN, tasks: [{ ...held, verdict: undefined }] }, { type: 'plan_snapshot', plan }).tasks[0];
    expect(taskRowView(again as unknown as Task).status).toBe('interrupted');
  });

  // A subplanner's plan is read again over the one held, with no status update between the two.
  it('goes by the newer plan where a cut task has failed since, or a failed one was cut', () => {
    const read = (view: typeof EMPTY_RUN, one: Task) => reduceRun(view, { type: 'plan_snapshot', plan: surfacePlan({ tasks: [one], conversationHistory: [] } as unknown as Parameters<typeof surfacePlan>[0]) });
    const shown = (view: typeof EMPTY_RUN) => taskRowView(view.tasks[0] as unknown as Task);
    const failedSince = shown(read(read(EMPTY_RUN, cutTask('a', 1)), broken('a', 1)));
    expect(failedSince).toMatchObject({ status: 'failed', failure: 'The tests failed.' });
    // What a loop's check reported is what puts it between rounds, and no failure (ADR-0045 L3).
    const loop = { body: ['b'], maxRounds: 3 };
    const round = read(read(EMPTY_RUN, cutTask('a', 1, { loop })), broken('a', 1, { loop, verdict: { ...failed('Two tests fail.').verdict, reported: 'failed' } }));
    expect(betweenRounds(round.tasks[0])).toBe(true);
    const held = { ...EMPTY_RUN, tasks: [broken('a', 1)] as unknown as RunTask[] };
    expect(shown(read(held, cutTask('a', 1))).status).toBe('interrupted');
  });

  it('reads as failed where the newer plan gives a failure no verdict', () => {
    const read = (view: typeof EMPTY_RUN, one: Task) => reduceRun(view, { type: 'plan_snapshot', plan: surfacePlan({ tasks: [one], conversationHistory: [] } as unknown as Parameters<typeof surfacePlan>[0]) });
    const again = read(read(EMPTY_RUN, cutTask('a', 1)), cutTask('a', 1, { verdict: undefined }));
    expect(taskRowView(again.tasks[0] as unknown as Task).status).toBe('failed');
  });
});
