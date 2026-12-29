import { describe, it, expect } from 'vitest';
import { RUN_SETTINGS_DEFAULTS, SUBPLANNER_CHILD, SUBPLANNER_SCOPE } from '@ordewell/core';
import { initialState, reduce, type Step } from '../reducer';
import { render } from '../render';
import { stripAnsi } from '../ansi';
import type { StepperState } from '../reducers/stepper';
import type { TuiState } from '../state';
import { lastMessage } from './chat';

const key = (name: string, char?: string) => ({ type: 'key' as const, key: { name, char } });
const press = (state: TuiState, name: string, char?: string): Step => reduce(state, key(name, char));
const typed = (state: TuiState, text: string): Step =>
  reduce({ ...state, focus: 'chat', editor: { ...state.editor, text, cursor: text.length } }, key('enter'));

const base = (over: Partial<TuiState> = {}): TuiState => initialState({
  sessionId: 's1', rows: 40, cols: 120, autonomous: true, maxParallel: 5, delegationOffered: true,
  runSettings: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'watch', supervisorRetryLimit: 2, wakeUpReadBudget: 12 },
  ...over,
});

function stepper(state: TuiState): StepperState {
  if (state.overlay?.kind !== 'stepper') throw new Error(`expected the stepper, got ${state.overlay?.kind ?? 'none'}`);
  return state.overlay.stepper;
}
/** The step on screen and its value: the highlighted row of a list, the typed digits of a number. */
const onScreen = (state: TuiState): { step: string; highlighted: string | undefined } => {
  const s = stepper(state);
  return { step: s.trail.find((t) => t.active)?.label ?? '', highlighted: s.entry?.text ?? s.items[s.index]?.label };
};

function type(state: TuiState, text: string): TuiState {
  return [...text].reduce((s, char) => {
    const { state: next, effects } = press(s, 'char', char);
    expect(effects).toEqual([]);
    return next;
  }, state);
}

/** Presses each key in turn, failing the test if any of them asks the runtime to do something. */
function walk(state: TuiState, ...names: string[]): TuiState {
  return names.reduce((s, name) => {
    const { state: next, effects } = press(s, name);
    expect(effects).toEqual([]);
    return next;
  }, state);
}

const marked = (state: TuiState): string | undefined => stepper(state).items.find((i) => i.selected)?.label;
const save = (run: object, message: string, extra: object = {}) =>
  ({ type: 'saveSettings', run, ...extra, message, sessionId: 's1' });

describe('trace export in /settings', () => {
  it('enables trace export beside Parallel', () => {
    const target = walk(typed(base({ traces: { enabled: false, port: 4318, path: '/v1/traces' } }), '/settings').state, ...Array<string>(6).fill('tab'));
    expect(onScreen(target)).toEqual({ step: 'Send run traces to a local receiver', highlighted: 'Off' });
    const enabled = press(walk(target, 'up'), 'enter');
    expect(enabled.effects).toEqual([save({}, 'Settings: Traces http://127.0.0.1:4318/v1/traces', { traces: { enabled: true } })]);
    expect(marked(enabled.state)).toBe('On');
  });

  it('loads the daemon value and saves only valid edits, defaults and Off', () => {
    const loaded = reduce(base(), {
      type: 'settingsLoaded', sessionId: 's1', read: 1,
      settings: { traces: { enabled: true, port: 14318, path: '/collector' } },
    }).state;
    const target = walk(typed(loaded, '/settings').state, ...Array<string>(6).fill('tab'));
    expect(marked(target)).toBe('On');
    const port = walk(target, 'tab');
    expect(onScreen(port)).toEqual({ step: 'Port', highlighted: '14318' });
    const invalid = walk(type(port, '0'), 'enter');
    expect(stripAnsi(render(invalid).join('\n'))).toContain('1 to 65535.');
    const reset = press(walk(invalid, 'ctrl-u'), 'enter');
    expect(reset.effects[0]).toMatchObject({ traces: { port: 4318 } });
    const path = walk(reset.state, 'tab');
    expect(onScreen(path)).toEqual({ step: 'Path', highlighted: '/collector' });
    const edit = press(type(path, '/other'), 'enter');
    expect(edit.effects[0]).toMatchObject({ traces: { path: '/other' } });
    const off = press(walk(edit.state, 'shift-tab', 'shift-tab', 'down'), 'enter');
    expect(off.effects[0]).toMatchObject({ traces: { enabled: false } });
    expect(marked(off.state)).toBe('Off');
    expect(onScreen(walk(off.state, 'tab')).step).toBe('Connectors');
  });
});

