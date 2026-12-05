import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { listSessions, loadSession, saveSession, Session, WorkspaceNotFoundError, type LegacyPlanState } from '@ordewell/core';
import { OrchestratorPool, SessionExistsError } from '../orchestratorPool';
import { withReadyPlanner } from '../../__tests__/readyPlanner';

withReadyPlanner();

function savedPlan(over: Partial<LegacyPlanState> = {}): LegacyPlanState {
  return {
    status: 'approved',
    runners: ['opencode'],
    generatedAt: '2026-07-21T10:00:00.000Z',
    tasks: [
      {
        id: 't1', order: 1, title: 'Add the limiter', type: 'ai', status: 'completed',
        description: 'd', dependencies: [], assignedRunner: 'opencode', subtasks: [],
      },
      {
        id: 't2', order: 2, title: 'Wire it up', type: 'ai', status: 'pending',
        description: 'd', prompt: 'wire it up', dependencies: ['t1'], assignedRunner: 'opencode', subtasks: [],
      },
    ],
    ...over,
  } as unknown as LegacyPlanState;
}

describe('OrchestratorPool.adoptSavedSession', () => {
  let workspace: string;
  let pool: OrchestratorPool;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'ordewell-pool-'));
    mkdirSync(join(workspace, '.git'));
    pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
  });

  afterEach(() => {
    pool.destroyAll();
    rmSync(workspace, { recursive: true, force: true });
  });

  it('makes a session saved on disk addressable', () => {
    const meta = saveSession(savedPlan(), 'Rate limiting', workspace, 'session-saved');
    expect(pool.hasSession(meta.id)).toBe(false);

    pool.adoptSavedSession(meta.id, workspace);

    expect(pool.hasSession(meta.id)).toBe(true);
    expect(() => pool.session(meta.id, undefined)).not.toThrow();
  });

  it('restores the saved plan, not an empty one', () => {
    const meta = saveSession(savedPlan(), 'Rate limiting', workspace, 'session-saved');
    const plan = pool.adoptSavedSession(meta.id, workspace);

    expect(plan.tasks.map((t) => t.id)).toEqual(['t1', 't2']);
    expect(pool.getPlan(meta.id)?.tasks).toHaveLength(2);
  });

  it('restores the goal so the planner can be resumed', () => {
    const meta = saveSession(savedPlan(), 'Rate limiting', workspace, 'session-saved');
    pool.adoptSavedSession(meta.id, workspace);

    expect(pool.getGoal(meta.id)).toBe('Rate limiting');
  });

  // A desktop window whose first turn died with the daemon asked to start its session again: the goal and plan saved stay.
  it('refuses to plan anew under the id of a session saved on disk that it does not hold', async () => {
    const start = vi.spyOn(Session.prototype, 'startPlanning');
    saveSession(savedPlan(), 'Rate limiting', workspace, 'session-saved');

    await expect(pool.startPlanning('session-saved', 'Quick note', ['claude-code'], workspace)).rejects.toThrow(SessionExistsError);

    expect(start).not.toHaveBeenCalled();
    expect(pool.hasSession('session-saved')).toBe(false);
    expect(listSessions(workspace).map((m) => [m.id, m.goal, m.taskCount])).toEqual([['session-saved', 'Rate limiting', 2]]);
    expect(loadSession('session-saved', workspace)!.plan.tasks.map((t) => t.id)).toEqual(['t1', 't2']);
    start.mockRestore();
  });

  it('keeps writing to the same session file rather than forking a new one', () => {
    const meta = saveSession(savedPlan(), 'Rate limiting', workspace, 'session-saved');
    pool.adoptSavedSession(meta.id, workspace);

    expect(pool.session(meta.id, undefined).sessionId).toBe('session-saved');
  });

  it('lets task control reach a task from the restored plan', async () => {
    const meta = saveSession(savedPlan(), 'Rate limiting', workspace, 'session-saved');
    pool.adoptSavedSession(meta.id, workspace);

    await expect(pool.session(meta.id, undefined).execute({ command: 'mark_complete', task: 't2', confirmed: true }, { kind: 'user' })).resolves.toMatchObject({ ok: true });
  });

  // persist() derives the filename from goal + createdAt + id, so adopting a
  // session must land on the file it came from rather than forking a second
  // entry with the same id.
  it('does not fork a second file for the session it adopted', () => {
    const meta = saveSession(savedPlan(), 'Rate limiting', workspace, 'session-saved');
    // Session files only: the session's own directory beside it holds its lease while it is open (ADR-0049).
    const sessionFiles = () => readdirSync(join(workspace, '.ordewell', 'sessions')).filter((f) => f.endsWith('.json'));
    const before = sessionFiles();

    pool.adoptSavedSession(meta.id, workspace);

    expect(sessionFiles()).toEqual(before);
  });

  it('keeps the saved plan visible to a later listing', () => {
    const meta = saveSession(savedPlan(), 'Rate limiting', workspace, 'session-saved');
    pool.adoptSavedSession(meta.id, workspace);

    const listed = listSessions(workspace);
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe('session-saved');
  });

  it('refuses a session id that is not on disk', () => {
    expect(() => pool.adoptSavedSession('session-nope', workspace)).toThrow('Session not found');
  });

  it('leaves an already-live session alone instead of resetting it', () => {
    const meta = saveSession(savedPlan(), 'Rate limiting', workspace, 'session-saved');
    pool.adoptSavedSession(meta.id, workspace);
    const live = pool.session(meta.id, undefined);

    pool.adoptSavedSession(meta.id, workspace);

    expect(pool.session(meta.id, undefined)).toBe(live);
  });
});

