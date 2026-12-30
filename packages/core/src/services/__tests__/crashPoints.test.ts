import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRunnerSession, makeSession, taskOf } from './sessionTestKit';
import { DIRTY_CHECKOUT, fakeConfig, FakeWorktreeIsolation } from '../../testing';
import { createTask, flattenTasks, type LegacyPlanState, type Task } from '../../models/Task';
import { resumeOwed, resumePlan } from '../resumeRun';
import { SessionNotResumable } from '../harness/ordewellBinding';
import { INTERRUPTED_REASON, UNCHECKED_REASON } from '../../models/cutReasons';
import { loadSession, saveSession } from '../../utils/sessionStore';
import { openTaskLog, type TaskLogFile } from '../../utils/taskLogStore';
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
function host(isolation: FakeWorktreeIsolation, sessionId?: string, opts: { failVerdictAppend?: true; losesSessions?: true } = {}) {
  let dead = false;
  const { losesSessions } = opts;
  const sessions: FakeRunnerSession[] = [];
  /** What each spawn was asked, in order. */
  const spawns: Parameters<IRunner['spawn']>[0][] = [];
  /** The entry types of each append that reached the disk, one array per write. */
  const appended: string[][] = [];
  const runner = (prefix: string): IRunner => ({
    spawn: vi.fn(async (opts: Parameters<IRunner['spawn']>[0]) => {
      spawns.push(opts);
      if (losesSessions && opts.resumeSessionId) throw new SessionNotResumable('It belongs to another folder.');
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
    config: fakeConfig({ maxParallelSessions: 8 }),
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
        close: () => file.close?.(),
      };
    },
  });
  const latest = (taskId: string) => sessions.filter((s) => s.taskId === taskId).at(-1)!;
  return {
    session,
    sessions,
    spawns,
    appended,
    latest,
    spawned: () => sessions.map((s) => s.taskId),
    start: () => session.execute({ command: 'run_plan' }, { kind: 'user' }),
    /** The process is gone: nothing more reaches the disk, whatever the session goes on doing in memory. */
    crash: () => { dead = true; },
    /** The host is closed, as an app quits and a daemon is shut down: what the close goes on doing may still write, and must not. */
    quit: () => { session.leaveAsItStands(); session.destroy(); },
  };
}

