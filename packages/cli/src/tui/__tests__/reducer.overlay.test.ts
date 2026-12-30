import { describe, it, expect } from 'vitest';
import { initialState, reduce, type Step } from '../reducer';
import type { ConfirmAction, Overlay, PickerState, PromptAction, TaskView, TuiState } from '../state';
import { chatOf, messagesOf } from './chat';
import { normalizeCatalog } from '../../catalog';

const key = (name: string, char?: string) => ({ type: 'key' as const, key: { name, char } });
const press = (state: TuiState, name: string, char?: string): Step => reduce(state, key(name, char));

function withPicker(over: Partial<PickerState>, state: Partial<TuiState> = {}): TuiState {
  return initialState({
    ...state,
    overlay: {
      kind: 'picker',
      picker: {
        title: 'Pick',
        items: [
          { id: 'a/1', label: 'Alpha' },
          { id: 'b/2', label: 'Beta' },
          { id: 'c/3', label: 'Gamma' },
        ],
        filter: '',
        index: 0,
        multi: false,
        chosen: [],
        filterable: true,
        action: { kind: 'load-session' },
        ...over,
      },
    },
  });
}

const pickerOf = (state: TuiState): PickerState => {
  if (state.overlay?.kind !== 'picker') throw new Error('no picker open');
  return state.overlay.picker;
};

describe('picker navigation', () => {
  it('moves the highlight down and stops at the last item', () => {
    let s = withPicker({});
    s = press(s, 'down').state;
    expect(pickerOf(s).index).toBe(1);
    s = press(press(press(s, 'down').state, 'down').state, 'down').state;
    expect(pickerOf(s).index).toBe(2);
  });

  it('moves up and stops at the first item', () => {
    const s = press(withPicker({ index: 0 }), 'up').state;
    expect(pickerOf(s).index).toBe(0);
  });

  it('filters as you type and resets the highlight', () => {
    const s = press(withPicker({ index: 2 }), 'char', 'b').state;
    expect(pickerOf(s).filter).toBe('b');
    expect(pickerOf(s).index).toBe(0);
  });

  it('backspace edits the filter', () => {
    const s = press(withPicker({ filter: 'be' }), 'backspace').state;
    expect(pickerOf(s).filter).toBe('b');
  });

  it('escape closes without choosing anything', () => {
    const { state, effects } = press(withPicker({}), 'escape');
    expect(state.overlay).toBeNull();
    expect(effects).toEqual([]);
  });

  it('does not type into the chat input while it is open', () => {
    const s = press(withPicker({}), 'char', 'b').state;
    expect(s.editor.text).toBe('');
  });
});

describe('fixed-list picker', () => {
  const sessions = (over: Partial<PickerState> = {}) => withPicker({
    action: { kind: 'load-session' },
    filterable: false,
    items: [
      { id: 'a', label: 'Low' },
      { id: 'b', label: 'High' },
      { id: '', label: 'Max', detail: 'not offered here', disabled: true },
    ],
    ...over,
  });

  it('a digit chooses its row straight away', () => {
    const { state, effects } = press(sessions(), 'char', '2');
    expect(effects).toEqual([{ type: 'loadSession', sessionId: 'b' }]);
    expect(state.overlay).toBeNull();
  });

  it('a digit past the last row does nothing', () => {
    const { state, effects } = press(sessions(), 'char', '7');
    expect(effects).toEqual([]);
    expect(pickerOf(state).index).toBe(0);
  });

  it('a digit on a disabled row keeps the picker open with the reason', () => {
    const { state, effects } = press(sessions(), 'char', '3');
    expect(effects).toEqual([]);
    expect(pickerOf(state).items).toHaveLength(3);
    expect(messagesOf(state).at(-1)?.text).toContain('not offered here');
  });

  it('typing does not filter it', () => {
    const s = press(sessions(), 'char', 'c').state;
    expect(pickerOf(s).filter).toBe('');
  });

  it('a digit toggles a row of a multi-select', () => {
    const s = press(sessions({ action: { kind: 'set-runners' }, multi: true, chosen: [] }), 'char', '2').state;
    expect(pickerOf(s).chosen).toEqual(['b']);
    expect(pickerOf(s).index).toBe(1);
  });

  it('a digit in a filterable list is filter text — model names have digits in them', () => {
    const s = press(withPicker({}), 'char', '2').state;
    expect(pickerOf(s).filter).toBe('2');
  });
});

