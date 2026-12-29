import { describe, it, expect, vi } from 'vitest';
import { EMPTY_RUN, type Escalation } from '@ordewell/core';
import { initialState, reduce, type Action } from '../reducer';
import { render } from '../render';
import { stripAnsi, width } from '../ansi';
import { runEffect, type EffectDeps, type OrdewellApi } from '../effects';
import { type WsEvent } from '../../apiClient';
import { DaemonRefusal } from '@ordewell/core';
import { createInbound } from '../inbound';
import type { TaskView, TuiState } from '../state';
import { lastMessage } from './chat';

const failed: Escalation = {
  id: 'failed:task-a:1',
  kind: 'failed',
  task: { id: 'task-a', ref: '1', title: 'Build the thing' },
  attempt: 1,
  reason: 'The build failed.',
  options: [
    { id: 'retry', label: 'Retry' },
    { id: 'skip', label: 'Skip' },
    { id: 'complete', label: 'Mark complete', confirm: 'Mark this task complete without a passing check?' },
  ],
};
const approval: Escalation = {
  id: 'approval:task-b:1:ap1',
  kind: 'approval',
  task: { id: 'task-b', ref: '2', title: 'Second' },
  attempt: 1,
  approval: 'ap1',
  reason: 'Run `rm -rf build` ?',
  options: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny', note: 'optional' }],
};
const gate: Escalation = { id: 'merge-all', kind: 'merge-all', reason: 'Landed work waits to be merged.', options: [{ id: 'merge-all', label: 'Merge all' }] };

const task = (over: Partial<TaskView>): TaskView => ({
  id: 'task-a', order: 1, title: 'Build the thing', type: 'ai', status: 'failed', dependencies: [], attempted: true, ...over,
});

const waiting = (escalations: Escalation[], over: Partial<TuiState> = {}): TuiState =>
  initialState({
    sessionId: 's1',
    run: { ...EMPTY_RUN, escalations },
    tasks: [task({}), task({ id: 'task-b', order: 2, title: 'Second' })],
    ...over,
  });

function type(state: TuiState, text: string) {
  const withText = { ...state, editor: { ...state.editor, text, cursor: text.length } };
  return reduce(withText, { type: 'key', key: { name: 'enter' } });
}
const press = (state: TuiState, name: string) => reduce(state, { type: 'key', key: { name } } as Extract<Action, { type: 'key' }>);
const digit = (state: TuiState, n: number) => reduce(state, { type: 'key', key: { name: 'char', char: String(n) } } as Extract<Action, { type: 'key' }>);
const typed = (state: TuiState, text: string) => [...text].reduce((s, char) => reduce(s, { type: 'key', key: { name: 'char', char } } as Extract<Action, { type: 'key' }>).state, state);

/** /inbox, then the escalation at the 1-based row, then the option at its row. */
function answering(escalations: Escalation[], row: number, optionRow: number, over: Partial<TuiState> = {}) {
  const listed = type(waiting(escalations, over), '/inbox').state;
  const opened = digit(listed, row).state;
  return digit(opened, optionRow);
}

const optionsShown = (state: TuiState): string[] => (state.overlay?.kind === 'picker' ? state.overlay.picker.items.map((i) => i.label) : []);
const screen = (state: TuiState): string => render(state).join('\n');
const plain = (state: TuiState): string => stripAnsi(screen(state));

describe('/inbox: the list', () => {
  it('lists what waits, numbered, with the task and the reason', () => {
    const { state } = type(waiting([failed, approval]), '/inbox');
    expect(state.overlay).toMatchObject({ kind: 'picker', picker: { action: { kind: 'inbox' }, filterable: false } });
    const items = state.overlay?.kind === 'picker' ? state.overlay.picker.items : [];
    expect(items.map((i) => i.id)).toEqual([failed.id, approval.id]);
    expect(items[0].label).toContain('Build the thing');
    expect(items[0].detail).toContain('The build failed.');
  });

  it('says in one line that nothing waits, and opens nothing', () => {
    const { state } = type(waiting([]), '/inbox');
    expect(state.overlay).toBeNull();
    expect(lastMessage(state)).toMatchObject({ text: 'Nothing is waiting on you.' });
  });

  it('is in /help and the completion menu', async () => {
    const { findCommand } = await import('../slash');
    expect(findCommand('inbox')).toMatchObject({ usage: '/inbox', category: 'tasks' });
  });
});


