import { describe, it, expect, vi, type Mock } from 'vitest';
import { makeSession, showsWaits, FakeRunnerSession, taskOf, fakeConfig, testWorkspace, type SessionOverrides } from './sessionTestKit';
import { FakeWorktreeIsolation } from '../../testing';
import { createTask, type LegacyPlanState, type Task } from '../../models/Task';
import type { IRunner } from '../../interfaces/IRunner';
import type { SessionMessage } from '../SessionMessage';
import type { ExecutionActor } from '../../models/Execution';
import type { ConversationRequest, ConversationTurn } from '../AiService';
import type { LiveAttempt } from '../Attempts';
import { ExecutionCommands, mergeStopped, type ApprovalReads, type ExecutionCommand, type ExecutionCommandsDeps, type ExecutionHost, type RunReads } from '../ExecutionCommands';
import type { StartWait } from '../readiness';
import type { RunControls } from '../SessionSaves';
import { mergeWording } from '../mergeResultNotice';
import { PlanStore } from '../PlanStore';
import { ApprovalRecord } from '../ApprovalRecord';
import { rootAuthority } from '../Mandate';
import { SURFACE_CONTROLS } from '../surfaceControls';
import { STOPPED_BEFORE_START } from '../TaskOrchestrator';
import { EMPTY_CONVERSATION, fromTranscript, reduceConversation } from '../../conversation';

const PLANNER: ExecutionActor = { kind: 'planner-turn' };
/** This kit's sessions hold no lease, so no host names a surface, and a refusal names the action on each (ADR-0030). */
const ANYWHERE = SURFACE_CONTROLS.unknown;

function runner() {
  const sessions: FakeRunnerSession[] = [];
  const spawn = vi.fn(async (opts: Parameters<IRunner['spawn']>[0]) => {
    const session = new FakeRunnerSession(`s${sessions.length + 1}`, opts.taskId);
    sessions.push(session);
    return session;
  });
  return { sessions, spawn, runner: { spawn, stop: vi.fn(), stopAll: vi.fn(), activeCount: 0 } as IRunner };
}

const task = (id: string, order: number, over: Partial<Task> = {}) =>
  createTask({ id, order, title: `Task ${id}`, prompt: `do ${id}`, assignedRunner: 'claude-code', taskMode: 'acceptEdits', ...over });

function plan(tasks: Task[], over: Partial<LegacyPlanState> = {}): LegacyPlanState {
  const now = new Date().toISOString();
  return { tasks, generatedAt: now, status: 'approved', runners: ['claude-code'], lastUpdated: now, ...over };
}

function setup(opts: { autonomous?: boolean; isolation?: FakeWorktreeIsolation; maxParallel?: number; aiService?: SessionOverrides['aiService'] } = {}) {
  const messages: SessionMessage[] = [];
  const r = runner();
  const session = makeSession({
    runner: r.runner,
    isolation: opts.isolation,
    aiService: opts.aiService,
    config: fakeConfig({ autonomousMode: opts.autonomous ?? true, maxParallelSessions: opts.maxParallel ?? 3 }),
    broadcast: (m) => messages.push(m),
  });
  const latest = (taskId: string) => r.sessions.filter((s) => s.taskId === taskId).at(-1)!;
  const spawned = (taskId: string) => r.spawn.mock.calls.map(([o]) => o).filter((o) => o.taskId === taskId);
  const timeline = () => messages.flatMap((m) => (m.type === 'execution_action' ? [m] : []));
  const cards = () => messages.flatMap((m) => (m.type === 'approval_request' && m.kind === 'task_start' ? [m] : []));
  const run = (command: ExecutionCommand, actor: ExecutionActor = PLANNER) => {
    showsWaits(session);
    return session.execute(command, actor);
  };
  return { session, messages, timeline, cards, latest, spawned, run, ...r };
}

/** A run with task 1 started by the user's Execute plan, and task 2 waiting on it. */
async function running(opts: Parameters<typeof setup>[0] = {}) {
  const env = setup(opts);
  env.session.loadPlan(plan([task('t1', 1), task('t2', 2, { dependencies: ['t1'] })]), 'goal', testWorkspace, { persist: false });
  await env.session.execute({ command: 'run_plan' }, { kind: 'user' });
  return env;
}

describe('the command seam: run_task', () => {
  it('starts a ready task the user approved, as the force-start button does, and records who asked', async () => {
    const byTool = setup();
    byTool.session.loadPlan(plan([task('t1', 1)]), 'goal', testWorkspace, { persist: false });
    const byButton = setup();
    byButton.session.loadPlan(plan([task('t1', 1)]), 'goal', testWorkspace, { persist: false });

    // Each attempt's usage carries its start time, which would otherwise differ between the two runs.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-11T12:00:00Z'));
    const outcome = await byTool.run({ command: 'run_task', task: '1' });
    await byButton.session.execute({ command: 'force_start', task: 't1' }, { kind: 'user' });
    vi.useRealTimers();

    expect(outcome).toEqual({ ok: true, message: 'Started task #1 "Task t1".' });
    expect(byTool.spawned('t1')).toHaveLength(1);
    // The plan pane and the task log are fed the same messages either way.
    const shown = (messages: SessionMessage[]) => messages.filter((m) => m.type === 'status_update' || m.type === 'task_started' || m.type === 'task_log');
    expect(shown(byTool.messages)).toEqual(shown(byButton.messages));
    expect(byTool.timeline()).toEqual([expect.objectContaining({
      record: expect.objectContaining({ command: 'run_task', actor: 'planner-turn', outcome: 'done', task: { id: 't1', ref: '#1', title: 'Task t1' } }),
      text: 'The planner started task #1 "Task t1".',
    })]);
  });

  it('refuses a task whose dependency has not finished, naming the dependency and its state', async () => {
    const env = setup();
    env.session.loadPlan(plan([task('t1', 1), task('t2', 2, { dependencies: ['t1'] })]), 'goal', testWorkspace, { persist: false });

    const outcome = await env.run({ command: 'run_task', task: 't2' });

    expect(outcome).toEqual({ ok: false, outcome: 'refused', message: 'Task #2 "Task t2" depends on task #1 "Task t1" (not started), which has not finished. It can start once it has.' });
    expect(env.spawn).not.toHaveBeenCalled();
    expect(env.timeline().at(-1)!.text).toBe(`The planner asked to start task #2 "Task t2"; refused: ${outcome.message}`);
  });

  it('refuses a task whose skipped dependency waits on unfinished work, naming that work, and starts it once that work is done', async () => {
    const env = setup();
    env.session.loadPlan(plan([task('t1', 1), task('t2', 2, { status: 'skipped', dependencies: ['t1'] }), task('t3', 3, { dependencies: ['t2'] })]), 'goal', testWorkspace, { persist: false });

    const outcome = await env.run({ command: 'run_task', task: 't3' });

    expect(outcome).toEqual({ ok: false, outcome: 'refused', message: 'Task #3 "Task t3" depends on task #1 "Task t1" (not started), which has not finished: skipping a task does not skip the work behind it. It can start once it has.' });
    expect(env.spawn).not.toHaveBeenCalled();

    await env.run({ command: 'run_task', task: 't1' });
    env.latest('t1').reportComplete({ status: 'done', summary: 'did t1' });
    await vi.waitFor(() => expect(taskOf(env.session, 't1')!.status).toBe('completed'));
    expect(await env.run({ command: 'run_task', task: 't3' })).toEqual({ ok: true, message: 'Started task #3 "Task t3".' });
    expect(env.spawned('t3')).toHaveLength(1);
  });

  it('refuses a task a failure blocks through its dependencies, naming the failed task to retry (ADR-0034)', async () => {
    const env = setup();
    env.session.loadPlan(plan([task('t1', 1), task('t2', 2, { dependencies: ['t1'] }), task('t3', 3, { dependencies: ['t2'] })]), 'goal', testWorkspace, { persist: false });
    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });
    env.latest('t1').reportComplete({ status: 'failed', summary: '', reason: 'broke' });
    await vi.waitFor(() => expect(taskOf(env.session, 't1')!.status).toBe('failed'));

    const outcome = await env.run({ command: 'run_task', task: 't3' });

    expect(outcome).toEqual({ ok: false, outcome: 'refused', message: 'Task #3 "Task t3" is blocked: task #1 "Task t1" failed. Retry it first.' });
  });

  describe('a subtask, held to its parent\'s dependencies (ADR-0034)', () => {
    const parentOn = (deps: string[]) => [task('t1', 1), task('p2', 2, { dependencies: deps, subtasks: [task('s21', 1)] })];

    it('is refused while its parent\'s dependency has not finished, naming the parent that depends on it', async () => {
      const env = setup();
      env.session.loadPlan(plan(parentOn(['t1'])), 'goal', testWorkspace, { persist: false });

      const outcome = await env.run({ command: 'run_task', task: 's21' });

      expect(outcome).toEqual({
        ok: false, outcome: 'refused',
        message: 'Task #2.1 "Task s21" depends on task #1 "Task t1" (not started; task #2 "Task p2" depends on it), which has not finished. It can start once it has.',
      });
      expect(env.spawn).not.toHaveBeenCalled();
    });

    it('is refused as blocked while its parent\'s dependency failed, and the user\'s force start still goes past it', async () => {
      const env = setup();
      env.session.loadPlan(plan(parentOn(['t1'])), 'goal', testWorkspace, { persist: false });
      await env.session.execute({ command: 'run_plan' }, { kind: 'user' });
      env.latest('t1').reportComplete({ status: 'failed', summary: '', reason: 'broke' });
      await vi.waitFor(() => expect(taskOf(env.session, 't1')!.status).toBe('failed'));

      expect(await env.run({ command: 'run_task', task: 's21' })).toEqual({
        ok: false, outcome: 'refused', message: 'Task #2.1 "Task s21" is blocked: task #1 "Task t1" failed. Retry it first.',
      });
      expect(env.spawned('s21')).toHaveLength(0);

      await env.session.execute({ command: 'force_start', task: 's21' }, { kind: 'user' });
      await vi.waitFor(() => expect(env.spawned('s21')).toHaveLength(1));
    });
  });

  it('refuses a task waiting at its merge gate, and says the merge is the user\'s', async () => {
    const env = setup({ isolation: new FakeWorktreeIsolation() });
    env.session.loadPlan(plan([task('t1', 1), task('o2', 2, { ops: true, dependencies: ['t1'] })]), 'goal', testWorkspace, { persist: false });
    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });
    env.latest('t1').reportComplete({ status: 'done', summary: '' });
    await vi.waitFor(() => expect(env.session.mergeGate('o2')).toEqual(['t1']));

    const outcome = await env.run({ command: 'run_task', task: 'o2' });

    expect(outcome).toMatchObject({ ok: false, outcome: 'refused' });
    expect(outcome.message).toBe(`Task #2 "Task o2" waits at its merge gate: the work of task #1 "Task t1" is not merged into the user's branch yet. Ask the user to merge (${ANYWHERE.merge}), or to force start it (${ANYWHERE.forceStart}).`);
    expect(env.spawned('o2')).toHaveLength(0);
  });

  it('refuses a start or a retry of an ops task whose work waits behind a dependency\'s own dependency', async () => {
    const isolation = new FakeWorktreeIsolation();
    // The verification landed nothing of its own, so git finds it in the user's branch already; the fix it verified is not.
    isolation.mergedByHand.add('v2');
    const env = setup({ isolation });
    env.session.loadPlan(plan([task('t1', 1), task('v2', 2, { dependencies: ['t1'] }), task('o3', 3, { ops: true, dependencies: ['v2'] })]), 'goal', testWorkspace, { persist: false });
    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });
    env.latest('t1').reportComplete({ status: 'done', summary: '' });
    await vi.waitFor(() => expect(env.spawned('v2')).toHaveLength(1));
    env.latest('v2').reportComplete({ status: 'done', summary: '' });
    await vi.waitFor(() => expect(isolation.taskIdsFor('integrate')).toEqual(['t1', 'v2']));
    await vi.waitFor(() => expect(taskOf(env.session, 'v2')!.status).toBe('completed'));
    expect(env.session.mergeGate('o3')).toEqual(['t1']);

    const reason = `waits at its merge gate: the work of task #1 "Task t1" is not merged into the user's branch yet. Ask the user to merge (${ANYWHERE.merge}), or to force start it (${ANYWHERE.forceStart}).`;
    expect(await env.run({ command: 'run_task', task: 'o3' })).toEqual({ ok: false, outcome: 'refused', message: `Task #3 "Task o3" ${reason}` });
    expect(await env.run({ command: 'retry_task', task: 'o3', from: 'fresh' })).toEqual({ ok: false, outcome: 'refused', message: `Task #3 "Task o3" ${reason}` });
    expect(env.spawned('o3')).toHaveLength(0);

    expect(await env.run({ command: 'merge_all' }, { kind: 'supervisor', level: 'act' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(env.spawned('o3')).toHaveLength(1));
  });

  it('refuses a retry of a failed ops task whose ancestors\' work is still not merged', async () => {
    const env = setup({ isolation: new FakeWorktreeIsolation() });
    env.session.loadPlan(plan([task('t1', 1), task('o2', 2, { ops: true, dependencies: ['t1'] })]), 'goal', testWorkspace, { persist: false });
    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });
    env.latest('t1').reportComplete({ status: 'done', summary: '' });
    await vi.waitFor(() => expect(env.session.mergeGate('o2')).toEqual(['t1']));
    await env.session.execute({ command: 'force_start', task: 'o2' }, { kind: 'user' });
    env.latest('o2').reportComplete({ status: 'failed', summary: '', reason: 'broke' });
    await vi.waitFor(() => expect(taskOf(env.session, 'o2')!.status).toBe('failed'));

    expect(await env.run({ command: 'retry_task', task: 'o2', from: 'fresh' })).toEqual({
      ok: false, outcome: 'refused',
      message: `Task #2 "Task o2" waits at its merge gate: the work of task #1 "Task t1" is not merged into the user's branch yet. Ask the user to merge (${ANYWHERE.merge}), or to force start it (${ANYWHERE.forceStart}).`,
    });
    expect(env.spawned('o2')).toHaveLength(1);
  });

  it('refuses a user task, a running task, and a failed one with what to do instead', async () => {
    const env = await running();
    env.session.loadPlan(plan([task('t1', 1), task('u2', 2, { type: 'user', prompt: undefined })]), 'goal', testWorkspace, { persist: false });
    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });

    expect((await env.run({ command: 'run_task', task: 'u2' })).message).toBe('Task #2 "Task u2" is a user task: the user does it by hand, and no runner starts it.');
    expect((await env.run({ command: 'run_task', task: 't1' })).message).toBe('Task #1 "Task t1" is already running.');

    env.latest('t1').reportComplete({ status: 'failed', summary: '', reason: 'broke' });
    await vi.waitFor(() => expect(taskOf(env.session, 't1')!.status).toBe('failed'));
    expect((await env.run({ command: 'run_task', task: 't1' })).message).toBe('Task #1 "Task t1" failed. Start a new attempt with retry_task.');
  });

  it('names an unknown task and records the refusal', async () => {
    const env = setup();
    env.session.loadPlan(plan([task('t1', 1)]), 'goal', testWorkspace, { persist: false });

    expect(await env.run({ command: 'run_task', task: '#9' })).toMatchObject({ ok: false, message: expect.stringContaining('No task matches "#9"') });
    expect(env.timeline()).toHaveLength(1);
    // Seen live as "The planner asked to start ; refused: …".
    expect(env.timeline()[0].text).toMatch(/^The planner asked to start "#9"; refused: No task matches "#9"/);
  });

  it('refuses to start past the parallel limit', async () => {
    const env = setup({ maxParallel: 1 });
    env.session.loadPlan(plan([task('t1', 1), task('t2', 2)]), 'goal', testWorkspace, { persist: false });
    await env.run({ command: 'run_task', task: 't1' });

    expect((await env.run({ command: 'run_task', task: 't2' })).message).toBe('1 task is already running, the most this session runs at once. Wait for one to finish, or stop one first.');
  });

  it('starts a script that only waits outside the checkout past the parallel limit, and one running holds no task back', async () => {
    const wait = (id: string, order: number) => task(id, order, { type: 'script', prompt: undefined, commands: [[process.execPath, '-e', 'setTimeout(() => {}, 60000)']], outsideCheckout: true });
    const env = setup({ maxParallel: 1 });
    env.session.loadPlan(plan([wait('w1', 1), task('t1', 2), wait('w2', 3), task('t2', 4)]), 'goal', testWorkspace, { persist: false });

    expect(await env.run({ command: 'run_task', task: 'w1' })).toMatchObject({ ok: true });
    expect(await env.run({ command: 'run_task', task: 't1' })).toMatchObject({ ok: true });
    expect(await env.run({ command: 'run_task', task: 'w2' })).toMatchObject({ ok: true });
    expect(await env.run({ command: 'run_task', task: 't2' })).toMatchObject({ ok: false, message: expect.stringContaining('the most this session runs at once') });

    await env.run({ command: 'stop_task', task: 'w1' }, { kind: 'user' });
    await env.run({ command: 'stop_task', task: 'w2' }, { kind: 'user' });
  });
});