describe('picker selection', () => {
  it('choosing a row applies it and closes', () => {
    const { state, effects } = press(withPicker({ index: 1 }), 'enter');
    expect(effects).toEqual([{ type: 'loadSession', sessionId: 'b/2' }]);
    expect(state.overlay).toBeNull();
  });

  it('chooses from the filtered list, not the original one', () => {
    const { effects } = press(withPicker({ filter: 'gam', index: 0 }), 'enter');
    expect(effects).toEqual([{ type: 'loadSession', sessionId: 'c/3' }]);
  });

  it('choosing a session to delete asks first, naming the session', () => {
    const { state, effects } = press(withPicker({ index: 1, action: { kind: 'delete-session' } }), 'enter');
    expect(effects).toEqual([]);
    expect(state.overlay).toMatchObject({ kind: 'confirm', quote: 'Beta', action: { kind: 'delete-session', sessionId: 'b/2' } });
  });

  it('does nothing when the filter matches no items', () => {
    const { state, effects } = press(withPicker({ filter: 'zzz' }), 'enter');
    expect(effects).toEqual([]);
    expect(state.overlay).not.toBeNull();
  });

  it('choosing a session loads it', () => {
    const { effects } = press(withPicker({ action: { kind: 'load-session' } }), 'enter');
    expect(effects).toEqual([{ type: 'loadSession', sessionId: 'a/1' }]);
  });

  it('choosing a provider asks for its key instead of closing', () => {
    const s = press(
      withPicker({ action: { kind: 'set-key' }, items: [{ id: 'openrouter', label: 'OpenRouter' }] }),
      'enter',
    ).state;
    expect(s.overlay).toMatchObject({
      kind: 'prompt',
      action: { kind: 'api-key', provider: 'openrouter', envVar: 'OPENROUTER_API_KEY' },
    });
  });

  describe('runner multi-select', () => {
    const runnerPicker = (over: Partial<PickerState> = {}) =>
      withPicker(
        {
          action: { kind: 'set-runners' },
          multi: true,
          items: [
            { id: 'claude-code', label: 'Claude Code' },
            { id: 'opencode', label: 'OpenCode' },
          ],
          chosen: ['claude-code'],
          ...over,
        },
        {
          runners: [
            { id: 'claude-code', name: 'Claude Code', enabled: true },
            { id: 'opencode', name: 'OpenCode', enabled: false },
          ],
        },
      );

    it('space toggles membership without applying anything', () => {
      const { state, effects } = press(runnerPicker({ index: 1 }), 'char', ' ');
      expect(effects).toEqual([]);
      expect(pickerOf(state).chosen).toEqual(['claude-code', 'opencode']);
    });

    it('enter applies only the runners whose state changed, switch-ons first so a swap never leaves none on, then closes', () => {
      const { state, effects } = press(runnerPicker({ chosen: ['opencode'] }), 'enter');
      expect(effects).toEqual([{
        type: 'setRunners',
        changes: [
          { runner: 'opencode', enabled: true },
          { runner: 'claude-code', enabled: false },
        ],
        message: 'Runners enabled: OpenCode.',
      }]);
      expect(state.overlay).toBeNull();
    });

    it('enter with nothing changed applies nothing', () => {
      expect(press(runnerPicker(), 'enter').effects).toEqual([]);
    });

    it('enter can disable every runner', () => {
      const { effects } = press(runnerPicker({ chosen: [] }), 'enter');
      expect(effects).toMatchObject([{
        type: 'setRunners',
        changes: [{ runner: 'claude-code', enabled: false }],
      }]);
    });

    it('escape discards the toggles', () => {
      const toggled = press(runnerPicker({ index: 1 }), 'char', ' ').state;
      const { state, effects } = press(toggled, 'escape');
      expect(effects).toEqual([]);
      expect(state.overlay).toBeNull();
    });
  });
});

