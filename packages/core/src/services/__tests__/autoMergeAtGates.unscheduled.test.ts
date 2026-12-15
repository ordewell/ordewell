import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTask, flattenTasks, type LegacyPlanState } from '../../models/Task';
import type { IRunner } from '../../interfaces/IRunner';
import { fakeConfig, FakeWorktreeIsolation } from '../../testing';
import { FakeRunnerSession, makeSession } from './sessionTestKit';
import type { SessionMessage, SessionNotice } from '../SessionMessage';
import { RUN_SETTINGS_DEFAULTS, type GlobalRunSettings } from '../SettingsService';
import type { TaskOrchestrator } from '../TaskOrchestrator';

/**
 * Merge at gates automatically, in a run nothing schedules: a usage-limit
 * hold, tasks started one at a time, and a script queued at its gate. A task
 * held back only by its gate is merged for all the same; a pause with no gate
 * merges nothing (ADR-0029, "Merge at gates automatically").
 */

const change = createTask({ id: 'c1', order: 1, title: 'Change', prompt: 'change' });
const long = createTask({ id: 'x9', order: 9, title: 'Long', prompt: 'long independent work' });
const deploy = createTask({ id: 'o2', order: 2, title: 'Deploy', prompt: 'deploy', ops: true, dependencies: ['c1'] });
const plans = (tasks: ReturnType<typeof createTask>[], runners = ['claude-code']): LegacyPlanState => ({
  tasks, generatedAt: '2026-10-11T00:00:00Z', lastUpdated: '2026-10-11T00:00:00Z',
  status: 'approved', runners,
});
const cleanup: (() => void)[] = [];
let userSettings: GlobalRunSettings;
beforeEach(() => { userSettings = { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' }; });
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function fakeRunner() {
  const sessions: FakeRunnerSession[] = [];
  const spawn = vi.fn(async ({ taskId }: Parameters<IRunner['spawn']>[0]) => {
    const s = new FakeRunnerSession(`s${sessions.length}`, taskId);
    sessions.push(s);
    return s;
  });
  const runner: IRunner = { spawn, stop: vi.fn(), stopAll: vi.fn(), activeCount: 0 };
  return { sessions, spawn, runner };
}

function harness(autonomous = false) {
  const iso = new FakeWorktreeIsolation();
  const agents = fakeRunner();
  const scripts = fakeRunner();
  const messages: SessionMessage[] = [];
  const notices: SessionNotice[] = [];
  const session = makeSession({ isolation: iso, runner: agents.runner, scriptRunner: scripts.runner, workspaceRoot: () => '/repo',
    config: fakeConfig({ worktreeIsolation: true, ...(autonomous ? { autonomousMode: true } : {}) }), settings: () => ({ run: { ...userSettings } }),
    broadcast: (m) => messages.push(m), onNotice: (n) => notices.push(n) });
  cleanup.push(() => session.destroy());
  const of = (id: string) => [...agents.sessions].reverse().find((s) => s.taskId === id)!;
  const pass = (id = 'c1') => of(id).reportComplete({ status: 'done', summary: 'done' });
  const setting = (enabled: boolean) => { userSettings.mergeAtGatesAutomatically = enabled; session.applyRunSettings({ mergeAtGatesAutomatically: enabled }); };
  const status = (id: string) => flattenTasks(session.planTasks).find((t) => t.id === id)?.status;
  const merged = () => iso.calls.filter((c) => c.op === 'mergeIntoCheckedOut');
  const spawned = (id: string) => agents.spawn.mock.calls.some(([o]) => o.taskId === id);
  return { session, iso, agents, scripts, messages, notices, of, pass, setting, status, merged, spawned };
}
type Harness = ReturnType<typeof harness>;
const settle = () => new Promise((r) => setTimeout(r, 100));
const LIMIT = "You've hit your session limit · resets 8:10pm (UTC)";
function hitLimit(s: FakeRunnerSession) {
  s.emitEvent({ type: 'error', message: LIMIT });
  s.emitOutput(`${LIMIT}\n`);
  s.emitTurnEnd('failed');
}

/** c1 and x9 started one at a time, x9 still running and c1 landed: the run is open, and nothing schedules it. */
async function singleStarts(h: Harness, tasks = [change, deploy, long]) {
  h.session.loadPlan(plans(tasks), 'goal', '/repo');
  await h.session.execute({ command: 'run_task', task: 'c1' }, { kind: 'user' });
  await h.session.execute({ command: 'run_task', task: 'x9' }, { kind: 'user' });
  h.pass('c1');
  await vi.waitFor(() => expect(h.status('c1')).toBe('completed'));
  await settle();
}

/** The plan's run, x9 paused on its usage limit and c1 landed: the run is held. */
async function heldRun(h: Harness, tasks: ReturnType<typeof createTask>[], runners?: string[]) {
  h.session.loadPlan(plans(tasks, runners), 'goal', '/repo');
  await h.session.execute({ command: 'run_plan' }, { kind: 'user' });
  await vi.waitFor(() => expect(h.agents.sessions.map((s) => s.taskId)).toContain('x9'));
  hitLimit(h.of('x9'));
  await vi.waitFor(() => expect(h.status('x9')).toBe('awaiting_user'));
  h.pass('c1');
  await vi.waitFor(() => expect(h.status('c1')).toBe('completed'));
  await settle();
}

describe('a usage-limit hold', () => {
  // On another runner, yet the hold still starts no plan task before its reset.
  const elsewhere = createTask({ id: 'o3', order: 3, title: 'Deploy', prompt: 'deploy', ops: true, dependencies: ['c1'], assignedRunner: 'codex' });

  // LIMIT's "resets 8:10pm (UTC)" is read against the clock; for the hour after
  // 20:10 UTC it counts as already over and no hold is set. Pin the time.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T15:00:00Z'));
  });
  afterEach(() => { vi.useRealTimers(); });

  it('merges nothing for a gated plan task the hold keeps from starting, on another runner too: the reset merges for it', async () => {
    const h = harness();
    h.setting(true);
    await heldRun(h, [change, elsewhere, long], ['claude-code', 'codex']);
    await h.session.reschedule();
    await settle();
    expect(h.status('x9')).toBe('awaiting_user');
    expect(h.merged()).toHaveLength(0);
    expect(h.spawned('o3')).toBe(false);
    expect(h.session.mergeGate('o3')).toEqual(['c1']);
  });

  it('merges for a user task at its gate while an independent task waits out its usage limit: the user does it by hand', async () => {
    const h = harness();
    h.setting(true);
    const check = createTask({ id: 'u3', order: 3, title: 'Check', type: 'user', dependencies: ['c1'] });
    await heldRun(h, [change, check, long]);
    expect(h.status('x9')).toBe('awaiting_user');
    await vi.waitFor(() => expect(h.merged()).toHaveLength(1));
    expect(h.session.mergeGate('u3')).toEqual([]);
  });

  it('run_script behind c1 during the hold is merged for and starts by itself', async () => {
    const h = harness(true);
    h.setting(true);
    await heldRun(h, [change, long]);
    expect(h.merged()).toHaveLength(0);
    const call = h.session.execute({ command: 'run_script', title: 'Push main', commands: [['git', 'push', 'origin', 'main']], dependencies: ['#1'] }, { kind: 'planner-turn' });
    await vi.waitFor(() => expect(h.messages.some((m) => m.type === 'approval_request')).toBe(true));
    const card = h.messages.find((m): m is Extract<SessionMessage, { type: 'approval_request' }> => m.type === 'approval_request')!;
    h.session.resolveApproval(card.id, true);
    await call;
    await vi.waitFor(() => expect(h.merged()).toHaveLength(1));
    await vi.waitFor(() => expect(h.scripts.spawn).toHaveBeenCalled());
    expect(h.status('x9')).toBe('awaiting_user');
  });

  it('merges nothing for a pause alone: no task waits at a gate', async () => {
    const h = harness();
    h.setting(true);
    await heldRun(h, [change, long]);
    await h.session.reschedule();
    await settle();
    expect(h.status('x9')).toBe('awaiting_user');
    expect(h.merged()).toHaveLength(0);
  });

  it('merges nothing for a gated task the same limit holds too: the reset is what lets it start', async () => {
    const h = harness();
    h.setting(true);
    const limited = createTask({ id: 'o3', order: 3, title: 'Deploy', prompt: 'deploy', ops: true, dependencies: ['c1'] });
    await heldRun(h, [change, limited, long]);
    await h.session.reschedule();
    await settle();
    expect(h.merged()).toHaveLength(0);
    expect(h.session.mergeGate('o3')).toEqual(['c1']);
  });
});

describe('single starts', () => {
  it('control: run_task c1, it completes, then run_task o2 starts it (the run\'s end merged)', async () => {
    const h = harness();
    h.setting(true);
    h.session.loadPlan(plans([change, deploy]), 'goal', '/repo');
    await h.session.execute({ command: 'run_task', task: 'c1' }, { kind: 'user' });
    h.pass('c1');
    await vi.waitFor(() => expect(h.status('c1')).toBe('completed'));
    await settle();
    await h.session.execute({ command: 'run_task', task: 'o2' }, { kind: 'user' });
    await settle();
    expect(h.merged().length).toBeGreaterThanOrEqual(1);
    expect(h.spawned('o2')).toBe(true);
  });

  it('merges for o2\'s gate as c1 lands beside a running x9, and run_task o2 then starts it', async () => {
    const h = harness();
    h.setting(true);
    await singleStarts(h);
    await vi.waitFor(() => expect(h.merged()).toHaveLength(1));
    const outcome = await h.session.execute({ command: 'run_task', task: 'o2' }, { kind: 'user' });
    expect(outcome.ok).toBe(true);
    await vi.waitFor(() => expect(h.spawned('o2')).toBe(true));
    expect(h.merged()).toHaveLength(1);
  });

  it('waits for an ops task running in the checkout, and says so, as a scheduled run does', async () => {
    const h = harness();
    h.setting(true);
    const watch = createTask({ id: 'x9', order: 9, title: 'Watch', prompt: 'watch the pipeline', ops: true });
    await singleStarts(h, [change, deploy, watch]);
    await h.session.reschedule();
    await settle();
    expect(h.merged()).toHaveLength(0);
    expect(h.notices.map((n) => n.message)).toContainEqual(expect.stringContaining('Automatic merging waits for task #9 "Watch"'));
    h.pass('x9');
    await vi.waitFor(() => expect(h.merged()).toHaveLength(1));
  });

  it('merges nothing while no task waits at a gate', async () => {
    const h = harness();
    h.setting(true);
    await singleStarts(h, [change, long]);
    await h.session.reschedule();
    await settle();
    expect(h.merged()).toHaveLength(0);
  });

  it('run_script behind c1 (beside a running x9) is merged for and starts by itself, as its reply promises', async () => {
    const h = harness(true);
    h.setting(true);
    await singleStarts(h, [change, long]);
    const call = h.session.execute({ command: 'run_script', title: 'Push main', commands: [['git', 'push', 'origin', 'main']], dependencies: ['#1'] }, { kind: 'planner-turn' });
    await vi.waitFor(() => expect(h.messages.some((m) => m.type === 'approval_request')).toBe(true));
    const card = h.messages.find((m): m is Extract<SessionMessage, { type: 'approval_request' }> => m.type === 'approval_request')!;
    h.session.resolveApproval(card.id, true);
    const outcome = await call;
    expect(outcome.message).toContain('automatic merging merges that work, by itself');
    await vi.waitFor(() => expect(h.merged()).toHaveLength(1));
    await vi.waitFor(() => expect(h.scripts.spawn).toHaveBeenCalled());
  });
});

describe('a gate left in a closed run, with automatic merging on', () => {
  /** A closed run's ticks merge at no gate: Needs-you offers Merge all, and Start promises no merge, as with the setting off. */
  async function promisesNoMerge(h: Harness) {
    expect(h.session.mergeGate('o2')).toEqual(['c1']);
    expect(h.session.escalations()).toContainEqual(expect.objectContaining({ kind: 'merge-all' }));
    const outcome = await h.session.execute({ command: 'run_task', task: 'o2' }, { kind: 'user' });
    expect(outcome).toMatchObject({ ok: false });
    expect(outcome.message).toContain('Merge all first');
    expect(outcome.message).not.toContain('Automatic merging');
    await settle();
    expect(h.merged()).toHaveLength(0);
    expect(h.spawned('o2')).toBe(false);
  }

  it('after the user stopped the run while its gate merge waited for an ops task in the checkout', async () => {
    const h = harness();
    h.setting(true);
    const watch = createTask({ id: 'w9', order: 9, title: 'Watch', prompt: 'watch the pipeline', ops: true });
    h.session.loadPlan(plans([change, deploy, watch]), 'goal', '/repo');
    await h.session.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(h.agents.sessions.map((s) => s.taskId)).toEqual(expect.arrayContaining(['c1', 'w9'])));
    h.pass('c1');
    await vi.waitFor(() => expect(h.status('c1')).toBe('completed'));
    await settle();
    expect(h.merged()).toHaveLength(0);
    await h.session.execute({ command: 'stop_run' }, { kind: 'user' });
    await settle();
    await promisesNoMerge(h);
  });

  it('turned on after a run of single starts closed', async () => {
    const h = harness();
    h.setting(false);
    h.session.loadPlan(plans([change, deploy]), 'goal', '/repo');
    await h.session.execute({ command: 'run_task', task: 'c1' }, { kind: 'user' });
    h.pass('c1');
    await vi.waitFor(() => expect(h.status('c1')).toBe('completed'));
    await settle();
    h.setting(true);
    await settle();
    await promisesNoMerge(h);
  });

  it('run_script behind c1 says the user merges it, and nothing merges', async () => {
    const h = harness(true);
    h.setting(false);
    h.session.loadPlan(plans([change]), 'goal', '/repo');
    await h.session.execute({ command: 'run_task', task: 'c1' }, { kind: 'user' });
    h.pass('c1');
    await vi.waitFor(() => expect(h.status('c1')).toBe('completed'));
    await settle();
    h.setting(true);
    const call = h.session.execute({ command: 'run_script', title: 'Push main', commands: [['git', 'push', 'origin', 'main']], dependencies: ['#1'] }, { kind: 'planner-turn' });
    await vi.waitFor(() => expect(h.messages.some((m) => m.type === 'approval_request')).toBe(true));
    const card = h.messages.find((m): m is Extract<SessionMessage, { type: 'approval_request' }> => m.type === 'approval_request')!;
    h.session.resolveApproval(card.id, true);
    const outcome = await call;
    expect(outcome.message).toContain('It starts once the user merges it');
    expect(outcome.message).not.toContain('automatic merging');
    await settle();
    expect(h.merged()).toHaveLength(0);
    expect(h.scripts.spawn).not.toHaveBeenCalled();
  });
});

