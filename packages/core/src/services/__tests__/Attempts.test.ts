import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTask, type Task } from '../../models/Task';
import { PlanStore } from '../PlanStore';
import { AttemptEnder } from '../attemptEnd';
import { BufferedTaskOutputSource } from '../BufferedTaskOutputSource';
import { SkillsService } from '../SkillsService';
import { Attempts, type AttemptEnded, type AttemptsDeps, type AttemptsHost } from '../Attempts';
import { TaskControlError } from '../TaskControlError';
import { AgentRefusedStart, McpAttachError, McpAttachTimeout, RunnerStartupExit, SessionNotResumable } from '../harness/ordewellBinding';
import { TaskSkillsError } from '../taskSkills';
import type { LandingOutcome } from '../Landing';
import type { IsolationRunController } from '../IsolationRunController';
import { LocalWorktreeLease } from '../LocalWorktreeLease';
import { SlotPool } from '../SlotPool';
import type { LeaseRequest } from '../executionLease';
import type { IRunner, IRunnerSession } from '../../interfaces/IRunner';
import type { RunnerSpawnOptions } from '../AbstractRunner';
import { FakeRunnerSession } from '../../testing';
import { fakeNotification } from './sessionTestKit';
import { RunnerRegistry } from '../../plugins/RunnerRegistry';
import { recordedRunnerAuth, resetRunnerAuth } from '../runnerAuth';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { homeEnv, setEnv } from '../../testEnv';
import { addRunnerAccount } from '../RunnerAccounts';
import { globalEnvFile, loadEnvFileInto, writeEnvFileVars } from '../../utils/globalEnvFile';
import { forgetOrdewellEnv } from '../../utils/ordewellEnv';

const LIMIT = "You've hit your session limit · resets 8:10pm (UTC)";
const admitted = { current: () => true };

type Spawn = (opts: RunnerSpawnOptions) => Promise<IRunnerSession>;

/**
 * Attempts on their own: a real plan store and output buffer, a runner that
 * hands out {@link FakeRunnerSession}s, and a host that records every ending
 * it is told of instead of scheduling anything.
 */
function setup(opts: { tasks?: Task[]; runners?: string[]; spawn?: Spawn; repairs?: string[]; landPassed?: () => Promise<LandingOutcome>; settle?: (ended: AttemptEnded) => Promise<void>; workspaceEnv?: AttemptsDeps['workspaceEnv']; registry?: RunnerRegistry } = {}) {
  const store = new PlanStore();
  store.load(opts.tasks ?? [createTask({ id: 't1', order: 1, title: 'One', prompt: 'Do it' })], opts.runners ?? ['claude-code']);
  const sessions: FakeRunnerSession[] = [];
  const spawn: Spawn = opts.spawn ?? (async (o) => {
    const session = new FakeRunnerSession(`s${sessions.length + 1}`, o.taskId, `native-${o.taskId}`);
    sessions.push(session);
    return session;
  });
  const runner = { spawn: vi.fn(spawn), stop: vi.fn(async () => undefined), stopAll: vi.fn(), activeCount: 0 } satisfies IRunner;
  const ended: AttemptEnded[] = [];
  const events: string[] = [];
  const told: string[] = [];
  const settle = opts.settle ?? (async () => undefined);
  // An attempt its ender left is left as the scheduler's one way leaves it, on this store.
  const ender = new AttemptEnder({ store, endRun: () => undefined, hold: () => undefined, letGo: async () => undefined });
  const host: AttemptsHost = {
    settle: async (outcome) => {
      ended.push(outcome);
      await settle(outcome);
    },
    ended: (taskId, ending, attempt) => void ender.end(taskId, ending, attempt).released,
    completing: () => false,
    retried: () => false,
    previousRound: () => undefined,
    emit: (event, ..._args) => { events.push(event); },
    tell: (_level, message) => { told.push(message); },
    unawaited: (work) => { void work.catch(() => undefined); },
  };
  const repairs = new Set(opts.repairs ?? []);
  const runs: AttemptsDeps['runs'] & Pick<IsolationRunController, 'attemptCwd' | 'assertDecision' | 'workspaceCwd' | 'release' | 'repoRoots' | 'branchesOf' | 'recordedTasks'> = {
    assertDecision: () => undefined,
    attemptCwd: async () => ({ cwd: '/repo/.ordewell/worktrees/t1', worktree: true }),
    workspaceCwd: async () => ({ cwd: '/repo', worktree: false }),
    snapshotWorkspace: async () => null,
    filesChangedSince: async () => [],
    revertSince: async () => null,
    release: vi.fn(async () => undefined),
    openWorktreesOf: () => [],
    declaredWorktreesOf: () => undefined,
    undeclaredWritesOf: () => undefined,
    snapshotsOf: () => [],
    taskRepos: () => [],
    workspaceOf: () => undefined,
    repoRoots: [],
    branchesOf: () => ({}),
    recordedTasks: () => [],
    skillLayout: () => ({ repos: [], worktrees: false }),
    inRepoGroup: false,
    inChildPlan: false,
    userCheckout: undefined,
    epoch: 1,
    stillToLetGo: async () => undefined,
    watchGitConfig: () => undefined, noteConfigCall: () => undefined, settleGitConfig: () => null, landedConfigOf: () => [],
  };
  const landing: AttemptsDeps['landing'] = {
    nextRepair: (taskId) => (repairs.has(taskId) ? { n: 1, limit: 2 } : null),
    landPassed: vi.fn(opts.landPassed ?? (async (): Promise<LandingOutcome> => ({ kind: 'nothing-to-land', messages: [] }))),
    settleRepair: vi.fn(async (): Promise<LandingOutcome> => ({ kind: 'landed', messages: [] })),
    repairPrompt: () => 'Repair the conflict.',
    takeInMessage: (task) => `Merge: ${task.title} (take in landed work)`,
  };
  const notifications = fakeNotification();
  const leases = new LocalWorktreeLease({ pool: new SlotPool(() => Infinity), node: { tick: async () => undefined, openTurn: () => undefined, asked: () => false, limitFound: () => undefined }, runs, workspaceRoot: () => '/repo' });
  const leaseOf = (role: LeaseRequest['role'] = 'task') => {
    const reserved = leases.reserve({ node: { sessionId: 's' }, role });
    if ('refused' in reserved) throw new Error(reserved.refused);
    return reserved.lease;
  };
  const attempts = new Attempts({
    notifications,
    runner,
    scriptRunner: runner,
    childPlanRunner: runner,
    autonomous: () => false,
    rootAutonomous: () => false,
    store,
    output: new BufferedTaskOutputSource(),
    runs,
    leases,
    landing,
    registry: opts.registry ?? null,
    workspaceRoot: () => '/repo',
    workspaceEnv: opts.workspaceEnv ?? (async () => ({ env: {}, blockedEnvrc: null, refused: [], trackedEnvFile: null })),
    skillsAt: (roots) => new SkillsService(roots),
    previousAttemptFromLog: () => null,
    previousHandoffFromLog: () => undefined,
    lastLoggedAttempt: () => 0,
    recordHandoff: vi.fn(),
    taskLog: { attempts: () => [], events: () => [] },
    host,
  });
  const start = (taskId = 't1', claim: Partial<Parameters<Attempts['start']>[1]> = {}) => attempts.start(store.get(taskId)!, { admission: admitted, lease: leaseOf(), isolationDecision: { epoch: 1, mode: 'isolated' }, ...claim });
  return { attempts, store, runner, runs, landing, sessions, ended, events, told, notifications, leaseOf, start, task: (id = 't1') => store.get(id)! };
}

