import { createTask, reduceRun, serializePlan, type ChildPlanEntry, type ChildPlanView, type TreePlanRow, EMPTY_RUN, type SurfacePlan } from '@ordewell/core';
import { describe, expect, it } from 'vitest';
import { reduce, initialState, type Action, type Effect, type RunMessage } from '../reducer';
import type { TuiState } from '../state';
import { onRow, taskAt } from './onRow';
import { stripAnsi, style } from '../ansi';
import type { Key } from '../keys';
import { chatLayout, composerView, footerHints, helpLayout, planLayout } from '../layout';
import { render } from '../render';
import { messagesOf } from './chat';


style.enabled = false;

const key = (name: Key['name'], char?: string): Action => ({ type: 'key', key: { name, ...(char ? { char } : {}) } });

function plan(...tasks: Array<{ id: string; title: string; delegated?: boolean; status?: string; checkpoint?: string; attempted?: boolean; awaitingReason?: string }>): SurfacePlan {
  return serializePlan({
    tasks: tasks.map((t, i) => ({
      ...createTask({
        id: t.id, order: i + 1, title: t.title, ...(t.delegated ? { type: 'delegated', goal: `Do ${t.title}`, budget: { tokens: 1000 } } : {}),
        ...(t.status ? { status: t.status } : {}), ...(t.checkpoint ? { checkpoint: t.checkpoint } : {}), ...(t.attempted ? { attempted: true } : {}),
      } as Parameters<typeof createTask>[0]),
      ...(t.awaitingReason ? { awaitingReason: t.awaitingReason } : {}),
    })),
    generatedAt: new Date().toISOString(), status: 'approved', runners: ['claude-code'], lastUpdated: new Date().toISOString(),
  } as Parameters<typeof serializePlan>[0]) as SurfacePlan;
}

const entry = (over: Partial<ChildPlanEntry> & { sessionId: string }): ChildPlanEntry => ({
  node: 'root/1', parent: 'root', taskId: 'd', title: 'Delegated', depth: 1, state: 'working', ...over,
});

/** The daemon's read of a child: its `run` is the plan and nothing the stream said (`ChildDirectory.view`). */
const view = (child: ChildPlanEntry, over: Partial<ChildPlanView> = {}): ChildPlanView => ({
  child, plan: null, ...over, run: over.plan ? reduceRun(EMPTY_RUN, { type: 'plan_snapshot', plan: over.plan }) : EMPTY_RUN,
});

function step(state: TuiState, action: Action): TuiState {
  return reduce(state, action).state;
}

function effectsOf(state: TuiState, action: Action): Effect[] {
  return reduce(state, action).effects;
}

const atRoot = (over: Partial<TuiState> = {}): TuiState =>
  step(initialState({ sessionId: 'root', goal: 'The goal', rows: 40, cols: 100, focus: 'plan', delegationOffered: true, ...over }), { type: 'planUpdated', sessionId: 'root', plan: plan({ id: 'd', title: 'Delegated', delegated: true }, { id: 'a', title: 'Plain' }) });

const tree = (state: TuiState, ...children: ChildPlanEntry[]): TuiState => step(state, { type: 'childTree', sessionId: 'root', children });

const inChild = (...more: ChildPlanEntry[]): TuiState => {
  const child = entry({ sessionId: 'c1' });
  const opened = step(tree(atRoot(), child, ...more), key('enter'));
  const read = step(opened, { type: 'childOpened', sessionId: 'c1', view: view(child, { goal: 'Do Delegated', plan: plan({ id: 'n', title: 'Nested', delegated: true, status: 'in_progress' }, { id: 'r', title: 'Runner task', status: 'running', attempted: true }) }) });
  // On the first row, where the tests walk down from: a plan opens on what runs.
  return { ...read, selectedTask: 0 };
};

describe('a task opened in a child plan', () => {
  it.each(['n', 'r'])('says only how to close it, since nothing below the root is edited here: %s', (id) => {
    const at = { ...inChild(), focus: 'plan' as const };
    const opened = step({ ...at, selectedTask: at.tasks.findIndex((task) => task.id === id) }, key('right'));
    const text = planLayout(opened, 40, 100).lines.join('\n');
    expect(text).toContain('esc collapse');
    expect(text).not.toMatch(/enter save|R runner|f start|d remove/);
  });
});

describe('opening a child plan', () => {
  it('Enter on a delegated task opens its subplanner, following the child under its root', () => {
    const state = tree(atRoot(), entry({ sessionId: 'c1' }));

    const { state: opened, effects } = reduce(state, key('enter'));

    expect(opened.sessionId).toBe('c1');
    expect(opened.focus).toBe('chat');
    expect(opened.taskView).toBeNull();
    expect(effects).toEqual([{ type: 'followChild', rootId: 'root', childId: 'c1' }]);
  });

  // ADR-0017 R1: the child's read carries what its running turn has shown so far.
  it('draws what the child\'s running turn has shown so far, its turn left open', () => {
    const child = entry({ sessionId: 'c1' });
    const opened = step(tree(atRoot(), child), key('enter'));
    const plannerTurn = {
      turnId: 'ct', frames: [
        { type: 'planner_turn_started' as const, turnId: 'ct', prompt: 'split it', startedAt: '2026-12-14T10:00:00.000Z' },
        { type: 'research_step' as const, tool: 'grep', args: 'parse', toolCallId: 'k1', turnId: 'ct' },
        { type: 'planner_text_delta' as const, turnId: 'ct', segmentId: 's1', text: 'Splitting the parser.' },
      ],
    };

    const state = step(opened, { type: 'childOpened', sessionId: 'c1', view: view(child, { plannerTurnId: 'ct', plannerTurn }) });

    expect(state.conversation.blocks.flatMap((b) => (b.type === 'tool' ? [b.toolCallId] : b.type === 'message' ? [b.text] : []))).toEqual(['split it', 'k1', 'Splitting the parser.']);
    expect(state.turnGate.open).toBe('ct');
    expect(state.planner).toBe('joined');
  });

  it('draws the child\'s transcript only to where its running turn started, the rest where the turn showed it', () => {
    const child = entry({ sessionId: 'c1' });
    const opened = step(tree(atRoot(), child), key('enter'));
    const before = { role: 'assistant' as const, content: 'Earlier.', timestamp: '2026-12-14T09:00:00.000Z' };
    const updated = { role: 'assistant' as const, content: 'Tasks updated:\n- removed #2', timestamp: '2026-12-14T10:00:02.000Z' };
    const plannerTurn = {
      turnId: 'ct', transcriptFrom: 1, frames: [
        { type: 'planner_turn_started' as const, turnId: 'ct', prompt: 'split it', startedAt: '2026-12-14T10:00:00.000Z' },
        { type: 'research_step' as const, tool: 'grep', args: 'parse', toolCallId: 'k1', turnId: 'ct' },
        { type: 'planner_message' as const, content: updated.content, timestamp: updated.timestamp, turnId: 'ct' },
        { type: 'transcript_written' as const, entries: [{ role: 'user' as const, content: 'split it', timestamp: '2026-12-14T10:00:00.000Z' }, updated] },
      ],
    };
    const plan = { tasks: [], conversationHistory: [before, { role: 'user' as const, content: 'split it', timestamp: '2026-12-14T10:00:00.000Z' }, updated] };

    const state = step(opened, { type: 'childOpened', sessionId: 'c1', view: view(child, { plan: plan as never, plannerTurnId: 'ct', plannerTurn }) });

    expect(state.conversation.blocks.flatMap((b) => (b.type === 'tool' ? [b.toolCallId] : b.type === 'message' ? [b.text] : []))).toEqual(['Earlier.', 'split it', 'k1', 'Tasks updated:\n- removed #2']);
  });

  it('Esc goes back to the plan it came from, the cursor where it was, and closes the socket', () => {
    const state = tree(atRoot(), entry({ sessionId: 'c1' }));
    const opened = step(state, key('enter'));

    const { state: back, effects } = reduce(opened, key('escape'));

    expect(back.sessionId).toBe('root');
    expect(back.child).toBeNull();
    expect(back.selectedTask).toBe(0);
    expect(back.focus).toBe('plan');
    expect(effects).toEqual([{ type: 'closeChild', childId: 'c1' }]);
  });

  it('nested Enter goes one deeper and Esc comes back one plan at a time', () => {
    const grandchild = entry({ sessionId: 'c2', parent: 'c1', taskId: 'n', title: 'Nested', depth: 2 });
    const middle = step(inChild(grandchild), key('tab'));
    expect(middle.focus).toBe('plan');

    const { state: deep, effects } = reduce(middle, key('enter'));
    expect(deep.sessionId).toBe('c2');
    expect(effects).toEqual([{ type: 'followChild', rootId: 'root', childId: 'c2' }]);

    const up = step(deep, key('escape'));
    expect(up.sessionId).toBe('c1');
    expect(up.tasks.map((t) => t.id)).toEqual(['n', 'r']);

    expect(step(step(up, key('tab')), key('escape')).sessionId).toBe('root');
  });

  it('a task can hold two children after a fresh retry: the live one opens, keyed on its own id', () => {
    const state = tree(atRoot(), entry({ sessionId: 'old', state: 'ended' }), entry({ sessionId: 'new', state: 'parked' }));

    expect(step(state, key('enter')).sessionId).toBe('new');
  });

  it('with every attempt ended, the latest one opens', () => {
    const state = tree(atRoot(), entry({ sessionId: 'first', state: 'ended' }), entry({ sessionId: 'second', state: 'ended' }));

    expect(step(state, key('enter')).sessionId).toBe('second');
  });

  it('a delegated task the tree does not know yet is asked after, not guessed at', () => {
    const { state, effects } = reduce(atRoot(), key('enter'));

    expect(state.sessionId).toBe('root');
    expect(effects).toEqual([{ type: 'listChildren', rootId: 'root', open: { parent: 'root', taskId: 'd' } }]);
  });

  it('the answer opens the child, or says the task has not started', () => {
    const asked = { type: 'childrenListed', sessionId: 'root', open: { parent: 'root', taskId: 'd' } } as const;

    expect(step(atRoot(), { ...asked, children: [entry({ sessionId: 'c1' })] }).sessionId).toBe('c1');

    const empty = step(atRoot(), { ...asked, children: [] });
    expect(empty.sessionId).toBe('root');
    expect(messagesOf(empty).map((m) => m.text).join('\n')).toMatch(/hasn.t started/);
  });

  it('a task that is not delegated keeps its Enter', () => {
    const state = step(tree(atRoot(), entry({ sessionId: 'c1' })), key('down'));

    expect(effectsOf(state, key('enter'))).toEqual([]);
    expect(step(state, key('enter')).sessionId).toBe('root');
  });
});

/** The viewed child, with a question on it: `status_update` is what carries one, a read does not (ChildDirectory.view). */
const statuses = (sessionId: string, ...tasks: Array<{ id: string; status: 'pending' | 'running' | 'failed' | 'awaiting_user'; continuable?: boolean; awaitingReason?: 'checkpoint'; checkpoint?: string; atLimit?: true }>): Action =>
  ({ type: 'runMessage', message: { type: 'status_update', tasks: tasks.map((task) => ({ verdict: null, attempted: true, ...task })) }, sessionId }) as Action;

