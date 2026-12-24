import { describe, expect, it } from 'vitest';
import type { WsEvent } from '../../apiClient';
import { createInbound } from '../inbound';
import type { Action } from '../reducer';

/*
 * The daemon's sweep of what earlier runs left: the TUI says what it freed and
 * counts what waits for the user, pointing to `ordewell leftovers` and the
 * desktop's Left over list.
 */

function heard(frame: Record<string, unknown>): Action[] {
  const actions: Action[] = [];
  createInbound((action) => { actions.push(action); }, 's1').receive({ type: 'leftovers_swept', workspace: '/ws', ...frame } as unknown as WsEvent);
  return actions;
}

describe('the daemon\'s word that it swept the workspace\'s leftovers', () => {
  it('says what it freed and counts what waits for the user', () => {
    expect(heard({ freed: { bytes: 5 * 1024 * 1024, runs: 3 }, unmerged: 2, unreadable: 1 })).toEqual([{
      type: 'notice',
      level: 'info',
      sessionId: 's1',
      message: 'Freed 5.0 MB from 3 earlier runs. Left for you: 2 earlier runs with unmerged work and 1 folder git can no longer read (run `ordewell leftovers`, or see the desktop\'s Left over list).',
    }]);
  });

  it('says what it freed of landed tasks\' worktrees in runs it kept, alone or beside whole runs', () => {
    expect(heard({ freed: { bytes: 2 * 1024 * 1024, runs: 0, worktrees: 1 }, unmerged: 1, unreadable: 0 })).toEqual([{
      type: 'notice',
      level: 'info',
      sessionId: 's1',
      message: 'Freed 2.0 MB from 1 landed task\'s worktree. Left for you: 1 earlier run with unmerged work (run `ordewell leftovers`, or see the desktop\'s Left over list).',
    }]);
    expect(heard({ freed: { bytes: 7 * 1024 * 1024, runs: 3, worktrees: 2 }, unmerged: 0, unreadable: 0 })[0]).toMatchObject({
      message: 'Freed 7.0 MB from 3 earlier runs and 2 landed tasks\' worktrees.',
    });
  });

  it('says nothing when it freed nothing and nothing waits', () => {
    expect(heard({ freed: { bytes: 0, runs: 0 }, trimmed: { bytes: 0, sessions: 0 }, unmerged: 0, unreadable: 0 })).toEqual([]);
  });

  it('says whose logs the same pass removed, sessions unopened for 60 days', () => {
    expect(heard({ freed: { bytes: 0, runs: 0 }, trimmed: { bytes: 3 * 1024 * 1024, sessions: 2 }, unmerged: 0, unreadable: 0 })).toEqual([{
      type: 'notice',
      level: 'info',
      sessionId: 's1',
      message: 'Removed 3.0 MB of logs from 2 sessions unopened for 60 days.',
    }]);
  });

  it('says how many unused sessions the same pass deleted', () => {
    expect(heard({ freed: { bytes: 0, runs: 0 }, trimmed: { bytes: 0, sessions: 0 }, deleted: { sessions: 3, days: 90 }, unmerged: 0, unreadable: 0 })).toEqual([{
      type: 'notice',
      level: 'info',
      sessionId: 's1',
      message: 'Deleted 3 sessions unused for 90 days.',
    }]);
  });
});
