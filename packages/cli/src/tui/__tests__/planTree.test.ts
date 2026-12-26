import { createTask, reduceRun, serializePlan, type ChildPlanEntry, type ChildPlanView, EMPTY_RUN, type Escalation, type SurfacePlan, type TreeOverview, type TreePlanRow } from '@ordewell/core';
import { describe, expect, it } from 'vitest';
import { reduce, initialState, type Action, type Effect } from '../reducer';
import type { TuiState } from '../state';
import { style, width } from '../ansi';
import type { Key } from '../keys';
import { chatLayout, inboxHint, runHints } from '../layout';
import { composerCompletions, listingContext, slashTokens } from '../slash';
import { render } from '../render';
import { messagesOf } from './chat';
import { selectedPlanRow } from '../planView';
import { onRow, taskAt } from './onRow';

style.enabled = false;

const key = (name: Key['name'], char?: string): Action => ({ type: 'key', key: { name, ...(char ? { char } : {}) } });
const step = (state: TuiState, action: Action): TuiState => reduce(state, action).state;
const said = (state: TuiState): string => messagesOf(state).map((m) => m.text).join('\n');
const screen = (state: TuiState): string => render(state, { tip: false }).join('\n');
const typed = (state: TuiState, text: string): TuiState => ({ ...state, focus: 'chat', editor: { ...state.editor, text, cursor: text.length } });
const command = (state: TuiState, text: string) => reduce(typed(state, text), key('enter'));

type Row = { id: string; title: string; delegated?: boolean; status?: string };
function plan(...tasks: Row[]): SurfacePlan {
  return serializePlan({
    tasks: tasks.map((t, i) => createTask({
      id: t.id, order: i + 1, title: t.title, attempted: true, ...(t.delegated ? { type: 'delegated', goal: `Do ${t.title}`, budget: { tokens: 1000 } } : {}), ...(t.status ? { status: t.status } : {}),
    } as Parameters<typeof createTask>[0])),
    generatedAt: '2026-12-25T00:00:00.000Z', status: 'approved', runners: ['claude-code'], lastUpdated: '2026-12-25T00:00:00.000Z',
  } as Parameters<typeof serializePlan>[0]) as SurfacePlan;
}

const parser: ChildPlanEntry = { sessionId: 'c1', node: 'root/1', parent: 'root', taskId: 'd', title: 'Parser', depth: 1, state: 'parked' };
const nested: ChildPlanEntry = { sessionId: 'c2', node: 'root/1/2', parent: 'c1', taskId: 'n', title: 'Nested', depth: 2, state: 'parked', leftToPerson: ['q'] };

const question: Escalation = {
  id: 'below:c2:q:0:abc', kind: 'checkpoint', task: { id: 'q', ref: '1/2:#3', title: 'Pick a table' },
  plan: { sessionId: 'c2', node: '1/2', titles: ['Parser', 'Nested'] },
  reason: 'Checkpoint: Which table? Its subplanner has not answered it.',
  options: [{ id: 'approve', label: 'Approve' }, { id: 'reject', label: 'Reject', note: 'required' }],
};

const view = (child: ChildPlanEntry, shown: SurfacePlan, row?: TreePlanRow): ChildPlanView => ({ child, plan: shown, run: reduceRun(EMPTY_RUN, { type: 'plan_snapshot', plan: shown }), ...(row ? { row } : {}) });
const parserPlan = plan({ id: 'o', title: 'Other' }, { id: 'n', title: 'Nested', delegated: true, status: 'in_progress' });
const nestedPlan = plan({ id: 'x', title: 'Done', status: 'completed' }, { id: 'y', title: 'Going', status: 'in_progress' }, { id: 'q', title: 'Pick a table', status: 'awaiting_user' });