describe('OrchestratorPool.forkConversation', () => {
  let workspace: string;
  let pool: OrchestratorPool;
  const conversation = {
    conversationHistory: [
      { role: 'user' as const, content: 'Rate limiting', timestamp: '2026-07-21T10:00:00.000Z' },
      { role: 'assistant' as const, content: 'Plan generated with 2 tasks.', timestamp: '2026-07-21T10:00:01.000Z', kind: 'plan_generated' as const },
    ],
  };

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'ordewell-pool-'));
    mkdirSync(join(workspace, '.git'));
    pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
  });

  afterEach(() => {
    pool.destroyAll();
    rmSync(workspace, { recursive: true, force: true });
  });

  it('registers the fork the way an adopted session is, beside the untouched original', () => {
    const meta = saveSession(savedPlan(conversation), 'Rate limiting', workspace, 'session-saved');
    pool.adoptSavedSession(meta.id, workspace);

    const fork = pool.forkConversation(meta.id, undefined);

    expect(fork.sessionId).not.toBe('session-saved');
    expect(pool.hasSession(fork.sessionId)).toBe(true);
    expect(pool.session(fork.sessionId, undefined).sessionId).toBe(fork.sessionId);
    expect(fork.goal).toBe('Rate limiting');
    expect(pool.getGoal(fork.sessionId)).toBe('Rate limiting');
    expect(fork.plan.tasks.map((t) => t.id)).toEqual(['t1', 't2']);
    expect(fork.plan.conversationHistory).toHaveLength(2);
    expect(pool.session('session-saved', undefined).sessionId).toBe('session-saved');
    expect(listSessions(workspace).map((m) => m.id).sort()).toEqual([fork.sessionId, 'session-saved'].sort());
  });

  it('refuses a session the pool never adopted', () => {
    expect(() => pool.forkConversation('session-nope', undefined)).toThrow('Session not found');
  });
});