describe('allowlist picker chain', () => {
  const chooser = (over: Partial<TuiState> = {}) =>
    withPicker(
      { action: { kind: 'choose-allowlist-runner' }, items: [{ id: 'opencode', label: 'OpenCode' }] },
      {
        models: [
          { id: 'a/1', label: 'Alpha', provider: 'openrouter', runners: ['opencode'] },
          { id: 'b/2', label: 'Beta', provider: 'openrouter', runners: ['opencode'] },
        ],
        allowlist: { opencode: ['b/2'] },
        ...over,
      },
    );

  it('picking a runner opens a multi-select of models for it', () => {
    const s = press(chooser(), 'enter').state;
    expect(s.overlay).toMatchObject({
      kind: 'picker',
      picker: { multi: true, action: { kind: 'set-allowlist', runner: 'opencode' } },
    });
  });

  it('offers only the models that runner was discovered with', () => {
    const s = press(chooser({
      models: [
        { id: 'a/1', label: 'Alpha', provider: 'openrouter', runners: ['opencode'] },
        { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', provider: 'openai', runners: ['codex'] },
        { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', provider: 'anthropic', runners: ['claude-code', 'opencode'] },
      ],
      allowlist: {},
    }), 'enter').state;
    expect(pickerOf(s).items.map((i) => i.id)).toEqual(['a/1', 'claude-sonnet-4-5']);
  });

  // An id allowed by hand (#483) is the user's own, listed or not: it stays ticked, as a row of its own.
  it('keeps a stored id the runner does not list, ticked, as a row typed by hand', () => {
    const s = press(chooser({
      models: [{ id: 'a/1', label: 'Alpha', provider: 'openrouter', runners: ['opencode'] }],
      allowlist: { opencode: ['a/1', 'ep-20260101-abcde'] },
    }), 'enter').state;
    expect(pickerOf(s).chosen).toEqual(['a/1', 'ep-20260101-abcde']);
    expect(pickerOf(s).items.map((i) => i.id)).toEqual(['a/1', 'ep-20260101-abcde']);
  });

  it('refuses to open for a runner with no discovered models rather than storing an empty allowlist', () => {
    const { state, effects } = press(chooser({ models: [], allowlist: {} }), 'enter');
    expect(state.overlay).toMatchObject({ kind: 'picker', picker: { action: { kind: 'choose-allowlist-runner' } } });
    expect(effects).toEqual([]);
  });

  it('refusing a runner with no models says why it lists none, as the daemon words it', () => {
    const reason = 'Qwen Code is not signed in. Run /key-set and choose OpenRouter (or any OpenAI-compatible provider) to hand it a key, or run qwen and sign in there.';
    const picking = withPicker(
      { action: { kind: 'choose-allowlist-runner' }, items: [{ id: 'qwen-code', label: 'Qwen Code' }] },
      { models: [], runnerErrors: { 'qwen-code': reason } },
    );
    const { state } = press(picking, 'enter');
    expect(messagesOf(state).at(-1)).toMatchObject({ role: 'error', text: `No models discovered for Qwen Code: ${reason}` });
  });

  it('says plainly that a provider whose API has no model list has none, and opens for an id typed by hand, not a failed discovery', () => {
    const picking = withPicker(
      { action: { kind: 'choose-allowlist-runner' }, items: [{ id: 'hunyuan', label: 'Tencent Hunyuan' }] },
      { models: [], runnerErrors: { hunyuan: 'Tencent Hunyuan lists no model it can run. Set one up in Tencent Hunyuan, then refresh the models.' } },
    );
    const { state } = press(picking, 'enter');
    expect(pickerOf(state)).toMatchObject({ typed: true, items: [], hint: expect.stringContaining('Tencent Hunyuan has no model list: type a model id to use one.') });
  });

  it('pre-selects the models already on that runner allowlist', () => {
    const s = press(chooser(), 'enter').state;
    expect(pickerOf(s).chosen).toEqual(['b/2']);
  });

  it('space toggles a model in the multi-select', () => {
    let s = press(chooser(), 'enter').state;
    s = press(s, 'char', ' ').state;
    expect(pickerOf(s).chosen).toEqual(['b/2', 'a/1']);
    s = press(s, 'char', ' ').state;
    expect(pickerOf(s).chosen).toEqual(['b/2']);
  });

  it('enter confirms the whole selection', () => {
    const chosen = press(chooser(), 'enter').state;
    const { state, effects } = press(chosen, 'enter');
    expect(effects).toEqual([{ type: 'setAllowlist', runner: 'opencode', modelIds: ['b/2'] }]);
    expect(state.overlay).toBeNull();
  });
});

describe('prompt overlay', () => {
  const prompt = (action: PromptAction, value = ''): TuiState =>
    initialState({ overlay: { kind: 'prompt', title: 'T', value, action }, sessionId: 's1' });

  it('types into the prompt rather than the chat input', () => {
    const s = press(prompt({ kind: 'add-task' }), 'char', 'x').state;
    expect(s.overlay).toMatchObject({ kind: 'prompt', value: 'x' });
    expect(s.editor.text).toBe('');
  });

  it('backspace edits the prompt', () => {
    const s = press(prompt({ kind: 'add-task' }, 'ab'), 'backspace').state;
    expect(s.overlay).toMatchObject({ value: 'a' });
  });

  it('a pasted api key lands in the prompt with any stray newline flattened', () => {
    const state = prompt({ kind: 'api-key', provider: 'openrouter', envVar: 'OPENROUTER_API_KEY' });
    const s = reduce(state, { type: 'key', key: { name: 'paste', text: 'sk-abc\n' } }).state;
    expect(s.overlay).toMatchObject({ kind: 'prompt', value: 'sk-abc ' });
  });

  it('submitting an api key stores it for that provider', () => {
    const state = prompt({ kind: 'api-key', provider: 'openrouter', envVar: 'OPENROUTER_API_KEY' }, 'sk-1');
    const { state: next, effects } = press(state, 'enter');
    expect(effects).toEqual([{ type: 'setApiKey', provider: 'openrouter', key: 'sk-1', sessionId: 's1' }]);
    expect(next.overlay).toBeNull();
  });

  it('submitting a task title adds it to the plan', () => {
    const { effects } = press(prompt({ kind: 'add-task' }, 'Write docs'), 'enter');
    expect(effects).toEqual([{ type: 'addTask', sessionId: 's1', title: 'Write docs' }]);
  });

  it('submitting an empty prompt just closes it', () => {
    const { state, effects } = press(prompt({ kind: 'add-task' }, '  '), 'enter');
    expect(effects).toEqual([]);
    expect(state.overlay).toBeNull();
  });

  it('escape cancels', () => {
    expect(press(prompt({ kind: 'add-task' }, 'x'), 'escape').state.overlay).toBeNull();
  });
});

describe('help overlay', () => {
  const help = (scroll = 0) => initialState({ overlay: { kind: 'help', scroll } });

  it.each(['escape', 'enter'])('closes on %s', (name) => {
    expect(press(help(), name).state.overlay).toBeNull();
  });

  it('closes on q', () => {
    expect(press(help(), 'char', 'q').state.overlay).toBeNull();
  });

  it('scrolls down so the commands below the fold can be read', () => {
    const s = press(help(), 'down').state;
    expect(s.overlay).toEqual({ kind: 'help', scroll: 1 });
  });

  it('scrolls back up and stops at the top', () => {
    expect(press(help(3), 'up').state.overlay).toEqual({ kind: 'help', scroll: 2 });
    expect(press(help(0), 'up').state.overlay).toEqual({ kind: 'help', scroll: 0 });
  });

  it('pages through the sheet', () => {
    const s = press(help(), 'pagedown').state;
    expect((s.overlay as Extract<Overlay, { kind: 'help' }>).scroll).toBeGreaterThan(1);
  });
});

describe('plan pane', () => {
  const tasks: TaskView[] = [
    { id: 'a', order: 1, title: 'First', type: 'ai', status: 'pending', dependencies: [] },
    { id: 'b', order: 2, title: 'Second', type: 'ai', status: 'running', dependencies: [], attempted: true },
  ];
  /** `b` runs, so it stands first; the cursor is on `a` under it. */
  const planned = initialState({ sessionId: 's1', tasks, focus: 'plan', selectedTask: 1 });
  const onRunning = { ...planned, selectedTask: 0 };

  /**
   * A plan taller than the pane. Scrolling is clamped to the lines that
   * actually exist, so a two-task plan in a full-height terminal has nothing to
   * scroll and every notch is correctly a no-op.
   */
  const tallPlan = (over: Partial<TuiState> = {}): TuiState => initialState({
    sessionId: 's1',
    focus: 'plan',
    rows: 24,
    cols: 80,
    tasks: Array.from({ length: 30 }, (_, i) => ({
      id: `t${i}`, order: i + 1, title: `Task ${i + 1}`, type: 'ai' as const, status: 'pending', dependencies: [],
    })),
    ...over,
  });

  it('tab moves focus between the chat and the plan', () => {
    const toPlan = press(initialState({ tasks }), 'tab').state;
    expect(toPlan.focus).toBe('plan');
    expect(press(toPlan, 'tab').state.focus).toBe('chat');
  });

  it('up and down move the task cursor', () => {
    const s = press(planned, 'down').state;
    expect(s.selectedTask).toBe(1);
    expect(press(s, 'up').state.selectedTask).toBe(0);
  });

  it('right expands the selected task, seeding an editable prompt draft', () => {
    const expanded = press(planned, 'right').state;
    expect(expanded.expandedTaskId).toBe('a');
    expect(expanded.taskEditor?.text).toBe('First');
  });

  it('escape collapses the expanded task without saving', () => {
    const expanded = press(planned, 'right').state;
    const collapsed = press(expanded, 'escape').state;
    expect(collapsed.expandedTaskId).toBeNull();
    expect(collapsed.taskEditor).toBeNull();
  });

  it('enter saves the edited prompt and collapses', () => {
    const expanded = press(planned, 'right').state;
    const typed = press(expanded, 'char', '!').state;
    expect(typed.taskEditor?.text).toBe('First!');
    const saved = press(typed, 'enter');
    expect(saved.state.expandedTaskId).toBeNull();
    expect(saved.state.taskEditor).toBeNull();
    expect(saved.effects).toContainEqual(
      expect.objectContaining({ type: 'updateTask', taskId: 'a', changes: { prompt: 'First!' } }),
    );
  });

  it('up/down while a task is expanded neither collapses it nor moves the list cursor (mouse wheel arrives as arrow keys)', () => {
    const expanded = press(planned, 'right').state;
    const scrolledDown = press(expanded, 'down').state;
    expect(scrolledDown.expandedTaskId).toBe('a');
    expect(scrolledDown.selectedTask).toBe(1);
    const scrolledUp = press(expanded, 'up').state;
    expect(scrolledUp.expandedTaskId).toBe('a');
    expect(scrolledUp.selectedTask).toBe(1);
  });

  it('scrollup in plan pane does NOT collapse the expanded task', () => {
    const expanded = press(tallPlan(), 'right').state;
    expect(expanded.expandedTaskId).toBe('t0');
    const scrolledDown = press(expanded, 'scrolldown').state;
    const scrolled = press(scrolledDown, 'scrollup').state;
    expect(scrolled.expandedTaskId).toBe('t0');
    expect(scrolled.planScroll!).toBeLessThan(scrolledDown.planScroll!);
  });

  it('shift-enter in the task editor inserts a newline without committing', () => {
    const expanded = press(planned, 'right').state;
    const result = press(expanded, 'shift-enter');
    expect(result.state.taskEditor?.text).toBe('First\n');
    expect(result.state.expandedTaskId).toBe('a');
    expect(result.effects).toEqual([]);
  });

  it('shift-enter at cursor in middle of text in task editor inserts newline at cursor', () => {
    const expanded = press(planned, 'right').state;
    const moved = { ...expanded, taskEditor: { ...expanded.taskEditor!, cursor: 2 } };
    const result = press(moved, 'shift-enter');
    expect(result.state.taskEditor?.text).toBe('Fi\nrst');
    expect(result.state.taskEditor?.cursor).toBe(3);
    expect(result.state.expandedTaskId).toBe('a');
  });

  it('alt-enter in the task editor also inserts a newline without committing', () => {
    const expanded = press(planned, 'right').state;
    const result = press(expanded, 'alt-enter');
    expect(result.state.taskEditor?.text).toBe('First\n');
    expect(result.state.expandedTaskId).toBe('a');
    expect(result.effects).toEqual([]);
  });

  it('up/down move the cursor through a long wrapped prompt when editing a task (no literal newline)', () => {
    const longTasks: TaskView[] = [
      {
        id: 'a',
        order: 1,
        title: 'Long',
        type: 'ai',
        status: 'pending',
        dependencies: [],
        prompt: 'one two three four five six seven eight nine ten',
      },
    ];
    // Wide enough that the plan pane is actually rendered — at cols: 20 it is
    // suppressed entirely, so the wrap width under test would be degenerate.
    const state = initialState({ sessionId: 's1', tasks: longTasks, focus: 'plan', cols: 100 });
    const expanded = press(state, 'right').state;
    const startCursor = expanded.taskEditor!.cursor;
    expect(startCursor).toBe(expanded.taskEditor!.text.length);

    const up = press(expanded, 'up').state;
    expect(up.taskEditor!.cursor).toBeLessThan(startCursor);
    expect(up.expandedTaskId).toBe('a');

    const down = press(up, 'down').state;
    expect(down.taskEditor!.cursor).toBe(startCursor);
  });

  it('pageup/pagedown scroll the plan pane while a task is expanded', () => {
    const expanded = press(tallPlan(), 'right').state;
    const paged = press(expanded, 'pagedown').state;
    expect(paged.expandedTaskId).toBe('t0');
    expect(paged.planScroll!).toBeGreaterThan(0);
    const back = press(paged, 'pageup').state;
    expect(back.planScroll!).toBeLessThan(paged.planScroll!);
  });

  it('scrolldown in plan pane increments planScroll', () => {
    const scrolled = press(tallPlan({ planScroll: 3 }), 'scrolldown').state;
    expect(scrolled.planScroll).toBe(6);
  });

  it('scrollup in plan pane decrements planScroll', () => {
    const scrolled = press(tallPlan({ planScroll: 6 }), 'scrollup').state;
    expect(scrolled.planScroll).toBe(3);
  });

  it('scrollup in plan pane stops at 0', () => {
    const scrolled = press(tallPlan({ planScroll: 2 }), 'scrollup').state;
    expect(scrolled.planScroll).toBe(0);
  });

  it('pageup/pagedown scroll the collapsed plan pane, the keyboard route now that the wheel is opt-in', () => {
    const down = press(tallPlan({ planScroll: 0 }), 'pagedown').state;
    expect(down.planScroll!).toBeGreaterThan(0);
    expect(down.selectedTask, 'the selection comes along to the pane\'s new top').toBeGreaterThan(0);
    const up = press(down, 'pageup').state;
    expect(up.planScroll).toBe(0);
    expect(up.selectedTask).toBeLessThan(down.selectedTask + 6);
  });

  it('a plan shorter than the pane has nothing to scroll, so every notch is a no-op', () => {
    const short = initialState({ sessionId: 's1', tasks, focus: 'plan', rows: 24, cols: 80 });
    expect(press(short, 'pagedown').state.planScroll).toBe(0);
    expect(press(short, 'scrolldown').state.planScroll).toBe(0);
  });

  it('arrow key up moves the cursor and leaves the viewport where it is while the cursor stays on screen', () => {
    const moved = press(tallPlan({ planScroll: 9, selectedTask: 5 }), 'up').state;
    expect(moved.selectedTask).toBe(4);
    expect(moved.planScroll).toBe(9);
  });

  it('o opens a runner-compatible model picker for the selected task', () => {
    const state = initialState({
      sessionId: 's1',
      focus: 'plan',
      tasks: [{ ...tasks[0], assignedRunner: 'codex' }],
      models: [
        { id: 'gpt-5', label: 'GPT-5', provider: 'OpenAI', runners: ['codex'], variants: [{ id: 'high', label: 'High' }] },
        { id: 'claude', label: 'Claude', provider: 'Anthropic', runners: ['claude-code'] },
      ],
    });
    const opened = press(state, 'char', 'o');
    expect(opened.state.overlay).toMatchObject({
      kind: 'picker',
      picker: { action: { kind: 'set-task-model', taskId: 'a' }, items: [{ id: 'gpt-5' }] },
    });
    expect(opened.effects).toEqual([{ type: 'loadModels' }]);
  });

  it("a task's model picker says why its runner lists no models, as the daemon words it, once the catalog lands", () => {
    const reason = 'Qwen Code is not signed in. Run /key-set and choose OpenRouter (or any OpenAI-compatible provider) to hand it a key, or run qwen and sign in there.';
    const opened = press(initialState({ sessionId: 's1', focus: 'plan', tasks: [{ ...tasks[0], assignedRunner: 'qwen-code' }] }), 'char', 'o').state;

    const catalog = normalizeCatalog({ models: [], modelsByRunner: { 'qwen-code': [] }, runnerErrors: { 'qwen-code': reason } });
    const { state } = reduce(opened, { type: 'modelsLoaded', ...catalog });

    expect(pickerOf(state).items).toEqual([{ id: '', label: 'No qwen-code models discovered', detail: reason, disabled: true }]);
  });

  it('choosing a task model persists the assignment and supported efforts', () => {
    const task = { ...tasks[0], assignedRunner: 'codex' };
    const state = withPicker(
      {
        items: [{ id: 'gpt-5', label: 'GPT-5' }],
        action: { kind: 'set-task-model', taskId: 'a' },
      },
      {
        sessionId: 's1',
        tasks: [task],
        models: [{
          id: 'gpt-5',
          label: 'GPT-5',
          provider: 'OpenAI',
          runners: ['codex'],
          variants: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }],
        }],
      },
    );
    expect(press(state, 'enter').effects).toEqual([expect.objectContaining({
      type: 'updateTask',
      sessionId: 's1',
      taskId: 'a',
      changes: {
        assignedModel: {
          modelId: 'gpt-5',
          modelLabel: 'GPT-5',
          thinkingEffort: undefined,
          availableVariants: ['low', 'high'],
        },
      },
    })]);
  });

  it('e opens an effort picker and choosing a level persists it', () => {
    const task: TaskView = {
      ...tasks[0],
      assignedRunner: 'codex',
      assignedModel: {
        modelId: 'gpt-5',
        modelLabel: 'GPT-5',
        thinkingEffort: 'low',
        availableVariants: ['low', 'high'],
      },
    };
    const opened = press(initialState({ sessionId: 's1', focus: 'plan', tasks: [task] }), 'char', 'e').state;
    expect(opened.overlay).toMatchObject({
      kind: 'picker',
      picker: {
        action: { kind: 'set-task-effort', taskId: 'a' },
        items: [{ id: '__runner_default__' }, { id: 'low' }, { id: 'high' }],
      },
    });
    const selectedHigh = {
      ...opened,
      overlay: {
        ...(opened.overlay as Extract<Overlay, { kind: 'picker' }>),
        picker: { ...(opened.overlay as Extract<Overlay, { kind: 'picker' }>).picker, index: 2 },
      },
    };
    expect(press(selectedHigh, 'enter').effects).toEqual([expect.objectContaining({
      type: 'updateTask',
      changes: expect.objectContaining({
        assignedModel: expect.objectContaining({ thinkingEffort: 'high' }),
      }),
    })]);
  });

  it.each([
    ['c', 'cancel'],
    ['s', 'skip'],
  ])('%s acts on the selected task', (char, action) => {
    const s = onRunning;
    expect(press(s, 'char', char).effects).toEqual([
      { type: 'taskAction', sessionId: 's1', taskId: 'b', action },
    ]);
  });

  it('f starts the selected task and watches the execution stream for it', () => {
    const s = onRunning;
    expect(press(s, 'char', 'f').effects).toEqual([
      { type: 'taskAction', sessionId: 's1', taskId: 'b', action: 'force-start', watch: true },
    ]);
  });

  it('does not ask for a second stream while a run is already streaming', () => {
    const s: TuiState = { ...onRunning, status: 'executing' };
    expect(press(s, 'char', 'f').effects).toEqual([
      { type: 'taskAction', sessionId: 's1', taskId: 'b', action: 'force-start' },
    ]);
  });

  it('E runs the whole plan, the same as /run', () => {
    expect(press(planned, 'char', 'E').effects).toEqual([{ type: 'execute', sessionId: 's1' }]);
  });

  it('S stops the run explicitly, so a stuck one can be halted and restarted', () => {
    expect(press(planned, 'char', 'S').effects).toEqual([{ type: 'stopExecution', sessionId: 's1' }]);
  });

  it('r is not bound — f is the one way to start a task', () => {
    expect(press(planned, 'char', 'r').effects).toEqual([]);
  });

  it('d asks before removing the selected task', () => {
    const asked = press(planned, 'char', 'd');

    expect(asked.effects).toEqual([]);
    expect(asked.state.overlay).toMatchObject({ kind: 'confirm', action: { kind: 'remove-task', taskId: 'a' } });
  });

  it('enter opens the log on the selected task', () => {
    const s = onRunning;
    expect(press(s, 'enter').effects).toEqual([
      { type: 'openTaskLog', sessionId: 's1', taskId: 'b' },
    ]);
  });

  it('escape returns focus to the chat', () => {
    expect(press(planned, 'escape').state.focus).toBe('chat');
  });

  it('does not type plan shortcuts into the chat input', () => {
    expect(press(planned, 'char', 'c').state.editor.text).toBe('');
  });
});

