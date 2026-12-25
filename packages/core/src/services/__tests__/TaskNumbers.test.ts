import { describe, expect, it } from 'vitest';
import { applyTaskOps, type TaskOp } from '../TaskOps';
import { PlanStore } from '../PlanStore';
import { selectReadyTasks } from '../readiness';
import { goneTaskText, loadedNumbers, NO_NUMBERS, type TaskNumbers } from '../TaskNumbers';
import { resolveTaskRef, taskRefOf } from '../TaskRefs';
import { createTask, type Task } from '../../models/Task';

const task = (id: string, order: number, over: Partial<Task> = {}): Task =>
  createTask({ id, order, title: `Task ${id}`, prompt: `Do ${id}`, assignedRunner: 'claude-code', ...over });

const start: TaskNumbers = { last: 4, gone: [] };
const plan = () => [task('a', 1), task('b', 2), task('c', 3), task('d', 4)];

/** A batch applied as a session applies it: what it leaves is what the next one edits. */
function edit(tasks: readonly Task[], numbers: TaskNumbers, ...ops: TaskOp[]) {
  const applied = applyTaskOps(tasks, ops, ['claude-code'], undefined, new Map(), {}, numbers);
  if (!applied.ok) throw new Error(applied.errors.join('\n'));
  return { tasks: applied.tasks, numbers: applied.numbers! };
}
const shown = (tasks: readonly Task[]) => tasks.map((t) => `#${t.order} ${t.title}`);

describe('a task\'s number is its own for the life of the session', () => {
  it('leaves a gap where a task was removed, and gives the next one a number no task had', () => {
    const removed = edit(plan(), start, { op: 'remove', taskId: '#4' });
    expect(shown(removed.tasks)).toEqual(['#1 Task a', '#2 Task b', '#3 Task c']);
    const added = edit(removed.tasks, removed.numbers, { op: 'add', task: { title: 'New' } });
    expect(shown(added.tasks)).toEqual(['#1 Task a', '#2 Task b', '#3 Task c', '#5 New']);
  });

  it('moves a task in the list and not its number', () => {
    const { tasks } = edit(plan(), start, { op: 'reorder', taskIds: ['#1', '#4', '#2', '#3'] });
    expect(shown(tasks)).toEqual(['#1 Task a', '#4 Task d', '#2 Task b', '#3 Task c']);
  });

  it('gives the result of a merge and the parts of a split new numbers, in the place of what they came from', () => {
    const merged = edit(plan(), start, { op: 'merge', taskIds: ['#2', '#3'], merged: { title: 'B and C' } });
    expect(shown(merged.tasks)).toEqual(['#1 Task a', '#5 B and C', '#4 Task d']);
    const split = edit(merged.tasks, merged.numbers, { op: 'split', taskId: '#1', parts: [{ title: 'A one' }, { title: 'A two' }] });
    expect(shown(split.tasks)).toEqual(['#6 A one', '#7 A two', '#5 B and C', '#4 Task d']);
  });

  it('numbers subtasks for good within their parent', () => {
    const tree = [task('p', 1, { subtasks: [task('s1', 1), task('s2', 2)] }), task('q', 2)];
    const removed = edit(tree, { last: 2, gone: [] }, { op: 'remove', taskId: '#1.1' });
    expect(taskRefOf(removed.tasks, 's2')).toBe('#1.2');
    expect(goneTaskText(removed.numbers, removed.tasks, '#1.1')).toBe('#1.1 was "Task s1", which was removed from the plan.');
    expect(resolveTaskRef(removed.tasks, '#1.1')).toBeUndefined();
  });

  it('says what became of a task by its number, following a merge into a task since split or removed', () => {
    const merged = edit(plan(), start, { op: 'merge', taskIds: ['#2', '#3'], merged: { title: 'B and C' } });
    expect(goneTaskText(merged.numbers, merged.tasks, '#3')).toBe('#3 was "Task c", which was merged into #5 "B and C".');
    const split = edit(merged.tasks, merged.numbers, { op: 'split', taskId: '#5', parts: [{ title: 'One' }, { title: 'Two' }] });
    expect(goneTaskText(split.numbers, split.tasks, '3')).toBe('#3 was "Task c", which was merged into #5 "B and C", which was split into #6 "One" and #7 "Two".');
    const removed = edit(split.tasks, split.numbers, { op: 'remove', taskId: '#6' });
    expect(goneTaskText(removed.numbers, removed.tasks, '#5')).toBe('#5 was "B and C", which was split into #6 "One", which was removed from the plan, and #7 "Two".');
    expect(goneTaskText(removed.numbers, removed.tasks, '#7')).toBeUndefined();
    expect(goneTaskText(removed.numbers, removed.tasks, '#99')).toBeUndefined();
  });

  it('answers a removed number in a later edit with that task and its end, never with another', () => {
    const removed = edit(plan(), start, { op: 'remove', taskId: '#2' });
    const applied = applyTaskOps(removed.tasks, [{ op: 'update', taskId: '#3', changes: { dependencies: ['#2'] } }], ['claude-code'], undefined, new Map(), {}, removed.numbers);
    expect(applied.errors).toEqual(['op 1 (update): unknown dependencies: #2 (#2 was "Task b", which was removed from the plan.)']);
  });

  it('gives no number to a task an edit adds and takes away again', () => {
    const { tasks, numbers } = edit(plan(), start, { op: 'add', task: { title: 'Brief' }, handle: 'x' }, { op: 'remove', taskId: 'x' }, { op: 'add', task: { title: 'Stays' } });
    expect(shown(tasks).at(-1)).toBe('#5 Stays');
    expect(numbers).toEqual({ last: 5, gone: [] });
  });
});

