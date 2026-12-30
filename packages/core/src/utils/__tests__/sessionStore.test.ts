import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fsHelpers from '../fsHelpers';
import { saveSession, listSessions, loadSession, loadSessionPlanState, getLatestSession, deleteSession, readSession, sessionDataDir } from '../sessionStore';
import { canContinue } from '../../services/continuation';
import { sealJson } from '../sessionSeal';
import { createEmptyPlan, createTask, type ResearchLogEntry, type Task } from '../../models/Task';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

import type { ILogger } from '../../interfaces/ILogger';

vi.mock('../fsHelpers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../fsHelpers')>();
  return { ...actual, writeFileAtomic: vi.fn(actual.writeFileAtomic), ensureStateDirIgnored: vi.fn(actual.ensureStateDirIgnored) };
});

const reads = vi.hoisted(() => ({ byFile: new Map<string, number>() }));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      if (typeof args[0] === 'string') reads.byFile.set(args[0], (reads.byFile.get(args[0]) ?? 0) + 1);
      return actual.readFileSync(...args);
    }) as typeof actual.readFileSync,
  };
});

function fakeLogger(): { logger: ILogger; warns: string[] } {
  const warns: string[] = [];
  return {
    warns,
    logger: {
      warn: (_ctx: string, msg: string) => { warns.push(msg); },
    },
  };
}