describe('/inbox: answering an entry', () => {
  it('shows the entry\'s options, then the task to open', () => {
    const listed = type(waiting([failed, approval]), '/inbox').state;
    const opened = digit(listed, 1).state;
    expect(optionsShown(opened)).toEqual(['Retry', 'Skip', 'Mark complete', 'Open the task']);
  });

  it('answers through answerEscalation, holding the stream open for an answer that starts a runner', () => {
    const { effects } = answering([failed], 1, 1);
    expect(effects).toEqual([{ type: 'answerEscalation', sessionId: 's1', id: failed.id, option: 'retry', watch: true }]);
  });

  it('does not hold a stream open while the run already has one', () => {
    const { effects } = answering([failed], 1, 1, { status: 'executing' });
    expect(effects).toEqual([{ type: 'answerEscalation', sessionId: 's1', id: failed.id, option: 'retry' }]);
  });

  it('answers a plain option with no question', () => {
    const { effects, state } = answering([failed], 1, 2);
    expect(effects).toEqual([{ type: 'answerEscalation', sessionId: 's1', id: failed.id, option: 'skip' }]);
    expect(state.overlay).toBeNull();
  });

  it('asks the option\'s own question first, and sends confirmed only after the yes', () => {
    const asked = answering([failed], 1, 3);
    expect(asked.effects).toEqual([]);
    expect(asked.state.overlay).toMatchObject({ kind: 'confirm', message: failed.options[2].confirm });

    const yes = press(asked.state, 'enter');
    expect(yes.effects).toEqual([{ type: 'answerEscalation', sessionId: 's1', id: failed.id, option: 'complete', confirmed: true }]);
  });

  it('sends nothing when the question is declined', () => {
    const asked = answering([failed], 1, 3);
    const no = press(asked.state, 'escape');
    expect(no.effects).toEqual([]);
    expect(no.state.overlay).toBeNull();
  });

  it('takes an optional note, sent as typed, and an empty one sends none', () => {
    const asked = answering([approval], 1, 2);
    expect(asked.state.overlay).toMatchObject({ kind: 'prompt', action: { kind: 'escalation-note', required: false } });

    const withNote = press(typed(asked.state, 'too risky'), 'enter');
    expect(withNote.effects).toEqual([{ type: 'answerEscalation', sessionId: 's1', id: approval.id, option: 'deny', note: 'too risky' }]);

    expect(press(asked.state, 'enter').effects).toEqual([{ type: 'answerEscalation', sessionId: 's1', id: approval.id, option: 'deny' }]);
  });

  it('keeps asking for a required note until there is one', () => {
    const needsNote: Escalation = { ...approval, id: 'input:task-b:1', kind: 'input', options: [{ id: 'reply', label: 'Reply', note: 'required' }] };
    const asked = answering([needsNote], 1, 1);
    const empty = press(asked.state, 'enter');
    expect(empty.effects).toEqual([]);
    expect(empty.state.overlay).toMatchObject({ kind: 'prompt' });

    expect(press(typed(asked.state, 'use postgres'), 'enter').effects).toEqual([
      { type: 'answerEscalation', sessionId: 's1', id: needsNote.id, option: 'reply', note: 'use postgres' },
    ]);
  });

  it('opens the entry\'s task as /open does', () => {
    const { effects, state } = answering([failed], 1, 4);
    expect(effects).toEqual([expect.objectContaining({ type: 'openTaskLog', taskId: 'task-a' })]);
    expect(state.taskView?.taskId).toBe('task-a');
  });

  it('has no task to open on the run\'s own entry', () => {
    const listed = type(waiting([gate]), '/inbox').state;
    expect(optionsShown(digit(listed, 1).state)).toEqual(['Merge all']);
  });
});

