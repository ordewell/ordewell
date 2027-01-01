import { beforeAll, describe, expect, it } from 'vitest';
import type { ChildPlanEntry, Escalation } from '@ordewell/core';
import { initialState, reduce, type Action, type Effect } from '../reducer';
import { footerHints, planLayout } from '../layout';
import { render } from '../render';
import { style, width } from '../ansi';
import { planRows } from '../planView';
import type { TaskView, TuiState } from '../state';
import { onRow, taskAt } from './onRow';

/*
 * The plan pane of a plan under way: the four groups every surface shows, in
 * core's order and with core's numbers, walked with one cursor.
 */

beforeAll(() => { style.enabled = false; });

const key = (name: string, char?: string): Action => ({ type: 'key', key: { name, ...(char ? { char } : {}) } });
const press = (state: TuiState, name: string, char?: string): TuiState => reduce(state, key(name, char)).state;
const effectsOf = (state: TuiState, name: string, char?: string): Effect[] => reduce(state, key(name, char)).effects;

const task = (order: number, title: string, over: Partial<TaskView> = {}): TaskView => ({
  id: `t${order}`, order, title, type: 'ai', status: 'pending', dependencies: [], assignedRunner: 'claude-code', ...over,
});

const TASKS: TaskView[] = [
  task(1, 'Read the old service', { status: 'completed', attempted: true }),
  task(2, 'Move refunds', { dependencies: ['t4'] }),
  task(3, 'Delete the old records', { status: 'awaiting_user', awaitingReason: 'checkpoint', attempted: true }),
  task(4, 'Handle the webhooks', { status: 'in_progress', attempted: true }),
  task(5, 'Take other currencies', { status: 'failed', attempted: true }),
  task(6, 'Write the notes'),
];

const pane = (tasks: TaskView[] = TASKS, over: Partial<TuiState> = {}): TuiState =>
  initialState({ sessionId: 's1', rows: 40, cols: 80, focus: 'plan', tasks, ...over });
