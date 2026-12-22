import { describe, it, expect } from 'vitest';
import { initialState, reduce } from '../reducer';
import { pickerItemsFor, picker } from '../reducers/pickers';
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