describe('/inbox: a stale entry', () => {
  it('says plainly that it is gone and sends nothing, when it was answered while the options were open', () => {
    const opened = digit(type(waiting([failed, approval]), '/inbox').state, 1).state;
    const answeredElsewhere = { ...opened, run: { ...opened.run, escalations: [approval] } };
    const refused = digit(answeredElsewhere, 1);
    expect(refused.effects).toEqual([]);
    expect(lastMessage(refused.state)).toMatchObject({ role: 'error', text: expect.stringMatching(/no longer waiting on you/) });
  });

  it('gives a typed note back when the wait went meanwhile, rather than lose it', () => {
    const asked = typed(digit(digit(type(waiting([approval]), '/inbox').state, 1).state, 2).state, 'too risky');
    const { state, effects } = press({ ...asked, run: { ...asked.run, escalations: [] } }, 'enter');
    expect(effects).toEqual([]);
    expect(lastMessage(state)).toMatchObject({ text: 'Not sent: too risky' });
  });

  it('shows the daemon\'s own refusal as it was said', async () => {
    const dispatched: Action[] = [];
    const answerEscalation = vi.fn().mockRejectedValue(new DaemonRefusal('That is no longer waiting on you.', 400, { code: 'refused' }));
    const deps = {
      api: { answerEscalation } as unknown as OrdewellApi, workspace: '/ws', port: 1, dispatch: (a: Action) => dispatched.push(a),
    } as unknown as EffectDeps;

    await runEffect({ type: 'answerEscalation', sessionId: 's1', id: failed.id, option: 'retry' }, deps);

    expect(answerEscalation).toHaveBeenCalledWith('s1', { id: failed.id, option: 'retry' });
    expect(dispatched).toEqual([expect.objectContaining({ type: 'failed', message: expect.stringContaining('no longer waiting on you') })]);
  });

  it('reports what the daemon says on success as a notice', async () => {
    const dispatched: Action[] = [];
    const deps = {
      api: {
        answerEscalation: vi.fn().mockResolvedValue({ ok: true, message: 'Retrying task 1.' }),
        getSession: vi.fn().mockResolvedValue({ plan: { tasks: [] } }),
      } as unknown as OrdewellApi,
      workspace: '/ws', port: 1, dispatch: (a: Action) => dispatched.push(a),
    } as unknown as EffectDeps;

    await runEffect({ type: 'answerEscalation', sessionId: 's1', id: failed.id, option: 'retry', note: 'again' }, deps);

    expect(dispatched).toContainEqual({ type: 'notice', message: 'Retrying task 1.' });
  });
});

describe('/inbox: the list follows core', () => {
  const update = (state: TuiState, escalations: Escalation[]): TuiState =>
    reduce(state, { type: 'runSnapshot', view: { ...state.run, escalations }, sessionId: 's1' }).state;

  it('adds a new escalation to an open list, keeping the highlight on the same one', () => {
    const open = press(type(waiting([failed, approval]), '/inbox').state, 'down').state;
    const next = update(open, [gate, failed, approval]);
    const picker = next.overlay?.kind === 'picker' ? next.overlay.picker : null;
    expect(picker?.items.map((i) => i.id)).toEqual([gate.id, failed.id, approval.id]);
    expect(picker?.items[picker.index].id).toBe(approval.id);
  });

  it('closes the list, in one line, when the last one is answered', () => {
    const open = type(waiting([failed]), '/inbox').state;
    const next = update(open, []);
    expect(next.overlay).toBeNull();
    expect(lastMessage(next)).toMatchObject({ text: 'Nothing is waiting on you.' });
  });

  it('returns to the list when the open entry is answered elsewhere', () => {
    const open = digit(type(waiting([failed, approval]), '/inbox').state, 1).state;
    const next = update(open, [approval]);
    expect(next.overlay).toMatchObject({ kind: 'picker', picker: { action: { kind: 'inbox' } } });
  });

  it('follows a status update off the stream, as the daemon sends it', () => {
    const actions: Action[] = [];
    const receive = createInbound((action) => actions.push(action), 's1').receive;
    const wire: unknown = { type: 'status_update', tasks: [], escalations: [failed, approval] };
    receive(wire as WsEvent);

    const open = type(waiting([failed]), '/inbox').state;
    const next = actions.reduce((s, action) => reduce(s, action).state, open);
    expect(next.overlay?.kind === 'picker' && next.overlay.picker.items).toHaveLength(2);
    expect(screen(next)).toContain('2 waiting: /inbox');
  });
});