const lines = (state: TuiState, cols = 80): string[] => planLayout(state, 60, cols).lines.map((line) => line.trimEnd());
const text = (state: TuiState, cols = 80): string => lines(state, cols).join('\n');
/** Headings and references in the order they are drawn. */
const outline = (state: TuiState): string[] => lines(state).slice(2).flatMap((line) => line.match(/(NEEDS YOU|RUNNING|NEXT|DONE) \d+|#[\d.]+(?= )/)?.[0] ?? []);
/** What the daemon sends beside each status: what waits on the person now (ADR-0053). */
const WAITS = [['t3', 'checkpoint'], ['t5', 'failed']].map(([id, kind]) => ({ id: `w${id}`, kind, task: { id, ref: '#', title: '' }, reason: '', options: [] })) as unknown as Escalation[];
const status = (state: TuiState, id: string, to: string, over: Record<string, unknown> = {}): TuiState =>
  reduce(state, { type: 'runMessage', sessionId: 's1', message: { type: 'status_update', tasks: [{ id, status: to, verdict: null, attempted: true, ...over }], escalations: WAITS } } as Action).state;

describe('a task Ordewell stopped under', () => {
  const failedWith = (reason: string): TuiState => status(pane([task(1, 'Write the notes', { status: 'in_progress', attempted: true })]), 't1', 'failed', {
    verdict: { outcome: 'fail', reason, checks: [], decidedAt: '2026-12-30T10:00:00.000Z' },
  });

  it('reads as interrupted, with no failure mark, while it waits to be resumed', () => {
    const cut = failedWith('It was interrupted when Ordewell stopped, and nothing is running it now.');

    expect(text(cut)).toContain('interrupted');
    expect(text(cut)).not.toMatch(/✗|failed/);
  });

  it('reads so on its opened row and offers the retry a failed one does', () => {
    const cut = press(failedWith('It was interrupted when Ordewell stopped, and nothing is running it now.'), 'right');

    expect(text(cut)).toContain('Interrupted');
    expect(text(cut)).not.toMatch(/✗|Failed/);
    expect(footerHints(failedWith('It was interrupted when Ordewell stopped, and nothing is running it now.'))).toContain('/retry');
  });

  it('is what a passed ops task cut before its checkout check reads as too', () => {
    const cut = failedWith('It passed, but Ordewell stopped before it checked what it changed in your checkout: look at the checkout, then mark it complete or retry it.');

    expect(text(cut)).toContain('interrupted');
    expect(text(cut)).not.toMatch(/✗|failed/);
  });

  it('still reads as failed when it failed itself', () => {
    const failed = text(failedWith('The tests did not pass.'));

    expect(failed).toMatch(/✗.*Write the notes/);
    expect(failed).not.toContain('interrupted');
  });
});

describe('the groups', () => {
  it('stand in the same order as everywhere, what can start now before what waits, and Done folded to its count', () => {
    expect(outline(pane())).toEqual(['NEEDS YOU 2', '#3', '#5', 'RUNNING 1', '#4', 'NEXT 2', '#6', '#2', 'DONE 1']);
    expect(text(pane())).toContain('▸ DONE 1');
    expect(text(pane())).not.toContain('Read the old service');
  });

  it('say of a question a planner has that its planner answers it, and until when that one is paused', () => {
    const asks = (pausedUntil?: number) => {
      const state = pane([task(1, 'Rework the billing', { type: 'delegated', status: 'awaiting_user', awaitingReason: 'checkpoint', attempted: true })]);
      return text({ ...state, run: { ...state.run, escalations: [], runSettings: { mergeAtGatesAutomatically: false, pausedUntil } } });
    };
    const until = new Date();
    until.setHours(23, 58, 0, 0);

    expect(asks()).toMatch(/RUNNING 1[\s\S]*#1 ⑂ Rework the billing +its planner answers$/m);
    expect(asks(until.getTime())).toMatch(/#1 ⑂ Rework the billing +its planner answers, paused until 11:58pm$/m);
    expect(asks()).not.toContain('NEEDS YOU');
  });

  it('say on each row what the heading does not', () => {
    const out = text(pane());
    expect(out).toMatch(/◆ +#3 Delete the old records +checkpoint/);
    expect(out).toMatch(/✗ +#5 Take other currencies +failed/);
    expect(out).toMatch(/○ +#2 Move refunds +waits for #4/);
    expect(out).toMatch(/○ +#6 Write the notes$/m);
  });

  it('keep the plan\'s own order until something has started', () => {
    const planned = pane(TASKS.map((t) => ({ ...t, status: 'pending', attempted: undefined })));
    expect(planRows(planned).map(({ key: id }) => id)).toEqual(['t1', 't2', 't3', 't4', 't5', 't6']);
    expect(text(planned)).not.toMatch(/NEXT|All/);
  });

  it('open Done with Enter, and fold it again', () => {
    const onDone = { ...pane(), selectedTask: planRows(pane()).length - 1 };
    const opened = press(onDone, 'enter');
    expect(outline(opened)).toContain('#1');
    expect(outline(press(opened, 'enter'))).not.toContain('#1');
  });

  it('show what is over once nothing else is left', () => {
    expect(outline(pane([task(1, 'One', { status: 'completed' })]))).toEqual(['DONE 1', '#1']);
  });

  it('draw a running subtask under its folded parent, and all of them once it is unfolded', () => {
    const tasks = [task(1, 'Move it', { status: 'in_progress', attempted: true, subtasks: [task(1, 'Copy', { id: 'a', status: 'completed' }), task(2, 'Switch', { id: 'b', status: 'in_progress' })] })];
    expect(text(pane(tasks))).toMatch(/▸ #1 Move it +1 of 2/);
    expect(outline(pane(tasks))).toEqual(['RUNNING 2', '#1', '#1.2']);
    const open = press(pane(tasks), 'right');
    expect(outline(open)).toEqual(['RUNNING 2', '#1', '#1.1', '#1.2']);
    expect(open.taskEditor).toBeNull();
    expect(press(open, 'right').taskEditor?.text).toBe('Move it');
  });

  it('draw what runs deep inside an unfolded parent too', () => {
    const tasks = [task(1, 'Move it', { status: 'in_progress', attempted: true, subtasks: [task(1, 'Copy', { id: 'a', status: 'completed', subtasks: [task(1, 'Check', { id: 'deep', status: 'in_progress' })] })] })];
    expect(outline(pane(tasks))).toEqual(['RUNNING 2', '#1', '#1.1.1']);
    expect(outline(press(onRow(pane(tasks), 't1'), 'right'))).toEqual(['RUNNING 2', '#1', '#1.1', '#1.1.1']);
  });

  it('draw what waits on the person and is no task\'s, and answer it with Enter', () => {
    const wait: Escalation = { id: 'm', kind: 'merge-all', reason: 'Two tasks wait to be merged.', options: [{ id: 'merge', label: 'Merge all' }] } as unknown as Escalation;
    const state = pane([task(1, 'One', { status: 'completed' })]);
    const waiting = { ...state, run: { ...state.run, escalations: [wait] } };
    expect(text(waiting)).toMatch(/NEEDS YOU 1\n❯ ◆ +Two tasks wait to be merged/);
    expect(footerHints(waiting)).toContain('enter answer');
    expect(press(waiting, 'enter').overlay).toMatchObject({ kind: 'picker', picker: { action: { kind: 'inbox-answer', escalationId: 'm' } } });
    // No task stands there, so no task's key does anything.
    for (const char of ['c', 's', 'd', 'm', 'f']) expect(effectsOf(waiting, 'char', char)).toEqual([]);
  });
});

describe('the filter', () => {
  it('steps through all, the four groups and back, and the header names it', () => {
    let state = pane();
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) {
      seen.push(lines(state)[0]!.replace(/ +v filter$/, '').split(' · ')[1]!);
      state = press(state, 'char', 'v');
    }
    expect(seen).toEqual(['All', 'Needs you 2', 'Running 1', 'Next 2', 'Done 1', 'All']);
  });

  it('shows only that group, Done open', () => {
    expect(outline(pane(TASKS, { planFilter: 'next' }))).toEqual(['#6', '#2']);
    expect(outline(pane(TASKS, { planFilter: 'done' }))).toEqual(['#1']);
  });

  it('says so where a group is empty', () => {
    expect(text(pane([task(1, 'One', { status: 'in_progress', attempted: true })], { planFilter: 'needs-you' }))).toContain('Nothing needs you.');
  });

  it('leaves f what it was: it starts the task under the cursor', () => {
    expect(effectsOf(onRow(pane(), 't6'), 'char', 'f')).toMatchObject([{ type: 'taskAction', taskId: 't6', action: 'force-start' }]);
  });

  it('says why there is nothing to narrow before a plan has started', () => {
    const state = press(pane([task(1, 'One')]), 'char', 'v');
    expect(state.planFilter).toBeNull();
    expect(render(state).join('\n').replace(/\s+/g, ' ')).toContain('Nothing of this plan has started');
  });
});

describe('the cursor', () => {
  /** No key that acts on a task does anything, and none is marked as chosen. */
  const expectNoTask = (state: TuiState): void => {
    expect(taskAt(state)).toBeUndefined();
    for (const char of ['c', 's', 'f', 'm', 'd', 'r', 'x', 'O']) expect(reduce(state, key('char', char))).toMatchObject({ effects: [], state: { overlay: null } });
    expect(reduce(state, key('enter')).effects).toEqual([]);
    expect(text(state)).not.toContain('❯');
  };

  it('stays on its task as that changes group, so the next key means the same task', () => {
    const moved = status(onRow(pane(), 't6'), 't6', 'in_progress');
    expect(outline(moved)).toEqual(['NEEDS YOU 2', '#3', '#5', 'RUNNING 2', '#4', '#6', 'NEXT 1', '#2', 'DONE 1']);
    expect(taskAt(moved)).toBe('t6');
    expect(effectsOf(moved, 'char', 'c')).toMatchObject([{ action: 'cancel', taskId: 't6' }]);
  });

  it('stays on it when it is done and Done is folded, and leaves it there', () => {
    const over = status(onRow(pane(), 't4'), 't4', 'completed');
    expect(taskAt(over)).toBe('t4');
    expect(outline(over).slice(-2)).toEqual(['DONE 2', '#4']);
    const left = press(over, 'up');
    expect(outline(left).at(-1)).toBe('DONE 2');
    expect(planRows(left)[left.selectedTask]?.kind).toBe('fold');
  });

  it('stays on it when it leaves the filter', () => {
    const over = status(onRow(pane(TASKS, { planFilter: 'running' }), 't4'), 't4', 'completed');
    expect(lines(over)[0]).toContain('Running 0');
    expect(taskAt(over)).toBe('t4');
    expect(effectsOf(over, 'char', 'c')).toMatchObject([{ taskId: 't4' }]);
  });

  it('is on no task when the filter leaves its own out, until it is moved', () => {
    const narrowed = press(onRow(pane(), 't6'), 'char', 'v');
    expect(outline(narrowed)).toEqual(['#3', '#5']);
    expectNoTask(narrowed);
    expect(taskAt(press(narrowed, 'down'))).toBe('t3');
  });

  it('is on no task when one comes into an empty choice', () => {
    const idle = [task(1, 'One', { status: 'completed', attempted: true }), task(2, 'Two')];
    const none = press(press(onRow(pane(idle), 't2'), 'char', 'v'), 'char', 'v');
    expect(text(none)).toContain('Nothing is running.');
    const came = status(none, 't2', 'in_progress');
    expect(outline(came)).toEqual(['#2']);
    expectNoTask(came);
  });

  const family = (over: Partial<TaskView> = {}): TaskView[] => [
    task(1, 'Move it', { status: 'in_progress', attempted: true, subtasks: [task(1, 'Copy', { id: 'a', status: 'in_progress', attempted: true, ...over }), task(2, 'Switch', { id: 'b' })] }),
    task(2, 'Other', { status: 'in_progress', attempted: true }),
  ];
  const ran = (state: TuiState, tasks: TaskView[], escalations: Escalation[] = []): TuiState =>
    reduce(state, { type: 'runMessage', sessionId: 's1', message: { type: 'status_update', tasks: all(tasks).map(({ id, status: to }) => ({ id, status: to, verdict: null, attempted: true })), escalations } } as Action).state;
  const all = (tasks: readonly TaskView[]): TaskView[] => tasks.flatMap((one) => [one, ...all(one.subtasks ?? [])]);

  it('stays on a subtask that would no longer be drawn, and never goes to its parent or the next task', () => {
    const on = onRow(pane(family()), 'a');
    const over = ran(on, family({ status: 'completed' }));
    expect(taskAt(over)).toBe('a');
    expect(outline(over)).toEqual(['RUNNING 2', '#1', '#1.1', '#2']);
    expect(effectsOf(over, 'char', 's')).toMatchObject([{ action: 'skip', taskId: 'a' }]);
    // Left, it goes where it belongs.
    expect(outline(press(over, 'down'))).toEqual(['RUNNING 2', '#1', '#2']);
    expect(taskAt(press(over, 'down'))).toBe('t2');
  });

  it('is on no task once a wait that is no task\'s is answered, or the run is merged', () => {
    const waits = [{ id: 'merge', kind: 'merge-all', reason: '', options: [] }] as unknown as Escalation[];
    const waiting = ran(pane(family()), family(), waits);
    const at = planRows(waiting).findIndex(({ kind }) => kind === 'wait');
    const merged = ran({ ...waiting, selectedTask: at }, family());
    expect(planRows(merged)[merged.selectedTask]?.kind).toBe('task');
    expectNoTask(merged);
    expect(footerHints(merged)).toContain('up/down pick a task');
    expect(taskAt(press(merged, 'down'))).toBe('t1');
    expect(taskAt(press(merged, 'up'))).toBe('t1');
  });

  it('stays on its row when another above it closes for it', () => {
    const tasks = [...family(), task(3, 'Last', { status: 'in_progress', attempted: true, subtasks: [task(1, 'Deep', { id: 'deep' })] })];
    const opened = press(onRow(pane(tasks), 't1'), 'right');
    const next = press(onRow(opened, 't3'), 'right');
    expect(taskAt(next)).toBe('t3');
    expect(outline(next)).toEqual(['RUNNING 4', '#1', '#1.1', '#2', '#3', '#3.1']);
  });

  it('stays on a subtask of one family when another is folded', () => {
    const tasks = [...family(), task(3, 'Last', { status: 'in_progress', attempted: true, subtasks: [task(1, 'Deep', { id: 'deep', status: 'in_progress', attempted: true })] })];
    const opened = press(onRow(pane(tasks), 't1'), 'right');
    const over = ran(onRow(opened, 'deep'), tasks.map((one) => (one.id === 't3' ? { ...one, subtasks: one.subtasks!.map((sub) => ({ ...sub, status: 'completed' })) } : one)));
    expect(taskAt(press(over, 'escape'))).toBe('deep');
  });

  it('is on no task once the wheel has turned past its own', () => {
    const many = pane(Array.from({ length: 60 }, (_, i) => task(i + 1, `Job ${i + 1}`, { status: 'in_progress', attempted: true })), { rows: 20 });
    let turned = onRow(many, 't1');
    for (let i = 0; i < 5; i++) turned = reduce(turned, { type: 'key', key: { name: 'scrolldown', row: 12, col: 5 } }).state;
    expect(turned.planScroll).toBeGreaterThan(0);
    expect(taskAt(turned)).toBeUndefined();
    expect(effectsOf(turned, 'char', 'c')).toEqual([]);
    expect(taskAt(press(turned, 'down'))).not.toBe('t1');
  });

  it('never comes to a task by itself, whatever changes under it', () => {
    let seed = 11;
    const roll = (n: number): number => { seed = (seed * 48271) % 2147483647; return seed % n; };
    const statuses = ['pending', 'in_progress', 'completed', 'failed', 'awaiting_user', 'skipped'];
    const some = (order: number, id: string, deep = 0): TaskView => task(order, id, { id, attempted: true, status: statuses[roll(6)]!, subtasks: deep < 2 ? Array.from({ length: Math.max(0, roll(5) - 2) }, (_, i) => some(i + 1, `${id}.${i}`, deep + 1)) : [] });
    const again = (one: TaskView): TaskView => ({ ...one, status: roll(3) === 0 ? statuses[roll(6)]! : one.status, subtasks: (one.subtasks ?? []).map(again) });
    let lost = 0;
    for (let round = 0; round < 300; round++) {
      let tasks = Array.from({ length: 2 + roll(6) }, (_, i) => some(i + 1, `r${i}`));
      let state: TuiState = { ...pane(tasks), planUsed: true };
      for (let turn = 0; turn < 12; turn++) {
        const was = state.cursorLost ? undefined : planRows(state)[state.selectedTask]?.key;
        const by = roll(8);
        if (by < 3) { state = press(state, by === 0 ? 'up' : 'down'); continue; }
        if (by === 3) state = press(state, 'char', 'v');
        else if (by === 4) state = press(state, 'right');
        else {
          tasks = tasks.map(again);
          const waits = all(tasks).filter((one) => one.status === 'failed' || one.status === 'awaiting_user').map(({ id }) => ({ id: `w${id}`, kind: 'checkpoint', task: { id, ref: '#', title: '' }, reason: '', options: [] }));
          state = ran(state, tasks, [...waits, ...(roll(2) ? [{ id: 'merge', kind: 'merge-all', reason: '', options: [] }] : [])] as unknown as Escalation[]);
        }
        const now = taskAt(state);
        if (now === undefined) lost += 1;
        else expect(now).toBe(was);
        for (const char of ['c', 's', 'f']) for (const effect of effectsOf(state, 'char', char)) if (!state.taskEditor && 'taskId' in effect) expect(effect.taskId).toBe(was);
        if (state.taskEditor) state = press(state, 'escape');
      }
    }
    expect(lost).toBeGreaterThan(100);
  });

  it('comes back to a task that is folded away when its chat closes', () => {
    const viewing = reduce({ ...pane(), focus: 'chat', editor: { ...pane().editor, text: '/open 1', cursor: 7 } }, key('enter')).state;
    expect(viewing.taskView?.taskId).toBe('t1');
    const back = press(viewing, 'escape');
    expect(taskAt(back)).toBe('t1');
  });
});

describe('a subplanner', () => {
  const plans: ChildPlanEntry[] = [
    { sessionId: 'c1', node: 'root/1', parent: 's1', taskId: 't1', title: 'Checkout', depth: 1, state: 'parked' },
    { sessionId: 'c2', node: 'root/1/1', parent: 'c1', taskId: 'x', title: 'Card form', depth: 2, state: 'parked', leftToPerson: ['q'] },
    { sessionId: 'c3', node: 'root/1/1/1', parent: 'c2', taskId: 'y', title: 'Its checks', depth: 3, state: 'working' },
  ];
  const delegation = { tasks: { completed: 2, running: 1, waiting: 0, pending: 1, failed: 1, skipped: 0 } };
  const under = (over: Partial<TuiState> = {}): TuiState =>
    pane([task(1, 'Checkout', { type: 'delegated', status: 'in_progress', attempted: true, delegation } as Partial<TaskView>), task(2, 'Docs')], { childTree: plans, delegationOffered: true, ...over });

  it('is a row with how far it is and who asks inside', () => {
    expect(text(under(), 100)).toMatch(/◆ ▸ #1 ⑂ Checkout +2 of 5 in Card form · 1 failed inside/);
  });

  it('unfolds with →, one level at a time, reading how the plans in it are; Esc folds it', () => {
    const { state, effects } = reduce(under(), key('right'));
    expect(effects).toEqual([{ type: 'readTree', rootId: 's1', from: 1 }]);
    expect(text(state)).toMatch(/▾ #1 ⑂ Checkout[^\n]*\n +◆ ▸ +└ Card form +needs you/);
    expect(text(state)).not.toContain('Its checks');

    const deeper = press(press(state, 'down'), 'right');
    expect(text(deeper)).toMatch(/▾ +└ Card form[^\n]*\n +● +└ Its checks/);
    const folded = press(deeper, 'escape');
    expect(text(folded)).not.toContain('└ Card form');
    expect(taskAt(folded)).toBe('t1');
  });

  it('opens with Enter from its row, at any level', () => {
    expect(press(under(), 'enter').sessionId).toBe('c1');
    const inner = press(press(under(), 'right'), 'down');
    expect(press(inner, 'enter').sessionId).toBe('c2');
    for (const char of ['c', 's', 'd', 'f']) expect(effectsOf(inner, 'char', char)).toEqual([]);
  });

  it('is counted at every level by its own filter', () => {
    const all = pane(under().tasks, { childTree: plans, delegationOffered: true, planFilter: 'subplanners' });
    expect(lines(all)[0]).toContain('Subplanners 3');
    expect(text(all)).toMatch(/Checkout[\s\S]*Card form[\s\S]*Its checks/);
    expect(text(all)).not.toContain('Docs');
    // Its rows stand under the same headings, so what asks is told from what runs.
    expect(outline(all)[0]).toMatch(/^(NEEDS YOU|RUNNING) 1$/);
  });

  it('has another colour for what runs than for what needs the person', () => {
    style.enabled = true;
    try {
      const paint = (title: string) => planLayout(pane(), 60, 80).lines.find((line) => line.includes(title))!.split('m')[0];
      expect(paint('Handle the webhooks')).not.toBe(paint('Delete the old records'));
    } finally { style.enabled = false; }
  });
});

describe('a long plan in a small terminal', () => {
  const many = Array.from({ length: 560 }, (_, i) => task(i + 1, `Move part ${i + 1} of the service over to the new interface and check it`, i < 300 ? { status: 'completed' } : i < 304 ? { status: 'in_progress', attempted: true } : { dependencies: ['t301', 't302', 't303', 't304'] }));

  it.each([80, 140, 40])('takes one line for each task, inside %i columns', (cols) => {
    const state = pane(many, { cols });
    const out = planLayout(state, 60, cols).lines;
    expect(out).toHaveLength(2 + 1 + 4 + 1 + 256 + 1);
    for (const line of out) expect(width(line)).toBeLessThanOrEqual(cols);
  });

  it('walks to the end and back without losing the row', () => {
    let state = pane(many, { rows: 24 });
    for (let i = 0; i < 40; i++) state = press(state, 'pagedown');
    expect(render(state).join('\n')).toMatch(/❯ ▸ DONE 300/);
    state = press(state, 'up');
    expect(taskAt(state)).toBe('t560');
  });
});