describe('Attempts: a claim', () => {
  it('marks a task attempted before it is in progress, so a chat known to exist needs no output or usage yet', async () => {
    const env = setup();
    const spawned = env.start();
    expect(env.task().attempted).toBe(true);
    expect(env.task().attemptUsage?.length).toBe(1);
    await spawned;
  });

  it('marks a script task attempted though its ledger counts nothing', async () => {
    const env = setup({ tasks: [createTask({ id: 't1', order: 1, title: 'One', type: 'script', script: 'echo hi' })] });
    await env.start();
    expect(env.task().attempted).toBe(true);
    expect(env.task().attemptUsage).toBeUndefined();
  });

  it('is live, numbered past every attempt the task has run and in progress before its spawn settles', async () => {
    const env = setup({ tasks: [createTask({ id: 't1', order: 1, title: 'One', prompt: 'Do it', attemptUsage: [{ attempt: 2, runner: 'claude-code', startedAt: '2026-10-01T00:00:00Z', wallTimeMs: 0, totals: {}, byModel: [] }] })] });

    const spawned = env.start();

    expect(env.attempts.has('t1')).toBe(true);
    expect(env.attempts.liveAttempt('t1')).toMatchObject({ attempt: 3, phase: 'starting', sessionId: null, runner: 'claude-code' });
    expect(env.task().status).toBe('in_progress');
    await spawned;
    expect(env.attempts.liveAttempt('t1')).toMatchObject({ phase: 'running', sessionId: 's1', cwd: '/repo/.ordewell/worktrees/t1' });
    expect(env.runner.spawn).toHaveBeenCalledWith(expect.objectContaining({ taskId: 't1', attempt: 3, cwd: '/repo/.ordewell/worktrees/t1' }));
    expect(env.notifications.info).toHaveBeenCalledWith('Task "One" started (Claude Code)');
  });
});