describe('the status row count', () => {
  it('shows how many wait, and nothing when none do', () => {
    expect(screen(waiting([failed, approval]))).toContain('2 waiting: /inbox');
    expect(screen(waiting([]))).not.toContain('waiting: /inbox');
  });

  it('goes when the list empties', () => {
    const state = waiting([failed]);
    const emptied = reduce(state, { type: 'runSnapshot', view: { ...state.run, escalations: [] }, sessionId: 's1' }).state;
    expect(screen(state)).toContain('1 waiting: /inbox');
    expect(screen(emptied)).not.toContain('waiting: /inbox');
  });

  it('reads an older daemon\'s run, which has no list, as empty', () => {
    const older = { ...waiting([]).run, escalations: undefined };
    expect(screen({ ...waiting([]), run: older })).not.toContain('waiting: /inbox');
  });

  it('gives way to a standing stop-arm', () => {
    const armed = waiting([failed], { planner: 'planning', stopArmed: true });
    expect(screen(armed)).toContain('Press Esc again to stop');
    expect(screen(armed)).not.toContain('waiting: /inbox');
  });
});

/** No escape, bell or line break survives into a row. */
const isClean = (text: string): boolean => ![...text].some((c) => c === '\u001b' || c === '\u0007' || c === '\n');

describe('runner-controlled text and a narrow terminal', () => {
  const hostile: Escalation = {
    ...failed,
    task: { id: 'task-a', ref: '1', title: 'Evil\u001b[2J title\nsecond line' },
    reason: `Run \u001b]0;pwned\u0007\u001b[31mthis\u001b[0m\n${'very long '.repeat(40)}`,
  };

  it('strips terminal escapes and newlines from the list and the options', () => {
    const listed = type(waiting([hostile]), '/inbox').state;
    const items = listed.overlay?.kind === 'picker' ? listed.overlay.picker.items : [];
    for (const text of [items[0].label, items[0].detail ?? '']) {
      expect(isClean(text)).toBe(true);
    }
    const opened = digit(listed, 1).state;
    const hint = opened.overlay?.kind === 'picker' ? opened.overlay.picker.hint ?? '' : '';
    expect(isClean(hint)).toBe(true);
  });

  it.each([24, 40, 80])('keeps every row within %i columns, list and options', (cols) => {
    const listed = type(waiting([hostile, approval, gate], { cols, rows: 24 }), '/inbox').state;
    for (const line of render(listed)) expect(width(line)).toBeLessThanOrEqual(cols);
    const opened = digit(listed, 1).state;
    for (const line of render(opened)) expect(width(line)).toBeLessThanOrEqual(cols);
  });

  it('clips each entry to the terminal width', () => {
    const listed = type(waiting([hostile], { cols: 30 }), '/inbox').state;
    const items = listed.overlay?.kind === 'picker' ? listed.overlay.picker.items : [];
    expect(width(items[0].detail ?? '')).toBeLessThanOrEqual(30);
    expect(width(items[0].label)).toBeLessThanOrEqual(30);
  });

  it('keeps the status row within a narrow terminal', () => {
    for (const line of render(waiting([failed, approval], { cols: 12, rows: 20 }))) expect(width(line)).toBeLessThanOrEqual(12);
  });
});

