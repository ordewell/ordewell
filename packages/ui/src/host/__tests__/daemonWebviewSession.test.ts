import { describe, expect, it } from 'vitest';
import type { DaemonRouteId } from '@ordewell/core';
import { daemonCall, type DaemonCallResult, type DaemonTransport } from '../daemonTransport';
import { daemonWebviewSession } from '../daemonWebviewSession';

function over(result: DaemonCallResult) {
  const calls: unknown[][] = [];
  const transport = { call: async (...call: unknown[]) => { calls.push(call); return result; } } as unknown as DaemonTransport;
  const session = daemonWebviewSession((route: DaemonRouteId, params, body) => daemonCall(transport, route, params, body as never) as never, { id: 's1', workspace: '/work' });
  return { session, calls };
}
const ok: DaemonCallResult = { ok: true, status: 200, data: { ok: true, message: 'Done.' } };

describe('daemonWebviewSession', () => {
  it('sends each checkpoint answer to its own route', async () => {
    const { session, calls } = over(ok);
    expect(await session.execute({ command: 'answer_checkpoint', task: 't1', answer: 'approve', reason: 'Half up.', raiseTokens: 5 })).toEqual({ ok: true, message: 'Done.' });
    await session.execute({ command: 'answer_checkpoint', task: 't1', answer: 'reject' });
    expect(calls).toEqual([
      ['plans.checkpointApprove', { sessionId: 's1', taskId: 't1' }, { reason: 'Half up.', raiseTokens: 5 }],
      ['plans.checkpointReject', { sessionId: 's1', taskId: 't1' }, {}],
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
});
