import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRunnerSession, makeSession, taskOf } from './sessionTestKit';
import { FakeWorktreeIsolation } from '../../testing';
import { createTask, type LegacyPlanState, type Task } from '../../models/Task';
import { loadSession, saveSession } from '../../utils/sessionStore';
import { openTaskLog, type TaskLogFile } from '../../utils/taskLogStore';
import { UNCHECKED_REASON } from '../../models/settleFromLog';
import type { IRunner } from '../../interfaces/IRunner';

/** Git as a test drives it, with a hook at the moment a landing starts. */
class Isolation extends FakeWorktreeIsolation {
  landingStarts?: () => void;
  /** At the moment an ops task's checkout is compared with how it started. */
  checkStarts?: () => void;
  override changedSince(...args: Parameters<FakeWorktreeIsolation['changedSince']>): ReturnType<FakeWorktreeIsolation['changedSince']> {
    this.checkStarts?.();
    return super.changedSince(...args);
  }
  override integrate(...args: Parameters<FakeWorktreeIsolation['integrate']>): ReturnType<FakeWorktreeIsolation['integrate']> {
    this.landingStarts?.();
    return super.integrate(...args);
  }
}

/**
 * The host dies at one point of a task's end, and a new host reads back only
 * what reached the disk by then (ADR-0081). Each case freezes the disk at its
 * crash point: every save and every log line after it is lost, as a kill -9
 * loses them, and the plan is loaded from the files alone.
 */

let workspace: string;
beforeEach(() => { workspace = mkdtempSync(join(tmpdir(), 'ordewell-crash-')); });
afterEach(() => { rmSync(workspace, { recursive: true, force: true }); });

const task = (id: string, order: number, over: Partial<Task> = {}): Task =>
  ({ ...createTask({ id, order, title: `Task ${id}`, prompt: `do ${id}`, assignedRunner: 'claude-code', taskMode: 'acceptEdits', ...over }), ...over });

function plan(tasks: Task[]): LegacyPlanState {
  const now = new Date().toISOString();
  return { tasks, generatedAt: now, status: 'approved', runners: ['claude-code'], lastUpdated: now };
}

/** A host whose saves and task logs reach the real disk until it {@link crash}es. */
function host(isolation: FakeWorktreeIsolation, sessionId?: string, opts: { failVerdictAppend?: true } = {}) {
  let dead = false;
  const sessions: FakeRunnerSession[] = [];
  /** The entry types of each append that reached the disk, one array per write. */
  const appended: string[][] = [];
  const runner = (prefix: string): IRunner => ({
    spawn: vi.fn(async (opts: Parameters<IRunner['spawn']>[0]) => {
      // As a real runner does: its session id comes with its first event, after the spawn.
      const session = new FakeRunnerSession(`${prefix}${sessions.length + 1}`, opts.taskId, null);
      sessions.push(session);
      return session;
    }),
    stop: vi.fn(),
    stopAll: vi.fn(),
    activeCount: 0,
  });
  const session = makeSession({
    isolation,
    sessionId,
    workspaceRoot: () => workspace,
    runner: runner('s'),
    scriptRunner: runner('x'),
    saveSession: (saved, goal, stateRoot, id) => { if (!dead) saveSession(saved, goal, stateRoot, id); },
    openTaskLog: (location, taskId, attempt): TaskLogFile => {
      if (dead) return { attempt: attempt ?? 0, append: () => undefined };
      const file = openTaskLog(location, taskId, attempt);
      return {
        attempt: file.attempt,
        append: (events) => {
          if (opts.failVerdictAppend && events.some((e) => e.type === 'verdict')) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
          if (!dead) { appended.push(events.map((e) => e.type)); file.append(events); }
        },
      };
    },
  });
  const latest = (taskId: string) => sessions.filter((s) => s.taskId === taskId).at(-1)!;
  return {
    session,
    sessions,
    appended,
    latest,
    spawned: () => sessions.map((s) => s.taskId),
    start: () => session.execute({ command: 'run_plan' }, { kind: 'user' }),
    /** The process is gone: nothing more reaches the disk, whatever the session goes on doing in memory. */
    crash: () => { dead = true; },
  };
}