describe('Attempts: the shared install a first message guards (ADR-0013)', () => {
  const guardOf = (env: ReturnType<typeof setup>) => env.runner.spawn.mock.calls.at(-1)?.[0].promptParts?.find((p) => p.kind === 'installs')?.text;

  it('tells an attempt in a worktree which install entries are links into whose checkout, each repo\'s', async () => {
    const env = setup();
    env.runs.taskRepos = () => [
      { path: 'api', root: '/work/api', baseRef: 'b', worktree: '/wt/api', branch: 'x', integrationBranch: 'i', linked: ['node_modules', 'packages/core/node_modules', '.claude', '.env'] },
      { path: 'web', root: '/work/web', baseRef: 'b', worktree: '/wt/web', branch: 'x', integrationBranch: 'i', linked: ['vendor'] },
      { path: 'docs', root: '/work/docs', baseRef: 'b', worktree: '/wt/docs', branch: 'x', integrationBranch: 'i', linked: ['.envrc'] },
    ];

    await env.start();

    expect(guardOf(env)).toContain('links into the user\'s own install in `/work/api` and `/work/web`, which every task shares: `api/node_modules`, `api/packages/core/node_modules` and `web/vendor`.');
    // The task's folder holds a worktree per repo: an install there has no repo to make.
    expect(guardOf(env)).toContain('then run it from the folder of the repository it is for (`cd api && <install command>`, `cd web && <install command>`), never from this folder, which holds one worktree per repository.');
    expect(guardOf(env)).not.toContain('this worktree\'s root');
  });

  it('starts an attempt whose packages are links into a pnpm install with pnpm\'s own install before a script off, unless the workspace says otherwise (#756)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ordewell-pnpm-'));
    const linking = (linked: string[], workspaceEnv?: Record<string, string>) => {
      const env = setup(workspaceEnv ? { workspaceEnv: async () => ({ env: workspaceEnv, blockedEnvrc: null, refused: [], trackedEnvFile: null }) } : {});
      env.runs.taskRepos = () => [{ path: '.', root, baseRef: 'b', worktree: '/wt', branch: 'x', integrationBranch: 'i', linked }];
      return env;
    };
    const given = async (env: ReturnType<typeof setup>) => { await env.start(); return env.runner.spawn.mock.calls.at(-1)?.[0].env; };

    expect(await given(linking(['node_modules']))).toEqual({});
    writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    expect(await given(linking(['node_modules']))).toEqual({ pnpm_config_verify_deps_before_run: 'false' });
    expect(await given(linking(['.env']))).toEqual({});
    expect(await given(linking(['node_modules'], { pnpm_config_verify_deps_before_run: 'error' }))).toEqual({ pnpm_config_verify_deps_before_run: 'error' });
  });

  it('tells an attempt which repositories its workspace holds as snapshots, in its first message and its standing rules (ADR-0014)', async () => {
    const env = setup();
    env.runs.snapshotsOf = () => ['web'];

    await env.start();

    const spawned = env.runner.spawn.mock.calls.at(-1)?.[0];
    expect(spawned?.promptParts?.find((p) => p.kind === 'snapshots')?.text).toMatch(/^`web`: read-only here/);
    expect(spawned?.standing?.rules).toContain('`web`: read-only here');
  });

  it('starts the attempt without the guard when what it reads cannot be read', async () => {
    const env = setup({ tasks: [createTask({ id: 't1', order: 1, title: 'Push', prompt: 'Push it', ops: true })] });
    env.runs.skillLayout = () => { throw new TypeError('no workspace repos'); };

    await env.start('t1', { isolationDecision: null });

    expect(env.runner.spawn).toHaveBeenCalledOnce();
    expect(guardOf(env)).toBeUndefined();
  });

  it('tells an ops attempt what its checkout has installed, and says nothing where it has none', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ordewell-installs-'));
    mkdirSync(join(root, 'node_modules'));
    mkdirSync(join(root, 'api', '.venv'), { recursive: true });
    mkdirSync(join(root, 'web'));
    const ops = [createTask({ id: 't1', order: 1, title: 'Push', prompt: 'Push it', ops: true })];
    const env = setup({ tasks: ops });
    env.runs.workspaceCwd = async () => ({ cwd: root, worktree: false });
    env.runs.skillLayout = () => ({ repos: ['.', 'api', 'web'], worktrees: false });

    await env.start('t1', { isolationDecision: null });

    expect(guardOf(env)).toContain('Its installed dependencies (`node_modules` and `api/.venv`) are the user\'s install');
    const bare = setup({ tasks: ops });
    bare.runs.workspaceCwd = async () => ({ cwd: join(root, 'web'), worktree: false });
    bare.runs.skillLayout = () => ({ repos: ['.'], worktrees: false });
    await bare.start('t1', { isolationDecision: null });
    expect(guardOf(bare)).toBeUndefined();
  });

  it('in a child plan, names the user\'s checkout, never the delegated task\'s worktree its tree works in', async () => {
    const env = setup();
    Object.assign(env.runs, { inChildPlan: true, userCheckout: '/work' });
    env.runs.taskRepos = () => [{ path: '.', root: '/work/.ordewell/worktrees/run/t9', baseRef: 'b', worktree: '/wt/child/t1', branch: 'x', integrationBranch: 'i', linked: ['node_modules'] }];

    await env.start();

    // The checkout is named as the host writes its paths: `\work` on Windows.
    expect(guardOf(env)).toContain(`links into the user's own install in \`${join('/work')}\`, which every task shares: \`node_modules\`.`);
    expect(guardOf(env)).not.toContain('worktrees/run/t9');
  });

  it('tells a child plan\'s ops task its folder\'s installs are links into the user\'s, to remove before installing', async () => {
    const delegated = mkdtempSync(join(tmpdir(), 'ordewell-delegated-'));
    // As its worktree was made: node_modules mirrored entry by entry, .venv linked whole.
    mkdirSync(join(delegated, 'node_modules'));
    symlinkSync('/work/node_modules/a', join(delegated, 'node_modules', 'a'), 'dir');
    symlinkSync('/work/.venv', join(delegated, '.venv'), 'dir');
    const env = setup({ tasks: [createTask({ id: 't1', order: 1, title: 'Push', prompt: 'Push it', ops: true })] });
    Object.assign(env.runs, { inChildPlan: true, userCheckout: '/work' });
    env.runs.workspaceCwd = async () => ({ cwd: delegated, worktree: false });
    env.runs.skillLayout = () => ({ repos: ['.'], worktrees: false });

    await env.start('t1', { isolationDecision: null });

    expect(guardOf(env)).not.toContain('This is the user\'s own checkout');
    expect(guardOf(env)).toContain(`links into the user's own install in \`${join('/work')}\`, which every task shares: \`node_modules\` and \`.venv\`.`);
    expect(guardOf(env)).toContain('remove the links first: `rm -rf node_modules`, `rm .venv`, then run it from this worktree\'s root.');
  });

  it('in a worktree, names every install entry Ordewell\'s record says it linked, whatever the folder now holds', async () => {
    const worktree = mkdtempSync(join(tmpdir(), 'ordewell-linked-'));
    mkdirSync(join(worktree, 'packages', 'a', 'node_modules', 'react'), { recursive: true });
    const env = setup();
    env.runs.taskRepos = () => [{ path: '.', root: '/work', baseRef: 'b', worktree, branch: 'x', integrationBranch: 'i', linked: ['node_modules', 'packages/a/node_modules'] }];

    await env.start();

    expect(guardOf(env)).toContain('which every task shares: `node_modules` and `packages/a/node_modules`.');
  });
});