const asked = (state: TuiState, sessionId: string, taskId: string, checkpoint: string): TuiState =>
  step(state, statuses(sessionId, { id: taskId, status: 'awaiting_user', awaitingReason: 'checkpoint', checkpoint }));

const typed = (state: TuiState, text: string): TuiState => ({ ...state, editor: { ...state.editor, text, cursor: text.length } });

const said = (state: TuiState): string => messagesOf(state).map((m) => m.text).join('\n');

describe('speaking to the viewed subplanner', () => {
  it('a message goes to the child\'s own route, and shows as said', () => {
    const { state, effects } = reduce(typed(inChild(), 'how far along?'), key('enter'));

    expect(effects).toEqual([{ type: 'messageChild', rootId: 'root', childId: 'c1', text: 'how far along?' }]);
    expect(said(state)).toContain('how far along?');
    expect(state.editor.text).toBe('');
  });

  it('a nested child is reached through the root it hangs from', () => {
    const grandchild = entry({ sessionId: 'c2', parent: 'c1', taskId: 'n', depth: 2 });
    const deep = step(step(inChild(grandchild), key('tab')), key('enter'));

    expect(effectsOf(typed(deep, 'hello'), key('enter'))).toEqual([{ type: 'messageChild', rootId: 'root', childId: 'c2', text: 'hello' }]);
  });

  it('a busy subplanner says it read nothing yet, a woken one says nothing', () => {
    const state = inChild();

    expect(said(step(state, { type: 'childMessaged', sessionId: 'c1', status: 'queued' }))).toMatch(/busy/);
    expect(said(step(state, { type: 'childMessaged', sessionId: 'c1', status: 'woken' }))).toBe(said(state));
  });
});

// A subplanner's turn has no stop here, so what is typed while it answers is
// held on screen and goes when the turn ends, as the planner chat's queue does.
describe('words held while the subplanner answers', () => {
  const turn = (type: 'planner_turn_started' | 'planner_turn_ended'): Action => ({
    type: 'sessionMessage', sessionId: 'c1',
    message: type === 'planner_turn_started' ? { type, turnId: 't1' } : { type, turnId: 't1', outcome: 'message' },
  });
  const answering = (): TuiState => step(inChild(), turn('planner_turn_started'));
  const held = (state: TuiState, ...texts: string[]): TuiState => texts.reduce((s, text) => step(typed(s, text), key('enter')), state);

  it('enter holds the message, the screen shows it, and the turn\'s end sends it', () => {
    const { state, effects } = reduce(typed(answering(), 'also check the docs'), key('enter'));

    expect(effects).toEqual([]);
    expect(state.queuedPrompts).toEqual([{ text: 'also check the docs' }]);
    expect(said(state)).not.toContain('also check the docs');
    expect(state.editor.text).toBe('');
    expect(screen(state)).toMatch(/also check the docs · queued/);

    const ended = reduce(state, turn('planner_turn_ended'));
    expect(ended.effects).toEqual([{ type: 'messageChild', rootId: 'root', childId: 'c1', text: 'also check the docs' }]);
    expect(ended.state.queuedPrompts).toEqual([]);
  });

  it('the turn\'s end sends two held messages as one, glued in the order typed', () => {
    const ended = reduce(held(answering(), 'first', 'second'), turn('planner_turn_ended'));

    expect(ended.effects).toEqual([{ type: 'messageChild', rootId: 'root', childId: 'c1', text: 'first\nsecond' }]);
    expect(ended.state.queuedPrompts).toEqual([]);
    expect(said(ended.state)).toContain('first\nsecond');
  });

  it('esc takes back the newest held message, then the draft, then goes back up', () => {
    const two = held(answering(), 'first', 'second');

    const taken = step(two, key('escape'));
    expect(taken.sessionId).toBe('c1');
    expect(taken.queuedPrompts).toEqual([{ text: 'first' }]);
    expect(taken.editor.text).toBe('second');

    // The composer holds words now, so the next one taken back is dropped rather than heaped on them.
    const dropped = step(taken, key('escape'));
    expect(dropped.queuedPrompts).toEqual([]);
    expect(dropped.editor.text).toBe('second');

    const cleared = step(dropped, key('escape'));
    expect(cleared.sessionId).toBe('c1');
    expect(cleared.editor.text).toBe('');

    expect(step(cleared, key('escape')).sessionId).toBe('root');
  });

  it('ctrl-c brings every held message into the composer before it clears it and goes back up', () => {
    const out = step(held(answering(), 'first', 'second'), key('ctrl-c'));
    expect(out.sessionId).toBe('c1');
    expect(out.queuedPrompts).toEqual([]);
    expect(out.editor.text).toBe('first\nsecond');

    const cleared = step(out, key('ctrl-c'));
    expect(cleared.sessionId).toBe('c1');
    expect(cleared.editor.text).toBe('');

    expect(step(cleared, key('ctrl-c')).sessionId).toBe('root');
  });

  it('names taking back and sending all in the footer while a message is held, as the planner chat does', () => {
    const hints = footerHints(held(answering(), 'also check the docs'));

    expect(hints.join(' · ')).toContain('esc takes back the newest · ctrl-s sends all now');
    expect(hints).not.toContain('esc back');
  });

  it('ctrl-s sends everything held at once, in the order typed, the composer last', () => {
    const { state, effects } = reduce(typed(held(answering(), 'first', 'second'), 'third'), key('ctrl-s'));

    expect(effects).toEqual([{ type: 'messageChild', rootId: 'root', childId: 'c1', text: 'first\nsecond\nthird' }]);
    expect(state.queuedPrompts).toEqual([]);
    expect(state.editor.text).toBe('');
    expect(said(state)).toContain('first\nsecond\nthird');
  });

  it('ctrl-s sends the composer at once while the turn runs, rather than holding it', () => {
    expect(effectsOf(typed(answering(), 'now please'), key('ctrl-s'))).toEqual([{ type: 'messageChild', rootId: 'root', childId: 'c1', text: 'now please' }]);
  });

  it('enter sends at once when no turn runs', () => {
    expect(effectsOf(typed(inChild(), 'hello'), key('enter'))).toEqual([{ type: 'messageChild', rootId: 'root', childId: 'c1', text: 'hello' }]);
  });
});

describe('a child\'s task view', () => {
  const inTask = (): TuiState => step(step(step(inChild(), key('tab')), key('down')), key('enter'));

  it('reads the task\'s log on the child\'s routes', () => {
    expect(effectsOf(step(step(inChild(), key('tab')), key('down')), key('enter'))).toEqual([
      { type: 'openTaskLog', sessionId: 'c1', taskId: 'r', rootId: 'root' },
    ]);
  });

  it('a message goes to the child\'s runner, not a root route', () => {
    expect(effectsOf(typed(inTask(), 'use the old table'), key('enter'))).toEqual([
      { type: 'messageChildTask', rootId: 'root', childId: 'c1', taskId: 'r', text: 'use the old table' },
    ]);
  });

  it('a force key has no child route and says so', () => {
    const { state, effects } = reduce(inTask(), key('ctrl-s'));

    expect(effects).toEqual([]);
    expect(state.taskView?.notice).toMatch(/no route/);
  });
});

describe('no root route takes a child\'s id', () => {
  it('nothing a key can press sends the child\'s id to a session-level effect', () => {
    const child = inChild();
    const keys: Action[] = [
      ...(['ctrl-s', 'ctrl-x', 'ctrl-r', 'ctrl-t', 'ctrl-e', 'ctrl-p', 'ctrl-n', 'delete', 'backspace'] as const).map((name) => key(name)),
      ...'axdprkecmuoSi'.split('').map((char) => key('char', char)),
    ];
    const allowed = new Set(['messageChild', 'messageChildTask', 'answerChildCheckpoint', 'openTaskLog', 'loadTaskAttempt', 'readChild', 'followChild', 'closeChild', 'listChildren', 'stopExecution']);

    for (const state of [child, step(child, key('tab')), step(step(child, key('tab')), key('down'))]) {
      for (const action of keys) {
        for (const effect of effectsOf(state, action)) {
          if ('sessionId' in effect && effect.sessionId === 'c1') expect(allowed, `${JSON.stringify(action)} → ${effect.type}`).toContain(effect.type);
        }
      }
    }
  });

  it('a session-wide command is refused with the way to run it', () => {
    const { state, effects } = reduce(typed(inChild(), '/new'), key('enter'));

    expect(effects).toEqual([]);
    expect(said(state)).toMatch(/\/new acts on a whole session/);
  });

  it('a plan edit is refused: the subplanner owns it', () => {
    const { state, effects } = reduce(step(inChild(), key('tab')), key('char', 'x'));

    expect(effects).toEqual([]);
    expect(said(state)).toMatch(/subplanner owns its plan/);
  });
});