/** A new host, reading the session back from the disk the dead one left. */
function restarted(before: ReturnType<typeof host>, isolation: FakeWorktreeIsolation) {
  const id = before.session.sessionId;
  before.session.destroy();
  const env = host(isolation, id);
  const loaded = loadSession(id, workspace);
  expect(loaded).not.toBeNull();
  env.session.loadPlan(loaded!.plan, 'goal', workspace, { persist: false, sessionId: id });
  return env;
}

async function running(tasks: Task[], isolation: FakeWorktreeIsolation, opts: { failVerdictAppend?: true } = {}) {
  const env = host(isolation, undefined, opts);
  env.session.loadPlan(plan(tasks), 'goal', workspace, { persist: true });
  await env.start();
  await vi.waitFor(() => expect(env.spawned()).toHaveLength(1));
  return env;
}

/** The session id as the disk holds it now, read as a new host would. */
const savedSessionId = (env: ReturnType<typeof host>, taskId: string) =>
  loadSession(env.session.sessionId, workspace)?.plan.tasks.find((t) => t.id === taskId)?.runnerSessionId;

describe('a crash right after the runner reports its session', () => {
  it('keeps the native session id, saved within the second rather than with the next usage save, so Continue can resume it', async () => {
    const isolation = new FakeWorktreeIsolation();
    const before = await running([task('t1', 1)], isolation);
    before.latest('t1').sessionId = 'native-t1';
    before.latest('t1').emitEvent({ type: 'assistant_text_delta', runId: 'r1', text: 'Reading the code' });
    expect(taskOf(before.session, 't1')?.runnerSessionId).toBe('native-t1');
    // The usage timer would take five seconds; a status, at most one.
    await vi.waitFor(() => expect(savedSessionId(before, 't1')).toBe('native-t1'), { timeout: 1500 });

    before.crash();
    const after = restarted(before, isolation);

    expect(taskOf(after.session, 't1')).toMatchObject({ status: 'failed', runnerSessionId: 'native-t1', runnerSessionOwner: 'claude-code' });
    after.session.destroy();
  });
});

const DONE = { status: 'done' as const, summary: 'Added the parser', commit: { subject: 'Add the parser' } };

/** What waits on the user for a task after the restart, and the call that answers it. */
function waitOn(env: ReturnType<typeof host>, taskId: string) {
  return env.session.escalations().find((e) => e.task?.id === taskId);
}

describe('a crash after task_complete(done), before its work lands', () => {
  async function crashedBeforeLanding() {
    const isolation = new Isolation();
    const before = await running([task('t1', 1), task('t2', 2, { dependencies: ['t1'] })], isolation);
    isolation.landingStarts = () => before.crash();
    before.latest('t1').reportComplete(DONE);
    await vi.waitFor(() => expect(isolation.taskIdsFor('integrate')).toEqual(['t1']));
    return before;
  }

  it('keeps the passed verdict and its handoff: the landing is owed, not failed', async () => {
    const before = await crashedBeforeLanding();

    const after = restarted(before, new Isolation());

    expect(taskOf(after.session, 't1')).toMatchObject({
      status: 'awaiting_user',
      awaitingReason: 'landing-failed',
      verdict: { outcome: 'pass', reported: 'done' },
      handoff: { summary: 'Added the parser', commit: { subject: 'Add the parser' } },
    });
    expect(waitOn(after, 't1')).toMatchObject({ kind: 'landing-failed' });
    // Git refused nothing: the host stopped (#31 review F3).
    expect(waitOn(after, 't1')?.reason).toContain('Ordewell stopped before its work landed');
    expect(waitOn(after, 't1')?.reason).not.toContain('git');
    after.session.destroy();
  });

  it('lands the kept work when asked, with no model turn spent again', async () => {
    const before = await crashedBeforeLanding();
    const isolation = new Isolation();
    const after = restarted(before, isolation);

    expect(await after.session.answerEscalation(waitOn(after, 't1')!.id, 'land')).toMatchObject({ ok: true });

    await vi.waitFor(() => expect(taskOf(after.session, 't1')?.status).toBe('completed'));
    expect(taskOf(after.session, 't1')?.verdict?.landingCutShort).toBeUndefined();
    expect(isolation.taskIdsFor('integrate')).toEqual(['t1']);
    expect(after.spawned()).toEqual([]);
    after.session.destroy();
  });
});