/** A root with one subplanner that has one of its own, and that one's question left to the person. */
function root(over: Partial<TuiState> = {}): TuiState {
  const opened = step(initialState({ sessionId: 'root', goal: 'The goal', rows: 40, cols: 120, focus: 'plan', delegationOffered: true, ...over }), { type: 'planUpdated', sessionId: 'root', plan: plan({ id: 'a', title: 'Plain', status: 'completed' }, { id: 'd', title: 'Parser', delegated: true, status: 'in_progress' }) });
  const waiting = { ...opened, run: { ...opened.run, escalations: [question] } };
  return step(waiting, { type: 'childTree', sessionId: 'root', children: [parser, nested] });
}
const inParser = (): TuiState => step(step(onRow({ ...root(), focus: 'plan' }, 'd'), key('enter')), { type: 'childOpened', sessionId: 'c1', view: view(parser, parserPlan) });
const read = (state: TuiState): TuiState => step(step(state, { type: 'childOpened', sessionId: 'c1', view: view(parser, parserPlan) }), { type: 'childOpened', sessionId: 'c2', view: view(nested, nestedPlan) });

const OPENED: Effect[] = [{ type: 'followChild', rootId: 'root', childId: 'c1' }, { type: 'followChild', rootId: 'root', childId: 'c2' }];