describe('the command seam: an unapproved plan or task never starts', () => {
  it.each([true, false])('refuses every start of a plan the user never executed (Full: %s), and asks nobody', async (autonomous) => {
    const env = setup({ autonomous });
    env.session.loadPlan(plan([task('t1', 1)], { status: 'draft' }), 'goal', testWorkspace, { persist: false });

    const results = [
      await env.run({ command: 'run_plan' }),
      await env.run({ command: 'run_task', task: 't1' }),
      await env.run({ command: 'retry_task', task: 't1', from: 'fresh' }),
    ];

    for (const result of results) expect(result).toMatchObject({ ok: false, outcome: 'refused', message: expect.stringMatching(/has not run this plan yet|has not approved task/) });
    expect(results[0].message).toBe(`The user has not run this plan yet, and they run it themselves (${ANYWHERE.runPlan}). Ask them to.`);
    expect(env.spawn).not.toHaveBeenCalled();
    expect(env.cards()).toHaveLength(0);
  });

  it('refuses a task added after the user ran the plan, until the user starts it themselves', async () => {
    const env = setup();
    env.session.loadPlan(plan([task('t1', 1), task('t2', 2)], { approvedTasks: ['t1'] }), 'goal', testWorkspace, { persist: false });

    expect((await env.run({ command: 'run_task', task: 't2' })).message)
      .toBe('Task #2 "Task t2" was added after the user ran the plan, so it waits for them. Ask the user to start it, or to run the plan again.');
    expect((await env.run({ command: 'run_plan' })).message)
      .toBe('Task #2 "Task t2" was added after the user ran the plan, so it waits for them. Ask the user to run the plan again themselves.');
    expect(env.spawn).not.toHaveBeenCalled();

    await env.session.execute({ command: 'force_start', task: 't2' }, { kind: 'user' });
    expect(env.session.planState!.approvedTasks).toEqual(['t1', 't2']);
  });

  it('counts every task of a plan saved as executed, before approval was kept, as approved', () => {
    const env = setup();
    env.session.loadPlan(plan([task('t1', 1, { subtasks: [task('t1a', 1)] })]), 'goal', testWorkspace, { persist: false });

    expect(env.session.planState!.approvedTasks).toEqual(['t1', 't1a']);
  });

  it('approves every task when the user executes the plan', async () => {
    const env = setup();
    env.session.loadPlan(plan([task('t1', 1), task('t2', 2)], { status: 'draft' }), 'goal', testWorkspace, { persist: false });

    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });

    expect(env.session.planState!.approvedTasks).toEqual(['t1', 't2']);
  });

  it('approves every task when the user signs off a review, so the planner may start them', async () => {
    const env = setup();
    // The shape the review route sees: an approved plan whose approval ledger was never filled.
    env.session.loadPlan(
      plan([task('u1', 1, { type: 'user', prompt: undefined }), task('t2', 2, { dependencies: ['u1'] })], { status: 'approved', approvedTasks: [] }),
      'goal', testWorkspace, { persist: false },
    );

    await env.session.execute({ command: 'approve_review' }, { kind: 'user' });

    expect(env.session.planState!.approvedTasks).toEqual(['u1', 't2']);
    // The planner's start of t2 is refused for its unmet dependency, not for approval:
    // the approval check comes first in the seam.
    const outcome = await env.run({ command: 'run_task', task: 't2' });
    expect(outcome.message).toContain('depends on');
    expect(outcome.message).not.toContain('not approved');
  });
});

// A plan whose agents are done can still hold a manual task: "every task has completed" said otherwise.
describe('the command seam: run_plan with nothing left for a run to start', () => {
  const refusal = async (tasks: Task[]) => {
    const env = setup();
    env.session.loadPlan(plan(tasks), 'goal', testWorkspace, { persist: false });
    const outcome = await env.session.execute({ command: 'run_plan' }, { kind: 'user' });
    expect(env.spawn).not.toHaveBeenCalled();
    return outcome;
  };
  const manual = (id: string, order: number, title: string) => task(id, order, { type: 'user', prompt: undefined, title });

  it('names the manual task still to do, and that no run starts it', async () => {
    expect(await refusal([task('t1', 1, { status: 'completed' }), manual('u2', 2, 'Sign the form')])).toMatchObject({
      ok: false,
      outcome: 'refused',
      message: 'Nothing is left for a run to start: every AI and script task has completed. Task #2 "Sign the form" is a manual task: a person does it and marks it complete, and no run starts it.',
    });
  });

  it('names every manual task still to do, and says nothing of agent tasks a plan does not have', async () => {
    expect((await refusal([manual('u1', 1, 'Sign the form'), manual('u2', 2, 'Post the letter')])).message)
      .toBe('Nothing is left for a run to start: task #1 "Sign the form" and task #2 "Post the letter" are manual tasks: a person does them and marks them complete, and no run starts them.');
  });

  it('leaves a manual task already done out of it, and says a skipped task was skipped', async () => {
    expect((await refusal([task('t1', 1, { status: 'completed' }), task('t2', 2, { status: 'skipped' }), manual('u3', 3, 'Sign the form')])).message)
      .toBe('Nothing is left for a run to start: every AI and script task has completed or was skipped. Task #3 "Sign the form" is a manual task: a person does it and marks it complete, and no run starts it.');
    expect((await refusal([task('t1', 1, { status: 'completed' }), task('t2', 2, { status: 'skipped' }), task('u3', 3, { type: 'user', prompt: undefined, status: 'completed' })])).message)
      .toBe('Every task has completed or was skipped: there is nothing left to run.');
  });

  it('says every task has completed only when every task has', async () => {
    expect((await refusal([task('t1', 1, { status: 'completed' }), task('u2', 2, { type: 'user', prompt: undefined, status: 'completed' })])).message)
      .toBe('Every task has already completed: there is nothing left to run.');
  });
});

describe('the command seam: consent in a user-started planner turn', () => {
  it('asks the user before a start in Guarded, on the planner\'s approval card, and starts once allowed', async () => {
    const env = setup({ autonomous: false });
    env.session.loadPlan(plan([task('t1', 1)]), 'goal', testWorkspace, { persist: false });

    const pending = env.run({ command: 'run_task', task: 't1' });
    await vi.waitFor(() => expect(env.cards()).toHaveLength(1));
    expect(env.cards()[0]).toMatchObject({ subject: 'Start task #1 "Task t1"', detail: 'The planner wants to start work. It runs on claude-code in acceptEdits mode, as the plan set it.' });
    expect(env.spawn).not.toHaveBeenCalled();
    env.session.resolveApproval(env.cards()[0].id, true);

    expect(await pending).toMatchObject({ ok: true });
    expect(env.spawned('t1')).toHaveLength(1);
  });

  it('starts nothing when the user declines, and records the declined call', async () => {
    const env = setup({ autonomous: false });
    env.session.loadPlan(plan([task('t1', 1)]), 'goal', testWorkspace, { persist: false });

    const pending = env.run({ command: 'run_plan' });
    await vi.waitFor(() => expect(env.cards()).toHaveLength(1));
    env.session.resolveApproval(env.cards()[0].id, false);

    expect(await pending).toEqual({ ok: false, outcome: 'declined', message: 'The user did not approve: run the plan. Do not ask again unless they say so.' });
    expect(env.spawn).not.toHaveBeenCalled();
    expect(env.timeline().at(-1)!.text).toBe('The planner asked to run the plan; you declined.');
  });

  it('names several running tasks to a planner by their references alone, and to the user with their titles', async () => {
    const three = () => plan([task('t1', 1), task('t2', 2), task('t3', 3)]);
    const [byPlanner, byUser] = [setup(), setup()];
    byPlanner.session.loadPlan(three(), 'goal', testWorkspace, { persist: false });
    byUser.session.loadPlan(three(), 'goal', testWorkspace, { persist: false });

    expect((await byPlanner.run({ command: 'run_plan' })).message).toBe('The plan is running: tasks #1, #2 and #3 started, and the rest start as their dependencies finish.');
    expect((await byPlanner.run({ command: 'run_plan' })).message).toBe('The plan is running: tasks #1, #2 and #3 are already running, and each task in the run starts as its dependencies finish.');
    expect((await byUser.run({ command: 'run_plan' }, { kind: 'user' })).message).toBe('The plan is running: task #1 "Task t1", task #2 "Task t2" and task #3 "Task t3" started, and the rest start as their dependencies finish.');
  });

  it('starts without asking in Full', async () => {
    const env = setup({ autonomous: true });
    env.session.loadPlan(plan([task('t1', 1)]), 'goal', testWorkspace, { persist: false });

    expect(await env.run({ command: 'run_plan' })).toEqual({ ok: true, message: 'The plan is running: task #1 started, and the rest start as their dependencies finish.' });
    expect(env.cards()).toHaveLength(0);
  });

  it('stops, messages and denies in Guarded without asking anyone', async () => {
    const env = await running({ autonomous: false });
    env.latest('t1').requestPermission('p1', 'Bash', { command: 'rm -rf build' });
    await vi.waitFor(() => expect(env.session.outstandingApprovals()).toHaveLength(1));

    expect(await env.run({ command: 'message_task', task: 't1', text: 'use the cache' })).toMatchObject({ ok: true });
    expect(await env.run({ command: 'answer_approval', task: 't1', answer: 'deny', note: 'keep build' })).toMatchObject({ ok: true });
    expect(await env.run({ command: 'stop_task', task: 't1' })).toMatchObject({ ok: true });
    expect(env.cards()).toHaveLength(0);
  });
});

