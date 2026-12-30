import { beforeAll, describe, expect, it } from 'vitest';
import { RUN_SETTINGS_DEFAULTS, type IsolationPreview, type LastGoal } from '@ordewell/core';
import { initialState, reduce, type Action } from '../reducer';
import { render } from '../render';
import { stripAnsi, style, width } from '../ansi';
import type { TuiState } from '../state';

beforeAll(() => { style.enabled = false; });

const READY: IsolationPreview = { status: 'ready', repos: [{ path: '.', head: { kind: 'branch', branch: 'main', commit: 'a1b2c3d' }, dirty: false }], shared: [], code: true };
const DIRTY: IsolationPreview = { ...READY, status: 'dirty', repos: [{ ...READY.repos[0], dirty: true }] };
const LAST: LastGoal = { sessionId: 'session-1', goal: 'Add rate limiting to the public API', done: 4, total: 4, passed: true, merge: 'unmerged' };

/** A launch once the daemon has answered everything but the last goal. */
const launched = (over: Partial<TuiState> = {}): TuiState => initialState({
  rows: 40, cols: 100, workspace: '/work/api', plannerKnown: true, runnersKnown: true, providersKnown: true, plannerProvider: 'claude-code',
  runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }], runSettings: { ...RUN_SETTINGS_DEFAULTS }, runSettingsKnown: true, isolationPreview: READY, ...over,
});
const frame = (state: TuiState): string[] => render(state).map(stripAnsi).map((line) => line.trimEnd());
const text = (state: TuiState): string => frame(state).join('\n');
const key = (name: string, char?: string): Action => ({ type: 'key', key: { name, ...(char ? { char } : {}) } });
const typed = (state: TuiState, words: string): TuiState => [...words].reduce((next, char) => reduce(next, key('char', char)).state, state);
const loaded = (last: LastGoal | null): Action => ({ type: 'lastGoalLoaded', last });
const TRY = 'For example · Tab fills one in';
const FIRST = 'Review this project and list the five riskiest places. Change no files.';

describe('the start screen before any run', () => {
  it('is the question, who plans, goals to try and the folder, over the invitation to describe one', () => {
    const lines = frame(launched()).filter(Boolean);
    expect(lines.slice(lines.indexOf('What would you like to build?'))).toEqual([
      'What would you like to build?',
      'Planner: Claude Code · agent default',
      TRY,
      `  ${FIRST}`,
      '  Add tests for the part of this project that has the fewest',
      '  Bring the README up to date with what the code does',
      expect.stringMatching(/^\/work\/api · v/),
      '❯   Describe what you want to build, or type / for commands',
      '/help · tab example · ctrl-c quit',
    ]);
  });
});

describe('what the start screen says to know', () => {
  const act = { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act' as const, autorun: true };

  it('comes below the goals to try, in the words every surface shares', () => {
    const lines = frame(launched({ isolationPreview: DIRTY, runSettings: act, autonomous: true }));
    const at = (words: string): number => lines.findIndex((line) => line.includes(words));
    const warned = at('Autorun and Full autonomy are on: plans start and agents work without asking. Change in /settings.');
    expect(warned).toBeGreaterThan(at('Bring the README'));
    expect(at('Uncommitted changes on main. A run starts from your last commit, without them.')).toBeGreaterThan(warned);
  });

  it('follows the supervisor\'s level, and is quiet about a clean folder', () => {
    expect(text(launched({ isolationPreview: DIRTY }))).toContain('Uncommitted changes on main. A run will ask you how to start.');
    expect(text(launched({ isolationPreview: DIRTY, runSettingsKnown: false }))).not.toContain('A run ');
    expect(text(launched())).not.toMatch(/Uncommitted|Autorun|autonomy/);
  });
});

describe('the start screen while every agent is signed out', () => {
  it('ends on how to sign in, with no goal to try that nothing could plan', () => {
    const auth = { state: 'signed-out' as const, signIn: { runner: 'claude-code' as const, label: 'Claude Code', login: ['claude', 'auth', 'login'] } };
    const out = launched({ runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true, auth }] });
    expect(text(out)).toContain('Claude Code is not signed in.');
    expect(text(out)).not.toContain(TRY);
    expect(text({ ...out, runners: [...out.runners, { id: 'codex', name: 'Codex', enabled: true }] })).toContain(TRY);
  });
});

