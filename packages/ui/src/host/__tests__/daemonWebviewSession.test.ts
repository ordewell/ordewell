import { describe, expect, it } from 'vitest';
import type { DaemonRouteId } from '@ordewell/core';
import { daemonCall, type DaemonCallResult, type DaemonTransport } from '../daemonTransport';
import { daemonWebviewSession } from '../daemonWebviewSession';

function over(result: DaemonCallResult, started = true) {
  const calls: unknown[][] = [];
  const transport = { call: async (...call: unknown[]) => { calls.push(call); return result; } } as unknown as DaemonTransport;
  const session = daemonWebviewSession((route: DaemonRouteId, params, body) => daemonCall(transport, route, params, body as never) as never, { id: 's1', workspace: '/work', client: 'w1', started });
  return { session, calls };
}
const ok: DaemonCallResult = { ok: true, status: 200, data: { ok: true, message: 'Done.' } };

describe('daemonWebviewSession', () => {
  it('sends each checkpoint answer to its own route', async () => {
    const { session, calls } = over(ok);
    expect(await session.execute({ command: 'answer_checkpoint', task: 't1', answer: 'approve', reason: 'Half up.', raiseTokens: 5 })).toEqual({ ok: true, message: 'Done.' });
    await session.execute({ command: 'answer_checkpoint', task: 't1', answer: 'reject', question: 'Drop it?' });
    await session.execute({ command: 'answer_checkpoint', task: 't1', answer: 'reject', reply: true, reason: 'Maria', question: 'Who?' });
    expect(calls).toEqual([
      ['plans.checkpointApprove', { sessionId: 's1', taskId: 't1' }, { reason: 'Half up.', raiseTokens: 5 }],
      ['plans.checkpointReject', { sessionId: 's1', taskId: 't1' }, { question: 'Drop it?' }],
      ['plans.checkpointReject', { sessionId: 's1', taskId: 't1' }, { reason: 'Maria', question: 'Who?', reply: true }],
    ]);
  });

  it('leaves whether anyone waits to the daemon', () => {
    expect(over(ok).session.awaitsCheckpoint('t1')).toBeUndefined();
  });

  it('answers an escalation with what the daemon refused, its payload kept', async () => {
    const payload = { kind: 'merge', result: { outcome: 'blocked', blocked: [{ repo: '.', reason: 'uncommitted-changes', files: ['a.ts'] }] } };
    const { session, calls } = over({ ok: false, status: 400, error: 'HTTP 400', data: { error: 'Merge all stopped.', code: 'refused', payload } });
    expect(await session.answerEscalation('e1', 'merge', 'go', true)).toEqual({ ok: false, outcome: 'refused', message: 'Merge all stopped.', payload });
    expect(calls).toEqual([['plans.answerEscalation', { sessionId: 's1' }, { id: 'e1', option: 'merge', note: 'go', confirmed: true }]]);
  });

  it('sends every other command to the seam\'s one route', async () => {
    const { session, calls } = over(ok);
    expect(await session.execute({ command: 'interrupt_task', task: 't1' })).toEqual({ ok: true, message: 'Done.' });
    expect(calls).toEqual([['plans.executeCommand', { sessionId: 's1' }, { command: 'interrupt_task', task: 't1' }]]);
  });

  it('answers an approval with what the daemon refused', async () => {
    const { session, calls } = over({ ok: false, status: 409, error: 'HTTP 409', data: { error: 'Approval is no longer outstanding.', code: 'approval_not_outstanding' } });
    expect(await session.decideApproval('ap-1', true)).toEqual({ ok: false, outcome: 'refused', message: 'Approval is no longer outstanding.' });
    expect(calls).toEqual([['approvals.decide', { sessionId: 's1', approvalId: 'ap-1' }, { granted: true }]]);
  });

  it('names the plan an edit was made on only where the chat did, and throws a refusal as the daemon gave it', async () => {
    const { session, calls } = over({ ok: true, status: 200, data: { ok: true, revision: 'r2' } });
    expect(await session.cardEdit('t1', { kind: 'mode', mode: 'plan' }, 'r1')).toMatchObject({ revision: 'r2' });
    await session.addTask({ title: 'Docs' });
    await session.removeTask('t1', 'r2');
    expect(calls).toEqual([
      ['plans.cardEdit', { sessionId: 's1', taskId: 't1', revision: 'r1' }, { kind: 'mode', mode: 'plan' }],
      ['plans.addTask', { sessionId: 's1' }, { title: 'Docs' }],
      ['plans.deleteTask', { sessionId: 's1', taskId: 't1', revision: 'r2' }, undefined],
    ]);

    const signIn = { runner: 'codex' };
    const refused = over({ ok: false, status: 409, error: 'HTTP 409', data: { error: 'Codex is signed out.', signIn } }).session;
    await expect(refused.cardEdit('t1', { kind: 'runner', runner: 'codex' })).rejects.toMatchObject({ message: 'Codex is signed out.', signIn });
  });

  it('stops the planner as this window, with what the window had queued', async () => {
    const { session, calls } = over({ ok: true, status: 200, data: { cancelled: true, returned: ['use sqlite'] } });
    expect(await session.stopPlanner()).toEqual({ texts: ['use sqlite'] });
    expect(calls).toEqual([['plans.stopPlanning', { sessionId: 's1' }, { client: 'w1' }]]);
  });

  it('has nothing to stop in a session the daemon does not hold, and asks nothing of one no message started', async () => {
    const gone: DaemonCallResult = { ok: false, status: 404, error: 'HTTP 404', data: { error: 'Unknown session: s1', code: 'session_not_found' } };
    expect(await over(gone).session.stopPlanner()).toEqual({ texts: [] });
    const fresh = over(gone, false);
    expect(await fresh.session.stopPlanner()).toEqual({ texts: [] });
    expect(fresh.calls).toEqual([]);
    await expect(over({ ok: false, error: 'The daemon is gone.' }).session.stopPlanner()).rejects.toThrow('The daemon is gone.');
  });

  it('reads and acts on the run\'s isolated work, each on its own route', async () => {
    const { session, calls } = over({ ok: true, status: 200, data: { ok: true, diff: 'diff --git', plan: null } });
    expect(await session.reviewRunDiff()).toBe('diff --git');
    await session.discardRun();
    await session.cleanupRun();
    await session.resolveConflict('t1');
    expect(calls.map(([route, params]) => [route, params])).toEqual([
      ['plans.isolationDiff', { sessionId: 's1' }], ['plans.isolationDiscard', { sessionId: 's1' }],
      ['plans.isolationCleanup', { sessionId: 's1' }], ['plans.resolveConflict', { sessionId: 's1', taskId: 't1' }],
    ]);
  });
});