/** What `escalations()` adds: the plain-words guide, as the daemon sends it. */
const guideOf = (e: Escalation): Escalation => ({
  ...e,
  guide: {
    why: 'The build failed. 2 tasks wait on it.',
    brief: true,
    recommended: { option: 'retry', reason: 'Its fix has landed.' },
    effects: {
      retry: 'Runs the task again from the start, in a fresh copy of the repository.',
      skip: 'Sets the task aside, and the tasks that need it stay blocked.',
      complete: 'Marks the task passed without a passing check, so what needs it can start.',
    },
    afterwards: { byItself: true, text: 'The run goes on by itself once this is answered.' },
  },
});
const guided = guideOf(failed);
const gateGuided: Escalation = { ...gate, guide: { why: 'The run\'s work has landed.', recommended: { option: null, reason: 'Look over the changes first.' }, effects: { 'merge-all': 'Merges the run into your branch.' }, afterwards: { byItself: false, text: 'Nothing else starts until you answer.' } } };

const rowsOf = (state: TuiState) => (state.overlay?.kind === 'picker' ? state.overlay.picker.items : []);
const hintOf = (state: TuiState): string => (state.overlay?.kind === 'picker' ? state.overlay.picker.hint ?? '' : '');
const question = (state: TuiState) => reduce(state, { type: 'key', key: { name: 'char', char: '?' } } as Extract<Action, { type: 'key' }>);