/**
 * The runner's `task_complete` was accepted and told "Recorded. End your turn
 * now.", but its turn had not closed, so no verdict was reached yet (#31 F1).
 */
describe('a crash after task_complete was accepted, before its turn closed', () => {
  it('settles the task by the accepted report: the landing is owed, not failed as interrupted', async () => {
    const isolation = new Isolation();
    const before = await running([task('t1', 1)], isolation);
    before.latest('t1').emitEvent({ type: 'completion_received', status: 'done', report: DONE });
    before.crash();

    const after = restarted(before, new Isolation());

    expect(taskOf(after.session, 't1')).toMatchObject({
      status: 'awaiting_user',
      awaitingReason: 'landing-failed',
      verdict: { outcome: 'pass', reported: 'done' },
      handoff: { summary: 'Added the parser', commit: { subject: 'Add the parser' } },
    });
    expect(after.spawned()).toEqual([]);
    after.session.destroy();
  });

  it('fails one that reported failed with its own reason', async () => {
    const isolation = new Isolation();
    const before = await running([task('t1', 1)], isolation);
    before.latest('t1').emitEvent({ type: 'completion_received', status: 'failed', report: { status: 'failed', summary: 'No parser.', reason: 'the grammar is missing' } });
    before.crash();

    const after = restarted(before, new Isolation());

    expect(taskOf(after.session, 't1')).toMatchObject({ status: 'failed', verdict: { outcome: 'fail', reason: 'The runner reported the task failed: the grammar is missing' } });
    after.session.destroy();
  });

  it('leaves one interrupted whose report a later message voided', async () => {
    const isolation = new Isolation();
    const before = await running([task('t1', 1)], isolation);
    before.latest('t1').emitEvent({ type: 'completion_received', status: 'done', report: DONE });
    before.latest('t1').emitEvent({ type: 'message_delivered', messageId: 'm1', text: 'also add the lexer' });
    await new Promise((resolve) => setTimeout(resolve, 80));
    before.crash();

    const after = restarted(before, new Isolation());

    expect(taskOf(after.session, 't1')).toMatchObject({ status: 'failed', verdict: { reason: 'It was interrupted when Ordewell stopped, and nothing is running it now.' } });
    after.session.destroy();
  });
});

describe('a verdict reached with a handoff', () => {
  it('appends the handoff and the verdict in one write, so no crash falls between them', async () => {
    const isolation = new Isolation();
    const before = await running([task('t1', 1)], isolation);
    isolation.landingStarts = () => before.crash();
    before.latest('t1').reportComplete(DONE);
    await vi.waitFor(() => expect(isolation.taskIdsFor('integrate')).toEqual(['t1']));

    const withVerdict = before.appended.find((types) => types.includes('verdict'));
    expect(withVerdict?.slice(-2)).toEqual(['handoff', 'verdict']);
    before.session.destroy();
  });
});

describe('a verdict whose log write failed', () => {
  it('lands nothing and keeps the work for the user, so no crash can lose a pass that landed (#31 review F3)', async () => {
    const isolation = new Isolation();
    const before = await running([task('t1', 1)], isolation, { failVerdictAppend: true });
    before.latest('t1').reportComplete(DONE);

    await vi.waitFor(() => expect(taskOf(before.session, 't1')?.status).toBe('awaiting_user'));
    expect(isolation.taskIdsFor('integrate')).toEqual([]);
    expect(taskOf(before.session, 't1')).toMatchObject({ awaitingReason: 'landing-failed', verdict: { outcome: 'pass' } });
    before.crash();

    const after = restarted(before, new Isolation());
    expect(taskOf(after.session, 't1')).toMatchObject({ status: 'awaiting_user', awaitingReason: 'landing-failed', verdict: { outcome: 'pass' } });
    after.session.destroy();
  });
});