describe('global keys', () => {
  it('ctrl-c exits', () => {
    const { state, effects } = press(initialState(), 'ctrl-c');
    expect(state.exiting).toBe(true);
    expect(effects).toEqual([{ type: 'exit' }]);
  });

  it('ctrl-c closes an overlay first instead of quitting', () => {
    const { state, effects } = press(withPicker({}), 'ctrl-c');
    expect(state.overlay).toBeNull();
    expect(state.exiting).toBe(false);
    expect(effects).toEqual([]);
  });

  it('ctrl-c clears a half-typed line instead of quitting', () => {
    const typing = initialState();
    const { state, effects } = press({ ...typing, editor: { ...typing.editor, text: 'oops', cursor: 4 } }, 'ctrl-c');
    expect(state.editor.text).toBe('');
    expect(state.exiting).toBe(false);
    expect(effects).toEqual([]);
  });

  it('ctrl-d exits from an empty prompt', () => {
    expect(press(initialState(), 'ctrl-d').effects).toEqual([{ type: 'exit' }]);
  });

  it('ctrl-l clears the transcript', () => {
    const s = initialState({ conversation: chatOf(['user', 'x']) });
    expect(messagesOf(press(s, 'ctrl-l').state)).toEqual([]);
  });

  it('escape clears the chat input', () => {
    const typing = initialState();
    const s = press({ ...typing, editor: { ...typing.editor, text: 'abc', cursor: 3 } }, 'escape').state;
    expect(s.editor.text).toBe('');
  });
});