/** A new host, reading the session back from the disk the dead one left. */
function restarted(before: ReturnType<typeof host>, isolation: FakeWorktreeIsolation, opts: { losesSessions?: true } = {}) {
  const id = before.session.sessionId;
  before.session.destroy();
  const env = host(isolation, id, opts);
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

const resume = (env: ReturnType<typeof host>) => env.session.execute({ command: 'resume_run' }, { kind: 'user' });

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

  it('leaves one whose check never ran to the user at Resume run, with that reason, and runs nothing of it again', async () => {
    const after = await ranThenCrashed([0, 0]);

    expect(await after.session.execute({ command: 'resume_run' }, { kind: 'user' })).toMatchObject({
      ok: true,
      payload: { kind: 'resume', result: { started: [], left: [{ id: 's1', kind: 'script', reason: UNCHECKED_REASON }] } },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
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

/**
 * Resume run (ADR-0081): the one act a host that came back offers, through
 * the commands each wait already has.
 */
describe('Resume run after a crash', () => {

  it('lands a landing the crash cut short once, and only once however often it is asked, then starts what waited on it', async () => {
    const isolation = new Isolation();
    const before = await running([task('t1', 1), task('t2', 2, { dependencies: ['t1'] })], isolation);
    isolation.holdIntegration('t1');
    before.latest('t1').reportComplete(DONE);
    await vi.waitFor(() => expect(before.session.planState?.isolation?.run.landing?.taskId).toBe('t1'));
    before.crash();
    const landing = new Isolation();
    const after = restarted(before, landing);
    // The load alone lands and spawns nothing: that is Resume run's to do, when asked.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(landing.taskIdsFor('integrate')).toEqual([]);
    expect(after.spawned()).toEqual([]);

    const first = await resume(after);

    expect(first).toMatchObject({ ok: true, payload: { kind: 'resume', result: { landed: [{ id: 't1', ref: '#1' }], continued: [], started: [{ id: 't2', ref: '#2' }], left: [] } } });
    expect(taskOf(after.session, 't1')?.status).toBe('completed');
    await vi.waitFor(() => expect(after.spawned()).toEqual(['t2']));

    const second = await resume(after);

    expect(second).toMatchObject({ ok: true, payload: { kind: 'resume', result: { landed: [], continued: [], started: [], left: [] } } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(landing.taskIdsFor('integrate')).toEqual(['t1']);
    expect(after.spawned()).toEqual(['t2']);
    after.session.destroy();
  });

  /** Crashed while t1's landing merged, with t2 waiting on t1; the new host's landing of t1 waits until `release`. */
  async function owedLanding() {
    const isolation = new Isolation();
    const before = await running([task('t1', 1), task('t2', 2, { dependencies: ['t1'] })], isolation);
    isolation.holdIntegration('t1');
    before.latest('t1').reportComplete(DONE);
    await vi.waitFor(() => expect(before.session.planState?.isolation?.run.landing?.taskId).toBe('t1'));
    before.crash();
    const landing = new Isolation();
    const release = landing.holdIntegration('t1');
    return { after: restarted(before, landing), landing, release };
  }

  it('leaves a landing another Resume run has under way to that one: the second lists nothing for the user', async () => {
    const { after, landing, release } = await owedLanding();
    const first = resume(after);
    await vi.waitFor(() => expect(landing.taskIdsFor('integrate')).toEqual(['t1']));

    const second = resume(after);
    release();

    const [a, b] = [await first, await second];
    expect(a).toMatchObject({ ok: true, payload: { result: { landed: [{ id: 't1' }], continued: [], left: [] } } });
    expect(b).toMatchObject({ ok: true, payload: { result: { landed: [], continued: [], left: [] } } });
    expect(b.message).not.toContain('being marked complete');
    // Whichever of the two began the run says it started t2; the other found it under way.
    const started = [a, b].flatMap((out) => (out.payload?.kind === 'resume' ? out.payload.result.started.map((t) => t.id) : []));
    expect(started).toEqual(['t2']);
    await vi.waitFor(() => expect(after.spawned()).toEqual(['t2']));
    expect(landing.taskIdsFor('integrate')).toEqual(['t1']);
    after.session.destroy();
  });

  /** Two independent tasks whose landings git refused before the crash; the new host's landing of each waits until its release. */
  async function twoOwedLandings() {
    const isolation = new Isolation();
    isolation.outcomes.set('t1', 'failed');
    isolation.outcomes.set('t2', 'failed');
    const before = host(isolation);
    before.session.loadPlan(plan([task('t1', 1), task('t2', 2)]), 'goal', workspace, { persist: true });
    await before.start();
    await vi.waitFor(() => expect([...before.spawned()].sort()).toEqual(['t1', 't2']));
    before.latest('t1').reportComplete(DONE);
    before.latest('t2').reportComplete(DONE);
    await vi.waitFor(() => {
      for (const id of ['t1', 't2']) expect(taskOf(before.session, id)).toMatchObject({ status: 'awaiting_user', awaitingReason: 'landing-failed' });
    });
    before.crash();
    const landing = new Isolation();
    const release: Record<string, () => void> = { t1: landing.holdIntegration('t1'), t2: landing.holdIntegration('t2') };
    return { after: restarted(before, landing), landing, release };
  }

  it('says it landed two tasks without running them again', async () => {
    const { after, release } = await twoOwedLandings();
    release.t1!();
    release.t2!();

    const outcome = await resume(after);

    expect(outcome).toMatchObject({ ok: true, payload: { result: { landed: [{ id: 't1' }, { id: 't2' }], left: [] } } });
    expect(outcome.message).toBe('Landed the kept work of task #1 "Task t1" and task #2 "Task t2", without running them again.');
    after.session.destroy();
  });

  it.each([
    { order: ['t1', 't2'] },
    { order: ['t2', 't1'] },
  ])('leaves each of two landings to the Resume run that began it, released in order $order: neither lists nor reports the other\'s', async ({ order }) => {
    const { after, landing, release } = await twoOwedLandings();
    const first = resume(after);
    await vi.waitFor(() => expect(landing.taskIdsFor('integrate')).toEqual(['t1']));
    const second = resume(after);
    await vi.waitFor(() => expect(landing.taskIdsFor('integrate')).toEqual(['t1', 't2']));

    release[order[0]!]!();
    await new Promise((resolve) => setTimeout(resolve, 50));
    release[order[1]!]!();

    const [a, b] = [await first, await second];
    expect(a.message).not.toContain('being marked complete');
    expect(b.message).not.toContain('being marked complete');
    expect(a).toMatchObject({ ok: true, payload: { result: { landed: [{ id: 't1' }], left: [] } } });
    expect(b).toMatchObject({ ok: true, payload: { result: { landed: [{ id: 't2' }], left: [] } } });
    const landed = [a, b].flatMap((out) => (out.payload?.kind === 'resume' ? out.payload.result.landed.map((t) => t.id) : []));
    expect(landed.sort()).toEqual(['t1', 't2']);
    expect(taskOf(after.session, 't1')?.status).toBe('completed');
    expect(taskOf(after.session, 't2')?.status).toBe('completed');
    expect(landing.taskIdsFor('integrate')).toEqual(['t1', 't2']);
    after.session.destroy();
  });

  /** Independent tasks whose landings git refused before the crash, and `waiting` that never started; the new host's landing of each waits until its release. */
  async function owedLandings(ids: string[], waiting: Task[] = []) {
    const isolation = new Isolation();
    for (const id of ids) isolation.outcomes.set(id, 'failed');
    const before = host(isolation);
    before.session.loadPlan(plan([...ids.map((id, i) => task(id, i + 1)), ...waiting]), 'goal', workspace, { persist: true });
    await before.start();
    await vi.waitFor(() => expect([...before.spawned()].sort()).toEqual([...ids].sort()));
    for (const id of ids) before.latest(id).reportComplete(DONE);
    await vi.waitFor(() => {
      for (const id of ids) expect(taskOf(before.session, id)).toMatchObject({ status: 'awaiting_user', awaitingReason: 'landing-failed' });
    });
    before.crash();
    const landing = new Isolation();
    const release: Record<string, () => void> = Object.fromEntries(ids.map((id) => [id, landing.holdIntegration(id)]));
    return { after: restarted(before, landing), landing, release };
  }

  const resumed = (out: Awaited<ReturnType<typeof resume>>, part: 'landed' | 'left' | 'started') =>
    out.payload?.kind === 'resume' ? out.payload.result[part].map((t) => t.id) : [];

  it('a landing the other Resume run had git refuse is reported by that run alone, and tried once', async () => {
    const { after, landing, release } = await owedLandings(['t1', 't2']);
    landing.outcomes.set('t2', 'failed');
    const first = resume(after);
    await vi.waitFor(() => expect(landing.taskIdsFor('integrate')).toEqual(['t1']));
    const second = resume(after);
    await vi.waitFor(() => expect(landing.taskIdsFor('integrate')).toEqual(['t1', 't2']));

    release.t2!();
    const b = await second;
    expect(resumed(b, 'left')).toEqual(['t2']);
    release.t1!();
    const a = await first;

    expect(resumed(a, 'landed')).toEqual(['t1']);
    expect({ aLeft: resumed(a, 'left'), integrate: landing.taskIdsFor('integrate') }).toEqual({ aLeft: [], integrate: ['t1', 't2'] });
    after.session.destroy();
  });

  it('says nothing started that waits on a landing the other Resume run had git refuse', async () => {
    const { after, landing, release } = await owedLandings(['t1', 't2'], [task('t3', 3, { dependencies: ['t2'] })]);
    landing.outcomes.set('t2', 'failed');
    const first = resume(after);
    await vi.waitFor(() => expect(landing.taskIdsFor('integrate')).toEqual(['t1']));
    const second = resume(after);
    await vi.waitFor(() => expect(landing.taskIdsFor('integrate')).toEqual(['t1', 't2']));

    release.t2!();
    const b = await second;
    release.t1!();
    const a = await first;

    expect({ aStarted: resumed(a, 'started'), bStarted: resumed(b, 'started'), bLeft: resumed(b, 'left') }).toEqual({ aStarted: [], bStarted: [], bLeft: ['t2'] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(after.spawned()).toEqual([]);
    after.session.destroy();
  });

  it('lands once and starts what waited once when Execute comes during its landing', async () => {
    const { after, landing, release } = await owedLanding();
    const resumed = resume(after);
    await vi.waitFor(() => expect(landing.taskIdsFor('integrate')).toEqual(['t1']));

    const executed = after.start();
    release();

    expect(await resumed).toMatchObject({ ok: true, payload: { result: { landed: [{ id: 't1' }], left: [] } } });
    expect(await executed).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(after.spawned()).toEqual(['t2']));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(after.spawned()).toEqual(['t2']);
    expect(landing.taskIdsFor('integrate')).toEqual(['t1']);
    after.session.destroy();
  });

  it('lists a landing git refuses again, and starts neither it nor what waits on it', async () => {
    const isolation = new Isolation();
    const before = await running([task('t1', 1), task('t2', 2, { dependencies: ['t1'] }), task('t3', 3, { dependencies: ['t1'] })], isolation);
    isolation.holdIntegration('t1');
    before.latest('t1').reportComplete(DONE);
    await vi.waitFor(() => expect(before.session.planState?.isolation?.run.landing?.taskId).toBe('t1'));
    before.crash();
    const refusing = new Isolation();
    refusing.outcomes.set('t1', 'failed');
    const after = restarted(before, refusing);

    const outcome = await resume(after);

    expect(outcome).toMatchObject({ ok: true, payload: { result: { landed: [], continued: [], started: [], left: [{ id: 't1', kind: 'landing', reason: expect.any(String) }] } } });
    expect(outcome.message).toContain('Task #1 "Task t1"');
    expect(refusing.taskIdsFor('integrate')).toEqual(['t1']);
    expect(taskOf(after.session, 't1')).toMatchObject({ status: 'awaiting_user', awaitingReason: 'landing-failed' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(after.spawned()).toEqual([]);
    after.session.destroy();
  });

  it('says why a landing cannot land again, as landing it from its saved session says, rather than that git refused it', async () => {
    const isolation = new Isolation();
    const before = await running([task('t1', 1)], isolation);
    isolation.holdIntegration('t1');
    before.latest('t1').reportComplete(DONE);
    await vi.waitFor(() => expect(before.session.planState?.isolation?.run.landing?.taskId).toBe('t1'));
    before.crash();
    const refusing = new Isolation();
    refusing.outcomes.set('t1', 'failed');
    const after = restarted(before, refusing);
    after.session.planState!.isolation!.run.tasks.t1!.lostSnapshotWrites = ['api'];

    const outcome = await resume(after);

    expect(outcome).toMatchObject({ ok: true, payload: { result: { landed: [], left: [{ id: 't1', kind: 'landing', retryOnly: true, reason: expect.stringContaining('That write is gone, and landing again brings none of it back: retry it fresh.') }] } } });
    expect(outcome.message).not.toContain('git refused it again');
    after.session.destroy();
  });

  it('continues a task the crash cut in its saved session, telling its runner the host restarted, and starts it no other way', async () => {
    const isolation = new FakeWorktreeIsolation();
    const before = await running([task('t1', 1), task('t2', 2, { dependencies: ['t1'] })], isolation);
    before.latest('t1').sessionId = 'native-t1';
    before.latest('t1').emitEvent({ type: 'assistant_text_delta', runId: 'r1', text: 'Reading the code' });
    await vi.waitFor(() => expect(savedSessionId(before, 't1')).toBe('native-t1'), { timeout: 1500 });
    before.crash();
    const after = restarted(before, isolation);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(after.spawned()).toEqual([]);

    const first = await resume(after);

    expect(first).toMatchObject({ ok: true, payload: { kind: 'resume', result: { landed: [], continued: [{ id: 't1' }], started: [{ id: 't2' }], left: [] } } });
    await vi.waitFor(() => expect(after.spawned()).toEqual(['t1']));
    expect(after.spawns[0]).toMatchObject({ taskId: 't1', resumeSessionId: 'native-t1' });
    expect(after.spawns[0].prompt).toContain('Ordewell restarted');

    // Its dependent waits on it in the run, and starts once it is done.
    after.latest('t1').reportComplete(DONE);
    await vi.waitFor(() => expect(after.spawned()).toEqual(['t1', 't2']));

    expect(await resume(after)).toMatchObject({ ok: true, payload: { result: { landed: [], continued: [], started: [] } } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(after.spawned()).toEqual(['t1', 't2']);
    after.session.destroy();
  });

  it('says a task started, not continued, where its runner could not take the saved session up', async () => {
    const isolation = new FakeWorktreeIsolation();
    const before = await running([task('t1', 1)], isolation);
    before.latest('t1').sessionId = 'native-t1';
    before.latest('t1').emitEvent({ type: 'assistant_text_delta', runId: 'r1', text: 'Reading the code' });
    await vi.waitFor(() => expect(savedSessionId(before, 't1')).toBe('native-t1'), { timeout: 1500 });
    before.crash();
    const after = restarted(before, isolation, { losesSessions: true });

    expect(await resume(after)).toMatchObject({ ok: true, payload: { result: { continued: [], started: [{ id: 't1' }], left: [] } } });

    expect(after.spawns.map((s) => s.resumeSessionId)).toEqual(['native-t1', undefined]);
    after.latest('t1').reportComplete(DONE);
    await vi.waitFor(() => expect(taskOf(after.session, 't1')).toMatchObject({ status: 'completed' }));
    after.session.destroy();
  });

  it('continues the one task the crash cut when nothing else is left to start', async () => {
    const isolation = new FakeWorktreeIsolation();
    const before = await running([task('t1', 1)], isolation);
    before.latest('t1').sessionId = 'native-t1';
    before.latest('t1').emitEvent({ type: 'assistant_text_delta', runId: 'r1', text: 'Reading the code' });
    await vi.waitFor(() => expect(savedSessionId(before, 't1')).toBe('native-t1'), { timeout: 1500 });
    before.crash();
    const after = restarted(before, isolation);

    expect(await resume(after)).toMatchObject({ ok: true, payload: { result: { continued: [{ id: 't1' }], started: [] } } });

    await vi.waitFor(() => expect(after.spawns).toMatchObject([{ taskId: 't1', resumeSessionId: 'native-t1' }]));
    after.latest('t1').reportComplete(DONE);
    await vi.waitFor(() => expect(taskOf(after.session, 't1')?.status).toBe('completed'));
    after.session.destroy();
  });

  it('says nothing started when a dirty checkout holds the run it begins, and names why', async () => {
    const before = host(new FakeWorktreeIsolation());
    before.session.loadPlan(plan([task('t1', 1), task('t2', 2, { dependencies: ['t1'] })]), 'goal', workspace, { persist: true });
    const dirty = new FakeWorktreeIsolation();
    dirty.availability = { active: false, reason: 'dirty' };
    const after = restarted(before, dirty);

    const outcome = await resume(after);

    expect(outcome).toMatchObject({
      ok: true,
      message: 'Nothing started: your checkout has uncommitted changes. Commit or stash them and run again, or run without isolation.',
      payload: { kind: 'resume', result: { landed: [], continued: [], started: [], left: [], blocked: 'Nothing started: your checkout has uncommitted changes. Commit or stash them and run again, or run without isolation.' } },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(after.spawned()).toEqual([]);
    after.session.destroy();
  });

  it.each([
    ['the user starts from their last commit', async (after: ReturnType<typeof host>) => { await after.session.continueFromLastCommit(); }],
    ['the checkout is clean and Resume run is asked again', async (after: ReturnType<typeof host>, dirty: FakeWorktreeIsolation) => { dirty.availability = { active: true }; await resume(after); }],
  ])('continues what the crash cut in its session once %s, after a dirty checkout held the run', async (_when, goOn) => {
    const before = await running([task('t1', 1), task('t2', 2, { dependencies: ['t1'] })], new FakeWorktreeIsolation());
    before.latest('t1').sessionId = 'native-t1';
    before.latest('t1').emitEvent({ type: 'assistant_text_delta', runId: 'r1', text: 'Reading the code' });
    await vi.waitFor(() => expect(savedSessionId(before, 't1')).toBe('native-t1'), { timeout: 1500 });
    before.crash();
    // The run's record is gone, as where it held nothing: the next start decides a run, and the checkout holds it.
    const saved = loadSession(before.session.sessionId, workspace)!;
    delete saved.plan.isolation;
    saveSession(saved.plan, 'goal', workspace, before.session.sessionId);
    const dirty = new FakeWorktreeIsolation();
    dirty.availability = DIRTY_CHECKOUT;
    const after = restarted(before, dirty);

    expect(await resume(after)).toMatchObject({ payload: { result: { continued: [], started: [], blocked: expect.stringContaining('uncommitted changes') } } });
    expect(after.spawns).toEqual([]);
    await goOn(after, dirty);

    await vi.waitFor(() => expect(after.spawns.map((s) => [s.taskId, s.resumeSessionId])).toEqual([['t1', 'native-t1']]));
    after.session.destroy();
  });

  it('says nothing started when git could not commit what the run lands', async () => {
    const before = host(new FakeWorktreeIsolation());
    before.session.loadPlan(plan([task('t1', 1), task('t2', 2, { dependencies: ['t1'] })]), 'goal', workspace, { persist: true });
    const after = restarted(before, Object.assign(new FakeWorktreeIsolation(), { commitRefusal: async () => 'git has no author identity to commit with' }));

    expect(await resume(after)).toMatchObject({
      message: 'Nothing started: git has no name and address to commit with here.',
      payload: { kind: 'resume', result: { started: [], blocked: 'Nothing started: git has no name and address to commit with here.' } },
    });
    expect(after.spawned()).toEqual([]);
    after.session.destroy();
  });

  it('lists a script and an ops task the crash cut, with why, and runs neither again, however often it is asked', async () => {
    const isolation = new FakeWorktreeIsolation();
    const tasks = [
      task('s1', 1, { type: 'script', prompt: undefined, taskMode: undefined, commands: [['make', 'build'], ['make', 'test']] }),
      task('o1', 2, { ops: true }),
      task('t3', 3, { dependencies: ['s1', 'o1'] }),
    ];
    const before = host(isolation);
    before.session.loadPlan(plan(tasks), 'goal', workspace, { persist: true });
    await before.start();
    await vi.waitFor(() => expect([...before.spawned()].sort()).toEqual(['o1', 's1']));
    // The script's first step ended; the ops task's runner noted its session: neither got further.
    before.latest('s1').emitEvent({ type: 'script_run', argv: ['make', 'build'] });
    before.latest('s1').emitEvent({ type: 'script_exit', durationMs: 5, code: 0, signal: null });
    before.latest('o1').sessionId = 'native-o1';
    before.latest('o1').emitEvent({ type: 'assistant_text_delta', runId: 'r1', text: 'Pushing the tag' });
    await vi.waitFor(() => expect(savedSessionId(before, 'o1')).toBe('native-o1'), { timeout: 1500 });
    before.crash();
    const after = restarted(before, new FakeWorktreeIsolation());

    const first = await resume(after);

    expect(first).toMatchObject({
      ok: true,
      payload: {
        kind: 'resume',
        result: {
          landed: [],
          continued: [],
          started: [],
          left: [
            { id: 's1', ref: '#1', kind: 'script', reason: expect.stringContaining('never run again by itself') },
            { id: 'o1', ref: '#2', kind: 'ops', reason: expect.stringContaining('cut off when Ordewell stopped') },
          ],
        },
      },
    });
    expect(first.message).toContain('Task #1 "Task s1"');
    expect(await resume(after)).toMatchObject({ ok: true, payload: { result: { left: [{ id: 's1' }, { id: 'o1' }] } } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(after.spawned()).toEqual([]);
    expect(taskOf(after.session, 's1')?.status).toBe('failed');
    expect(taskOf(after.session, 'o1')?.status).toBe('failed');
    after.session.destroy();
  });
});

/**
 * A quit saves the plan as it stands and then stops what runs. That stop is not
 * the user's: whatever it changes must not reach the disk, or the work it cut
 * reads as never started, and a script or an ops task runs twice (ADR-0081).
 */
describe('a host that is quit', () => {
  const script = (id: string, order: number) => task(id, order, { type: 'script', prompt: undefined, taskMode: undefined, commands: [['make', 'release']] });
  const statusesOf = (env: ReturnType<typeof host>) => Object.fromEntries(flattenTasks(env.session.planTasks as Task[]).map((t) => [t.id, t.awaitingReason ? `${t.status}/${t.awaitingReason}` : t.status]));

  /** Everything a quit can find: at work, asked, stopped by the user, and not started. */
  async function atWork() {
    const isolation = new FakeWorktreeIsolation();
    const env = host(isolation);
    env.session.loadPlan(plan([task('ai', 1), script('script', 2), task('ops', 3, { ops: true }), task('stopped', 4), task('waits', 5, { dependencies: ['ai'] })]), 'goal', workspace, { persist: true });
    await env.start();
    await vi.waitFor(() => expect([...env.spawned()].sort()).toEqual(['ai', 'ops', 'script', 'stopped']));
    for (const id of ['ai', 'ops', 'stopped']) {
      env.latest(id).sessionId = `native-${id}`;
      env.latest(id).emitEvent({ type: 'assistant_text_delta', runId: 'r1', text: 'Working' });
    }
    await env.session.execute({ command: 'stop_task', task: 'stopped' }, { kind: 'user' });
    return env;
  }

  it('leaves the plan as a crash does: what it cut is interrupted, and what the user stopped stays stopped', async () => {
    const ends = { crash: await atWork(), quit: await atWork() };
    // The one thing a crash may lose and a quit does not: what the last second had yet to save.
    await vi.waitFor(() => expect(savedSessionId(ends.crash, 'ai')).toBe('native-ai'), { timeout: 1500 });
    ends.crash.crash();
    ends.quit.quit();

    const after = { crash: restarted(ends.crash, new FakeWorktreeIsolation()), quit: restarted(ends.quit, new FakeWorktreeIsolation()) };

    expect(statusesOf(after.quit)).toEqual({ ai: 'failed', script: 'failed', ops: 'failed', stopped: 'pending', waits: 'approved' });
    expect(statusesOf(after.quit)).toEqual(statusesOf(after.crash));
    expect(taskOf(after.quit.session, 'ai')).toMatchObject({ runnerSessionId: 'native-ai', verdict: { reason: INTERRUPTED_REASON } });
    expect(after.quit.spawned()).toEqual([]);
    for (const env of Object.values(after)) env.session.destroy();
  });

  it('answers with a script the quit cut listed and not run again, though the close killed its step', async () => {
    const before = host(new FakeWorktreeIsolation());
    before.session.loadPlan(plan([script('script', 1)]), 'goal', workspace, { persist: true });
    await before.start();
    await vi.waitFor(() => expect(before.spawned()).toEqual(['script']));
    before.latest('script').emitEvent({ type: 'script_run', argv: ['make', 'release'] });
    before.session.leaveAsItStands();
    // What the kill of a close reports, had it come before the stop let the log go.
    before.latest('script').emitEvent({ type: 'script_exit', durationMs: 5, code: null, signal: 'SIGTERM' });
    const after = restarted(before, new FakeWorktreeIsolation());

    const outcome = await resume(after);

    expect(outcome).toMatchObject({ ok: true, payload: { result: { started: [], left: [{ id: 'script', kind: 'script' }] } } });
    expect(after.spawned()).toEqual([]);
    after.session.destroy();
  });

  it('lands no verdict reached once it has saved the plan: the work is owed, and landed once', async () => {
    const isolation = new Isolation();
    const before = await running([task('t1', 1)], isolation);
    before.session.leaveAsItStands();
    before.latest('t1').reportComplete(DONE);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(isolation.taskIdsFor('integrate')).toEqual([]);
    const after = restarted(before, new Isolation());
    expect(taskOf(after.session, 't1')).toMatchObject({ status: 'failed', verdict: { reason: INTERRUPTED_REASON } });
    after.session.destroy();
  });

  it('keeps the plan of a quit that is itself cut short, at any save it made', async () => {
    const before = await atWork();
    before.session.leaveAsItStands();
    const saved = statusesOf(restarted(before, new FakeWorktreeIsolation()));

    expect(saved).toEqual({ ai: 'failed', script: 'failed', ops: 'failed', stopped: 'pending', waits: 'approved' });
  });
});

/** What Resume run may start again by itself, and what stays with the user (ADR-0081). */
describe('Resume run and what waited on the user, or was stopped by them', () => {
  /** The task's runner names the session it can be continued in. */
  const talks = (env: ReturnType<typeof host>, id: string) => {
    env.latest(id).sessionId = `native-${id}`;
    env.latest(id).emitEvent({ type: 'assistant_text_delta', runId: 'r1', text: 'Working' });
  };

  it('leaves a task that waited on the user waiting, an ops task included, and says nothing started that needs it', async () => {
    const before = host(new FakeWorktreeIsolation());
    before.session.loadPlan(plan([task('asks', 1), task('input', 2), task('ops', 3, { ops: true }), task('next', 4, { dependencies: ['asks'] }), task('free', 5)]), 'goal', workspace, { persist: true });
    await before.start();
    await vi.waitFor(() => expect([...before.spawned()].sort()).toEqual(['asks', 'free', 'input', 'ops']));
    void before.latest('asks').callCheckpoint('Which region?').catch(() => undefined);
    for (const id of ['input', 'ops']) before.latest(id).waitForInput();
    talks(before, 'free');
    await vi.waitFor(() => expect(['asks', 'input', 'ops'].map((id) => taskOf(before.session, id)?.status)).toEqual(['awaiting_user', 'awaiting_user', 'awaiting_user']));
    before.quit();
    const after = restarted(before, new FakeWorktreeIsolation());

    const outcome = await resume(after);

    expect(outcome).toMatchObject({ ok: true, payload: { result: {
      continued: [{ id: 'free' }],
      started: [],
      left: [
        { id: 'asks', kind: 'waiting', reason: expect.stringContaining('waiting for you') },
        { id: 'input', kind: 'waiting' },
        { id: 'ops', kind: 'ops', reason: expect.stringContaining('waiting for you') },
      ],
    } } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(after.spawned()).toEqual(['free']);
    expect(taskOf(after.session, 'asks')).toMatchObject({ status: 'awaiting_user', awaitingReason: 'checkpoint' });
    expect(taskOf(after.session, 'ops')).toMatchObject({ status: 'awaiting_user', awaitingReason: 'input' });
    after.session.destroy();
  });

  it('leaves what the user stopped as it is, a script included, while the rest goes on', async () => {
    const before = host(new FakeWorktreeIsolation());
    before.session.loadPlan(plan([task('ai', 1), task('s1', 2, { type: 'script', prompt: undefined, taskMode: undefined, commands: [['make', 'release']] }), task('next', 3, { dependencies: ['ai'] }), task('free', 4)]), 'goal', workspace, { persist: true });
    await before.start();
    await vi.waitFor(() => expect([...before.spawned()].sort()).toEqual(['ai', 'free', 's1']));
    talks(before, 'free');
    for (const id of ['ai', 's1']) await before.session.execute({ command: 'stop_task', task: id }, { kind: 'user' });
    before.quit();
    const after = restarted(before, new FakeWorktreeIsolation());

    const outcome = await resume(after);

    expect(outcome).toMatchObject({ ok: true, payload: { result: { continued: [{ id: 'free' }], started: [], left: [{ id: 'ai', kind: 'stopped' }, { id: 's1', kind: 'stopped', reason: expect.stringContaining('never run again by itself') }] } } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(after.spawned()).toEqual(['free']);
    // The user's own retry is the word it waits for.
    await after.session.execute({ command: 'retry_task', task: 'ai', from: 'fresh' }, { kind: 'user' });
    await vi.waitFor(() => expect(after.spawned()).toEqual(['free', 'ai']));
    after.session.destroy();
  });

  it('starts a cut task that saved no session over, and counts it as work to resume', async () => {
    const before = await running([task('t1', 1)], new FakeWorktreeIsolation());
    before.quit();
    const after = restarted(before, new FakeWorktreeIsolation());
    expect(resumeOwed(after.session.planTasks)).toBe(true);

    expect(await resume(after)).toMatchObject({ ok: true, payload: { result: { continued: [], started: [{ id: 't1' }], left: [] } } });

    await vi.waitFor(() => expect(after.spawned()).toEqual(['t1']));
    after.session.destroy();
  });

  it('goes on with a task paused on its usage limit in its saved session, rather than from its start', async () => {
    const before = host(new FakeWorktreeIsolation());
    const paused = { ...task('t1', 1), status: 'awaiting_user' as const, awaitingReason: 'usage-limit' as const, runnerSessionId: 'native-t1', runnerSessionOwner: 'claude-code' };
    const ops = { ...task('o1', 2, { ops: true }), status: 'awaiting_user' as const, awaitingReason: 'usage-limit' as const, runnerSessionId: 'native-o1', runnerSessionOwner: 'claude-code' };
    before.session.loadPlan(plan([paused, ops]), 'goal', workspace, { persist: true });
    before.quit();
    const after = restarted(before, new FakeWorktreeIsolation());
    expect(resumeOwed(after.session.planTasks)).toBe(true);

    const outcome = await resume(after);

    expect(outcome).toMatchObject({ ok: true, payload: { result: { continued: [{ id: 't1' }], started: [], left: [{ id: 'o1', kind: 'ops', reason: expect.stringContaining('paused part-way') }] } } });
    await vi.waitFor(() => expect(after.spawns).toMatchObject([{ taskId: 't1', resumeSessionId: 'native-t1' }]));
    after.session.destroy();
  });

  it('leaves a pause that ends by itself to its reset, in a run still open', () => {
    const at = new Date(Date.now() + 60_000).toISOString();
    const paused = { ...task('t1', 1), status: 'awaiting_user' as const, awaitingReason: 'usage-limit' as const, resumeAt: at, runnerSessionId: 'native-t1' };

    expect(resumePlan([paused], () => false)).toEqual({ land: [], resume: [], restart: [], left: [], theirs: [] });
  });

  it('reads a run the user closed, told that it stops, as stopped', async () => {
    const before = await running([task('t1', 1)], new FakeWorktreeIsolation());
    before.latest('t1').sessionId = 'native-t1';

    // As the TUI's new session closes the one it leaves.
    before.session.destroy();
    const after = restarted(before, new FakeWorktreeIsolation());

    expect(taskOf(after.session, 't1')?.status).toBe('pending');
    expect(resumeOwed(after.session.planTasks)).toBe(false);
    after.session.destroy();
  });
});
