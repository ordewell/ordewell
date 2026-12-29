import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { saveSession, type IRunner, type LegacyPlanState, type RunnerSpawnOptions, type SessionListResponse } from '@ordewell/core';
import { FakeRunnerSession } from '@ordewell/core/testing';
import { OrchestratorPool } from '../../pool/orchestratorPool';
import { sessionsRoute } from '../sessions';

// The lease's place as core's leaseRecord keeps it; spelled out here, since the test reads no core source past its exports.
const leaseFile = (id: string, ws: string): string => join(ws, '.ordewell', 'sessions', id, 'lease.json');

type SavedTask = Record<string, unknown>;
const task = (id: string, order: number, status: string, subtasks: SavedTask[] = []): SavedTask => ({
  id, order, title: `Task ${id}`, type: 'ai', status, description: 'd', dependencies: [], assignedRunner: 'claude-code', subtasks, prompt: 'do it',
});

function savedPlan(status: 'draft' | 'approved', tasks: SavedTask[] = [task('t1', 1, 'pending')]): LegacyPlanState {
  return { status, runners: ['claude-code'], generatedAt: '2026-10-17T10:00:00.000Z', tasks } as unknown as LegacyPlanState;
}

/** Another host's lease, as a VS Code window writes it; `pid` and `heartbeatAt` decide whether that host still lives. */
function writeLease(id: string, ws: string, lease: { pid: number; heartbeatAt?: string; runLive?: boolean }): void {
  const file = leaseFile(id, ws);
  mkdirSync(dirname(file), { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(file, JSON.stringify({ hostId: 'other-host', host: { kind: 'vscode' }, since: now, heartbeatAt: now, runnerGroups: [], ...lease }));
}

describe('GET /api/sessions: whether each session is at work now', () => {
  let workspace: string; let other: string; let settingsDir: string; let savedSettingsPath: string | undefined;
  let pool: OrchestratorPool; let runs: FakeRunnerSession[];
  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'ordewell-route-listactivity-'));
    other = mkdtempSync(join(tmpdir(), 'ordewell-route-listactivity-other-'));
    mkdirSync(join(workspace, '.git'));
    mkdirSync(join(other, '.git'));
    settingsDir = mkdtempSync(join(tmpdir(), 'ordewell-route-listactivity-settings-'));
    savedSettingsPath = process.env.ORDEWELL_SETTINGS_PATH;
    process.env.ORDEWELL_SETTINGS_PATH = join(settingsDir, 'settings.json');
    writeFileSync(process.env.ORDEWELL_SETTINGS_PATH, JSON.stringify({ supervisorLevel: 'off' }));
    runs = [];
    const runner: IRunner = {
      spawn: vi.fn(async (opts: RunnerSpawnOptions) => { const s = new FakeRunnerSession(`r${runs.length + 1}`, opts.taskId); runs.push(s); return s; }),
      stop: vi.fn(), stopAll: vi.fn(), activeCount: 0,
    };
    pool = new OrchestratorPool({ runner });
  });
  afterEach(() => {
    pool.destroyAll();
    if (savedSettingsPath === undefined) delete process.env.ORDEWELL_SETTINGS_PATH; else process.env.ORDEWELL_SETTINGS_PATH = savedSettingsPath;
    for (const dir of [workspace, other, settingsDir]) rmSync(dir, { recursive: true, force: true });
  });

  /** The rows as the route sends them, before anything keys them by id and so hides two of one id. */
  async function rawList(ws = workspace): Promise<SessionListResponse> {
    const app = new Hono();
    app.route('/api/sessions', sessionsRoute(pool));
    const response = await app.request(`/api/sessions?workspace=${encodeURIComponent(ws)}`);
    expect(response.status).toBe(200);
    return (await response.json()) as SessionListResponse;
  }

  async function list(ws = workspace): Promise<Record<string, SessionListResponse[number]>> {
    return Object.fromEntries((await rawList(ws)).map((m) => [m.id, m]));
  }

  // Two files for one id, as a draft planned again under its id left them: one row, the newer, its run said once.
  it('lists a session two files hold once, as the newer says, with its run', async () => {
    const sessionsDir = join(workspace, '.ordewell', 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    const id = 'session-1a2b3c4d5e6f7a8b';
    const meta = { id, runners: ['claude-code'], status: 'approved' };
    writeFileSync(join(sessionsDir, '2026-12-05T08-37-08_we-recently_1a2b3c4d.json'), JSON.stringify({
      meta: { ...meta, goal: 'We recently…', taskCount: 0, status: 'draft', createdAt: '2026-12-05T08:37:08.976Z', updatedAt: '2026-12-05T08:37:09.000Z' },
      plan: { ...savedPlan('draft', []), generatedAt: '2026-12-05T08:37:08.976Z' },
    }));
    writeFileSync(join(sessionsDir, '2026-12-05T08-41-52_quick-note_1a2b3c4d.json'), JSON.stringify({
      meta: { ...meta, goal: 'Quick note…', taskCount: 1, createdAt: '2026-12-05T08:41:52.120Z', updatedAt: '2026-12-05T08:45:00.000Z' },
      plan: { ...savedPlan('approved'), generatedAt: '2026-12-05T08:41:52.120Z' },
    }));
    writeLease(id, workspace, { pid: process.ppid, runLive: true });

    const rows = await rawList();

    expect(rows.map((m) => [m.id, m.goal, m.run])).toEqual([[id, 'Quick note…', { live: true }]]);
  });

  it('says a held run is live, counted as the open plan counts it, and no longer once it settles', async () => {
    // Four rows behind a run: t2 skipped, t3 and its subtask passed, t1 still to go.
    const a = saveSession(savedPlan('approved', [
      task('t1', 1, 'pending'),
      task('t2', 2, 'skipped'),
      task('t3', 3, 'completed', [task('t3a', 1, 'completed')]),
    ]), 'Ship the parser', workspace, 'session-aaaa');
    const b = saveSession(savedPlan('draft'), 'Fix flaky CI', workspace, 'session-bbbb');
    pool.adoptSavedSession(a.id, workspace);
    pool.adoptSavedSession(b.id, workspace);

    expect((await list())[a.id].run).toBeUndefined();
    await pool.session(a.id, undefined).execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    const during = await list();
    // The saved status cannot tell a run under way: it says approved throughout.
    expect(during[a.id].status).toBe('approved');
    expect(during[a.id].run).toEqual({ live: true, done: 3, total: 4 });
    expect(during[b.id].run).toBeUndefined();

    runs[0].emitExit(0);
    await vi.waitFor(async () => expect((await list())[a.id].run).toBeUndefined());
    expect((await list())[a.id].status).toBe('approved');
  });

  it("says a held session's planner is at work while a turn or a compaction is in flight, apart from its run", async () => {
    const a = saveSession(savedPlan('draft'), 'Thinking it over', workspace, 'session-mmmm');
    const b = saveSession(savedPlan('approved'), 'Idle', workspace, 'session-nnnn');
    pool.adoptSavedSession(a.id, workspace);
    pool.adoptSavedSession(b.id, workspace);
    const session = pool.session(a.id, undefined);
    const turn = vi.spyOn(session, 'plannerTurnId', 'get').mockReturnValue('turn-1');

    const during = await list();
    expect(during[a.id].planner).toEqual({ live: true });
    expect(during[a.id].run).toBeUndefined();
    expect(during[b.id].planner).toBeUndefined();

    // A turn and a live run together: each is said, apart.
    await pool.session(b.id, undefined).execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    const bSession = pool.session(b.id, undefined);
    const bTurn = vi.spyOn(bSession, 'plannerTurnId', 'get').mockReturnValue('turn-2');
    expect((await list())[b.id]).toMatchObject({ planner: { live: true }, run: { live: true } });
    bTurn.mockReturnValue(undefined);

    turn.mockReturnValue(undefined);
    expect((await list())[a.id].planner).toBeUndefined();

    const compaction = vi.spyOn(session, 'plannerCompaction').mockReturnValue({ type: 'planner_compaction' } as ReturnType<typeof session.plannerCompaction>);
    expect((await list())[a.id].planner).toEqual({ live: true });
    compaction.mockReturnValue(undefined);
    expect((await list())[a.id].planner).toBeUndefined();
  });

  it('says what waits on the user in a held session, a failure apart, and nothing for one that waits on nobody', async () => {
    const ended = saveSession(savedPlan('approved', [task('t1', 1, 'failed'), task('t2', 2, 'pending')]), 'Fix flaky CI', workspace, 'session-oooo');
    const asks = saveSession(savedPlan('approved'), 'Ship the parser', workspace, 'session-pppp');
    const idle = saveSession(savedPlan('approved'), 'Idle', workspace, 'session-qqqq');
    const draft = saveSession(savedPlan('draft'), 'Still a draft', workspace, 'session-rrrr');
    for (const s of [ended, asks, idle, draft]) pool.adoptSavedSession(s.id, workspace);
    expect(pool.session(ended.id, undefined).escalations().map((w) => w.kind)).toContain('failed');
    const waits = pool.session(asks.id, undefined).escalations.bind(pool.session(asks.id, undefined));
    const approval = vi.spyOn(pool.session(asks.id, undefined), 'escalations').mockImplementation(() => [
      ...waits(), { kind: 'approval' } as ReturnType<typeof waits>[number],
    ]);

    const rows = await list();
    // Its saved status says approved, so without this the row reads Started.
    expect(rows[ended.id].status).toBe('approved');
    expect(rows[ended.id].needsYou).toMatchObject({ failed: true });
    expect(rows[asks.id].needsYou).toEqual({ count: 1 });
    expect(rows[idle.id].needsYou).toBeUndefined();
    expect(rows[draft.id].needsYou).toBeUndefined();

    approval.mockRestore();
    expect((await list())[asks.id].needsYou).toBeUndefined();
  });

  it('says a session nobody holds needs the user while its run\'s work waits to be merged, and leaves one held to its host', async () => {
    const run = { id: 'r1', session: 'session-tttt', repos: [], tasks: { t1: { taskId: 't1', order: 1, title: 'One', branch: 'b', workspace: '/w', status: 'merged', repos: { '.': { linked: [], changed: true } } } } };
    const left = saveSession({ ...savedPlan('approved', [task('t1', 1, 'completed')]), isolation: { run, resolvers: {} } } as unknown as LegacyPlanState, 'Ship the parser', workspace, 'session-tttt');
    expect((await list())[left.id].needsYou).toEqual({ count: 1 });

    writeLease(left.id, workspace, { pid: process.ppid });
    const elsewhere = (await list())[left.id];
    expect(elsewhere.heldBy).toMatchObject({ pid: process.ppid });
    expect(elsewhere.needsYou).toBeUndefined();
  });

  it('says Failed for a held session whose loop check ran out of rounds', async () => {
    const check = {
      ...task('check', 1, 'failed'), loop: { body: ['fix'], maxRounds: 2 }, loopRound: 2,
      verdict: { outcome: 'fail', reason: 'The check failed.', checks: [], decidedAt: '2026-10-17T10:05:00.000Z', reported: 'failed' },
    };
    const looped = saveSession(savedPlan('approved', [check, { ...task('fix', 2, 'completed'), dependencies: ['check'] }]), 'Make CI green', workspace, 'session-ssss');
    pool.adoptSavedSession(looped.id, workspace);
    expect(pool.session(looped.id, undefined).escalations().map((w) => w.kind)).toEqual(['out-of-rounds']);

    expect((await list())[looped.id].needsYou).toEqual({ count: 1, failed: true });
  });

  it("takes another host's run from its lease while that host lives, and not from a dead or stale one", async () => {
    const live = saveSession(savedPlan('approved'), 'Held by a VS Code window', workspace, 'session-cccc');
    const idle = saveSession(savedPlan('approved'), 'Open, nothing running', workspace, 'session-dddd');
    const stale = saveSession(savedPlan('approved'), 'Its holder stopped beating', workspace, 'session-eeee');
    const dead = saveSession(savedPlan('approved'), 'Its holder is gone', workspace, 'session-ffff');
    const history = saveSession(savedPlan('approved'), 'Nobody holds it', workspace, 'session-gggg');
    // The vitest worker's parent outlives this test; an exited child is a pid nobody holds.
    writeLease(live.id, workspace, { pid: process.ppid, runLive: true });
    writeLease(idle.id, workspace, { pid: process.ppid, runLive: false });
    writeLease(stale.id, workspace, { pid: process.ppid, runLive: true, heartbeatAt: new Date(Date.now() - 120_000).toISOString() });
    const exited = spawnSync(process.execPath, ['-e', '']).pid;
    writeLease(dead.id, workspace, { pid: exited, runLive: true });

    const rows = await list();
    expect(rows[live.id].run).toEqual({ live: true });
    expect(rows[idle.id].run).toBeUndefined();
    expect(rows[stale.id].run).toBeUndefined();
    expect(rows[dead.id].run).toBeUndefined();
    expect(rows[history.id].run).toBeUndefined();
    expect(Object.keys(rows)).toHaveLength(5);
  });

  it("names who holds a session another host has open, a TUI's daemon among them, and nobody for the rest", async () => {
    const tui = saveSession(savedPlan('approved'), 'Open in a TUI', workspace, 'session-iiii');
    const here = saveSession(savedPlan('draft'), 'Open here', workspace, 'session-jjjj');
    const free = saveSession(savedPlan('draft'), 'Nobody holds it', workspace, 'session-kkkk');
    const dead = saveSession(savedPlan('approved'), 'Its holder is gone', workspace, 'session-llll');
    const holder = { kind: 'daemon', port: 49213, ownerPid: 48120 };
    for (const [id, pid] of [[tui.id, process.ppid], [dead.id, spawnSync(process.execPath, ['-e', '']).pid]] as const) {
      mkdirSync(dirname(leaseFile(id, workspace)), { recursive: true });
      const now = new Date().toISOString();
      writeFileSync(leaseFile(id, workspace), JSON.stringify({ hostId: 'tui', pid, host: holder, since: now, heartbeatAt: now, runnerGroups: [] }));
    }
    pool.adoptSavedSession(here.id, workspace);

    const rows = await list();

    expect(rows[tui.id].heldBy).toEqual({ pid: process.ppid, host: holder });
    for (const id of [here.id, free.id, dead.id]) expect(rows[id].heldBy).toBeUndefined();
  });

  it('a lease that cannot be read costs its row its activity, not the list', async () => {
    const odd = saveSession(savedPlan('approved'), 'Lease is a directory', workspace, 'session-hhhh');
    // A directory where the lease file goes: reading it fails with EISDIR, not ENOENT.
    mkdirSync(leaseFile(odd.id, workspace), { recursive: true });
    const rows = await list();
    expect(rows[odd.id].status).toBe('approved');
    expect(rows[odd.id].run).toBeUndefined();
  });

  it("does not lend one workspace's live run to a session of the same id in another", async () => {
    const mine = saveSession(savedPlan('approved'), 'Ship the parser', workspace, 'session-aaaa');
    saveSession(savedPlan('approved'), 'Same id, another project', other, 'session-aaaa');
    pool.adoptSavedSession(mine.id, workspace);
    await pool.session(mine.id, undefined).execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(runs).toHaveLength(1));

    expect((await list())[mine.id].run).toEqual({ live: true, done: 0, total: 1 });
    expect((await list(other))[mine.id].run).toBeUndefined();
    // That project's own holder speaks for it, though this daemon holds the id for another.
    writeLease(mine.id, other, { pid: process.ppid, runLive: true });
    expect((await list(other))[mine.id].run).toEqual({ live: true });
  });
});
