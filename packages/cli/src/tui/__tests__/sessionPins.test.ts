import { describe, expect, it, vi } from 'vitest';
import type { WsEvent } from '../../apiClient';
import { runEffect, type EffectDeps, type OrdewellApi } from '../effects';
import { createInbound } from '../inbound';
import { initialState, reduce, type Action, type Effect } from '../reducer';
import type { SessionView, TuiState } from '../state';

/*
 * The workspace's one pin list, the daemon's: the TUI's session picker shows
 * the pinned sessions first, pins and unpins the highlighted one with ctrl-p,
 * and reads the list again whenever the daemon says it changed, so a pin made
 * in the desktop or VS Code moves the row while the picker is open.
 */

const SESSIONS: SessionView[] = [
  { id: 'new', goal: 'New goal', taskCount: 1, status: 'draft', createdAt: '' },
  { id: 'middle', goal: 'Middle goal', taskCount: 2, status: 'draft', createdAt: '' },
  { id: 'old', goal: 'Old goal', taskCount: 3, status: 'draft', createdAt: '' },
];

function act(state: TuiState, action: Action): { state: TuiState; effects: Effect[] } {
  return reduce(state, action);
}

/** The /sessions picker, open on the list with `pins` laid over it. */
function picker(pins: string[] = []): TuiState {
  const base = initialState();
  const typed = { ...base, editor: { ...base.editor, text: '/sessions', cursor: '/sessions'.length } };
  const opened = act(typed, { type: 'key', key: { name: 'enter' } }).state;
  return act(opened, { type: 'sessionsLoaded', sessions: SESSIONS, pins }).state;
}

function rows(state: TuiState): string[] {
  if (state.overlay?.kind !== 'picker') throw new Error('no picker open');
  return state.overlay.picker.items.map((item) => item.label);
}

function highlighted(state: TuiState): string | undefined {
  if (state.overlay?.kind !== 'picker') throw new Error('no picker open');
  return state.overlay.picker.items[state.overlay.picker.index]?.label;
}

const down = (state: TuiState): TuiState => act(state, { type: 'key', key: { name: 'down' } }).state;

describe('the TUI session picker with pins', () => {
  it('lists the pinned sessions first and says they are pinned; the rest keep the list\'s order', () => {
    const state = picker(['old']);
    expect(rows(state)).toEqual(['Old goal', 'New goal', 'Middle goal']);
    if (state.overlay?.kind !== 'picker') throw new Error('no picker open');
    expect(state.overlay.picker.items.map((item) => item.detail?.startsWith('pinned'))).toEqual([true, false, false]);
  });

  it('pins the highlighted session with ctrl-p, and unpins a pinned one', () => {
    const onOld = down(down(picker()));
    expect(act(onOld, { type: 'key', key: { name: 'ctrl-p' } }).effects).toEqual([{ type: 'setSessionPin', sessionId: 'old', pinned: true }]);

    const pinned = picker(['old']);
    expect(act(pinned, { type: 'key', key: { name: 'ctrl-p' } }).effects).toEqual([{ type: 'setSessionPin', sessionId: 'old', pinned: false }]);
  });

  it('moves the row when the pins come back, the highlight going with it', () => {
    const onOld = down(down(picker()));
    const moved = act(onOld, { type: 'sessionPinsLoaded', pins: ['old'] }).state;
    expect(rows(moved)).toEqual(['Old goal', 'New goal', 'Middle goal']);
    expect(highlighted(moved)).toBe('Old goal');
  });

  it('reads the list again when the daemon says another surface changed it, and re-orders it with no reopening', () => {
    const open = picker();
    const changed = act(open, { type: 'sessionsChanged' });
    expect(changed.effects).toEqual([{ type: 'loadSessions' }]);

    // What the desktop pinned arrives with the list read again.
    const pinnedElsewhere = act(changed.state, { type: 'sessionsLoaded', sessions: SESSIONS, pins: ['middle'] }).state;
    expect(rows(pinnedElsewhere)).toEqual(['Middle goal', 'New goal', 'Old goal']);

    // And its unpin puts the row back.
    const unpinned = act(act(pinnedElsewhere, { type: 'sessionsChanged' }).state, { type: 'sessionsLoaded', sessions: SESSIONS, pins: [] }).state;
    expect(rows(unpinned)).toEqual(['New goal', 'Middle goal', 'Old goal']);
  });

  it('reads nothing on a change while no session list is open: the picker reads it afresh when it opens', () => {
    expect(act(initialState(), { type: 'sessionsChanged' }).effects).toEqual([]);
  });

  it('keeps the pins it had when a list arrives without them (an older daemon)', () => {
    const state = act(picker(['old']), { type: 'sessionsLoaded', sessions: SESSIONS }).state;
    expect(rows(state)).toEqual(['Old goal', 'New goal', 'Middle goal']);
  });
});