describe('OrchestratorPool.rewindConversation', () => {
  let workspace: string;
  let pool: OrchestratorPool;
  const conversation = {
    conversationHistory: [
      { role: 'user' as const, content: 'Rate limiting', timestamp: '2026-07-21T10:00:00.000Z' },
      { role: 'assistant' as const, content: 'Plan generated with 2 tasks.', timestamp: '2026-07-21T10:00:01.000Z', kind: 'plan_generated' as const },
      { role: 'user' as const, content: 'Per user, not per IP\nand burst to 20', timestamp: '2026-07-21T10:00:02.000Z' },
      { role: 'assistant' as const, content: 'Updated.', timestamp: '2026-07-21T10:00:03.000Z' },
    ],
  };

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'ordewell-pool-'));
    mkdirSync(join(workspace, '.git'));
    pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
  });

  afterEach(() => {
    pool.destroyAll();
    rmSync(workspace, { recursive: true, force: true });
  });

  it('adopts the fork it makes, beside the untouched original, and answers the rewound message', () => {
    const meta = saveSession(savedPlan(conversation), 'Rate limiting', workspace, 'session-saved');
    pool.adoptSavedSession(meta.id, workspace);

    const fork = pool.rewindConversation(meta.id, 2, undefined);

    expect(fork.sessionId).not.toBe('session-saved');
    expect(pool.hasSession(fork.sessionId)).toBe(true);
    expect(pool.session(fork.sessionId, undefined).sessionId).toBe(fork.sessionId);
    expect(fork.goal).toBe('Rate limiting');
    expect(fork.rewoundMessage).toBe('Per user, not per IP\nand burst to 20');
    expect(fork.plan.conversationHistory).toEqual(conversation.conversationHistory.slice(0, 2));
    expect(fork.plan.tasks.map((t) => t.id)).toEqual(['t1', 't2']);
    expect(pool.session('session-saved', undefined).planState!.conversationHistory).toHaveLength(4);
    expect(listSessions(workspace).map((m) => m.id).sort()).toEqual([fork.sessionId, 'session-saved'].sort());
  });

  it('refuses a session the pool never adopted', () => {
    expect(() => pool.rewindConversation('session-nope', 2, undefined)).toThrow('Session not found');
  });
});

