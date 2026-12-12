import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pinSession, unpinSession, type SessionListChange, type watchSessionList } from '@ordewell/core';
import { initialState, reduce, type Action } from '../reducer';
import { runEffect, type EffectDeps, type OrdewellApi } from '../effects';
import { followSessionList, pollSessionList, type SessionListFollow } from '../sessionListFollow';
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

describe('a remote (--ssh) TUI following no session', () => {
  /**
   * The TUI's loop over a daemon on another machine: actions through the
   * reducer, their effects through runEffect, each list read told to the
   * poller as index.ts does for a remote TUI. No file is watched and no
   * socket is open: what `daemon` answers is all it can learn.
   */
  function remoteTui(daemon: { pins: string[]; down?: boolean }) {
    let state = initialState();
    const getSessions = vi.fn(async () => {
      if (daemon.down) throw new Error('socket hang up');
      return SESSIONS.map((s) => ({ ...s }));
    });
    const api = { getSessions, getSessionPins: vi.fn(async () => ({ pins: [...daemon.pins] })) } as unknown as OrdewellApi;
    let pending: Promise<void>[] = [];
    const dispatch = (action: Action): void => {
      const next = reduce(state, action);
      state = next.state;
      for (const effect of next.effects) pending.push(runEffect(effect, deps));
    };
    const poll = pollSessionList(dispatch, 1000);
    const deps = { api, workspace: '/ws', port: 3742, dispatch, sessionListRead: () => poll.ensure() } as unknown as EffectDeps;
    const settle = async (): Promise<void> => {
      while (pending.length > 0) {
        const running = pending;
        pending = [];
        await Promise.all(running);
      }
    };
    /** /sessions typed and entered, its list read. */
    const openPicker = async (): Promise<void> => {
      state = { ...state, editor: { ...state.editor, text: '/sessions', cursor: '/sessions'.length } };
      dispatch({ type: 'key', key: { name: 'enter' } });
      await settle();
    };
    /** One poll's wait, and the read it asked for. */
    const wait = async (ms = 1000): Promise<void> => {
      await vi.advanceTimersByTimeAsync(ms);
      await settle();
    };
    return { get state() { return state; }, dispatch, openPicker, wait, poll, getSessions };
  }

  let tui: ReturnType<typeof remoteTui> | undefined;
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    tui?.poll.dispose();
    tui = undefined;
    vi.useRealTimers();
  });

  it('re-orders the open /sessions picker on a pin made elsewhere, and puts the row back on its unpin', async () => {
    const daemon = { pins: [] as string[] };
    tui = remoteTui(daemon);
    await tui.openPicker();
    expect(rows(tui.state)).toEqual(['New goal', 'Old goal']);

    // VS Code Remote-SSH, or another TUI, pins on that machine.
    daemon.pins = ['old'];
    await tui.wait();
    expect(rows(tui.state)).toEqual(['Old goal', 'New goal']);

    daemon.pins = [];
    await tui.wait();
    expect(rows(tui.state)).toEqual(['New goal', 'Old goal']);
  });

  it('reads no more once the picker is closed', async () => {
    tui = remoteTui({ pins: [] });
    await tui.openPicker();
    tui.dispatch({ type: 'key', key: { name: 'escape' } });
    expect(tui.state.overlay?.kind).not.toBe('picker');
    const reads = tui.getSessions.mock.calls.length;
    await tui.wait(5000);
    expect(tui.getSessions).toHaveBeenCalledTimes(reads);
  });

  it('asks no more on a timer once a read failed', async () => {
    const daemon = { pins: [] as string[], down: false };
    tui = remoteTui(daemon);
    await tui.openPicker();
    daemon.down = true;
    await tui.wait();
    const reads = tui.getSessions.mock.calls.length;
    await tui.wait(5000);
    expect(tui.getSessions).toHaveBeenCalledTimes(reads);
  });

  it('keeps one timer however often the list is read, and none after exit', () => {
    const actions: Action[] = [];
    const poll = pollSessionList((action) => actions.push(action), 1000);
    poll.ensure();
    poll.ensure();
    vi.advanceTimersByTime(1000);
    expect(actions).toEqual([{ type: 'sessionsChanged' }]);
    poll.ensure();
    poll.dispose();
    poll.ensure();
    vi.advanceTimersByTime(5000);
    expect(actions).toHaveLength(1);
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
