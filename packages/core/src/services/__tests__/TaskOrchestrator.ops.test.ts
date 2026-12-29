import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TaskOrchestrator, TaskControlError } from '../TaskOrchestrator';
import { createTask, type Task } from '../../models/Task';
import type { IRunner } from '../../interfaces/IRunner';
import type { IsolationHandoff } from '../../interfaces/IWorktreeIsolation';
import { DIRTY_CHECKOUT, fakeConfig, FakeRunnerSession, FakeWorktreeIsolation, flushMicrotasks, removeDir } from '../../testing';
import { fakeNotification } from './sessionTestKit';
import { BufferedTaskOutputSource } from '../BufferedTaskOutputSource';

function setup(isolation = new FakeWorktreeIsolation(), root = '/repo') {
  const sessions: FakeRunnerSession[] = [];
  const spawn = vi.fn(async (opts: Parameters<IRunner['spawn']>[0]) => {
    const session = new FakeRunnerSession(`s${sessions.length + 1}`, opts.taskId);
    sessions.push(session);
    return session;
  });
  const runner: IRunner = { spawn, stop: vi.fn(), stopAll: vi.fn(), activeCount: 0 };
  const notifications = fakeNotification();
  const orchestrator = TaskOrchestrator.compose({
    config: fakeConfig(),
    notifications,
    runner,
    output: new BufferedTaskOutputSource(),
    isolation,
    workspaceRoot: () => root,
  });
  const notices: string[] = [];
  const handoffs: IsolationHandoff[] = [];
  orchestrator.subscribe({
    onIsolationNotice: ({ message }) => notices.push(message),
    onIsolationHandoff: (handoff) => handoffs.push(handoff),
  });
  const spawned = (taskId: string) => spawn.mock.calls.filter(([o]) => o.taskId === taskId).map(([o]) => o);
  const latest = (taskId: string) => sessions.filter((s) => s.taskId === taskId).at(-1)!;
  const pass = (task: Task) => latest(task.id).reportComplete({ status: 'done', summary: '' });
  const status = (taskId: string) => orchestrator.storeInstance.get(taskId)!.status;
  return { orchestrator, isolation, spawn, spawned, latest, pass, status, notifications, notices, handoffs };
}

const change = (id: string, order: number, over: Partial<Task> = {}) =>
  createTask({ id, order, title: `Task ${id}`, prompt: `do ${id}`, ...over });
const ops = (id: string, order: number, over: Partial<Task> = {}) => change(id, order, { ops: true, ...over });