describe('PlanStore', () => {
  it('numbers what a user adds past every number given, and records what they remove', () => {
    const store = new PlanStore();
    store.load(plan(), ['claude-code'], start);
    store.remove('d');
    expect(store.add({ title: 'E' }).order).toBe(5);
    store.remove('b');
    expect(shown(store.planTasks as Task[])).toEqual(['#1 Task a', '#3 Task c', '#5 E']);
    expect(goneTaskText(store.numbers, store.planTasks, '#4')).toBe('#4 was "Task d", which was removed from the plan.');
  });

  it('starts first what stands first in the list, whatever its number', () => {
    const store = new PlanStore();
    const fixed = edit(plan(), start, { op: 'add', task: { title: 'Fix', prompt: 'fix' }, handle: 'fix' }, { op: 'reorder', taskIds: ['fix', '#1', '#2', '#3', '#4'] });
    store.load(fixed.tasks, ['claude-code'], fixed.numbers);
    const { ready } = selectReadyTasks({
      store, onHold: new Set<string>(), approved: () => true, runs: { openTaskState: () => undefined, awaitsMerge: () => false },
      merging: false, startsHeld: false, completing: new Set<string>(), queued: new Set<string>(), active: 0, activeWaits: 0, maxParallel: 2,
    });
    expect(shown(ready as Task[])).toEqual(['#5 Fix', '#1 Task a']);
  });

  it('starts a plan of its own from one', () => {
    const store = new PlanStore();
    store.load(plan(), ['claude-code'], start);
    store.load([], ['claude-code'], NO_NUMBERS);
    expect(store.add({ title: 'First' }).order).toBe(1);
    expect(store.numbers).toEqual({ last: 1, gone: [] });
  });

  it('takes no number off a file that counting on from would give twice', () => {
    const huge = Number.MAX_SAFE_INTEGER;
    const { numbers } = loadedNumbers(plan(), { last: huge, gone: [{ number: String(huge), id: 'x', title: 'X', how: 'removed' }] });
    expect(numbers).toEqual({ last: 4, gone: [] });
  });

  it('forgets no number when a run puts back a task an edit had dropped', () => {
    const store = new PlanStore();
    store.load(plan(), ['claude-code'], start);
    const { tasks, numbers } = edit(plan(), start, { op: 'remove', taskId: '#4' });
    store.load([...tasks, task('d', 4)], ['claude-code'], numbers);
    expect(goneTaskText(store.numbers, store.planTasks, '#4')).toBeUndefined();
    expect(store.numbers).toEqual({ last: 4, gone: [] });
  });
});