describe('the command seam: stop_task and stop_run', () => {
  it('stops one running task, denying its open approvals as a stop does, and keeps it to retry', async () => {
    const env = await running();
    const t1 = env.latest('t1');
    t1.requestPermission('p1', 'Bash', { command: 'make' });
    await vi.waitFor(() => expect(env.session.outstandingApprovals()).toHaveLength(1));

    const outcome = await env.run({ command: 'stop_task', task: 't1' });

    expect(outcome).toEqual({
      ok: true,
      message: 'Stopped task #1 "Task t1": it is back to not started and held until it is retried, and its open approvals were denied. '
        + 'retry_task from "session" goes on in its saved session with the work it kept; from "fresh" starts it over from its prompt.',
    });
    expect(t1.answers).toEqual([{ id: 'p1', decision: { decision: 'deny' } }]);
    expect(env.session.outstandingApprovals()).toHaveLength(0);
    expect(taskOf(env.session, 't1')!.status).toBe('pending');
    expect(env.timeline().at(-1)!.text).toBe('The planner stopped task #1 "Task t1".');
  });

  it('names a person who stopped it in a child plan no command of its subplanner\'s', async () => {
    const env = await running();
    const outcome = await env.session.execute({ command: 'stop_task', task: 't1' }, { kind: 'subplanner', depth: 1, person: true });
    expect(outcome).toEqual({ ok: true, message: 'Stopped task #1 "Task t1": it is back to not started and held until it is retried, and its open approvals were denied.' });
  });

  it('refuses to stop a task that is not running', async () => {
    const env = await running();

    expect(await env.run({ command: 'stop_task', task: 't2' })).toEqual({
      ok: false, outcome: 'refused', message: 'Task #2 "Task t2" is not running (it has not started): there is nothing to stop.',
    });
  });

  it('keeps an ops task\'s retry context when it is stopped midway (ADR-0020)', async () => {
    const env = setup();
    env.session.loadPlan(plan([task('o1', 1, { ops: true })]), 'goal', testWorkspace, { persist: false });
    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });
    env.latest('o1').emitOutput('created resource group rg-dev\n');

    expect((await env.run({ command: 'stop_task', task: 'o1' })).message).toContain('A retry is told what this attempt did.');
    expect(await env.run({ command: 'retry_task', task: 'o1', from: 'fresh' })).toMatchObject({ ok: true });

    expect(env.spawned('o1')).toHaveLength(2);
    expect(env.spawned('o1')[1].prompt).toContain('## Previous attempt');
    expect(env.spawned('o1')[1].prompt).toContain('created resource group rg-dev');
  });

  it('stops every running task and keeps the plan, as the stop button does', async () => {
    const env = setup();
    env.session.loadPlan(plan([task('t1', 1), task('t2', 2)]), 'goal', testWorkspace, { persist: false });
    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });

    const outcome = await env.run({ command: 'stop_run' });

    expect(outcome).toEqual({ ok: true, message: 'Stopped the run: task #1 "Task t1" and task #2 "Task t2" are back to not started, and the plan is kept. Start again with run_plan or run_task.' });
    expect(env.messages.map((m) => m.type)).toContain('execution_stopped');
    expect(env.session.planTasks.map((t) => [t.id, t.status])).toEqual([['t1', 'pending'], ['t2', 'pending']]);
    expect(env.session.isExecuting).toBe(false);
  });

  it('refuses to stop a run when nothing runs', async () => {
    const env = setup();
    env.session.loadPlan(plan([task('t1', 1)]), 'goal', testWorkspace, { persist: false });

    expect((await env.run({ command: 'stop_run' })).message).toBe('Nothing is running: there is no run to stop.');
  });
});

describe('the command seam: retry_task', () => {
  it('starts a fresh attempt of a failed task, even with no run to hand it to', async () => {
    const env = setup();
    env.session.loadPlan(plan([task('t1', 1)]), 'goal', testWorkspace, { persist: false });
    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });
    env.latest('t1').reportComplete({ status: 'failed', summary: '', reason: 'broke' });
    await vi.waitFor(() => expect(taskOf(env.session, 't1')!.status).toBe('failed'));
    env.session.stopExecution();

    expect(await env.run({ command: 'retry_task', task: 't1', from: 'fresh' })).toEqual({ ok: true, message: 'Retrying task #1 "Task t1".' });
    expect(env.spawned('t1')).toHaveLength(2);
    expect(env.timeline().at(-1)!.text).toBe('The planner retried task #1 "Task t1".');
  });

  it('continues a finished task in its saved session with the message', async () => {
    const env = setup();
    env.session.loadPlan(plan([task('t1', 1)]), 'goal', testWorkspace, { persist: false });
    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });
    env.latest('t1').reportComplete({ status: 'failed', summary: '', reason: 'broke' });
    await vi.waitFor(() => expect(taskOf(env.session, 't1')!.status).toBe('failed'));

    const outcome = await env.run({ command: 'retry_task', task: 't1', from: 'session', message: 'fix the import and finish' });

    expect(outcome).toEqual({ ok: true, message: 'Continuing task #1 "Task t1" in its saved session with your message.' });
    expect(env.spawned('t1')).toHaveLength(2);
    expect(env.spawned('t1')[1].resumeSessionId).toBe('native-1');
    expect(env.timeline().at(-1)!.text).toBe('The planner continued task #1 "Task t1" in its saved session: "fix the import and finish"');
  });

  it.each([
    ['the supervisor', { kind: 'supervisor', level: 'act' }],
    ['the user', { kind: 'user' }],
  ] as const)('continues a task %s stopped mid-attempt in its saved session', async (_who, actor: ExecutionActor) => {
    const env = await running();
    expect(await env.run({ command: 'stop_task', task: 't1' }, actor)).toMatchObject({ ok: true });
    expect(taskOf(env.session, 't1')!.status).toBe('pending');

    const outcome = await env.run({ command: 'retry_task', task: 't1', from: 'session', message: 'commit what works and finish the module' }, actor);

    expect(outcome).toMatchObject({ ok: true, message: 'Continuing task #1 "Task t1" in its saved session with your message.' });
    expect(env.spawned('t1')).toHaveLength(2);
    expect(env.spawned('t1')[1].resumeSessionId).toBe('native-1');
    expect(taskOf(env.session, 't1')!.status).toBe('in_progress');
  });

  it('refuses a continue without a message, and one of a task that never finished', async () => {
    const env = setup();
    env.session.loadPlan(plan([task('t1', 1), task('t2', 2)]), 'goal', testWorkspace, { persist: false });
    await env.run({ command: 'run_task', task: 't1' });
    env.latest('t1').reportComplete({ status: 'failed', summary: '', reason: 'broke' });
    await vi.waitFor(() => expect(taskOf(env.session, 't1')!.status).toBe('failed'));

    expect((await env.run({ command: 'retry_task', task: 't1', from: 'session' })).message)
      .toBe('Continuing task #1 "Task t1" in its saved session needs a message: what the runner should do next.');
    expect((await env.run({ command: 'retry_task', task: 't2', from: 'session', message: 'go on' })).message)
      .toBe('Task "Task t2" cannot be continued: only a completed, failed, stopped or skipped task, or one paused on a usage limit, can be. A fresh retry (from "fresh") starts it over from its prompt.');
    expect(env.spawned('t1')).toHaveLength(1);
    expect(env.spawned('t2')).toHaveLength(0);
  });

  it('refuses a running or completed task with what would be accepted', async () => {
    const env = await running();

    expect((await env.run({ command: 'retry_task', task: 't1', from: 'fresh' })).message)
      .toBe('Task #1 "Task t1" is running: stop it first with stop_task, or steer it with message_task.');
    env.latest('t1').reportComplete({ status: 'done', summary: '' });
    await vi.waitFor(() => expect(taskOf(env.session, 't1')!.status).toBe('completed'));
    expect((await env.run({ command: 'retry_task', task: 't1', from: 'fresh' })).message)
      .toBe(`Task #1 "Task t1" has already completed. Continue it with retry_task from "session" and a message, or ask the user to mark it not done (${ANYWHERE.markNotDone}).`);
  });

  it('asks the user first in Guarded', async () => {
    const env = setup({ autonomous: false });
    env.session.loadPlan(plan([task('t1', 1)]), 'goal', testWorkspace, { persist: false });

    const pending = env.run({ command: 'retry_task', task: 't1', from: 'fresh' });
    await vi.waitFor(() => expect(env.cards()).toHaveLength(1));
    expect(env.cards()[0].subject).toBe('Retry task #1 "Task t1"');
    env.session.resolveApproval(env.cards()[0].id, true);

    expect(await pending).toMatchObject({ ok: true });
  });
});

describe('the command seam: a task paused on a usage limit', () => {
  const ACT: ExecutionActor = { kind: 'supervisor', level: 'act' };
  const LIMIT = "You've hit your session limit · resets 8:10pm (UTC)";

  function hitLimit(session: FakeRunnerSession): void {
    session.emitEvent({ type: 'error', message: LIMIT });
    session.emitOutput(`${LIMIT}\n`);
    session.emitTurnEnd('failed');
  }

  /** Task 1 paused on its runner's usage limit after the user's Execute plan, task 2 waiting on it. */
  async function paused(opts: Parameters<typeof setup>[0] = {}) {
    const env = await running(opts);
    hitLimit(env.latest('t1'));
    await vi.waitFor(() => expect(taskOf(env.session, 't1')!.awaitingReason).toBe('usage-limit'));
    return env;
  }

  it('resumes it in its saved session from "session", with no message needed', async () => {
    const env = await paused();

    const outcome = await env.run({ command: 'retry_task', task: 't1', from: 'session' });

    expect(outcome).toEqual({ ok: true, message: 'Resumed task #1 "Task t1" in its saved session.' });
    expect(env.spawned('t1')).toHaveLength(2);
    expect(env.spawned('t1')[1]).toMatchObject({ resumeSessionId: 'native-1', prompt: expect.stringContaining('Your usage limit has reset.') });
    expect(taskOf(env.session, 't1')!.status).toBe('in_progress');
    expect(env.timeline().at(-1)!.text).toBe('The planner resumed task #1 "Task t1" in its saved session.');
  });

  it('sends a message after the reset notice in the same continuation', async () => {
    const env = await paused();

    const outcome = await env.run({ command: 'retry_task', task: 't1', from: 'session', message: 'limits reset, go on' });

    expect(outcome).toEqual({ ok: true, message: 'Resumed task #1 "Task t1" in its saved session with your message.' });
    const { prompt } = env.spawned('t1')[1];
    expect(prompt.indexOf('limits reset, go on')).toBeGreaterThan(prompt.indexOf('Your usage limit has reset.'));
    expect(env.timeline().at(-1)!.text).toBe('The planner resumed task #1 "Task t1" in its saved session: "limits reset, go on"');
  });

  it('resumes it on a message sent to it, as the user types one into its box', async () => {
    const env = await paused();

    const outcome = await env.run({ command: 'message_task', task: 't1', text: 'limits reset, go on' }, { kind: 'user' });

    expect(outcome).toEqual({ ok: true, message: 'Resumed task #1 "Task t1" in its saved session with your message.' });
    expect(env.spawned('t1')).toHaveLength(2);
    expect(env.spawned('t1')[1]).toMatchObject({ resumeSessionId: 'native-1', prompt: expect.stringContaining('limits reset, go on') });
    expect(env.timeline().at(-1)!.text).toBe('You resumed task #1 "Task t1" in its saved session: "limits reset, go on"');
  });

  it('refuses one with no saved session', async () => {
    const env = await running();
    env.latest('t1').sessionId = null;
    hitLimit(env.latest('t1'));
    await vi.waitFor(() => expect(taskOf(env.session, 't1')!.awaitingReason).toBe('usage-limit'));

    expect((await env.run({ command: 'retry_task', task: 't1', from: 'session' })).message)
      .toBe('Task "Task t1" cannot be continued: its runner left no saved session to resume. Use Retry instead. A fresh retry (from "fresh") starts it over from its prompt.');
    expect(env.spawned('t1')).toHaveLength(1);
  });

  it('refuses run_task, pointing at the resume', async () => {
    const env = await paused();

    expect((await env.run({ command: 'run_task', task: 't1' })).message)
      .toBe('Task #1 "Task t1" is paused on its runner\'s usage limit. Resume it in its saved session with retry_task from "session".');
  });

  it('lets a supervisor at Act resume it unchanged after an earlier failure, and pauses it once two resumes in a row hit the limit at once', async () => {
    const env = await running({ autonomous: false });
    env.latest('t1').reportComplete({ status: 'failed', summary: '', reason: 'broke' });
    await vi.waitFor(() => expect(taskOf(env.session, 't1')!.status).toBe('failed'));
    await env.session.execute({ command: 'retry_task', task: 't1', from: 'fresh' }, { kind: 'user' });
    await vi.waitFor(() => expect(env.spawned('t1')).toHaveLength(2));

    for (const n of [3, 4]) {
      hitLimit(env.latest('t1'));
      await vi.waitFor(() => expect(taskOf(env.session, 't1')!.awaitingReason).toBe('usage-limit'));
      expect(await env.run({ command: 'retry_task', task: 't1', from: 'session' }, ACT)).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(env.spawned('t1')).toHaveLength(n));
    }
    hitLimit(env.latest('t1'));
    await vi.waitFor(() => expect(taskOf(env.session, 't1')!.awaitingReason).toBe('usage-limit'));

    expect(await env.run({ command: 'message_task', task: 't1', text: 'go on' }, ACT)).toMatchObject({ ok: false, message: expect.stringMatching(/hit its usage limit again right after each of its last 2 resumes/) });
    expect(env.spawned('t1')).toHaveLength(4);
  });
});