describe('a crash in the middle of the landing', () => {
  it('owes the landing again: the verdict stands, and nothing runs again by itself', async () => {
    const isolation = new Isolation();
    const before = await running([task('t1', 1)], isolation);
    isolation.holdIntegration('t1');
    before.latest('t1').reportComplete(DONE);
    // The landing has recorded the tips it would roll back to, as git's does, and is merging.
    await vi.waitFor(() => expect(before.session.planState?.isolation?.run.landing?.taskId).toBe('t1'));
    before.crash();

    const after = restarted(before, new Isolation());

    expect(taskOf(after.session, 't1')).toMatchObject({ status: 'awaiting_user', awaitingReason: 'landing-failed', verdict: { outcome: 'pass' } });
    expect(after.spawned()).toEqual([]);
    after.session.destroy();
  });
});

/**
 * A script that is not read-only is an ops task: it runs in the user's checkout
 * (ADR-0020), and its pass is checked against what it changed there.
 */
describe('a crash after a script task finished', () => {
  const BUILD = [['make', 'build'], ['make', 'test']];
  const script = (id: string) => task(id, 1, { type: 'script', prompt: undefined, taskMode: undefined, commands: BUILD });

  /** Its steps ran and their exits reached the log; the host died before its verdict did. */
  async function ranThenCrashed(codes: number[]) {
    const isolation = new Isolation();
    const before = await running([script('s1')], isolation);
    const session = before.latest('s1');
    codes.forEach((code, i) => {
      session.emitEvent({ type: 'script_run', argv: BUILD[i] });
      session.emitEvent({ type: 'script_exit', durationMs: 5, code, signal: null });
    });
    before.crash();
    return restarted(before, new Isolation());
  }

  it('settles a script whose every step exited 0 from its log, and hands its unchecked checkout to the user', async () => {
    const after = await ranThenCrashed([0, 0]);

    expect(taskOf(after.session, 's1')).toMatchObject({
      status: 'failed',
      verdict: { outcome: 'fail', reason: UNCHECKED_REASON },
      outputSummary: { reviewReason: 'Verified: every step of the script exited 0.' },
    });
    expect(waitOn(after, 's1')?.options.map((o) => o.id)).toContain('complete');
    expect(after.spawned()).toEqual([]);
    after.session.destroy();
  });

  it('settles one whose step failed as failed, with the step that failed', async () => {
    const after = await ranThenCrashed([0, 2]);

    expect(taskOf(after.session, 's1')).toMatchObject({
      status: 'failed',
      verdict: { outcome: 'fail', reason: 'The script failed: `make test` exited with code 2.' },
    });
    after.session.destroy();
  });

  it('leaves one cut off between its steps interrupted: nothing says how it ended', async () => {
    const after = await ranThenCrashed([0]);

    expect(taskOf(after.session, 's1')).toMatchObject({ status: 'failed', verdict: { reason: 'It was interrupted when Ordewell stopped, and nothing is running it now.' } });
    after.session.destroy();
  });

  it('settles one whose verdict was reached from that verdict, and runs nothing of it again by itself', async () => {
    const isolation = new Isolation();
    const before = await running([script('s1')], isolation);
    let checked = false;
    isolation.checkStarts = () => { checked = true; before.crash(); };
    before.latest('s1').reportScriptExit({ outcome: 'passed' });
    await vi.waitFor(() => expect(checked).toBe(true));

    const after = restarted(before, new Isolation());

    expect(taskOf(after.session, 's1')).toMatchObject({
      status: 'failed',
      verdict: { reason: UNCHECKED_REASON },
      outputSummary: { reviewReason: 'Verified: every step of the script exited 0.' },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(after.spawned()).toEqual([]);
    after.session.destroy();
  });
});