describe('the setting turned on while the run is not scheduling', () => {
  it('merges for o2\'s gate in a run of single starts', async () => {
    const h = harness();
    h.setting(false);
    await singleStarts(h);
    expect(h.session.mergeGate('o2')).toEqual(['c1']);
    expect(h.merged()).toHaveLength(0);
    h.setting(true);
    await vi.waitFor(() => expect(h.merged()).toHaveLength(1));
  });

  it('merges for a user task\'s gate in a run a usage limit holds', async () => {
    const h = harness();
    h.setting(false);
    const check = createTask({ id: 'u3', order: 3, title: 'Check', type: 'user', dependencies: ['c1'] });
    await heldRun(h, [change, check, long]);
    expect(h.session.mergeGate('u3')).toEqual(['c1']);
    expect(h.merged()).toHaveLength(0);
    h.setting(true);
    await vi.waitFor(() => expect(h.merged()).toHaveLength(1));
  });
});

describe('the setting turned off while a stopped merge is looked at again', () => {
  it('looks no more: the session tells the run, which ends its wait', async () => {
    const h = harness();
    h.setting(true);
    h.iso.mergeResult = { outcome: 'blocked', blocked: [{ repo: '.', reason: 'uncommitted-changes', files: ['a.ts'] }] };
    await singleStarts(h);
    await vi.waitFor(() => expect(h.merged()).toHaveLength(1));
    const { orchestrator } = h.session as unknown as { orchestrator: TaskOrchestrator };
    expect(orchestrator.autoMergeWait).toMatchObject({ byItself: true });

    h.setting(false);

    expect(orchestrator.autoMergeWait).toBeNull();
  });
});