describe('the command seam: message_task', () => {
  it('sends a running task a message through the task message path', async () => {
    const env = await running();

    expect(await env.run({ command: 'message_task', task: 't1', text: 'also update the docs' })).toEqual({
      ok: true, message: 'Sent to task #1 "Task t1". The runner reads it at its next step, or when its turn ends.', payload: { kind: 'message', id: 'msg-1' },
    });
    expect(env.latest('t1').queued()).toEqual([{ id: 'msg-1', text: 'also update the docs' }]);
    expect(env.timeline().at(-1)!.text).toBe('The planner sent task #1 "Task t1" a message: "also update the docs"');
  });

  it('answers a task waiting for input', async () => {
    const env = await running();
    env.latest('t1').waitForInput();
    await vi.waitFor(() => expect(taskOf(env.session, 't1')!.awaitingReason).toBe('input'));

    await env.run({ command: 'message_task', task: 't1', text: 'yes, the second option' });

    expect(env.latest('t1').delivered.at(-1)).toBe('yes, the second option');
    expect(taskOf(env.session, 't1')!.status).toBe('in_progress');
  });

  it('refuses a task that is not running, with the reason', async () => {
    const env = await running();

    expect(await env.run({ command: 'message_task', task: 't2', text: 'hi' })).toEqual({
      ok: false, outcome: 'refused', message: 'Task "Task t2" is not running, so there is no turn to send a message to.',
    });
  });
});

describe('the command seam: message_task to a retry not started yet', () => {
  const ACT: ExecutionActor = { kind: 'supervisor', level: 'act' };

  it('refuses a retry waiting for a slot, sending it to edit_plan, since a second retry_task with a note is refused too', async () => {
    // One slot, taken by t2 once t1 failed: the retry waits for it.
    const env = setup({ maxParallel: 1 });
    env.session.loadPlan(plan([task('t1', 1), task('t2', 2)]), 'goal', testWorkspace, { persist: false });
    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });
    env.latest('t1').reportComplete({ status: 'failed', summary: '', reason: 'broke' });
    await vi.waitFor(() => expect(env.spawned('t2')).toHaveLength(1));
    expect(await env.run({ command: 'retry_task', task: 't1', from: 'fresh', message: 'narrow it' }, ACT)).toMatchObject({ ok: true });
    expect(env.spawned('t1')).toHaveLength(1);

    expect(await env.run({ command: 'message_task', task: 't1', text: 'cap the search' }, ACT)).toEqual({
      ok: false, outcome: 'refused',
      message: 'Task #1 "Task t1" has not started its next attempt yet, so there is no turn to message. It is already retried, and its runner reads its prompt with its brief: change the prompt with edit_plan before it starts.',
    });
    expect(await env.run({ command: 'retry_task', task: 't1', from: 'fresh', message: 'cap the search' }, ACT)).toMatchObject({ ok: false, outcome: 'refused' });
  });

  it('refuses a stopped task, sending the note to retry_task, which takes it', async () => {
    const env = await running();
    expect(await env.run({ command: 'stop_task', task: 't1' }, ACT)).toMatchObject({ ok: true });

    expect(await env.run({ command: 'message_task', task: 't1', text: 'cap the search' }, ACT)).toEqual({
      ok: false, outcome: 'refused',
      message: 'Task #1 "Task t1" has not started its next attempt yet, so there is no turn to message. Its runner reads retry_task\'s message with its brief: give a note there, in the retry.',
    });
    expect(await env.run({ command: 'retry_task', task: 't1', from: 'fresh', message: 'cap the search' }, ACT)).toMatchObject({ ok: true });
  });
});

describe('the command seam: answer_approval never allows', () => {
  async function asking() {
    const env = await running();
    env.latest('t1').requestPermission('p1', 'Bash', { command: 'git push --force' });
    await vi.waitFor(() => expect(env.session.outstandingApprovals()).toHaveLength(1));
    return env;
  }

  it.each(['allow', 'Allow', 'allowForTask'])('refuses "%s" with the reason, and leaves the request to the user', async (answer) => {
    const env = await asking();

    const outcome = await env.run({ command: 'answer_approval', task: 't1', answer });

    expect(outcome).toEqual({ ok: false, outcome: 'refused', message: expect.stringContaining('answer_approval never allows') });
    expect(outcome.message).toContain('would widen the mode the plan gave the task');
    expect(env.latest('t1').answers).toEqual([]);
    expect(env.session.outstandingApprovals()).toHaveLength(1);
  });

  it('denies with the note the runner reads', async () => {
    const env = await asking();

    const outcome = await env.run({ command: 'answer_approval', task: 't1', answer: 'deny', note: 'push without --force' });

    expect(outcome).toMatchObject({ ok: true, message: expect.stringContaining('The runner is given your note.') });
    expect(env.latest('t1').answers).toEqual([{ id: 'p1', decision: { decision: 'deny', note: 'push without --force' } }]);
    expect(env.timeline().at(-1)!.text).toBe('The planner denied a request of task #1 "Task t1" with the note "push without --force".');
  });

  it('escalates by leaving the request for the user, and says so in the timeline', async () => {
    const env = await asking();

    expect(await env.run({ command: 'answer_approval', task: 't1', answer: 'escalate' })).toMatchObject({ ok: true });
    expect(env.session.outstandingApprovals()).toHaveLength(1);
    expect(env.timeline().at(-1)!.text).toBe('The planner left a request of task #1 "Task t1" for you to answer.');
  });

  it('refuses a task with no request waiting, and an id that is not one of its requests', async () => {
    const env = await asking();

    expect((await env.run({ command: 'answer_approval', task: 't2', answer: 'deny' })).message).toBe('Task #2 "Task t2" has no request waiting for an answer.');
    expect((await env.run({ command: 'answer_approval', task: 't1', approval: 'nope', answer: 'deny' })).message)
      .toMatch(/^No request "nope" waits on task #1 "Task t1"\. Its requests: p1 \(/);
  });
});

describe('the command seam: who asked', () => {
  it.each(['run_plan', 'run_task', 'stop_task', 'stop_run', 'retry_task', 'message_task', 'answer_approval'] as const)(
    'refuses %s from a supervisor at Watch, telling it to suggest the action to the user',
    async (name) => {
      const env = await running();
      const command: ExecutionCommand = {
        run_plan: { command: 'run_plan' },
        run_task: { command: 'run_task', task: 't1' },
        stop_task: { command: 'stop_task', task: 't1' },
        stop_run: { command: 'stop_run' },
        retry_task: { command: 'retry_task', task: 't1', from: 'fresh' },
        message_task: { command: 'message_task', task: 't1', text: 'hi' },
        answer_approval: { command: 'answer_approval', task: 't1', answer: 'deny' },
      }[name] as ExecutionCommand;

      const outcome = await env.run(command, { kind: 'supervisor', level: 'watch' });

      expect(outcome).toMatchObject({ ok: false, outcome: 'refused', message: expect.stringMatching(/at Watch.*Suggest it to the user instead/) });
      expect(env.session.isExecuting).toBe(true);
      expect(env.timeline().at(-1)!.record).toMatchObject({ actor: 'supervisor', level: 'watch', outcome: 'refused' });
    },
  );

  it('refuses a supervisor that is off for the run', async () => {
    const env = await running();

    const outcome = await env.run({ command: 'stop_task', task: 't1' }, { kind: 'supervisor', level: 'off' });

    expect(outcome).toMatchObject({ ok: false, outcome: 'refused', message: expect.stringMatching(/supervisor is off for this run/) });
    expect(taskOf(env.session, 't1')!.status).toBe('in_progress');
  });

  it('keeps each call in the transcript with who asked, which a reload shows as it was shown live', async () => {
    const env = await running();
    await env.run({ command: 'stop_task', task: 't1' }, { kind: 'user' });
    await env.run({ command: 'run_task', task: 't1' });

    const entries = env.session.planState!.conversationHistory!.filter((e) => e.kind === 'execution');
    expect(entries.map((e) => [e.execution!.actor, e.content])).toEqual([
      ['user', 'You started the plan.'],
      ['user', 'You stopped task #1 "Task t1".'],
      ['planner-turn', 'The planner started task #1 "Task t1".'],
    ]);
    const live = env.timeline().reduce((view, message) => reduceConversation(view, message), EMPTY_CONVERSATION);
    const reloaded = fromTranscript(env.session.planState!.conversationHistory, []);
    const lines = (view: typeof live) => view.blocks.flatMap((b) => (b.type === 'message' ? [[b.role, b.text]] : []));
    expect(lines(reloaded)).toEqual(lines(live));
    expect(lines(live)).toEqual([
      ['system', 'You started the plan.'],
      ['system', 'You stopped task #1 "Task t1".'],
      ['system', 'The planner started task #1 "Task t1".'],
    ]);
  });

  it('records the user\'s own start as "You started ...", the same wording the button press gets', async () => {
    const env = setup();
    env.session.loadPlan(plan([task('t4', 4)]), 'goal', testWorkspace, { persist: false });

    await env.run({ command: 'run_task', task: 't4' }, { kind: 'user' });

    expect(env.timeline().at(-1)).toMatchObject({
      record: { command: 'run_task', actor: 'user', outcome: 'done', task: { id: 't4', ref: '#4' } },
      text: 'You started task #4 "Task t4".',
    });
  });

  it('reaches the seam from a planner turn through the session\'s own planner tools', async () => {
    const startConversation = vi.fn(async (req: ConversationRequest): Promise<ConversationTurn> => {
      const reply = await req.plannerTools!.handler.stopTask!({ task: '1' }, { signal: new AbortController().signal });
      return { kind: 'message', text: reply.text, researchLog: [] };
    });
    const env = await running({ aiService: { startConversation, hasActiveConversation: () => false } });

    await env.session.continueConversation('stop task 1');

    expect(startConversation).toHaveBeenCalledOnce();
    expect(taskOf(env.session, 't1')!.status).toBe('pending');
    expect(env.timeline().at(-1)!.record).toMatchObject({ command: 'stop_task', actor: 'planner-turn', outcome: 'done' });
  });
});

describe('the command seam: a supervisor at Act', () => {
  const ACT: ExecutionActor = { kind: 'supervisor', level: 'act' };

  /** Task 1 running in Guarded, where a planner turn's starts would ask the user. */
  async function guarded() {
    return running({ autonomous: false });
  }

  async function failed() {
    const env = await guarded();
    env.latest('t1').reportComplete({ status: 'failed', summary: '', reason: 'broke' });
    await vi.waitFor(() => expect(taskOf(env.session, 't1')!.status).toBe('failed'));
    return env;
  }

  async function asking() {
    const env = await guarded();
    env.latest('t1').requestPermission('p1', 'Bash', { command: 'git push --force' });
    await vi.waitFor(() => expect(env.session.outstandingApprovals()).toHaveLength(1));
    return env;
  }

  async function idle() {
    const env = setup({ autonomous: false });
    env.session.loadPlan(plan([task('t1', 1), task('t2', 2)]), 'goal', testWorkspace, { persist: false });
    return env;
  }

  it.each([
    ['run_plan', idle, { command: 'run_plan' }, 'Started the plan: by supervisor.'],
    ['run_task', idle, { command: 'run_task', task: 't2' }, 'Started task #2 "Task t2": by supervisor.'],
    ['stop_task', guarded, { command: 'stop_task', task: 't1' }, 'Stopped task #1 "Task t1": by supervisor.'],
    ['stop_run', guarded, { command: 'stop_run' }, 'Stopped the run: by supervisor.'],
    ['retry_task', failed, { command: 'retry_task', task: 't1', from: 'session', message: 'fix the import' }, 'Continued task #1 "Task t1" in its saved session: by supervisor: "fix the import"'],
    ['message_task', guarded, { command: 'message_task', task: 't1', text: 'use the cache' }, 'Sent task #1 "Task t1" a message: by supervisor: "use the cache"'],
    ['answer_approval (deny)', asking, { command: 'answer_approval', task: 't1', answer: 'deny', note: 'push without --force' }, 'Denied a request of task #1 "Task t1": by supervisor, with the note "push without --force".'],
    // At Act nobody is there to escalate to: an escalate denies (ADR-0029).
    ['answer_approval (escalate)', asking, { command: 'answer_approval', task: 't1', answer: 'escalate' }, 'Denied a request of task #1 "Task t1": by supervisor.'],
  ] as const)('runs %s without asking anyone, even in Guarded, and the timeline reads like the button press, by supervisor', async (_name, arrange, command, line) => {
    const env = await arrange();

    const outcome = await env.run(command as ExecutionCommand, ACT);

    expect(outcome).toMatchObject({ ok: true });
    expect(env.cards()).toHaveLength(0);
    expect(env.timeline().at(-1)).toMatchObject({ record: { actor: 'supervisor', level: 'act', outcome: 'done' }, text: line });
  });

  it('allows only what the request classifier allows, and never for the rest of the task', async () => {
    const env = await asking();

    expect(await env.run({ command: 'answer_approval', task: 't1', answer: 'allow' }, ACT)).toMatchObject({ ok: false, message: expect.stringContaining('the request classifier does not allow this request') });
    expect(await env.run({ command: 'answer_approval', task: 't1', answer: 'allowForTask' }, ACT)).toMatchObject({ ok: false, message: expect.stringContaining('never "allowForTask"') });
    expect(env.session.outstandingApprovals()).toHaveLength(1);
    expect(env.latest('t1').answers).toEqual([]);
  });

  it('denies an escalate at Act with the classifier\'s hint, and leaves nothing for the user', async () => {
    const env = await asking();

    expect(await env.run({ command: 'answer_approval', task: 't1', answer: 'escalate' }, ACT)).toMatchObject({ ok: true, message: expect.stringContaining('nobody is there to escalate to') });
    expect(env.session.outstandingApprovals()).toHaveLength(0);
    expect(env.latest('t1').answers).toEqual([{ id: 'p1', decision: { decision: 'deny', note: expect.stringContaining('git index operations') } }]);
  });

  it.each([
    ['the planner\'s own note, without the classifier\'s hint', { answer: 'deny', note: 'push without --force' }, ACT, 'push without --force'],
    ['nothing of a denial the classifier alone words', { answer: 'escalate' }, ACT, null],
    ['the user\'s note', { answer: 'deny', note: 'push without --force' }, { kind: 'user' }, 'push without --force'],
    ['nothing of a bare denial', { answer: 'deny' }, { kind: 'user' }, null],
  ] as const)('tells a compacted runner %s', async (_name, answer, actor, rule) => {
    const env = await asking();
    await env.run({ command: 'answer_approval', task: 't1', ...answer }, actor);

    const reminder = env.spawned('t1')[0].afterCompaction?.() ?? '';

    expect(reminder).toContain('Your context was just compacted');
    if (rule === null) expect(reminder).not.toContain('were denied');
    else {
      expect(reminder).toContain('were denied');
      expect(reminder).toContain(`- Refused \`Bash(git push --force)\`: ${rule}\n`);
      expect(reminder).not.toContain('git index operations');
    }
  });

  it.each(['watch', 'off'] as const)('never allows at %s', async (level) => {
    const env = await asking();

    expect(await env.run({ command: 'answer_approval', task: 't1', answer: 'allow' }, { kind: 'supervisor', level })).toMatchObject({ ok: false });
    expect(env.session.outstandingApprovals()).toHaveLength(1);
  });

  it('still starts no task the user did not approve, unless the supervisor added it', async () => {
    const env = await guarded();
    env.session.loadPlan(plan([task('t1', 1), task('t9', 2)], { approvedTasks: ['t1'] }), 'goal', testWorkspace, { persist: false });

    expect(await env.run({ command: 'run_task', task: 't9' }, ACT)).toMatchObject({ ok: false, message: expect.stringMatching(/added after the user ran the plan/) });
    expect(env.spawned('t9')).toHaveLength(0);
  });
});

describe('the command seam: skip_task', () => {
  const ACT: ExecutionActor = { kind: 'supervisor', level: 'act' };

  /** Task 1 failed, so task 2, which depends on it, is blocked. */
  async function failed() {
    const env = await running({ autonomous: false });
    env.latest('t1').reportComplete({ status: 'failed', summary: '', reason: 'broke' });
    await vi.waitFor(() => expect(taskOf(env.session, 't1')!.status).toBe('failed'));
    return env;
  }

  it('skips a failed task for a supervisor at Act, without asking, and the dependents go ahead', async () => {
    const env = await failed();

    const outcome = await env.run({ command: 'skip_task', task: '1', reason: 'the host cannot run it' }, ACT);

    expect(outcome).toEqual({ ok: true, message: 'Skipped task #1 "Task t1": none of its work lands, and the tasks that depend on it go ahead without it once the work it waited on is done, told why.' });
    expect(taskOf(env.session, 't1')!.status).toBe('skipped');
    expect(env.cards()).toHaveLength(0);
    await vi.waitFor(() => expect(env.spawned('t2')).toHaveLength(1));
    expect(env.timeline().at(-1)).toMatchObject({
      record: { command: 'skip_task', actor: 'supervisor', level: 'act', outcome: 'done', detail: 'the host cannot run it' },
      text: 'Skipped task #1 "Task t1": by supervisor: "the host cannot run it"',
    });
  });

  it('skips a blocked task and one waiting for input for a supervisor at Act', async () => {
    const env = setup();
    env.session.loadPlan(plan([task('t1', 1), task('t2', 2, { dependencies: ['t1'] }), task('t3', 3)]), 'goal', testWorkspace, { persist: false });
    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });
    env.latest('t1').reportComplete({ status: 'failed', summary: '', reason: 'broke' });
    env.latest('t3').waitForInput();
    await vi.waitFor(() => expect(taskOf(env.session, 't3')!.status).toBe('awaiting_user'));

    expect(await env.run({ command: 'skip_task', task: '2', reason: 'not needed now' }, ACT)).toMatchObject({ ok: true });
    expect(await env.run({ command: 'skip_task', task: '3', reason: 'it asks what nobody can answer' }, ACT)).toMatchObject({ ok: true });
    expect(taskOf(env.session, 't2')!.status).toBe('skipped');
    expect(taskOf(env.session, 't3')!.status).toBe('skipped');
  });

  it.each<[string, ExecutionActor, RegExp]>([
    ['a supervisor at Watch', { kind: 'supervisor', level: 'watch' }, /at Watch.*Suggest it to the user instead/],
    ['a supervisor that is off', { kind: 'supervisor', level: 'off' }, /supervisor is off for this run/],
    ['a planner turn the user started', PLANNER, /^Skipping a task is the user's in their own turn/],
  ])('is refused to %s, and skips nothing', async (_who, actor, reason) => {
    const env = await failed();

    expect(await env.run({ command: 'skip_task', task: '1', reason: 'not needed' }, actor)).toMatchObject({ ok: false, outcome: 'refused', message: expect.stringMatching(reason) });
    expect(taskOf(env.session, 't1')!.status).toBe('failed');
  });

  it('refuses the supervisor a skip without a reason: the dependents are told it', async () => {
    const env = await failed();

    const outcome = await env.run({ command: 'skip_task', task: '1', reason: '  ' }, ACT);

    expect(outcome).toEqual({ ok: false, outcome: 'refused', message: 'Skipping task #1 "Task t1" needs a reason: it is shown to the user and told to the tasks that depend on it.' });
    expect(taskOf(env.session, 't1')!.status).toBe('failed');
  });

  it('refuses the supervisor a running task, a completed one and one that waits on nothing', async () => {
    const env = await running();

    expect((await env.run({ command: 'skip_task', task: '1', reason: 'slow' }, ACT)).message).toBe('Task #1 "Task t1" is running: stop it first with stop_task, or let it finish.');
    expect((await env.run({ command: 'skip_task', task: '2', reason: 'later' }, ACT)).message).toBe('Task #2 "Task t2" has not started and nothing blocks it: the supervisor skips only a task that failed, is blocked or is waiting for input.');
    env.latest('t1').reportComplete({ status: 'done', summary: '' });
    await vi.waitFor(() => expect(taskOf(env.session, 't1')!.status).toBe('completed'));
    expect((await env.run({ command: 'skip_task', task: '1', reason: 'done' }, ACT)).message).toBe('Task #1 "Task t1" has completed: its work landed, so there is nothing to skip.');
  });

  it('skips for the user without a reason, as their Skip button does', async () => {
    const env = await failed();

    expect(await env.run({ command: 'skip_task', task: 't1' }, { kind: 'user' })).toMatchObject({ ok: true });
    expect(taskOf(env.session, 't1')!.status).toBe('skipped');
    expect(env.timeline().at(-1)!.text).toBe('You skipped task #1 "Task t1".');
  });
});

