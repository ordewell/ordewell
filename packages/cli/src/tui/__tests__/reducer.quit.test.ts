import { describe, it, expect } from 'vitest';
import { initialState, reduce } from '../reducer';
import { render } from '../render';
import type { TuiState } from '../state';
import type { Key } from '../keys';

/**
 * Quitting a TUI whose daemon outlives it (ADR-0084 M7): a live run is asked
 * about, and kept by default. Where its daemon dies with it (Windows) the
 * question is whether to quit at all, and the default is not to.
 */

const press = (state: TuiState, key: Key) => reduce(state, { type: 'key', key });

function typed(state: TuiState, text: string) {
  return press({ ...state, editor: { ...state.editor, text, cursor: text.length } }, { name: 'enter' });
}

const screen = (state: TuiState): string =>
  // eslint-disable-next-line no-control-regex
  render({ ...state, rows: 24, cols: 100 }).join('\n').replace(/\x1b\[[0-9;]*m/g, '');

const QUITS: Array<[string, (state: TuiState) => ReturnType<typeof reduce>]> = [
  ['ctrl-c', (s) => press(s, { name: 'ctrl-c' })],
  ['ctrl-d', (s) => press(s, { name: 'ctrl-d' })],
  ['/quit', (s) => typed(s, '/quit')],
];

/** The question on screen, as a quit during a live run leaves it. */
function asked(): TuiState {
  const checking = press(initialState({ quitAsks: 'keep' }), { name: 'ctrl-c' });
  return reduce(checking.state, { type: 'quitChecked', live: true }).state;
}

describe.each(QUITS)('quitting with %s', (_name, quit) => {
  it('exits at once when its daemon is another machine\'s', () => {
    const { state, effects } = quit(initialState({ quitAsks: false }));
    expect(state.exiting).toBe(true);
    expect(effects).toEqual([{ type: 'exit' }]);
  });

  it.each(['keep', 'stop'] as const)('first asks the daemon whether a run is live, to %s it', (quitAsks) => {
    const { state, effects } = quit(initialState({ quitAsks }));
    expect(state.exiting).toBe(false);
    expect(effects).toEqual([{ type: 'checkQuit' }]);
  });
});

describe('the daemon\'s answer', () => {
  it('quits as before with no live run', () => {
    const { state, effects } = reduce(initialState({ quitAsks: 'keep' }), { type: 'quitChecked', live: false });
    expect(state.exiting).toBe(true);
    expect(state.keepRunOnExit).toBe(false);
    expect(effects).toEqual([{ type: 'exit' }]);
  });

  it('asks what to do with a live run, keeping it by default', () => {
    const state = asked();
    expect(state.exiting).toBe(false);
    expect(screen(state)).toContain('Keep running in the background, or stop the run?');
    expect(screen(state)).toContain('❯ 1. Keep running in the background');
    expect(screen(state)).toContain('2. Stop the run');
  });

  it('keeps the run on enter', () => {
    const { state } = press(asked(), { name: 'enter' });
    expect(state.exiting).toBe(true);
    expect(state.keepRunOnExit).toBe(true);
  });

  it.each<[string, Key[]]>([
    ['its number', [{ name: 'char', char: '2' }]],
    ['down and enter', [{ name: 'down' }, { name: 'enter' }]],
  ])('stops the run when picked by %s', (_how, keys) => {
    const state = keys.reduce((current, key) => press(current, key).state, asked());
    expect(state.exiting).toBe(true);
    expect(state.keepRunOnExit).toBe(false);
  });

  it.each(['escape', 'ctrl-c'] as const)('stays in the TUI on %s', (name) => {
    const { state, effects } = press(asked(), { name });
    expect(state.overlay).toBeNull();
    expect(state.exiting).toBe(false);
    expect(effects).toEqual([]);
  });

  it('leaves a request that came meanwhile on screen to be answered', () => {
    const approval = { kind: 'approval' as const, request: { id: 'a1', kind: 'shell_command' as const, subject: 'npm test', scope: 'npm test' } };
    const { state } = reduce(initialState({ quitAsks: 'keep', overlay: approval }), { type: 'quitChecked', live: true });
    expect(state.overlay).toEqual(approval);
    expect(state.exiting).toBe(false);
  });
});

describe('where the daemon goes with the TUI (Windows)', () => {
  const askedToStop = (): TuiState => reduce(press(initialState({ quitAsks: 'stop' }), { name: 'ctrl-c' }).state, { type: 'quitChecked', live: true }).state;

  it('says quitting stops the run and how to resume it, and stays by default', () => {
    const shown = screen(askedToStop());
    expect(shown).toContain('Quitting stops the run. Open this plan again and /resume-run picks up what was cut off.');
    expect(shown).toContain('❯ 1. Stay');
    expect(shown).toContain('2. Stop the run');
    expect(shown).not.toContain('background');
  });

  it.each<[string, Key]>([['enter', { name: 'enter' }], ['a second ctrl-c', { name: 'ctrl-c' }], ['escape', { name: 'escape' }]])('stays on %s', (_how, key) => {
    const { state, effects } = press(askedToStop(), key);
    expect(state.overlay).toBeNull();
    expect(state.exiting).toBe(false);
    expect(effects).toEqual([]);
  });

  it('stops the run and quits when that is picked', () => {
    const { state, effects } = press(askedToStop(), { name: 'char', char: '2' });
    expect(state).toMatchObject({ exiting: true, keepRunOnExit: false });
    expect(effects).toEqual([{ type: 'exit' }]);
  });
});

describe('rejoining the daemon an earlier TUI left', () => {
  it('opens its session as one it rejoined', () => {
    const { effects } = reduce(initialState(), { type: 'rejoin', sessionId: 'session-left' });
    expect(effects).toEqual([{ type: 'loadSession', sessionId: 'session-left', rejoined: true }]);
  });
});