describe('stopping from below the root', () => {
  const bySlash = (state: TuiState): { state: TuiState; effects: Effect[] } => reduce(typed(state, '/stop'), key('enter'));
  const byKey = (state: TuiState): { state: TuiState; effects: Effect[] } => reduce({ ...state, focus: 'plan' }, key('char', 'S'));
  const deeper = (): TuiState => {
    const at = { ...inChild(entry({ sessionId: 'c2', parent: 'c1', taskId: 'n', title: 'Nested', depth: 2 })), focus: 'plan' as const };
    return step({ ...at, selectedTask: at.tasks.findIndex((task) => task.id === 'n') }, key('enter'));
  };

  it.each([['/stop', bySlash], ['S', byKey]])('%s asks what to stop, naming this plan, and stops nothing yet', (_name, stop) => {
    const { state, effects } = stop(inChild());

    expect(effects).toEqual([]);
    const text = render(state).join('\n');
    expect(text).toMatch(/❯ 1\. Keep it running/);
    expect(text).toMatch(/2\. Stop this plan only: "Delegated"/);
    expect(text).toMatch(/3\. Stop the whole run/);
    expect(text).toMatch(/not only "Delegated"/);
  });

  it.each([['/stop', bySlash], ['S', byKey]])('%s then Enter keeps the run: the answer it starts on stops nothing', (_name, stop) => {
    const { state, effects } = reduce(stop(inChild()).state, key('enter'));

    expect(effects).toEqual([]);
    expect(state.overlay).toBeNull();
    expect(state.sessionId).toBe('c1');
  });

  it('Esc keeps the run', () => {
    expect(reduce(byKey(inChild()).state, key('escape'))).toMatchObject({ effects: [], state: { overlay: null, sessionId: 'c1' } });
  });

  it.each([['one level down', inChild], ['two levels down', deeper]])('the whole run stops the root\'s run and leaves the person where they are: %s', (_name, at) => {
    const asked = byKey(at());
    const { state, effects } = reduce(asked.state, key('char', '3'));

    expect(effects).toEqual([{ type: 'stopExecution', sessionId: 'root' }]);
    expect(state.overlay).toBeNull();
    expect(state.sessionId).toBe(asked.state.sessionId);
  });

  it('this plan only stops its delegated task on the root, which holds it', () => {
    const { state, effects } = reduce(byKey(inChild()).state, key('char', '2'));

    expect(effects).toEqual([{ type: 'stopTaskBelow', rootId: 'root', planId: 'root', taskId: 'd', viewedId: 'c1', done: 'Stopped plan 1 "Delegated".' }]);
    expect(state).toMatchObject({ overlay: null, sessionId: 'c1' });
  });

  it('this plan only, two levels down, stops its delegated task in the plan above it', () => {
    const at = { ...inChild(
      entry({ sessionId: 'c2', node: 'root/1/1', parent: 'c1', taskId: 'n', title: 'Nested', depth: 2 }),
      entry({ sessionId: 'c3', parent: 'c2', taskId: 'x', depth: 3 }), entry({ sessionId: 'c4', parent: 'c3', taskId: 'y', depth: 4 }),
      entry({ sessionId: 'gone', parent: 'c2', taskId: 'z', depth: 3, state: 'ended' }),
    ), focus: 'plan' as const };
    const deep = step({ ...at, selectedTask: at.tasks.findIndex((task) => task.id === 'n') }, key('enter'));

    const asked = byKey(deep).state;
    expect(render(asked).join(' ')).toMatch(/the 2 plans below it/);
    expect(reduce(asked, key('char', '2')).effects).toEqual([
      { type: 'stopTaskBelow', rootId: 'root', planId: 'c1', taskId: 'n', viewedId: 'c2', done: 'Stopped plan 1/1 "Nested" and the 2 plans below it.' },
    ]);
  });

  it('an ended plan has nothing of its own left to stop', () => {
    const ended = step(tree(atRoot(), entry({ sessionId: 'c1', state: 'ended' })), key('enter'));
    const { state } = byKey(ended);

    expect(render(state).join('\n')).not.toMatch(/this plan only/i);
    expect(reduce(state, key('char', '2')).effects).toEqual([{ type: 'stopExecution', sessionId: 'root' }]);
  });

  const approval: Action = { type: 'sessionMessage', sessionId: 'root', message: { type: 'approval_request', id: 'A1', kind: 'shell_command', subject: 'rm -rf build', scope: 'rm -rf build' } };

  it('stays open when the planner asks for an approval: the Enter that keeps the run approves nothing, and the request comes next', () => {
    const during = step(byKey(inChild()).state, approval);
    expect(render(during).join('\n')).toMatch(/Stop this plan, or the whole run\?/);

    const { state, effects } = reduce(during, key('enter'));
    expect(effects).toEqual([]);
    expect(render(state).join('\n')).toContain('rm -rf build');
  });

  it('a wanted stop still goes when a request came meanwhile', () => {
    const { state, effects } = reduce(step(byKey(inChild()).state, approval), key('char', '3'));

    expect(effects).toEqual([{ type: 'stopExecution', sessionId: 'root' }]);
    expect(render(state).join('\n')).toContain('rm -rf build');
  });

  const blocked: Action = { type: 'isolationBlocked', sessionId: 'root', message: 'dirty tree', repos: [] };

  it.each([['the approval first', [approval, blocked]], ['the approval last', [blocked, approval]]])('shows everything that came up meanwhile, one after the other: %s', (_order, arrivals) => {
    const during = (arrivals as Action[]).reduce(step, byKey(inChild()).state);

    const first = step(during, key('enter'));
    expect(first.overlay?.kind).toBe('picker');
    const second = step(first, key('escape'));
    expect(second.overlay?.kind).toBe('approval');
    expect(second.pendingApprovals).toEqual([]);
  });

  it('asks nothing about starting a run that was just stopped', () => {
    const { state, effects } = reduce(step(byKey(inChild()).state, blocked), key('char', '3'));

    expect(effects).toEqual([{ type: 'stopExecution', sessionId: 'root' }]);
    expect(state.overlay).toBeNull();
  });

  it('stays open when a run asks about uncommitted changes, which is asked next', () => {
    const during = step(byKey(inChild()).state, { type: 'isolationBlocked', sessionId: 'root', message: 'dirty tree', repos: [] } as Action);
    const { state, effects } = reduce(during, key('enter'));

    expect(effects).toEqual([]);
    expect(state.overlay?.kind).toBe('picker');
  });

  it.each([[12, 40], [10, 30]])('shows every answer on a small terminal, whatever the plan is called: %i rows, %i columns', (rows, cols) => {
    const named = inChild();
    const long = { ...named, rows, cols, child: { ...named.child!, entry: { ...named.child!.entry, title: `\u001b[2JA\nvery ${'long '.repeat(60)}title` } } };
    const shown = render(byKey(long).state).join('\n');

    expect(shown).toContain('1. Keep it running');
    expect(shown).toMatch(/2\. Stop this plan only/);
    expect(shown).toContain('3. Stop the whole run');
    expect(shown).not.toContain('\u001b[2J');
  });

  it('goes with the session it was asked in', () => {
    const { state } = reduce(byKey(inChild()).state, { type: 'sessionLoaded', sessionId: 'other', goal: 'Another' } as Action);

    expect(state.overlay).toBeNull();
  });

  it('a plan that goes from under the person leaves no key that stops the run', () => {
    const gone = step({ ...inChild(), focus: 'plan' }, { type: 'childFailed', sessionId: 'c1', code: 'child_not_found', message: 'Not held.' });

    expect(gone.sessionId).toBe('root');
    expect(effectsOf(gone, key('char', 'S'))).toEqual([]);
  });

  it('words written to a plan that goes are not sent to the plan above by the Enter meant for it', () => {
    const gone = step({ ...typed(inChild(), 'drop the retry'), focus: 'chat' }, { type: 'childFailed', sessionId: 'c1', code: 'child_not_found', message: 'Not held.' });

    const { state, effects } = reduce(gone, key('enter'));
    expect(effects).toEqual([]);
    expect(state.editor.text).toBe('drop the retry');
    expect(said(state)).toMatch(/Enter again sends/);
    expect(effectsOf(state, key('enter'))).toMatchObject([{ type: 'sendMessage', sessionId: 'root', message: 'drop the retry' }]);
  });

  it('/stop leaves the composer as the root\'s does', () => {
    expect(bySlash(inChild()).state.editor.text).toBe('');
  });

  it('at the root the key still stops the run at once', () => {
    expect(byKey(atRoot()).effects).toEqual([{ type: 'stopExecution', sessionId: 'root' }]);
  });
});

