import { describe, it, expect, vi } from 'vitest';
import { runEffect, type EffectDeps } from '../effects';
import { initialState, reduce, type Action } from '../reducer';
import { pickerItemsFor, picker } from '../reducers/pickers';

const FULL = 'session-1111-29727e05';
const row = (id: string) => ({ id, goal: 'Write the changelog', taskCount: 1, status: 'draft', createdAt: '2026-12-01T09:00:00.000Z' });

function setup(rows: object[]) {
  const actions: Action[] = [];
  const api = {
    deleteSession: vi.fn().mockResolvedValue({ ok: true }),
    getSessions: vi.fn().mockResolvedValue(rows),
    getSessionPins: vi.fn().mockResolvedValue({ pins: [] }),
  };
  const deps = { api, workspace: '/ws', dispatch: (a: Action) => actions.push(a) } as unknown as EffectDeps;
  return { api, actions, deps };
}

describe('/delete', () => {
  it('asks about the session a short id names, deleting nothing yet', async () => {
    const { api, actions, deps } = setup([row(FULL)]);
    await runEffect({ type: 'deleteSession', sessionId: '29727e05' }, deps);
    expect(api.deleteSession).not.toHaveBeenCalled();
    expect(actions).toContainEqual({ type: 'deleteSessionResolved', id: FULL });
  });

  it('keeps --discard-unmerged through the question, for a prefix after session- too', async () => {
    const { api, actions, deps } = setup([row(FULL)]);
    await runEffect({ type: 'deleteSession', sessionId: '1111', discardUnmerged: true }, deps);
    const asked = actions.reduce((s, a) => reduce(s, a).state, initialState());
    const { effects } = reduce(asked, { type: 'key', key: { name: 'enter' } });
    for (const effect of effects) await runEffect(effect, deps);
    expect(api.deleteSession).toHaveBeenCalledWith(FULL, '/ws', { discardUnmerged: true });
    expect(actions).toContainEqual({ type: 'sessionDeleted', sessionId: FULL });
    expect(actions).toContainEqual({ type: 'notice', message: `Deleted ${FULL}.` });
  });

  it('deletes nothing when the short id names two sessions', async () => {
    const { api, actions, deps } = setup([row(FULL), row('session-2222-29727e05')]);
    await runEffect({ type: 'deleteSession', sessionId: '29727e05' }, deps);
    expect(api.deleteSession).not.toHaveBeenCalled();
    expect(actions).toContainEqual(expect.objectContaining({ type: 'failed', message: expect.stringContaining('more than one') }));
  });

  it('passes a full id or an unmatched id straight to the daemon', async () => {
    const fullSetup = setup([row(FULL)]);
    await runEffect({ type: 'deleteSession', sessionId: FULL }, fullSetup.deps);
    expect(fullSetup.api.deleteSession).toHaveBeenCalledWith(FULL, '/ws', { discardUnmerged: false });

    const missSetup = setup([row(FULL)]);
    await runEffect({ type: 'deleteSession', sessionId: 'deadbeef' }, missSetup.deps);
    expect(missSetup.api.deleteSession).toHaveBeenCalledWith('deadbeef', '/ws', { discardUnmerged: false });
  });

  it('says that an answering planner will be stopped', async () => {
    const { actions, deps } = setup([{ ...row(FULL), planner: { live: true } }]);
    await runEffect({ type: 'loadSessions' }, deps);
    const state = actions.reduce((s, a) => reduce(s, a).state, initialState());
    const items = pickerItemsFor(state, { kind: 'delete-session' });
    const overlay = { kind: 'picker' as const, picker: picker('Delete a session', items, { kind: 'delete-session' }) };
    expect(reduce({ ...state, overlay }, { type: 'key', key: { name: 'enter' } }).state.overlay).toMatchObject({
      message: 'The planner is answering now. Deleting stops it and removes its plan and conversation for good.',
    });
  });

  it('keeps the run warning when a session has both a run and an answering planner', async () => {
    const { actions, deps } = setup([{ ...row(FULL), run: { live: true, done: 0, total: 1 }, planner: { live: true } }]);
    await runEffect({ type: 'loadSessions' }, deps);
    const state = actions.reduce((s, a) => reduce(s, a).state, initialState());
    const items = pickerItemsFor(state, { kind: 'delete-session' });
    const overlay = { kind: 'picker' as const, picker: picker('Delete a session', items, { kind: 'delete-session' }) };
    expect(reduce({ ...state, overlay }, { type: 'key', key: { name: 'enter' } }).state.overlay).toMatchObject({
      message: 'It is running now. Deleting stops the run and removes its plan and conversation for good.',
    });
  });
});