describe('the start screen for someone who comes back', () => {
  it('names the last goal, how far it came and that it is not merged, and Enter opens it', () => {
    const { state } = reduce(launched(), loaded(LAST));
    expect(frame(state)).toContain('Last: Add rate limiting to the public API · 4 of 4 passed, not merged · Enter to open');

    const opened = reduce(state, key('enter'));
    expect(opened.effects).toEqual([{ type: 'loadSession', sessionId: 'session-1' }]);
    // A second Enter while it loads opens nothing twice.
    expect(reduce(opened.state, key('enter')).effects).toEqual([]);
    expect(text(opened.state)).toContain('4 of 4 passed, not merged · Opening…');
  });

  it('keeps a goal sent while the last session opens, and offers the line again when that fails', () => {
    const opening = reduce(reduce(launched(), loaded(LAST)).state, key('enter')).state;
    const sent = reduce(typed(opening, 'fix'), key('enter'));
    expect(sent.effects).toEqual([]);
    expect(sent.state.editor.text).toBe('fix');

    // Nor does /new let one in ahead of the load, which would then take the screen from it.
    const fresh = reduce(typed(opening, '/new'), key('enter'));
    expect(fresh.effects).toEqual([]);
    expect(fresh.state.openingLast).toBe(true);
    expect(text(reduce(opening, { type: 'loadAbandoned' }).state)).toContain('Enter to open');

    const failed = reduce(opening, { type: 'failed', message: 'Held by another window' }).state;
    expect(text(failed)).toContain('Enter to open');
    expect(reduce(failed, key('enter')).effects).toEqual([{ type: 'loadSession', sessionId: 'session-1' }]);
  });

  it('opens nothing on Enter once what was said since has scrolled the line away', () => {
    let { state } = reduce(launched({ cols: 80, rows: 24 }), loaded(LAST));
    for (let i = 0; i < 12; i += 1) ({ state } = reduce(state, { type: 'notice', message: `Notice ${i}` }));
    expect(text(state)).not.toContain('Enter to open');
    expect(reduce(state, key('enter')).effects).toEqual([]);
  });

  it('keeps the line under a draft when its session is deleted, until the composer is empty', () => {
    const typing = typed(reduce(launched(), loaded(LAST)).state, 'a');
    const gone = reduce(typing, { type: 'sessionDeleted', sessionId: 'session-1' });
    expect(gone.effects).toEqual([{ type: 'loadLastGoal' }]);
    expect(frame(gone.state)).toEqual(frame(typing));
    const answered = reduce(gone.state, loaded(null)).state;
    expect(frame(answered)).toEqual(frame(typing));
    expect(text(reduce(answered, key('backspace')).state)).not.toContain('Last:');
  });

  it('says nothing before the answer, nor where there is no session', () => {
    expect(text(launched())).not.toContain('Last:');
    expect(text(reduce(launched(), loaded(null)).state)).not.toContain('Last:');
    expect(reduce(launched(), key('enter')).effects).toEqual([]);
  });

  it('keeps every line where it was while a goal is typed, and stops offering Enter', () => {
    const before = reduce(launched(), loaded(LAST)).state;
    const after = typed(before, 'fix');
    const at = (state: TuiState, words: string): number => frame(state).findIndex((line) => line.includes(words));
    for (const words of ['What would you like', 'Planner: Claude Code', 'Last: Add rate', '/work/api', FIRST, 'Bring the README', '/help']) expect(at(after, words)).toBe(at(before, words));
    expect(text(after)).not.toContain('Enter to open');
    expect(reduce(after, key('enter')).effects).toEqual([{ type: 'startConversation', goal: 'fix' }]);
  });

  it('holds an answer that comes while a goal is typed until the composer is empty', () => {
    const typing = typed(launched(), 'a');
    const answered = reduce(typing, loaded(LAST));
    expect(frame(answered.state)).toEqual(frame(typing));
    const emptied = reduce(answered.state, key('backspace'));
    expect(emptied.effects).toEqual([]);
    expect(text(emptied.state)).toContain('Last: Add rate limiting');
  });

  it('shows an answer held back for an attached file once the file is taken off', () => {
    const attached = launched({ composerFiles: [{ name: 'a.png' } as unknown as TuiState['composerFiles'][number]] });
    const held = reduce(attached, loaded(LAST)).state;
    expect(text(held)).not.toContain('Last:');
    expect(text(reduce(held, key('escape')).state)).toContain('Last: Add rate limiting');
  });

  it.each([24, 32, 44, 60, 80])('holds at %i columns, with the facts and the key whole', (cols) => {
    const { state } = reduce(launched({ cols, rows: 60 }), loaded(LAST));
    for (const line of render(state)) expect(width(line)).toBeLessThanOrEqual(cols);
    const flat = text(state).replace(/\s+/g, ' ');
    expect(flat).toContain('Last: ');
    expect(flat).toContain('4 of 4 passed, not merged');
    expect(flat).toContain('Enter to open');
  });

  it.each([[80, 24], [60, 20], [44, 24]])('shows both the last goal and the uncommitted changes at %i by %i', (cols, rows) => {
    const { state } = reduce(launched({ cols, rows, isolationPreview: DIRTY }), loaded(LAST));
    const flat = text(state).replace(/\s+/g, ' ');
    expect(flat).toContain('Enter to open');
    expect(flat).toContain('Uncommitted changes on main.');
  });

  it('strips what a goal could draw with', () => {
    const { state } = reduce(launched(), loaded({ ...LAST, goal: '\u001b[2J\u001b]0;owned\u0007Wipe' }));
    for (const drawn of ['\u001b[2J', '\u001b]0;']) expect(render(state).join('')).not.toContain(drawn);
  });

  it('forgets the line with the session it leaves, and reads again when the named one is deleted', () => {
    const inSession = { ...reduce(launched(), loaded(LAST)).state, sessionId: 'session-2' };
    expect(text(inSession)).not.toContain('Last:');
    const left = reduce(inSession, { type: 'sessionDeleted', sessionId: 'session-2' });
    expect(left.state.lastGoal).toBeUndefined();

    const gone = reduce(reduce(launched(), loaded(LAST)).state, { type: 'sessionDeleted', sessionId: 'session-1' });
    expect(text(gone.state)).not.toContain('Last:');
    expect(gone.effects).toEqual([{ type: 'loadLastGoal' }]);
  });
});