describe('the wheel reaches past an overlay', () => {
  /** Both panes with more content than fits, so either one has room to move. */
  const behindOverlay = (overlay: TuiState['overlay'], over: Partial<TuiState> = {}): TuiState => initialState({
    rows: 24,
    cols: 100,
    conversation: chatOf(...Array.from({ length: 40 }, (_, i): ['user', string] => ['user', `m${i}`])),
    tasks: Array.from({ length: 30 }, (_, i) => ({
      id: `t${i}`, order: i + 1, title: `Task ${i}`, type: 'ai' as const,
      status: 'pending', dependencies: [], assignedRunner: 'claude-code',
    })),
    overlay,
    ...over,
  });

  const notch = (state: TuiState, col: number): TuiState =>
    reduce(state, { type: 'key', key: { name: 'scrollup', col, row: 5 } }).state;

  const APPROVAL: TuiState['overlay'] = {
    kind: 'approval',
    request: { id: 'a1', kind: 'shell_command', subject: 'npm test', scope: 'once' },
  };
  const CONFIRM: TuiState['overlay'] = {
    kind: 'confirm', title: 'Remove?', message: 'Sure?', action: { kind: 'remove-task', taskId: 't1' },
  };
  const PROMPT: TuiState['overlay'] = {
    kind: 'prompt', title: 'New task', value: 'draft', action: { kind: 'add-task' },
  };

  it.each([
    ['an approval prompt', APPROVAL],
    ['a confirm', CONFIRM],
    ['an add-task prompt', PROMPT],
  ])('scrolls the chat underneath %s rather than dropping the notch', (_label, overlay) => {
    const before = behindOverlay(overlay);
    const after = notch(before, 10);

    expect(after.scroll).toBe(3);
    // The overlay is still the user's to answer — scrolling is not an answer.
    expect(after.overlay).toEqual(overlay);
  });

  it.each([
    ['an approval prompt', APPROVAL],
    ['a confirm', CONFIRM],
    ['an add-task prompt', PROMPT],
  ])('scrolls the plan underneath %s when the pointer is over it', (_label, overlay) => {
    const after = notch(behindOverlay(overlay), 60);

    expect(after.planScroll).not.toBeNull();
    expect(after.scroll).toBe(0);
  });

  it('leaves an add-task draft untouched while the wheel turns', () => {
    expect(notch(behindOverlay(PROMPT), 10).overlay).toEqual(PROMPT);
  });

  it('moves the picker highlight with the wheel instead of ignoring it', () => {
    // A picker is a list, not a viewport: the notch moves the selection, which
    // is the movement the user is after and what scrolls the list as a result.
    let s = withPicker({});
    s = reduce(s, { type: 'key', key: { name: 'scrolldown' } }).state;
    expect(pickerOf(s).index).toBe(1);
    s = reduce(s, { type: 'key', key: { name: 'scrollup' } }).state;
    expect(pickerOf(s).index).toBe(0);
  });

  it('still scrolls the help sheet, which has content of its own', () => {
    const s = behindOverlay({ kind: 'help', scroll: 0 });
    const after = reduce(s, { type: 'key', key: { name: 'scrolldown' } }).state;

    expect(after.overlay).toMatchObject({ kind: 'help' });
    expect((after.overlay as { scroll: number }).scroll).toBeGreaterThan(0);
  });

  it('a sideways notch neither closes an overlay nor answers it', () => {
    const before = behindOverlay(APPROVAL);
    const after = reduce(before, { type: 'key', key: { name: 'wheelignored', col: 10, row: 5 } }).state;

    expect(after).toEqual(before);
  });
});