describe('the daemon\'s word that the session list changed', () => {
  it('reaches the TUI state from its socket', () => {
    const actions: Action[] = [];
    const inbound = createInbound((action) => { actions.push(action); }, 's1');
    inbound.receive({ type: 'sessions_changed', workspace: '/ws', change: 'pins' } as WsEvent);
    expect(actions).toEqual([{ type: 'sessionsChanged' }]);
  });
});

function deps(api: Record<string, unknown>): EffectDeps & { actions: Action[] } {
  const actions: Action[] = [];
  return {
    api: api as unknown as OrdewellApi,
    workspace: '/ws',
    port: 3742,
    dispatch: (action: Action) => { actions.push(action); },
    actions,
  } as unknown as EffectDeps & { actions: Action[] };
}

describe('pins through the daemon', () => {
  it('reads the pins with the list', async () => {
    const d = deps({
      getSessions: vi.fn(async () => [{ id: 'a', goal: 'A', taskCount: 1, status: 'draft', createdAt: '' }]),
      getSessionPins: vi.fn(async () => ({ pins: ['a'] })),
    });
    await runEffect({ type: 'loadSessions' }, d);
    expect(d.actions).toEqual([{ type: 'sessionsLoaded', sessions: [{ id: 'a', goal: 'A', taskCount: 1, status: 'draft', createdAt: '' }], pins: ['a'] }]);
  });

  it('starts hearing the pins from the files when it reads the list, before the read', async () => {
    const order: string[] = [];
    const d = deps({
      getSessions: vi.fn(async () => { order.push('read'); return []; }),
      getSessionPins: vi.fn(async () => ({ pins: [] })),
    });
    d.followSessionList = () => { order.push('follow'); };
    await runEffect({ type: 'loadSessions' }, d);
    expect(order).toEqual(['follow', 'read']);
  });

  it('says a list was read once it is shown, and not when the read failed', async () => {
    const order: string[] = [];
    let down = false;
    const d = deps({
      getSessions: vi.fn(async () => { if (down) throw new Error('socket hang up'); return []; }),
      getSessionPins: vi.fn(async () => ({ pins: [] })),
    });
    d.dispatch = (action: Action) => { d.actions.push(action); order.push(action.type); };
    d.sessionListRead = () => { order.push('read'); };
    await runEffect({ type: 'loadSessions' }, d);
    expect(order).toEqual(['sessionsLoaded', 'read']);
    down = true;
    order.length = 0;
    await runEffect({ type: 'loadSessions' }, d);
    expect(order).not.toContain('read');
  });

  it('still lists the sessions when the pins cannot be read', async () => {
    const d = deps({
      getSessions: vi.fn(async () => []),
      getSessionPins: vi.fn(async () => { throw new Error('404'); }),
    });
    await runEffect({ type: 'loadSessions' }, d);
    expect(d.actions).toEqual([{ type: 'sessionsLoaded', sessions: [] }]);
  });

  it('pins and unpins through the daemon, and shows the list it answers', async () => {
    const pinSession = vi.fn(async () => ({ pins: ['x', 'a'] }));
    const unpinSession = vi.fn(async () => ({ pins: ['x'] }));
    const d = deps({ pinSession, unpinSession });
    await runEffect({ type: 'setSessionPin', sessionId: 'a', pinned: true }, d);
    expect(pinSession).toHaveBeenCalledWith('a', '/ws');
    await runEffect({ type: 'setSessionPin', sessionId: 'a', pinned: false }, d);
    expect(unpinSession).toHaveBeenCalledWith('a', '/ws');
    expect(d.actions).toEqual([{ type: 'sessionPinsLoaded', pins: ['x', 'a'] }, { type: 'sessionPinsLoaded', pins: ['x'] }]);
  });
});