describe('the start screen\'s example goals', () => {
  it('lists three, which Tab puts in the composer one after the other and nothing starts', () => {
    const start = launched();
    expect(text(start)).toContain(TRY);
    expect(text(start)).toContain(FIRST);
    expect(text(start)).toContain('tab example');

    const one = reduce(start, key('tab'));
    expect(one.effects).toEqual([]);
    expect(one.state.editor.text).toBe(FIRST);
    expect(frame(one.state)).toContain(`› ${FIRST}`);
    const texts = [one.state.editor.text];
    let { state } = one;
    for (let i = 0; i < 3; i += 1) { ({ state } = reduce(state, key('tab'))); texts.push(state.editor.text); }
    expect(new Set(texts).size).toBe(3);
    expect(texts[3]).toBe(FIRST);
    expect(reduce(one.state, key('enter')).effects).toEqual([{ type: 'startConversation', goal: FIRST }]);
  });

  it('stays while the user types, without the key that then leaves their words alone', () => {
    const typing = text(typed(launched(), 'x'));
    expect(typing).toContain(FIRST);
    expect(typing).toContain('For example');
    expect(typing).not.toContain('Tab fills');
    const changed = typed(reduce(launched(), key('tab')).state, '!');
    expect(text(changed)).not.toContain('Tab fills');
    expect(reduce(changed, key('tab')).state.editor.text).toBe(`${FIRST}!`);
  });

  it('offers an empty folder other goals, and none while the folder is unread or nothing can plan', () => {
    const empty = text(launched({ isolationPreview: { status: 'no-repo', repos: [], shared: [], emptyFolder: true } }));
    expect(empty).toContain('Build a command-line to-do list');
    expect(empty).not.toMatch(/\btests?\b/);
    expect(empty).not.toContain('Review this project');
    expect(text(launched({ isolationPreview: null }))).not.toContain(TRY);
    expect(text(launched({ runners: [] }))).not.toContain(TRY);
  });

  it('moves nothing above them when the goals arrive', () => {
    for (let rows = 10; rows <= 50; rows += 1) {
      // A session on its way has the same welcome and offers no goals.
      const without = frame(launched({ rows, sessionId: 'session-1' })).slice(0, -3);
      const goals = frame(launched({ rows })).slice(0, -3);
      const planner = without.findIndex((line) => line.startsWith('Planner:'));
      if (planner >= 0) expect(goals.slice(0, planner + 1)).toEqual(without.slice(0, planner + 1));
    }
  });

  it('gives way on a short terminal to everything else on the screen', () => {
    for (let rows = 10; rows <= 40; rows += 1) {
      const lines = frame(launched({ rows, isolationPreview: DIRTY }));
      expect(lines).toHaveLength(rows);
      const listed = lines.filter((line) => line.includes(FIRST) || line.includes(TRY) || line.includes('Tab fills in an example goal.'));
      // Listed at all, the whole welcome is on screen with it.
      if (listed.length > 0) expect(lines.join('\n')).toContain('What would you like to build?');
    }
  });
});
