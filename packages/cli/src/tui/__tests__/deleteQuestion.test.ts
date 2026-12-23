import { describe, it, expect, vi } from 'vitest';
import { initialState, reduce, type Action } from '../reducer';
import { runEffect, type EffectDeps } from '../effects';
import { pickerItemsFor, picker } from '../reducers/pickers';
import { lastMessage } from './chat';
import type { SessionView, TuiState } from '../state';

const session = (id: string, run?: SessionView['run']): SessionView =>
  ({ id, goal: 'Write the changelog', taskCount: 2, status: run ? 'approved' : 'draft', createdAt: '2026-12-01T09:00:00.000Z', run });

describe('/delete tells sessions apart and says when a run will stop', () => {
  const base: TuiState = { ...initialState(), sessions: [session('session-aaaa0001'), session('session-bbbb0002', { live: true, done: 0, total: 1 })] };
  const items = pickerItemsFor(base, { kind: 'delete-session' });
  const ask = (index: number) => reduce(
    { ...base, overlay: { kind: 'picker', picker: picker('Delete a session', items, { kind: 'delete-session' }, { index }) } },
    { type: 'key', key: { name: 'enter' } },
  ).state.overlay;

  it('shows the short id on each row', () => {
    expect(items.map((i) => i.detail)).toEqual(['2 tasks · draft · aaaa0001', '2 tasks · running 0/1 · bbbb0002']);
  });

  it('names the session by its short id', () => {
    expect(ask(0)).toMatchObject({ title: 'Delete session aaaa0001?', message: 'Its plan and conversation are removed for good.' });
  });

  it('says that a running session will be stopped', () => {
    expect(ask(1)).toMatchObject({
      title: 'Delete session bbbb0002?',
      message: 'It is running now. Deleting stops the run and removes its plan and conversation for good.',
    });
  });

  it('leaves the /sessions list without ids', () => {
    expect(pickerItemsFor(base, { kind: 'load-session' }).map((i) => i.detail)).toEqual(['2 tasks · draft', '2 tasks · running 0/1']);
  });
});

describe('/delete and a session another live process holds', () => {
  const ID = 'session-cccc0003';
  const holder = { pid: 76279, host: { kind: 'daemon', port: 49558, ownerPid: 76271 } };

  /** What Enter on the session's row does, the list as the daemon answered it. */
  async function choose(row: object) {
    const actions: Action[] = [];
    const api = {
      getSessions: vi.fn().mockResolvedValue([{ id: ID, goal: 'Write the changelog', taskCount: 2, status: 'approved', createdAt: '2026-12-01T09:00:00.000Z', ...row }]),
      getSessionPins: vi.fn().mockResolvedValue({ pins: [] }),
    };
    await runEffect({ type: 'loadSessions' }, { api, workspace: '/ws', dispatch: (a: Action) => actions.push(a) } as unknown as EffectDeps);
    const state = actions.reduce((s, a) => reduce(s, a).state, initialState());
    const overlay = { kind: 'picker' as const, picker: picker('Delete a session', pickerItemsFor(state, { kind: 'delete-session' }), { kind: 'delete-session' }) };
    return reduce({ ...state, overlay }, { type: 'key', key: { name: 'enter' } });
  }

  it('says where it is running and offers no delete, which would be refused', async () => {
    const { state, effects } = await choose({ run: { live: true }, heldBy: holder });
    expect(state.overlay).toMatchObject({ kind: 'picker' });
    expect(effects).toEqual([]);
    expect(lastMessage(state)).toMatchObject({
      role: 'error',
      text: 'Session cccc0003 is running in a TUI (pid 76271), through its daemon on port 49558 (pid 76279). Stop it there first, then delete it.',
    });
  });

  it.each([
    ['a VS Code window (extension host pid 812)', { pid: 812, host: { kind: 'vscode' } }],
    ['an Ordewell process (pid 813)', { pid: 813 }],
  ])('names %s', async (name, heldBy) => {
    const { state } = await choose({ run: { live: true }, heldBy });
    expect(lastMessage(state)).toMatchObject({ text: expect.stringContaining(`is running in ${name}. Stop it there first`) });
  });

  it('still asks for one that process only has open, since that delete goes through', async () => {
    const { state } = await choose({ heldBy: holder });
    expect(state.overlay).toMatchObject({ kind: 'confirm', message: 'Its plan and conversation are removed for good.' });
  });
});