describe('Attempts: a verdict is reported, never applied', () => {
  it('reports a done call as passed, the verdict and handoff on the task and its runner stopped', async () => {
    const env = setup();
    await env.start();

    env.sessions[0].reportComplete({ status: 'done', summary: 'Did it.' });

    await vi.waitFor(() => expect(env.ended).toHaveLength(1));
    expect(env.ended[0]).toMatchObject({ kind: 'passed', task: { id: 't1' }, attempt: { taskId: 't1', worktree: true }, landing: { kind: 'nothing-to-land' } });
    expect(env.attempts.has('t1')).toBe(false);
    expect(env.task().verdict?.outcome).toBe('pass');
    expect(env.task().handoff?.summary).toBe('Did it.');
    expect(env.task().runnerSessionId).toBe('native-t1');
    expect(env.runner.stop).toHaveBeenCalledWith('s1');
    // Marking the task is the scheduler's, which this host is not.
    expect(env.task().status).toBe('in_progress');
  });

  it('reports a blocked call as failed, with the runner\'s reason', async () => {
    const env = setup();
    await env.start();

    env.sessions[0].reportComplete({ status: 'blocked', summary: '', reason: 'no access to the registry' });

    await vi.waitFor(() => expect(env.ended).toHaveLength(1));
    expect(env.ended[0]).toMatchObject({ kind: 'failed', unresumed: null, verdict: { outcome: 'fail', reason: 'The runner reported the task blocked: no access to the registry' } });
    expect(env.landing.landPassed).not.toHaveBeenCalled();
  });

  it('reports a runner that exits mid-turn on its usage limit as a pause, with no verdict', async () => {
    const env = setup();
    await env.start();

    env.sessions[0].emitOutput(`Working…\n${LIMIT}\n`);
    env.sessions[0].emitExit(1);

    await vi.waitFor(() => expect(env.ended).toHaveLength(1));
    expect(env.ended[0]).toMatchObject({ kind: 'usage-limited', taskId: 't1', attempt: { runner: 'claude-code' } });
    expect(env.task().verdict).toBeUndefined();
  });

  it('reports a conflict repair as repaired, keeping the verdict the task\'s own work earned', async () => {
    const env = setup({ repairs: ['t1'] });
    await env.start();
    expect(env.attempts.liveAttempt('t1')?.cwd).toBe('/repo/.ordewell/worktrees/t1');

    env.sessions[0].reportComplete({ status: 'done', summary: 'Resolved it.' });

    await vi.waitFor(() => expect(env.ended).toHaveLength(1));
    expect(env.ended[0]).toMatchObject({ kind: 'repaired', landing: { kind: 'landed' }, attempt: { kind: { kind: 'repair' } } });
    expect(env.task().verdict).toBeUndefined();
  });

  it('keeps a report\'s receipt through its landing, with no verdict on the task until the attempt ends', async () => {
    let land!: (outcome: LandingOutcome) => void;
    const env = setup({ landPassed: () => new Promise((resolve) => { land = resolve; }) });
    await env.start();

    env.sessions[0].emitEvent({ type: 'completion_received', status: 'done' });
    expect(env.attempts.liveAttempt('t1')?.facts.completionReceived).toBe('done');
    env.sessions[0].reportComplete({ status: 'done', summary: 'Did it.' });
    await vi.waitFor(() => expect(env.landing.landPassed).toHaveBeenCalled());

    expect(env.attempts.liveAttempt('t1')?.facts.completionReceived).toBe('done');
    expect(env.task().verdict).toBeUndefined();
    expect(env.ended).toEqual([]);

    land({ kind: 'nothing-to-land', messages: [] });
    await vi.waitFor(() => expect(env.ended).toHaveLength(1));
    expect(env.attempts.liveAttempt('t1')).toBeUndefined();
  });

  it('shows only the current attempt\'s receipt, whatever an earlier runner still says', async () => {
    const env = setup();
    await env.start();
    env.attempts.end('t1', 'retried');
    await env.start();
    const [earlier, current] = env.sessions;

    earlier.emitEvent({ type: 'completion_received', status: 'done' });
    expect(env.attempts.liveAttempt('t1')?.facts.completionReceived).toBeNull();

    current.emitEvent({ type: 'completion_received', status: 'failed' });
    earlier.emitEvent({ type: 'turn_start', text: 'late' });
    expect(env.attempts.liveAttempt('t1')?.facts.completionReceived).toBe('failed');
  });

  it('drops a verdict that arrives once its attempt has ended', async () => {
    const env = setup();
    await env.start();
    env.attempts.end('t1', 'cancelled');

    env.sessions[0].reportComplete({ status: 'done', summary: 'Too late.' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(env.ended).toEqual([]);
    expect(env.task().verdict).toBeUndefined();
  });

  it('ends an attempt whose landing threw and reports it unsettled', async () => {
    const env = setup({ landPassed: async () => { throw new Error('the merge queue broke'); } });
    await env.start();

    env.sessions[0].reportComplete({ status: 'done', summary: 'Did it.' });

    await vi.waitFor(() => expect(env.ended).toHaveLength(1));
    expect(env.ended[0]).toMatchObject({ kind: 'unsettled', taskId: 't1', attempt: { taskId: 't1' }, reason: 'the merge queue broke' });
    expect(env.attempts.has('t1')).toBe(false);
  });

  it('reports what follows a verdict throwing as unsettled, with nothing left to end', async () => {
    const env = setup({ settle: async (ended) => { if (ended.kind === 'passed') throw new Error('the tick broke'); } });
    await env.start();

    env.sessions[0].reportComplete({ status: 'done', summary: 'Did it.' });

    await vi.waitFor(() => expect(env.ended.map((e) => e.kind)).toEqual(['passed', 'unsettled']));
    expect(env.ended[1]).toMatchObject({ attempt: null, reason: 'the tick broke' });
  });
});

describe('Attempts: a runner that is not signed in', () => {
  const CURSOR = 'Cursor is not signed in. Sign in with /login cursor-agent, or run cursor-agent login.';
  const CLAUDE = 'Claude Code is not signed in. Sign in with /login claude-code, or run claude auth login.';
  const cursorTask = () => [createTask({ id: 't1', order: 1, title: 'One', prompt: 'Do it', assignedRunner: 'cursor-agent' })];

  it('holds a start the agent refused with the way to sign in, and flags the agent signed out', async () => {
    resetRunnerAuth();
    const env = setup({ tasks: cursorTask(), runners: ['cursor-agent'], spawn: async () => { throw new Error(CURSOR); } });

    await env.start();

    expect(env.ended[0]).toMatchObject({
      kind: 'spawn-failed',
      failure: { leaves: 'held', hold: `${CURSOR} Then start it again.`, notice: { level: 'error', text: `Failed to start task "One": ${CURSOR}` } },
    });
    expect(recordedRunnerAuth('cursor-agent', '/repo')?.state).toBe('signed-out');
  });

  it('puts the way to sign in before a startup exit that only said "not logged in"', async () => {
    resetRunnerAuth();
    const env = setup({ spawn: async () => { throw new RunnerStartupExit('Not logged in · Please run /login'); } });

    await env.start();

    expect(env.ended[0]).toMatchObject({
      kind: 'spawn-failed',
      failure: { leaves: 'failed', summary: { reviewReason: `${CLAUDE}\n\nNot logged in · Please run /login` }, notice: { text: `${CLAUDE}\n\nNot logged in · Please run /login` } },
    });
    expect(recordedRunnerAuth('claude-code', '/repo')?.state).toBe('signed-out');
  });

  it('names the way to sign in when the runner exits on its login', async () => {
    resetRunnerAuth();
    const env = setup();
    await env.start();

    env.sessions[0].emitOutput('Not logged in · Please run /login\n');
    env.sessions[0].emitExit(1);

    await vi.waitFor(() => expect(env.ended).toHaveLength(1));
    expect(env.ended[0]).toMatchObject({ kind: 'failed', signedOut: CLAUDE });
    expect(env.task().outputSummary?.reviewReason).toMatch(new RegExp(`^${CLAUDE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    expect(recordedRunnerAuth('claude-code', '/repo')?.state).toBe('signed-out');
  });

  // The OpenAI key Ordewell saved for its own planner never reaches Codex
  // (#511), so it does not make Codex's "Not logged in" anyone else's answer.
  it('names the way to sign in when Codex exits on its login and the only OPENAI_API_KEY is the one Ordewell saved', async () => {
    resetRunnerAuth();
    const restore = setEnv(homeEnv(mkdtempSync(join(tmpdir(), 'ordewell-attempt-saved-key-'))));
    try {
      writeEnvFileVars(globalEnvFile(), { OPENAI_API_KEY: 'sk-openai-saved-synthetic' });
      vi.stubEnv('OPENAI_API_KEY', undefined);
      loadEnvFileInto(process.env, globalEnvFile());
      const env = setup({ tasks: [createTask({ id: 't1', order: 1, title: 'One', prompt: 'Do it', assignedRunner: 'codex' })], runners: ['codex'] });
      await env.start();

      env.sessions[0].emitOutput('Not logged in\n');
      env.sessions[0].emitExit(1);

      await vi.waitFor(() => expect(env.ended).toHaveLength(1));
      expect(env.ended[0]).toMatchObject({ kind: 'failed', signedOut: expect.stringMatching(/^Codex is not signed in\./) });
      expect(recordedRunnerAuth('codex', '/repo')?.state).toBe('signed-out');
    } finally {
      forgetOrdewellEnv();
      vi.unstubAllEnvs();
      restore();
    }
  });

  // Bug: judged by value, a key the user exported was taken for the saved one
  // when both held the same value, and Codex's answer under it for a sign-out.
  it('leaves Codex unjudged when the user exported the OPENAI_API_KEY that is also saved', async () => {
    resetRunnerAuth();
    const restore = setEnv(homeEnv(mkdtempSync(join(tmpdir(), 'ordewell-attempt-saved-key-'))));
    try {
      writeEnvFileVars(globalEnvFile(), { OPENAI_API_KEY: 'sk-openai-same-synthetic' });
      vi.stubEnv('OPENAI_API_KEY', 'sk-openai-same-synthetic');
      loadEnvFileInto(process.env, globalEnvFile());
      const env = setup({ tasks: [createTask({ id: 't1', order: 1, title: 'One', prompt: 'Do it', assignedRunner: 'codex' })], runners: ['codex'] });
      await env.start();

      env.sessions[0].emitOutput('Not logged in\n');
      env.sessions[0].emitExit(1);

      await vi.waitFor(() => expect(env.ended).toHaveLength(1));
      expect(env.ended[0]).toMatchObject({ kind: 'failed', signedOut: null });
      expect(recordedRunnerAuth('codex', '/repo')).toBeUndefined();
    } finally {
      forgetOrdewellEnv();
      vi.unstubAllEnvs();
      restore();
    }
  });

  it('judges the sign-out under the environment the runner was spawned with', async () => {
    resetRunnerAuth();
    vi.stubEnv('OPENAI_API_KEY', undefined);
    try {
      const env = setup({ tasks: [createTask({ id: 't1', order: 1, title: 'One', prompt: 'Do it', assignedRunner: 'codex' })], runners: ['codex'] });
      await env.start();
      env.sessions[0].spawnedEnv = () => ({ OPENAI_API_KEY: 'sk-openai-granted-synthetic' });

      env.sessions[0].emitOutput('Not logged in\n');
      env.sessions[0].emitExit(1);

      await vi.waitFor(() => expect(env.ended).toHaveLength(1));
      expect(env.ended[0]).toMatchObject({ kind: 'failed', signedOut: null });
      expect(recordedRunnerAuth('codex', '/repo')).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reads no login wall into a task that failed for another reason', async () => {
    resetRunnerAuth();
    const env = setup();
    await env.start();

    env.sessions[0].emitOutput('The tests are red.\n');
    env.sessions[0].emitExit(1);

    await vi.waitFor(() => expect(env.ended).toHaveLength(1));
    expect(env.ended[0]).toMatchObject({ kind: 'failed', signedOut: null });
    expect(recordedRunnerAuth('claude-code', '/repo')).toBeUndefined();
  });
});

describe('Attempts: a spawn that fails is one report', () => {
  const REFUSED = 'GitHub Copilot CLI could not open a session: session construction failed: Model "gpt-5.6-luna" is not available.';
  const failures: [string, unknown, object][] = [
    ['an error nothing else names', new Error('boom'), { leaves: 'held', hold: 'could not start: boom; start it again', settles: false, notice: { level: 'error', text: 'Failed to start task "One": Error: boom' } }],
    ['a runner that never connected', new McpAttachTimeout('never connected'), { leaves: 'held', settles: true, notice: { level: 'warn' } }],
    ['a runner that reported the server failed', new McpAttachError('the ordewell server failed'), { leaves: 'failed', keepWorktree: true, notice: { level: 'error', text: 'the ordewell server failed' } }],
    // Held as "to do", Copilot's refusal of the plan's model left a pending task with no attempt and no reason.
    ['an agent that refused the session the plan asked for', new AgentRefusedStart(REFUSED), { leaves: 'failed', keepWorktree: true, summary: { reviewReason: REFUSED }, notice: { level: 'error', text: REFUSED } }],
    ['a skill the plan names that is missing', new TaskSkillsError('Skill "deploy" was not found'), { leaves: 'failed', keepWorktree: false, summary: { reviewReason: 'Skill "deploy" was not found' } }],
  ];

  it.each(failures)('%s', async (_name, error, failure) => {
    const env = setup({ spawn: async () => { throw error; } });

    await env.start();

    expect(env.ended).toHaveLength(1);
    expect(env.ended[0]).toMatchObject({ kind: 'spawn-failed', task: { id: 't1' }, failure });
    expect(env.attempts.has('t1')).toBe(false);
    // How the task is left is the scheduler's to apply.
    expect(env.task().status).toBe('in_progress');
  });

  it('reports a start the usage limit refused as a pause', async () => {
    const env = setup({ spawn: async () => { throw new Error(LIMIT); } });

    await env.start();

    expect(env.ended).toEqual([expect.objectContaining({ kind: 'usage-limited', said: expect.objectContaining({ message: LIMIT }), output: '' })]);
  });

  /** A runner that refuses the saved session, and takes a fresh start. */
  const refusing = (err: Error): Spawn => async (opts) => {
    if (opts.resumeSessionId) throw err;
    return new FakeRunnerSession('s-fresh', opts.taskId, 'native-new');
  };

  it.each([
    ['exits on it', new RunnerStartupExit('No conversation found')],
    ['does not know it, or keeps it for another folder', new SessionNotResumable('OpenCode could not resume session native-old: it belongs to another folder.')],
  ])('starts a continued task afresh in the same attempt when its runner %s, and tells it what the continue asked', async (_how, err) => {
    const env = setup({ tasks: [{ ...createTask({ id: 't1', order: 1, title: 'One', prompt: 'Do it' }), runnerSessionId: 'native-old' }], spawn: refusing(err) });

    await env.start('t1', { continuation: { message: 'Also handle arrays', resumeSessionId: 'native-old' } });

    expect(env.ended).toEqual([]);
    expect(env.runner.spawn).toHaveBeenCalledTimes(2);
    const fresh = env.runner.spawn.mock.calls[1][0];
    expect(fresh.resumeSessionId).toBeUndefined();
    expect(fresh.attempt).toBe(1);
    for (const part of ['Do it', 'Also handle arrays', 'come from a previous attempt']) expect(fresh.prompt).toContain(part);
    expect(env.told).toEqual(['Claude Code could not continue task "One" in its saved session, so it starts afresh; files it had written are kept.']);
    expect(env.notifications.info).toHaveBeenLastCalledWith('Task "One" started (Claude Code)');
    expect(env.attempts.liveAttempt('t1')).toMatchObject({ phase: 'running', sessionId: 's-fresh' });
    expect(env.task().runnerSessionId).toBe('native-new');
  });

  it('tells a read-only task started afresh what was asked, and promises it no files', async () => {
    const env = setup({
      registry: new RunnerRegistry(),
      tasks: [{ ...createTask({ id: 't1', order: 1, title: 'One', prompt: 'Look at it' }), taskMode: 'plan', runnerSessionId: 'native-old' }],
      spawn: refusing(new SessionNotResumable('gone')),
    });

    await env.start('t1', { continuation: { message: 'Look at the tests too', resumeSessionId: 'native-old' } });

    const fresh = env.runner.spawn.mock.calls[1][0];
    for (const part of ['Look at it', 'Look at the tests too']) expect(fresh.prompt).toContain(part);
    expect(fresh.prompt).not.toContain('come from a previous attempt');
    expect(env.told).toEqual(['Claude Code could not continue task "One" in its saved session, so it starts afresh.']);
  });

  it('keeps the saved session where a usage limit is what refused it, which a wait fixes', async () => {
    const env = setup({
      tasks: [{ ...createTask({ id: 't1', order: 1, title: 'One', prompt: 'Do it' }), runnerSessionId: 'native-old' }],
      spawn: refusing(new SessionNotResumable(LIMIT)),
    });

    await env.start('t1', { continuation: { message: 'Go on', resumeSessionId: 'native-old' } });

    expect(env.runner.spawn).toHaveBeenCalledTimes(1);
    expect(env.ended).toEqual([expect.objectContaining({ kind: 'usage-limited' })]);
    expect(env.task().runnerSessionId).toBe('native-old');
  });

  it("names an account's runner as the account when it refused its saved session, not by its id", async () => {
    const restore = setEnv(homeEnv(mkdtempSync(join(tmpdir(), 'ordewell-attempts-account-'))));
    try {
      addRunnerAccount({ runner: 'claude-code', label: 'Work' });
      const env = setup({
        runners: ['claude-code:work'],
        tasks: [{ ...createTask({ id: 't1', order: 1, title: 'One', prompt: 'Do it' }), assignedRunner: 'claude-code:work', runnerSessionId: 'native-old' }],
        spawn: refusing(new RunnerStartupExit('No conversation found')),
      });

      await env.start('t1', { continuation: { message: 'Go on', resumeSessionId: 'native-old' } });

      expect(env.told).toEqual(['Claude Code · Work could not continue task "One" in its saved session, so it starts afresh; files it had written are kept.']);
    } finally {
      restore();
    }
  });

  it('leaves a repair that could not start to its conflict', async () => {
    const env = setup({ repairs: ['t1'], spawn: async () => { throw new Error('boom'); } });

    await env.start();

    expect(env.ended).toEqual([expect.objectContaining({ kind: 'spawn-failed', failure: { leaves: 'conflict', why: 'could not start: boom' } })]);
  });

  it('kills the session of an attempt ended while it spawned, takes back its claim and reports nothing', async () => {
    let hand: (session: IRunnerSession) => void = () => undefined;
    const env = setup({ spawn: () => new Promise((resolve) => { hand = resolve; }) });
    const spawned = env.start();
    await vi.waitFor(() => expect(env.runner.spawn).toHaveBeenCalled());

    env.attempts.end('t1', 'cancelled');
    const late = new FakeRunnerSession('s-late', 't1');
    hand(late);
    await spawned;

    expect(late.killed).toBe(true);
    expect(env.ended).toEqual([]);
    expect(env.task().status).toBe('pending');
  });
});

describe('Attempts: a turn', () => {
  it('that fails on the usage limit ends the attempt as a pause, with the runner\'s own error', async () => {
    const env = setup();
    await env.start();
    const failure = { message: LIMIT, usageLimit: { resetsAt: '2026-10-11T20:10:00Z' } };

    env.sessions[0].emitEvent({ type: 'error', ...failure });
    env.sessions[0].emitTurnEnd('failed');

    await vi.waitFor(() => expect(env.ended).toHaveLength(1));
    expect(env.ended[0]).toMatchObject({ kind: 'usage-limited', said: failure });
    expect(env.attempts.has('t1')).toBe(false);
  });

  it('that ends without task_complete gets the completion reminder once, then waits for input', async () => {
    const env = setup();
    await env.start();

    env.sessions[0].emitTurnEnd('completed');
    expect(env.sessions[0].fromOrdewell).toHaveLength(1);
    expect(env.task().status).toBe('in_progress');

    env.sessions[0].emitTurnEnd('completed');
    expect(env.task()).toMatchObject({ status: 'awaiting_user', awaitingReason: 'input' });
    expect(env.events).toContain('onTaskSettled');
    expect(env.ended).toEqual([]);
  });

  it('takes a message only while it runs, and a waiting task is back at work once it does', async () => {
    const env = setup();
    expect(() => env.attempts.message('t1', 'hello', 'message', (s, m) => s.sendMessage(m))).toThrow(TaskControlError);
    await env.start();
    env.sessions[0].emitTurnEnd('completed');
    env.sessions[0].emitTurnEnd('completed');

    env.attempts.message('t1', 'Use the staging account.', 'message', (s, m) => s.sendMessage(m));

    expect(env.sessions[0].delivered.at(-1)).toBe('Use the staging account.');
    expect(env.task().status).toBe('in_progress');
  });
});

describe('Attempts: what it says of a live attempt', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('is nothing before a claim and once the attempt ends, and names the attempt from its claim on', async () => {
    const env = setup();
    expect(env.attempts.liveAttempt('t1')).toBeUndefined();

    const spawned = env.start();
    expect(env.attempts.liveAttempt('t1')).toMatchObject({ taskId: 't1', attempt: 1, phase: 'starting', sessionId: null, runner: 'claude-code', cwd: null, holdsSlot: true });
    await spawned;
    expect(env.attempts.liveAttempt('t1')).toMatchObject({ phase: 'running', sessionId: 's1', cwd: '/repo/.ordewell/worktrees/t1', skills: [] });

    env.attempts.end('t1', 'cancelled');
    expect(env.attempts.liveAttempt('t1')).toBeUndefined();
  });

  /** Nothing to tell of it. */
  const QUIET = { idleSince: null, queued: [], checkpoint: undefined, completionReceived: null, attaching: null, runningLong: null };
  const facts = (env: ReturnType<typeof setup>) => env.attempts.liveAttempt('t1')?.facts;

  it('has nothing to tell of one that just runs', async () => {
    const env = setup();
    await env.start();
    expect(facts(env)).toEqual(QUIET);
    expect(env.attempts.liveAttempt('t1')).toMatchObject({ awaitsCheckpoint: false, turnFailure: undefined });
  });

  it('says a delegated task\'s attempt holds no slot (ADR-0055 D18)', async () => {
    const env = setup({ tasks: [createTask({ id: 't1', order: 1, title: 'One', type: 'delegated', prompt: 'Plan it' })] });
    await env.start('t1', { lease: env.leaseOf('child-plan') });
    expect(env.attempts.liveAttempt('t1')).toMatchObject({ holdsSlot: false });
  });

  it('says which spawn waits for the tools, until its runner is up (ADR-0025)', async () => {
    let up!: () => void;
    let attaching: ((spawn: 1 | 2) => void) | undefined;
    const env = setup({ spawn: async (o) => {
      attaching = o.onAttaching;
      await new Promise<void>((resolve) => { up = resolve; });
      return new FakeRunnerSession('s1', o.taskId);
    } });
    const spawned = env.start();
    await vi.waitFor(() => expect(attaching).toBeDefined());

    attaching!(1);
    expect(facts(env)).toEqual({ ...QUIET, attaching: 1 });
    attaching!(2);
    expect(facts(env)).toEqual({ ...QUIET, attaching: 2 });
    up();
    await spawned;
    expect(facts(env)).toEqual(QUIET);
  });

  it('lists what waits for its turn to end', async () => {
    const env = setup();
    await env.start();
    const id = env.attempts.message('t1', 'use the existing helper', 'message', (s, m) => s.sendMessage(m));
    expect(facts(env)).toEqual({ ...QUIET, queued: [{ id, text: 'use the existing helper' }] });
    env.attempts.removeQueued('t1', id);
    expect(facts(env)).toEqual(QUIET);
  });

  it('holds the whole question of a checkpoint until it is answered', async () => {
    const env = setup();
    await env.start();
    const question = `Drop the table? ${'It holds a year of orders. '.repeat(40)}`.trim();

    const answered = env.sessions[0].callCheckpoint(question);
    expect(facts(env)).toEqual({ ...QUIET, checkpoint: question });
    expect(env.attempts.liveAttempt('t1')?.awaitsCheckpoint).toBe(true);

    env.attempts.approveCheckpoint('t1', 'go on');
    expect(await answered).toEqual({ kind: 'continue', note: 'go on' });
    expect(facts(env)).toEqual(QUIET);
    expect(env.attempts.liveAttempt('t1')?.awaitsCheckpoint).toBe(false);
  });

  it('is gone with its attempt, though the task still says it waits at a checkpoint', async () => {
    const env = setup({ tasks: [createTask({ id: 't1', order: 1, title: 'One', prompt: 'Do it', status: 'awaiting_user', awaitingReason: 'checkpoint' })] });
    expect(env.attempts.liveAttempt('t1')).toBeUndefined();
  });

  it('says why the last turn failed until the next one starts', async () => {
    const env = setup();
    await env.start();
    env.sessions[0].emitEvent({ type: 'error', message: 'Invalid tool input' });
    expect(env.attempts.liveAttempt('t1')?.turnFailure).toBe('Invalid tool input');
    env.sessions[0].emitEvent({ type: 'turn_start', text: 'again' });
    expect(env.attempts.liveAttempt('t1')?.turnFailure).toBeUndefined();
  });

  it('says since when its runner is silent, and that a compaction or a long run flagged it, both advisory (ADR-0018 W1)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-14T08:00:00Z'));
    const env = setup();
    await env.start();

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(facts(env)).toEqual({ ...QUIET, idleSince: '2026-11-14T08:10:00.000Z' });
    env.sessions[0].emitOutput('still here');
    expect(facts(env)).toEqual(QUIET);

    env.sessions[0].emitEvent({ type: 'compaction', trigger: 'auto', postTokens: 30_000 });
    expect(facts(env)?.runningLong).toMatchObject({ attempt: 1, compactions: 1 });
    env.attempts.end('t1', 'retried');
    await env.start();
    expect(facts(env)).toEqual(QUIET);
  });

  it('says nothing of a call that fails the same way again and again: the supervisor hears of it, and the task may not have run long (ADR-0057 R4)', async () => {
    const env = setup();
    await env.start();
    for (let i = 1; i <= 5; i++) {
      env.sessions[0].emitEvent({ type: 'tool_call', id: `c${i}`, name: 'Bash', args: { command: 'npm test' } });
      env.sessions[0].emitEvent({ type: 'tool_result', id: `c${i}`, name: 'Bash', output: `1 failed in ${i}s`, success: false });
    }

    expect(facts(env)).toEqual(QUIET);
    expect(env.events.filter((event) => event === 'onTaskRunningLong')).toHaveLength(1);
  });
});

describe('Attempts: ending all of them', () => {
  it('stops every runner on a Stop, and hands back what each attempt was', async () => {
    const env = setup({ tasks: [createTask({ id: 't1', order: 1, title: 'One', prompt: 'a' }), createTask({ id: 't2', order: 2, title: 'Two', prompt: 'b' })] });
    await Promise.all([env.start('t1'), env.start('t2')]);

    const ended = env.attempts.stopAll();

    expect(ended.map((a) => a.taskId)).toEqual(['t1', 't2']);
    expect(env.attempts.size).toBe(0);
    expect(env.runner.stop).toHaveBeenCalledWith('s1');
    expect(env.runner.stop).toHaveBeenCalledWith('s2');
    expect(env.runner.stopAll).toHaveBeenCalled();
    expect(env.ended).toEqual([]);
  });

  it('closes the plan\'s scope on a load, so a runner still winding down counts into nothing', async () => {
    const env = setup();
    await env.start();
    env.sessions[0].emitEvent({ type: 'usage', record: { source: 'claude-code', inputTokens: 10 } });
    const counted = structuredClone(env.task().attemptUsage);
    expect(env.events).toContain('onUsageChanged');
    env.events.length = 0;

    env.attempts.unload();
    env.sessions[0].emitEvent({ type: 'usage', record: { source: 'claude-code', inputTokens: 999 } });
    env.sessions[0].emitExit(0);

    expect(env.attempts.size).toBe(0);
    expect(env.task().attemptUsage?.[0].totals).toEqual(counted?.[0].totals);
    expect(env.events).not.toContain('onUsageChanged');
    expect(env.ended).toEqual([]);
  });
});
