import { describe, it, expect, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { createWorktreeIsolation } from '../GitWorktreeIsolation';
import { LeaseHost } from '../sessionLease';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import { StructuredRunner } from '../StructuredRunner';
import { McpAttachTimeout, RunnerStartupExit, SessionNotResumable } from '../harness/ordewellBinding';
import type { RunnerSpawnOptions } from '../AbstractRunner';
import { createTask, type LegacyPlanState } from '../../models/Task';
import type { Session } from '../createSession';
import { fakeConfig, pathWithFake, patient, removeDir } from '../../testing';
import { loadSession, saveSession } from '../../utils/sessionStore';
import { openTaskLog } from '../../utils/taskLogStore';
import { closeSessions, makeSession } from './sessionTestKit';

/*
 * Ordewell stopping mid-task where nothing ends the attempt the way a Stop
 * does: its process is gone, and its runners with it. What it left on disk is
 * all the next daemon has, so the runner's session must be there already for a
 * Continue to take the task up where it was (ADR-0018 K1). Nothing is faked but
 * the harness's binary: the fake `claude` of bench/pipeline.
 */

const FAKE_CLAUDE = resolve(__dirname, '../../../../../bench/pipeline/fake-claude');
const FAKE_ACP = resolve(__dirname, '../../../../../bench/pipeline/fake-acp');

const env = () => {
  const e = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete e[k];
  return e;
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const dirs: string[] = [];
const saved = { PATH: process.env.PATH, FAKE_CLAUDE_STATE: process.env.FAKE_CLAUDE_STATE, FAKE_CLAUDE_LOG: process.env.FAKE_CLAUDE_LOG, FAKE_ACP_NO_RESUME: process.env.FAKE_ACP_NO_RESUME };
// The PATH a runner is looked up on is resolved once a process, so every test here gives the same one.
// pathWithFake leaves off a host's own native `claude.exe`, which a lookup would start before the fake's `.cmd`.
const fakesFirst = () => pathWithFake(FAKE_CLAUDE, 'claude', pathWithFake(FAKE_ACP, 'copilot', saved.PATH ?? ''));
afterEach(async () => {
  await closeSessions();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  while (dirs.length) await removeDir(dirs.pop()!);
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-interrupted-')));
  dirs.push(dir);
  return dir;
}

function repo(): string {
  const root = tempDir();
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'T');
  git(root, 'config', 'user.email', 't@example.com');
  git(root, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(root, 'README.md'), 'hello\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'initial');
  return root;
}

const cue = (spec: unknown) => `<fake-claude>${JSON.stringify(spec)}</fake-claude>`;

interface Said { sessionId: string; prompt?: string }

function said(log: string): Said[] {
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Said) : [];
}

/** The real runner, with a word to say before each start: a start that fails as a real one can. */
class Gated extends StructuredRunner {
  constructor(private readonly before: (opts: RunnerSpawnOptions) => void) { super(); }
  override async spawn(opts: RunnerSpawnOptions) {
    this.before(opts);
    return super.spawn(opts);
  }
}

function session(root: string, slots = 2, told: string[] = [], before: (opts: RunnerSpawnOptions) => void = () => {}): Session {
  return makeSession({
    onNotice: ({ message }) => { told.push(message); },
    runner: new Gated(before),
    isolation: createWorktreeIsolation({ resolvePath: async () => process.env.PATH ?? '', config: fakeConfig({ worktreeIsolation: true }) }),
    workspaceRoot: () => root, saveSession, openTaskLog, leaseHost: new LeaseHost(), sessionId: 'session-root',
    config: fakeConfig({ maxParallelSessions: slots, aiProvider: 'claude-code' }),
    settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' } }),
  });
}

describe('a task Ordewell stopped under', () => {
  it('is continued in the runner session it was interrupted in, after a restart', async () => {
    process.env.PATH = fakesFirst();
    const state = tempDir();
    const log = join(state, 'said.jsonl');
    process.env.FAKE_CLAUDE_STATE = state;
    process.env.FAKE_CLAUDE_LOG = log;
    const root = repo();

    const first = session(root);
    const task = createTask({ id: 't1', order: 1, title: 'Write the notes', prompt: cue({ untilFile: join(state, 'never') }), assignedRunner: 'claude-code' });
    first.loadPlan({ tasks: [task], runners: ['claude-code'], status: 'approved', generatedAt: '2026-11-10T10:00:00.000Z' } as unknown as LegacyPlanState, 'the goal', root, { sessionId: 'session-root' });
    await first.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(said(log)).toHaveLength(1), { timeout: patient(20_000), interval: 50 });
    const [{ sessionId: runnerSession }] = said(log);
    // What the runner had written when it was cut off, uncommitted in its worktree.
    writeFileSync(join(first.planState!.isolation!.run.tasks.t1.workspace, 'half-done.txt'), 'the first half\n');

    // A daemon that dies unasked (killed, out of memory, out of processes)
    // ends no attempt and settles no save: what the saves made while the
    // runner worked is all a restart reads, as it reads it here.
    let reloaded!: NonNullable<ReturnType<typeof loadSession>>;
    await vi.waitFor(() => {
      reloaded = loadSession('session-root', root)!;
      expect(reloaded.plan.tasks.find((t) => t.id === 't1')).toMatchObject({ status: 'failed', runnerSessionId: runnerSession, runnerSessionOwner: 'claude-code' });
    }, { timeout: patient(10_000), interval: 100 });
    first.destroy();
    await first.gone;

    const second = session(root);
    second.loadPlan(reloaded.plan, reloaded.meta.goal, root, { sessionId: 'session-root' });
    const outcome = await second.execute({ command: 'retry_task', task: 't1', from: 'session', message: 'Ordewell stopped under you: go on.' }, { kind: 'user' });

    expect(outcome).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(said(log)).toHaveLength(2), { timeout: patient(20_000), interval: 50 });
    expect(said(log)[1]).toMatchObject({ sessionId: runnerSession, prompt: expect.stringContaining('Ordewell stopped under you: go on.') });
    await vi.waitFor(() => expect(second.planTasks.find((t) => t.id === 't1')?.status).toBe('completed'), { timeout: patient(20_000), interval: 100 });
    // The continue ran where the interrupted attempt had worked, and landed both halves.
    const landed = git(root, 'log', '--all', '--format=', '--name-only').split('\n');
    expect(landed).toEqual(expect.arrayContaining(['half-done.txt', 'fake-claude-output.txt']));
  });

  // Some runners keep a session under the folder it was made in (OpenCode answers a prompt from another one with 404), and the folder is named
  // after the run: the run has to go on, also where Resume run starts what had not begun before it continues what the restart cut.
  it('is continued in the same folder when it had written nothing yet, with the run it was in', async () => {
    process.env.PATH = fakesFirst();
    const state = tempDir();
    const log = join(state, 'said.jsonl');
    process.env.FAKE_CLAUDE_STATE = state;
    process.env.FAKE_CLAUDE_LOG = log;
    const root = repo();

    const first = session(root, 1);
    const tasks = [
      createTask({ id: 't1', order: 1, title: 'Write the notes', prompt: cue({ untilFile: join(state, 'never') }), assignedRunner: 'claude-code' }),
      createTask({ id: 't2', order: 2, title: 'Write the index', prompt: cue({ write: { 'index.txt': 'index' } }), assignedRunner: 'claude-code' }),
    ];
    first.loadPlan({ tasks, runners: ['claude-code'], status: 'approved', generatedAt: '2026-11-10T10:00:00.000Z' } as unknown as LegacyPlanState, 'the goal', root, { sessionId: 'session-root' });
    await first.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(said(log)).toHaveLength(1), { timeout: patient(20_000), interval: 50 });
    const [{ sessionId: runnerSession }] = said(log);
    const { id: run, tasks: { t1: { workspace: folder } } } = first.planState!.isolation!.run;
    let reloaded!: NonNullable<ReturnType<typeof loadSession>>;
    await vi.waitFor(() => {
      reloaded = loadSession('session-root', root)!;
      expect(reloaded.plan.tasks.find((t) => t.id === 't1')).toMatchObject({ status: 'failed', runnerSessionId: runnerSession });
    }, { timeout: patient(10_000), interval: 100 });
    first.destroy();
    await first.gone;

    const second = session(root);
    second.loadPlan(reloaded.plan, reloaded.meta.goal, root, { sessionId: 'session-root' });
    const outcome = await second.execute({ command: 'resume_run' }, { kind: 'user' });

    expect(outcome).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(said(log).filter((line) => line.sessionId === runnerSession)).toHaveLength(2), { timeout: patient(20_000), interval: 50 });
    expect(second.planState!.isolation!.run.id).toBe(run);
    expect(second.planState!.isolation!.run.tasks.t1.workspace).toBe(folder);
    await vi.waitFor(() => expect(second.planTasks.map((t) => t.status)).toEqual(['completed', 'completed']), { timeout: patient(20_000), interval: 100 });
  });

  it('starts afresh by itself, on the files it had written, when its agent cannot resume a session', async () => {
    process.env.PATH = fakesFirst();
    process.env.FAKE_ACP_NO_RESUME = '1';
    const root = repo();

    const told: string[] = [];
    const first = session(root, 2, told);
    const task = createTask({ id: 't1', order: 1, title: 'Write the notes', prompt: '<fake-acp>{"write":{"notes.txt":"notes"}}</fake-acp>', assignedRunner: 'copilot-cli' });
    first.loadPlan({ tasks: [task], runners: ['copilot-cli'], status: 'approved', generatedAt: '2026-11-10T10:00:00.000Z' } as unknown as LegacyPlanState, 'the goal', root, { sessionId: 'session-root' });
    await first.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(first.planTasks.find((t) => t.id === 't1')).toMatchObject({ status: 'completed' }), { timeout: patient(5_000), interval: 100 });

    const sessionBefore = first.planTasks.find((t) => t.id === 't1')!.runnerSessionId;
    await first.execute({ command: 'retry_task', task: 't1', from: 'session', message: 'One more line, please.' }, { kind: 'user' });

    await vi.waitFor(() => expect(first.planTasks.find((t) => t.id === 't1')).toMatchObject({ status: 'completed', attemptUsage: [{ attempt: 1 }, { attempt: 2 }] }), { timeout: patient(20_000), interval: 100 });
    expect(told).toContain('GitHub Copilot CLI could not continue task "Write the notes" in its saved session, so it starts afresh; files it had written are kept.');
    // The new session is the one a later Continue is offered.
    expect(first.planTasks.find((t) => t.id === 't1')!.runnerSessionId).not.toBe(sessionBefore);
  });

  /** Tasks at work that an Ordewell which then dies leaves behind, each with half a file written; and what the next one reads. */
  async function cutOff(ids: string[], waiting: string[] = []) {
    process.env.PATH = fakesFirst();
    const state = tempDir();
    const log = join(state, 'said.jsonl');
    process.env.FAKE_CLAUDE_STATE = state;
    process.env.FAKE_CLAUDE_LOG = log;
    const root = repo();
    const go = join(state, 'go');
    const first = session(root, ids.length);
    const tasks = [...ids, ...waiting].map((id, i) => createTask({ id, order: i + 1, title: id, prompt: cue({ untilFile: go, write: { [`${id}.txt`]: id } }), assignedRunner: 'claude-code' }));
    first.loadPlan({ tasks, runners: ['claude-code'], status: 'approved', generatedAt: '2026-11-10T10:00:00.000Z' } as unknown as LegacyPlanState, 'the goal', root, { sessionId: 'session-root' });
    await first.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(said(log)).toHaveLength(ids.length), { timeout: patient(20_000), interval: 50 });
    for (const id of ids) writeFileSync(join(first.planState!.isolation!.run.tasks[id].workspace, `half-${id}.txt`), 'half');
    let reloaded!: NonNullable<ReturnType<typeof loadSession>>;
    await vi.waitFor(() => {
      reloaded = loadSession('session-root', root)!;
      for (const id of ids) expect(reloaded.plan.tasks.find((t) => t.id === id)?.runnerSessionId).toBeTruthy();
    }, { timeout: patient(10_000), interval: 100 });
    first.destroy();
    await first.gone;
    const reopen = (slots: number, told: string[], before?: (opts: RunnerSpawnOptions) => void): Session => {
      const next = session(root, slots, told, before);
      next.loadPlan(reloaded.plan, reloaded.meta.goal, root, { sessionId: 'session-root' });
      return next;
    };
    const landed = (s: Session) => git(root, 'ls-tree', '-r', '--name-only', s.planState!.isolation!.run.repos[0].integrationBranch).split('\n');
    return { root, go, reopen, landed };
  }
  const resume = (s: Session) => s.execute({ command: 'resume_run' }, { kind: 'user' });

  // The start that takes a refused session's place can fail as any other: the user has just been told that the files are kept.
  it.each<[string, () => Error]>([
    ['exits as it starts', () => new RunnerStartupExit('boom')],
    ['never connects to Ordewell', () => new McpAttachTimeout('The ordewell server never connected')],
    ['cannot be spawned', () => new Error('spawn EAGAIN')],
    ['is at its usage limit', () => new Error("You've hit your limit · resets 3pm (UTC)")],
  ])('keeps its files and a way on where the fresh start after a refused session %s', async (_how, err) => {
    const { go, reopen, landed } = await cutOff(['t1']);
    writeFileSync(go, '');
    let fresh = 0;
    const second = reopen(2, [], (opts) => {
      if (opts.resumeSessionId) throw new SessionNotResumable('It belongs to another folder.');
      if (++fresh === 1) throw err();
    });

    expect(await resume(second)).toMatchObject({ ok: true, payload: { result: { continued: [], started: [], left: [{ id: 't1', kind: 'continue' }] } } });
    expect(await second.execute({ command: 'retry_task', task: 't1', from: 'session', message: 'Go on.' }, { kind: 'user' })).toMatchObject({ ok: true });

    await vi.waitFor(() => expect(second.planTasks[0].status).toBe('completed'), { timeout: patient(20_000), interval: 100 });
    expect(landed(second)).toEqual(['README.md', 'half-t1.txt', 't1.txt']);
  });

  it.each<[string, () => Error]>([
    ['never connects to Ordewell', () => new McpAttachTimeout('The ordewell server never connected')],
    ['cannot be spawned', () => new Error('spawn EAGAIN')],
  ])('says it is left, not continued, where its runner %s, and the next Resume run goes on in the same session and files', async (_how, err) => {
    const { go, reopen, landed } = await cutOff(['t1']);
    writeFileSync(go, '');
    const asked: (string | undefined)[] = [];
    const second = reopen(2, [], (opts) => {
      asked.push(opts.resumeSessionId);
      if (asked.length === 1) throw err();
    });

    const first = await resume(second);
    expect(first).toMatchObject({ ok: true, payload: { result: { continued: [], left: [{ id: 't1', kind: 'continue' }] } } });
    expect(first.message).not.toContain('Continuing');
    expect(await resume(second)).toMatchObject({ ok: true, payload: { result: { continued: [{ id: 't1' }], left: [] } } });

    await vi.waitFor(() => expect(second.planTasks[0].status).toBe('completed'), { timeout: patient(20_000), interval: 100 });
    expect(asked[1]).toBe(asked[0]);
    expect(landed(second)).toContain('half-t1.txt');
  });

  it('goes on before what never started, and one past the limit goes on by itself as a place frees', async () => {
    const { go, reopen, landed } = await cutOff(['c1', 'c2', 'c3'], ['n1', 'n2']);
    const order: string[] = [];
    const second = reopen(2, [], (opts) => {
      order.push(`${opts.taskId}${opts.resumeSessionId ? ' continued' : ' started'}`);
      const more = opts.resumeSessionId ? cue({ untilFile: go, write: { [`${opts.taskId}.txt`]: 'done' } }) : '';
      opts.prompt += more;
      if (opts.standing) opts.standing.prompt += more;
    });

    const outcome = await resume(second);

    expect(outcome).toMatchObject({ ok: true, payload: { result: { continued: [{ id: 'c1' }, { id: 'c2' }], queued: [{ id: 'c3' }], left: [] } } });
    expect(outcome.message).toContain('"c3" continues next, once one ends.');
    expect(order).toEqual(['c1 continued', 'c2 continued']);
    // Asked again, it has nothing more to do and drops nothing.
    expect(await resume(second)).toMatchObject({ payload: { result: { continued: [], started: [], left: [] } } });

    writeFileSync(go, '');
    await vi.waitFor(() => expect(second.planTasks.map((t) => t.status)).toEqual(['completed', 'completed', 'completed', 'completed', 'completed']), { timeout: patient(30_000), interval: 100 });
    expect(order.slice(0, 3)).toEqual(['c1 continued', 'c2 continued', 'c3 continued']);
    expect(order.slice(3).sort()).toEqual(['n1 started', 'n2 started']);
    expect(landed(second)).toEqual(expect.arrayContaining(['half-c1.txt', 'half-c2.txt', 'half-c3.txt', 'c1.txt', 'c2.txt', 'c3.txt', 'n1.txt', 'n2.txt']));
  });

  const backups = (root: string) => git(root, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/ordewell-preserved').split('\n').filter(Boolean);
  const KEPT = /kept|cherry-pick|review it by hand/;

  it('says nothing of kept work while it goes on with that work, and leaves no branch of it behind once it landed', async () => {
    const { root, go, reopen, landed } = await cutOff(['t1']);
    const told: string[] = [];
    const second = reopen(2, told);

    expect(await resume(second)).toMatchObject({ payload: { result: { continued: [{ id: 't1' }], left: [] } } });
    // The way back stands for as long as the work has not landed.
    expect(backups(root)).toHaveLength(1);
    writeFileSync(go, '');
    await vi.waitFor(() => expect(second.planTasks[0].status).toBe('completed'), { timeout: patient(20_000), interval: 100 });

    expect(landed(second)).toContain('half-t1.txt');
    expect(told.filter((line) => KEPT.test(line))).toEqual([]);
    expect(backups(root)).toEqual([]);
  });

  it('keeps the branch of work the continued task threw away, and says once where it is', async () => {
    const { root, go, reopen, landed } = await cutOff(['t1']);
    const told: string[] = [];
    const second = reopen(2, told);
    await resume(second);
    const { run } = second.planState!.isolation!;
    git(run.tasks.t1.repos['.'].worktree, 'reset', '-q', '--hard', run.repos[0].integrationBranch);
    writeFileSync(join(run.tasks.t1.repos['.'].worktree, 'other-way.txt'), 'done differently\n');
    writeFileSync(go, '');
    await vi.waitFor(() => expect(second.planTasks[0].status).toBe('completed'), { timeout: patient(20_000), interval: 100 });

    expect(landed(second)).not.toContain('half-t1.txt');
    const [branch, ...more] = backups(root);
    expect(more).toEqual([]);
    expect(git(root, 'show', `${branch}:half-t1.txt`)).toBe('half');
    expect(told.filter((line) => KEPT.test(line))).toEqual([expect.stringContaining(branch)]);
  });

  it('keeps a branch of continued work that someone added a commit to since', async () => {
    const { root, go, reopen } = await cutOff(['t1']);
    const told: string[] = [];
    const second = reopen(2, told);
    await resume(second);
    const [branch] = backups(root);
    git(root, 'update-ref', `refs/heads/${branch}`, git(root, 'commit-tree', '-p', branch, '-m', 'by hand', `${branch}^{tree}`));
    writeFileSync(go, '');
    await vi.waitFor(() => expect(second.planTasks[0].status).toBe('completed'), { timeout: patient(20_000), interval: 100 });

    expect(backups(root)).toEqual([branch]);
    expect(told.filter((line) => KEPT.test(line))).toEqual([expect.stringContaining(branch)]);
  });

  it('says where the work is when the person starts the cut task over instead', async () => {
    const { root, go, reopen } = await cutOff(['t1']);
    const told: string[] = [];
    const second = reopen(2, told);
    await resume(second);
    await second.execute({ command: 'stop_task', task: 't1' }, { kind: 'user' });
    writeFileSync(go, '');
    expect(told.filter((line) => KEPT.test(line))).toEqual([]);
    expect(await second.execute({ command: 'retry_task', task: 't1', from: 'fresh' }, { kind: 'user' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(second.planTasks[0].status).toBe('completed'), { timeout: patient(20_000), interval: 100 });

    const said = told.filter((line) => KEPT.test(line));
    expect(said).toHaveLength(1);
    for (const branch of backups(root)) expect(said[0]).toContain(branch);
  });

  it('takes up one past the limit by itself where nothing else is left to run', async () => {
    const { go, reopen } = await cutOff(['c1', 'c2']);
    const second = reopen(1, [], (opts) => {
      const more = cue({ untilFile: go, write: { [`${opts.taskId}.txt`]: 'done' } });
      opts.prompt += more;
      if (opts.standing) opts.standing.prompt += more;
    });
    expect(await resume(second)).toMatchObject({ payload: { result: { continued: [{ id: 'c1' }], queued: [{ id: 'c2' }], left: [] } } });
    writeFileSync(go, '');
    await vi.waitFor(() => expect(second.planTasks.map((t) => t.status)).toEqual(['completed', 'completed']), { timeout: patient(20_000), interval: 100 });
  });
});