describe('TaskOrchestrator: ops tasks and merge gates (ADR-0020)', () => {
  it('runs an ops task at the workspace root, and an ops-only run never isolates', async () => {
    const env = setup();
    env.orchestrator.loadPlan([ops('o1', 1)]);

    await env.orchestrator.approveReview();

    expect(env.spawned('o1')[0].cwd).toBe('/repo');
    expect(env.isolation.calls.map((c) => c.op)).not.toContain('startRun');
    expect(env.isolation.taskIdsFor('prepare')).toEqual([]);
  });

  it('is not parked by a dirty tree until its first change task', async () => {
    const isolation = new FakeWorktreeIsolation();
    isolation.availability = DIRTY_CHECKOUT;
    const env = setup(isolation);
    const blocked: string[] = [];
    env.orchestrator.subscribe({ onIsolationBlocked: ({ reason }) => blocked.push(reason) });
    const o1 = ops('o1', 1);
    env.orchestrator.loadPlan([o1, change('t2', 2, { dependencies: ['o1'] })]);

    await env.orchestrator.approveReview();
    expect(env.spawned('o1')).toHaveLength(1);
    expect(blocked).toEqual([]);

    env.pass(o1);
    await vi.waitFor(() => expect(blocked).toEqual(['dirty']));
    expect(env.spawned('t2')).toHaveLength(0);

    await env.orchestrator.continueBlockedRun('last-commit');
    await vi.waitFor(() => expect(env.spawned('t2')[0]?.cwd).toBe('/fake-worktrees/run1/2-t2'));
  });

  describe('the merge gate', () => {
    async function gated() {
      const env = setup();
      const t1 = change('t1', 1);
      const o2 = ops('o2', 2, { dependencies: ['t1'] });
      env.orchestrator.loadPlan([t1, o2]);
      await env.orchestrator.approveReview();
      env.pass(t1);
      await vi.waitFor(() => expect(env.status('t1')).toBe('completed'));
      await flushMicrotasks();
      return { ...env, t1, o2 };
    }

    it('holds an ops task until the change it depends on is merged into the user\'s branch, and says so', async () => {
      const env = await gated();

      expect(env.spawned('o2')).toHaveLength(0);
      expect(env.orchestrator.getMergeGate('o2')).toEqual(['t1']);
      expect(env.notices).toContainEqual(expect.stringContaining('Waiting for Merge all: "Task o2"'));
    });

    it('starts the gated task by itself once Merge all merged, and keeps the run going', async () => {
      const env = await gated();

      expect(await env.orchestrator.mergeRun()).toEqual({ outcome: 'merged' });

      await vi.waitFor(() => expect(env.spawned('o2')[0]?.cwd).toBe('/repo'));
      expect(env.orchestrator.getMergeGate('o2')).toEqual([]);
      expect(env.orchestrator.runs.planIsolation).not.toBeNull();
      expect(env.isolation.calls.map((c) => c.op)).not.toContain('discard');
    });

    it('keeps a run waiting at its gate when a failure elsewhere leaves nothing else runnable (ADR-0034)', async () => {
      const env = setup();
      const t1 = change('t1', 1);
      const f = change('f', 3);
      env.orchestrator.loadPlan([t1, ops('o2', 2, { dependencies: ['t1'] }), f, change('d', 4, { dependencies: ['f'] })]);
      const complete = vi.fn();
      env.orchestrator.subscribe({ onExecutionComplete: complete });
      await env.orchestrator.approveReview();

      env.latest('f').reportComplete({ status: 'failed', summary: '', reason: 'broke' });
      env.pass(t1);
      await vi.waitFor(() => expect(env.status('f')).toBe('failed'));
      await vi.waitFor(() => expect(env.status('t1')).toBe('completed'));
      await flushMicrotasks();

      expect(env.orchestrator.getMergeGate('o2')).toEqual(['t1']);
      expect(env.orchestrator.isScheduling).toBe(true);
      expect(complete).not.toHaveBeenCalled();

      expect(await env.orchestrator.mergeRun()).toEqual({ outcome: 'merged' });
      await vi.waitFor(() => expect(env.spawned('o2')).toHaveLength(1));
      expect(env.spawned('d')).toHaveLength(0);
    });

    it('opens on work merged by hand, found on the next tick', async () => {
      const env = await gated();
      env.isolation.mergedByHand.add('t1');

      await env.orchestrator.tick();

      await vi.waitFor(() => expect(env.spawned('o2')).toHaveLength(1));
    });

    it('stays shut when Merge all does not go through', async () => {
      const env = await gated();
      env.isolation.mergeResult = { outcome: 'conflict', repo: '.', files: ['a.ts'] };

      await env.orchestrator.mergeRun();
      await flushMicrotasks();

      expect(env.spawned('o2')).toHaveLength(0);
      expect(env.orchestrator.getMergeGate('o2')).toEqual(['t1']);
    });

    it('holds a user task the same way', async () => {
      const env = setup();
      const t1 = change('t1', 1);
      env.orchestrator.loadPlan([t1, createTask({ id: 'u2', order: 2, title: 'Check it', type: 'user', dependencies: ['t1'] })]);
      await env.orchestrator.approveReview();
      env.pass(t1);
      await vi.waitFor(() => expect(env.status('t1')).toBe('completed'));

      expect(env.orchestrator.getMergeGate('u2')).toEqual(['t1']);
    });

    it('opens a user task\'s gate on work merged by hand, too', async () => {
      const env = setup();
      const t1 = change('t1', 1);
      env.orchestrator.loadPlan([t1, createTask({ id: 'u2', order: 2, title: 'Check it', type: 'user', dependencies: ['t1'] })]);
      await env.orchestrator.approveReview();
      env.pass(t1);
      await vi.waitFor(() => expect(env.status('t1')).toBe('completed'));
      await flushMicrotasks();
      expect(env.orchestrator.getMergeGate('u2')).toEqual(['t1']);

      env.isolation.mergedByHand.add('t1');
      await env.orchestrator.tick();

      expect(env.orchestrator.getMergeGate('u2')).toEqual([]);
      expect(env.orchestrator.runMergeView()).toBeNull();
    });

    it('never holds a change task', async () => {
      const env = setup();
      const t1 = change('t1', 1);
      env.orchestrator.loadPlan([t1, change('t2', 2, { dependencies: ['t1'] })]);
      await env.orchestrator.approveReview();

      env.pass(t1);

      await vi.waitFor(() => expect(env.spawned('t2')).toHaveLength(1));
      expect(env.orchestrator.getMergeGate('t2')).toEqual([]);
    });

    it('lets a force start pass, and keeps the choice on the task', async () => {
      const env = await gated();

      await env.orchestrator.forceStartTask('o2');

      expect(env.spawned('o2')[0].cwd).toBe('/repo');
      expect(env.orchestrator.storeInstance.get('o2')!.forcedPastGate).toEqual(['"Task t1"']);
      expect(env.notices).toContainEqual(expect.stringContaining('force-started before the work of "Task t1" was merged'));
    });

    it('stops a force start queued behind its dependencies at the gate their landing raised, which nobody confirmed', async () => {
      const env = setup();
      const t1 = change('t1', 1);
      env.orchestrator.loadPlan([t1, ops('o2', 2, { dependencies: ['t1'] })]);
      await env.orchestrator.forceStartTask('t1');
      // No gate yet, so no surface asked: the start is queued behind t1.
      expect(env.orchestrator.getMergeGate('o2')).toEqual([]);
      expect(await env.orchestrator.forceStartTask('o2')).toMatch(/starts once task "Task t1" finishes/);

      env.pass(t1);
      await vi.waitFor(() => expect(env.status('t1')).toBe('completed'));
      await flushMicrotasks();

      expect(env.spawned('o2')).toHaveLength(0);
      expect(env.orchestrator.storeInstance.get('o2')!.forcedPastGate).toBeUndefined();
      expect(env.notices).toContainEqual('Task "Task o2" waits for Merge all: the work of "Task t1" is not merged into your branch yet. Merge all to start it, or force start it again to start it without that work.');

      expect(await env.orchestrator.mergeRun()).toEqual({ outcome: 'merged' });
      await vi.waitFor(() => expect(env.spawned('o2')[0]?.cwd).toBe('/repo'));
      expect(env.orchestrator.storeInstance.get('o2')!.forcedPastGate).toBeUndefined();
    });

    it('keeps a single-task run past the gate on the task, as a force start', async () => {
      const env = await gated();

      await env.orchestrator.forceStartTask('o2');

      expect(env.spawned('o2')[0].cwd).toBe('/repo');
      expect(env.orchestrator.storeInstance.get('o2')!.forcedPastGate).toEqual(['"Task t1"']);
    });

    it('forgets the force start once the task is retried', async () => {
      const env = await gated();
      await env.orchestrator.forceStartTask('o2');
      env.latest('o2').emitExit(1);
      await vi.waitFor(() => expect(env.status('o2')).toBe('failed'));

      await env.orchestrator.retryTask('o2');

      expect(env.orchestrator.storeInstance.get('o2')!.forcedPastGate).toBeUndefined();
    });

    it('reports the run paused at its gates, and what Merge all would merge', async () => {
      const env = await gated();

      expect(env.orchestrator.runMergeView()).toMatchObject({ waitingAtGate: true, paused: true, landed: [{ taskId: 't1' }] });
    });

    it('reports a gate without pausing while another change task runs', async () => {
      const env = setup();
      const t1 = change('t1', 1);
      env.orchestrator.loadPlan([t1, change('t2', 2, { dependencies: ['t1'] }), ops('o3', 3, { dependencies: ['t1'] })]);
      await env.orchestrator.approveReview();
      env.pass(t1);
      await vi.waitFor(() => expect(env.spawned('t2')).toHaveLength(1));

      expect(env.orchestrator.runMergeView()).toMatchObject({ waitingAtGate: true, paused: false, landed: [{ taskId: 't1' }] });
    });

    it('hands over only what was not merged at a gate, and clears a run merged whole', async () => {
      const env = await gated();
      await env.orchestrator.mergeRun();
      await vi.waitFor(() => expect(env.spawned('o2')).toHaveLength(1));

      env.pass(env.o2);
      await vi.waitFor(() => expect(env.status('o2')).toBe('completed'));
      await flushMicrotasks();

      expect(env.handoffs).toEqual([]);
      expect(env.orchestrator.runs.planIsolation).toBeNull();
      expect(env.notices).toContainEqual(expect.stringContaining('merged into your branch already'));
    });
  });

  describe('Merge all waits for ops tasks, unless the user says yes (ADR-0020)', () => {
    it('refuses Merge all while an ops task runs', async () => {
      const env = setup();
      const t1 = change('t1', 1);
      env.orchestrator.loadPlan([t1, ops('o2', 2)]);
      await env.orchestrator.approveReview();
      env.pass(t1);
      await vi.waitFor(() => expect(env.status('t1')).toBe('completed'));

      await expect(env.orchestrator.mergeRun()).rejects.toThrow(TaskControlError);
      expect(env.isolation.calls.map((c) => c.op)).not.toContain('mergeIntoCheckedOut');
    });

    it('merges beside a running ops task once the user has said yes to it, leaving the task running', async () => {
      const env = setup();
      const t1 = change('t1', 1);
      env.orchestrator.loadPlan([t1, ops('o2', 2)]);
      await env.orchestrator.approveReview();
      env.pass(t1);
      await vi.waitFor(() => expect(env.status('t1')).toBe('completed'));
      await vi.waitFor(() => expect(env.status('o2')).toBe('in_progress'));

      expect(env.orchestrator.opsInCheckout.map((t) => t.id)).toEqual(['o2']);
      await expect(env.orchestrator.mergeRun({ besideOps: true })).resolves.toMatchObject({ outcome: 'merged' });
      expect(env.isolation.calls.map((c) => c.op)).toContain('mergeIntoCheckedOut');
      expect(env.status('o2')).toBe('in_progress');
    });

    it('refuses to start an ops task by hand while a merge is under way', async () => {
      const env = setup();
      const t1 = change('t1', 1);
      env.orchestrator.loadPlan([t1, ops('o2', 2, { dependencies: ['t1'] })]);
      await env.orchestrator.approveReview();
      env.pass(t1);
      await vi.waitFor(() => expect(env.status('t1')).toBe('completed'));
      let refused: unknown = null;
      env.isolation.mergeIntoCheckedOut = async () => {
        refused = await env.orchestrator.forceStartTask('o2').then(() => null, (err: unknown) => err);
        return { outcome: 'merged' };
      };

      await env.orchestrator.mergeRun();

      expect(refused).toBeInstanceOf(TaskControlError);
    });

    /** t1's change landed and ops task o2 has ended, holding a saved session: a Merge all may run, and o2 could be started again in it. */
    async function endedBesideMerge(end: (env: ReturnType<typeof setup>) => void, settled: (task: Task) => boolean) {
      const env = setup();
      const t1 = change('t1', 1);
      env.orchestrator.loadPlan([t1, ops('o2', 2)]);
      await env.orchestrator.approveReview();
      await vi.waitFor(() => expect(env.spawned('o2')).toHaveLength(1));
      end(env);
      await vi.waitFor(() => expect(settled(env.orchestrator.storeInstance.get('o2')!)).toBe(true));
      env.pass(t1);
      await vi.waitFor(() => expect(env.status('t1')).toBe('completed'));
      return env;
    }

    it.each([
      ['continued', (env: ReturnType<typeof setup>) => env.orchestrator.continueTask('o2', 'one more thing')],
      ['force-started', (env: ReturnType<typeof setup>) => env.orchestrator.forceStartTask('o2')],
    ])('refuses an ops task %s while a merge is under way', async (_how, start) => {
      const env = await endedBesideMerge((e) => e.latest('o2').emitExit(1), (t) => t.status === 'failed');
      let refused: unknown = null;
      env.isolation.mergeIntoCheckedOut = async () => {
        refused = await start(env).then(() => null, (err: unknown) => err);
        return { outcome: 'merged' };
      };

      await env.orchestrator.mergeRun();

      expect(refused).toBeInstanceOf(TaskControlError);
      expect((refused as Error).message).toBe('A Merge all is under way: ops task "Task o2" can start once it has finished.');
      expect(env.spawned('o2')).toHaveLength(1);
    });

    it('refuses to resume an ops task paused on a usage limit while a merge is under way', async () => {
      const env = await endedBesideMerge((e) => {
        e.latest('o2').emitEvent({ type: 'error', message: "You've hit your session limit." });
        e.latest('o2').emitOutput("You've hit your session limit.\n");
        e.latest('o2').emitTurnEnd('failed');
      }, (t) => t.awaitingReason === 'usage-limit');
      let refused: unknown = null;
      env.isolation.mergeIntoCheckedOut = async () => {
        refused = await env.orchestrator.resumeNow('o2').then(() => null, (err: unknown) => err);
        return { outcome: 'merged' };
      };

      await env.orchestrator.mergeRun();

      expect((refused as Error | null)?.message).toBe('A Merge all is under way: ops task "Task o2" can start once it has finished.');
      expect(env.spawned('o2')).toHaveLength(1);
      expect(env.orchestrator.storeInstance.get('o2')!.awaitingReason).toBe('usage-limit');
    });

    it('starts no ops task while a merge is under way', async () => {
      const env = setup();
      const t1 = change('t1', 1);
      env.orchestrator.loadPlan([t1, ops('o2', 2, { dependencies: ['t1'] })]);
      await env.orchestrator.approveReview();
      env.pass(t1);
      await vi.waitFor(() => expect(env.status('t1')).toBe('completed'));
      let spawnedDuringMerge = -1;
      env.isolation.mergeIntoCheckedOut = async (run) => {
        for (const record of Object.values(run.tasks)) env.isolation.mergedByHand.add(record.taskId);
        await env.orchestrator.tick();
        spawnedDuringMerge = env.spawned('o2').length;
        return { outcome: 'merged' };
      };

      await env.orchestrator.mergeRun();

      expect(spawnedDuringMerge).toBe(0);
      await vi.waitFor(() => expect(env.spawned('o2')).toHaveLength(1));
    });
  });

  describe('the tree check', () => {
    it('makes an ops task that changed tracked files wait on the user, naming them', async () => {
      const env = setup();
      const t1 = change('t1', 1);
      const o2 = ops('o2', 2);
      env.orchestrator.loadPlan([t1, o2]);
      await env.orchestrator.approveReview();
      env.isolation.changedFiles = ['package.json'];

      env.pass(o2);

      await vi.waitFor(() => expect(env.status('o2')).toBe('awaiting_user'));
      expect(env.orchestrator.storeInstance.get('o2')!.awaitingReason).toBe('files-changed');
      expect(env.notices).toContainEqual(expect.stringContaining('changed tracked files in your checkout: package.json'));

      await env.orchestrator.markTaskComplete('o2');
      expect(env.status('o2')).toBe('completed');
    });

    it('does not run in a run that shares the workspace root', async () => {
      const isolation = new FakeWorktreeIsolation();
      isolation.availability = { active: false, reason: 'not-git' };
      const env = setup(isolation);
      const o1 = ops('o1', 1);
      env.orchestrator.loadPlan([o1]);
      await env.orchestrator.approveReview();
      isolation.changedFiles = ['a.ts'];

      env.pass(o1);

      await vi.waitFor(() => expect(env.status('o1')).toBe('completed'));
      expect(isolation.calls.map((c) => c.op)).not.toContain('snapshotTree');
    });
  });

  it('tells a retried ops task what its last attempt did', async () => {
    const env = setup();
    env.orchestrator.loadPlan([ops('o1', 1)]);
    await env.orchestrator.approveReview();
    env.latest('o1').emitOutput('created resource group rg-dev\n');
    env.latest('o1').emitExit(1);
    await vi.waitFor(() => expect(env.status('o1')).toBe('failed'));

    await env.orchestrator.retryTask('o1');

    await vi.waitFor(() => expect(env.spawned('o1')).toHaveLength(2));
    expect(env.spawned('o1')[0].prompt).not.toContain('Previous attempt');
    expect(env.spawned('o1')[1].prompt).toContain('## Previous attempt');
    expect(env.spawned('o1')[1].prompt).toContain('created resource group rg-dev');
  });
});