describe('plain confirms', () => {
  const task = (id: string): TaskView => ({ id, order: 1, title: id, type: 'ai', status: 'pending', dependencies: [] });
  const asking = (action: ConfirmAction): TuiState =>
    initialState({ sessionId: 's1', tasks: [task('t1')], overlay: { kind: 'confirm', title: 'Sure?', message: 'Really?', action } });

  it('enter on the update confirm hands over to the update', () => {
    const { state, effects } = press(asking({ kind: 'update' }), 'enter');

    expect(state.overlay).toBeNull();
    expect(effects).toEqual([{ type: 'selfUpdate' }]);
  });

  it('enter on the update confirm refuses once a run has started', () => {
    const { state, effects } = press({ ...asking({ kind: 'update' }), status: 'executing' }, 'enter');

    expect(state.overlay).toBeNull();
    expect(effects).toEqual([]);
    expect(JSON.stringify(state.conversation)).toContain('/stop');
  });

  it('enter runs a remove-task confirm and closes it', () => {
    const { state, effects } = press(asking({ kind: 'remove-task', taskId: 't1' }), 'enter');

    expect(state.overlay).toBeNull();
    expect(effects).toEqual([{ type: 'removeTask', sessionId: 's1', taskId: 't1' }]);
  });

  it('enter on a delete-session confirm deletes that session and closes it', () => {
    const { state, effects } = press(asking({ kind: 'delete-session', sessionId: 's9' }), 'enter');

    expect(state.overlay).toBeNull();
    expect(effects).toEqual([{ type: 'deleteSession', sessionId: 's9' }]);
  });

  it('escape on a delete-session confirm deletes nothing', () => {
    const { state, effects } = press(asking({ kind: 'delete-session', sessionId: 's9' }), 'escape');

    expect(state.overlay).toBeNull();
    expect(effects).toEqual([]);
  });

  it('enter on a new-session confirm starts over', () => {
    const { state, effects } = press(asking({ kind: 'new-session' }), 'enter');

    expect(state.overlay).toBeNull();
    expect(state.sessionId).toBeNull();
    expect(effects).toEqual([{ type: 'closeSession', sessionId: 's1' }, { type: 'loadIsolationPreview' }]);
  });

  it('escape cancels without an effect', () => {
    const before = asking({ kind: 'remove-task', taskId: 't1' });
    const { state, effects } = press(before, 'escape');

    expect(state).toEqual({ ...before, overlay: null });
    expect(effects).toEqual([]);
  });

  it('has no numbered answers: digits and arrows change nothing', () => {
    const before = asking({ kind: 'remove-task', taskId: 't1' });

    for (const [name, char] of [['char', '1'], ['char', '2'], ['down', undefined], ['up', undefined]] as const) {
      const { state, effects } = press(before, name, char);
      expect(state).toEqual(before);
      expect(effects).toEqual([]);
    }
  });
});