describe('/inbox: the plain-words guide', () => {
  it('says one line beside each entry, and the same one under its title', () => {
    const listed = type(waiting([guided]), '/inbox').state;
    expect(rowsOf(listed)[0].detail).toBe('The build failed. 2 tasks wait on it.');
    expect(hintOf(digit(listed, 1).state)).toBe('The build failed. 2 tasks wait on it.');
  });

  it('marks the advised option in a word, and none where no option is better than another', () => {
    const rows = rowsOf(digit(type(waiting([guided]), '/inbox').state, 1).state);
    expect(rows.map((r) => r.detail)).toEqual(['advised', undefined, 'asks first', undefined]);
    const none = rowsOf(digit(type(waiting([gateGuided]), '/inbox').state, 1).state);
    expect(none.every((i) => !(i.detail ?? '').includes('advised'))).toBe(true);
  });

  it('says a failure is with the planner, and counts it for nobody', () => {
    const state = waiting([{ ...guided, withPlanner: true }]);
    expect(plain(state)).not.toContain('1 waiting');
    const listed = type(state, '/inbox').state;
    expect(rowsOf(listed)[0].detail).toBe('The build failed. 2 tasks wait on it. The planner is on it.');
    expect(rowsOf(digit(listed, 1).state).map((r) => r.id)).toContain('retry');
  });

  it('says what a runner asks in place of the sentence that it waits, whole on ?, and over the reply being written', () => {
    const asks: Escalation = { ...guideOf(failed), id: 'input:task-a:1', kind: 'input', reason: 'Waiting for your input.', question: { ask: 'Postgres\u001b[2J or SQLite?', whole: 'I read it all.\n\nPostgres or SQLite?' }, options: [{ id: 'reply', label: 'Reply', note: 'required' }] };
    const listed = type(waiting([asks]), '/inbox').state;
    // Not dropped, as it once was: the reader answers this text, so all of it is on screen, a control character as its code.
    expect(rowsOf(listed)[0].detail).toBe('Postgres<U+001B>[2J or SQLite?');
    const opened = digit(listed, 1).state;
    expect(hintOf(opened)).toBe('Postgres<U+001B>[2J or SQLite?');
    const lines = question(opened).state.overlay;
    expect(lines?.kind === 'picker' ? lines.picker.explain?.lines.slice(0, 2).map((l) => l.text) : []).toEqual(['I read it all.', 'Postgres or SQLite?']);
    const replying = digit(opened, 1).state.overlay;
    expect(replying?.kind === 'prompt' ? replying.title : '').toBe('Reply: Postgres<U+001B>[2J or SQLite?');
    const older = type(waiting([{ ...asks, question: undefined }]), '/inbox').state;
    expect(rowsOf(older)[0].detail).toBe('Waiting for your input.');
  });

  it('shows the whole of a checkpoint\'s question, control characters included, in the list, over its answers, on ? and over a reason', () => {
    const asks: Escalation = { ...guideOf(failed), id: 'checkpoint:task-a:1', kind: 'checkpoint', reason: 'Checkpoint: open\tosc\n\x1b]0; tail \u202eabc', options: [{ id: 'approve', label: 'Approve' }, { id: 'reject', label: 'Reject', note: 'optional' }] };
    const drawn = 'Checkpoint: open osc <U+001B>]0; tail <U+202E>abc';
    const listed = type(waiting([asks]), '/inbox').state;
    expect(rowsOf(listed)[0].detail).toBe(drawn);
    const opened = digit(listed, 1).state;
    expect(hintOf(opened)).toBe(drawn);
    const explained = question(opened).state.overlay;
    expect(explained?.kind === 'picker' ? explained.picker.explain?.lines.slice(0, 2).map((l) => l.text) : []).toEqual(['Checkpoint: open osc', '<U+001B>]0; tail <U+202E>abc']);
    const rejecting = digit(opened, 2).state.overlay;
    expect(rejecting?.kind === 'prompt' ? rejecting.title : '').toBe(`Reject: ${drawn}`);
    const older = digit(type(waiting([{ ...asks, guide: undefined }]), '/inbox').state, 1).state;
    expect(hintOf(older)).toBe(drawn);
  });

  it('shows the whole of what a runner asks to do, and of a question it asks, control characters included', () => {
    const asks: Escalation = { ...approval, reason: 'Its runner asks: Bash(echo a \x1b]0; make b\x07 \u202ec)' };
    const drawn = 'Its runner asks: Bash(echo a <U+001B>]0; make b<U+0007> <U+202E>c)';
    const listed = type(waiting([asks]), '/inbox').state;
    expect(rowsOf(listed)[0].detail).toBe(drawn);
    expect(hintOf(digit(listed, 1).state)).toBe(drawn);

    const persian: Escalation = { ...asks, kind: 'input', reason: 'It asks.', question: { ask: 'می\u200cخواهید \u{1F469}\u200d\u{1F4BB}?' }, options: [{ id: 'reply', label: 'Reply', note: 'required' }] };
    expect(hintOf(digit(type(waiting([{ ...guideOf(failed), ...persian }]), '/inbox').state, 1).state)).toBe('می\u200cخواهید \u{1F469}\u200d\u{1F4BB}?');

    const whole: Escalation = { ...guideOf(failed), id: 'input:task-a:2', kind: 'input', reason: 'Waiting for your input.', question: { ask: 'Which?', whole: 'A \x1b]0; or B\x07\n\nWhich?' }, options: [{ id: 'reply', label: 'Reply', note: 'required' }] };
    const explained = question(digit(type(waiting([whole]), '/inbox').state, 1).state).state.overlay;
    expect(explained?.kind === 'picker' ? explained.picker.explain?.lines.slice(0, 2).map((l) => l.text) : []).toEqual(['A <U+001B>]0; or B<U+0007>', 'Which?']);
  });

  it('draws nothing of a guide that an older daemon did not send', () => {
    const opened = digit(type(waiting([failed]), '/inbox').state, 1).state;
    expect(hintOf(opened)).toBe('The build failed.');
    expect(rowsOf(opened)[0].detail).toBeUndefined();
    expect(question(opened).state).toEqual(opened);
    expect(plain(opened)).not.toContain('? explains');
  });

  it('opens what each choice does on ?, and goes back to the choices on ? or esc', () => {
    const opened = digit(type(waiting([guided]), '/inbox').state, 1).state;
    expect(plain(opened)).toContain('? explains');
    const explained = question(opened).state;
    const text = plain(explained);
    expect(text).toContain('Retry: Runs the task again from the start');
    expect(text).toContain('Skip: Sets the task aside');
    expect(text).toContain('Mark complete: Marks the task passed without a passing check');
    expect(text.replace(/\s+/g, ' ')).toContain('Advised: Its fix has landed.');
    expect(text).toContain('The run goes on by itself once this is answered.');
    expect(text).not.toContain('Open the task');

    expect(question(explained).state.overlay).toEqual(opened.overlay);
    const back = press(explained, 'escape').state;
    expect(back.overlay).toEqual(opened.overlay);
    expect(press(back, 'escape').state.overlay).toBeNull();
  });

  it('answers nothing while the explanation is up', () => {
    const explained = question(digit(type(waiting([guided]), '/inbox').state, 1).state).state;
    expect(digit(explained, 1).effects).toEqual([]);
    expect(digit(explained, 1).state.overlay).toEqual(explained.overlay);
    expect(press(explained, 'enter').effects).toEqual([]);
  });

  it('keeps the explanation open when the list changes under it', () => {
    const explained = question(digit(type(waiting([guided, approval]), '/inbox').state, 1).state).state;
    const next = reduce(explained, { type: 'runSnapshot', view: { ...explained.run, escalations: [gate, guided, approval] }, sessionId: 's1' }).state;
    expect(plain(next)).toContain('Retry: Runs the task again from the start');
  });

  it('shows every option a short terminal shows without the guide, and the keys, cutting the guide\'s hint instead', () => {
    const asked: Escalation = {
      ...approval,
      reason: 'Its runner wants to run `npm install left-pad` in packages/cli, which writes the lockfile. Allow it?',
      options: [{ id: 'allow', label: 'Allow' }, { id: 'allow-for-task', label: 'Allow for this task' }, { id: 'deny', label: 'Deny', note: 'optional' }],
      guide: {
        why: '#2 "Second" is paused: its runner wants to do something that needs your permission first. It waits for you to allow or deny it.',
        recommended: { option: null, reason: 'Only you can tell whether what its runner asks is safe to do.' },
        effects: { allow: 'Lets its runner do this once, and the task goes on.', 'allow-for-task': 'Lets its runner do this, and the same again, for the rest of this task without asking.', deny: 'Refuses it, and the task goes on without it. A note tells the runner why.' },
        afterwards: { byItself: true, text: 'Once you answer, the run carries on by itself.' },
      },
    };
    for (const withGuide of [guided, asked]) {
      const bare: Escalation = { ...withGuide, guide: undefined };
      for (const [cols, rows] of [[40, 14], [60, 16], [80, 14]] as const) {
        const at = `${withGuide.kind} at ${cols}x${rows}`;
        const open = (e: Escalation) => digit(type(waiting([e], { cols, rows }), '/inbox').state, 1).state;
        const without = plain(open(bare));
        const opened = open(withGuide);
        const text = plain(opened);
        for (let n = 1; n <= withGuide.options.length + 1; n++) {
          const row = new RegExp(`^ [❯ ] ${n}\\. `, 'm');
          if (row.test(without)) expect(text, `${at}: option ${n}`).toMatch(row);
        }
        expect(without, at).toContain('4. Open the task');
        expect(text, at).toContain('4. Open the task');
        expect(text, at).not.toContain('… +');
        for (const key of ['enter selects', 'esc cancels']) expect(text, at).toContain(key);
        expect(text, at).toMatch(/\? (explains|why)/);
        expect(render(opened), at).toHaveLength(rows);
      }
    }
    // The line stays whole behind ? however short the terminal.
    const short = question(digit(type(waiting([guided], { cols: 40, rows: 14 }), '/inbox').state, 1).state).state;
    expect(plain(short).replace(/\s+/g, ' ')).toContain('The build failed. 2 tasks wait on it.');
    const tall = plain(digit(type(waiting([asked], { cols: 80, rows: 40 }), '/inbox').state, 1).state).replace(/\s+/g, ' ');
    expect(tall).toContain('in packages/cli, which writes the lockfile. Allow it?');
  });

  it('strips terminal escapes from a guide, and keeps each row within the terminal', () => {
    const hostile = guideOf({ ...failed, task: { id: 'task-a', ref: '1', title: 'T' } });
    const dirty: Escalation = { ...hostile, guide: { ...hostile.guide!, why: `Bad \u001b[2J\u001b]0;pwned\u0007 why\n${'long '.repeat(60)}`, effects: { retry: `Eff\u001b[31m ${'word '.repeat(40)}` } } };
    for (const cols of [24, 40, 80]) {
      const listed = type(waiting([dirty, approval], { cols, rows: 24 }), '/inbox').state;
      const opened = digit(listed, 1).state;
      for (const state of [listed, opened, question(opened).state]) {
        for (const line of render(state)) expect(width(line)).toBeLessThanOrEqual(cols);
        expect(render(state).join('\n')).not.toContain('pwned');
      }
      for (const row of rowsOf(listed)) expect(isClean(row.detail ?? '')).toBe(true);
      expect(isClean(hintOf(opened))).toBe(true);
    }
  });
});