describe('TaskOrchestrator: the shared install as attempts end (ADR-0013)', () => {
  const dirs: string[] = [];
  afterEach(async () => { while (dirs.length) await removeDir(dirs.pop()!); });
  /** The user's checkout, a git repository with `a` installed. */
  function checkout(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-orch-install-')));
    dirs.push(root);
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', devDependencies: { a: '^1' } }));
    writeFileSync(join(root, 'package-lock.json'), '{}');
    mkdirSync(join(root, 'node_modules', 'a'), { recursive: true });
    writeFileSync(join(root, 'node_modules', 'a', 'package.json'), '{"name":"a"}');
    return root;
  }
  // What a stopped `npm ci` leaves: the folders, none of their files.
  const hollow = (root: string) => rmSync(join(root, 'node_modules', 'a', 'package.json'));
  const installNotices = (env: ReturnType<typeof setup>) => env.notices.filter((n) => n.includes('node_modules'));

  it('warns once when a change task\'s attempt ends with the install it started over no longer whole', async () => {
    const root = checkout();
    const env = setup(new FakeWorktreeIsolation(), root);
    const t1 = change('t1', 1);
    const t2 = change('t2', 2, { dependencies: ['t1'] });
    env.orchestrator.loadPlan([t1, t2]);
    await env.orchestrator.approveReview();
    await vi.waitFor(() => expect(env.spawned('t1')).toHaveLength(1));
    expect(installNotices(env)).toEqual([]);

    hollow(root);
    env.pass(t1);
    await vi.waitFor(() => expect(env.spawned('t2')).toHaveLength(1));
    env.pass(t2);
    await vi.waitFor(() => expect(env.status('t2')).toBe('completed'));

    expect(installNotices(env)).toEqual([expect.stringMatching(/became incomplete during this run \(1 of 1 declared packages missing: a\)\. Tasks running since it was last whole: #1 \([a-z-]+\)\./)]);
  });

  it('warns after an ops task in the user\'s checkout leaves the install hollow, though no run decided anything', async () => {
    const root = checkout();
    const env = setup(new FakeWorktreeIsolation(), root);
    const o1 = ops('o1', 1);
    env.orchestrator.loadPlan([o1]);
    await env.orchestrator.approveReview();
    expect(env.spawned('o1')[0].prompt).toContain('This is the user\'s own checkout. Its installed dependencies (`node_modules`)');

    hollow(root);
    env.pass(o1);
    await vi.waitFor(() => expect(env.status('o1')).toBe('completed'));

    expect(installNotices(env)).toEqual([expect.stringContaining(`\`${join(root, 'node_modules')}\` is incomplete: 1 of 1 declared packages are missing (a).`)]);
  });
});
