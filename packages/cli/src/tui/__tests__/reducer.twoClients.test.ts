import { describe, expect, it } from 'vitest';
import { initialState, reduce } from '../reducer';
import { render } from '../render';
import { NO_TURN } from '@ordewell/core';
import type { TaskView, TuiState } from '../state';
import type { Action } from '../reducers/shared';

/*
 * Two clients on one session (ADR-0084 M8), from this terminal's side: the
 * planner queue it is told of holds another client's prompts as well as its
 * own, and its keys act on that queue.
 */
const SESSION = 'session-1';
const task = (over: Partial<TaskView> = {}): TaskView => ({ id: 'task-1', order: 1, title: 'Do the thing', type: 'ai', status: 'pending', dependencies: [], ...over });
const turnRunning = (over: Partial<TuiState> = {}): TuiState =>
  initialState({ sessionId: SESSION, tasks: [task()], planner: 'planning', turnGate: { open: 't1', stopped: null }, ...over });

const press = (state: TuiState, name: string) => reduce(state, { type: 'key', key: { name } });
const typed = (state: TuiState, text: string): TuiState => ({ ...state, editor: { ...state.editor, text, cursor: text.length } });
const act = (state: TuiState, action: Action): TuiState => reduce(state, action).state;
const queued = (state: TuiState, ...items: [string, string, boolean][]): TuiState =>
  act(state, { type: 'queueChanged', sessionId: SESSION, queue: items.map(([id, text, own]) => ({ id, text, own })) });

const mine: [string, string, boolean] = ['q1', 'use sqlite', true];
const theirs: [string, string, boolean] = ['q2', 'add a cache', false];

describe('the shared planner queue', () => {
  it('sends a prompt typed behind a turn to the daemon, for every client to see', () => {
    const { effects, state } = press(typed(turnRunning(), 'use sqlite'), 'enter');
    expect(effects).toEqual([{ type: 'queuePrompt', sessionId: SESSION, message: 'use sqlite' }]);
    expect(state.editor.text).toBe('');
    expect(state.queuedPrompts).toEqual([]);
  });

  it('does so behind another client\'s turn too, which this one sent no call for', () => {
    const { effects } = press(typed(turnRunning({ planner: 'idle' }), 'use sqlite'), 'enter');
    expect(effects).toEqual([{ type: 'queuePrompt', sessionId: SESSION, message: 'use sqlite' }]);
  });

  it('draws what another client queued', () => {
    const screen = render(queued(turnRunning(), mine, theirs)).join('\n');
    expect(screen).toContain('use sqlite');
    expect(screen).toContain('add a cache');
  });

  it('takes back this client\'s newest on Esc, leaving another\'s', () => {
    const { effects } = press(queued(turnRunning(), mine, theirs), 'escape');
    expect(effects).toEqual([{ type: 'unqueuePrompt', sessionId: SESSION, id: 'q1' }]);
  });

  it('arms the stop on Esc when only another client\'s prompt waits', () => {
    const { effects, state } = press(queued(turnRunning(), theirs), 'escape');
    expect(effects.map((e) => e.type)).toEqual(['disarmStop']);
    expect(state.stopArmed).toBe(true);
  });

  it('removes the newest prompt with ctrl-r, whoever queued it', () => {
    const { effects } = press(queued(turnRunning(), mine, theirs), 'ctrl-r');
    expect(effects).toEqual([{ type: 'unqueuePrompt', sessionId: SESSION, id: 'q2' }]);
  });

  it('sends everything queued now, with what is typed', () => {
    const { effects, state } = press(typed(queued(turnRunning(), mine, theirs), 'and now'), 'ctrl-s');
    expect(effects).toEqual([{ type: 'forceSendPlannerMessage', sessionId: SESSION, message: 'and now', queued: true }]);
    expect(state.sharedQueue).toEqual([]);
    expect(state.forceSendPending).toEqual({ text: 'use sqlite\nadd a cache\nand now' });
  });

  it('sends a queue another client\'s Stop left, with no turn running', () => {
    const idle = queued(turnRunning({ planner: 'idle', turnGate: NO_TURN }), mine);
    const { effects } = press(idle, 'ctrl-s');
    expect(effects).toEqual([{ type: 'forceSendPlannerMessage', sessionId: SESSION, message: '', queued: true }]);
  });

  it('puts what Stop gives back above the draft, and leaves another client\'s queued', () => {
    const stopped = reduce(typed(queued(turnRunning(), mine, theirs), '/stop'), { type: 'key', key: { name: 'enter' } }).state;
    const back = act(act(stopped, { type: 'promptsReturned', sessionId: SESSION, texts: ['use sqlite'] }), { type: 'queueChanged', sessionId: SESSION, queue: [{ id: 'q2', text: 'add a cache', own: false }] });
    expect(back.editor.text).toBe('use sqlite');
    expect(back.sharedQueue.map((p) => p.text)).toEqual(['add a cache']);
  });

  it('shares what it held before the daemon\'s turn was seen, once it is', () => {
    const early = press(typed(turnRunning({ turnGate: NO_TURN }), 'use sqlite'), 'enter').state;
    expect(early.queuedPrompts).toEqual([{ text: 'use sqlite' }]);

    const { state, effects } = reduce(early, { type: 'sessionMessage', sessionId: SESSION, message: { type: 'planner_turn_started', turnId: 't2', prompt: 'plan it' } });

    expect(effects).toEqual([{ type: 'queuePrompt', sessionId: SESSION, message: 'use sqlite' }]);
    expect(state.queuedPrompts).toEqual([]);
  });

  it('stays busy through a turn the daemon opened from the queue, whatever answers its own call late', () => {
    const settled = act(turnRunning(), { type: 'sessionMessage', sessionId: SESSION, message: { type: 'planner_turn_ended', turnId: 't1', outcome: 'message' } });
    const next = act(settled, { type: 'sessionMessage', sessionId: SESSION, message: { type: 'planner_turn_started', turnId: 't2', prompt: 'use sqlite', queued: true } });

    const late = act(next, { type: 'planUpdated', sessionId: SESSION, plan: { tasks: [] } });

    expect(late.planner).toBe('joined');
    expect(late.turnGate.open).toBe('t2');
    const done = act(late, { type: 'sessionMessage', sessionId: SESSION, message: { type: 'planner_turn_ended', turnId: 't2', outcome: 'message' } });
    expect(done.planner).toBe('idle');
  });

  it('forgets the queue when the session is left', () => {
    const left = act(queued(turnRunning(), mine), { type: 'sessionCleared', sessionId: SESSION });
    expect(left.sharedQueue).toEqual([]);
  });
});