describe('the command seam: merge_all', () => {
  /** A run whose change task landed, so its ops task waits for Merge all at its gate. */
  async function landed(mergeResult?: FakeWorktreeIsolation['mergeResult']) {
    const isolation = new FakeWorktreeIsolation();
    if (mergeResult) isolation.mergeResult = mergeResult;
    const env = setup({ isolation });
    env.session.loadPlan(plan([task('t1', 1), task('o2', 2, { ops: true, dependencies: ['t1'] })]), 'goal', testWorkspace, { persist: false });
    await env.session.execute({ command: 'run_plan' }, { kind: 'user' });
    env.latest('t1').reportComplete({ status: 'done', summary: '' });
    await vi.waitFor(() => expect(env.session.mergeGate('o2')).toEqual(['t1']));
    return { ...env, merges: () => isolation.calls.filter((c) => c.op === 'mergeIntoCheckedOut').length };
  }

  it.each<[string, ExecutionActor, RegExp]>([
    ['a planner turn the user started', PLANNER, /^Merging the run's landed work is the user's: they are in this conversation/],
    ['a supervisor at Watch', { kind: 'supervisor', level: 'watch' }, /at Watch/],
    ['a supervisor that is off', { kind: 'supervisor', level: 'off' }, /supervisor is off for this run/],
  ])('is refused to %s, and merges nothing', async (_who, actor, reason) => {
    const env = await landed();

    expect(await env.run({ command: 'merge_all' }, actor)).toMatchObject({ ok: false, outcome: 'refused', message: expect.stringMatching(reason) });
    expect(env.merges()).toBe(0);
    expect(env.session.mergeGate('o2')).toEqual(['t1']);
  });

  it.each<[ExecutionActor, string]>([
    [{ kind: 'supervisor', level: 'act' }, 'the user\'s'],
    [{ kind: 'user' }, 'your'],
  ])('says so when there was nothing to merge, and the timeline claims no merge (%o)', async (actor, whose) => {
    const env = await landed({ outcome: 'merged', nothing: true });

    expect(await env.run({ command: 'merge_all' }, actor)).toMatchObject({ ok: true, message: `Nothing was merged: no landed work is waiting for ${whose} branch.` });
    expect(env.timeline().map((entry) => entry.text)).not.toContainEqual(expect.stringMatching(/^Merged/));
  });

  it('merges for a supervisor at Act, without asking, and the timeline says so', async () => {
    const env = await landed();

    expect(await env.run({ command: 'merge_all' }, { kind: 'supervisor', level: 'act' })).toEqual({ ok: true, message: 'Merged the run\'s landed work into the user\'s branch. Tasks waiting at a merge gate for it can start.' });
    expect(env.merges()).toBe(1);
    expect(env.session.mergeGate('o2')).toEqual([]);
    expect(env.timeline().at(-1)!.text).toBe('Merged the run\'s work into your branch: by supervisor.');
  });

  it('refuses with the reason when the merge stops, and the gate keeps waiting', async () => {
    const env = await landed({ outcome: 'conflict', repo: '.', files: ['src/a.ts'] });

    expect(await env.run({ command: 'merge_all' }, { kind: 'supervisor', level: 'act' })).toEqual({
      ok: false, outcome: 'refused', message: 'Merge all stopped: it conflicts in the user\'s checkout: src/a.ts. Nothing was merged; tell the user, who resolves it.',
    });
    expect(env.session.mergeGate('o2')).toEqual(['t1']);
  });

  it.each<[string, Parameters<typeof mergeStopped>[0], string]>([
    ['a conflict', { outcome: 'conflict', repo: 'web', files: ['a.ts'], landed: ['api'] }, 'it conflicts in web: a.ts. api was merged already and stays merged.'],
    ['a failure', { outcome: 'failed', repo: 'web', landed: ['api', 'docs'] }, 'it failed in web. api, docs were merged already and stay merged.'],
  ])('tells the supervisor what merged before %s, and the timeline in words for its reader', async (_why, stopped, detail) => {
    const env = await landed(stopped);

    const result = await env.run({ command: 'merge_all' }, { kind: 'supervisor', level: 'act' });

    expect(result).toEqual({ ok: false, outcome: 'refused', message: `Merge all stopped: ${detail} Tell the user, who resolves it.` });
    const line = env.timeline().at(-1)!.text;
    expect(line).toMatch(/^The supervisor asked to merge all\. .*api.* merged already and stay/);
    expect(line).not.toMatch(/the user/i);
    expect(env.session.mergeGate('o2')).toEqual(['t1']);
  });

  it('keeps the warning about the user\'s changes when another repo already merged', async () => {
    const env = await landed({ outcome: 'blocked', blocked: [{ repo: 'web', reason: 'uncommitted-changes', files: ['a.ts'] }], landed: ['api'] });

    const result = await env.run({ command: 'merge_all' }, { kind: 'supervisor', level: 'act' });

    expect(result).toMatchObject({ ok: false, outcome: 'refused' });
    expect(result.message).toContain('web has uncommitted changes. api was merged already and stays merged.');
    expect(result.message).not.toContain('Nothing was merged');
    expect(result.message).toContain(ANYWHERE.clearMergeBlock);
    expect(result.message).toContain("Never commit, stash or discard the user's changes yourself.");
  });

  it('names the earlier merge in the user\'s reply and keeps the result for the card', async () => {
    const stopped = { outcome: 'failed' as const, repo: 'web', landed: ['api'] };
    const env = await landed(stopped);

    const result = await env.run({ command: 'merge_all' }, { kind: 'user' });

    expect(result).toEqual({
      ok: false, outcome: 'refused', message: expect.stringMatching(/^Could not merge .* in web: .*api was merged already and stays merged\./),
      payload: { kind: 'merge', result: stopped },
    });
    expect(env.timeline().at(-1)!.text).toContain(result.message);
  });

  it('tells a supervisor at Act about a repo mid-rebase as that', async () => {
    const env = await landed({
      outcome: 'blocked',
      blocked: [{ repo: 'api', reason: 'wrong-branch', files: [], expected: 'main', rebasing: true }],
    });

    expect(await env.run({ command: 'merge_all' }, { kind: 'supervisor', level: 'act' })).toEqual({
      ok: false, outcome: 'refused',
      message: 'Merge all stopped: api is in the middle of a rebase, not main, which the run started on. Nothing was merged; tell the user, who resolves it.',
    });
  });

  it('tells a supervisor at Act which commits the user took off their branch, which is theirs to settle', async () => {
    const env = await landed({
      outcome: 'blocked',
      blocked: [{ repo: '.', reason: 'dropped-commits', files: [], branch: 'main', commits: ['Too early'] }],
    });

    expect(await env.run({ command: 'merge_all' }, { kind: 'supervisor', level: 'act' })).toEqual({
      ok: false, outcome: 'refused',
      message: 'Merge all stopped: main no longer has commits this run took in from it ("Too early"), and merging would bring them back. Nothing was merged; tell the user, who resolves it.',
    });
  });

  it('refuses a supervisor at Act with the branch to check out when a repo is not on the one the run started on', async () => {
    const env = await landed({
      outcome: 'blocked',
      blocked: [{ repo: 'api', reason: 'wrong-branch', files: [], expected: 'main', actual: 'feature-x' }],
    });

    expect(await env.run({ command: 'merge_all' }, { kind: 'supervisor', level: 'act' })).toEqual({
      ok: false, outcome: 'refused',
      message: 'Merge all stopped: api is on feature-x, not main, which the run started on. Nothing was merged; tell the user, who resolves it.',
    });
    expect(env.session.mergeGate('o2')).toEqual(['t1']);
  });

  it('tells a supervisor at Act held back by the user\'s uncommitted changes how the user clears them, and never to touch them itself', async () => {
    const env = await landed({ outcome: 'blocked', blocked: [{ repo: '.', reason: 'uncommitted-changes', files: ['a.ts'] }] });

    const result = await env.run({ command: 'merge_all' }, { kind: 'supervisor', level: 'act' });

    expect(result).toMatchObject({ ok: false, outcome: 'refused' });
    const message = result.ok ? '' : result.message;
    expect(message).toMatch(/^Merge all stopped: the user's checkout has changes that overlap what it would merge\. Nothing was merged: the user clears their changes \(.*Stash and merge.*\)\. Never commit, stash or discard the user's changes yourself\.$/);
    expect(env.session.mergeGate('o2')).toEqual(['t1']);
  });

  it('says another git process held the index lock, not that the checkout has overlapping changes', async () => {
    const env = await landed({ outcome: 'blocked', blocked: [{ repo: '.', reason: 'index-locked', files: [] }] });

    const result = await env.run({ command: 'merge_all' }, { kind: 'supervisor', level: 'act' });

    expect(result).toEqual({
      ok: false, outcome: 'refused',
      message: 'Merge all stopped: another git process held the index lock (.git/index.lock) of the user\'s checkout. Nothing was merged; tell the user, who resolves it.',
    });
    expect(env.session.mergeGate('o2')).toEqual(['t1']);
  });

  it.each<[string, Parameters<typeof mergeStopped>[0], string]>([
    ['uncommitted changes', { outcome: 'blocked', blocked: [{ repo: '.', reason: 'uncommitted-changes', files: ['a.ts'] }] }, 'the user\'s checkout has changes that overlap what it would merge'],
    ['a merge in progress', { outcome: 'blocked', blocked: [{ repo: 'api', reason: 'merge-in-progress', files: [] }] }, 'api has a merge in progress'],
    ['an index lock in a repo', { outcome: 'blocked', blocked: [{ repo: 'api', reason: 'index-locked', files: [] }] }, 'another git process held the index lock (.git/index.lock) of api'],
    ['a lock beside overlapping edits', {
      outcome: 'blocked',
      blocked: [{ repo: '.', reason: 'uncommitted-changes', files: ['a.ts'] }, { repo: 'api', reason: 'index-locked', files: [] }],
    }, 'the user\'s checkout has changes that overlap what it would merge; another git process held the index lock (.git/index.lock) of api'],
    ['uncommitted changes after a repo merged', { outcome: 'blocked', blocked: [{ repo: 'web', reason: 'uncommitted-changes', files: ['a.ts'] }], landed: ['api'] }, 'web has uncommitted changes'],
    ['a partial landing', { outcome: 'blocked', blocked: [{ repo: '.', reason: 'partial-landing', files: [] }] }, 'the user\'s checkout holds part of a task whose landing could not be rolled back'],
    ['a gone integration branch', { outcome: 'blocked', blocked: [{ repo: 'api', reason: 'integration-gone', files: [], branch: 'ordewell/x/integration' }] }, 'ordewell/x/integration is gone from api, and it held work this run landed there'],
    ['the user\'s git setting', { outcome: 'blocked', blocked: [{ repo: '.', reason: 'git-setting', files: [], setting: 'merge.ff=only', effect: 'refuse it' }] }, 'the git setting merge.ff=only has git refuse it'],
    ['a git error', { outcome: 'blocked', blocked: [{ repo: 'api', reason: 'git-error', files: [] }] }, 'git could not check api'],
    ['another branch checked out', { outcome: 'blocked', blocked: [{ repo: '.', reason: 'wrong-branch', files: [], expected: 'main', actual: 'feature-x' }] }, 'the checkout is on feature-x, not main, which the run started on'],
  ])('words a Merge all held back by %s by its reason', (_why, result, clause) => {
    expect(mergeStopped(result)).toBe(clause);
  });

  it.each<[string, Parameters<typeof mergeStopped>[0], string]>([
    ['a repo of a group', { outcome: 'blocked', blocked: [{ repo: 'api', reason: 'conflict', files: ['a.ts'] }] }, 'api would conflict in a.ts'],
    ['a workspace that is one repo', { outcome: 'blocked', blocked: [{ repo: '.', reason: 'conflict', files: ['a.ts', 'b.ts'] }] }, 'the user\'s checkout would conflict in a.ts, b.ts'],
  ])('says %s would conflict, not that edits overlap', (_why, result, clause) => {
    expect(mergeStopped(result)).toBe(clause);
  });

  it.each<[string, Parameters<typeof mergeStopped>[0], string]>([
    ['a conflict in a workspace that is one repo', { outcome: 'conflict', repo: '.', files: ['src/a.ts'] }, 'it conflicts in the user\'s checkout: src/a.ts'],
    ['a failure in a workspace that is one repo', { outcome: 'failed', repo: '.', error: 'boom' }, 'it failed in the user\'s checkout'],
    ['a conflict in a repo of a group', { outcome: 'conflict', repo: 'api', files: ['src/a.ts'] }, 'it conflicts in api: src/a.ts'],
    ['a failure in a repo of a group', { outcome: 'failed', repo: 'api', error: 'boom' }, 'it failed in api'],
  ])('names where a Merge all stopped on %s, never "."', (_why, result, clause) => {
    expect(mergeStopped(result)).toBe(clause);
  });

});