describe('stopping one task of a child plan', () => {
  const on = (state: TuiState, id: string): TuiState => ({ ...state, focus: 'plan', selectedTask: state.tasks.findIndex((task) => task.id === id) });
  const running = (...more: ChildPlanEntry[]): TuiState => {
    const child = entry({ sessionId: 'c1' });
    return step(step(tree(atRoot(), child, ...more), key('enter')), { type: 'childOpened', sessionId: 'c1', view: view(child, { plan: plan(
      { id: 'n', title: 'Nested', delegated: true, status: 'in_progress', attempted: true },
      { id: 'r', title: 'Runner task', status: 'in_progress', attempted: true },
      { id: 'w', title: 'Not yet' },
    ) }) });
  };
  const nested = entry({ sessionId: 'c2', node: 'root/1/1', parent: 'c1', taskId: 'n', title: 'Nested', depth: 2 });

  it('c stops that task at once, in the plan that holds it', () => {
    const { state, effects } = reduce(on(running(), 'r'), key('char', 'c'));

    expect(effects).toEqual([{ type: 'stopTaskBelow', rootId: 'root', planId: 'c1', taskId: 'r', viewedId: 'c1', done: 'Stopped task #2 "Runner task" in plan 1 "Delegated".' }]);
    expect(state.overlay).toBeNull();
  });

  it('c on a delegated task asks first, saying how many plans stop with it', () => {
    const { state, effects } = reduce(on(running(nested, entry({ sessionId: 'c3', parent: 'c2', taskId: 'x', depth: 3 })), 'n'), key('char', 'c'));

    expect(effects).toEqual([]);
    const text = render(state).join('\n').replace(/\s+/g, ' ');
    expect(text).toMatch(/Stop "Nested"\?/);
    expect(text).toMatch(/its own tasks and the plan below it/);
    expect(text).toMatch(/❯ 1\. Keep it running/);
    expect(reduce(state, key('enter')).effects).toEqual([]);

    expect(reduce(state, key('char', '2')).effects).toEqual([
      { type: 'stopTaskBelow', rootId: 'root', planId: 'c1', taskId: 'n', viewedId: 'c1', done: 'Stopped plan 1/1 "Nested" and the plan below it, in plan 1 "Delegated".' },
    ]);
  });

  it('the question about a delegated task stays on screen too when something else comes up', () => {
    const during = step(step(on(running(nested), 'n'), key('char', 'c')), { type: 'sessionMessage', sessionId: 'root', message: { type: 'approval_request', id: 'A1', kind: 'shell_command', subject: 'rm -rf build', scope: 'rm -rf build' } });
    expect(render(during).join('\n')).toMatch(/Stop "Nested"\?/);

    const { state, effects } = reduce(during, key('enter'));
    expect(effects).toEqual([]);
    expect(render(state).join('\n')).toContain('rm -rf build');
  });

  const twoPlans = () => step(on(running(nested, entry({ sessionId: 'c3', parent: 'c2', taskId: 'x', depth: 3 })), 'n'), key('char', 'c'));

  it.each<[string, ChildPlanEntry[], RegExp]>([
    ['another took its task meanwhile', [{ ...nested, state: 'ended' }, entry({ sessionId: 'c9', node: 'root/1/2', parent: 'c1', taskId: 'n', title: 'Nested', depth: 2 })], /started over as another plan: nothing was stopped/],
    ['it ended by itself', [{ ...nested, state: 'ended' }], /has already ended: nothing was stopped/],
  ])('a yes is for the plan that was asked about, not when %s', (_name, now, words) => {
    const moved = step(twoPlans(), { type: 'childTree', sessionId: 'root', children: [entry({ sessionId: 'c1' }), ...now] });
    const { state, effects } = reduce(moved, key('char', '2'));

    expect(effects).toEqual([]);
    expect(state.overlay).toBeNull();
    expect(said(state)).toMatch(words);
  });

  it('a yes to "this plan only" is held to that plan as well', () => {
    const asked = step({ ...inChild(), focus: 'plan' }, key('char', 'S'));
    const moved = step(asked, { type: 'childTree', sessionId: 'root', children: [entry({ sessionId: 'c1', state: 'ended' }), entry({ sessionId: 'c7', node: 'root/2' })] });
    const { state, effects } = reduce(moved, key('char', '2'));

    expect(effects).toEqual([]);
    expect(said(state)).toMatch(/nothing was stopped/);
  });

  it('a delegated task with no plan running below it stops at once', () => {
    expect(effectsOf(on(running({ ...nested, state: 'ended' }), 'n'), key('char', 'c'))).toMatchObject([{ type: 'stopTaskBelow', planId: 'c1', taskId: 'n' }]);
  });

  it('a task that resumes by itself is not this plan\'s to stop: c says so, sends nothing and is not offered', () => {
    const paused = step(on(running(), 'r'), { type: 'runMessage', sessionId: 'c1', message: { type: 'status_update', tasks: [{ id: 'r', status: 'awaiting_user', awaitingReason: 'usage-limit', resumeAt: '2999-01-01T00:00:00.000Z', verdict: null, attempted: true }] } } as Action);
    const { state, effects } = reduce(paused, key('char', 'c'));

    expect(effects).toEqual([]);
    expect(said(state)).toMatch(/Task #2 resumes by itself.*Stopping this plan ends it/);
    expect(footerHints(paused).join(' ')).not.toMatch(/c (stop|don)/);
  });

  it('stops the task the cursor was put on, wherever the subplanner has moved it since', () => {
    const before = on(running(), 'r');
    const tasks = [{ id: 'new', title: 'Put first', status: 'in_progress', attempted: true }, { id: 'n', title: 'Nested', delegated: true, status: 'in_progress', attempted: true }, { id: 'r', title: 'Runner task', status: 'in_progress', attempted: true }];
    const moved = step(before, { type: 'planBroadcast', sessionId: 'c1', plan: plan(...tasks) });

    expect(moved.tasks[moved.selectedTask]?.id).toBe('r');
    expect(effectsOf(moved, key('char', 'c'))).toMatchObject([{ type: 'stopTaskBelow', taskId: 'r' }]);

    const gone = step(moved, { type: 'planBroadcast', sessionId: 'c1', plan: plan(...tasks.slice(0, 2)) });
    expect(gone.tasks[gone.selectedTask]?.id).toBe('n');
  });

  it('c two levels down names the deeper plan as the holder', () => {
    const deep = step(step(on(running(nested), 'n'), key('enter')), { type: 'childOpened', sessionId: 'c2', view: view(nested, { plan: plan({ id: 'q', title: 'Deep task', status: 'in_progress', attempted: true }) }) });

    expect(effectsOf(on(deep, 'q'), key('char', 'c'))).toEqual([
      { type: 'stopTaskBelow', rootId: 'root', planId: 'c2', taskId: 'q', viewedId: 'c2', done: 'Stopped task #1 "Deep task" in plan 1/1 "Nested".' },
    ]);
  });

  it('c on a task that has not started says there is nothing to stop', () => {
    const { state, effects } = reduce(on(running(), 'w'), key('char', 'c'));

    expect(effects).toEqual([]);
    expect(said(state)).toMatch(/Task #3 is not running: there is nothing to stop\./);
  });

  it('the footer names the key where it does something, and what it stops', () => {
    expect(footerHints(on(running(), 'r'))).toContain('c stop task');
    expect(footerHints(on(running(), 'n'))).toContain('c stop plan');
    expect(footerHints(on(running(), 'w')).join(' ')).not.toMatch(/c stop/);
  });

  it('the key sheet below the root lists only what works there', () => {
    const { state } = reduce(on(running(), 'r'), key('char', '?'));
    const text = helpLayout(200, 100, 'keys', { resendPending: false }, true).lines.map(stripAnsi).join('\n');

    expect(state.overlay).toMatchObject({ kind: 'help', sheet: 'keys' });
    expect(text).toMatch(/c +stop the task/);
    expect(text).toMatch(/S +stop this plan or the whole run/);
    expect(text).not.toMatch(/remove the task|^ +o +model|run the whole plan|editing a task prompt/im);
  });
});

describe('stopping a delegated task of the main plan', () => {
  const live = (...more: ChildPlanEntry[]): TuiState => step(tree(atRoot(), entry({ sessionId: 'c1' }), ...more), statuses('root', { id: 'd', status: 'running' }, { id: 'a', status: 'running' }));
  const deeper = entry({ sessionId: 'c2', parent: 'c1', taskId: 'n', depth: 2 });
  const stop = { type: 'taskAction', sessionId: 'root', taskId: 'd', action: 'cancel' };

  it.each<[string, (state: TuiState) => { state: TuiState; effects: Effect[] }]>([
    ['c', (state) => reduce(state, key('char', 'c'))],
    ['/cancel', (state) => reduce(typed({ ...state, focus: 'chat' }, '/cancel 1'), key('enter'))],
  ])('%s asks first while a plan runs below it, as it does further down', (_name, press) => {
    const { state, effects } = press(live(deeper));
    expect(effects).toEqual([]);
    const text = render(state).join('\n').replace(/\s+/g, ' ');
    expect(text).toMatch(/Stop "Delegated"\?/);
    expect(text).toMatch(/its own tasks and the plan below it stop with it/);
    expect(text).toMatch(/❯ 1\. Keep it running/);

    expect(reduce(state, key('enter')).effects).toEqual([]);
    expect(reduce(state, key('char', '2')).effects).toMatchObject([stop]);
  });

  it('a yes there is held to the plan it was asked about too', () => {
    const asked = step(live(), key('char', 'c'));
    const moved = tree(asked, entry({ sessionId: 'c1', state: 'ended' }), entry({ sessionId: 'c8', node: 'root/2' }));
    expect(effectsOf(moved, key('char', '2'))).toEqual([]);
  });

  it('a plain task, and a delegated one with no plan running, stop at once', () => {
    expect(effectsOf(step(live(), key('down')), key('char', 'c'))).toMatchObject([{ ...stop, taskId: 'a' }]);
    expect(effectsOf(step(atRoot(), statuses('root', { id: 'd', status: 'running' })), key('char', 'c'))).toMatchObject([stop]);
  });

  it('keeps the cursor on its task when the planner puts one ahead of it', () => {
    const on = step(live(), key('down'));
    const moved = step(on, { type: 'planBroadcast', sessionId: 'root', plan: plan({ id: 'z', title: 'First' }, { id: 'd', title: 'Delegated', delegated: true }, { id: 'a', title: 'Plain' }) });
    expect(moved.tasks[moved.selectedTask]?.id).toBe('a');
  });
});

const QUESTION = 'Drop the users table?\nIt holds 40k rows.';

describe('a subplanner\'s question', () => {
  // The question of a subplanner is its delegated task's, and that task is on the plan above.
  const asking = (): TuiState => asked(inChild(), 'root', 'd', QUESTION);

  it('reaches the viewed subplanner while the plan above holds it', () => {
    expect(asking().sessionId).toBe('c1');
    expect(asking().child?.parent.tasks[0]?.checkpoint).toBeDefined();
  });

  it('enter replies on the root\'s route at depth one: the words are the answer', () => {
    const { state, effects } = reduce(typed(asking(), 'yes, go on'), key('enter'));

    expect(effects).toEqual([{ type: 'answerTaskCheckpoint', sessionId: 'root', taskId: 'd', question: QUESTION, answer: 'approve', reason: 'yes, go on', below: true }]);
    expect(state.editor.text).toBe('');
  });

  it('ctrl-y approves and ctrl-g rejects with the draft', () => {
    expect(effectsOf(asking(), key('ctrl-y'))).toEqual([{ type: 'answerTaskCheckpoint', sessionId: 'root', taskId: 'd', question: QUESTION, answer: 'approve', below: true }]);
    expect(effectsOf(typed(asking(), 'not that table'), key('ctrl-g'))).toEqual([
      { type: 'answerTaskCheckpoint', sessionId: 'root', taskId: 'd', question: QUESTION, answer: 'reject', reason: 'not that table', below: true },
    ]);
  });

  it('ctrl-y with a count raises the budget at depth one, where the root holds it', () => {
    const { state, effects } = reduce(typed(asking(), '5000'), key('ctrl-y'));

    expect(effects).toEqual([{ type: 'answerTaskCheckpoint', sessionId: 'root', taskId: 'd', question: QUESTION, answer: 'approve', raiseTokens: 5000, below: true }]);
    expect(state.editor.text).toBe('');
  });

  it('at the person\'s token limit takes the two keys alone: words and enter answer nothing', () => {
    const limit = step(inChild(), statuses('root', { id: 'd', status: 'awaiting_user', awaitingReason: 'checkpoint', checkpoint: QUESTION, atLimit: true }));
    expect(render(limit).join('\n')).toContain('Token limit reached');
    expect(effectsOf(typed(limit, '5000'), key('ctrl-y'))).toEqual([{ type: 'answerTaskCheckpoint', sessionId: 'root', taskId: 'd', question: QUESTION, answer: 'approve', below: true }]);
    expect(effectsOf(typed(limit, 'no'), key('ctrl-g'))).toEqual([{ type: 'answerTaskCheckpoint', sessionId: 'root', taskId: 'd', question: QUESTION, answer: 'reject', below: true }]);
    expect(effectsOf(typed(limit, 'yes, go on'), key('enter')).filter(({ type }) => type === 'answerTaskCheckpoint')).toEqual([]);
  });

  describe('refused on the root\'s route', () => {
    const refusal = { type: 'childFailed', sessionId: 'root', code: 'checkpoint_not_waiting', message: 'No longer waiting.', text: 'yes, go on' } as const;

    it('gives the words back to the composer they left, and says so there', () => {
      const answered = step(typed(asking(), 'yes, go on'), key('enter'));

      const { state, effects } = reduce(answered, refusal);

      expect(state.sessionId).toBe('c1');
      expect(state.editor.text).toBe('yes, go on');
      expect(said(state)).toMatch(/No longer waiting/);
      expect(effects).toEqual([]);
    });

    it('finds a person who has gone back to the root, whose stream already says what moved', () => {
      const answered = step(typed(asking(), 'yes, go on'), key('enter'));

      const { state, effects } = reduce(step(answered, key('escape')), refusal);

      expect(state.sessionId).toBe('root');
      expect(state.editor.text).toBe('yes, go on');
      expect(said(state)).toMatch(/No longer waiting/);
      expect(effects).toEqual([]);
    });
  });

  describe('two plans down', () => {
    const deep = (): TuiState => {
      const grandchild = entry({ sessionId: 'c2', parent: 'c1', taskId: 'n', title: 'Nested', depth: 2 });
      const opened = step(step(inChild(grandchild), key('tab')), key('enter'));
      return asked(step(opened, { type: 'childOpened', sessionId: 'c2', view: view(grandchild, { plan: plan({ id: 'x', title: 'Leaf' }) }) }), 'c1', 'n', QUESTION);
    };

    it('is answered on the child that holds it, with the run\'s exact words', () => {
      expect(effectsOf(typed(deep(), 'carry on'), key('enter'))).toEqual([
        { type: 'answerChildCheckpoint', rootId: 'root', childId: 'c1', taskId: 'n', answer: 'approve', question: QUESTION, reason: 'carry on' },
      ]);
    });

    it('takes no raise: ctrl-y approves plainly, the count stays a draft', () => {
      const { state, effects } = reduce(typed(deep(), '5000'), key('ctrl-y'));

      expect(effects).toEqual([{ type: 'answerChildCheckpoint', rootId: 'root', childId: 'c1', taskId: 'n', answer: 'approve', question: QUESTION }]);
      expect(state.editor.text).toBe('5000');
    });

    it('a refused answer comes back to the composer it was typed in, and the plan that held the question is read again', () => {
      const answered = step(typed(deep(), 'carry on'), key('enter'));
      expect(answered.editor.text).toBe('');

      const { state, effects } = reduce(answered, { type: 'childFailed', sessionId: 'c1', code: 'checkpoint_not_waiting', message: 'No longer waiting.', text: 'carry on' });

      expect(state.sessionId).toBe('c2');
      expect(state.editor.text).toBe('carry on');
      expect(said(state)).toMatch(/No longer waiting/);
      expect(effects).toEqual([{ type: 'readChild', rootId: 'root', childId: 'c1' }]);
    });

    const movedOn = (): TuiState => {
      const held = deep();
      const parent = held.child!.parent;
      return { ...held, child: { ...held.child!, parent: { ...parent, run: { ...parent.run, tasks: parent.run.tasks.map((t) => ({ ...t, checkpoint: undefined })) } } } };
    };

    it.each(['enter', 'ctrl-g'] as const)('keeps the words of an answer %s sent to a question that moved on', (name) => {
      const { state, effects } = reduce(typed(movedOn(), 'carry on'), key(name));

      expect(state.editor.text).toBe('carry on');
      expect(said(state)).toMatch(/moved on/);
      expect(effects).toEqual([{ type: 'readChild', rootId: 'root', childId: 'c1' }]);
    });

    it('says a question that moved on where the person is looking, not on the plan held above', () => {
      const { state, effects } = reduce(movedOn(), key('ctrl-y'));

      expect(said(state)).toMatch(/moved on/);
      expect(said(state.child!.parent)).not.toMatch(/moved on/);
      expect(effects).toEqual([{ type: 'readChild', rootId: 'root', childId: 'c1' }]);
    });
  });

  it('a child\'s runner\'s question is answered on the child\'s route with its raw words', () => {
    const inTask = step(step(step(inChild(), key('tab')), key('down')), key('enter'));
    const state = asked(inTask, 'c1', 'r', QUESTION);

    expect(effectsOf(typed(state, 'the old one'), key('enter'))).toEqual([
      { type: 'answerChildCheckpoint', rootId: 'root', childId: 'c1', taskId: 'r', answer: 'reject', question: QUESTION, reason: 'the old one' },
    ]);
  });

  it('a refused answer to a child\'s runner gives the words back, however the daemon refused it', () => {
    const inTask = step(step(step(inChild(), key('tab')), key('down')), key('enter'));
    const answered = step(typed(asked(inTask, 'c1', 'r', QUESTION), 'the old one'), key('enter'));
    expect(answered.editor.text).toBe('');

    const { state, effects } = reduce(answered, { type: 'childFailed', sessionId: 'c1', code: 'checkpoint_not_waiting', message: 'No longer waiting.', text: 'the old one' });

    expect(state.editor.text).toBe('the old one');
    expect(state.taskView?.notice).toMatch(/No longer waiting/);
    expect(effects).toEqual([{ type: 'readChild', rootId: 'root', childId: 'c1' }]);
  });

  it('a question the run no longer holds re-reads the plan instead of guessing', () => {
    const inTask = step(step(step(inChild(), key('tab')), key('down')), key('enter'));
    const state = asked(inTask, 'c1', 'r', QUESTION);
    const moved = { ...state, run: { ...state.run, tasks: state.run.tasks.map((t) => ({ ...t, checkpoint: undefined })) } } as TuiState;

    const { state: after, effects } = reduce(typed(moved, 'the old one'), key('enter'));

    expect(effects).toEqual([{ type: 'readChild', rootId: 'root', childId: 'c1' }]);
    expect(after.taskView?.notice).toMatch(/moved on/);
  });

  it('a question gone from a child\'s task view keeps the words the answer carried', () => {
    const inTask = step(step(step(inChild(), key('tab')), key('down')), key('enter'));
    const state = asked(inTask, 'c1', 'r', QUESTION);
    const moved = { ...state, run: { ...state.run, tasks: state.run.tasks.map((t) => ({ ...t, checkpoint: undefined })) } } as TuiState;

    expect(step(typed(moved, 'the old one'), key('enter')).editor.text).toBe('the old one');
  });

  it('a raise refused in a child\'s task view stays typed, for the plan above to give', () => {
    const state = step(step(asked(inChild(), 'c1', 'n', QUESTION), key('tab')), key('char', 'l'));

    const { state: after, effects } = reduce(typed(state, '5000'), key('ctrl-y'));

    expect(effects).toEqual([]);
    expect(after.editor.text).toBe('5000');
    expect(after.taskView?.notice).toMatch(/raise/);
  });

  it('a retried-away child does not offer its task\'s question', () => {
    const live = entry({ sessionId: 'new' });
    const old = step(tree(atRoot(), entry({ sessionId: 'old', state: 'ended' })), key('enter'));
    const state = asked(step(old, { type: 'childTree', sessionId: 'root', children: [entry({ sessionId: 'old', state: 'ended' }), live] }), 'root', 'd', QUESTION);

    expect(effectsOf(state, key('ctrl-y'))).toEqual([]);
  });
});

describe('an ended subplanner', () => {
  const ended = (): TuiState => {
    const child = entry({ sessionId: 'c1', state: 'ended' });
    const opened = step(tree(atRoot(), child), key('enter'));
    return step(opened, { type: 'childOpened', sessionId: 'c1', view: view(child, { goal: 'Do Delegated', plan: plan({ id: 'r', title: 'Runner task', status: 'done', attempted: true }) }) });
  };

  it('takes no message, and says so while keeping the draft', () => {
    const { state, effects } = reduce(typed(ended(), 'one more thing'), key('enter'));

    expect(effects).toEqual([]);
    expect(said(state)).toMatch(/can be read, not spoken to/);
    expect(state.editor.text).toBe('one more thing');
  });

  it('still scrolls and leaves', () => {
    const state = { ...ended(), scroll: 3 };

    expect(step(state, key('pagedown')).scroll).toBeLessThan(3);
    expect(step(state, key('escape')).sessionId).toBe('root');
  });

  it('still opens its tasks to read', () => {
    expect(effectsOf(step(ended(), key('tab')), key('enter'))).toEqual([{ type: 'openTaskLog', sessionId: 'c1', taskId: 'r', rootId: 'root' }]);
  });

  it('a tree that says it ended locks the composer of the one on screen', () => {
    const state = step(inChild(), { type: 'childTree', sessionId: 'root', children: [entry({ sessionId: 'c1', state: 'ended' })] });

    expect(effectsOf(typed(state, 'hello'), key('enter'))).toEqual([]);
  });

  it('the daemon\'s refusal ends it here too, and gives the words back', () => {
    const state = step(inChild(), { type: 'childFailed', sessionId: 'c1', code: 'child_view_only', message: 'This plan has ended.', text: 'hello' });

    expect(state.child?.entry.state).toBe('ended');
    expect(state.editor.text).toBe('hello');
    expect(said(state)).toMatch(/This plan has ended/);
  });

  describe('words left where no composer is drawn', () => {
    const refused = (): TuiState => step(inChild(), { type: 'childFailed', sessionId: 'c1', code: 'child_view_only', message: 'This plan has ended.', text: 'hello' });

    it('says where they wait, since the plan on screen cannot show them', () => {
      expect(composerView(refused())).toBeNull();
      expect(said(refused())).toMatch(/Esc takes them to the composer of the plan above/);
    });

    it('one Esc lands on the plan above with the words in its composer, ahead of its draft', () => {
      const above = typed(atRoot(), 'mine');
      const child = entry({ sessionId: 'c1' });
      const opened = step(tree(above, child), key('enter'));
      const held = step(opened, { type: 'childFailed', sessionId: 'c1', code: 'child_view_only', message: 'This plan has ended.', text: 'hello' });

      const { state, effects } = reduce(held, key('escape'));

      expect(state.sessionId).toBe('root');
      expect(state.editor.text).toBe('hello\nmine');
      expect(screen(state)).toContain('hello');
      expect(effects).toEqual([{ type: 'closeChild', childId: 'c1' }]);
    });

    it('ctrl-c leaves with them too, rather than clearing what cannot be seen', () => {
      const state = step(refused(), key('ctrl-c'));

      expect(state.sessionId).toBe('root');
      expect(state.editor.text).toBe('hello');
    });

    it('a task\'s log closes first and the words stay, then the plan above takes them', () => {
      const inTask = step(step(step(refused(), key('tab')), key('down')), key('enter'));
      expect(inTask.taskView?.taskId).toBe('r');

      const closed = step(inTask, key('escape'));
      expect(closed.taskView).toBeNull();
      expect(closed.editor.text).toBe('hello');

      const up = step(closed, key('escape'));
      expect(up.sessionId).toBe('root');
      expect(up.editor.text).toBe('hello');
    });

    it('a draft the tree ended under goes the same way', () => {
      const lived = typed(inChild(), 'half a thought');
      const state = step(lived, { type: 'childTree', sessionId: 'root', children: [entry({ sessionId: 'c1', state: 'ended' })] });

      const up = step(state, key('escape'));

      expect(up.sessionId).toBe('root');
      expect(up.editor.text).toBe('half a thought');
    });

    it('a live plan\'s Esc still clears its draft first: it is on screen to be cleared', () => {
      const state = step(typed(inChild(), 'half a thought'), key('escape'));

      expect(state.sessionId).toBe('c1');
      expect(state.editor.text).toBe('');
    });
  });

  it('Continue stays on the plan above, on the task\'s own log key', () => {
    const state = step(tree(atRoot(), entry({ sessionId: 'c1', state: 'ended' })), statuses('root', { id: 'd', status: 'failed' }));

    const { state: opened, effects } = reduce(state, key('char', 'l'));

    expect(opened.sessionId).toBe('root');
    expect(opened.taskView?.taskId).toBe('d');
    expect(effects).toEqual([{ type: 'openTaskLog', sessionId: 'root', taskId: 'd' }]);
  });
});

describe('what the daemon refuses', () => {
  it('a mandate\'s refusal shows and gives the words back, the composer live', () => {
    const state = step(inChild(), { type: 'childFailed', sessionId: 'c1', code: 'child_refused', message: 'Paused for a budget.', text: 'hello' });

    expect(state.child?.entry.state).toBe('working');
    expect(state.editor.text).toBe('hello');
    expect(said(state)).toMatch(/Paused for a budget/);
  });

  it('a question already answered re-reads the plan it was on', () => {
    expect(effectsOf(inChild(), { type: 'childFailed', sessionId: 'c1', code: 'checkpoint_not_waiting', message: 'No longer waiting.' })).toEqual([
      { type: 'readChild', rootId: 'root', childId: 'c1' },
    ]);
  });

  it('a child the tree no longer names sends the person back, saying why', () => {
    const { state, effects } = reduce(inChild(), { type: 'childFailed', sessionId: 'c1', code: 'child_not_found', message: 'No such plan.' });

    expect(state.sessionId).toBe('root');
    expect(said(state)).toMatch(/No such plan/);
    expect(effects).toEqual([{ type: 'closeChild', childId: 'c1' }]);
  });

  it('a child that is gone hands the words to the plan the person lands on', () => {
    const state = step(inChild(), { type: 'childFailed', sessionId: 'c1', code: 'child_not_found', message: 'No such plan.', text: 'hello' });

    expect(state.sessionId).toBe('root');
    expect(state.editor.text).toBe('hello');
  });

  it('a gone child\'s unsent draft goes to the plan the person lands on', () => {
    const { state, effects } = reduce(typed(inChild(), 'half a thought'), { type: 'childGone', sessionId: 'c1', message: 'That plan is gone.' });

    expect(state.sessionId).toBe('root');
    expect(state.editor.text).toBe('half a thought');
    expect(said(state)).toMatch(/That plan is gone/);
    expect(effects).toEqual([{ type: 'closeChild', childId: 'c1' }]);
  });

  it('words held for a gone child go up with its draft, in the order typed', () => {
    const answering = step(inChild(), { type: 'sessionMessage', sessionId: 'c1', message: { type: 'planner_turn_started', turnId: 't1' } });
    const holding = step(typed(answering, 'held first'), key('enter'));

    const state = step(typed(holding, 'half a thought'), { type: 'childGone', sessionId: 'c1', message: 'That plan is gone.' });

    expect(state.sessionId).toBe('root');
    expect(state.editor.text).toBe('held first\nhalf a thought');
  });

  it('that draft goes ahead of the one waiting there, and behind any refused words', () => {
    const child = entry({ sessionId: 'c1' });
    const opened = step(typed(tree(atRoot(), child), 'root draft'), key('enter'));

    const state = step(typed(opened, 'child draft'), { type: 'childFailed', sessionId: 'c1', code: 'child_not_found', message: 'No such plan.', text: 'refused words' });

    expect(state.editor.text).toBe('refused words\nchild draft\nroot draft');
  });

  it('an ended child\'s draft goes up once, not twice', () => {
    const ended = step(typed(inChild(), 'half a thought'), { type: 'childFailed', sessionId: 'c1', code: 'child_view_only', message: 'This plan has ended.' });

    expect(step(ended, { type: 'childGone', sessionId: 'c1', message: 'That plan is gone.' }).editor.text).toBe('half a thought');
  });

  describe('when the plan above the viewed one goes', () => {
    const grandchild = entry({ sessionId: 'c2', parent: 'c1', taskId: 'n', title: 'Nested', depth: 2 });
    const deep = (): TuiState => {
      const opened = step(step(inChild(grandchild), key('tab')), key('enter'));
      return typed(step(opened, { type: 'childOpened', sessionId: 'c2', view: view(grandchild, { plan: plan({ id: 'x', title: 'Leaf' }) }) }), 'half a thought');
    };

    it('the viewed plan\'s draft goes with the person', () => {
      const state = step(deep(), { type: 'childGone', sessionId: 'c1', message: 'That plan is gone.' });

      expect(state.sessionId).toBe('root');
      expect(state.editor.text).toBe('half a thought');
    });

    describe('onto a plan that has ended', () => {
      const third = entry({ sessionId: 'c3', parent: 'c2', taskId: 'x', title: 'Third', depth: 3 });
      const belowEnded = (): TuiState => {
        const ended = step(step(tree(inChild(grandchild), entry({ sessionId: 'c1', state: 'ended' }), grandchild, third), key('tab')), key('enter'));
        return step(ended, { type: 'childOpened', sessionId: 'c2', view: view(grandchild, { plan: plan({ id: 'x', title: 'Leaf', delegated: true }) }) });
      };

      it('says where the words wait, since no composer shows them', () => {
        const state = step(typed(belowEnded(), 'half a thought'), { type: 'childGone', sessionId: 'c2', message: 'That plan is gone.' });

        expect(state.sessionId).toBe('c1');
        expect(state.editor.text).toBe('half a thought');
        expect(said(state)).toMatch(/That plan is gone.*Your words are kept/);
      });

      it('says so too when the plan that went was above the viewed one', () => {
        const opened = step(step(belowEnded(), key('tab')), key('enter'));

        const state = step(typed(opened, 'half a thought'), { type: 'childGone', sessionId: 'c2', message: 'That plan is gone.' });

        expect(state.sessionId).toBe('c1');
        expect(state.editor.text).toBe('half a thought');
        expect(said(state)).toMatch(/Your words are kept/);
      });
    });

    it('another session is another conversation: the draft does not follow', () => {
      const state = step(deep(), { type: 'sessionLoaded', sessionId: 'elsewhere', goal: 'Another' });

      expect(state.sessionId).toBe('elsewhere');
      expect(state.editor.text).toBe('');
    });
  });

  it('a person who has left the plan gets the words back where they are now', () => {
    const left = step(step(inChild(), key('escape')), { type: 'childFailed', sessionId: 'c1', code: 'child_refused', message: 'Paused for a budget.', text: 'hello' });

    expect(left.sessionId).toBe('root');
    expect(left.editor.text).toBe('hello');
    expect(said(left)).toMatch(/Paused for a budget/);
  });
});

describe('the connection', () => {
  it('a lost socket says so once, and the next read says it is back', () => {
    const lost = step(step(inChild(), { type: 'followLost', sessionId: 'c1' }), { type: 'followLost', sessionId: 'c1' });
    expect(said(lost).match(/Lost the connection/g)).toHaveLength(1);
    expect(lost.child?.lost).toBe(true);

    const child = entry({ sessionId: 'c1' });
    const back = step(lost, { type: 'childOpened', sessionId: 'c1', view: view(child, { plan: plan({ id: 'r', title: 'Runner task' }) }) });

    expect(back.child?.lost).toBe(false);
    expect(said(back)).toMatch(/Reconnected/);
  });

  it('a first read that failed stops claiming to read, and says it is coming back', () => {
    const opened = step(tree(atRoot(), entry({ sessionId: 'c1' })), key('enter'));

    const state = step(opened, { type: 'followLost', sessionId: 'c1' });

    expect(state.child?.reading).toBe(false);
    expect(screen(state)).not.toContain('Reading this plan');
    expect(screen(state)).toContain('Reconnecting to this plan');
  });

  it('a question survives a re-read, which does not carry one', () => {
    const inTask = asked(inChild(), 'c1', 'r', QUESTION);
    const child = entry({ sessionId: 'c1' });

    const reread = step(inTask, { type: 'childOpened', sessionId: 'c1', view: view(child, { plan: plan({ id: 'n', title: 'Nested', delegated: true }, { id: 'r', title: 'Runner task', status: 'awaiting_user', awaitingReason: 'checkpoint', attempted: true }) }) });

    expect(reread.run.tasks.find((t) => t.id === 'r')?.checkpoint).toBe(QUESTION);
  });

  it('a stream of the plan above lands on that plan and leaves the view alone', () => {
    const state = step(inChild(), { type: 'planUpdated', sessionId: 'root', plan: plan({ id: 'd', title: 'Renamed', delegated: true }) });

    expect(state.sessionId).toBe('c1');
    expect(state.tasks.map((t) => t.title)).toEqual(['Nested', 'Runner task']);
    expect(step(step(state, key('tab')), key('escape')).tasks.map((t) => t.title)).toEqual(['Renamed']);
  });

  it('a frame for a plan not on the stack is dropped', () => {
    const state = inChild();

    expect(step(state, { type: 'planUpdated', sessionId: 'other', plan: plan({ id: 'z', title: 'Elsewhere' }) }).tasks).toEqual(state.tasks);
  });

  it('a plan that goes away from under the viewed one leaves with it', () => {
    const grandchild = entry({ sessionId: 'c2', parent: 'c1', taskId: 'n', depth: 2 });
    const deep = step(step(inChild(grandchild), key('tab')), key('enter'));

    const { state, effects } = reduce(deep, { type: 'childGone', sessionId: 'c1', message: 'That plan is gone.' });

    expect(state.sessionId).toBe('root');
    expect(said(state)).toMatch(/That plan is gone/);
    expect(effects).toEqual(expect.arrayContaining([{ type: 'closeChild', childId: 'c2' }, { type: 'closeChild', childId: 'c1' }]));
  });

  it('another session closes every plan on the stack', () => {
    const grandchild = entry({ sessionId: 'c2', parent: 'c1', taskId: 'n', depth: 2 });
    const deep = step(step(inChild(grandchild), key('tab')), key('enter'));

    const { state, effects } = reduce(deep, { type: 'sessionLoaded', sessionId: 'elsewhere', goal: 'Another' });

    expect(state.sessionId).toBe('elsewhere');
    expect(state.child).toBeNull();
    expect(effects).toEqual(expect.arrayContaining([{ type: 'closeChild', childId: 'c2' }, { type: 'closeChild', childId: 'c1' }]));
  });

  it('a resize made in a child is the terminal\'s, not the plan\'s', () => {
    const resized = step(inChild(), { type: 'resize', rows: 24, cols: 60 });

    const back = step(step(resized, key('tab')), key('escape'));

    expect([back.rows, back.cols]).toEqual([24, 60]);
  });

  it('ctrl-c leaves the child, and only the root quits', () => {
    const { state } = reduce(inChild(), key('ctrl-c'));

    expect(state.sessionId).toBe('root');
    expect(state.exiting).toBeFalsy();
  });
});

const screen = (state: TuiState): string => render(state, { tip: false }).join('\n');
const pane = (state: TuiState) => chatLayout(state, state.rows, state.cols);
const nested = (): TuiState => {
  const below = entry({ sessionId: 'c2', parent: 'c1', taskId: 'n', title: 'Nested', depth: 2 });
  const opened = step(tree(step(inChild(below), key('tab')), entry({ sessionId: 'c1' }), below), key('enter'));
  return step(opened, { type: 'childOpened', sessionId: 'c2', view: view(below, { plan: plan({ id: 'x', title: 'Deep task' }) }) });
};
const ended = (): TuiState => tree(inChild(), entry({ sessionId: 'c1', state: 'ended' }));
const openedRunner = (state: TuiState): TuiState => {
  const list = step(state, key('tab'));
  return step(step(list, key('down')), key('enter'));
};
const row = (over: Partial<TreePlanRow> = {}): TreePlanRow => ({
  sessionId: 'c1', node: 'root/1', parent: 'root', depth: 1, taskId: 'd', task: '#1', title: 'Delegated', goal: 'Do Delegated', state: 'parked', status: 'in_progress',
  tokens: { spent: 1_200_000, budget: 4_000_000, left: 2_800_000 }, waitsFor: '#3 to end', below: 0, ...over,
});
const parked = (over: Partial<TreePlanRow> = {}): TuiState => {
  const child = entry({ sessionId: 'c1', state: 'parked' });
  return step(tree(inChild(), child), { type: 'childOpened', sessionId: 'c1', view: { ...view(child, { plan: plan({ id: 'r', title: 'Runner task', status: 'in_progress', attempted: true }) }), row: row(over) } });
};

describe('what a child plan used and waits for', () => {
  it('stands under where it is, on one line', () => {
    expect(chatLayout(parked(), 30, 100).header).toEqual(['↳ The goal › Delegated · parked', '1.2M of 4M tokens used · waits for #3 to end']);
  });

  it('gives way on a narrow terminal, its limit first, and never wraps', () => {
    expect(chatLayout(parked(), 30, 40).header[1]).toBe('1.2M tokens used · waits for #3 to end');
    expect((chatLayout(parked(), 30, 24).header[1] ?? '').length).toBeLessThanOrEqual(24);
    expect(chatLayout(parked(), 5, 100).header).toHaveLength(1);
  });

  it('follows what it used as the plan above hears of it, and the plan as it is read again', () => {
    const live = step(parked(), { type: 'runMessage', sessionId: 'root', message: { type: 'status_update', tasks: [{ id: 'd', status: 'in_progress', verdict: null, attempted: true, delegation: { tokens: { budget: 4_000_000, left: 1_000_000 } } }] } } as Action);
    expect(chatLayout(live, 30, 100).header[1]).toBe('3M of 4M tokens used · waits for #3 to end');
    const guessed = structuredClone(parked());
    guessed.child!.row!.tokens!.estimated = true;
    expect(chatLayout(guessed, 30, 100).header[1]).toBe('≈1.2M of 4M tokens used · waits for #3 to end');

    const child = entry({ sessionId: 'c1', state: 'parked' });
    const again = step(parked(), { type: 'childOpened', sessionId: 'c1', view: { ...view(child), row: row({ waitsFor: '#4 to end' }) } });
    expect(chatLayout(again, 30, 100).header[1]).toContain('waits for #4 to end');
  });

  it('is read again as a task of its own ends, which its entry in the tree does not say', () => {
    const update = (status: string): Action => ({ type: 'runMessage', sessionId: 'c1', message: { type: 'status_update', tasks: [{ id: 'r', status, verdict: null, attempted: true }] } } as Action);
    const state = step(parked(), update('in_progress'));
    expect(reduce(state, update('completed')).effects).toContainEqual({ type: 'readPlanRow', rootId: 'root', childId: 'c1', node: 'root/1' });
    expect(reduce(state, update('in_progress')).effects).not.toContainEqual(expect.objectContaining({ type: 'readPlanRow' }));
  });

  it('claims no wait once the plan is at work again', () => {
    expect(chatLayout(tree(parked(), entry({ sessionId: 'c1' })), 30, 100).header[1]).toBe('1.2M of 4M tokens used');
  });

  it('strips what an author quoted in it carries', () => {
    const line = chatLayout(parked({ waitsFor: 'the plan above to answer: "a\u001b[2Jb\nc"' }), 30, 100).header[1];
    expect(line).toContain('the plan above to answer');
    expect(line).not.toContain('\u001b');
    expect(line).not.toContain('\n');
  });

  it('leaves a task\'s log its rows, and says nothing to an older daemon\'s view', () => {
    const list = step(step(parked(), key('tab')), key('down'));
    expect(chatLayout(step(list, key('enter')), 30, 100).header).toHaveLength(3);
    expect(chatLayout(inChild(), 30, 100).header).toHaveLength(1);
  });

  it('says what an ended plan used', () => {
    const over = tree(parked({ state: 'ended', waitsFor: undefined }), entry({ sessionId: 'c1', state: 'ended' }));
    expect(chatLayout(over, 30, 100).header[1]).toBe('Ended: read-only. 1.2M of 4M tokens used.');

    const continuable = step(over, statuses('root', { id: 'd', status: 'pending', continuable: true }));
    expect(chatLayout(continuable, 30, 100).header[1]).toBe('Ended: read-only. esc, then l continues it. 1.2M of 4M tokens used.');
    expect(chatLayout(continuable, 30, 50).header[1]).toBe('Ended: read-only. esc, then l continues it.');
  });
});

describe('where the cursor starts in a child\'s plan', () => {
  const opened = (...tasks: Parameters<typeof plan>): TuiState => {
    const child = entry({ sessionId: 'c1' });
    return step(step(tree(atRoot(), child), key('enter')), { type: 'childOpened', sessionId: 'c1', view: view(child, { plan: plan(...tasks) }) });
  };
  const at = taskAt;

  it.each(['in_progress', 'awaiting_user', 'failed'])('on the first task that is %s', (status) => {
    expect(at(opened({ id: 'a', title: 'A', status: 'completed' }, { id: 'b', title: 'B' }, { id: 'c', title: 'C', status }, { id: 'e', title: 'E' }))).toBe('c');
  });

  it('on the first row where nothing does, and stays put when the plan is read again', () => {
    const first = opened({ id: 'a', title: 'A', status: 'completed' }, { id: 'b', title: 'B' });
    expect(at(first)).toBe('b');

    const again = step(first, { type: 'childOpened', sessionId: 'c1', view: view(entry({ sessionId: 'c1' }), { plan: plan({ id: 'a', title: 'A', status: 'completed' }, { id: 'b', title: 'B' }, { id: 'c', title: 'C', status: 'failed' }) }) });
    expect(at(again)).toBe('b');
  });

  it('shows that row in a plan of 200 tasks', () => {
    const tasks = Array.from({ length: 200 }, (_, i) => ({ id: `t${i + 1}`, title: `Step ${i + 1}`, status: i < 149 ? 'completed' : i === 149 ? 'in_progress' : 'pending' }));
    const state = step(opened(...tasks), key('tab'));

    expect(at(state)).toBe('t150');
    expect(render(state).join('\n')).toContain('Step 150');
  });
});

describe('two levels down', () => {
  const inTask = (): TuiState => {
    const below = entry({ sessionId: 'c2', node: 'root/1/1', parent: 'c1', taskId: 'n', title: 'Nested', depth: 2 });
    const opened = step(tree(step(inChild(below), key('tab')), entry({ sessionId: 'c1' }), below), key('enter'));
    const deep = step(opened, { type: 'childOpened', sessionId: 'c2', view: view(below, { plan: plan({ id: 'x', title: 'Deep task', status: 'in_progress', attempted: true }) }) });
    return step(step(deep, key('tab')), key('enter'));
  };

  it('a task\'s log, a message to it and its question go to the plan that holds it', () => {
    expect(inTask().taskView?.taskId).toBe('x');
    expect(effectsOf(step(inTask(), key('escape')), key('enter'))).toEqual([{ type: 'openTaskLog', sessionId: 'c2', taskId: 'x', rootId: 'root' }]);
    expect(effectsOf(typed(inTask(), 'use the old table'), key('enter'))).toEqual([{ type: 'messageChildTask', rootId: 'root', childId: 'c2', taskId: 'x', text: 'use the old table' }]);
    expect(effectsOf(typed(asked(inTask(), 'c2', 'x', QUESTION), 'not yet'), key('ctrl-g'))).toEqual([{ type: 'answerChildCheckpoint', rootId: 'root', childId: 'c2', taskId: 'x', answer: 'reject', question: QUESTION, reason: 'not yet' }]);
  });

  it('the subplanner\'s own question is answered on the plan above it', () => {
    const state = asked(nested(), 'c1', 'n', QUESTION);
    expect(effectsOf(typed(state, 'keep it'), key('enter'))).toEqual([{ type: 'answerChildCheckpoint', rootId: 'root', childId: 'c1', taskId: 'n', answer: 'approve', question: QUESTION, reason: 'keep it' }]);
  });

  it('a finished task says who can take it up again, in its header and when a message is typed', () => {
    const over = step(inTask(), statuses('c2', { id: 'x', status: 'pending', continuable: true }));

    expect(pane(over).header.join('\n')).toContain('not running: ask its subplanner to go on with it');
    const { state, effects } = reduce(typed(over, 'once more'), key('enter'));
    expect(effects).toEqual([]);
    expect(state.taskView?.notice).toMatch(/not running.*ask its subplanner/i);
    expect(state.editor.text).toBe('once more');
  });

  it('a task paused on a usage limit goes on with a plain message', () => {
    const paused = step(inTask(), { type: 'runMessage', sessionId: 'c2', message: { type: 'status_update', tasks: [{ id: 'x', status: 'awaiting_user', awaitingReason: 'usage-limit', continuable: true, verdict: null, attempted: true }] } } as Action);
    expect(effectsOf(typed(paused, 'go on'), key('enter'))).toEqual([{ type: 'messageChildTask', rootId: 'root', childId: 'c2', taskId: 'x', text: 'go on' }]);
  });
});

const asFinished = (state: TuiState): TuiState => step(state, statuses('c1', { id: 'r', status: 'pending', continuable: true }));

describe('where a child plan says it is', () => {
  it('names the plans down from the root, and the state of the viewed one, on a row no scrolling moves', () => {
    expect(pane(inChild()).header[0]).toBe('↳ The goal › Delegated · working');
    expect(pane(nested()).header[0]).toBe('↳ The goal › Delegated › Nested · working');
  });

  it('keeps the path over a child task\'s own header', () => {
    const { header } = pane(openedRunner(inChild()));

    expect(header[0]).toBe('↳ The goal › Delegated · working');
    expect(header[1]).toContain('Runner task');
  });

  it('keeps the state in view however long the titles are, on one row', () => {
    const long = 'A very long title that says a great deal about what it wants done';
    const state = step(inChild(), { type: 'childTree', sessionId: 'root', children: [entry({ sessionId: 'c1', title: long, state: 'parked' })] });
    const narrow = { ...state, goal: long, cols: 40 };

    const [path] = chatLayout(narrow, 20, 40).header;

    expect(path?.endsWith('· parked')).toBe(true);
    expect((path ?? '').length).toBeLessThanOrEqual(40);
  });

  it('strips what a subplanner\'s title carries before it reaches the terminal', () => {
    const state = tree(inChild(), entry({ sessionId: 'c1', title: 'Bad\u001b[2Jtitle\nsplit' }));

    expect(pane(state).header[0]).not.toContain('\u001b');
    expect(pane(state).header[0]).not.toContain('\n');
  });

  it('adds no such row at the root', () => {
    expect(pane(atRoot()).header).toEqual([]);
  });

  it('never greets from an empty child plan as if a session had just begun', () => {
    const opened = step(tree(atRoot(), entry({ sessionId: 'c1' })), key('enter'));

    expect(screen(opened)).toContain('Reading this plan');
    expect(screen(opened)).not.toContain('Setup');
  });

  it('says so while the connection is lost, and stops saying so once it is back', () => {
    const lost = step(inChild(), { type: 'followLost', sessionId: 'c1' });
    expect(pane(lost).header.join('\n')).toContain('Reconnecting');

    const back = step(lost, { type: 'childOpened', sessionId: 'c1', view: view(entry({ sessionId: 'c1' })) });
    expect(pane(back).header.join('\n')).not.toContain('Reconnecting');
  });

  it('says what would refuse a message, without locking the composer: the daemon decides that', () => {
    const state = tree(inChild(), entry({ sessionId: 'c1', refused: 'This task waits at a checkpoint.' }));

    expect(pane(state).header.join('\n')).toContain('This task waits at a checkpoint.');
    expect(composerView(state)).not.toBeNull();
  });
});

describe('the keys a child plan offers', () => {
  it('names going back, and none of the planner\'s stop or send keys, though a turn runs', () => {
    const state = step(inChild(), { type: 'sessionMessage', sessionId: 'c1', message: { type: 'planner_turn_started', turnId: 't1' } });

    const hints = footerHints(state);

    expect(hints).toContain('esc back');
    expect(hints).toContain('tab plan');
    expect(hints.join(' ')).not.toMatch(/stop planning|esc take back|esc drop|ctrl-s/);
  });

  it('does not offer a child runner\'s stop or force keys: they have no route', () => {
    const state = openedRunner(inChild());

    const offered = [...pane(state).header, ...footerHints(state), screen(state)].join(' ');

    expect(offered).not.toMatch(/ctrl-x|ctrl-r|ctrl-s/);
    expect(pane(state).header.join(' ')).toContain('esc back');
  });

  it('offers a runner\'s question without a stop key either', () => {
    const state = asked(openedRunner(inChild()), 'c1', 'r', QUESTION);

    expect(footerHints(state)).toEqual(expect.arrayContaining(['enter reply', 'ctrl-y approve', 'ctrl-g reject']));
    expect(pane(state).header.join(' ')).not.toContain('ctrl-x');
  });

  it('labels a child task\'s composer plainly: Continue is the root\'s to give', () => {
    const state = openedRunner(inChild());
    const finished = asFinished(state);

    expect(screen(finished)).toContain('→ Task 2');
    expect(screen(finished)).not.toContain('Continue task');
  });

  it('offers only what moves or reads in a child\'s plan pane', () => {
    const running = step(inChild(), key('tab'));
    const hints = footerHints(step(running, key('down')));

    expect(hints[0]).toBe('esc back');
    expect(hints).toEqual(expect.arrayContaining(['enter chat', '? keys', 'tab chat']));
    expect(hints.join(' ')).not.toMatch(/\bc cancel|m done|s skip|f start|E run|o model|e effort/);
  });

  it('offers the run\'s stop by what the root is doing', () => {
    const idle = step(inChild(), key('tab'));
    expect(footerHints(step(idle, key('down')))).not.toContain('S stop plan or run');

    const executing: TuiState = { ...idle, child: { ...idle.child!, parent: { ...idle.child!.parent, status: 'executing' } } };
    expect(footerHints(step(executing, key('down')))).toContain('S stop plan or run');

    // An ended plan has only the run left to stop.
    const over = tree(executing, entry({ sessionId: 'c1', state: 'ended' }));
    expect(footerHints(step(over, key('down')))).toContain('S stop whole run');
    expect(footerHints(step(over, key('down'))).join(' ')).not.toContain('c stop');
  });

  it('names a delegated task\'s subplanner and its log, and where a Continue is', () => {
    const open = tree(atRoot(), entry({ sessionId: 'c1' }));
    const started = step(open, statuses('root', { id: 'd', status: 'running' }));
    expect(footerHints(started)).toEqual(expect.arrayContaining(['enter subplanner', 'l log']));

    const continuable = step(started, statuses('root', { id: 'd', status: 'pending', continuable: true }));
    expect(footerHints(continuable)).toEqual(expect.arrayContaining(['enter subplanner', 'l continue']));
  });

  it('leaves a plain task\'s keys as they were', () => {
    const state = onRow(step(atRoot(), statuses('root', { id: 'a', status: 'running' })), 'a');

    expect(footerHints(state)).toContain('enter chat');
    expect(footerHints(state).join(' ')).not.toContain('subplanner');
  });
});

describe('the question on a subplanner\'s screen', () => {
  it('shows it whole with its keys, and the raise a root route can carry', () => {
    const state = asked(inChild(), 'root', 'd', QUESTION);

    const lines = pane(state).lines.join('\n');

    expect(lines).toContain('Subplanner asks');
    expect(lines).toContain('Drop the users table?');
    expect(lines).toContain('It holds 40k rows.');
    expect(lines).toContain('raise');
    expect(footerHints(state)).toEqual(expect.arrayContaining(['enter reply', 'ctrl-y approve', 'ctrl-g reject']));
  });

  it('offers no raise on a child route, which refuses one', () => {
    const state = asked(nested(), 'c1', 'n', QUESTION);

    expect(pane(state).lines.join('\n')).toContain('Subplanner asks');
    expect(pane(state).lines.join('\n')).not.toContain('raise');
  });

  it('offers no raise on a delegated task read below the root either', () => {
    const state = step(step(asked(inChild(), 'c1', 'n', QUESTION), key('tab')), key('char', 'l'));

    expect(state.taskView?.taskId).toBe('n');
    expect(pane(state).lines.join('\n')).not.toContain('raise');
  });

  it('drops the card once the plan above stops waiting on it', () => {
    const state = asked(inChild(), 'root', 'd', QUESTION);

    const answered = step(state, statuses('root', { id: 'd', status: 'running' }));

    expect(pane(answered).lines.join('\n')).not.toContain('Subplanner asks');
    expect(footerHints(answered)).not.toContain('ctrl-y approve');
  });
});

describe('an ended plan on screen', () => {
  it('reads as read-only: no caret, and the composer says why', () => {
    const state = ended();

    expect(composerView(state)).toBeNull();
    expect(screen(state)).toContain('this plan has ended, so it takes no messages');
    expect(footerHints(state)).toEqual(expect.arrayContaining(['read-only', 'tab plan', 'esc back']));
    expect(footerHints(state)).not.toContain('/help');
  });

  it('says the same in a child task\'s log, and keeps the attempt keys', () => {
    const state = ended();
    const log = openedRunner(state);

    expect(composerView(log)).toBeNull();
    expect(screen(log)).toContain('this plan has ended, so it takes no messages');
    expect(pane(log).header.join(' ')).toContain('read-only');
    expect(pane(log).header.join(' ')).not.toMatch(/ctrl-y|ctrl-g|enter reply/);
  });

  it('points at the Continue only where the plan above offers one', () => {
    const state = step(ended(), statuses('root', { id: 'd', status: 'pending', continuable: true }));
    expect(pane(state).header.join(' ')).toContain('esc, then l');

    expect(pane(ended()).header.join(' ')).not.toContain('esc, then l');
  });

  it('points at nothing below the first level, where no route continues a task', () => {
    const state = tree(nested(), entry({ sessionId: 'c1' }), entry({ sessionId: 'c2', parent: 'c1', taskId: 'n', title: 'Nested', depth: 2, state: 'ended' }));
    const continuable = step(state, statuses('c1', { id: 'n', status: 'pending', continuable: true }));

    expect(pane(continuable).header.join(' ')).toContain('read-only');
    expect(pane(continuable).header.join(' ')).not.toContain('esc, then l');
  });
});

describe('a question left in a plan that ended', () => {
  it('offers no way to answer it, since the daemon would refuse every one', () => {
    const waiting = asked(openedRunner(inChild()), 'c1', 'r', QUESTION);
    expect(pane(waiting).lines.join('\n')).toContain('Task 2 asks');

    const state = tree(waiting, entry({ sessionId: 'c1', state: 'ended' }));

    expect(pane(state).lines.join('\n')).not.toMatch(/asks|enter|ctrl-y|ctrl-g/);
  });
});

describe('what the plan above says of the plans below', () => {
  it('counts the questions left to the person below a delegated task', () => {
    // A daemon that sends no list of what waits: the tree says it.
    const root = atRoot();
    const state = tree({ ...root, run: { ...root.run, escalations: undefined } }, entry({ sessionId: 'c1', checkpoints: ['a', 'b', 'c'], leftToPerson: ['a', 'b'] }), entry({ sessionId: 'c2', parent: 'c1', taskId: 'x', depth: 2, checkpoints: ['z'], leftToPerson: ['z'] }));

    expect(screen(state)).toMatch(/#1 ⑂ Delegated +3 questions/);
  });

  it('says nothing of a question the subplanner is on', () => {
    expect(screen(tree(atRoot(), entry({ sessionId: 'c1', checkpoints: ['a'] })))).not.toContain('below: enter');
  });

  it('says nothing where none wait', () => {
    expect(screen(tree(atRoot(), entry({ sessionId: 'c1' })))).not.toContain('below: enter');
  });
});

describe('the help sheets', () => {
  it('say how to go down the tree, come back, and what a plan below takes', () => {
    const sheet = helpLayout(80, 160).lines.join('\n');

    expect(sheet).toContain('In a subplanner (enter on a delegated task)');
    expect(sheet).toContain('esc takes back the newest held message, then clears the draft, then goes back one plan');
    expect(sheet).toContain('enter holds a message until the subplanner\'s turn ends · ctrl-s sends all held, without interrupting it');
    expect(sheet).toContain('ended');
    expect(sheet).toContain('/stop asks whether to stop that plan or the whole run');
  });

  it('list the delegated log key beside the plan pane\'s others', () => {
    const sheet = helpLayout(80, 160, 'keys').lines.join('\n');

    expect(sheet).toMatch(/l\s+open a delegated task's own log/);
    expect(sheet).toContain('subplanner');
  });
});

describe('a branch and a block below the root', () => {
  const HANDOFF = {
    repos: [{ path: '/repo', integrationBranch: 'ordewell/child', baseRef: 'abc1234', baseBranch: 'main', landed: [{ taskId: 'a', order: 1, title: 'Write a' }] }],
    landed: [{ taskId: 'a', order: 1, title: 'Write a' }],
  } satisfies Omit<Extract<RunMessage, { type: 'isolation_handoff' }>, 'type'>;

  it('does not raise the root\'s merge over a child, whose branch lands through its task above', () => {
    const state = inChild();

    const next = step(state, { type: 'runMessage', message: { type: 'isolation_handoff', ...HANDOFF }, sessionId: state.sessionId! });

    expect(next.overlay).toBeNull();
    expect(said(next)).not.toContain('/handoff');
  });

  it('keeps announcing a root\'s own run, which is the person\'s to land', () => {
    const state = atRoot();

    const next = step(state, { type: 'runMessage', message: { type: 'isolation_handoff', ...HANDOFF }, sessionId: state.sessionId! });

    expect(next.overlay?.kind).toBe('handoff');
  });

  it('shows the root\'s branch on the root\'s overlay when the root\'s run lands beneath a child', () => {
    const state = step(inChild(), { type: 'runMessage', message: { type: 'isolation_handoff', ...HANDOFF }, sessionId: 'root' });

    expect(state.overlay?.kind).toBe('handoff');
    expect(screen(state)).toContain('ordewell/child');
    expect(screen(state)).not.toContain('Nothing to hand off');
  });

  it('says what blocked a child rather than offering a choice the child has no route for', () => {
    const state = inChild();

    const next = step(state, { type: 'isolationBlocked', message: 'The working tree has changes.', sessionId: state.sessionId! });

    expect(next.overlay).toBeNull();
    expect(screen(next)).toContain('The working tree has changes.');
  });
});

describe('words after a command that takes no argument, below the root', () => {
  it.each([
    ['/stop 2', 'Usage: /stop. To stop one task, use /cancel <id>.'],
    ['/inbox now', 'Usage: /inbox'],
    ['/plans all', 'Usage: /plans'],
  ])('%s does nothing and says how it is written', (line, usage) => {
    const { state, effects } = reduce(typed(inChild(), line), key('enter'));

    expect(effects).toEqual([]);
    expect(state.overlay).toBeNull();
    expect(state.sessionId).toBe('c1');
    expect(said(state)).toContain(usage);
  });
});