describe('sessionStore', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('work a listed session\'s run landed that no branch of the user\'s has', () => {
    const id = 'session-5555555555555555';
    const saved = (record: Record<string, unknown>, run: Record<string, unknown> = {}) => saveSession({
      ...createEmptyPlan(), runners: ['claude-code'], tasks: [],
      isolation: { resolvers: {}, run: { id: 'r1', session: id, repos: [], tasks: { t1: { taskId: 't1', order: 1, title: 'One', branch: 'b', workspace: '/w', status: 'merged', repos: { '.': { linked: [], changed: true } }, ...record } }, ...run } },
    } as unknown as Parameters<typeof saveSession>[0], 'Goal', tmpDir, id);
    const listed = () => listSessions(tmpDir).find((s) => s.id === id)?.unmerged;

    it('is said by the list, and never saved with it', () => {
      expect(saved({}).unmerged).toBeUndefined();
      expect(listed()).toBe(true);
      expect(loadSession(id, tmpDir)!.meta.unmerged).toBeUndefined();
    });

    it('is said with how far the run came where it was cut off, and never saved with it', () => {
      saveSession({
        ...createEmptyPlan(), runners: ['claude-code'],
        tasks: [createTask({ id: 't1', order: 1, title: 'One', status: 'completed', verdict: { outcome: 'pass', reason: '', checks: [], decidedAt: '' } }), createTask({ id: 't2', order: 2, title: 'Two', status: 'in_progress' })],
        isolation: { resolvers: {}, run: { id: 'r1', session: id, repos: [], tasks: { t1: { taskId: 't1', order: 1, title: 'One', branch: 'b', workspace: '/w', status: 'merged', repos: { '.': { linked: [], changed: true } } } } } },
      } as unknown as Parameters<typeof saveSession>[0], 'Goal', tmpDir, id);
      expect(listSessions(tmpDir).find((s) => s.id === id)?.interrupted).toBe('1 of 2 passed, interrupted');
      expect(loadSession(id, tmpDir)!.meta.interrupted).toBeUndefined();
      saved({});
      expect(listSessions(tmpDir).find((s) => s.id === id)?.interrupted).toBeUndefined();
    });

    it('is listed all the same where the plan\'s tasks cannot be read', () => {
      saved({});
      const dir = path.join(tmpDir, '.ordewell', 'sessions');
      const file = path.join(dir, fs.readdirSync(dir).find((name) => name.endsWith('.json'))!);
      const session = JSON.parse(fs.readFileSync(file, 'utf-8')) as { plan: { tasks: unknown } };
      for (const tasks of [null, [null], 7]) {
        session.plan.tasks = tasks;
        fs.writeFileSync(file, JSON.stringify(session));
        expect(listed()).toBe(true);
      }
    });

    it.each<[string, Record<string, unknown>, Record<string, unknown>?]>([
      ['is in the user\'s branch', { inHead: true }],
      ['changed nothing', { repos: { '.': { linked: [], changed: false } } }],
      ['never landed', { status: 'failed' }],
      ['is another session\'s', {}, { session: 'session-6666666666666666' }],
      ['is a child plan\'s, its root\'s to settle', {}, { stateRoot: '/elsewhere' }],
    ])('is none where the work %s', (_what, record, run) => {
      saved(record, run);
      expect(listed()).toBeUndefined();
    });
  });

  // First-run review round 2, F5: a plan keeps 'approved' after its run, so the list cannot tell a finished one by it.
  describe('the status a session is listed with', () => {
    const run = (statuses: Task['status'][]) => ({
      ...createEmptyPlan(), runners: ['claude-code'], status: 'approved' as const, generatedAt: '2026-01-01T00:00:00.000Z',
      tasks: statuses.map((status, i) => ({ ...createTask({ id: `t${i + 1}`, order: i + 1, title: `Task ${i + 1}`, prompt: 'p' }), status })),
    });

    it('is completed once every task of a run plan is done or skipped', () => {
      expect(saveSession(run(['completed', 'skipped']), 'Goal', tmpDir, 'session-4444444444444444').status).toBe('completed');
      expect(listSessions(tmpDir).find((s) => s.id === 'session-4444444444444444')?.status).toBe('completed');
    });

    it('stays as the plan says while a task is still to run or failed', () => {
      expect(saveSession(run(['completed', 'in_progress']), 'Goal', tmpDir, 'session-5555555555555555').status).toBe('approved');
      expect(saveSession(run(['completed', 'failed']), 'Goal', tmpDir, 'session-6666666666666666').status).toBe('approved');
      expect(saveSession({ ...run(['completed']), status: 'draft' }, 'Goal', tmpDir, 'session-7777777777777777').status).toBe('draft');
    });
  });

  describe('the state directory\'s ignore file', () => {
    it('is checked once per directory, not on every save', () => {
      const plan = { ...createEmptyPlan(), runners: ['claude-code'], tasks: [], generatedAt: '2026-01-01T00:00:00.000Z' };

      for (let i = 0; i < 3; i++) saveSession(plan, 'Goal', tmpDir, 'session-3333333333333333');

      expect(fs.existsSync(path.join(tmpDir, '.ordewell', '.gitignore'))).toBe(true);
      expect(vi.mocked(fsHelpers.ensureStateDirIgnored).mock.calls.filter(([dir]) => dir === tmpDir)).toHaveLength(1);
    });
  });

  describe('a session\'s research log', () => {
    const entry = (id: string) => ({ id, tool: 'Read', args: 'a.ts', timestamp: '2026-01-01T00:00:00.000Z' }) as unknown as ResearchLogEntry;
    const sessionsDir = () => path.join(tmpDir, '.ordewell', 'sessions');
    const logFile = (id: string) => path.join(sessionsDir(), id, 'research-log.json');
    const sessionFile = () => path.join(sessionsDir(), fs.readdirSync(sessionsDir()).find((f) => f.endsWith('.json'))!);
    const planWith = (researchLog?: ResearchLogEntry[]) => ({ ...createEmptyPlan(), runners: ['claude-code'], tasks: [], generatedAt: '2026-01-01T00:00:00.000Z', researchLog });

    it('is kept out of the session file and comes back with the session', () => {
      const plan = planWith([entry('r1'), entry('r2')]);

      const { id } = saveSession(plan, 'Goal', tmpDir);

      expect(fs.readFileSync(sessionFile(), 'utf-8')).not.toContain('r1');
      expect(loadSession(id, tmpDir)!.plan.researchLog).toEqual(plan.researchLog);
      expect(plan.researchLog).toHaveLength(2);
    });

    it('is written once however many saves carry it, and again when it changes', () => {
      const plan = planWith([entry('r1')]);
      const { id } = saveSession(plan, 'Goal', tmpDir, 'session-aaaaaaaaaaaaaaaa');
      const written = fs.statSync(logFile(id)).ino;

      saveSession({ ...plan, status: 'approved' }, 'Goal', tmpDir, id);
      expect(fs.statSync(logFile(id)).ino).toBe(written);

      plan.researchLog = [...plan.researchLog!, entry('r2')];
      saveSession(plan, 'Goal', tmpDir, id);
      expect(loadSession(id, tmpDir)!.plan.researchLog).toEqual([entry('r1'), entry('r2')]);
    });

    it('is not written again by a save whose log is a new array of the entries it already holds', () => {
      const id = 'session-ffffffffffffffff';
      const [r1, r2] = [entry('r1'), entry('r2')];
      saveSession(planWith([r1, r2]), 'Goal', tmpDir, id);
      const before = fs.statSync(logFile(id));

      // A planner turn that added no research still builds its log afresh.
      saveSession(planWith([r1, r2]), 'Goal', tmpDir, id);

      const after = fs.statSync(logFile(id));
      expect(after.ino).toBe(before.ino);
      expect(after.mtimeMs).toBe(before.mtimeMs);
    });

    it('is written when a new array adds one entry, and again when the entries change order', () => {
      const id = 'session-1111111111111111';
      const [r1, r2, r3] = [entry('r1'), entry('r2'), entry('r3')];
      saveSession(planWith([r1, r2]), 'Goal', tmpDir, id);

      saveSession(planWith([r1, r2, r3]), 'Goal', tmpDir, id);
      expect(loadSession(id, tmpDir)!.plan.researchLog).toEqual([r1, r2, r3]);

      saveSession(planWith([r3, r1, r2]), 'Goal', tmpDir, id);
      expect(loadSession(id, tmpDir)!.plan.researchLog).toEqual([r3, r1, r2]);
    });

    it('keeps what it held when a write fails, and writes again at the next save', () => {
      const id = 'session-2222222222222222';
      const [r1, r2] = [entry('r1'), entry('r2')];
      saveSession(planWith([r1]), 'Goal', tmpDir, id);
      const crash = vi.mocked(fsHelpers.writeFileAtomic).mockImplementationOnce(() => { throw new Error('crash'); });
      expect(() => saveSession(planWith([r1, r2]), 'Goal', tmpDir, id)).toThrow('crash');
      crash.mockClear();
      expect(JSON.parse(fs.readFileSync(logFile(id), 'utf-8'))).toEqual([r1]);

      saveSession(planWith([r1, r2]), 'Goal', tmpDir, id);

      expect(loadSession(id, tmpDir)!.plan.researchLog).toEqual([r1, r2]);
    });

    it('writes nothing for a session with none', () => {
      const { id } = saveSession(planWith(), 'Goal', tmpDir);

      expect(fs.existsSync(logFile(id))).toBe(false);
      expect(loadSession(id, tmpDir)!.plan.researchLog).toBeUndefined();
    });

    it('goes when the plan drops it', () => {
      const { id } = saveSession(planWith([entry('r1')]), 'Goal', tmpDir);

      saveSession(planWith(), 'Goal', tmpDir, id);

      expect(loadSession(id, tmpDir)!.plan.researchLog ?? []).toEqual([]);
    });

    it('does not bring back the plan before it when a session drops its log a second time', () => {
      const id = 'session-dddddddddddddddd';
      saveSession(planWith([entry('r1')]), 'Goal', tmpDir, id);
      saveSession(planWith(), 'Goal', tmpDir, id);
      saveSession(planWith([entry('r2')]), 'Goal', tmpDir, id);

      saveSession(planWith(), 'Goal', tmpDir, id);

      expect(loadSession(id, tmpDir)!.plan.researchLog ?? []).toEqual([]);
    });

    it('is written again when a log returns to a file that has held another since', () => {
      const id = 'session-eeeeeeeeeeeeeeee';
      const returning = planWith([entry('r1')]);
      saveSession(returning, 'Goal', tmpDir, id);
      saveSession(planWith([entry('r2')]), 'Goal', tmpDir, id);

      saveSession(returning, 'Goal', tmpDir, id);

      expect(loadSession(id, tmpDir)!.plan.researchLog).toEqual([entry('r1')]);
    });

    it('is written again for a session given the same log under a new id, as a fork is', () => {
      const plan = planWith([entry('r1')]);
      saveSession(plan, 'Goal', tmpDir, 'session-aaaaaaaaaaaaaaaa');

      saveSession(plan, 'Goal', tmpDir, 'session-bbbbbbbbbbbbbbbb');

      expect(loadSession('session-bbbbbbbbbbbbbbbb', tmpDir)!.plan.researchLog).toEqual([entry('r1')]);
    });

    it('still reads a pretty-printed file that holds its own log, and moves it out at the next save', () => {
      const plan = planWith([entry('old')]);
      const id = 'session-cccccccccccccccc';
      fs.mkdirSync(sessionsDir(), { recursive: true });
      fs.writeFileSync(path.join(sessionsDir(), '2026-01-01T00-00-00_goal_cccccccc.json'), JSON.stringify({
        meta: { id, goal: 'Goal', runners: ['claude-code'], taskCount: 0, status: plan.status, createdAt: plan.generatedAt, updatedAt: plan.generatedAt },
        plan,
      }, null, 2));

      const loaded = loadSession(id, tmpDir)!;
      expect(loaded.plan.researchLog).toEqual([entry('old')]);

      saveSession(loaded.plan, 'Goal', tmpDir, id);
      expect(fs.readFileSync(sessionFile(), 'utf-8')).not.toContain('old');
      expect(loadSession(id, tmpDir)!.plan.researchLog).toEqual([entry('old')]);
    });

    it('that will not parse costs the log, said so, and not the session', () => {
      const { id } = saveSession(planWith([entry('r1')]), 'Goal', tmpDir);
      fs.writeFileSync(logFile(id), '{ not json');
      const { logger, warns } = fakeLogger();

      expect(loadSession(id, tmpDir, logger)!.plan.researchLog).toBeUndefined();

      expect(warns.join()).toContain('research log');
    });

    it('goes with its session', () => {
      const { id } = saveSession(planWith([entry('r1')]), 'Goal', tmpDir);

      deleteSession(id, tmpDir);

      expect(fs.existsSync(logFile(id))).toBe(false);
    });
  });

  describe('saveSession', () => {
    it('writes a session file and returns meta with runners array', () => {
      const plan = createEmptyPlan();
      plan.runners = ['claude-code', 'opencode'];
      plan.tasks = [];
      plan.generatedAt = new Date().toISOString();

      const meta = saveSession(plan, 'Test goal', tmpDir);

      expect(meta.goal).toBe('Test goal');
      expect(meta.runners).toEqual(['claude-code', 'opencode']);

      const loaded = loadSession(meta.id, tmpDir);
      expect(loaded).not.toBeNull();
      expect(loaded!.plan.runners).toEqual(['claude-code', 'opencode']);
    });

    it('writes the file compact, on one line', () => {
      const plan = { ...createEmptyPlan(), runners: ['claude-code'], tasks: [createTask({ id: 't1', order: 1, title: 'One', prompt: 'x' })] };

      const { id } = saveSession(plan, 'Goal', tmpDir);

      const [file] = fs.readdirSync(path.join(tmpDir, '.ordewell', 'sessions')).filter((f) => f.endsWith('.json'));
      expect(fs.readFileSync(path.join(tmpDir, '.ordewell', 'sessions', file), 'utf-8')).not.toContain('\n');
      expect(loadSession(id, tmpDir)!.plan.tasks.map((t) => t.id)).toEqual(['t1']);
    });

    it('keeps a script task\'s outside-the-checkout mark, and reads a mark that is not true as none (ADR-0020)', () => {
      const watch = createTask({ id: 's1', order: 1, title: 'Watch CI', type: 'script', commands: [['gh', 'run', 'watch']], outsideCheckout: true });
      const garbled = { ...createTask({ id: 's2', order: 2, title: 'Push', type: 'script', commands: [['git', 'push']] }), outsideCheckout: 'yes' } as unknown as Task;
      const plan = { ...createEmptyPlan(), runners: ['claude-code'], tasks: [watch, garbled] };

      const { id } = saveSession(plan, 'Goal', tmpDir);

      const [kept, other] = loadSession(id, tmpDir)!.plan.tasks;
      expect(kept).toMatchObject({ id: 's1', type: 'script', outsideCheckout: true });
      expect(other.outsideCheckout).toBeUndefined();
    });

    it('drops the plan\'s retired fields', () => {
      const task = { ...createTask({ id: 't1', order: 1, title: 'One', prompt: 'x' }), researchWait: true };
      const plan = { ...createEmptyPlan(), runners: ['claude-code'], tasks: [task], researchBudget: 3 };

      const { id } = saveSession(plan, 'Goal', tmpDir);

      const raw = fs.readFileSync(path.join(tmpDir, '.ordewell', 'sessions', fs.readdirSync(path.join(tmpDir, '.ordewell', 'sessions')).find((f) => f.endsWith('.json'))!), 'utf-8');
      expect(raw).not.toContain('researchBudget');
      expect(raw).not.toContain('researchWait');
      expect(loadSession(id, tmpDir)!.plan.tasks[0].title).toBe('One');
    });

    it('keeps two sessions apart that share a goal and a creation second', () => {
      const plan = { ...createEmptyPlan(), runners: ['claude-code'], tasks: [], generatedAt: '2026-01-01T00:00:00.000Z' };

      saveSession(plan, 'Same goal', tmpDir, 'session-aaaaaaaaaaaaaaaa');
      saveSession(plan, 'Same goal', tmpDir, 'session-bbbbbbbbbbbbbbbb');

      expect(listSessions(tmpDir).map((m) => m.id).sort()).toEqual(['session-aaaaaaaaaaaaaaaa', 'session-bbbbbbbbbbbbbbbb']);
    });

    // What a fork or a rewind relies on: writing the new session never rewrites the one it came from.
    it('leaves another session\'s file byte for byte when a session with the same goal is saved beside it', () => {
      const plan = { ...createEmptyPlan(), runners: ['claude-code'], tasks: [], generatedAt: '2026-01-01T00:00:00.000Z' };
      const sessionsDir = path.join(tmpDir, '.ordewell', 'sessions');
      saveSession(plan, 'Same goal', tmpDir, 'session-aaaaaaaaaaaaaaaa');
      const [original] = fs.readdirSync(sessionsDir);
      const bytes = fs.readFileSync(path.join(sessionsDir, original));

      saveSession({ ...plan, conversationHistory: [] }, 'Same goal', tmpDir, 'session-bbbbbbbbbbbbbbbb');

      expect(fs.readFileSync(path.join(sessionsDir, original)).equals(bytes)).toBe(true);
    });

    it('replaces the file whole on every save, so a crash mid-write cannot empty it', () => {
      const plan = { ...createEmptyPlan(), runners: ['claude-code'], tasks: [], generatedAt: '2026-01-01T00:00:00.000Z' };
      const meta = saveSession(plan, 'Same goal', tmpDir);
      const sessionsDir = path.join(tmpDir, '.ordewell', 'sessions');
      const [file] = fs.readdirSync(sessionsDir);
      // Big, as an NTFS file id is past what a Number holds exactly: two ids a record apart can round to one.
      const before = fs.statSync(path.join(sessionsDir, file), { bigint: true }).ino;

      saveSession({ ...plan, status: 'approved' }, 'Same goal', tmpDir, meta.id);

      // A write in place truncates first; a rename swaps the file in one step.
      const after = fs.statSync(path.join(sessionsDir, file), { bigint: true });
      expect(after.ino).not.toBe(before);
      expect(fs.readdirSync(sessionsDir)).toEqual([file]);
      expect(loadSession(meta.id, tmpDir)!.plan.status).toBe('approved');
    });

    it('moves a session file it cannot parse aside instead of silently dropping it from every list', () => {
      const plan = { ...createEmptyPlan(), runners: ['claude-code'], tasks: [], generatedAt: '2026-01-01T00:00:00.000Z' };
      const kept = saveSession(plan, 'Kept', tmpDir);
      const sessionsDir = path.join(tmpDir, '.ordewell', 'sessions');
      fs.writeFileSync(path.join(sessionsDir, '2026-01-02T00-00-00_torn.json'), '{"meta":{"id":"sess');

      const { logger, warns } = fakeLogger();
      const sessions = listSessions(tmpDir, logger);

      expect(sessions.map((s) => s.id)).toEqual([kept.id]);
      const files = fs.readdirSync(sessionsDir);
      expect(files.some((f) => f.endsWith('.json') && f.includes('torn'))).toBe(false);
      expect(files.filter((f) => f.includes('torn') && f.endsWith('.corrupt'))).toHaveLength(1);
      expect(warns.some((w) => w.includes('moved aside'))).toBe(true);
    });

    it('rewrites a session saved under the older file name instead of leaving a duplicate', () => {
      const plan = { ...createEmptyPlan(), runners: ['claude-code'], tasks: [], generatedAt: '2026-01-01T00:00:00.000Z' };
      const sessionsDir = path.join(tmpDir, '.ordewell', 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });
      const legacy = path.join(sessionsDir, '2026-01-01T00-00-00_same-goal_session-.json');
      fs.writeFileSync(legacy, JSON.stringify({ meta: { id: 'session-aaaaaaaaaaaaaaaa', goal: 'Same goal', runners: ['claude-code'], taskCount: 0, status: 'draft', createdAt: plan.generatedAt, updatedAt: plan.generatedAt }, plan }));

      saveSession({ ...plan, status: 'approved' }, 'Same goal', tmpDir, 'session-aaaaaaaaaaaaaaaa');

      expect(fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json'))).toHaveLength(1);
      expect(loadSession('session-aaaaaaaaaaaaaaaa', tmpDir)!.plan.status).toBe('approved');
    });

    // A draft whose first turn died, then planned again under the same id with a new goal and a new creation time.
    it('keeps one file for one id when a later save changes its goal and creation time', () => {
      const id = 'session-0f1e2d3c4b5a6978';
      const sessionsDir = path.join(tmpDir, '.ordewell', 'sessions');
      const draft = { ...createEmptyPlan(), runners: ['claude-code'], tasks: [], generatedAt: '2026-12-05T08:37:08.976Z' };
      saveSession(draft, 'We recently shipped the desktop app', tmpDir, id);

      const approved = {
        ...createEmptyPlan(), runners: ['claude-code'], status: 'approved' as const, generatedAt: '2026-12-05T08:41:52.120Z',
        tasks: [createTask({ id: 't1', order: 1, title: 'One', prompt: 'x' })],
      };
      saveSession(approved, 'Quick note on the session bar', tmpDir, id);

      expect(listSessions(tmpDir).map((m) => [m.id, m.goal, m.taskCount])).toEqual([[id, 'Quick note on the session bar', 1]]);
      expect(loadSession(id, tmpDir)!.plan.tasks.map((t) => t.id)).toEqual(['t1']);
      expect(fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json'))).toHaveLength(1);
    });

    // As older versions left it: the stale draft's name sorts first.
    it('reads two files holding one id as the newer, lists it once, and collapses them at the next save', () => {
      const id = 'session-7a6b5c4d3e2f1a0b';
      const sessionsDir = path.join(tmpDir, '.ordewell', 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });
      const meta = { id, runners: ['claude-code'], status: 'draft' };
      const stale = { ...createEmptyPlan(), runners: ['claude-code'], tasks: [], generatedAt: '2026-12-05T08:37:08.976Z' };
      fs.writeFileSync(path.join(sessionsDir, '2026-12-05T08-37-08_we-recently_7a6b5c4d.json'), JSON.stringify({
        meta: { ...meta, goal: 'We recently…', taskCount: 0, createdAt: stale.generatedAt, updatedAt: '2026-12-05T08:37:09.000Z' }, plan: stale,
      }));
      const current = { ...createEmptyPlan(), runners: ['claude-code'], status: 'approved' as const, generatedAt: '2026-12-05T08:41:52.120Z', tasks: [createTask({ id: 't1', order: 1, title: 'One', prompt: 'x' })] };
      fs.writeFileSync(path.join(sessionsDir, '2026-12-05T08-41-52_quick-note_7a6b5c4d.json'), JSON.stringify({
        meta: { ...meta, goal: 'Quick note…', taskCount: 1, status: 'approved', createdAt: current.generatedAt, updatedAt: '2026-12-05T08:45:00.000Z' }, plan: current,
      }));

      expect(listSessions(tmpDir).map((m) => [m.id, m.goal])).toEqual([[id, 'Quick note…']]);
      const loaded = loadSession(id, tmpDir)!;
      expect(loaded.plan.tasks.map((t) => t.id)).toEqual(['t1']);

      saveSession(loaded.plan, loaded.meta.goal, tmpDir, id);

      expect(fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json'))).toEqual(['2026-12-05T08-41-52_quick-note_7a6b5c4d.json']);
      expect(loadSession(id, tmpDir)!.plan.tasks.map((t) => t.id)).toEqual(['t1']);
    });

    it('deletes the newer of two files holding one id, and the other with it', () => {
      const id = 'session-1b2c3d4e5f6a7b8c';
      const sessionsDir = path.join(tmpDir, '.ordewell', 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });
      for (const [name, updatedAt] of [['2026-12-05T08-37-08_a_1b2c3d4e.json', '2026-12-05T08:37:09.000Z'], ['2026-12-05T08-41-52_b_1b2c3d4e.json', '2026-12-05T08:45:00.000Z']]) {
        fs.writeFileSync(path.join(sessionsDir, name), JSON.stringify({
          meta: { id, goal: name, runners: ['claude-code'], taskCount: 0, status: 'draft', createdAt: updatedAt, updatedAt }, plan: { ...createEmptyPlan(), runners: ['claude-code'] },
        }));
      }

      expect(deleteSession(id, tmpDir)).toBe(true);

      expect(fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json'))).toEqual([]);
      expect(listSessions(tmpDir)).toEqual([]);
    });
  });

  describe('state-directory ignore file', () => {
    /** Every path under `dir`, relative and sorted, with its contents. */
    function tree(dir: string): Record<string, string> {
      const out: Record<string, string> = {};
      const walk = (abs: string, rel: string): void => {
        for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const childAbs = path.join(abs, entry.name);
          const childRel = rel ? `${rel}/${entry.name}` : entry.name;
          if (entry.isDirectory()) walk(childAbs, childRel);
          else out[childRel] = fs.readFileSync(childAbs, 'utf-8');
        }
      };
      walk(dir, '');
      return out;
    }

    function planFixture() {
      const plan = createEmptyPlan();
      plan.runners = ['claude-code'];
      plan.tasks = [];
      plan.generatedAt = new Date().toISOString();
      return plan;
    }

    it('writes the state directory ignore file on first save', () => {
      saveSession(planFixture(), 'Goal', tmpDir);

      expect(fs.readFileSync(path.join(tmpDir, '.ordewell', '.gitignore'), 'utf-8')).toBe('*\n!skills/\n!skills/**\n');
    });

    it('creates and modifies nothing outside the state directory', () => {
      fs.writeFileSync(path.join(tmpDir, '.gitignore'), 'node_modules/\ndist/\n');
      fs.writeFileSync(path.join(tmpDir, 'README.md'), 'hello');

      saveSession(planFixture(), 'Goal', tmpDir);

      const after = tree(tmpDir);
      const outside = Object.keys(after).filter((p) => !p.startsWith('.ordewell/'));
      expect(outside.sort()).toEqual(['.gitignore', 'README.md']);
      expect(after['.gitignore']).toBe('node_modules/\ndist/\n');
      expect(after['README.md']).toBe('hello');
    });

    it('is idempotent and never overwrites a customised ignore file', () => {
      saveSession(planFixture(), 'First', tmpDir);

      const ignorePath = path.join(tmpDir, '.ordewell', '.gitignore');
      fs.writeFileSync(ignorePath, '# mine: commit the plans, ignore the rest\nsessions/\n');

      saveSession(planFixture(), 'Second', tmpDir);
      saveSession(planFixture(), 'Third', tmpDir);

      expect(fs.readFileSync(ignorePath, 'utf-8')).toBe('# mine: commit the plans, ignore the rest\nsessions/\n');
    });
  });

  describe('listSessions', () => {
    it('rejects old sessions with scalar runner at meta level', () => {
      const sessionsDir = path.join(tmpDir, '.ordewell', 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });
      const oldSession = {
        meta: { id: 'old-id', goal: 'old', runner: 'claude-code', taskCount: 1, status: 'draft', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
        plan: { tasks: [], generatedAt: new Date().toISOString(), status: 'draft', runners: [], lastUpdated: new Date().toISOString() },
      };
      fs.writeFileSync(path.join(sessionsDir, 'old.json'), JSON.stringify(oldSession));

      const { logger, warns } = fakeLogger();
      const sessions = listSessions(tmpDir, logger);

      expect(sessions).toHaveLength(0);
      expect(warns.some(w => w.includes('older version'))).toBe(true);
    });

    it('rejects old sessions with scalar runner at plan level', () => {
      const sessionsDir = path.join(tmpDir, '.ordewell', 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });
      const oldSession = {
        meta: { id: 'old-id2', goal: 'old', runners: [], taskCount: 1, status: 'draft', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
        plan: { tasks: [], generatedAt: new Date().toISOString(), status: 'draft', runner: 'claude-code', lastUpdated: new Date().toISOString() },
      };
      fs.writeFileSync(path.join(sessionsDir, 'old2.json'), JSON.stringify(oldSession));

      const { logger, warns } = fakeLogger();
      const sessions = listSessions(tmpDir, logger);

      expect(sessions).toHaveLength(0);
      expect(warns.some(w => w.includes('older version'))).toBe(true);
    });

    it('loads valid sessions with runners array', () => {
      const plan = createEmptyPlan();
      plan.runners = ['opencode'];
      saveSession(plan, 'valid', tmpDir);

      const { logger, warns } = fakeLogger();
      const sessions = listSessions(tmpDir, logger);

      expect(sessions).toHaveLength(1);
      expect(sessions[0].runners).toEqual(['opencode']);
      expect(warns).toHaveLength(0);
    });

    it('leaves a file it could not read alone instead of calling the session corrupt', () => {
      const plan = createEmptyPlan();
      plan.runners = ['claude-code'];
      const kept = saveSession(plan, 'valid', tmpDir);
      const sessionsDir = path.join(tmpDir, '.ordewell', 'sessions');
      // A directory named like a session fails readFileSync with EISDIR: an I/O
      // error, not unparseable content, and no reason to hide the file.
      fs.mkdirSync(path.join(sessionsDir, 'unreadable.json'));

      const { logger, warns } = fakeLogger();
      const sessions = listSessions(tmpDir, logger);

      expect(sessions.map((s) => s.id)).toEqual([kept.id]);
      expect(fs.existsSync(path.join(sessionsDir, 'unreadable.json'))).toBe(true);
      expect(fs.readdirSync(sessionsDir).some((f) => f.endsWith('.corrupt'))).toBe(false);
      expect(warns.some((w) => w.includes('unreadable.json') && w.includes('skipping'))).toBe(true);
    });

    it('never returns an undefined entry for a JSON file that is not a session', () => {
      const plan = createEmptyPlan();
      plan.runners = ['claude-code'];
      const kept = saveSession(plan, 'valid', tmpDir);
      const sessionsDir = path.join(tmpDir, '.ordewell', 'sessions');
      fs.writeFileSync(path.join(sessionsDir, 'broken.json'), '{}');

      const sessions = listSessions(tmpDir, fakeLogger().logger);

      expect(sessions.map((s) => s.id)).toEqual([kept.id]);
      expect(sessions.every((s) => s !== undefined)).toBe(true);
    });
  });

  describe('loadSession', () => {
    // Written before subagent entries and planner usage existed (#47).
    it('loads a session saved without subagent or usage fields unchanged', () => {
      const plan = {
        tasks: [],
        generatedAt: '2026-05-01T10:00:00.000Z',
        status: 'draft',
        runners: ['claude-code'],
        lastUpdated: '2026-05-01T10:05:00.000Z',
        researchLog: [
          { id: 'up-1', type: 'user_prompt', content: 'add a cache', timestamp: '2026-05-01T10:00:00.000Z' },
          { id: 'rs-1', tool: 'read_file', args: '{"path":"a.ts"}', result: 'x', success: true, outcome: 'success', toolCallId: 'c1', timestamp: '2026-05-01T10:01:00.000Z' },
        ],
        conversationHistory: [{ role: 'user', content: 'add a cache', timestamp: '2026-05-01T10:00:00.000Z' }],
      };
      const sessionsDir = path.join(tmpDir, '.ordewell', 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });
      const meta = { id: 'session-0123456789abcdef', goal: 'add a cache', runners: ['claude-code'], taskCount: 0, status: 'draft', createdAt: plan.generatedAt, updatedAt: plan.lastUpdated };
      // Sealed as this machine's Ordewell writes it: the older shape, not a file from elsewhere.
      fs.writeFileSync(path.join(sessionsDir, 'older.json'), sealJson(JSON.stringify({ meta, plan })));

      expect(loadSession(meta.id, tmpDir)!.plan).toEqual(plan);
    });

    it('goes to the file named for the session without opening the others', () => {
      const { id } = saveSession(createEmptyPlan(), 'Goal', tmpDir);
      fs.writeFileSync(path.join(tmpDir, '.ordewell', 'sessions', '0-sorts-first.json'), '{ not json');
      const { logger, warns } = fakeLogger();

      expect(loadSession(id, tmpDir, logger)?.meta.id).toBe(id);

      expect(warns).toEqual([]);
    });

    it('keeps subagent entries and planner usage across a save and a load', () => {
      const plan = {
        ...createEmptyPlan(),
        runners: ['claude-code'],
        tasks: [],
        researchLog: [
          { id: 'rs-1', tool: 'grep' as const, args: '{}', result: '', success: true, outcome: 'success' as const, subagentId: 'sa-1', timestamp: '2026-05-01T10:01:00.000Z' },
          { id: 'sa-1-log', type: 'subagent' as const, subagentId: 'sa-1', brief: 'find the cache', outcome: 'done' as const, digest: 'in src/cache.ts', usage: { inputTokens: 900 }, timestamp: '2026-05-01T10:02:00.000Z' },
        ],
        plannerUsage: { totals: { inputTokens: 1500, outputTokens: 200, reportedCost: { USD: 0.02 } }, bySubagent: { 'sa-1': { inputTokens: 900 } }, lastPromptTokens: 600, contextWindow: 200000 },
      };
      const meta = saveSession(plan, 'goal', tmpDir);

      const loaded = loadSession(meta.id, tmpDir)!.plan;
      expect(loaded.researchLog).toEqual(plan.researchLog);
      expect(loaded.plannerUsage).toEqual(plan.plannerUsage);
    });

    it('brings an ADR-0013 isolation record to the repo-group shape', () => {
      const plan = { ...createEmptyPlan(), runners: ['claude-code'], tasks: [] };
      // As this platform writes a workspace root: the migration joins the repo onto it natively.
      const app = path.resolve('/work/app');
      const legacyIsolation = {
        run: {
          id: 'r1', workspaceRoot: app, baseRef: 'abc', baseBranch: 'main', integrationBranch: 'ordewell/r1/integration',
          tasks: { t1: { taskId: 't1', order: 1, title: 'T1', branch: 'ordewell/r1/1-t1', worktree: '/wt/1', status: 'kept', linked: ['.env'] } },
        },
        resolvers: {},
      };
      const meta = saveSession(plan as Parameters<typeof saveSession>[0], 'goal', tmpDir);
      const file = fs.readdirSync(path.join(tmpDir, '.ordewell', 'sessions'))[0];
      const filePath = path.join(tmpDir, '.ordewell', 'sessions', file);
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      raw.plan.isolation = legacyIsolation;
      // Written back by hand, the file no longer carries this machine's seal: its record is marked as one this machine did not write.
      fs.writeFileSync(filePath, JSON.stringify(raw));

      expect(loadSession(meta.id, tmpDir)!.plan.isolation).toEqual({
        run: {
          id: 'r1', session: meta.id, workspaceRoot: app, shared: [], sharedRepos: [],
          repos: [{ path: '.', root: app, baseRef: 'abc', baseBranch: 'main', integrationBranch: 'ordewell/r1/integration' }],
          tasks: { t1: { taskId: 't1', order: 1, title: 'T1', branch: 'ordewell/r1/1-t1', workspace: '/wt/1', status: 'kept', repos: { '.': { worktree: '/wt/1', linked: ['.env'] } }, foreign: true } },
        },
        resolvers: {},
      });
    });

    it('names a run saved before runs named their session after the session whose file holds it, and keeps one already named', () => {
      const run = (session?: string) => ({ id: 'runaaaa1', ...(session ? { session } : {}), workspaceRoot: tmpDir, repos: [], shared: [], sharedRepos: [], tasks: {} });
      const plan = (session?: string) => ({ ...createEmptyPlan(), runners: ['claude-code'], tasks: [], isolation: { run: run(session), resolvers: {} } }) as Parameters<typeof saveSession>[0];
      saveSession(plan(), 'mine', tmpDir, 'session-aaaa0001');
      saveSession(plan('session-aaaa0001'), 'a copy', tmpDir, 'session-bbbb0002');

      expect(loadSession('session-aaaa0001', tmpDir)!.plan.isolation?.run.session).toBe('session-aaaa0001');
      expect(loadSession('session-bbbb0002', tmpDir)!.plan.isolation?.run.session).toBe('session-aaaa0001');
    });

    it('reads a run as saved for a reader that adopts nothing: a pre-upgrade one stays unnamed, a named one keeps its name', () => {
      const run = (session?: string) => ({ id: 'runaaaa1', ...(session ? { session } : {}), workspaceRoot: tmpDir, repos: [], shared: [], sharedRepos: [], tasks: {} });
      const plan = (session?: string) => ({ ...createEmptyPlan(), runners: ['claude-code'], tasks: [], isolation: { run: run(session), resolvers: {} } }) as Parameters<typeof saveSession>[0];
      saveSession(plan(), 'mine', tmpDir, 'session-aaaa0001');
      saveSession(plan('session-aaaa0001'), 'a copy', tmpDir, 'session-bbbb0002');

      expect(readSession('session-aaaa0001', tmpDir)!.plan.isolation?.run.session).toBeUndefined();
      expect(readSession('session-bbbb0002', tmpDir)!.plan.isolation?.run.session).toBe('session-aaaa0001');
    });

    it('names no session on a pre-upgrade run another session\'s file holds too, whichever holder is loaded', () => {
      const run = { id: 'runaaaa1', workspaceRoot: tmpDir, repos: [], shared: [], sharedRepos: [], tasks: {} };
      const plan = () => ({ ...createEmptyPlan(), runners: ['claude-code'], tasks: [], isolation: { run: structuredClone(run), resolvers: {} } }) as Parameters<typeof saveSession>[0];
      saveSession(plan(), 'mine', tmpDir, 'session-aaaa0001');
      saveSession(plan(), 'a reload copy', tmpDir, 'session-yyyy0003');

      expect(loadSession('session-aaaa0001', tmpDir)!.plan.isolation?.run.session).toBeUndefined();
      expect(loadSession('session-yyyy0003', tmpDir)!.plan.isolation?.run.session).toBeUndefined();
    });

    it('reads its own file once when it asks who else holds a pre-upgrade run, and every other session file once', () => {
      const run = { id: 'runaaaa1', workspaceRoot: tmpDir, repos: [], shared: [], sharedRepos: [], tasks: {} };
      const plan = () => ({ ...createEmptyPlan(), runners: ['claude-code'], tasks: [], isolation: { run: structuredClone(run), resolvers: {} } }) as Parameters<typeof saveSession>[0];
      saveSession(plan(), 'mine', tmpDir, 'session-aaaa0001');
      saveSession({ ...createEmptyPlan(), runners: ['claude-code'], tasks: [] }, 'another', tmpDir, 'session-bbbb0002');
      const sessionsDir = path.join(tmpDir, '.ordewell', 'sessions');
      const [own, other] = ['_aaaa0001.json', '_bbbb0002.json'].map((ending) => path.join(sessionsDir, fs.readdirSync(sessionsDir).find((f) => f.endsWith(ending))!));
      reads.byFile.clear();

      expect(loadSession('session-aaaa0001', tmpDir)!.plan.isolation?.run.session).toBe('session-aaaa0001');
      expect(reads.byFile.get(own)).toBe(1);
      expect(reads.byFile.get(other)).toBe(1);
    });

    it('returns null for old sessions with scalar runner at meta level', () => {
      const sessionsDir = path.join(tmpDir, '.ordewell', 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });
      const oldSession = {
        meta: { id: 'reject-me', goal: 'old', runner: 'claude-code', taskCount: 1, status: 'draft', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
        plan: { tasks: [], generatedAt: new Date().toISOString(), status: 'draft', runners: [], lastUpdated: new Date().toISOString() },
      };
      fs.writeFileSync(path.join(sessionsDir, 'reject.json'), JSON.stringify(oldSession));

      const { logger, warns } = fakeLogger();
      const result = loadSession('reject-me', tmpDir, logger);

      expect(result).toBeNull();
      expect(warns.some(w => w.includes('older version'))).toBe(true);
    });

    it('returns null for old sessions with scalar runner at plan level', () => {
      const sessionsDir = path.join(tmpDir, '.ordewell', 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });
      const oldSession = {
        meta: { id: 'reject-me2', goal: 'old', runners: [], taskCount: 1, status: 'draft', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
        plan: { tasks: [], generatedAt: new Date().toISOString(), status: 'draft', runner: 'opencode', lastUpdated: new Date().toISOString() },
      };
      fs.writeFileSync(path.join(sessionsDir, 'reject2.json'), JSON.stringify(oldSession));

      const { logger, warns } = fakeLogger();
      const result = loadSession('reject-me2', tmpDir, logger);

      expect(result).toBeNull();
      expect(warns.some(w => w.includes('older version'))).toBe(true);
    });

    it('loads valid session with runners array', () => {
      const plan = createEmptyPlan();
      plan.runners = ['opencode'];
      const meta = saveSession(plan, 'load me', tmpDir);

      const result = loadSession(meta.id, tmpDir);

      expect(result).not.toBeNull();
      expect(result!.plan.runners).toEqual(['opencode']);
      expect(result!.meta.runners).toEqual(['opencode']);
    });
  });

  describe('getLatestSession', () => {
    it('skips old sessions and returns the latest valid one', () => {
      const sessionsDir = path.join(tmpDir, '.ordewell', 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });

      const oldSession = {
        meta: { id: 'oldest', goal: 'old', runner: 'claude-code', taskCount: 1, status: 'draft', createdAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-01T00:00:00.000Z' },
        plan: { tasks: [], generatedAt: '2020-01-01T00:00:00.000Z', status: 'draft', runners: [], lastUpdated: '2020-01-01T00:00:00.000Z' },
      };
      fs.writeFileSync(path.join(sessionsDir, '1_old_oldest.json'), JSON.stringify(oldSession));

      const plan = createEmptyPlan();
      plan.runners = ['claude-code', 'opencode'];
      saveSession(plan, 'newer', tmpDir);

      const { logger } = fakeLogger();
      const result = getLatestSession(tmpDir, logger);

      expect(result).not.toBeNull();
      expect(result!.meta.runners).toEqual(['claude-code', 'opencode']);
    });
  });

  describe('deleteSession', () => {
    it('deletes a saved session', () => {
      const plan = createEmptyPlan();
      const meta = saveSession(plan, 'delete me', tmpDir);

      expect(loadSession(meta.id, tmpDir)).not.toBeNull();

      const result = deleteSession(meta.id, tmpDir);
      expect(result).toBe(true);
      expect(loadSession(meta.id, tmpDir)).toBeNull();
    });

    it('returns false for nonexistent session', () => {
      expect(deleteSession('no-such-id', tmpDir)).toBe(false);
    });

    it('removes nothing for an id in another letter case', ({ skip }) => {
      const { id } = saveSession(createEmptyPlan(), 'keep me', tmpDir, 'session-0a1b2c');
      const log = path.join(sessionDataDir(id, tmpDir), 'tasks', 't1', '1.jsonl');
      fs.mkdirSync(path.dirname(log), { recursive: true });
      fs.writeFileSync(log, 'what the task did\n');
      const otherCase = id.toUpperCase();
      skip(!fs.existsSync(sessionDataDir(otherCase, tmpDir)), 'this disk tells letter case apart, so the other id names no folder');

      expect(deleteSession(otherCase, tmpDir)).toBe(false);

      expect(fs.existsSync(log) && fs.readFileSync(log, 'utf-8')).toBe('what the task did\n');
      expect(listSessions(tmpDir).map((s) => s.id)).toEqual([id]);
      expect(deleteSession(id, tmpDir)).toBe(true);
      expect(fs.existsSync(sessionDataDir(id, tmpDir))).toBe(false);
    });

    it('removes a data folder left with no session file when given its exact id', () => {
      const dir = sessionDataDir('session-0a1b2c', tmpDir);
      fs.mkdirSync(path.join(dir, 'tasks'), { recursive: true });

      expect(deleteSession('session-0a1b2c', tmpDir)).toBe(false);

      expect(fs.existsSync(dir)).toBe(false);
    });
  });

  describe('loadSessionPlanState', () => {
    it('loads and migrates a session to planning phase PlanState', () => {
      const plan = createEmptyPlan();
      plan.tasks = [];
      plan.runners = ['claude-code'];
      plan.conversationHistory = [
        { role: 'user', content: 'build feature X', timestamp: new Date().toISOString() },
      ];
      const meta = saveSession(plan, 'test plan', tmpDir);

      const result = loadSessionPlanState(meta.id, tmpDir);
      expect(result).not.toBeNull();
      expect(result!.plan.phase).toBe('planning');
      expect(result!.meta.goal).toBe('test plan');
      if (result!.plan.phase === 'planning') {
        expect(result!.plan.pendingTasks).toEqual([]);
      }
    });

    it('loads and migrates a session with completed tasks to executing phase', () => {
      const plan = createEmptyPlan();
      plan.tasks = [
        createTask({ id: 'done', title: 'Done task', status: 'completed' }),
        createTask({ id: 'todo', title: 'Todo task', status: 'pending' }),
      ];
      plan.runners = ['opencode'];
      plan.status = 'running';
      const meta = saveSession(plan, 'executing session', tmpDir);

      const result = loadSessionPlanState(meta.id, tmpDir);
      expect(result).not.toBeNull();
      expect(result!.plan.phase).toBe('executing');
      if (result!.plan.phase === 'executing') {
        expect(result!.plan.executionLog).toHaveLength(1);
        expect(result!.plan.executionLog[0].id).toBe('done');
        expect(result!.plan.executionLog[0].status).toBe('completed');
        expect(result!.plan.pendingTasks).toHaveLength(1);
        expect(result!.plan.pendingTasks[0].id).toBe('todo');
      }
    });

    it('returns null for nonexistent session', () => {
      const result = loadSessionPlanState('no-such-id', tmpDir);
      expect(result).toBeNull();
    });

    it('preserves queuedMessages as history in migrated PlanState', () => {
      const plan = createEmptyPlan();
      plan.queuedMessages = [
        { id: 'qm1', text: 'add more tests', timestamp: '2024-01-01T00:00:00.000Z' },
      ];
      plan.tasks = [];
      plan.status = 'draft';
      const meta = saveSession(plan, 'history test', tmpDir);

      const result = loadSessionPlanState(meta.id, tmpDir);
      expect(result).not.toBeNull();
      expect(result!.plan.history.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('round-trips saved runner sessions for tasks and subtasks without a transport record', () => {
    const plan = createEmptyPlan();
    plan.tasks = [{ ...createTask({
      id: 't1', title: 'Parent', status: 'completed',
      subtasks: [{ ...createTask({ id: 't2', title: 'Child', status: 'failed' }), runnerSessionId: 'child-session' }],
    }), runnerSessionId: 'parent-session' }];
    const saved = saveSession(plan, 'Goal', tmpDir);

    const task = loadSession(saved.id, tmpDir)!.plan.tasks[0];

    expect(task.runnerSessionId).toBe('parent-session');
    expect(task.subtasks![0].runnerSessionId).toBe('child-session');
    expect(canContinue(task)).toBe(true);
    expect(canContinue(task.subtasks![0])).toBe(true);
    expect(JSON.stringify(task)).not.toContain('transport');
  });

  it('moves a thinking effort saved on the task onto its model, subtasks included, keeping one the model already has', () => {
    const plan = createEmptyPlan();
    const legacy = (task: Task, effort: string) => ({ ...task, thinkingEffort: effort }) as Task;
    plan.tasks = [legacy(createTask({
      id: 't1', title: 'Parent', assignedModel: { modelId: 'opus', modelLabel: 'Opus' },
      subtasks: [legacy(createTask({ id: 't2', title: 'Child', assignedModel: { modelId: 'opus', modelLabel: 'Opus', thinkingEffort: 'low' } }), 'high')],
    }), 'high')];
    const saved = saveSession(plan, 'Goal', tmpDir);

    const [task] = loadSession(saved.id, tmpDir)!.plan.tasks;

    expect(task.assignedModel?.thinkingEffort).toBe('high');
    expect(task.subtasks[0].assignedModel?.thinkingEffort).toBe('low');
    expect(task).not.toHaveProperty('thinkingEffort');
    expect(task.subtasks[0]).not.toHaveProperty('thinkingEffort');
  });

  describe('a session saved while the terminal transport existed', () => {
    const FIXTURE = path.join(__dirname, 'fixtures', 'terminal-transport-session.json');

    function loadFixture() {
      const sessionsDir = path.join(tmpDir, '.ordewell', 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });
      fs.copyFileSync(FIXTURE, path.join(sessionsDir, 'session-0f1e2d3c4b5a6978.json'));
      return loadSession('session-0f1e2d3c4b5a6978', tmpDir)!;
    }

    it('drops what a task said about running in a terminal, subtasks included', () => {
      const [t1, t2, t3] = loadFixture().plan.tasks;

      expect(t1).not.toHaveProperty('transport');
      expect(t2).not.toHaveProperty('runnerSessionId');
      expect(t2.subtasks![0]).not.toHaveProperty('runnerSessionId');
      expect(t2).not.toHaveProperty('transport');
      expect(t2.subtasks![0]).not.toHaveProperty('transport');
      expect(t3).not.toHaveProperty('transport');
      expect(JSON.stringify(loadFixture().plan)).not.toMatch(/"terminal"|fallback/);
      expect(t1.runnerSessionId).toBe('sess-1');
    });

    it('drops the completion marker id every task carried then, subtasks included', () => {
      expect(JSON.stringify(loadFixture().plan)).not.toContain('completionMarker');
    });

    it('keeps a structured task continuable, and leaves a terminal one to Retry', () => {
      const [t1, t2] = loadFixture().plan.tasks;

      expect(canContinue(t1)).toBe(true);
      expect(canContinue(t2)).toBe(false);
    });
  });
});

describe('attempt usage persistence', () => {
  it('round-trips ledgers, models, wall time and unknown measures in a saved plan', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-usage-'));
    try {
      const plan = createEmptyPlan();
      plan.tasks = [createTask({ attemptUsage: [
        { attempt: 1, runner: 'codex', startedAt: '2026-10-11T10:00:00Z', endedAt: '2026-10-11T10:00:05Z', wallTimeMs: 5000, totals: { inputTokens: 10 }, byModel: [{ source: 'codex', model: 'a', totals: { inputTokens: 10 } }] },
        { attempt: 2, runner: 'codex', startedAt: '2026-10-11T11:00:00Z', wallTimeMs: 0, totals: {}, byModel: [] },
      ] })];
      const meta = saveSession(plan, 'Usage', dir);
      const restored = loadSession(meta.id, dir)!;
      expect(restored.plan.tasks[0].attemptUsage).toEqual(plan.tasks[0].attemptUsage);
      expect(restored.plan.tasks[0].attemptUsage?.[1].totals).not.toHaveProperty('reportedCost');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
