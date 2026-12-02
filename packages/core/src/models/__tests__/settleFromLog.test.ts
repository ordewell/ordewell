import { describe, expect, it } from 'vitest';
import { createTask, type LegacyPlanState, type Task, type Verdict } from '../Task';
import { settleReachedVerdicts, type AttemptLog } from '../settleFromLog';
import { startAttemptUsage } from '../Usage';
import type { IsolationRun, IsolationTaskStatus } from '../../interfaces/IWorktreeIsolation';
import type { TaskLogEvent, VerdictOwes } from '../TaskLog';

/** The reload half of ADR-0081, over a saved plan and its attempts' logs as a crash left them. */

const AT = '2026-12-02T10:00:00.000Z';
const PASSED: Verdict = { outcome: 'pass', reason: 'The runner reported the task done: parser added', checks: [], decidedAt: AT, reported: 'done' };
const FAILED: Verdict = { outcome: 'fail', reason: 'The runner reported the task failed: no tests', checks: [], decidedAt: AT, reported: 'failed' };

function running(over: Partial<Task> = {}): Task {
  return { ...createTask({ id: 't1', order: 1, title: 'Add the parser', prompt: 'add it', assignedRunner: 'claude-code' }), status: 'in_progress', ...over };
}

function planOf(task: Task, record?: { status: IsolationTaskStatus; readOnly?: true }): LegacyPlanState {
  const run = record ? { tasks: { t1: { taskId: 't1', ...record } } } as unknown as IsolationRun : undefined;
  return { tasks: [task], generatedAt: AT, status: 'approved', runners: ['claude-code'], lastUpdated: AT, ...(run ? { isolation: { run, resolvers: {} } } : {}) };
}

const reached = (verdict: Verdict, owes: VerdictOwes): TaskLogEvent[] => [
  { type: 'handoff', handoff: { summary: 'parser added', findings: [], findingCount: 0, attempt: 2 } },
  { type: 'verdict', verdict, owes, summary: { reviewReason: verdict.reason, logTail: '', capturedAt: AT } },
];

function settled(plan: LegacyPlanState, log: AttemptLog | undefined): Task {
  settleReachedVerdicts(plan, () => log);
  return plan.tasks[0];
}

describe('settleReachedVerdicts', () => {
  it('completes a passed attempt that owed nothing, with its verdict, summary and handoff', () => {
    const task = settled(planOf(running()), { attempt: 2, events: reached(PASSED, 'nothing') });

    expect(task).toMatchObject({
      status: 'completed',
      verdict: PASSED,
      outputSummary: { reviewReason: 'The runner reported the task done: parser added' },
      handoff: { summary: 'parser added', attempt: 2 },
    });
  });

  it('owes the landing of a passed attempt whose record has not merged', () => {
    const task = settled(planOf(running(), { status: 'active' }), { attempt: 2, events: reached(PASSED, 'landing') });

    expect(task).toMatchObject({ status: 'awaiting_user', awaitingReason: 'landing-failed', verdict: { ...PASSED, landingCutShort: true } });
  });

  it('completes one whose record was saved merged: its landing happened', () => {
    const task = settled(planOf(running(), { status: 'merged' }), { attempt: 2, events: reached(PASSED, 'landing') });

    expect(task).toMatchObject({ status: 'completed', verdict: PASSED });
    expect(task.awaitingReason).toBeUndefined();
  });

  it('fails a failed attempt with the verdict it reached, not as interrupted', () => {
    const task = settled(planOf(running(), { status: 'active' }), { attempt: 2, events: reached(FAILED, 'landing') });

    expect(task).toMatchObject({ status: 'failed', verdict: FAILED });
  });

  it('leaves a task whose ledger names a later attempt than the log: that attempt died before its log opened', () => {
    const task = settled(planOf(running({ attemptUsage: [startAttemptUsage(2, 'claude-code', AT), startAttemptUsage(3, 'claude-code', AT)] })), { attempt: 2, events: reached(PASSED, 'nothing') });

    expect(task.status).toBe('in_progress');
    expect(task.verdict).toBeUndefined();
  });

  it('leaves a task whose log reached no verdict, and one not in progress', () => {
    const none = settled(planOf(running()), { attempt: 1, events: [{ type: 'runner_ended' }] });
    const done = settled(planOf(running({ status: 'completed' })), { attempt: 1, events: reached(FAILED, 'nothing') });

    expect(none.status).toBe('in_progress');
    expect(done).toMatchObject({ status: 'completed' });
    expect(done.verdict).toBeUndefined();
  });

  it('settles by an accepted report whose turn never closed, with its handoff', () => {
    const task = settled(planOf(running(), { status: 'active' }), {
      attempt: 2,
      events: [{ type: 'reported', verdict: PASSED, owes: 'landing', handoff: { summary: 'parser added', findings: [], findingCount: 0, attempt: 2 } }],
    });

    expect(task).toMatchObject({ status: 'awaiting_user', awaitingReason: 'landing-failed', verdict: PASSED, handoff: { summary: 'parser added' } });
  });

  it('leaves a report that a later turn or message voided, and lets a reached verdict supersede one', () => {
    const voided = settled(planOf(running()), { attempt: 2, events: [{ type: 'reported', verdict: PASSED, owes: 'nothing' }, { type: 'message_delivered', messageId: 'm1', text: 'one more thing' }] });
    const superseded = settled(planOf(running()), { attempt: 2, events: [{ type: 'reported', verdict: PASSED, owes: 'nothing' }, ...reached(FAILED, 'nothing')] });

    expect(voided.status).toBe('in_progress');
    expect(superseded).toMatchObject({ status: 'failed', verdict: FAILED });
  });

  it('times out a script whose step ran out of time, from its exit alone', () => {
    const task = settled(planOf(running({ type: 'script', commands: [['make', 'test']], timeoutMs: 60_000 })), {
      attempt: 1,
      events: [{ type: 'script_run', argv: ['make', 'test'] }, { type: 'script_exit', durationMs: 60_000, code: null, signal: 'SIGTERM', timedOut: true }],
    });

    expect(task).toMatchObject({ status: 'failed', verdict: { outcome: 'fail', reason: 'The script failed: the time limit of 1 minute ran out while `make test` ran, so it was ended.' } });
  });
});