describe('OrchestratorPool.compactConversation', () => {
  let workspace: string;
  let pool: OrchestratorPool;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'ordewell-pool-'));
    mkdirSync(join(workspace, '.git'));
    pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
    const meta = saveSession(savedPlan(), 'Rate limiting', workspace, 'session-saved');
    pool.adoptSavedSession(meta.id, workspace);
  });

  afterEach(() => {
    pool.destroyAll();
    rmSync(workspace, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('answers the condensed plan with the summary', async () => {
    vi.spyOn(Session.prototype, 'compactConversation').mockResolvedValue({ summary: 'the state', keptMessages: 4 });

    const result = await pool.compactConversation('session-saved', undefined);

    expect(result.summary).toBe('the state');
    expect(result.keptMessages).toBe(4);
    expect(result.plan.tasks.map((t) => t.id)).toEqual(['t1', 't2']);
  });

  it('refuses a session the pool never adopted', async () => {
    await expect(pool.compactConversation('session-nope', undefined)).rejects.toThrow('Session not found');
  });
});

// A workspace that does not exist on disk (a shell's stale cwd, a typo'd
// --workspace) must be refused before it ever reaches a harness adapter's
// `spawn` — there it surfaces as an ENOENT that reads as a missing agent
// binary rather than a missing directory.
describe('OrchestratorPool workspace validation', () => {
  let pool: OrchestratorPool;
  const missing = '/definitely/does/not/exist/ordewell-workspace';

  beforeEach(() => {
    pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
  });

  afterEach(() => {
    pool.destroyAll();
  });

  it('rejects generatePlan for a workspace that does not exist', async () => {
    await expect(
      pool.generatePlan('session-missing-ws', 'Add a widget', ['claude-code'], missing),
    ).rejects.toThrow(WorkspaceNotFoundError);
    expect(pool.hasSession('session-missing-ws')).toBe(false);
  });

  it('rejects startPlanning for a workspace that does not exist', async () => {
    await expect(
      pool.startPlanning('session-missing-ws-2', 'Add a widget', ['claude-code'], missing),
    ).rejects.toThrow(WorkspaceNotFoundError);
    expect(pool.hasSession('session-missing-ws-2')).toBe(false);
  });

  it('names the missing path in the error', async () => {
    const err = await pool
      .generatePlan('session-missing-ws-3', 'Add a widget', ['claude-code'], missing)
      .catch((e) => e);
    expect(err.message).toContain(missing);
  });
});

// ADR-0071: any folder is a workspace. One with no git, manifest or .ordewell
// opens as it is, and its state folder comes with the first save; without git,
// its tasks run in the folder itself (ADR-0013).
describe('OrchestratorPool on a folder with no project marker', () => {
  let workspace: string;
  let pool: OrchestratorPool;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'ordewell-pool-new-'));
    writeFileSync(join(workspace, 'lecture.pdf'), '%PDF-1.4');
    pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
  });

  afterEach(() => {
    pool.destroyAll();
    rmSync(workspace, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('opens a planning session there, with nothing to confirm first', async () => {
    vi.spyOn(Session.prototype, 'startPlanning').mockResolvedValue(savedPlan());

    await pool.startPlanning('session-plain', 'Summarize the lectures', ['claude-code'], workspace);

    expect(pool.hasSession('session-plain')).toBe(true);
  });

  it('still refuses a folder that does not exist', async () => {
    const missing = join(workspace, 'does-not-exist');
    await expect(
      pool.startPlanning('session-missing', 'Add a widget', ['claude-code'], missing),
    ).rejects.toThrow(WorkspaceNotFoundError);
  });
});

// Research inside generatePlan/startPlanning can raise an approval and await
// the answer, and that answer arrives over POST /api/approvals/:sessionId —
// which 404s (via pool.hasSession) until the session is registered. Both
// methods used to register only after the awaited call resolved, so the very
// first approval of a session could never be delivered until its 5-minute
// timeout. `Session.prototype.generatePlan`/`startPlanning` are stubbed with a
// deferred promise so the registration ordering can be observed without a
// real planner call.
describe('OrchestratorPool session registration ordering', () => {
  let workspace: string;
  let pool: OrchestratorPool;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'ordewell-pool-'));
    mkdirSync(join(workspace, '.git'));
    pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
  });

  afterEach(() => {
    pool.destroyAll();
    rmSync(workspace, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('registers the session before generatePlan resolves, so a mid-research approval is answerable', async () => {
    let resolvePlan!: (v: LegacyPlanState) => void;
    const deferred = new Promise<LegacyPlanState>((resolve) => { resolvePlan = resolve; });
    vi.spyOn(Session.prototype, 'generatePlan').mockReturnValue(deferred);

    const call = pool.generatePlan('session-inflight', 'Add a widget', ['claude-code'], workspace);
    await Promise.resolve(); // let the mocked call start before we assert

    expect(pool.hasSession('session-inflight')).toBe(true);

    resolvePlan(savedPlan());
    await call;
  });

  it('registers the session before startPlanning resolves, so a mid-research approval is answerable', async () => {
    let resolvePlan!: (v: LegacyPlanState) => void;
    const deferred = new Promise<LegacyPlanState>((resolve) => { resolvePlan = resolve; });
    vi.spyOn(Session.prototype, 'startPlanning').mockReturnValue(deferred);

    const call = pool.startPlanning('session-inflight-2', 'Add a widget', ['claude-code'], workspace);
    await Promise.resolve();

    expect(pool.hasSession('session-inflight-2')).toBe(true);

    resolvePlan(savedPlan());
    await call;
  });
});

describe('OrchestratorPool.cancelPlanning', () => {
  let workspace: string;
  let pool: OrchestratorPool;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'ordewell-pool-'));
    mkdirSync(join(workspace, '.git'));
    pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
  });

  afterEach(() => {
    pool.destroyAll();
    rmSync(workspace, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('stops the planner turn the session holds — the session owns it, the pool only routes', async () => {
    const start = vi.spyOn(Session.prototype, 'startPlanning').mockReturnValue(new Promise<LegacyPlanState>(() => {}));
    const abort = vi.spyOn(Session.prototype, 'abortPlannerTurn').mockReturnValue(true);

    void pool.startPlanning('session-abort', 'Add a widget', ['claude-code'], workspace);
    // A Stop before the turn begins cancels the start instead (see the installed-planner tests).
    await vi.waitFor(() => expect(start).toHaveBeenCalled());

    expect(pool.cancelPlanning('session-abort', undefined)).toBe(true);
    expect(abort.mock.contexts).toEqual([pool.session('session-abort', undefined)]);
  });

  it('is a no-op when nothing is planning for that session', () => {
    expect(pool.cancelPlanning('nobody-home', undefined)).toBe(false);
  });

  it('finds nothing to abort once the turn settles', async () => {
    vi.spyOn(Session.prototype, 'startPlanning').mockResolvedValue(savedPlan());

    await pool.startPlanning('session-settled', 'Add a widget', ['claude-code'], workspace);

    expect(pool.cancelPlanning('session-settled', undefined)).toBe(false);
  });
});

describe('OrchestratorPool isolation messages', () => {
  it('sends isolation_blocked and isolation_handoff to subscribers as they were emitted', () => {
    const pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
    const sent: string[] = [];
    const ws = { OPEN: 1, readyState: 1, send: (data: string) => sent.push(data) };
    pool.subscribe('s1', ws as never);
    const broadcast = (pool as unknown as { broadcast(id: string, workspace: string | undefined, msg: unknown): void }).broadcast.bind(pool);
    const blocked = { type: 'isolation_blocked', reason: 'dirty', message: 'Tracked files have uncommitted changes' };
    const handoff = { type: 'isolation_handoff', branch: 'ordewell/r1/integration', baseRef: 'abc123', landed: [{ taskId: 't1', order: 1, title: 'One' }] };

    broadcast('s1', undefined, blocked);
    broadcast('s1', undefined, handoff);

    const frames = sent.map((s) => JSON.parse(s) as { type: string; stream: string; seq: number }).filter((frame) => frame.type !== 'account_limits');
    expect(frames).toEqual([{ ...blocked, stream: expect.any(String), seq: 1 }, { ...handoff, stream: frames[0].stream, seq: 2 }]);
  });
});

describe('OrchestratorPool run notices', () => {
  let workspace: string;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'ordewell-pool-'));
    mkdirSync(join(workspace, '.git'));
  });

  afterEach(() => rmSync(workspace, { recursive: true, force: true }));

  it('sends a run\'s isolation notice to the session\'s subscribers as a notice frame', async () => {
    const runner = { spawn: vi.fn().mockRejectedValue(new Error('no runner in a test')), stop: vi.fn(), stopAll: vi.fn(), activeCount: 0 };
    const pool = new OrchestratorPool({ accountLimitCollectors: () => [], runner });
    const meta = saveSession(savedPlan(), 'Rate limiting', workspace, 'session-notice');
    pool.adoptSavedSession(meta.id, workspace);
    const sent: string[] = [];
    pool.subscribe(meta.id, { OPEN: 1, readyState: 1, send: (data: string) => sent.push(data) } as never);

    await pool.session(meta.id, undefined).execute({ command: 'run_task', task: 't2' }, { kind: 'user' }).catch(() => undefined);

    const frames = sent.map((s) => JSON.parse(s) as { type: string; level?: string; message?: string });
    expect(frames).toContainEqual(expect.objectContaining({ type: 'notice', level: 'info', message: expect.stringMatching(/workspace root|isolation/i) }));
    pool.destroyAll();
  });
});

describe('OrchestratorPool planning with no enabled runner', () => {
  it('keeps the live session when the runners a new goal names are not enabled', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'ordewell-pool-'));
    mkdirSync(join(workspace, '.git'));
    const pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
    vi.spyOn(Session.prototype, 'startPlanning').mockResolvedValue({} as LegacyPlanState);
    try {
      await pool.startPlanning('s1', 'first', undefined, workspace);
      const live = pool.session('s1', undefined);

      await expect(pool.startPlanning('s1', 'second', ['no-such-runner'], workspace)).rejects.toThrow('None of the requested runners are enabled');

      expect(pool.session('s1', undefined)).toBe(live);
    } finally {
      pool.destroyAll();
      vi.restoreAllMocks();
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