describe('a wait below the root, in Needs you', () => {
  it('is listed once, by its own task and with where it comes from', () => {
    const text = screen(command(root(), '/inbox').state);

    expect(text.match(/Pick a table/g)).toHaveLength(1);
    expect(text).toMatch(/#3 Pick a table +In plan 1\/2 "Nested": Checkpoint: Which table\?/);
  });

  it('is answered where it is listed, by its id', () => {
    const answers = step(command(root(), '/inbox').state, key('enter'));
    expect(screen(answers)).toMatch(/In plan 1\/2 "Nested"/);

    expect(reduce(answers, key('enter')).effects).toMatchObject([{ type: 'answerEscalation', sessionId: 'root', id: 'below:c2:q:0:abc', option: 'approve' }]);
  });

  it('opens in its plan, at its task, and Esc comes back up through the levels, the cursor on the way down', () => {
    const answers = step(command(root(), '/inbox').state, key('enter'));
    expect(screen(answers)).toMatch(/3\. Open in its plan/);

    const { state, effects } = reduce(answers, key('char', '3'));
    expect(state.sessionId).toBe('c2');
    expect(effects).toEqual(OPENED);

    const landed = step(state, { type: 'childOpened', sessionId: 'c1', view: view(parser, parserPlan) });
    const { state: shown, effects: log } = reduce(landed, { type: 'childOpened', sessionId: 'c2', view: view(nested, nestedPlan) });
    expect(shown.taskView?.taskId).toBe('q');
    expect(log).toEqual([{ type: 'openTaskLog', sessionId: 'c2', taskId: 'q', rootId: 'root' }]);

    const onPlan = step(shown, key('escape'));
    expect(taskAt(onPlan)).toBe('q');
    const up = step(onPlan, key('escape'));
    expect(up.sessionId).toBe('c1');
    expect(taskAt(up)).toBe('n');
    const top = step(up, key('escape'));
    expect(top.sessionId).toBe('root');
    expect(taskAt(top)).toBe('d');
  });

  it('asks for the tree when it does not name the plan yet, and says so when it is gone', () => {
    const cold = { ...root(), childTree: [] };
    const { state, effects } = reduce(step(command(cold, '/inbox').state, key('enter')), key('char', '3'));
    expect(state.sessionId).toBe('root');
    expect(effects).toEqual([{ type: 'listChildren', rootId: 'root', open: { plan: 'c2', taskId: 'q' } }]);

    expect(step(state, { type: 'childrenListed', sessionId: 'root', children: [parser, nested], open: { plan: 'c2', taskId: 'q' } }).sessionId).toBe('c2');
    expect(said(step(state, { type: 'childrenListed', sessionId: 'root', children: [], open: { plan: 'c2' } }))).toMatch(/That plan is no longer in this session/);
  });

  it('is reached from inside a subplanner too, and the plan left there is closed first', () => {
    const list = command(inParser(), '/inbox').state;
    expect(list.sessionId).toBe('c1');
    expect(screen(list)).toMatch(/Pick a table/);

    const { state, effects } = reduce(step(list, key('enter')), key('char', '3'));
    expect(state.sessionId).toBe('c2');
    expect(effects).toEqual([{ type: 'closeChild', childId: 'c1' }, ...OPENED]);
  });

  it('a task of the main plan opened from inside a subplanner is shown, not opened out of sight', () => {
    const own: Escalation = { id: 'w', kind: 'checkpoint', task: { id: 'a', ref: '#1', title: 'Plain' }, reason: 'Which?', options: [{ id: 'approve', label: 'Approve' }] };
    const inside = inParser();
    const parent = inside.child!.parent;
    const state = { ...inside, child: { ...inside.child!, parent: { ...parent, run: { ...parent.run, escalations: [own] } } } };

    const { state: opened, effects } = reduce(step(command(state, '/inbox').state, key('enter')), key('char', '2'));
    expect(opened).toMatchObject({ sessionId: 'root', taskView: { taskId: 'a' } });
    expect(effects).toEqual([{ type: 'closeChild', childId: 'c1' }, { type: 'openTaskLog', sessionId: 'root', taskId: 'a' }]);
  });

  it('words typed for the plan left behind come along, and are not sent by one Enter', () => {
    const list = { ...command(inParser(), '/inbox').state };
    const { state } = reduce(step({ ...list, editor: { ...list.editor, text: 'drop the retry', cursor: 14 } }, key('enter')), key('char', '3'));

    expect(state.editor.text).toBe('drop the retry');
    const { state: asked, effects } = reduce(state, key('enter'));
    expect(effects).toEqual([]);
    expect(said(asked)).toMatch(/written to another plan/);
  });

  it('counts what is left to a person, wherever the person is, and not what a subplanner is on', () => {
    expect(inboxHint(inParser())).toBe('1 waiting: /inbox');
    expect(runHints(inParser())).toEqual([]);
    const inNested = read(step(step(inParser(), key('tab')), key('enter')));
    expect(inNested.sessionId).toBe('c2');
    expect(runHints(inNested)[0]).toBe('1 needs you');
  });

  it('says so in place when nothing waits', () => {
    const inside = inParser();
    const parent = inside.child!.parent;
    const quiet = { ...inside, child: { ...inside.child!, parent: { ...parent, run: { ...parent.run, escalations: [] } } } };
    expect(said(command(quiet, '/inbox').state)).toMatch(/Nothing is waiting on you/);
  });
});

const row = (over: Partial<TreePlanRow>): TreePlanRow => ({
  sessionId: 'c1', node: 'root/1', parent: 'root', depth: 1, taskId: 'd', task: '#2', title: 'Parser', goal: 'Do it', state: 'ended', status: 'completed', below: 0,
  tasks: { completed: 8, running: 0, waiting: 0, pending: 0, failed: 0, skipped: 0 }, tokens: { spent: 1_200_000, budget: 4_000_000, left: 2_800_000 }, ...over,
});
const page = (plans: TreePlanRow[], over: Partial<TreeOverview> = {}): TreeOverview => ({ plans, from: 1, total: plans.length, states: { working: 1, parked: 1, ended: 1 }, ...over });

describe('/plans', () => {
  const rows = [
    row({ sessionId: 'c1', state: 'parked', status: 'in_progress', waitsFor: '#3 to end', tasks: { completed: 2, running: 1, waiting: 0, pending: 5, failed: 1, skipped: 0 } }),
    row({ sessionId: 'c2', node: 'root/1/2', parent: 'c1', depth: 2, taskId: 'n', title: 'Nested', state: 'parked', status: 'in_progress', waitsFor: 'an answer or a retry of #3' }),
  ];
  const arrived = (state: TuiState, view: TreeOverview): TuiState => step(state, { type: 'treeRead', sessionId: 'root', view });
  const listed = (over: Partial<TuiState> = {}): TuiState => arrived(command(root(over), '/plans').state, page(rows));

  it('jumps to the plan pane on its subplanners, every level drawn, and reads how they are', () => {
    const { state, effects } = command(root(), '/plans');
    expect(state).toMatchObject({ focus: 'plan', planFilter: 'subplanners', overlay: null });
    expect(effects).toEqual([{ type: 'readTree', rootId: 'root', from: 1 }]);
    expect(screen(state)).toMatch(/Subplanners 2/);
    // Nothing is chosen by the jump itself.
    expect(taskAt(state)).toBeUndefined();
    expect(screen(step(state, key('down')))).toMatch(/❯ ◆ ▾ #2 ⑂ Parser.*in Nested/);
    expect(screen(listed())).toMatch(/└ Nested.*8 of 8 needs you/);
  });

  it.each([[80, 24], [60, 20]])('keeps one line each at %i columns', (cols, rowsHigh) => {
    const lines = render(listed({ cols, rows: rowsHigh }), { tip: false });
    expect(lines.filter((line) => /(⑂ Parser|└ Nested) /.test(line))).toHaveLength(2);
    for (const line of lines) expect(width(line)).toBeLessThanOrEqual(cols);
  });

  it('Enter opens the plan under the cursor, however deep, and Esc comes back up a level at a time', () => {
    const { state, effects } = reduce(step(step(listed(), key('down')), key('down')), key('enter'));
    expect(state.sessionId).toBe('c2');
    expect(effects).toEqual(OPENED);
    const up = step(state, key('escape'));
    expect(up.sessionId).toBe('c1');
    expect(step(up, key('escape'))).toMatchObject({ sessionId: 'root', planFilter: 'subplanners' });
  });

  it('reads on through the pages, and again as the tree moves, only while a subplanner of another is drawn', () => {
    const asked = command(root(), '/plans').state;
    const first = reduce(asked, { type: 'treeRead', sessionId: 'root', view: page(rows, { total: 64, next: 31 }) });
    expect(first.effects).toEqual([{ type: 'readTree', rootId: 'root', from: 31 }]);

    const moved: Action = { type: 'childTree', sessionId: 'root', children: [parser, nested] };
    expect(reduce(first.state, moved).effects).toEqual([{ type: 'readTree', rootId: 'root', from: 1 }]);
    expect(reduce(step(first.state, key('char', 'v')), moved).effects).toEqual([]);
  });

  it('comes back to the row it was opened from, not to the task above it', () => {
    const inside = read(reduce(step(step(listed(), key('down')), key('down')), key('enter')).state);
    const up = step(step(inside, key('escape')), key('escape'));
    expect(up.sessionId).toBe('root');
    expect(selectedPlanRow(up)?.key).toBe('plan:c2');
  });

  it('is of the plan on screen, below the root as well', () => {
    const { state } = command(inParser(), '/plans');
    expect(state).toMatchObject({ sessionId: 'c1', planFilter: 'subplanners' });
    expect(taskAt(step(state, key('down')))).toBe('n');
  });

  it('says in plain words when there is none', () => {
    const none = command(step(initialState({ sessionId: 'root' }), { type: 'planUpdated', sessionId: 'root', plan: plan({ id: 'a', title: 'Plain' }) }), '/plans').state;
    expect(none.planFilter).toBeNull();
    expect(said(none)).toMatch(/No subplanner has started/);
  });

  it('is offered only where there are delegated tasks', () => {
    const offered = (state: TuiState) => composerCompletions(slashTokens('/pl')[0]!, null, listingContext(state));
    expect(offered(root())).toContain('plans');
    expect(offered(inParser())).toContain('plans');
    expect(offered(step(initialState({ sessionId: 'root' }), { type: 'planUpdated', sessionId: 'root', plan: plan({ id: 'a', title: 'Plain' }) }))).not.toContain('plans');
  });

  it('strips what a title carries', () => {
    const opened = step(listed(), { type: 'childTree', sessionId: 'root', children: [parser, { ...nested, title: 'Bad\u001b[2J\ntitle' }] });
    expect(screen(opened)).not.toContain('\u001b[2J');
    expect(screen(opened)).toMatch(/└ Bad title/);
  });
});

describe('a delegated task inside a child plan', () => {
  it('says how its own plan is doing and what waits there, as one of the main plan does', () => {
    const inside = step({ ...inParser(), focus: 'plan' }, { type: 'runMessage', sessionId: 'c1', message: { type: 'status_update', tasks: [{ id: 'n', status: 'in_progress', verdict: null, attempted: true, delegation: { tasks: { completed: 1, running: 1, waiting: 1, pending: 1, failed: 0, skipped: 0 } } }] } } as Action);
    expect(screen(inside)).toMatch(/#2 ⑂ Nested.*1 of 4 a question/);
  });

  it('opens with what runs at the top of a long plan, what follows it in view', () => {
    const tasks = Array.from({ length: 200 }, (_, i): Row => ({ id: `t${i + 1}`, title: `Step ${i + 1}`, status: i < 149 ? 'completed' : i < 152 ? 'in_progress' : 'pending' }));
    const opened = step(step(onRow({ ...root(), focus: 'plan' }, 'd'), key('enter')), { type: 'childOpened', sessionId: 'c1', view: view(parser, plan(...tasks)) });
    expect(screen(opened)).toMatch(/Step 150[\s\S]*Step 151[\s\S]*Step 152[\s\S]*Step 153/);
  });
});

describe('the cursor in a child plan', () => {
  const tasks = plan({ id: 'x', title: 'One', status: 'in_progress' }, { id: 'y', title: 'Two', status: 'failed' }, { id: 'z', title: 'Three', status: 'in_progress' });
  const onZ = (): TuiState => onRow({ ...step(inParser(), { type: 'childOpened', sessionId: 'c1', view: view(parser, tasks) }), focus: 'plan' }, 'z');

  it('stays on its task when the plan is read again with something new left to the person', () => {
    expect(taskAt(step(onZ(), { type: 'childOpened', sessionId: 'c1', view: view({ ...parser, leftToPerson: ['z'] }, tasks) }))).toBe('z');
    expect(taskAt(step(onZ(), { type: 'childOpened', sessionId: 'c1', view: view({ ...parser, leftToPerson: ['y'] }, tasks) }))).toBe('z');
  });

  it('stays on it when the plan turns out to have ended', () => {
    const ended = step(onZ(), { type: 'childFailed', sessionId: 'c1', code: 'child_view_only', message: 'It has ended.' } as Action);
    expect(ended.child?.entry.state).toBe('ended');
    expect(taskAt(ended)).toBe('z');
  });
});

describe('what a subplanner on screen waits for', () => {
  it('is read again when the tree says that plan moved, and only then', () => {
    const state = step(inParser(), { type: 'planRow', sessionId: 'c1', row: row({ state: 'parked', status: 'in_progress' }) });
    const moved = reduce(state, { type: 'childTree', sessionId: 'root', children: [{ ...parser, state: 'working' }, nested] });
    expect(moved.effects).toEqual([{ type: 'readPlanRow', rootId: 'root', childId: 'c1', node: 'root/1' }]);
    expect(reduce(state, { type: 'childTree', sessionId: 'root', children: [parser, nested] }).effects).toEqual([]);

    const fresh = step(state, { type: 'planRow', sessionId: 'c1', row: row({ state: 'parked', status: 'in_progress', waitsFor: '#2 to end' }) });
    expect(chatLayout(fresh, 30, 100).header[1]).toContain('waits for #2 to end');
  });

  it('says there are none before a session is open, rather than reading for ever', () => {
    const { state, effects } = command({ ...root(), sessionId: null }, '/plans');
    expect(state.overlay).toBeNull();
    expect(effects).toEqual([]);
    expect(screen(state)).toContain('No subplanner has started');
  });

  it('says when a question in it is left to the person', () => {
    const inNested = read(step(step(inParser(), key('tab')), key('enter')));
    const shown = step(inNested, { type: 'planRow', sessionId: 'c2', row: row({ sessionId: 'c2', state: 'parked', status: 'in_progress', waitsFor: 'an answer or a retry of #3' }) });
    expect(chatLayout(shown, 30, 100).header[1]).toContain('waits for you: #3');
  });
});