describe('the key help', () => {
  it('lists the ? that explains an item of /inbox', () => {
    const help: TuiState = { ...waiting([guided]), cols: 200, rows: 60, overlay: { kind: 'help', scroll: 0 } };
    expect(plain(help)).toMatch(/in \/inbox, \? explains/);
  });
});

describe('/inbox and the run-blocked picker keep the hint that says what is asked', () => {
  it('keeps the command an approval asks about at 40x12', () => {
    const e: Escalation = { ...approval, task: { id: 'task-b', ref: '2', title: 'Refactor the session store to use the new adapter' } };
    const opened = digit(type(waiting([e], { cols: 40, rows: 12 }), '/inbox').state, 1).state;
    expect(plain(opened)).toContain('Run `rm -rf build` ?');
  });

  it('keeps the reason a task failed at 60x11', () => {
    const opened = digit(type(waiting([failed], { cols: 60, rows: 11 }), '/inbox').state, 1).state;
    expect(plain(opened)).toContain('The build failed.');
  });

  it('keeps the message of the run-blocked picker at 80x11', () => {
    const state = reduce(waiting([], { cols: 80, rows: 11 }), { type: 'isolationBlocked', message: 'Tracked files have uncommitted changes', sessionId: 's1' }).state;
    expect(plain(state)).toContain('Tracked files have uncommitted changes');
  });
});