describe('a picker with an explanation (an escalation\'s guide)', () => {
  const lines = Array.from({ length: 30 }, (_, i) => ({ text: `Paragraph ${i + 1} of the guide.` }));
  const explained = (open: boolean, over: Partial<TuiState> = {}): TuiState =>
    withPicker({ filterable: false, action: { kind: 'inbox-answer', escalationId: 'e1' }, explain: { lines, open } }, over);
  const explainOf = (state: TuiState) => pickerOf(state).explain;

  it('opens on ? and closes on ? or esc, leaving the picker open under it', () => {
    const open = press(explained(false), 'char', '?').state;
    expect(explainOf(open)).toMatchObject({ open: true });
    expect(explainOf(press(open, 'char', '?').state)).toMatchObject({ open: false });
    const back = press(open, 'escape').state;
    expect(explainOf(back)).toMatchObject({ open: false });
    expect(press(back, 'escape').state.overlay).toBeNull();
  });

  it('answers nothing, and picks no row, while it is open', () => {
    const open = explained(true);
    for (const next of [press(open, 'enter'), press(open, 'char', '1'), press(open, 'char', 'x')]) {
      expect(next.effects).toEqual([]);
      expect(next.state.overlay).toEqual(open.overlay);
    }
  });

  it('scrolls what does not fit, and stops at both ends', () => {
    const open = explained(true, { rows: 12, cols: 60 });
    const top = press(open, 'up').state;
    expect(explainOf(top)?.scroll ?? 0).toBe(0);
    const down = press(open, 'down').state;
    expect(explainOf(down)?.scroll).toBe(1);
    let state = open;
    for (let i = 0; i < 100; i += 1) state = press(state, 'pagedown').state;
    const last = explainOf(state)?.scroll ?? 0;
    expect(last).toBeGreaterThan(0);
    expect(explainOf(press(state, 'down').state)?.scroll).toBe(last);
    expect(explainOf(press(state, 'up').state)?.scroll).toBeLessThan(last);
  });

  it('leaves ? as filter text in a picker with nothing to explain', () => {
    const next = press(withPicker({}), 'char', '?').state;
    expect(pickerOf(next).filter).toBe('?');
    expect(pickerOf(next).explain).toBeUndefined();
  });
});