describe('the command seam: tasks started one by one with run_task', () => {
  /** An approved plan with one task the planner started alone: no scheduled run is under way. */
  async function lone() {
    const env = setup();
    env.session.loadPlan(plan([task('t1', 1), task('t2', 2, { dependencies: ['t1'] })]), 'goal', testWorkspace, { persist: false });
    expect(await env.run({ command: 'run_task', task: 't1' })).toMatchObject({ ok: true });
    expect(env.session.status).not.toBe('running');
    return env;
  }

  // The scheduler is not driving a task started alone: nothing starts its dependents but the user's Execute or the planner's run_plan.
  it('does not start the dependents of a lone task when it finishes', async () => {
    const env = await lone();

    env.latest('t1').reportComplete({ status: 'done', summary: 'did t1' });
    await vi.waitFor(() => expect(taskOf(env.session, 't1')!.status).toBe('completed'));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(env.spawned('t2')).toHaveLength(0);
    expect(taskOf(env.session, 't2')!.status).not.toBe('in_progress');
  });

  it('lets the planner\'s run_plan join a lone task\'s run, so its dependents start as it finishes', async () => {
    const env = await lone();

    const outcome = await env.run({ command: 'run_plan' });

    expect(outcome).toEqual({ ok: true, message: 'The plan is running: task #1 is already running, and each task in the run starts as its dependencies finish.' });
    expect(env.session.status).toBe('running');
    expect(env.spawned('t1')).toHaveLength(1);
    env.latest('t1').reportComplete({ status: 'done', summary: 'did t1' });
    await vi.waitFor(() => expect(env.spawned('t2')).toHaveLength(1));
  });

  it('joins approving nothing: a task added after the user ran the plan stays theirs to approve, and the answer says so', async () => {
    const env = setup();
    env.session.loadPlan(plan([task('t1', 1), task('t2', 2, { dependencies: ['t1'] }), task('t3', 3, { title: 'Add divide' })], { approvedTasks: ['t1', 't2'] }), 'goal', testWorkspace, { persist: false });
    await env.run({ command: 'run_task', task: 't1' });

    const outcome = await env.run({ command: 'run_plan' });

    expect(outcome).toEqual({ ok: true, message: 'The plan is running: task #1 is already running, and each task in the run starts as its dependencies finish. Task #3 was added after the user ran the plan, so it waits until they start it or run the plan again.' });
    expect(env.session.planState!.approvedTasks).toEqual(['t1', 't2']);
    env.latest('t1').reportComplete({ status: 'done', summary: 'did t1' });
    await vi.waitFor(() => expect(env.spawned('t2')).toHaveLength(1));
    expect(env.spawned('t3')).toHaveLength(0);
  });

  it('refuses the planner a join in a plan the user never executed, naming Execute plan as what makes the run', async () => {
    const env = setup();
    env.session.loadPlan(plan([task('t1', 1), task('t2', 2, { dependencies: ['t1'] })], { status: 'draft' }), 'goal', testWorkspace, { persist: false });
    await env.session.execute({ command: 'force_start', task: 't1' }, { kind: 'user' });

    const outcome = await env.run({ command: 'run_plan' });

    expect(outcome).toEqual({ ok: false, outcome: 'refused', message: `The user has not run this plan yet, and they run it themselves (${ANYWHERE.runPlan}). Ask them to. Tasks started with run_task are not a scheduled run, so their dependents start only once the user runs the plan.` });
    expect(env.session.status).not.toBe('running');
  });
});