describe('a script the user has not approved', () => {
  const held: Escalation = {
    id: 'unapproved:task-b:0', kind: 'unapproved', task: { id: 'task-b', ref: '#2', title: 'Second' },
    reason: 'Your planner allowlist excludes a command in it ("!git push").', script: 'git fetch origin\ngit push origin main\u001b[2J', options: [{ id: 'run', label: 'Start' }],
    guide: { why: 'Your planner allowlist excludes a command in it ("!git push").', brief: true, recommended: { option: null, reason: 'Only you can tell whether it is safe.' }, effects: { run: 'Starts it now.' }, afterwards: { byItself: true, text: 'The run then carries on by itself.' } },
  };

  it('is answered under its rule and each command it runs on a line of its own', () => {
    const { state } = digit(type(waiting([held]), '/inbox').state, 1);
    const lines = plain(state).split('\n').map((line) => line.replace(/[│|]/g, '').trim());
    const at = lines.indexOf('git fetch origin');
    expect(lines[at - 1]).toContain('excludes a command in it ("!git push").');
    expect(lines[at + 1]).toBe('git push origin main<U+001B>[2J');
    expect(plain(state)).not.toContain('advised');
  });

  it('is all there under ?, where a short terminal cuts it', () => {
    const { state } = press(digit(type(waiting([held], { rows: 8 }), '/inbox').state, 1).state, 'none');
    const explained = reduce(state, { type: 'key', key: { name: 'char', char: '?' } } as Extract<Action, { type: 'key' }>).state;
    expect(explained.overlay?.kind === 'picker' && explained.overlay.picker.explain?.lines.map((l) => l.text)).toEqual(expect.arrayContaining(['git fetch origin', 'git push origin main<U+001B>[2J']));
  });
});
