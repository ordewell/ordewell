import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createTask, type LegacyPlanState } from '../../models/Task';
import type { IRunner } from '../../interfaces/IRunner';
import type { IWorktreeIsolation } from '../../interfaces/IWorktreeIsolation';
import { fakeConfig, FakeWorktreeIsolation, patient } from '../../testing';
import { createWorktreeIsolation } from '../GitWorktreeIsolation';
import { TaskOrchestrator } from '../TaskOrchestrator';
import { fromTranscript } from '../../conversation/transcript';
import { loadSession, saveSession } from '../../utils/sessionStore';
import { FakeRunnerSession, fakeNotification, makeSession } from './sessionTestKit';
import type { SessionMessage, SessionNotice } from '../SessionMessage';
import { RUN_SETTINGS_DEFAULTS, type GlobalRunSettings } from '../SettingsService';

const change = createTask({ id: 'c1', order: 1, title: 'Change', prompt: 'change' });
const ops = createTask({ id: 'o2', order: 2, title: 'Deploy', prompt: 'deploy', ops: true, dependencies: ['c1'] });
const user = createTask({ id: 'u2', order: 2, title: 'Check', type: 'user', dependencies: ['c1'] });
const plans = (tasks = [change, ops]): LegacyPlanState => ({
  tasks, generatedAt: '2026-10-11T00:00:00Z', lastUpdated: '2026-10-11T00:00:00Z',
  status: 'approved', runners: ['claude-code'],
});
const cleanup: (() => void)[] = [];
/** The user's run settings file, shared by every session a test makes (ADR-0030). */
let userSettings: GlobalRunSettings;
beforeEach(() => { userSettings = { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' }; });
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
const mergesAtGates = (enabled = false) => { userSettings.mergeAtGatesAutomatically = enabled; };
/** The user's change in this session: saved to the file and applied to the session it is made in (ADR-0030). */
const mergesAtGatesIn = (session: ReturnType<typeof makeSession>, enabled = false) => {
  mergesAtGates(enabled);
  session.applyRunSettings({ mergeAtGatesAutomatically: enabled });
};

function harness(isolation: IWorktreeIsolation = new FakeWorktreeIsolation(), workspace = '/repo', disk = false) {
  const sessions: FakeRunnerSession[] = [];
  const spawn = vi.fn(async ({ taskId }: Parameters<IRunner['spawn']>[0]) => {
    const runner = new FakeRunnerSession(`s${sessions.length}`, taskId);
    sessions.push(runner);
    return runner;
  });
  const runner: IRunner = { spawn, stop: vi.fn(), stopAll: vi.fn(), activeCount: 0 };
  const messages: SessionMessage[] = [];
  const notices: SessionNotice[] = [];
  const session = makeSession({ isolation, runner, workspaceRoot: () => workspace,
    config: fakeConfig({ worktreeIsolation: true }), settings: () => ({ run: { ...userSettings } }), broadcast: (m) => messages.push(m), onNotice: (n) => notices.push(n),
    ...(disk ? { saveSession } : {}),
  });
  cleanup.push(() => session.destroy());
  const pass = (id = 'c1') => [...sessions].reverse().find((s) => s.taskId === id)!.reportComplete({ status: 'done', summary: 'done' });
  return { session, sessions, spawn, runner, pass, messages, notices };
}

const merged = (iso: FakeWorktreeIsolation) => iso.calls.filter((c) => c.op === 'mergeIntoCheckedOut');

describe('Merge at gates automatically', () => {
  it.each([ops, user])('merges for the gate of $type task without a supervisor and records the actor', async (gated) => {
    const iso = new FakeWorktreeIsolation();
    const { session, pass, messages } = harness(iso);
    mergesAtGatesIn(session, true);
    session.loadPlan(plans([change, gated]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(merged(iso)).toHaveLength(1));
    await vi.waitFor(() => expect(session.mergeGate(gated.id)).toEqual([]));
    expect(session.planState!.runSettings).toMatchObject({ mergeAtGatesAutomatically: true, supervisorLevel: 'off' });
    const history = session.planState!.conversationHistory!;
    expect(history).toContainEqual(expect.objectContaining({ kind: 'system', actor: 'Ordewell setting', content: 'Ordewell setting: auto-merged for task 2' }));
    expect(fromTranscript(history, []).blocks).toContainEqual(expect.objectContaining({ type: 'message', role: 'system', text: 'Ordewell setting: auto-merged for task 2' }));
    expect(messages).toContainEqual({ type: 'isolation_merge', result: { outcome: 'merged' }, trigger: { kind: 'gate', taskId: gated.id } });
  });

  it('merges for a gate that waits on work behind a skipped dependency', async () => {
    const iso = new FakeWorktreeIsolation();
    const { session, sessions, pass, messages } = harness(iso);
    mergesAtGatesIn(session, true);
    const verify = createTask({ id: 'v2', order: 2, title: 'Verify', prompt: 'verify', dependencies: ['c1'] });
    const pack = createTask({ id: 'o3', order: 3, title: 'Pack', prompt: 'pack', ops: true, dependencies: ['v2'] });
    // Still running, so the failure below does not end the run and merge at its end.
    const other = createTask({ id: 'x4', order: 4, title: 'Other', prompt: 'other' });
    session.loadPlan(plans([change, verify, pack, other]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(sessions.map((s) => s.taskId)).toContain('v2'));
    sessions.find((s) => s.taskId === 'v2')!.reportComplete({ status: 'failed', summary: '', reason: 'flaky' });
    await vi.waitFor(() => expect(session.planState!.tasks.find((t) => t.id === 'v2')!.status).toBe('failed'));
    expect(merged(iso)).toEqual([]);

    await session.execute({ command: 'skip_task', task: 'v2' }, { kind: 'user' });

    await vi.waitFor(() => expect(merged(iso)).toHaveLength(1));
    expect(messages).toContainEqual({ type: 'isolation_merge', result: { outcome: 'merged' }, trigger: { kind: 'gate', taskId: 'o3' } });
    await vi.waitFor(() => expect(sessions.map((s) => s.taskId)).toContain('o3'));
  });

  it.each([undefined, false])('waits with the user\'s setting %s: off by default', async (enabled) => {
    const iso = new FakeWorktreeIsolation();
    const { session, pass } = harness(iso);
    mergesAtGates(enabled);
    session.loadPlan(plans(), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(session.mergeGate('o2')).toEqual(['c1']));
    expect(merged(iso)).toEqual([]);
    expect(session.planState!.runSettings).toMatchObject({ mergeAtGatesAutomatically: false, supervisorLevel: 'off' });
  });

  it.each([false, true])('changed from %s mid-run in this session, applies to the run under way at once', async (initial) => {
    const iso = new FakeWorktreeIsolation();
    const { session, pass } = harness(iso);
    mergesAtGatesIn(session, initial);
    session.loadPlan(plans([change, user]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });

    mergesAtGatesIn(session, !initial);
    pass();
    await vi.waitFor(() => expect(session.planTasks[0].status).toBe('completed'));
    await session.reschedule();

    expect(merged(iso)).toHaveLength(initial ? 0 : 1);
    expect(session.planState!.runSettings).toMatchObject({ mergeAtGatesAutomatically: !initial });
  });

  it('keeps the run\'s own setting when it is changed in another session', async () => {
    const iso = new FakeWorktreeIsolation();
    const { session, pass } = harness(iso);
    mergesAtGates(false);
    session.loadPlan(plans([change, user]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });

    mergesAtGates(true);
    pass();
    await vi.waitFor(() => expect(session.planTasks[0].status).toBe('completed'));
    await session.reschedule();

    expect(merged(iso)).toEqual([]);
  });

  it.each(['clean', 'manual', 'by hand'] as const)('merges at successive gates after a %s first gate while leaving other change tasks running', async (first) => {
    const iso = new FakeWorktreeIsolation();
    const { session, pass, spawn } = harness(iso);
    const second = createTask({ id: 'c3', order: 3, prompt: 'second', dependencies: ['u2'] });
    const last = createTask({ id: 'u4', order: 4, type: 'user', dependencies: ['c3'] });
    const parallel = createTask({ id: 'c5', order: 5, prompt: 'parallel' });
    mergesAtGatesIn(session, true);
    session.loadPlan(plans([change, user, second, last, parallel]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    if (first !== 'clean') iso.mergeResult = { outcome: 'conflict', repo: '.' };
    pass();
    await vi.waitFor(() => expect(merged(iso)).toHaveLength(1));
    if (first !== 'clean') {
      await vi.waitFor(() => expect(session.mergeGate('u2')).toEqual(['c1']));
      iso.mergeResult = { outcome: 'merged' };
      if (first === 'manual') await session.execute({ command: 'merge_all' }, { kind: 'user' });
      else {
        iso.mergedByHand.add('c1');
        await session.reschedule();
      }
    }
    expect(session.planTasks.find((t) => t.id === 'c5')!.status).toBe('in_progress');
    await session.execute({ command: 'mark_complete', task: 'u2' }, { kind: 'user' });
    await vi.waitFor(() => expect(spawn.mock.calls.some(([o]) => o.taskId === 'c3')).toBe(true));
    pass('c3');
    await vi.waitFor(() => expect(merged(iso)).toHaveLength(first === 'manual' ? 3 : 2));
    expect(session.mergeGate('u4')).toEqual([]);
    expect(session.planState!.conversationHistory!.filter((e) => e.kind !== 'execution').map((e) => e.content)).toEqual([
      ...(first === 'clean' ? ['Ordewell setting: auto-merged for task 2'] : []), 'Ordewell setting: auto-merged for task 4',
    ]);
  });

  it('leaves unmerged landings alone when no task reaches a gate', async () => {
    const iso = new FakeWorktreeIsolation();
    const { session, pass } = harness(iso);
    const next = createTask({ id: 'c2', order: 2, prompt: 'next', dependencies: ['c1'] });
    mergesAtGatesIn(session, true);
    session.loadPlan(plans([change, next]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(session.planTasks[1].status).toBe('in_progress'));
    expect(merged(iso)).toHaveLength(0);
    expect(session.runMergeView()).toMatchObject({ waitingAtGate: false });
  });

  it('waits for a running ops task, then merges through the same path', async () => {
    const iso = new FakeWorktreeIsolation();
    const { session, pass } = harness(iso);
    const unrelated = createTask({ id: 'o3', order: 3, ops: true, prompt: 'other ops' });
    mergesAtGatesIn(session, true);
    session.loadPlan(plans([change, ops, unrelated]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(session.mergeGate('o2')).toEqual(['c1']));
    expect(merged(iso)).toHaveLength(0);
    pass('o3');
    await vi.waitFor(() => expect(merged(iso)).toHaveLength(1));
  });

  const poll = createTask({ id: 'o3', order: 3, title: 'Poll CI', ops: true, prompt: 'poll' });
  const waitsFor = (named: string) => ({
    type: 'notice', level: 'warn',
    message: `Automatic merging waits for task ${named}, which runs in your checkout. Use Merge all to merge now, or it merges when that task ends.`,
  });
  const holds = (notices: SessionNotice[]) => notices.filter((n) => n.message.startsWith('Automatic merging waits'));

  it('says once what it waits for while a running ops task holds a ready gate', async () => {
    const iso = new FakeWorktreeIsolation();
    const { session, pass, notices } = harness(iso);
    mergesAtGatesIn(session, true);
    session.loadPlan(plans([change, ops, poll]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(holds(notices)).toEqual([waitsFor('#3 "Poll CI"')]));
    await session.reschedule();
    await session.reschedule();
    expect(holds(notices)).toHaveLength(1);
    expect(merged(iso)).toHaveLength(0);
    pass('o3');
    await vi.waitFor(() => expect(merged(iso)).toHaveLength(1));
    expect(holds(notices)).toHaveLength(1);
  });

  it('says again when another task is what holds the gate', async () => {
    const iso = new FakeWorktreeIsolation();
    const { session, sessions, pass, notices } = harness(iso);
    const go = createTask({ id: 'u4', order: 4, title: 'Go', type: 'user' });
    const watch = createTask({ id: 'o5', order: 5, title: 'Watch deploy', ops: true, prompt: 'watch', dependencies: ['u4'] });
    mergesAtGatesIn(session, true);
    session.loadPlan(plans([change, ops, poll, go, watch]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(holds(notices)).toEqual([waitsFor('#3 "Poll CI"')]));
    await session.execute({ command: 'mark_complete', task: 'u4' }, { kind: 'user' });
    await vi.waitFor(() => expect(sessions.map((s) => s.taskId)).toContain('o5'));
    pass('o3');

    await vi.waitFor(() => expect(holds(notices)).toEqual([waitsFor('#3 "Poll CI"'), waitsFor('#5 "Watch deploy"')]));
    expect(merged(iso)).toHaveLength(0);
  });

  it('names every task that holds the gate at once', async () => {
    const iso = new FakeWorktreeIsolation();
    const { session, pass, notices } = harness(iso);
    const sleep = createTask({ id: 'o4', order: 4, title: 'Sleep', ops: true, prompt: 'sleep' });
    mergesAtGatesIn(session, true);
    session.loadPlan(plans([change, ops, poll, sleep]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass();

    await vi.waitFor(() => expect(holds(notices).map((n) => n.message)).toEqual([
      'Automatic merging waits for task #3 "Poll CI" and task #4 "Sleep", which run in your checkout. Use Merge all to merge now, or it merges when those tasks end.',
    ]));
    pass('o3');
    await vi.waitFor(() => expect(session.planTasks.find((t) => t.id === 'o3')!.status).toBe('completed'));
    await session.reschedule();
    expect(holds(notices)).toHaveLength(1);
  });

  it('lists the gate as needing you while an ops task holds it, and merges past it on your yes', async () => {
    const iso = new FakeWorktreeIsolation();
    const { session, pass } = harness(iso);
    mergesAtGatesIn(session, true);
    session.loadPlan(plans([change, user, poll]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    const gate = () => session.escalations().filter((e) => e.kind === 'merge-gate');
    expect(gate()).toEqual([]);
    pass();

    await vi.waitFor(() => expect(gate()).toHaveLength(1));
    expect(gate()[0]).toMatchObject({
      task: { ref: '#2' },
      reason: 'Waits for Merge all: the work of #1 is not merged into your branch yet. Automatic merging waits for #3 "Poll CI", which runs in your checkout.',
    });
    expect(gate()[0].options[0]).toMatchObject({ id: 'merge-all', confirm: expect.stringContaining('#3 "Poll CI"') });

    expect(await session.answerEscalation(gate()[0].id, 'merge-all', undefined, true)).toMatchObject({ ok: true });
    expect(merged(iso)).toHaveLength(1);
    expect(gate()).toEqual([]);
  });

  it('says nothing about an ops task the gated task itself depends on', async () => {
    const iso = new FakeWorktreeIsolation();
    const { session, pass, notices } = harness(iso);
    const after = createTask({ id: 'u4', order: 4, title: 'After', type: 'user', dependencies: ['c1', 'o3'] });
    mergesAtGatesIn(session, true);
    session.loadPlan(plans([change, poll, after]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(session.planTasks[0].status).toBe('completed'));
    pass('o3');

    await vi.waitFor(() => expect(merged(iso)).toHaveLength(1));
    expect(holds(notices)).toEqual([]);
  });

  it.each([false, true])('says nothing about waiting with automatic merging off, or with nothing to merge (setting %s)', async (enabled) => {
    const iso = new FakeWorktreeIsolation();
    const { session, pass, notices } = harness(iso);
    mergesAtGatesIn(session, enabled);
    // With the setting on, nothing waits at a gate: the ops task alone holds nothing back.
    session.loadPlan(plans(enabled ? [change, poll] : [change, ops, poll]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(session.planTasks[0].status).toBe('completed'));
    await session.reschedule();

    expect(holds(notices)).toEqual([]);
  });

  it('emits an observer event on refusal, leaves the gate waiting and does not retry on ticks', async () => {
    const iso = new FakeWorktreeIsolation();
    iso.mergeResult = { outcome: 'blocked', blocked: [{ repo: '.', reason: 'conflict', files: ['x'] }] };
    const { runner, sessions } = harness(iso);
    const orchestrator = TaskOrchestrator.compose({
      config: fakeConfig(), notifications: fakeNotification(), runner, isolation: iso, runSettings: () => ({ mergeAtGatesAutomatically: true }),
    });
    cleanup.push(() => orchestrator.stop());
    const event = vi.fn();
    orchestrator.subscribe({ onAutoMerge: event });
    orchestrator.loadPlan([change, ops]);
    await orchestrator.approveReview();
    sessions.at(-1)!.reportComplete({ status: 'done', summary: 'done' });
    await vi.waitFor(() => expect(event).toHaveBeenCalledWith({ trigger: { kind: 'gate', taskId: 'o2' }, result: iso.mergeResult }));
    await orchestrator.tick();
    await orchestrator.tick();
    expect(orchestrator.getMergeGate('o2')).toEqual(['c1']);
    expect(merged(iso)).toHaveLength(1);
  });

  it('shares its merge with the seam\'s merge_all, which opens the gate the same way', async () => {
    const iso = new FakeWorktreeIsolation();
    const { session, pass } = harness(iso);
    mergesAtGates(false);
    session.loadPlan(plans(), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(session.mergeGate('o2')).toEqual(['c1']));
    expect(await session.execute({ command: 'merge_all' }, { kind: 'supervisor', level: 'act' })).toMatchObject({ ok: true });
    expect(merged(iso)).toHaveLength(1);
    expect(session.mergeGate('o2')).toEqual([]);
  });
});

const handoffs = (messages: SessionMessage[]) => messages.filter((m) => m.type === 'isolation_handoff');

describe('Merge all at the end of the run', () => {
  const next = createTask({ id: 'c2', order: 2, prompt: 'next', dependencies: ['c1'] });

  it('merges what landed when the run settles, emits no handoff, and clears the run', async () => {
    const iso = new FakeWorktreeIsolation();
    const { session, pass, messages } = harness(iso);
    mergesAtGatesIn(session, true);
    session.loadPlan(plans([change, next]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(session.planTasks[1].status).toBe('in_progress'));
    pass('c2');
    await vi.waitFor(() => expect(messages.some((m) => m.type === 'execution_complete')).toBe(true));

    expect(merged(iso)).toHaveLength(1);
    expect(handoffs(messages)).toEqual([]);
    expect(messages).toContainEqual({ type: 'isolation_merge', result: { outcome: 'merged' }, trigger: { kind: 'run_end' } });
    expect(session.isolationView()).toBeNull();
    expect(messages).toContainEqual({ type: 'run_closed' });
    expect(session.planState!.conversationHistory!.map((e) => e.content)).toEqual(['You started the plan.', 'Ordewell setting: auto-merged at the end of the run']);
  });

  it('merges what landed beside a failed task, and hands nothing over', async () => {
    const iso = new FakeWorktreeIsolation();
    const { session, sessions, pass, messages, notices } = harness(iso);
    const failing = createTask({ id: 'c3', order: 3, prompt: 'fails' });
    mergesAtGatesIn(session, true);
    session.loadPlan(plans([change, failing]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(session.planTasks[0].status).toBe('completed'));
    sessions.find((s) => s.taskId === 'c3')!.reportComplete({ status: 'failed', summary: '', reason: 'tests failed' });
    await vi.waitFor(() => expect(messages.some((m) => m.type === 'execution_complete')).toBe(true));

    expect(merged(iso)).toHaveLength(1);
    expect(handoffs(messages)).toEqual([]);
    expect(session.isolationView()?.handoff.landed).toEqual([]);
    expect(messages).not.toContainEqual({ type: 'run_closed' });
    expect(notices.map((n) => n.message)).toContainEqual(expect.stringMatching(/^The run is not cleared up: .* holds work that has not landed/));
  });

  it('hands the run over when the merge stops, with a notice and an attention event', async () => {
    const iso = new FakeWorktreeIsolation();
    iso.mergeResult = { outcome: 'conflict', repo: '.' };
    const { session, pass, messages, notices } = harness(iso);
    mergesAtGatesIn(session, true);
    session.loadPlan(plans([change]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(messages.some((m) => m.type === 'execution_complete')).toBe(true));

    expect(merged(iso)).toHaveLength(1);
    expect(notices.map((n) => n.message)).toContain('Automatic Merge all at the end of the run stopped: merging into your branch conflicts: merge it with git and resolve the conflict, or change your branch so it no longer conflicts. The run is handed over to you to merge; Ordewell tries again by itself once your checked-out branch moves, or when you use Merge all.');
    expect(handoffs(messages)).toEqual([expect.objectContaining({ landed: [expect.objectContaining({ taskId: 'c1' })] })]);
    expect(messages.findIndex((m) => m.type === 'isolation_merge')).toBeLessThan(messages.findIndex((m) => m.type === 'isolation_handoff'));
  });

  it.each([undefined, false])('with the setting %s, hands the run over without merging', async (enabled) => {
    const iso = new FakeWorktreeIsolation();
    const { session, pass, messages } = harness(iso);
    mergesAtGates(enabled);
    session.loadPlan(plans([change]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(messages.some((m) => m.type === 'execution_complete')).toBe(true));

    expect(merged(iso)).toEqual([]);
    expect(handoffs(messages)).toHaveLength(1);
    expect(session.isolationView()?.handoff.landed).toHaveLength(1);
  });

  it('does not merge again at the run\'s end while a gate merge waits for the user: the run is handed over', async () => {
    const iso = new FakeWorktreeIsolation();
    iso.mergeResult = { outcome: 'conflict', repo: '.' };
    const { session, pass, messages } = harness(iso);
    mergesAtGatesIn(session, true);
    session.loadPlan(plans([change, user]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(session.mergeGate('u2')).toEqual(['c1']));
    await session.execute({ command: 'mark_complete', task: 'u2' }, { kind: 'user' });
    await vi.waitFor(() => expect(messages.some((m) => m.type === 'execution_complete')).toBe(true));

    expect(merged(iso)).toHaveLength(1);
    expect(handoffs(messages)).toHaveLength(1);
  });

  it('merges at the run\'s end once what stopped a gate merge clears: automatic merging is not off for the run', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    cleanup.push(() => vi.useRealTimers());
    const iso = new FakeWorktreeIsolation();
    iso.mergeResult = { outcome: 'conflict', repo: '.' };
    const { session, pass, messages } = harness(iso);
    mergesAtGatesIn(session, true);
    session.loadPlan(plans([change, user]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(session.mergeGate('u2')).toEqual(['c1']));
    await session.execute({ command: 'mark_complete', task: 'u2' }, { kind: 'user' });
    await vi.waitFor(() => expect(handoffs(messages)).toHaveLength(1));

    // The user sorts the conflict out in their checkout, which moves its HEAD.
    iso.heads = { '.': 'head-2' };
    iso.mergeResult = { outcome: 'merged' };
    await vi.advanceTimersByTimeAsync(60_000);

    // The run had ended long before, so this merge is also the one to ask about (ADR-0075).
    await vi.waitFor(() => expect(messages).toContainEqual({ type: 'isolation_merge', result: { outcome: 'merged' }, trigger: { kind: 'run_end' }, feedbackDue: true }));
    expect(merged(iso)).toHaveLength(2);
    await vi.waitFor(() => expect(session.isolationView()).toBeNull());
  });

  it('leaves a run merged in full at its gates as before: cleared, with nothing more to merge', async () => {
    const iso = new FakeWorktreeIsolation();
    const { session, pass, messages } = harness(iso);
    mergesAtGatesIn(session, true);
    session.loadPlan(plans([change, user]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(merged(iso)).toHaveLength(1));
    await vi.waitFor(() => expect(session.mergeGate('u2')).toEqual([]));
    await session.execute({ command: 'mark_complete', task: 'u2' }, { kind: 'user' });
    await vi.waitFor(() => expect(messages.some((m) => m.type === 'execution_complete')).toBe(true));

    expect(merged(iso)).toHaveLength(1);
    expect(handoffs(messages)).toEqual([]);
    expect(session.isolationView()).toBeNull();
    expect(session.planState!.conversationHistory!.filter((e) => e.kind !== 'execution').map((e) => e.content)).toEqual(['Ordewell setting: auto-merged for task 2']);
  });
});

describe('the run settles while a Merge all is in flight', () => {
  const second = createTask({ id: 'c3', order: 3, prompt: 'second' });

  /** A merge that takes what has landed when it starts, as git does, and ends when the test says. */
  function heldMerge(iso: FakeWorktreeIsolation) {
    const merge = iso.mergeIntoCheckedOut.bind(iso);
    const gate = { entered: 0, release: [] as (() => void)[] };
    iso.mergeIntoCheckedOut = async (run) => {
      gate.entered++;
      const result = await merge(run);
      await new Promise<void>((resolve) => { gate.release.push(resolve); });
      return result;
    };
    return gate;
  }

  async function settleDuringMerge(automatic: boolean) {
    const iso = new FakeWorktreeIsolation();
    const gate = heldMerge(iso);
    const h = harness(iso);
    mergesAtGatesIn(h.session, automatic);
    h.session.loadPlan(plans([change, second]), 'goal', '/repo');
    await h.session.execute({ command: 'run_plan' }, { kind: 'user' });
    h.pass('c1');
    await vi.waitFor(() => expect(h.session.planTasks[0].status).toBe('completed'));
    const merging = h.session.execute({ command: 'merge_all' }, { kind: 'user' });
    await vi.waitFor(() => expect(gate.entered).toBe(1));
    h.pass('c3');
    await vi.waitFor(() => expect(h.session.planTasks[1].status).toBe('completed'));
    return { ...h, iso, gate, merging };
  }

  it.each([false, true])('closes the run once, after the merge ends, with one handoff or none (automatic: %s)', async (automatic) => {
    const { session, messages, gate, merging, iso } = await settleDuringMerge(automatic);
    // The run is not told closed, nor handed over, while git is still merging.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(handoffs(messages)).toEqual([]);
    expect(messages).not.toContainEqual({ type: 'run_closed' });

    while (gate.release.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    gate.release.shift()!();
    // Automatic: the run's own Merge all takes c3 next; let that one through too.
    if (automatic) {
      await vi.waitFor(() => expect(gate.release).toHaveLength(1));
      gate.release.shift()!();
    }
    await merging;
    await vi.waitFor(() => expect(messages.some((m) => m.type === 'execution_complete')).toBe(true));

    if (automatic) {
      expect(handoffs(messages)).toEqual([]);
      expect(merged(iso)).toHaveLength(2);
      expect(messages.filter((m) => m.type === 'run_closed')).toHaveLength(1);
      expect(session.isolationView()).toBeNull();
    } else {
      expect(handoffs(messages)).toEqual([expect.objectContaining({ landed: [expect.objectContaining({ taskId: 'c3' })] })]);
      expect(session.isolationView()?.handoff.landed.map((l) => l.taskId)).toEqual(['c3']);
    }
  });

  it('still closes the run, handing everything over, when the merge it waited for throws', async () => {
    const iso = new FakeWorktreeIsolation();
    let fail!: () => void;
    iso.mergeIntoCheckedOut = () => new Promise((_, reject) => { fail = () => reject(new Error('git went away')); });
    const { session, pass, messages } = harness(iso);
    mergesAtGatesIn(session, false);
    session.loadPlan(plans([change, second]), 'goal', '/repo');
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    pass('c1');
    await vi.waitFor(() => expect(session.planTasks[0].status).toBe('completed'));
    const merging = session.execute({ command: 'merge_all' }, { kind: 'user' });
    await vi.waitFor(() => expect(fail).toBeDefined());
    pass('c3');
    await vi.waitFor(() => expect(session.planTasks[1].status).toBe('completed'));
    expect(handoffs(messages)).toEqual([]);

    fail();
    await merging;

    expect(handoffs(messages)).toHaveLength(1);
    expect(handoffs(messages)[0]).toMatchObject({ landed: [expect.objectContaining({ taskId: 'c1' }), expect.objectContaining({ taskId: 'c3' })] });
  });
});

describe('who opened the run', () => {
  const other = createTask({ id: 'c3', order: 3, prompt: 'other' });

  it('keeps a run the supervisor opens at the run\'s own setting, changed meanwhile in another session', async () => {
    const iso = new FakeWorktreeIsolation();
    const { session, pass, messages } = harness(iso);
    mergesAtGates(false);
    session.loadPlan(plans([change, other]), 'goal', '/repo');
    await session.execute({ command: 'run_task', task: 'c1' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(handoffs(messages)).toHaveLength(1));

    mergesAtGates(true);
    await session.execute({ command: 'run_task', task: 'c3' }, { kind: 'supervisor', level: 'act' });
    pass('c3');
    await vi.waitFor(() => expect(handoffs(messages)).toHaveLength(2));

    expect(merged(iso)).toEqual([]);
    expect(session.planState!.runSettings).toMatchObject({ mergeAtGatesAutomatically: false });
  });

  it('starts the user\'s run afresh while a supervisor\'s merge_all is still merging', async () => {
    const iso = new FakeWorktreeIsolation();
    const merge = iso.mergeIntoCheckedOut.bind(iso);
    let release: (() => void) | undefined;
    iso.mergeIntoCheckedOut = async (run) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return merge(run);
    };
    const { session, pass, messages } = harness(iso);
    userSettings.supervisorLevel = 'act';
    session.applyRunSettings({ supervisorLevel: 'act' });
    session.loadPlan(plans([change, other]), 'goal', '/repo');
    await session.execute({ command: 'run_task', task: 'c1' }, { kind: 'user' });
    pass();
    await vi.waitFor(() => expect(handoffs(messages).length).toBeGreaterThan(0));
    expect(session.planState!.runSettings).toMatchObject({ supervisorLevel: 'act', supervisorRetryLimit: 2 });

    Object.assign(userSettings, { supervisorLevel: 'watch', supervisorRetryLimit: 5 });
    session.applyRunSettings({ supervisorLevel: 'watch', supervisorRetryLimit: 5 });
    const merging = session.execute({ command: 'merge_all' }, { kind: 'supervisor', level: 'act' });
    await vi.waitFor(() => expect(release).toBeDefined());
    const executing = session.execute({ command: 'run_plan' }, { kind: 'user' });

    await vi.waitFor(() => expect(session.planState!.runSettings).toMatchObject({ supervisorLevel: 'watch', supervisorRetryLimit: 5 }));
    release!();
    await merging;
    await executing;
  });
});

function git(root: string, ...args: string[]): string {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete env[key];
  return execFileSync('git', args, { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function repo(): string {
  const root = mkdtempSync(join(tmpdir(), 'ordewell-auto-merge-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(root, '.gitignore'), '.ordewell/\n');
  writeFileSync(join(root, 'x'), 'original\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'initial');
  return root;
}

describe('automatic gate merging with real git', () => {
  it.each(['conflict', 'dirty'] as const)('stops on a %s and leaves HEAD, index and user files untouched', async (reason) => {
    const root = repo();
    const iso = createWorktreeIsolation({ config: fakeConfig({ worktreeIsolation: true }), resolvePath: async () => process.env.PATH ?? '' });
    const { session, spawn, pass, notices } = harness(iso, root);
    mergesAtGatesIn(session, true);
    session.loadPlan(plans(), 'goal', root);
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    const cwd = spawn.mock.calls[0][0].cwd!;
    writeFileSync(join(cwd, 'x'), 'runner\n');
    git(cwd, 'add', 'x');
    git(cwd, 'commit', '-qm', 'runner change');
    writeFileSync(join(root, 'x'), 'user\n');
    if (reason === 'conflict') {
      git(root, 'add', 'x');
      git(root, 'commit', '-qm', 'user change');
    }
    const before = [git(root, 'rev-parse', 'HEAD'), git(root, 'ls-files', '-s'), git(root, 'status', '--porcelain'), readFileSync(join(root, 'x'), 'utf8')];
    pass();
    // A conflict waits for the user; an uncommitted edit is waited out, the checkout looked at again by itself.
    const said = reason === 'conflict' ? 'merge gate is waiting for you' : 'is held back: your checkout has uncommitted changes to x';
    await vi.waitFor(() => expect(notices.some((n) => n.message.includes(said))).toBe(true), { timeout: 10000 });
    expect(session.mergeGate('o2')).toEqual(['c1']);
    expect(session.runMergeView()).toMatchObject({ waitingAtGate: true, paused: true });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect([git(root, 'rev-parse', 'HEAD'), git(root, 'ls-files', '-s'), git(root, 'status', '--porcelain'), readFileSync(join(root, 'x'), 'utf8')]).toEqual(before);
    expect(existsSync(join(root, '.git', 'MERGE_HEAD'))).toBe(false);
  }, patient(15000));

  /** The wait's next look, run to its end: each reads real git, so the next is set only once it has. */
  async function looksAgain(): Promise<void> {
    await vi.advanceTimersToNextTimerAsync();
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
  }

  /**
   * A run whose one task changed x, gated by an ops task, with the supervisor
   * Off and the clock the wait's: `before` is what the user does to their
   * checkout before the task's work lands. Resolves once the gate's merge stopped.
   */
  async function stoppedAtGate(before: (root: string) => void, said: string) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    cleanup.push(() => vi.useRealTimers());
    const root = repo();
    const iso = createWorktreeIsolation({ config: fakeConfig({ worktreeIsolation: true }), resolvePath: async () => process.env.PATH ?? '' });
    const { session, spawn, pass, notices } = harness(iso, root);
    mergesAtGatesIn(session, true);
    session.loadPlan(plans(), 'goal', root);
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    const cwd = spawn.mock.calls[0][0].cwd!;
    writeFileSync(join(cwd, 'x'), 'runner\n');
    git(cwd, 'add', 'x');
    git(cwd, 'commit', '-qm', 'runner change');
    before(root);
    pass();
    await vi.waitFor(() => expect(notices.some((n) => n.message.includes(said))).toBe(true), { timeout: 10000 });
    expect(spawn).toHaveBeenCalledTimes(1);
    // The run's own short timers (a status update's, the supervision's first
    // look) end here: the wait's first look, a minute away, is then the only
    // one left, which is what looksAgain moves on to and counts. Left to
    // waitFor, which moves this clock 50 ms a poll, they took five real seconds.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vi.getTimerCount()).toBe(1);
    /** Move the wait's clock on, and wait for the gated task to start. */
    const startsAfter = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2), { timeout: 10000 });
      expect(session.mergeGate('o2')).toEqual([]);
      expect(git(root, 'show', 'HEAD:x')).toBe('runner');
    };
    return { root, session, spawn, notices, startsAfter };
  }

  it.each(['stashes', 'commits'] as const)('waits out an uncommitted edit the merge would overwrite, and merges once the user %s it', async (does) => {
    const { root, notices, startsAfter } = await stoppedAtGate((r) => writeFileSync(join(r, 'x'), does === 'commits' ? 'runner\n' : 'user\n'), 'is held back: your checkout has uncommitted changes to x');
    expect(readFileSync(join(root, 'x'), 'utf8')).toBe(does === 'commits' ? 'runner\n' : 'user\n');

    if (does === 'stashes') git(root, 'stash', '-q');
    // Their edit is what the run's work says, so committing it leaves nothing to conflict over.
    else git(root, 'commit', '-qam', 'the same edit');
    await startsAfter(60_000);

    expect(notices.filter((n) => n.message.includes('held back'))).toHaveLength(1);
    expect(git(root, 'status', '--porcelain')).toBe('');
  }, patient(30000));

  it('waits out a file the person deleted, which git would bring back changed, and merges once they restored it', async () => {
    const { root, notices, startsAfter } = await stoppedAtGate((r) => rmSync(join(r, 'x')), 'is held back: your checkout has uncommitted changes to x');
    expect(existsSync(join(root, 'x'))).toBe(false);

    git(root, 'checkout', '-q', '--', 'x');
    await startsAfter(60_000);

    expect(notices.filter((n) => n.message.includes('held back'))).toHaveLength(1);
  }, patient(30000));

  it('waits out a checkout on another branch with the supervisor Off, and merges once the user is back on the branch the run started on', async () => {
    const { root, startsAfter } = await stoppedAtGate((r) => git(r, 'checkout', '-q', '-b', 'elsewhere'), 'is held back: your checkout is on elsewhere; this run started on main');
    await looksAgain();
    expect(git(root, 'show', 'main:x')).toBe('original');

    git(root, 'checkout', '-q', 'main');
    await startsAfter(2 * 60_000);

    expect(git(root, 'show', 'elsewhere:x')).toBe('original');
  }, patient(30000));

  it('leaves a conflict for the user, and tries again once their checked-out HEAD moves', async () => {
    const { root, session, notices, startsAfter } = await stoppedAtGate((r) => {
      writeFileSync(join(r, 'x'), 'user\n');
      git(r, 'commit', '-qam', 'user change');
    }, 'merge gate is waiting for you');
    expect(session.escalations().find((e) => e.kind === 'merge-gate')?.reason).toMatch(/Automatic merging stopped: merging into your branch conflicts in x: merge it with git and resolve the conflict, or change your branch so it no longer conflicts\. Ordewell tries again by itself once your checked-out branch moves, or when you use Merge all\./);
    await looksAgain();
    await looksAgain();
    expect(git(root, 'show', 'HEAD:x')).toBe('user');

    git(root, 'revert', '--no-edit', 'HEAD');
    await startsAfter(4 * 60_000);

    expect(notices.filter((n) => n.message.includes('Automatic Merge all for task 2 stopped'))).toHaveLength(1);
  }, patient(30000));

  it('says once what it waits for, however many times it looks', async () => {
    const { notices, session } = await stoppedAtGate((r) => writeFileSync(join(r, 'x'), 'user\n'), 'is held back');

    for (let look = 0; look < 4; look++) await looksAgain();

    const said = notices.map((n) => n.message);
    expect(said.filter((m) => m.includes('held back'))).toHaveLength(1);
    expect(said.filter((m) => m.includes('has uncommitted changes to x'))).toHaveLength(1);
    expect(new Set(said).size).toBe(said.length);
    expect(session.mergeGate('o2')).toEqual(['c1']);
  }, patient(30000));

  // A reopened run shows its own copy, not a file another session changed (ADR-0030): the user's change here is what the next run reads.
  it('persists the run\'s own copy and restores it, shown as the session\'s, and the next run reads the user\'s change', async () => {
    const root = repo();
    const { session } = harness(new FakeWorktreeIsolation(), root, true);
    mergesAtGatesIn(session, true);
    session.loadPlan(plans(), 'goal', root);
    await session.execute({ command: 'run_plan' }, { kind: 'user' });
    const loaded = loadSession(session.sessionId, root)!;
    expect(loaded.plan).not.toHaveProperty('mergeAtGatesAutomatically');
    expect(loaded.plan.runSettings).toMatchObject({ mergeAtGatesAutomatically: true });

    mergesAtGates(false);
    const restored = harness().session;
    restored.loadPlan(loaded.plan, 'goal', root);
    expect(restored.planState!.runSettings).toMatchObject({ mergeAtGatesAutomatically: true });
    expect(restored.runSettings().mergeAtGatesAutomatically).toBe(true);
    mergesAtGatesIn(restored, false);
    await restored.execute({ command: 'run_plan' }, { kind: 'user' });
    expect(restored.planState!.runSettings).toMatchObject({ mergeAtGatesAutomatically: false });
  });
});
