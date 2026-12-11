import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pinSession, unpinSession, type SessionListChange, type watchSessionList } from '@ordewell/core';
import { initialState, reduce, type Action } from '../reducer';
import { followSessionList, type SessionListFollow } from '../sessionListFollow';
import type { SessionView, TuiState } from '../state';

/*
 * A TUI launched without rejoining follows no session and holds no socket, so
 * the daemon's `sessions_changed` never reaches it. It hears a pin made in the
 * desktop or VS Code from the workspace's files, and its open /sessions picker
 * re-orders with no reopening.
 */

const SESSIONS: SessionView[] = [
  { id: 'new', goal: 'New goal', taskCount: 1, status: 'draft', createdAt: '' },
  { id: 'old', goal: 'Old goal', taskCount: 2, status: 'draft', createdAt: '' },
];

function rows(state: TuiState): string[] {
  if (state.overlay?.kind !== 'picker') throw new Error('no picker open');
  return state.overlay.picker.items.map((item) => item.label);
}

/** /sessions typed into a TUI with no session open, its list read with `pins`. */
function openPicker(pins: string[]): TuiState {
  const base = initialState();
  const typed = { ...base, editor: { ...base.editor, text: '/sessions', cursor: '/sessions'.length } };
  const opened = reduce(typed, { type: 'key', key: { name: 'enter' } });
  expect(opened.effects).toContainEqual({ type: 'loadSessions' });
  return reduce(opened.state, { type: 'sessionsLoaded', sessions: SESSIONS, pins }).state;
}

describe('a TUI following no session', () => {
  it('watches once, and says the list changed whenever the files do', () => {
    const actions: Action[] = [];
    let heard: ((change: SessionListChange) => void) | undefined;
    const watch = vi.fn((_workspace: string, listener: (change: SessionListChange) => void) => {
      heard = listener;
      return { dispose: vi.fn() };
    });
    const follow = followSessionList('/ws', (action) => actions.push(action), watch);
    follow.ensure();
    follow.ensure();
    expect(watch).toHaveBeenCalledTimes(1);
    expect(watch.mock.calls[0][0]).toBe('/ws');
    heard!('pins');
    expect(actions).toEqual([{ type: 'sessionsChanged' }]);
  });

  it('asks again on the next read when the workspace had no state folder to watch yet', () => {
    const watch = vi.fn<typeof watchSessionList>()
      .mockReturnValueOnce(undefined)
      .mockReturnValue({ dispose: () => {} });
    const follow = followSessionList('/ws', () => {}, watch);
    follow.ensure();
    follow.ensure();
    follow.ensure();
    expect(watch).toHaveBeenCalledTimes(2);
  });

  it('stops on exit, and starts no watch after it', () => {
    const dispose = vi.fn();
    const watch = vi.fn(() => ({ dispose }));
    const follow = followSessionList('/ws', () => {}, watch);
    follow.ensure();
    follow.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
    follow.ensure();
    expect(watch).toHaveBeenCalledTimes(1);
  });
});

describe('a pin made on another surface, with no session open in the TUI', () => {
  let workspace: string;
  let follow: SessionListFollow | undefined;
  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-tui-pins-'));
    fs.mkdirSync(path.join(workspace, '.ordewell'));
  });
  afterEach(() => {
    follow?.dispose();
    follow = undefined;
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('re-orders the open /sessions picker, and its unpin puts the row back', async () => {
    const actions: Action[] = [];
    follow = followSessionList(workspace, (action) => actions.push(action));
    let state = openPicker([]);
    // The read that opened the picker started the watch (the loadSessions effect).
    follow.ensure();
    expect(rows(state)).toEqual(['New goal', 'Old goal']);

    // The desktop or VS Code pins through core; no socket says so here.
    pinSession(workspace, 'old');
    await vi.waitFor(() => expect(actions).toContainEqual({ type: 'sessionsChanged' }));
    const changed = reduce(state, actions.shift()!);
    expect(changed.effects).toEqual([{ type: 'loadSessions' }]);
    state = reduce(changed.state, { type: 'sessionsLoaded', sessions: SESSIONS, pins: ['old'] }).state;
    expect(rows(state)).toEqual(['Old goal', 'New goal']);

    actions.length = 0;
    unpinSession(workspace, 'old');
    await vi.waitFor(() => expect(actions).toContainEqual({ type: 'sessionsChanged' }));
    expect(reduce(state, actions.shift()!).effects).toEqual([{ type: 'loadSessions' }]);
  });
});
