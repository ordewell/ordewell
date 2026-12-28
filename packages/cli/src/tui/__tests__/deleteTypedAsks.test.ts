import { describe, it, expect, vi } from 'vitest';
import { runEffect, type EffectDeps } from '../effects';
import { initialState, reduce, type Action, type Step } from '../reducer';

const TWO = 'session-0123456789abcdef0123456789abcde2';
const OTHER = 'session-ffffffffffffffffffffffffffffffff';
const row = (id: string) => ({ id, goal: 'Write the changelog', taskCount: 1, status: 'draft', createdAt: '2026-12-01T09:00:00.000Z' });

/** Types a line and presses Enter; `answer` then presses a key on what that put on screen. `meanwhile` arrives before the daemon answers. */
async function typing(line: string, meanwhile?: Action) {
  const actions: Action[] = [];
  const api = {
    deleteSession: vi.fn().mockResolvedValue({ ok: true }),
    getSessions: vi.fn().mockResolvedValue([row(TWO), row(OTHER)]),
    getSessionPins: vi.fn().mockResolvedValue({ pins: [] }),
    respondApproval: vi.fn().mockResolvedValue({ ok: true }),
  };
  const deps = { api, workspace: '/ws', dispatch: (a: Action) => actions.push(a) } as unknown as EffectDeps;
  let state = initialState({ rows: 30, cols: 120 });
  const take = async (step: Step) => {
    state = step.state;
    if (meanwhile) state = reduce(state, meanwhile).state;
    meanwhile = undefined;
    for (const effect of step.effects) await runEffect(effect, deps);
    for (const action of actions.splice(0)) state = reduce(state, action).state;
  };
  await take(reduce({ ...state, editor: { ...state.editor, text: line, cursor: line.length } }, { type: 'key', key: { name: 'enter' } }));
  return { api, state: () => state, answer: (name: 'enter' | 'escape') => take(reduce(state, { type: 'key', key: { name } })) };
}

describe('/delete with typed text that is not a full session id', () => {
  it('asks about the session it names, and deletes it only once confirmed', async () => {
    const { api, state, answer } = await typing('/delete 2');
    expect(api.deleteSession).not.toHaveBeenCalled();
    expect(state().overlay).toMatchObject({
      kind: 'confirm',
      title: 'Delete session 89abcde2?',
      message: 'Its plan and conversation are removed for good.',
      quote: 'Write the changelog',
    });

    await answer('enter');
    expect(api.deleteSession).toHaveBeenCalledWith(TWO, '/ws', { discardUnmerged: false });
  });

  it('waits behind a prompt that came up before the daemon answered', async () => {
    const { api, state, answer } = await typing('/delete 2', {
      type: 'sessionMessage',
      message: { type: 'approval_request', id: 'ap-1', kind: 'shell_command', subject: 'npm publish', scope: 'npm' },
    });
    expect(state().overlay).toMatchObject({ kind: 'approval', request: { id: 'ap-1' } });

    await answer('escape');
    expect(state().overlay).toMatchObject({ kind: 'confirm', title: 'Delete session 89abcde2?' });
    expect(api.deleteSession).not.toHaveBeenCalled();
  });
});
