import { afterEach, describe, expect, it, vi } from 'vitest';
import { DISCONNECTED_CLOSE_CODE, type ConnectedMachine } from '@ordewell/core';
import { initialState, reduce } from '../reducer';
import { render } from '../render';
import { createInbound } from '../inbound';
import { sessionLink } from '../sessionLink';
import type { SocketEnd, WsEvent } from '../../apiClient';
import type { TuiState } from '../state';
import type { Action } from '../reducers/shared';
import { stripAnsi } from '../ansi';

/*
 * Who is connected (ADR-0084 M9), as the TUI on the machine doing the work
 * shows it, and what a disconnected TUI does.
 */
const SESSION = 'session-1';
const laptop: ConnectedMachine = { id: 'laptop-id', name: 'laptop', since: '2026-12-07T10:00:00.000Z' };
const tablet: ConnectedMachine = { id: 'tablet-id', name: 'tablet', since: '2026-12-07T10:05:00.000Z' };

const act = (state: TuiState, action: Action): TuiState => reduce(state, action).state;
const press = (state: TuiState, name: string) => reduce(state, { type: 'key', key: { name } });
const command = (state: TuiState, text: string) => press({ ...state, editor: { ...state.editor, text, cursor: text.length } }, 'enter');
const screen = (state: TuiState): string => stripAnsi(render(state).join('\n'));
const start = () => initialState({ sessionId: SESSION, rows: 30, cols: 100 });
const joined = (state: TuiState, ...machines: ConnectedMachine[]) => act(state, { type: 'presenceChanged', sessionId: SESSION, machines });

describe('the line over the chat', () => {
  it('names the machine that joined last and counts them, until they leave', () => {
    const two = joined(start(), laptop, tablet);

    expect(screen(two)).toContain('Controlled from tablet · 2 connected · /remote');
    expect(screen(joined(two))).not.toContain('Controlled from');
    expect(screen(act(two, { type: 'presenceCleared' }))).not.toContain('Controlled from');
  });

  it('says nothing of another session\'s machines', () => {
    const elsewhere = act(start(), { type: 'presenceChanged', sessionId: 'session-2', machines: [laptop] });

    expect(screen(elsewhere)).not.toContain('Controlled from');
  });

  it('is fed by the socket, whose new connection starts from none', () => {
    const actions: Action[] = [];
    const inbound = createInbound((action) => actions.push(action), SESSION);

    inbound.receive({ type: 'connected', sessionId: SESSION } as unknown as WsEvent);
    inbound.receive({ type: 'presence', sessionId: SESSION, machines: [laptop] });

    expect(actions.slice(1)).toEqual([
      { type: 'presenceCleared' },
      { type: 'presenceChanged', sessionId: SESSION, machines: [laptop] },
    ]);
  });
});

describe('/sessions', () => {
  it('says who is on each session', () => {
    const listing = command(start(), '/sessions').state;
    const listed = act(listing, { type: 'sessionsLoaded', sessions: [
      { id: SESSION, goal: 'Build it', taskCount: 1, status: 'draft', createdAt: '', connected: [laptop] },
    ] });

    expect(screen(listed)).toContain('Controlled from laptop · 1 connected');
  });
});

describe('/remote while other machines are connected', () => {
  it('lists them and disconnects the one picked, after saying what that does not do', () => {
    const listed = command(joined(start(), laptop, tablet), '/remote').state;
    expect(screen(listed)).toContain('Connected now');
    expect(screen(listed)).toContain('laptop');
    expect(screen(listed)).toContain('Anyone who can SSH in can connect again.');

    const asked = press(listed, 'enter').state;
    expect(screen(asked)).toContain('Disconnect laptop?');
    // The card wraps its text inside its frame.
    expect(screen(asked).replace(/[│\s]+/g, ' ')).toContain('To lock a machine out, remove its SSH key.');
    const { effects } = press(asked, 'enter');

    expect(effects).toEqual([{ type: 'disconnectMachine', sessionId: SESSION, machine: 'laptop-id', name: 'laptop' }]);
  });

  it('still shows how to connect, from its last row or by naming a system', () => {
    const listed = command(joined(start(), laptop), '/remote').state;

    const picked = press(press(listed, 'down').state, 'enter');

    expect(picked.effects).toEqual([]);
    expect(picked.state.overlay).toBeNull();
    expect(screen(picked.state)).toContain('ordewell tui --ssh');
    expect(command(joined(start(), laptop), '/remote linux').state.overlay).toBeNull();
  });

  it('is the guide alone, as before, with nobody connected', () => {
    const { state } = command(start(), '/remote');

    expect(state.overlay).toBeNull();
    expect(screen(state)).toContain('ordewell tui --ssh');
  });
});

describe('a message from another machine', () => {
  it('is marked with it', () => {
    const said = act(start(), { type: 'sessionMessage', sessionId: SESSION, message: { type: 'planner_turn_started', turnId: 't1', prompt: 'use sqlite', from: { machine: 'laptop', elsewhere: true } } });

    expect(screen(said)).toContain('use sqlite · from laptop');
  });
});

describe('a TUI that was disconnected', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('says so and does not come back on its own, until it is used again', async () => {
    vi.useFakeTimers();
    const actions: Action[] = [];
    let end: (how: SocketEnd) => void = () => {};
    const followSession = vi.fn(() => ({
      ready: Promise.resolve(true),
      ended: new Promise<SocketEnd | null>((resolve) => { end = resolve; }),
      close: () => {},
    }));
    const api = { followSession, followChild: vi.fn(), getChild: vi.fn() };
    const link = sessionLink({ api, dispatch: (action: Action) => actions.push(action) }, SESSION);
    await link.ensure();

    end({ code: DISCONNECTED_CLOSE_CODE, reason: 'Disconnected on studio' });
    await vi.advanceTimersByTimeAsync(120_000);

    expect(followSession).toHaveBeenCalledTimes(1);
    expect(actions).toContainEqual({ type: 'disconnected', sessionId: SESSION, reason: 'Disconnected on studio' });
    expect(screen(act(start(), { type: 'disconnected', sessionId: SESSION, reason: 'Disconnected on studio' })))
      .toContain('Disconnected on studio. It connects again when you send a message or open the session.');

    await link.ensure();
    expect(followSession).toHaveBeenCalledTimes(2);
  });
});