describe('the session\'s own run settings', () => {
  it('drops an answer for a session the user has left, however new the read', () => {
    const onB = base({ sessionId: 'b', settingsRead: 2, runSettings: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' } });

    const lateForA = reduce(onB, {
      type: 'settingsLoaded', sessionId: 'a', read: 3,
      settings: { run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act' } },
    });
    expect(lateForA.state.runSettings.supervisorLevel).toBe('off');

    const forB = reduce(onB, {
      type: 'settingsLoaded', sessionId: 'b', read: 3,
      settings: { run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'watch' } },
    });
    expect(forB.state.runSettings.supervisorLevel).toBe('watch');
  });

  it('does not let an answer for the session left behind drop the current session\'s read', () => {
    const onB = base({ sessionId: 'b', settingsRead: 1, runSettingsRead: 1, runSettings: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' } });

    const oldForA = reduce(onB, { type: 'settingsLoaded', sessionId: 'a', read: 5, settings: {} });
    expect(oldForA.state.runSettingsRead).toBe(1);

    const currentForB = reduce(oldForA.state, {
      type: 'settingsLoaded', sessionId: 'b', read: 2,
      settings: { run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act' } },
    });
    expect(currentForB.state.runSettings.supervisorLevel).toBe('act');
  });

  // A /planner pick, key or allowlist write answers with no session's run, so
  // it cannot raise the session's run watermark; it still outranks every read
  // started before it.
  it('keeps a write over an older read that answers after it, without dropping the run values that read carries', () => {
    const onS1 = base({
      orchestratorModel: 'old', plannerProvider: 'claude-code', settingsRead: 2, runSettingsRead: 2,
      runSettings: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' },
    });

    const written = reduce(onS1, {
      type: 'settingsLoaded', read: 4,
      settings: { maxParallel: 8, orchestratorModel: 'NEW', aiProvider: 'codex', run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'act' } },
    }).state;
    expect(written.maxParallel).toBe(8);
    expect(written.runSettings.supervisorLevel).toBe('off');

    const olderRead = reduce(written, {
      type: 'settingsLoaded', read: 3, sessionId: 's1',
      settings: { maxParallel: 3, orchestratorModel: 'old', aiProvider: 'claude-code', run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'watch' } },
    }).state;
    expect(olderRead.maxParallel).toBe(8);
    expect(olderRead.runSettings.supervisorLevel).toBe('watch');
    // A write that names no session set the default alone (ADR-0085): the session's own planner, read for it, is the one shown.
    expect(olderRead).toMatchObject({ orchestratorModel: 'old', plannerProvider: 'claude-code' });
  });
});

const LOW = 'Under 30M tokens, a subplanner may stop to ask you before it gets much done.';
const HINT = "Covers it and everything it starts. When it's reached, work pauses and Ordewell asks you.";

describe('/settings', () => {
  it('says which values belong to this session and which apply to every session', () => {
    const open = typed(base(), '/settings').state;
    const hint = stepper(open).definition.hint ?? '';
    expect(hint).toContain('Supervisor, automerge and autorun: this session');
    expect(hint).toContain('Autonomy and Parallel: every session');

    const ask = press(walk(open, 'tab', 'down'), 'enter');
    expect(ask.state.overlay).toMatchObject({ kind: 'confirm' });
    const note = ask.state.overlay?.kind === 'confirm' ? ask.state.overlay.note : '';
    expect(note).toContain("this session's run now");
    expect(note).toContain('default for new');
  });

  it('opens on Autonomy and pre-selects every current value', () => {
    let state = typed(base({ autonomous: false, maxParallel: 3 }), '/settings').state;
    const seen: { step: string; highlighted: string | undefined }[] = [];
    for (let i = 0; i < 6; i += 1) {
      seen.push(onScreen(state));
      state = press(state, 'tab').state;
    }
    expect(seen).toEqual([
      { step: 'Autonomy', highlighted: 'Guarded' },
      { step: 'Supervisor', highlighted: 'Watch' },
      { step: 'Supervisor retries', highlighted: '2' },
      { step: 'Automerge', highlighted: 'Off' },
      { step: 'Autorun', highlighted: 'Off' },
      { step: 'Parallel', highlighted: '3' },
    ]);
  });

  it('has no Supervisor reads step, at Watch, Off or Act, including after switching level with the panel open', () => {
    const labels = (state: TuiState): string[] => stepper(state).trail.map((t) => t.label);
    const watch = typed(base(), '/settings').state;
    expect(labels(watch)).toEqual(['Autonomy', 'Supervisor', 'Supervisor retries', 'Automerge', 'Autorun', 'Parallel', 'Connectors', 'Subplanners', 'Limit', 'Depth']);
    expect(labels(watch)).not.toContain('Supervisor reads');

    const off = press(walk(watch, 'tab', 'up'), 'enter').state;
    expect(labels(off)).toEqual(['Autonomy', 'Supervisor', 'Automerge', 'Autorun', 'Parallel', 'Connectors', 'Subplanners', 'Limit', 'Depth']);
    expect(labels(off)).not.toContain('Supervisor reads');

    const asked = press(walk(watch, 'tab', 'down'), 'enter');
    expect(asked.state.overlay).toMatchObject({ kind: 'confirm', message: 'Settings: Supervisor Act' });
    const act = press(asked.state, 'enter').state;
    expect(act.runSettings.supervisorLevel).toBe('act');
    expect(labels(act)).toContain('Supervisor retries');
    expect(labels(act)).not.toContain('Supervisor reads');

    const offAgain = press(walk(act, 'up', 'up'), 'enter').state;
    expect(offAgain.runSettings.supervisorLevel).toBe('off');
    expect(labels(offAgain)).not.toContain('Supervisor reads');
  });

  it('enter saves the choice at once and stays on the step, marked as the current value', () => {
    const { state, effects } = press(walk(typed(base(), '/settings').state, 'down'), 'enter');
    expect(effects).toEqual([save({}, 'Settings: Autonomy Guarded', { autonomous: false })]);
    expect(state.autonomous).toBe(false);
    expect(onScreen(state)).toEqual({ step: 'Autonomy', highlighted: 'Guarded' });
    expect(marked(state)).toBe('Guarded');
  });

  it('shows a saved value in the header and when the step is visited again', () => {
    const atAutomerge = walk(typed(base(), '/settings').state, 'tab', 'tab', 'tab', 'up');
    const { state, effects } = press(atAutomerge, 'enter');
    expect(effects).toEqual([save({ mergeAtGatesAutomatically: true }, 'Settings: Automerge on')]);
    expect(state.runSettings.mergeAtGatesAutomatically).toBe(true);
    const next = walk(state, 'right');
    expect(stepper(next).trail.find((t) => t.label === 'Automerge')?.value).toBe('On');
    const back = walk(next, 'left');
    expect(onScreen(back)).toEqual({ step: 'Automerge', highlighted: 'On' });
    expect(marked(back)).toBe('On');
  });

  it('keeps the saved value when the daemon answers with it', () => {
    const saved = press(walk(typed(base(), '/settings').state, 'tab', 'tab', 'tab', 'up'), 'enter').state;
    const run = { ...saved.runSettings, mergeAtGatesAutomatically: true };
    const { state } = reduce(saved, { type: 'settingsLoaded', settings: { run } });
    expect(onScreen(state)).toEqual({ step: 'Automerge', highlighted: 'On' });
    expect(marked(state)).toBe('On');
  });

  it("leaves the highlight where the user moved it when the daemon's answer lands", () => {
    const saved = press(walk(typed(base(), '/settings').state, 'tab', 'up'), 'enter').state;
    const moved = walk(saved, 'down');
    expect(onScreen(moved).highlighted).toBe('Watch');
    const run = { ...moved.runSettings, supervisorLevel: 'off' as const };
    const { state } = reduce(moved, { type: 'settingsLoaded', settings: { run } });
    expect(onScreen(state).highlighted).toBe('Watch');
    expect(marked(state)).toBe('Off');
  });

  it('esc keeps every choice already saved and undoes nothing', () => {
    const saved = press(walk(typed(base(), '/settings').state, 'down'), 'enter').state;
    const { state, effects } = press(walk(saved, 'tab', 'tab', 'tab', 'up'), 'escape');
    expect(effects).toEqual([]);
    expect(state.overlay).toBeNull();
    expect(state.autonomous).toBe(false);
    expect(state.runSettings.mergeAtGatesAutomatically).toBe(false);
  });

  it('saves nothing for a row highlighted or a number typed without enter', () => {
    const highlighted = press(walk(typed(base(), '/settings').state, 'down'), 'escape');
    expect(highlighted.effects).toEqual([]);
    expect(highlighted.state.autonomous).toBe(true);
    const typedOnly = press(type(walk(typed(base(), '/settings').state, ...Array<string>(5).fill('tab')), '9'), 'escape');
    expect(typedOnly.effects).toEqual([]);
    expect(typedOnly.state.maxParallel).toBe(5);
  });

  it('saves nothing and says nothing when enter keeps the current value', () => {
    const open = typed(base(), '/settings').state;
    const { state, effects } = press(open, 'enter');
    expect(effects).toEqual([]);
    expect(lastMessage(state)).toEqual(lastMessage(open));
    expect(onScreen(state).step).toBe('Autonomy');
  });

  it('hides the supervisor retries step as soon as the supervisor is saved Off', () => {
    const atOff = typed(base({ runSettings: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' } }), '/settings').state;
    expect(stepper(atOff).trail.map((t) => t.label)).toEqual(['Autonomy', 'Supervisor', 'Automerge', 'Autorun', 'Parallel', 'Connectors', 'Subplanners', 'Limit', 'Depth']);

    const { state, effects } = press(walk(typed(base(), '/settings').state, 'tab', 'up'), 'enter');
    expect(effects).toEqual([save({ supervisorLevel: 'off' }, 'Settings: Supervisor Off')]);
    expect(stepper(state).trail.map((t) => t.label)).toEqual(['Autonomy', 'Supervisor', 'Automerge', 'Autorun', 'Parallel', 'Connectors', 'Subplanners', 'Limit', 'Depth']);
    expect(onScreen(state).step).toBe('Supervisor');
    expect(onScreen(walk(state, 'right')).step).toBe('Automerge');
  });

  it('asks before Act, as the old /supervisor act did, and returns to the step once confirmed', () => {
    const asked = press(walk(typed(base(), '/settings').state, 'tab', 'down'), 'enter');
    expect(asked.effects).toEqual([]);
    expect(asked.state.overlay).toMatchObject({ kind: 'confirm', message: 'Settings: Supervisor Act' });

    const confirmed = press(asked.state, 'enter');
    expect(confirmed.effects).toEqual([save({ supervisorLevel: 'act' }, 'Settings: Supervisor Act')]);
    expect(onScreen(confirmed.state)).toEqual({ step: 'Supervisor', highlighted: 'Act' });
    expect(marked(confirmed.state)).toBe('Act');
  });

  it('returns to the step with the old value when Act is declined', () => {
    const asked = press(walk(typed(base(), '/settings').state, 'tab', 'down'), 'enter').state;
    const declined = press(asked, 'escape');
    expect(declined.effects).toEqual([]);
    expect(onScreen(declined.state)).toEqual({ step: 'Supervisor', highlighted: 'Watch' });
    expect(marked(declined.state)).toBe('Watch');
    expect(declined.state.runSettings.supervisorLevel).toBe('watch');
  });

  it('asks before Autorun on, and returns to the step either way', () => {
    const atAutorun = walk(typed(base(), '/settings').state, ...Array<string>(4).fill('tab'), 'up');
    const asked = press(atAutorun, 'enter');
    expect(asked.state.overlay).toMatchObject({ kind: 'confirm', message: 'Settings: Autorun on' });

    const confirmed = press(asked.state, 'enter');
    expect(confirmed.effects).toEqual([save({ autorun: true }, 'Settings: Autorun on')]);
    expect(marked(confirmed.state)).toBe('On');
    expect(onScreen(confirmed.state).step).toBe('Autorun');

    const declined = press(asked.state, 'escape');
    expect(marked(declined.state)).toBe('Off');
    expect(onScreen(declined.state).step).toBe('Autorun');
  });

  describe('Subplanners', () => {
    const off = () => base({ runSettings: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'watch', delegationTokens: 0 } });
    const atSubplanners = (state: TuiState = off()) => walk(typed(state, '/settings').state, ...Array<string>(7).fill('tab'));
    const withBudget = (over: Partial<typeof RUN_SETTINGS_DEFAULTS>) => base({ runSettings: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'watch', delegationTokens: 0, ...over } });
    const hint = (state: TuiState): string => {
      const at = stepper(state).definition.steps[stepper(state).current];
      return at.hintFor?.(state) ?? at.hint ?? '';
    };
    const note = (state: TuiState): string => (state.overlay?.kind === 'confirm' ? state.overlay.note ?? '' : '');

    it('is no step at all where the daemon does not offer it, whatever budget is stored', () => {
      const labels = (state: TuiState): string[] => stepper(state).trail.map((t) => t.label);
      const hidden = typed(base({ delegationOffered: false, runSettings: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'watch', delegationTokens: 100, delegationBudget: 100 } }), '/settings').state;
      expect(labels(hidden)).toEqual(['Autonomy', 'Supervisor', 'Supervisor retries', 'Automerge', 'Autorun', 'Parallel', 'Connectors']);
      expect(JSON.stringify(stepper(hidden).definition.hint)).not.toMatch(/subplanner/i);
    });

    it('learns whether the daemon offers it from each settings answer, and takes it back when it stops', () => {
      const answer = (delegationOffered?: boolean) => reduce(base({ delegationOffered: false }), {
        type: 'settingsLoaded', settings: { run: RUN_SETTINGS_DEFAULTS, ...(delegationOffered === undefined ? {} : { delegationOffered }) },
      }).state.delegationOffered;
      expect(answer(true)).toBe(true);
      expect(answer(false)).toBe(false);
      expect(answer()).toBe(false);
      const later = reduce(base({ delegationOffered: true }), { type: 'settingsLoaded', settings: { run: RUN_SETTINGS_DEFAULTS, delegationOffered: false } }).state;
      expect(later.delegationOffered).toBe(false);
    });

    it('keeps the daemon\'s word when only this session\'s run values of an older read still apply', () => {
      const workspaceWide = reduce(base({ delegationOffered: false }), {
        type: 'settingsLoaded', read: 6, settings: { run: RUN_SETTINGS_DEFAULTS, delegationOffered: true },
      }).state;
      expect(workspaceWide.delegationOffered).toBe(true);
      const ownOlder = reduce(workspaceWide, {
        type: 'settingsLoaded', read: 5, sessionId: 's1', settings: { run: RUN_SETTINGS_DEFAULTS, delegationOffered: true },
      }).state;
      expect(ownOlder.delegationOffered).toBe(true);
    });

    it('is On by default, and Off with no limit step to show', () => {
      expect(onScreen(walk(typed(base(), '/settings').state, ...Array<string>(7).fill('tab')))).toEqual({ step: 'Subplanners', highlighted: 'On' });
      expect(onScreen(atSubplanners())).toEqual({ step: 'Subplanners', highlighted: 'Off' });
      expect(stepper(atSubplanners()).trail.map((t) => t.label)).not.toContain('Limit');
      expect(walk(atSubplanners(), 'right')).toSatisfy((s: TuiState) => onScreen(s).step === 'Subplanners');
    });

    it('says a change reaches this session with the next message, and that one not there yet still waits', () => {
      const apply = 'Changes to Subplanners reach this session with your next message, and new sessions; other open ones keep theirs. Turned off: a subplanner already at work finishes what it is running, then ends.';
      expect(hint(atSubplanners())).toContain(apply);
      expect(hint(atSubplanners())).not.toContain('Your change applies');
      const loaded = (delegationPending?: boolean) => reduce(base(), { type: 'settingsLoaded', sessionId: 's1', settings: { run: RUN_SETTINGS_DEFAULTS, delegationOffered: true, ...(delegationPending ? { delegationPending } : {}) } }).state;
      expect(hint(atSubplanners(loaded(true)))).toContain('Your change applies with your next message.');
      expect(loaded().delegationPending).toBe(false);
    });

    it('says where delegated work stops and what runs unread', () => {
      expect(hint(atSubplanners())).toContain(SUBPLANNER_SCOPE);
      expect(hint(atSubplanners())).toContain(SUBPLANNER_CHILD);
    });

    it('turns on at 200 million where no other was chosen after one confirmation that says what it accepts, with no number to type', () => {
      const asked = press(walk(atSubplanners(), 'up'), 'enter');
      expect(asked.effects).toEqual([]);
      expect(asked.state.overlay).toMatchObject({ kind: 'confirm', message: 'Settings: Subplanners on · Limit for each subplanner: 200M tokens' });
      expect(note(asked.state)).toContain(HINT);
      expect(note(asked.state)).toContain('no person reads it');
      expect(note(asked.state)).not.toContain(LOW);

      const confirmed = press(asked.state, 'enter');
      expect(confirmed.effects).toEqual([save({ delegationTokens: 200_000_000 }, 'Settings: Subplanners on · Limit for each subplanner: 200M tokens')]);
      expect(confirmed.state.runSettings).toMatchObject({ delegationTokens: 200_000_000, delegationBudget: 200_000_000, delegationUnlimited: false });
      expect(onScreen(confirmed.state)).toEqual({ step: 'Subplanners', highlighted: 'On' });
      expect(onScreen(walk(confirmed.state, 'right'))).toEqual({ step: 'Limit', highlighted: '200' });
    });

    // ADR-0055 D21: a planner already open was not taught to delegate, so "this session's run now" would not be true of it.
    it('confirms turning on as applying with the next message, not to the run now', () => {
      const asked = press(walk(atSubplanners(withBudget({ delegationBudget: 750000 })), 'up'), 'enter');
      expect(note(asked.state)).toContain('It applies to this session with your next message, and is the default for new ones.');
      expect(note(asked.state)).not.toContain('run now');
    });

    it('saves nothing when the confirmation is declined', () => {
      const declined = press(press(walk(atSubplanners(), 'up'), 'enter').state, 'escape');
      expect(declined.effects).toEqual([]);
      expect(declined.state.runSettings).toMatchObject({ delegationTokens: 0, delegationBudget: 200_000_000 });
      expect(onScreen(declined.state)).toEqual({ step: 'Subplanners', highlighted: 'Off' });
    });

    it('turns back on at the number kept, warning of a low one, or with no limit where that was chosen', () => {
      const asked = press(walk(atSubplanners(withBudget({ delegationTokens: 0, delegationBudget: 750000 })), 'up'), 'enter');
      expect(asked.state.overlay).toMatchObject({ kind: 'confirm', message: 'Settings: Subplanners on · Limit for each subplanner: 0.75M tokens' });
      expect(note(asked.state)).toContain(LOW);
      expect(press(asked.state, 'enter').effects).toMatchObject([{ run: { delegationTokens: 750000 } }]);

      const none = press(walk(atSubplanners(withBudget({ delegationTokens: 0, delegationBudget: 750000, delegationUnlimited: true })), 'up'), 'enter');
      expect(none.state.overlay).toMatchObject({ kind: 'confirm', message: 'Settings: Subplanners on · Limit for each subplanner: none' });
      expect(note(none.state)).toContain('With a paid API key, this can get expensive.');
      expect(press(none.state, 'enter').effects).toMatchObject([{ run: { delegationUnlimited: true } }]);
    });

    it('turns off without asking, hides the limit step and keeps the limit', () => {
      const on = withBudget({ delegationTokens: 100, delegationBudget: 100 });
      expect(stepper(atSubplanners(on)).trail.map((t) => t.label)).toContain('Limit');

      const off = press(walk(atSubplanners(on), 'down'), 'enter');
      expect(off.effects).toEqual([save({ delegationTokens: 0 }, 'Settings: Subplanners off')]);
      expect(off.state.runSettings).toMatchObject({ delegationTokens: 0, delegationBudget: 100 });
      expect(stepper(off.state).trail.map((t) => t.label)).not.toContain('Limit');
    });

  });

  describe('the limit for each subplanner, in millions of tokens', () => {
    const limitAt = (delegationTokens: number, over: Partial<TuiState['runSettings']> = {}) => walk(typed(base({ runSettings: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'watch', delegationTokens, delegationBudget: delegationTokens, ...over } }), '/settings').state, ...Array<string>(8).fill('tab'));
    const box = (state: TuiState) => onScreen(state).highlighted;
    const shown = (state: TuiState) => stripAnsi(render(state).join('\n')).replace(/[│\s]+/g, ' ');

    it('says the limit and what it means, the unit beside the box, and the key for No limit after the change', () => {
      const text = shown(limitAt(200_000_000));
      expect(text).toContain('Limit for each subplanner: 200M tokens. Covers it and everything it starts.');
      expect(text).toMatch(/200▏? million tokens/);
      expect(text).toMatch(/↑\/↓ change.*n No limit/);
    });

    it('changes without asking, warns of a low one, and reads a full count as tokens', () => {
      const open = limitAt(100_000_000);
      expect(press(type(open, '7.5'), 'enter').effects).toEqual([save({ delegationTokens: 7_500_000 }, `Settings: Limit for each subplanner: 7.5M tokens. ${LOW}`)]);
      expect(press(type(open, '40'), 'enter').effects).toEqual([save({ delegationTokens: 40_000_000 }, 'Settings: Limit for each subplanner: 40M tokens')]);
      expect(press(type(open, '200000000'), 'enter').effects).toMatchObject([{ run: { delegationTokens: 200_000_000 } }]);
    });

    it('refuses one under 3 million, saying so under the box', () => {
      const low = type(limitAt(100_000_000), '2.9');
      expect(shown(low)).toContain('At least 3M tokens: with less, a subplanner cannot plan.');
      expect(press(low, 'enter').effects).toEqual([]);
      expect(press(type(limitAt(100_000_000), '0'), 'enter').effects).toEqual([]);
    });

    it('takes No limit at n and enter, says what that can cost, and a number typed over it takes it back', () => {
      const none = press(limitAt(40_000_000), 'char', 'n');
      expect(none.effects).toEqual([]);
      expect(box(none.state)).toBe('No limit');
      expect(shown(none.state)).toContain('Limit for each subplanner: none. With a paid API key, this can get expensive.');
      expect(shown(none.state)).not.toContain('No limit▏ million');
      const saved = press(none.state, 'enter');
      expect(saved.effects).toEqual([save({ delegationUnlimited: true }, 'Settings: Limit for each subplanner: none. With a paid API key, this can get expensive.')]);
      expect(saved.state.runSettings).toMatchObject({ delegationUnlimited: true, delegationTokens: 40_000_000 });
      expect(onScreen(saved.state)).toEqual({ step: 'Limit', highlighted: 'No limit' });
      expect(press(saved.state, 'enter').effects).toEqual([]);
      expect(press(type(saved.state, '60'), 'enter').effects).toMatchObject([{ run: { delegationTokens: 60_000_000 } }]);
    });

    it('offers no No limit where the daemon is older than the choice', () => {
      const old = limitAt(40_000_000, { delegationUnlimited: undefined as unknown as boolean });
      expect(shown(old)).not.toContain('No limit');
      expect(box(press(old, 'char', 'n').state)).toBe('40');
    });

    it('moves by a million with the arrows, and saves nothing of a limit left as it was', () => {
      expect(box(walk(limitAt(100_000_000), 'up'))).toBe('101');
      expect(box(walk(limitAt(7_500_000), 'down'))).toBe('6.5');
      expect(press(limitAt(123_456_789), 'enter').effects).toEqual([]);
    });
  });

  describe('the depth, while Subplanners is on', () => {
    const on = () => base({ runSettings: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'watch', delegationTokens: 100, delegationBudget: 100, delegationDepth: 2 } });
    const at = (label: string, state: TuiState = on()): TuiState => {
      let s = typed(state, '/settings').state;
      for (let i = 0; i < 12 && onScreen(s).step !== label; i += 1) s = walk(s, 'tab');
      expect(onScreen(s).step).toBe(label);
      return s;
    };
    const hint = (state: TuiState): string => stepper(state).definition.steps[stepper(state).current].hint ?? '';

    it('follows the limit, as saved, and is the last step', () => {
      expect(stepper(at('Limit')).trail.map((t) => t.label).slice(-2)).toEqual(['Limit', 'Depth']);
      expect(onScreen(at('Depth'))).toEqual({ step: 'Depth', highlighted: '2' });
    });

    it('is not shown while Subplanners is off', () => {
      const off = base({ runSettings: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'watch', delegationTokens: 0, delegationBudget: 100 } });
      const labels = stepper(typed(off, '/settings').state).trail.map((t) => t.label);
      expect(labels).not.toContain('Depth');
    });

    it('is saved within its hard cap, saying what the cap is', () => {
      expect(hint(at('Depth'))).toContain('at most 4');
      expect(press(type(at('Depth'), '3'), 'enter').effects).toEqual([save({ delegationDepth: 3 }, 'Settings: Depth 3')]);
    });

    it('takes nothing past the cap, or below one', () => {
      expect(press(type(at('Depth'), '5'), 'enter').effects).toEqual([]);
      expect(press(type(at('Depth'), '0'), 'enter').effects).toEqual([]);
      expect(onScreen(walk(type(at('Depth'), '5'), 'enter'))).toEqual({ step: 'Depth', highlighted: '5' });
    });

    it('stops the arrows at the cap', () => {
      expect(onScreen(walk(at('Depth'), 'up', 'up', 'up', 'up')).highlighted).toBe('4');
    });
  });

  describe('Connectors', () => {
    const atConnectors = (state: TuiState = base()): TuiState => walk(typed(state, '/settings').state, ...Array<string>(6).fill('tab'));

    it('is Off by default, and says what it lets tasks use', () => {
      const open = atConnectors();
      expect(onScreen(open)).toEqual({ step: 'Connectors', highlighted: 'Off' });
      expect(stepper(open).definition.steps[stepper(open).current]?.hint).toContain('Let tasks use my claude.ai connectors');
    });

    it('saves On through the same path as the other settings', () => {
      const { state, effects } = press(walk(atConnectors(), 'up'), 'enter');
      expect(effects).toEqual([save({ tasksUseClaudeAiConnectors: true }, 'Settings: Task connectors on')]);
      expect(state.runSettings.tasksUseClaudeAiConnectors).toBe(true);
    });

    it('is no step for a daemon older than the setting, which would load them whatever is chosen', () => {
      const run = { ...RUN_SETTINGS_DEFAULTS, tasksUseClaudeAiConnectors: undefined as unknown as boolean };
      const open = typed(base({ runSettings: run }), '/settings').state;
      expect(stepper(open).trail.map((t) => t.label)).not.toContain('Connectors');
    });
  });

  it('saves any whole number typed for Parallel, staying on the step', () => {
    const state = walk(typed(base(), '/settings').state, ...Array<string>(5).fill('tab'));
    expect(onScreen(state)).toEqual({ step: 'Parallel', highlighted: '5' });
    const done = press(type(state, '17'), 'enter');
    expect(done.effects).toEqual([save({}, 'Settings: Parallel 17', { maxParallel: 17 })]);
    expect(done.state.maxParallel).toBe(17);
    expect(onScreen(done.state)).toEqual({ step: 'Parallel', highlighted: '17' });
  });

  it('says what Parallel counts, naming subplanners only where the daemon offers them', () => {
    const shown = (state: TuiState) => render(walk(typed(state, '/settings').state, ...Array<string>(5).fill('tab'))).map((l) => stripAnsi(l).replace(/[│]/g, '').trim()).join(' ').replace(/ +/g, ' ');
    expect(shown(base())).toContain("Tasks at once in a run, a live one included. Its subplanners' tasks count too; their planning and scripts that only wait outside the checkout don't. Each run has its own limit.");
    expect(shown(base({ delegationOffered: false }))).toContain("a live one included. Scripts that only wait outside the checkout don't count. Each run has its own limit.");
  });

  it('refuses 0 for Parallel and takes it for Supervisor retries', () => {
    const parallel = walk(type(walk(typed(base(), '/settings').state, ...Array<string>(5).fill('tab')), '0'), 'enter');
    expect(onScreen(parallel)).toEqual({ step: 'Parallel', highlighted: '0' });

    const retries = press(type(walk(typed(base(), '/settings').state, 'tab', 'tab'), '0'), 'enter');
    expect(retries.effects).toEqual([save({ supervisorRetryLimit: 0 }, 'Settings: Supervisor retries 0')]);
    expect(onScreen(retries.state)).toEqual({ step: 'Supervisor retries', highlighted: '0' });
  });

  it('keeps a manually configured read budget through an unrelated save', () => {
    const state = base({ runSettings: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'watch', wakeUpReadBudget: 30 } });
    const saved = press(walk(typed(state, '/settings').state, 'tab', 'tab', 'tab', 'up'), 'enter');
    expect(saved.effects).toEqual([save({ mergeAtGatesAutomatically: true }, 'Settings: Automerge on')]);
    expect(saved.state.runSettings.wakeUpReadBudget).toBe(30);
  });

  it('↓ stops at each count\'s minimum', () => {
    const down = (tabs: number, presses: number): string | undefined =>
      onScreen(walk(typed(base(), '/settings').state, ...Array<string>(tabs).fill('tab'), ...Array<string>(presses).fill('down'))).highlighted;
    expect(down(2, 5)).toBe('0');
    expect(down(5, 10)).toBe('1');
  });
});
