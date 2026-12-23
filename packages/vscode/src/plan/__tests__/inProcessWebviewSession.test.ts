import { describe, expect, it, vi } from 'vitest';
import { createTask, type Session } from '@ordewell/core';
import { inProcessWebviewSession } from '../inProcessWebviewSession';

/** The Session's own methods, recorded: what each does is core's to test. */
function over(session: Partial<Record<keyof Session, unknown>>, refuseBlockedRunner?: (runner: string) => Promise<void>) {
  return inProcessWebviewSession({ sessionId: 's1', ...session } as unknown as Session, refuseBlockedRunner);
}

describe('inProcessWebviewSession: a card\'s edit', () => {
  const planTasks = [createTask({ id: 't1', assignedRunner: 'claude-code' })];
  const blocked = vi.fn(async (runner: string) => { throw new Error(`${runner} is signed out.`); });

  it('goes to the Session whole, without the revision no other client could have made stale', async () => {
    const cardEdit = vi.fn();
    await over({ planTasks, cardEdit }, blocked).cardEdit('t1', { kind: 'mode', mode: 'plan' }, 'r1');
    expect(cardEdit.mock.calls).toEqual([['t1', { kind: 'mode', mode: 'plan' }]]);
  });

  it('is refused where it moves the task onto a runner that cannot be picked now, and never for the one it is on', async () => {
    const cardEdit = vi.fn();
    const session = over({ planTasks, cardEdit }, blocked);
    await expect(session.cardEdit('t1', { kind: 'runner', runner: 'codex' })).rejects.toThrow('codex is signed out.');
    expect(cardEdit).not.toHaveBeenCalled();

    await session.cardEdit('t1', { kind: 'runner', runner: 'claude-code' });
    expect(cardEdit).toHaveBeenCalledTimes(1);
  });
});
