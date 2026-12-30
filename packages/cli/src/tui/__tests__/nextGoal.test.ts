import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import type { SessionMessage } from '@ordewell/core';
import { stripAnsi, style } from '../ansi';
import { reduce } from '../reducer';
import { render } from '../render';
import { initialState, type TuiState } from '../state';

/** The goal a merged run left, in the empty planner composer: the daemon says which, and → takes it. */

const GOAL = 'Take care of #1/F1: The Windows installer was not tested';

let wasEnabled: boolean;
beforeEach(() => { wasEnabled = style.enabled; style.enabled = false; });
afterEach(() => { style.enabled = wasEnabled; });

type Status = Extract<SessionMessage, { type: 'status_update' }>;
const hear = (state: TuiState, message: Status): TuiState => reduce(state, { type: 'runMessage', sessionId: 's1', message }).state;
const status = (nextGoal?: string, whatNext = nextGoal !== undefined): Status => ({ type: 'status_update', tasks: [], ...(nextGoal ? { nextGoal } : {}), ...(whatNext ? { whatNext } : {}) });
const offered = (over: Partial<TuiState> = {}): TuiState => hear(initialState({ rows: 24, cols: 100, sessionId: 's1', ...over }), status(GOAL));
const press = (state: TuiState, name: string, extra: { char?: string } = {}) => reduce(state, { type: 'key', key: { name, ...extra } });
const composer = (state: TuiState): string => stripAnsi(render(state).find((row) => stripAnsi(row).startsWith('❯')) ?? '').trimEnd();

describe('the empty composer after a merge that left nothing open', () => {
  it('asks what is next, and has tips only from then on', () => {
    const before = initialState({ rows: 24, cols: 100, sessionId: 's1' });
    expect(composer(before)).toBe('❯   Describe what you want to build, or type / for commands');
    const merged = hear(before, status(undefined, true));
    expect(composer(merged)).toBe('❯   What next?');
    expect(composer(hear(merged, status()))).toContain('Tip:');
  });
});

describe('the next goal in the empty composer', () => {
  it('stands where the tip does, and → puts it there to edit without sending it', () => {
    const state = offered();
    expect(composer(state)).toBe(`❯   Next (press →): ${GOAL}`);

    const taken = press(state, 'right');

    expect(taken.state.editor).toMatchObject({ text: GOAL, cursor: GOAL.length });
    expect(taken.effects).toEqual([]);
    expect(composer(taken.state)).toBe(`❯ ${GOAL}`);
  });

  it('is cut to one row on a narrow terminal, and shown with mouse capture off', () => {
    expect(composer(offered({ cols: 50 }))).toMatch(/^❯ {3}Next \(press →\): Take care of #1\/F1.*…$/);
    expect(composer(offered({ mouseCapture: false }))).toContain(GOAL);
  });

  it('gives way to what the person types, where → only moves the caret', () => {
    const typed = press(offered(), 'char', { char: 'x' }).state;
    expect(composer(typed)).toBe('❯ x');
    expect(press(typed, 'right').state.editor.text).toBe('x');
  });

  it('is gone as soon as a message is sent, before the daemon says so', () => {
    const typed = press(offered(), 'char', { char: 'x' }).state;
    const sent = press(typed, 'enter').state;
    expect(sent.editor.text).toBe('');
    expect(composer(sent)).not.toContain('Next');
    expect(press(sent, 'right').state.editor.text).toBe('');
  });

  it('goes with the status that no longer names it, and the tip is back', () => {
    const state = hear(offered(), status());
    expect(composer(state)).toContain('Tip:');
    expect(press(state, 'right').state.editor.text).toBe('');
  });
});