describe('the command seam\'s extension points', () => {
  /** What a test sets of each part of the seam: the rest is a stub that reads as a quiet run. */
  interface Over { host?: Partial<ExecutionHost>; orchestrator?: Partial<RunReads>; attempts?: ExecutionCommandsDeps['attempts']; controls?: Partial<RunControls>; approvals?: Partial<ApprovalReads> }

  /** The reading of every task's attempt: a live one, or none. */
  const attempts = (live: boolean, over: Partial<LiveAttempt> = {}): ExecutionCommandsDeps['attempts'] => ({ liveAttempt: (taskId) => (live ? {
    taskId, attempt: 1, phase: 'running', sessionId: null, runner: 'claude-code', cwd: null, startedAt: '', skills: [], holdsSlot: true, awaitsCheckpoint: false, turnFailure: undefined,
    facts: { idleSince: null, queued: [], checkpoint: undefined, completionReceived: null, attaching: null, runningLong: null }, ...over,
  } : undefined) });
  /** No attempt live and no work at all. */
  const IDLE: Over = { attempts: attempts(false), orchestrator: { hasLiveWork: false } };

  function stubs(over: Over = {}) {
    const tasks = [task('t1', 1)];
    const host: ExecutionHost = {
      tasks: () => tasks, autonomous: () => true, userControls: () => SURFACE_CONTROLS.tui, mergesByThemselves: () => false, autorun: () => false,
      submittedStartWaits: () => false, maxParallel: () => 3, runBlocked: () => false, wakeUp: () => false, heldRefusal: () => null, waitingRequests: () => [], waitAsked: () => undefined, unread: () => false,
      runPlan: vi.fn(), joinRun: vi.fn(async () => ''), startTask: vi.fn(), stopTask: vi.fn(async () => {}), stopRun: vi.fn(), stopAsked: vi.fn(), startAsked: vi.fn(),
      requestShape: () => undefined, answerRequest: vi.fn(), noteDenial: vi.fn(), mergeAll: vi.fn(), runMerged: () => false, record: vi.fn(), guardTripped: vi.fn(), turnHandle: () => undefined,
      draftScript: () => ({ ok: false, errors: ['not here'] }), addScript: vi.fn(), awaitEnd: vi.fn(async () => {}), owe: vi.fn(), reportTail: () => undefined,
      escalations: () => [], resolveConflict: vi.fn(), continueRun: vi.fn(), switchMode: async () => null, moveOpsChange: async () => null, checksDelegatedTask: () => false, raiseChild: async () => null, raiseEndedChild: async () => null, answerLimit: async () => null, mergeHold: () => [], opsInCheckout: () => [], unaskedLandedConfig: () => [],
      ...over.host,
    };
    const orchestrator: RunReads = {
      isScheduling: false, startsHeld: false, hasLiveWork: true, runHeld: false, scheduledRun: false, startsPending: false, loopCarried: false, awaitsResume: false, advancesOnItsOwn: false,
      repairWait: () => null, loopRunsOn: () => false, startWaits: () => [], revertScope: () => ({ taskIds: [] }),
      admitStart: () => ({ current: () => true, release: vi.fn() }), readyFailed: vi.fn(), startAtGate: vi.fn(), parkedNow: () => false, freshStartOf: () => null, startsChildPlan: () => false, gatesMergeByThemselves: false, holdStopped: vi.fn(), startQueued: () => false, holdReason: () => null, oweContinues: vi.fn(), dropContinues: vi.fn(), slotFree: () => true, startedByRun: () => [], holdGuarded: vi.fn(), takeRunRefusal: () => null, mergeWords: () => mergeWording('ordewell/r1/integration', false, []),
      ...over.orchestrator,
    };
    const controls: RunControls = {
      forceStartTask: vi.fn(), markTaskComplete: vi.fn(), markTaskIncomplete: vi.fn(), revertTask: vi.fn(), interruptTask: vi.fn(), cancelTask: vi.fn(), skipTask: vi.fn(),
      landKeptWork: vi.fn(), resumeNow: vi.fn(), retryTask: vi.fn(), continueTask: vi.fn(), cancelScheduledResume: vi.fn(), approveReview: vi.fn(),
      approveCheckpoint: vi.fn(), rejectCheckpoint: vi.fn(), replyToCheckpoint: vi.fn(), sendTaskMessage: vi.fn(), forceSendTaskMessage: vi.fn(), forceSendQueuedTaskMessage: vi.fn(), removeQueuedTaskMessage: vi.fn(),
      ...over.controls,
    };
    const approvals: ApprovalReads = { planApproved: true, isApproved: () => true, waitsForApproval: () => false, approve: vi.fn(), approvePlan: vi.fn(), ...over.approvals };
    return { host, orchestrator, attempts: over.attempts ?? attempts(true), controls, approvals };
  }

  function seam(over: Over = {}, deps: Omit<Partial<ExecutionCommandsDeps>, keyof Over> = {}) {
    const parts = stubs(over);
    return { ...parts, commands: new ExecutionCommands({ ...parts, consent: { request: vi.fn() }, ...deps }) };
  }

  it('lands the kept work of a passed task whose landing git refused on a retry from its session, running nothing again', async () => {
    let tasks: Task[] = [{ ...task('t1', 1), status: 'awaiting_user', awaitingReason: 'landing-failed', runnerSessionId: 'sess-1' }];
    const { commands, host, controls } = seam({
      host: { tasks: () => tasks },
      attempts: attempts(false),
      controls: { landKeptWork: vi.fn(async () => { tasks = [{ ...tasks[0], status: 'completed', awaitingReason: undefined }]; }) },
    });

    const outcome = await commands.run({ command: 'retry_task', task: 't1', from: 'session' }, { kind: 'user' });

    expect(outcome).toEqual({ ok: true, message: 'Landed the kept work of task #1 "Task t1", without running it again.' });
    expect(controls.landKeptWork).toHaveBeenCalledWith('t1');
    expect(controls.continueTask).not.toHaveBeenCalled();
    expect(controls.retryTask).not.toHaveBeenCalled();
    expect(vi.mocked(host.record).mock.calls.at(-1)?.[1]).toBe('You landed the kept work of task #1 "Task t1".');
  });

  it('approves the task and the plan in the plan\'s own record, over a real PlanStore, when a start under autorun in Full lets it run', async () => {
    const store = new PlanStore();
    store.load([task('t1', 1)], ['claude-code']);
    const held = plan([...store.planTasks], { approved: false, approvedTasks: [] });
    const record = new ApprovalRecord({ plan: () => held, store, runnerModes: () => undefined });
    const parts = { ...stubs({ host: { tasks: () => store.planTasks, autorun: () => true }, ...IDLE }), approvals: record };
    const commands = new ExecutionCommands({ ...parts, consent: { request: vi.fn() } });
    const { host } = parts;
    expect(record.isApproved('t1')).toBe(false);

    expect(await commands.run({ command: 'run_task', task: 't1' }, PLANNER)).toMatchObject({ ok: true });
    expect(host.startTask).toHaveBeenCalledWith('t1', PLANNER);
    expect(record.isApproved('t1')).toBe(true);
    expect(record.planApproved).toBe(true);
  });

  /** Parts whose task 2 waits at its merge gate for task 1's work, on the terminal UI. */
  function gated(mergesByThemselves: boolean, t2: Partial<Task> = {}, waits: StartWait[] = [{ kind: 'merge-gate', unmerged: ['t1'] }]): Over {
    const tasks = [task('t1', 1, { status: 'completed' }), task('t2', 2, { dependencies: ['t1'], ...t2 })];
    return {
      host: { tasks: () => tasks, mergesByThemselves: () => mergesByThemselves },
      attempts: attempts(false),
      orchestrator: { startWaits: () => waits, gatesMergeByThemselves: mergesByThemselves },
    };
  }

  it('tells a planner a gated task waits for the user\'s merge, as their surface takes it (ADR-0030)', async () => {
    const { commands } = seam(gated(false));

    expect(await commands.run({ command: 'run_task', task: 't2' }, PLANNER)).toMatchObject({
      ok: false,
      message: 'Task #2 "Task t2" waits at its merge gate: the work of task #1 "Task t1" is not merged into the user\'s branch yet. Ask the user to merge (/merge), or to force start it (/force-start <id>).',
    });
  });

  it('never has a planner ask for the merge automatic merging makes at the gate: the task waits there and starts once it merges (ADR-0030)', async () => {
    const { commands, orchestrator } = seam(gated(true));

    const outcome = await commands.run({ command: 'run_task', task: 't2' }, PLANNER);
    expect(outcome).toEqual({
      ok: true,
      message: 'Task #2 "Task t2" is approved and waits at its merge gate: the work of task #1 "Task t1" is not merged into the user\'s branch yet. Automatic merging merges that work by itself, and it starts then.',
    });
    expect(orchestrator.startAtGate).toHaveBeenCalledWith('t2');
  });

  it('promises no merge by itself for a start automatic merging does not merge for: a retry at the gate (ADR-0030)', async () => {
    const { commands, orchestrator } = seam(gated(true, { status: 'failed' }, [{ kind: 'started' }, { kind: 'merge-gate', unmerged: ['t1'] }]));

    const outcome = await commands.run({ command: 'retry_task', task: 't2', from: 'fresh' }, PLANNER);
    expect(outcome).toMatchObject({ ok: false });
    expect(outcome.message).toContain('Automatic merging does not merge for this start');
    expect(outcome.message).toContain('Ask the user to merge (/merge)');
    expect(orchestrator.startAtGate).not.toHaveBeenCalled();
  });

  it('gives a planner refused at a gate in a closed run, automatic merging on, no reason about what else the task waits on: it waits on the user\'s merge', async () => {
    const over = gated(true);
    const { commands } = seam({ ...over, orchestrator: { ...over.orchestrator, gatesMergeByThemselves: false } });

    expect(await commands.run({ command: 'run_task', task: 't2' }, PLANNER)).toMatchObject({
      ok: false,
      message: 'Task #2 "Task t2" waits at its merge gate: the work of task #1 "Task t1" is not merged into the user\'s branch yet. Ask the user to merge (/merge), or to force start it (/force-start <id>).',
    });
  });

  it('has the user\'s Start of a task its gate alone holds wait there for the merge automatic merging makes', async () => {
    const { commands, orchestrator, host } = seam(gated(true));

    const outcome = await commands.run({ command: 'run_task', task: 't2' }, { kind: 'user' });
    expect(outcome).toMatchObject({ ok: true });
    expect(outcome.message).toContain('Automatic merging merges that work by itself, and it starts then.');
    expect(orchestrator.startAtGate).toHaveBeenCalledWith('t2');
    expect(host.startTask).not.toHaveBeenCalled();
  });

  it('refuses the user\'s Start at the gate with Merge all when automatic merging is off, as before', async () => {
    const { commands, orchestrator, approvals } = seam(gated(false));

    const outcome = await commands.run({ command: 'run_task', task: 't2' }, { kind: 'user' });
    expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining('Merge all first, or force start it.') });
    expect(orchestrator.startAtGate).not.toHaveBeenCalled();
    expect(approvals.approve).not.toHaveBeenCalled();
  });

  it('approves an added task the user starts at its gate, then refuses with Merge all when automatic merging is off', async () => {
    const { commands, approvals } = seam(gated(false, {}, [{ kind: 'unapproved' }, { kind: 'merge-gate', unmerged: ['t1'] }]));

    const outcome = await commands.run({ command: 'run_task', task: 't2' }, { kind: 'user' });
    expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining('Merge all first, or force start it.') });
    expect(approvals.approve).toHaveBeenCalledWith(['t2']);
  });

  it('tells a planner how the user answers a checkpoint a message cannot (ADR-0030)', async () => {
    const { commands } = seam({ attempts: attempts(true, { awaitsCheckpoint: true }) });

    const outcome = await commands.run({ command: 'message_task', task: 't1', text: 'go on' }, PLANNER);
    expect(outcome.message).toContain('the user answers it themselves (/checkpoint <id> approve, or /checkpoint <id> reject <reason>)');
    expect(outcome.message).not.toMatch(/card/);
  });

  it('tells a planner how the user approves the plan or a task, as their surface takes it (ADR-0030)', async () => {
    const { commands } = seam({ host: { autonomous: () => false }, attempts: attempts(false), approvals: { planApproved: false, isApproved: () => false } });

    expect((await commands.run({ command: 'run_task', task: 't1' }, PLANNER)).message)
      .toBe('The user has not run this plan yet, so task #1 "Task t1" does not start: they start it by running the plan themselves (/run), or by starting the task (/force-start <id>). Ask them to.');
  });

  /** Parts whose plan takes the script task `run_script` drafts, which then runs until its wait ends. */
  function scripted(host: Partial<ExecutionHost> = {}): Over {
    const tasks = [task('t1', 1)];
    const drafted = task('s2', 2, { type: 'script', prompt: undefined, taskMode: undefined, commands: [['git', 'push', 'origin', 'feature/login']] });
    return {
      host: {
        tasks: () => tasks,
        draftScript: () => ({ ok: true as const, task: drafted }),
        addScript: vi.fn((added: Task) => { tasks.push(added); }),
        ...host,
      },
      attempts: attempts(false),
      approvals: { isApproved: () => false },
    };
  }

  it('lets an effect allowlist rule the user wrote pre-approve a commands body, and says so in the record (ADR-0035)', async () => {
    const request = vi.fn();
    const effects = vi.fn(() => 'git push origin feature/*');
    const { commands, host, approvals } = seam(scripted(), { consent: { request }, effects });

    await commands.run({ command: 'run_script', title: 'Push', commands: [['git', 'push', 'origin', 'feature/login']] }, PLANNER);

    expect(effects).toHaveBeenCalledWith({ commands: [['git', 'push', 'origin', 'feature/login']], timeoutMs: 600_000 });
    expect(request).not.toHaveBeenCalled();
    expect(approvals.approve).toHaveBeenCalledWith(['s2']);
    expect(host.startTask).toHaveBeenCalledWith('s2', PLANNER);
    expect(host.record).toHaveBeenLastCalledWith(expect.objectContaining({ command: 'run_script', consent: { by: 'allowlist', rule: 'git push origin feature/*' } }), expect.stringContaining('which your effect allowlist rule "git push origin feature/*" covers'));
  });

  it.each([
    ['the user\'s turn in Guarded', PLANNER, { autonomous: () => false }],
    ['the user\'s turn in Full with autorun', PLANNER, { autorun: () => true }],
    ['the supervisor\'s at Act', { kind: 'supervisor', level: 'act' } as ExecutionActor, {}],
  ])('runs a covered script in %s, with no card, and records the rule rather than the row it would otherwise take (ADR-0035)', async (_, actor, over) => {
    const request = vi.fn();
    const { commands, host } = seam(scripted(over), { consent: { request }, effects: () => 'git push origin feature/*' });

    await commands.run({ command: 'run_script', title: 'Push', commands: [['git', 'push', 'origin', 'feature/login']] }, actor);

    expect(request).not.toHaveBeenCalled();
    expect(host.startTask).toHaveBeenCalledWith('s2', actor);
    expect(host.record).toHaveBeenLastCalledWith(expect.objectContaining({ command: 'run_script', consent: { by: 'allowlist', rule: 'git push origin feature/*' } }), expect.any(String));
  });

  it('refuses a covered script to the supervisor at Watch, which suggests it instead (ADR-0035)', async () => {
    const { commands, host } = seam(scripted(), { effects: () => 'git push origin feature/*' });

    expect(await commands.run({ command: 'run_script', title: 'Push', commands: [['git', 'push', 'origin', 'feature/login']] }, { kind: 'supervisor', level: 'watch' }))
      .toMatchObject({ ok: false, outcome: 'refused', message: expect.stringMatching(/at Watch.*Suggest it to the user instead/) });
    expect(host.addScript).not.toHaveBeenCalled();
    expect(host.startTask).not.toHaveBeenCalled();
  });

  it('never asks the effect allowlist about a script body, and has no rule of its own: without one the user is asked', async () => {
    const parts = stubs(scripted({ autonomous: () => false }));
    const request = vi.fn(async () => false);
    const effects = vi.fn(() => 'anything');

    await new ExecutionCommands({ ...parts, consent: { request }, effects }).run({ command: 'run_script', title: 'Push', script: 'git push origin main' }, PLANNER);
    await new ExecutionCommands({ ...parts, consent: { request } }).run({ command: 'run_script', title: 'Push', commands: [['git', 'push']] }, PLANNER);

    expect(effects).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(2);
    expect(parts.host.startTask).not.toHaveBeenCalled();
  });

  it('reads the mandate at the supervisor\'s level', async () => {
    const authority = rootAuthority(() => ({ autorun: false, autonomous: true, delegationTokens: 0, runners: [], models: {} }));
    const mandate = vi.spyOn(authority, 'mandate');
    const { commands, host } = seam({}, { authority });

    expect(await commands.run({ command: 'stop_task', task: 't1' }, { kind: 'supervisor', level: 'act' })).toMatchObject({ ok: true });
    expect(mandate).toHaveBeenCalledWith('act');
    expect(host.stopTask).toHaveBeenCalledWith('t1', { kind: 'supervisor', level: 'act' });
  });

  it('refuses a call a loop guard trips, with its note, tells the user, and runs nothing', async () => {
    const trip = { key: 'retry-limit:t1', refusal: 'Retried twice already: change the prompt or the model first.', escalation: 'I retried task 1 twice.' };
    const guard = vi.fn(() => trip);
    const { commands, host } = seam({}, { guards: [guard] });

    expect(await commands.run({ command: 'stop_task', task: 't1' }, PLANNER)).toEqual({
      ok: false, outcome: 'refused', message: 'Retried twice already: change the prompt or the model first.',
    });
    expect(guard).toHaveBeenCalledWith(PLANNER, { command: 'stop_task', task: 't1' }, { task: expect.objectContaining({ id: 't1' }), ref: '#1', paused: false, landsKept: false });
    expect(host.guardTripped).toHaveBeenCalledWith(trip);
    expect(host.stopTask).not.toHaveBeenCalled();
  });

  // ADR-0022 P2: an edit the turn made is in the plan as its call answers, so a start after it runs it as edited, now.
  it('starts at once a task named by the handle an edit of the turn gave it, as the plan holds it', async () => {
    const edited = [task('t1', 1), task('t2', 2, { title: 'Add divide' })];
    const { commands, host } = seam({ host: { tasks: () => edited, turnHandle: vi.fn((name: string) => (name === 'divide' ? 't2' : undefined)) }, ...IDLE });

    expect(await commands.run({ command: 'run_task', task: 'divide' }, PLANNER)).toMatchObject({ ok: true });
    expect(host.turnHandle).toHaveBeenCalledWith('divide');
    expect(host.startTask).toHaveBeenCalledWith('t2', PLANNER);
  });

  it('reads no handle for the user, who names a task as the plan lists it', async () => {
    const { commands, host } = seam({ host: { turnHandle: vi.fn(() => 't1') }, ...IDLE });

    expect(await commands.run({ command: 'run_task', task: 'divide' }, { kind: 'user' })).toMatchObject({ ok: false, outcome: 'refused' });
    expect(host.turnHandle).not.toHaveBeenCalled();
  });

  // Seen live: the planner added a task and started it in the same turn, and was told only that no task matched.
  it('names every way to name a task when none matches, a handle of the turn\'s edits included', async () => {
    const { commands, host } = seam({ ...IDLE });

    const outcome = await commands.run({ command: 'run_task', task: 'Add divide' }, PLANNER);

    expect(outcome).toMatchObject({ ok: false, outcome: 'refused', message: expect.stringMatching(/^No task matches "Add divide" in the current plan\. .*handle an edit_plan call of this reply gave it/) });
    expect(host.startTask).not.toHaveBeenCalled();
  });

  // Seen live: an Act supervisor added a fix task with edit_plan and was told its run_task could not start in the turn.
  it.each([
    ['run_task', { command: 'run_task', task: 'Fix it' } as ExecutionCommand],
    ['a fresh retry_task', { command: 'retry_task', task: 'Fix it', from: 'fresh' } as ExecutionCommand],
  ] as const)('starts at once the Act supervisor\'s %s of a task its committed edit added and approved', async (_, asked) => {
    const edited = [task('t1', 1), task('t2', 2, { title: 'Fix it' })];
    const actor: ExecutionActor = { kind: 'supervisor', level: 'act' };
    const request = vi.fn();
    const { commands, host } = seam({ host: { tasks: () => edited }, ...IDLE, approvals: { isApproved: () => true } }, { consent: { request } });

    expect(await commands.run(asked, actor)).toMatchObject({ ok: true });
    expect(host.startTask).toHaveBeenCalledWith('t2', actor);
    expect(request).not.toHaveBeenCalled();
  });

  it('still refuses an unapproved task the plan holds to the Act supervisor', async () => {
    const { commands, host } = seam({ ...IDLE, approvals: { isApproved: () => false } });

    expect(await commands.run({ command: 'run_task', task: 't1' }, { kind: 'supervisor', level: 'act' })).toMatchObject({ ok: false, outcome: 'refused', message: expect.stringContaining('so it waits for them') });
    expect(host.startTask).not.toHaveBeenCalled();
  });

  it.each(['watch', 'off'] as const)('still refuses the %s supervisor\'s start of a task its edit added, in the words of its level', async (level) => {
    const edited = [task('t1', 1), task('t2', 2, { title: 'Fix it' })];
    const { commands, host } = seam({ host: { tasks: () => edited }, ...IDLE });

    const outcome = await commands.run({ command: 'run_task', task: 'Fix it' }, { kind: 'supervisor', level });

    expect(outcome).toMatchObject({ ok: false, outcome: 'refused', message: expect.stringContaining('Suggest it to the user instead') });
    expect(host.startTask).not.toHaveBeenCalled();
  });

  it('refuses the Act supervisor a skip of a task its edit just added, which waits on nothing', async () => {
    const edited = [task('t1', 1), task('t2', 2, { title: 'Fix it' })];
    const { commands, controls } = seam({ host: { tasks: () => edited } });

    expect(await commands.run({ command: 'skip_task', task: 'Fix it', reason: 'not needed' }, { kind: 'supervisor', level: 'act' }))
      .toMatchObject({ ok: false, outcome: 'refused' });
    expect(controls.skipTask).not.toHaveBeenCalled();
  });

  it('with autorun on and Full, starts an unapproved task the planner asks for, and approves it with its subtasks', async () => {
    const { commands, host, approvals } = seam({ host: { autorun: () => true }, ...IDLE, approvals: { isApproved: () => false } });

    expect(await commands.run({ command: 'run_task', task: 't1' }, PLANNER)).toMatchObject({ ok: true });
    expect(host.startTask).toHaveBeenCalledWith('t1', PLANNER);
    expect(approvals.approve).toHaveBeenCalledWith(['t1']);
  });

  it('with autorun on and Full, lets a supervisor at Act start an unapproved task on a first plan, which approves the plan', async () => {
    const { commands, host, approvals } = seam({ host: { autorun: () => true }, ...IDLE, approvals: { planApproved: false, isApproved: () => false } });

    expect(await commands.run({ command: 'run_task', task: 't1' }, { kind: 'supervisor', level: 'act' })).toMatchObject({ ok: true });
    expect(host.startTask).toHaveBeenCalled();
    expect(approvals.approve).toHaveBeenCalledWith(['t1']);
    expect(approvals.approvePlan).toHaveBeenCalled();
  });

  it('never lets the supervisor at Watch start anything on the autorun exception', async () => {
    const { commands, host, approvals } = seam({ host: { autorun: () => true }, ...IDLE, approvals: { planApproved: false, isApproved: () => false } });

    expect(await commands.run({ command: 'run_task', task: 't1' }, { kind: 'supervisor', level: 'watch' })).toMatchObject({ ok: false, outcome: 'refused' });
    expect(host.startTask).not.toHaveBeenCalled();
    expect(approvals.approvePlan).not.toHaveBeenCalled();
  });

  it('with autorun on and Full, takes the planner\'s run_plan on a first plan through the join when work is live, approving the plan', async () => {
    const { commands, host, approvals } = seam({ host: { autorun: () => true }, approvals: { planApproved: false, waitsForApproval: () => false } });

    expect(await commands.run({ command: 'run_plan' }, PLANNER)).toMatchObject({ ok: true });
    expect(host.joinRun).toHaveBeenCalledWith(0, 0, PLANNER);
    expect(approvals.approve).toHaveBeenCalledWith(['t1']);
    expect(approvals.approvePlan).toHaveBeenCalled();
  });

  it('leaves the plan as it was when a start under autorun in Full is refused', async () => {
    const { commands, approvals } = seam({
      host: { autorun: () => true },
      orchestrator: { startWaits: () => [{ kind: 'dependencies', waiting: ['t1'] }] },
      approvals: { planApproved: false },
    });

    expect(await commands.run({ command: 'run_task', task: 't1' }, PLANNER)).toMatchObject({ ok: false, outcome: 'refused' });
    expect(approvals.approvePlan).not.toHaveBeenCalled();
  });

  it.each([
    ['Full', true, { ok: true }],
    ['Guarded', false, { ok: false, outcome: 'refused' }],
  ])('autorun with work live in %s: it joins only in Full', async (_level, autonomous, outcome) => {
    const { commands, host } = seam({ host: { autorun: () => true, autonomous: () => autonomous }, approvals: { planApproved: false } });

    expect(await commands.run({ command: 'run_plan' }, { kind: 'autorun' })).toMatchObject(outcome);
    expect(host.joinRun).toHaveBeenCalledTimes(autonomous ? 1 : 0);
  });

  it.each([
    ['in Guarded', { autonomous: () => false }],
    ['with autorun off', { autorun: () => false }],
  ])('never approves the plan for a planner start %s', async (_how, over) => {
    const { commands, approvals } = seam({ host: { autorun: () => true, ...over }, ...IDLE }, { consent: { request: vi.fn(async () => true) } });

    expect(await commands.run({ command: 'run_task', task: 't1' }, PLANNER)).toMatchObject({ ok: true });
    expect(approvals.approvePlan).not.toHaveBeenCalled();
  });

  it('in Guarded, refuses the supervisor\'s start of a task the user has not approved, without asking', async () => {
    const request = vi.fn(async () => true);
    const { commands } = seam({ host: { autonomous: () => false }, ...IDLE, approvals: { isApproved: () => false } }, { consent: { request } });

    expect(await commands.run({ command: 'run_task', task: 't1' }, { kind: 'supervisor', level: 'act' })).toEqual({
      ok: false, outcome: 'refused', message: 'Task #1 "Task t1" was added after the user ran the plan, so it waits for them. Ask the user to start it, or to run the plan again.',
    });
    expect(request).not.toHaveBeenCalled();
  });

  // Seen live: run_plan behind an edit adding tasks answered Queued, and was refused only after the reply ended.
  it('refuses at once a run of the plan whose committed edit added tasks it may not start', async () => {
    const edited = [task('t1', 1), task('t2', 2, { title: 'Add divide' })];
    const { commands, host } = seam({ host: { tasks: () => edited }, ...IDLE, approvals: { isApproved: (id) => id === 't1' } });

    expect(await commands.run({ command: 'run_plan' }, PLANNER)).toEqual({
      ok: false, outcome: 'refused', message: 'Task #2 "Add divide" was added after the user ran the plan, so it waits for them. Ask the user to run the plan again themselves.',
    });
    expect(host.runPlan).not.toHaveBeenCalled();
  });

  it('refuses at once a start of a task the turn\'s committed edit removed', async () => {
    const { commands, host } = seam({ host: { tasks: () => [] }, ...IDLE });

    expect(await commands.run({ command: 'run_task', task: 't1' }, PLANNER)).toMatchObject({
      ok: false, outcome: 'refused', message: expect.stringMatching(/^No task matches "t1" in the current plan\./),
    });
    expect(host.startTask).not.toHaveBeenCalled();
  });

  /** An admission a Stop ends from inside the act it admitted: the act stops it. */
  function stoppedWhileActing() {
    let live = true;
    const stop = vi.fn();
    stop.mockImplementation(async () => { live = false; return ''; });
    return { stop, attempts: attempts(false), orchestrator: { ...IDLE.orchestrator, admitStart: () => ({ current: () => live, release: vi.fn() }) } };
  }

  it('refuses a Run whose start a Stop ended while its spawn was under way, as stopped before it started', async () => {
    const { stop, orchestrator, attempts: idle } = stoppedWhileActing();
    const { commands } = seam({ host: { startTask: stop }, orchestrator, attempts: idle });

    const outcome = await commands.run({ command: 'run_task', task: 't1' }, PLANNER);

    expect(stop).toHaveBeenCalledWith('t1', PLANNER);
    expect(outcome).toMatchObject({ ok: false, outcome: 'refused', message: STOPPED_BEFORE_START });
  });

  it.each([
    ['run_plan', { command: 'run_plan' }, (stop: Mock): Over => ({ host: { runPlan: stop } })],
    ['force_start', { command: 'force_start', task: 't1' }, (stop: Mock): Over => ({ controls: { forceStartTask: stop } })],
    ['approve_review', { command: 'approve_review' }, (stop: Mock): Over => ({ controls: { approveReview: stop } })],
  ] as const)('refuses a %s whose start a Stop ended while it acted, as stopped before it started', async (_name, command, at) => {
    const { stop, orchestrator, attempts: idle } = stoppedWhileActing();
    const { commands } = seam({ ...at(stop), orchestrator, attempts: idle });

    const outcome = await commands.run(command, { kind: 'user' });

    expect(stop).toHaveBeenCalled();
    expect(outcome).toMatchObject({ ok: false, outcome: 'refused', message: STOPPED_BEFORE_START });
  });

  const failedWithSession: Task = { ...task('t1', 1), status: 'failed', runnerSessionId: 'sess-1' };
  const pausedWithSession: Task = { ...task('t1', 1), status: 'awaiting_user', awaitingReason: 'usage-limit', runnerSessionId: 'sess-1' };

  it.each([
    ['continues a failed task in its saved session', { command: 'retry_task', task: 't1', from: 'session', message: 'go on' }, [failedWithSession], { kind: 'user' }, false, (stop: Mock): Over => ({ controls: { continueTask: stop } })],
    ['resumes a task paused on its usage limit', { command: 'retry_task', task: 't1', from: 'session' }, [pausedWithSession], { kind: 'user' }, false, (stop: Mock): Over => ({ controls: { resumeNow: stop } })],
    ['joins a run under way, for the user', { command: 'run_plan' }, [task('t1', 1)], { kind: 'user' }, true, (stop: Mock): Over => ({ host: { joinRun: stop } })],
    ['joins a run under way, for the planner', { command: 'run_plan' }, [task('t1', 1)], PLANNER, true, (stop: Mock): Over => ({ host: { joinRun: stop } })],
  ] as const)('refuses a start that %s whose admission a Stop ended while it acted, as stopped before it started', async (_name, command, tasks, actor, liveWork, at) => {
    const { stop, orchestrator } = stoppedWhileActing();
    const acting = at(stop);
    const { commands } = seam({
      ...acting,
      host: { tasks: () => [...tasks], ...acting.host },
      attempts: attempts(liveWork),
      orchestrator: { ...orchestrator, hasLiveWork: liveWork },
    });

    const outcome = await commands.run(command, actor);
    expect(stop).toHaveBeenCalled();
    expect(outcome).toMatchObject({ ok: false, outcome: 'refused', message: STOPPED_BEFORE_START });
  });

  it('says nothing of a reply\'s end when no task matches', async () => {
    const { commands } = seam();

    expect((await commands.run({ command: 'run_task', task: 'Add divide' }, PLANNER)).message).not.toContain('reply ends');
  });

});

