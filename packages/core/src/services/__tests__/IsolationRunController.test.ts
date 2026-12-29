import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { IsolationRunController, refusedNotice, type IsolationRunListener } from '../IsolationRunController';
import { createTask, type Task } from '../../models/Task';
import type { IsolationOutcome } from '../../interfaces/IWorktreeIsolation';
import { fakeConfig, FakeWorktreeIsolation, removeDir } from '../../testing';
import { PlanEditError } from '../PlanEditError';
import { PrepareFailedError } from '../isolationRecord';
import { fakeNotification } from './sessionTestKit';

function setup(isolation = new FakeWorktreeIsolation(), sessionId?: string, actsForUser?: () => boolean) {
  const listener: IsolationRunListener = {
    changed: vi.fn(),
    blocked: vi.fn(),
    handoff: vi.fn(),
    closed: vi.fn(),
    ended: vi.fn(),
    notice: vi.fn(), resolversEnded: vi.fn(), branchRepairEnded: vi.fn(), tookIn: vi.fn(),
  };
  const notifications = fakeNotification();
  /** Tasks the plan has live: an attempt running, or in progress or waiting on the user. */
  const live = new Set<string>();
  const runs = new IsolationRunController({ isolation, config: fakeConfig(), notifications, workspaceRoot: () => '/repo', listener, liveTasks: () => live, landedOn: () => [], ...(sessionId ? { sessionId: () => sessionId } : {}), ...(actsForUser ? { actsForUser } : {}) });
  return { runs, isolation, listener, notifications, live };
}

const task = (id: string, order: number): Task =>
  createTask({ id, order, title: `Task ${id}`, prompt: `do ${id}` });

const ops = (isolation: FakeWorktreeIsolation) => isolation.calls.map((c) => c.op);

describe('IsolationRunController', () => {
  describe('open', () => {
    it('refuses an activation interrupted during the last git shortfall check', async () => {
      const { runs, isolation } = setup();
      let checked!: () => void;
      const gate = new Promise<void>((resolve) => { checked = resolve; });
      const shortfall = vi.spyOn(isolation, 'gitShortfall').mockImplementation(async () => { await gate; return null; });

      const deciding = runs.decide(async () => undefined);
      await vi.waitFor(() => expect(shortfall).toHaveBeenCalledOnce());
      runs.interrupt();
      checked();

      expect(await deciding).toBe('interrupted');
      expect(runs.isOpen).toBe(false);
    });

    it('does not reopen an activation interrupted as its newly minted record is reported', async () => {
      const { runs, isolation, listener } = setup();
      vi.mocked(listener.changed).mockImplementationOnce(() => runs.interrupt());

      expect(await runs.decide(async () => undefined)).toBe('interrupted');
      expect(runs.isOpen).toBe(false);
      expect(ops(isolation)).not.toContain('sweep');
    });

    it('does not reopen a run closed while its isolation assessment was in flight', async () => {
      const { runs, isolation } = setup();
      let assessed!: () => void;
      const gate = new Promise<void>((resolve) => { assessed = resolve; });
      vi.spyOn(isolation, 'isActive').mockImplementation(async () => { await gate; return { active: true }; });

      const deciding = runs.decide(async () => undefined);
      await runs.close();
      assessed();

      expect(await deciding).toBe('closed');
      expect(runs.isOpen).toBe(false);
      expect(ops(isolation)).not.toContain('startRun');
    });

    it('reports a stop after that close as the interruption it is', async () => {
      const { runs, isolation } = setup();
      let assessed!: () => void;
      const gate = new Promise<void>((resolve) => { assessed = resolve; });
      vi.spyOn(isolation, 'isActive').mockImplementation(async () => { await gate; return { active: true }; });

      const deciding = runs.decide(async () => undefined);
      await runs.close();
      runs.interrupt();
      assessed();

      expect(await deciding).toBe('interrupted');
      expect(ops(isolation)).not.toContain('startRun');
    });

    it('mints an isolated run once and reports it as a change', async () => {
      const { runs, isolation, listener } = setup();

      expect(await runs.decide(async () => undefined)).toEqual({ epoch: 1, mode: 'isolated' });
      expect(await runs.decide(async () => undefined)).toEqual({ epoch: 1, mode: 'isolated' });

      expect(runs.isOpen).toBe(true);
      expect(runs.isolating).toBe(true);
      expect(runs.planIsolation?.run.id).toBe('run1');
      expect(ops(isolation).filter((op) => op === 'startRun')).toHaveLength(1);
      expect(listener.changed).toHaveBeenCalled();
      expect(runs.planIsolation?.resolvers).toEqual({});
    });

    it('says what the git on this machine holds back, once however many runs open', async () => {
      const isolation = new FakeWorktreeIsolation();
      isolation.gitShortfallText = 'Ordewell needs git 2.38 or newer.';
      const { runs, listener } = setup(isolation);

      await runs.decide(async () => undefined);
      runs.close();
      await runs.decide(async () => undefined);

      expect(vi.mocked(listener.notice).mock.calls.filter(([, message]) => message.includes('git 2.38'))).toEqual([['warn', 'Ordewell needs git 2.38 or newer.']]);
    });

    it('decides once for starts that race each other', async () => {
      const { runs, isolation } = setup();

      await Promise.all([runs.decide(async () => undefined), runs.decide(async () => undefined)]);

      expect(ops(isolation).filter((op) => op === 'isActive')).toHaveLength(1);
    });

    it('opens a shared run with a notice where the workspace cannot isolate', async () => {
      const isolation = new FakeWorktreeIsolation();
      isolation.availability = { active: false, reason: 'not-git' };
      const { runs, listener, notifications } = setup(isolation);

      expect(await runs.decide(async () => undefined)).toEqual({ epoch: 1, mode: 'shared' });

      expect(runs.isOpen).toBe(true);
      expect(runs.isolating).toBe(false);
      expect(runs.planIsolation).toBeNull();
      expect(notifications.info).toHaveBeenCalledWith(expect.stringContaining('Not a git repository'));
      expect(listener.notice).toHaveBeenCalledWith('info', expect.stringContaining('Not a git repository'));
    });

    it('continues an adopted run that holds work instead of minting a new one', async () => {
      const { runs: first } = setup();
      await first.decide(async () => undefined);
      await first.attemptCwd(task('t1', 1), 'fresh', first.decision);
      await first.release('t1', { keep: true });
      const saved = first.planIsolation;

      const { runs, isolation } = setup();
      await runs.adopt(saved);
      await runs.decide(async () => undefined);

      expect(runs.planIsolation?.run.id).toBe('run1');
      expect(ops(isolation)).toContain('pruneOrphans');
      expect(ops(isolation)).not.toContain('startRun');
    });
  });

  describe('adopting a record another session made (ADR-0049)', () => {
    async function savedBy(sessionId?: string) {
      const { runs } = setup(new FakeWorktreeIsolation(), sessionId);
      await runs.decide(async () => undefined);
      await runs.attemptCwd(task('t1', 1), 'fresh', runs.decision);
      await runs.release('t1', { keep: true });
      return structuredClone(runs.planIsolation!);
    }

    it('names the session that minted the run on its record', async () => {
      expect((await savedBy('session-a')).run.session).toBe('session-a');
    });

    it('takes over a record of its own session, pruning what a crash left', async () => {
      const { runs, isolation } = setup(new FakeWorktreeIsolation(), 'session-a');
      expect(await runs.adopt(await savedBy('session-a'))).toBe('unchanged');
      expect(runs.planIsolation?.run.id).toBe('run1');
      expect(ops(isolation)).toContain('pruneOrphans');
    });

    it('asks git nothing of another session\'s record, holds none of it, and says why', async () => {
      const { runs, isolation, notifications } = setup(new FakeWorktreeIsolation(), 'session-b');
      expect(await runs.adopt(await savedBy('session-a'), 'run0')).toBe('changed');
      expect(runs.planIsolation).toBeNull();
      expect(runs.view()).toBeNull();
      expect(runs.mergedRun).toBe('run0');
      expect(isolation.calls).toEqual([]);
      expect(notifications.info).toHaveBeenCalledWith(expect.stringContaining('copied from another session'));
    });

    it('mints a run of its own after another session\'s record, discarding nothing of it', async () => {
      const { runs, isolation } = setup(new FakeWorktreeIsolation(), 'session-b');
      await runs.adopt(await savedBy('session-a'));
      await runs.decide(async () => undefined);
      expect(ops(isolation)).not.toContain('discard');
      expect(runs.planIsolation?.run.session).toBe('session-b');
    });

    it('asks git nothing of a record that names no session, holds none of it, and says why', async () => {
      const legacy = await savedBy();
      expect(legacy.run.session).toBeUndefined();
      const { runs, isolation, notifications } = setup(new FakeWorktreeIsolation(), 'session-b');
      expect(await runs.adopt(legacy)).toBe('changed');
      expect(isolation.calls).toEqual([]);
      expect(runs.planIsolation).toBeNull();
      expect(notifications.info).toHaveBeenCalledWith(expect.stringContaining('could not tell which session'));
    });

    it('takes a record naming no session as its own when it has no id to tell', async () => {
      const { runs, isolation } = setup(new FakeWorktreeIsolation());
      await runs.adopt(await savedBy());
      expect(ops(isolation)).toContain('pruneOrphans');
      expect(runs.planIsolation?.run.id).toBe('run1');
    });
  });

  describe('attemptCwd', () => {
    it('keeps a repair in its existing worktree when a resumed run shares the checkout', async () => {
      const { runs, isolation } = setup();
      const t1 = task('t1', 1);
      await runs.decide(async () => undefined);
      await runs.attemptCwd(t1, 'fresh', runs.decision);
      runs.planIsolation!.run.tasks.t1.status = 'conflict';
      runs.interrupt();
      isolation.availability = { active: false, reason: 'disabled' };
      await runs.decide(async () => undefined);

      expect(await runs.attemptCwd(t1, 'repair', runs.decision)).toEqual({ cwd: '/fake-worktrees/run1/1-t1', worktree: true });
    });

    it('gives an attempt in an isolated run the worktree prepared for it', async () => {
      const { runs } = setup();
      await runs.decide(async () => undefined);

      expect(await runs.attemptCwd(task('t1', 1), 'fresh', runs.decision)).toEqual({ cwd: '/fake-worktrees/run1/1-t1', worktree: true, workspace: '/fake-worktrees/run1/1-t1' });
      expect(runs.taskIsolation('t1')).toMatchObject({ state: 'active' });
    });

    it("prepares a read-only task's worktree as one that lands nothing (ADR-0046)", async () => {
      const { runs } = setup();
      await runs.decide(async () => undefined);

      expect(await runs.attemptCwd(task('t1', 1), 'readOnly', runs.decision)).toMatchObject({ cwd: '/fake-worktrees/run1/1-t1', worktree: true });
      expect(runs.planIsolation!.run.tasks.t1.readOnly).toBe(true);
      await runs.attemptCwd(task('t2', 2), 'fresh', runs.decision);
      expect(runs.planIsolation!.run.tasks.t2.readOnly).toBeUndefined();
    });

    it('says where the last attempt\'s work was kept when preparing the next one fails', async () => {
      const { runs, isolation, notifications } = setup();
      await runs.decide(async () => undefined);
      const kept = { repo: '.', branch: 'ordewell-preserved/run1/1-t1', commit: 'abcdef0123456789', task: { taskId: 't1', order: 1, title: 'Task t1' } };
      vi.spyOn(isolation, 'prepare').mockRejectedValueOnce(new PrepareFailedError(new Error('git worktree failed: x'), [kept]));

      await expect(runs.attemptCwd(task('t1', 1), 'fresh', runs.decision)).rejects.toThrow('git worktree failed: x');

      expect(notifications.warn).toHaveBeenCalledWith(expect.stringContaining('ordewell-preserved/run1/1-t1'));
    });

    it('gives an attempt in a shared run the workspace root', async () => {
      const isolation = new FakeWorktreeIsolation();
      isolation.availability = { active: false, reason: 'disabled' };
      const { runs } = setup(isolation);
      await runs.decide(async () => undefined);

      expect(await runs.attemptCwd(task('t1', 1), 'fresh', runs.decision)).toEqual({ cwd: '/repo', worktree: false });
      expect(isolation.taskIdsFor('prepare')).toEqual([]);
    });

    it('says a task diff is unattributable only in a run decided shared, and not yet recorded in an isolated one', async () => {
      const shared = new FakeWorktreeIsolation();
      shared.availability = { active: false, reason: 'disabled' };
      const sharedRuns = setup(shared).runs;
      expect(await sharedRuns.taskDiff('t1', {})).toMatchObject({ available: false, cause: 'no-run' });
      await sharedRuns.decide(async () => undefined);
      expect(await sharedRuns.taskDiff('t1', {})).toMatchObject({ available: false, cause: 'not-attributable', reason: expect.stringContaining('shares the checkout') });

      const { runs } = setup();
      await runs.decide(async () => undefined);
      const before = await runs.taskDiff('t1', {});
      expect(before).toMatchObject({ available: false, cause: 'no-record' });
      expect(before.available === false && before.reason).not.toMatch(/shar/i);
    });

    it('reopens the kept worktree for a conflict repair', async () => {
      const { runs, isolation } = setup();
      await runs.decide(async () => undefined);
      const t1 = task('t1', 1);
      await runs.attemptCwd(t1, 'fresh', runs.decision);
      runs.planIsolation!.run.tasks.t1.status = 'conflict';

      expect(await runs.attemptCwd(t1, 'repair', runs.decision)).toEqual({ cwd: '/fake-worktrees/run1/1-t1', worktree: true });
      expect(isolation.taskIdsFor('reopen')).toEqual(['t1']);
    });

    it('reports copied paths once per run, not once per task', async () => {
      const isolation = new FakeWorktreeIsolation();
      isolation.copied = ['.env'];
      const { runs, listener } = setup(isolation);
      await runs.decide(async () => undefined);

      await runs.attemptCwd(task('t1', 1), 'fresh', runs.decision);
      await runs.attemptCwd(task('t2', 2), 'fresh', runs.decision);

      expect(vi.mocked(listener.notice).mock.calls.filter(([, m]) => m.includes('.env'))).toHaveLength(1);
    });

    it('warns once per run for each repository whose setup command failed, naming it and the cause', async () => {
      const isolation = new FakeWorktreeIsolation();
      isolation.setupFailed = [{ repo: 'site', detail: 'Command failed: npm ci\nnpm error code EUSAGE\nnpm error more' }];
      const { runs, listener } = setup(isolation);
      await runs.decide(async () => undefined);

      await runs.attemptCwd(task('t1', 1), 'fresh', runs.decision);
      await runs.attemptCwd(task('t2', 2), 'fresh', runs.decision);

      const warnings = vi.mocked(listener.notice).mock.calls.filter(([, m]) => m.includes('setup command'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0][0]).toBe('warn');
      expect(warnings[0][1]).toMatch(/failed in repository `site`, .*default links instead: npm error code EUSAGE$/);
    });
  });

  describe('blocked run', () => {
    it('parks the start on a dirty tree and hands it back once stashed', async () => {
      const isolation = new FakeWorktreeIsolation();
      isolation.availability = { active: false, reason: 'dirty', repos: ['api'] };
      const { runs, listener } = setup(isolation);
      const resume = vi.fn(async () => undefined);

      expect(await runs.decide(resume)).toBe('blocked');
      expect(runs.blocked).toBe(true);
      expect(runs.decided).toBe(false);
      expect(listener.blocked).toHaveBeenCalledWith(['api']);

      expect(await runs.continueBlocked('stash')).toBe(resume);
      expect(runs.blocked).toBe(false);
      expect(ops(isolation)).toContain('stash');
      expect(listener.notice).toHaveBeenCalledWith('info', expect.stringContaining('Stashed your uncommitted changes in api'));
      expect(resume).not.toHaveBeenCalled();

      expect(await runs.decide(resume)).toEqual({ epoch: 1, mode: 'isolated' });
      expect(runs.isolating).toBe(true);
    });

    it('opens a shared run when the user goes on without isolation', async () => {
      const isolation = new FakeWorktreeIsolation();
      isolation.availability = { active: false, reason: 'dirty' };
      const { runs } = setup(isolation);
      const resume = vi.fn(async () => undefined);
      await runs.decide(resume);

      expect(await runs.continueBlocked('shared')).toBe(resume);

      expect(runs.isOpen).toBe(true);
      expect(runs.isolating).toBe(false);
      expect(ops(isolation)).not.toContain('stash');
    });

    it('keeps the choice open when the stash fails', async () => {
      const isolation = new FakeWorktreeIsolation();
      isolation.availability = { active: false, reason: 'dirty' };
      const { runs } = setup(isolation);
      const resume = vi.fn(async () => undefined);
      await runs.decide(resume);
      isolation.stash = async () => { throw new Error('git stash failed'); };

      await expect(runs.continueBlocked('stash')).rejects.toThrow('git stash failed');

      expect(runs.blocked).toBe(true);
      expect(await runs.continueBlocked('shared')).toBe(resume);
    });

    it('has nothing to continue without a parked start', async () => {
      const { runs } = setup();
      expect(await runs.continueBlocked('stash')).toBeNull();
    });

    it('says how to get stashed changes back when an interrupt lands while the stash runs', async () => {
      const isolation = new FakeWorktreeIsolation();
      isolation.availability = { active: false, reason: 'dirty', repos: ['api'] };
      const { runs, listener } = setup(isolation);
      await runs.decide(async () => undefined);
      let stashed!: () => void;
      const gate = new Promise<void>((resolve) => { stashed = resolve; });
      const stash = isolation.stash.bind(isolation);
      isolation.stash = async (root) => { await gate; return stash(root); };

      const continuing = runs.continueBlocked('stash');
      runs.interrupt();
      stashed();

      expect(await continuing).toBeNull();
      expect(listener.notice).toHaveBeenCalledWith('info', expect.stringContaining('`git stash pop` in each brings them back'));
    });

    describe('at Act', () => {
      const dirtyGroup = (): FakeWorktreeIsolation => {
        const isolation = new FakeWorktreeIsolation();
        isolation.availability = {
          active: false, reason: 'dirty', repos: ['api', 'web'],
          fromHead: { layout: { repos: ['api', 'web'], shared: ['notes.md'] }, dirtyFiles: { api: 2, web: 1 } },
        };
        return isolation;
      };

      it('starts isolated from committed HEAD instead of parking, saying once which repos were dirty', async () => {
        const { runs, isolation, listener } = setup(dirtyGroup(), undefined, () => true);
        const resume = vi.fn(async () => undefined);

        expect(await runs.decide(resume)).toEqual({ epoch: 1, mode: 'isolated' });
        expect(runs.isolating).toBe(true);
        expect(runs.blocked).toBe(false);
        expect(listener.blocked).not.toHaveBeenCalled();
        expect(ops(isolation)).toContain('startRun');
        expect(ops(isolation)).not.toContain('stash');
        const said = vi.mocked(listener.notice).mock.calls.filter(([, m]) => m.includes('committed HEAD'));
        expect(said).toEqual([['info', expect.stringContaining('uncommitted changes in api (2 tracked files), web (1 tracked file)')]]);
      });

      it('tells the planner the run isolates, in the layout a run from HEAD has', async () => {
        const { runs } = setup(dirtyGroup(), undefined, () => true);
        expect(await runs.plannerLayout()).toEqual({ repos: ['api', 'web'], shared: ['notes.md'] });
      });

      it('below Act parks the start and tells the planner the run does not isolate, as before', async () => {
        const { runs, listener } = setup(dirtyGroup(), undefined, () => false);
        expect(await runs.plannerLayout()).toBe(false);
        expect(await runs.decide(async () => undefined)).toBe('blocked');
        expect(listener.blocked).toHaveBeenCalledWith(['api', 'web']);
        expect(vi.mocked(listener.notice).mock.calls.filter(([, m]) => m.includes('committed HEAD'))).toEqual([]);
      });

      it('a git status that failed in any repo still shares the root', async () => {
        const isolation = new FakeWorktreeIsolation();
        isolation.availability = { active: false, reason: 'not-git' };
        const { runs } = setup(isolation, undefined, () => true);
        expect(await runs.decide(async () => undefined)).toEqual({ epoch: 1, mode: 'shared' });
        expect(await runs.plannerLayout()).toBe(false);
      });
    });

    it('drops the parked start on an interrupt', async () => {
      const isolation = new FakeWorktreeIsolation();
      isolation.availability = { active: false, reason: 'dirty' };
      const { runs } = setup(isolation);
      await runs.decide(async () => undefined);

      runs.interrupt();

      expect(runs.blocked).toBe(false);
    });
  });

  describe('close', () => {
    it('hands an isolated run over and keeps its record for review', async () => {
      const { runs, listener } = setup();
      await runs.decide(async () => undefined);
      const t1 = task('t1', 1);
      await runs.attemptCwd(t1, 'fresh', runs.decision);
      runs.planIsolation!.run.tasks.t1.status = 'merged';

      await runs.close();

      expect(runs.isOpen).toBe(false);
      expect(listener.handoff).toHaveBeenCalledWith(expect.objectContaining({ landed: [expect.objectContaining({ taskId: 't1' })] }));
      expect(runs.planIsolation).not.toBeNull();
    });

    it('closes a shared run without a handoff', async () => {
      const isolation = new FakeWorktreeIsolation();
      isolation.availability = { active: false, reason: 'disabled' };
      const { runs, listener } = setup(isolation);
      await runs.decide(async () => undefined);

      await runs.close();

      expect(runs.isOpen).toBe(false);
      expect(listener.handoff).not.toHaveBeenCalled();
    });

    it('keeps a run the scheduler still drives open through an interrupt that asks it to', async () => {
      const { runs } = setup();
      await runs.decide(async () => undefined);

      runs.interrupt({ keepOpen: true });
      expect(runs.isOpen).toBe(true);

      runs.interrupt();
      expect(runs.isOpen).toBe(false);
    });

    it('does not reopen a run a Stop interrupted while its activation was in flight', async () => {
      const isolation = new FakeWorktreeIsolation();
      let assessed!: () => void;
      const gate = new Promise<void>((resolve) => { assessed = resolve; });
      const isActive = isolation.isActive.bind(isolation);
      isolation.isActive = async (root) => { await gate; return isActive(root); };
      const { runs } = setup(isolation);

      const deciding = runs.decide(async () => undefined);
      runs.interrupt();
      assessed();

      expect(await deciding).toBe('interrupted');
      expect(runs.isOpen).toBe(false);
      expect(runs.decided).toBe(false);
    });

    it('lets the next run decide afresh after an interrupted activation', async () => {
      const isolation = new FakeWorktreeIsolation();
      let assessed!: () => void;
      const gate = new Promise<void>((resolve) => { assessed = resolve; });
      const isActive = isolation.isActive.bind(isolation);
      isolation.isActive = async (root) => { await gate; return isActive(root); };
      const { runs } = setup(isolation);

      const stale = runs.decide(async () => undefined);
      runs.interrupt();
      const next = runs.decide(async () => undefined);
      assessed();

      expect(await stale).toBe('interrupted');
      expect(await next).toEqual({ epoch: 2, mode: 'isolated' });
      expect(runs.isolating).toBe(true);
    });

    it('an activation interrupted while minting neither installs its run nor leaves it behind', async () => {
      const isolation = new FakeWorktreeIsolation();
      let minted!: () => void;
      const gate = new Promise<void>((resolve) => { minted = resolve; });
      const startRun = isolation.startRun.bind(isolation);
      let mints = 0;
      isolation.startRun = async (root) => {
        const run = await startRun(root);
        if (++mints === 1) await gate;
        return run;
      };
      const discarded: string[] = [];
      const discard = isolation.discard.bind(isolation);
      isolation.discard = async (run, opts) => { discarded.push(run.id); return discard(run, opts); };
      const { runs } = setup(isolation);

      const stale = runs.decide(async () => undefined);
      await vi.waitFor(() => expect(mints).toBe(1));
      runs.interrupt();
      expect(await runs.decide(async () => undefined)).toEqual({ epoch: 2, mode: 'isolated' });
      expect(runs.planIsolation?.run.id).toBe('run2');
      minted();

      expect(await stale).toBe('interrupted');
      expect(runs.planIsolation?.run.id).toBe('run2');
      expect(runs.isolating).toBe(true);
      expect(discarded).toEqual(['run1']);
    });

    it('forgets a settled run once everything merged into the checked-out branch', async () => {
      const { runs, listener } = setup();
      await runs.decide(async () => undefined);
      await runs.attemptCwd(task('t1', 1), 'fresh', runs.decision);
      await runs.integrate(task('t1', 1));
      await runs.close();
      expect(listener.closed).not.toHaveBeenCalled();

      expect(await runs.merge()).toEqual({ outcome: 'merged' });

      expect(listener.closed).toHaveBeenCalledTimes(1);
      expect(listener.ended).toHaveBeenCalledTimes(1);
      expect(runs.planIsolation).toBeNull();
      expect(runs.planIsolation).toBeNull();
    });
  });

  describe('clearing a run up never takes live or unlanded work', () => {
    /** A closed run: t1 landed, t2 started and was left as its attempt ended. */
    async function closedRun(t2: 'kept' | 'active') {
      const env = setup();
      await env.runs.decide(async () => undefined);
      await env.runs.attemptCwd(task('t1', 1), 'fresh', env.runs.decision);
      await env.runs.integrate(task('t1', 1));
      await env.runs.attemptCwd(task('t2', 2), 'fresh', env.runs.decision);
      if (t2 === 'kept') await env.runs.release('t2', { keep: true });
      env.runs.interrupt();
      return env;
    }

    it('keeps the run after Merge all while a task still holds work that has not landed', async () => {
      const { runs, isolation, listener, notifications } = await closedRun('kept');

      expect(await runs.merge()).toEqual({ outcome: 'merged' });

      expect(ops(isolation)).not.toContain('discard');
      expect(runs.taskIsolation('t2')).toMatchObject({ state: 'kept' });
      expect(listener.ended).not.toHaveBeenCalled();
      expect(notifications.info).toHaveBeenCalledWith('The run is not cleared up: Task "Task t2" holds work that has not landed, so its worktree stays, and so do the run\'s branches.');
    });

    it('clears the run after Merge all when a kept worktree holds nothing the user\'s branch lacks', async () => {
      const { runs, isolation, listener } = await closedRun('kept');
      // Clean, unleased, and its tip in the user's branch: a stopped attempt that left nothing.
      isolation.unmergedWork = new Set();

      expect(await runs.merge()).toEqual({ outcome: 'merged' });

      expect(isolation.calls).toContainEqual(expect.objectContaining({ op: 'discard', integration: 'delete-merged' }));
      expect(listener.ended).toHaveBeenCalledTimes(1);
      expect(runs.planIsolation).toBeNull();
    });

    it('keeps the run after Merge all while a merged, clean worktree is still leased to a live attempt', async () => {
      const { runs, isolation, listener, live, notifications } = await closedRun('kept');
      isolation.unmergedWork = new Set();
      live.add('t2');

      expect(await runs.merge()).toEqual({ outcome: 'merged' });

      expect(ops(isolation)).not.toContain('discard');
      expect(listener.ended).not.toHaveBeenCalled();
      expect(notifications.info).toHaveBeenCalledWith(expect.stringContaining('Task "Task t2" is still running or waiting on you'));
    });

    it('clears an adopted run whose only leftover is a kept worktree the user\'s branch holds', async () => {
      const first = await closedRun('kept');
      const saved = structuredClone(first.runs.planIsolation);
      const env = setup();
      env.isolation.mergedByHand.add('t1');
      env.isolation.unmergedWork = new Set();

      expect(await env.runs.adopt(saved)).toBe('cleared');
      expect(env.isolation.calls).toContainEqual(expect.objectContaining({ op: 'discard', integration: 'delete-merged' }));
    });

    it('keeps an adopted run whose kept worktree holds work the user\'s branch lacks', async () => {
      const first = await closedRun('kept');
      const saved = structuredClone(first.runs.planIsolation);
      const env = setup();
      env.isolation.mergedByHand.add('t1');
      env.isolation.unmergedWork = new Set(['t2']);

      expect(await env.runs.adopt(saved)).not.toBe('cleared');
      expect(ops(env.isolation)).not.toContain('discard');
    });

    it('keeps the run after Merge all while a task is live, even one the run looks closed under', async () => {
      const { runs, isolation, live, notifications } = await closedRun('active');
      live.add('t2');

      expect(await runs.merge()).toEqual({ outcome: 'merged' });

      expect(ops(isolation)).not.toContain('discard');
      expect(runs.taskIsolation('t2')).toMatchObject({ state: 'active' });
      expect(notifications.info).toHaveBeenCalledWith(expect.stringContaining('Task "Task t2" is still running or waiting on you'));
    });

    it.each(['cleanup', 'discard'] as const)('refuses %s while a task of the run is live, removing nothing', async (action) => {
      const { runs, isolation, listener, live } = await closedRun('active');
      live.add('t2');

      await expect(runs[action]()).rejects.toThrow(PlanEditError);
      await expect(runs[action]()).rejects.toThrow('Task "Task t2" is still running or waiting on you, so its worktree stays.');

      expect(ops(isolation)).not.toContain('discard');
      expect(listener.ended).not.toHaveBeenCalled();
      expect(runs.planIsolation).not.toBeNull();
    });

    it.each(['cleanup', 'discard'] as const)('says the run ended on %s, before the save that records it', async (action) => {
      const { runs, listener } = await closedRun('kept');
      vi.mocked(listener.changed).mockClear();

      await runs[action]();

      expect(listener.ended).toHaveBeenCalledTimes(1);
      expect(vi.mocked(listener.ended).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(listener.changed).mock.invocationCallOrder[0]);
    });

    it('says where a removal kept work that had not landed, and which worktree it left in place', async () => {
      const { runs, isolation, notifications } = await closedRun('kept');
      const t2 = { taskId: 't2', order: 2, title: 'Task t2' };
      isolation.removal = {
        preserved: [{ task: t2, repo: '.', branch: 'ordewell-preserved/run1/2-t2', commit: 'abcdef1234567890' }],
        refused: [{ task: t2, worktree: '/fake-worktrees/run1/2-t2', reason: 'it is not a git worktree any more' }],
      };

      await runs.discard();

      const warned = vi.mocked(notifications.warn).mock.calls.map((c) => String(c[0]));
      expect(warned).toContain('Task "Task t2" had work that never landed, so before its worktree was removed it was kept on branch ordewell-preserved/run1/2-t2 (abcdef1). `git log ordewell-preserved/run1/2-t2` shows it; merge or cherry-pick it to bring it back, and delete the branch once you no longer need it.');
      expect(warned).toContain(refusedNotice('/fake-worktrees/run1/2-t2', 'it is not a git worktree any more', t2));
    });

    // Bug: a discard that Windows refused for a held worktree still forgot the run, dropping the record that was the only pointer to it.
    it('keeps the run recorded when discard leaves a worktree Windows holds open, so a second discard can finish it', async () => {
      const { runs, isolation, listener, notifications } = await closedRun('kept');
      const t2 = { taskId: 't2', order: 2, title: 'Task t2' };
      isolation.removal = {
        preserved: [{ task: t2, repo: '.', branch: 'ordewell-preserved/run1/2-t2', commit: 'abcdef1234567890' }],
        refused: [{ task: t2, worktree: '/fake-worktrees/run1/2-t2', reason: 'a process still holds it open, so it could not be deleted now', busy: true }],
      };

      await runs.discard();

      expect(runs.planIsolation).not.toBeNull();
      expect(listener.closed).not.toHaveBeenCalled();
      const warned = vi.mocked(notifications.warn).mock.calls.map((c) => String(c[0]));
      expect(warned.some((w) => w.includes('discard it again') && w.includes('ordewell-preserved/run1/2-t2'))).toBe(true);

      isolation.removal = { preserved: [], refused: [] };
      await runs.discard();

      expect(ops(isolation).filter((op) => op === 'discard')).toHaveLength(2);
      expect(runs.planIsolation).toBeNull();
      expect(listener.closed).toHaveBeenCalledTimes(1);
    });

    // Bug: only a busy refusal kept the run; any other refused worktree was forgotten too, dropping the record that points to it.
    it('keeps the run recorded when discard leaves a worktree for any other reason too', async () => {
      const { runs, isolation, listener, notifications } = await closedRun('kept');
      const t2 = { taskId: 't2', order: 2, title: 'Task t2' };
      isolation.removal = { preserved: [], refused: [{ task: t2, worktree: '/fake-worktrees/run1/2-t2', reason: 'it is not a git worktree any more' }] };

      await runs.discard();

      expect(runs.planIsolation).not.toBeNull();
      expect(listener.closed).not.toHaveBeenCalled();
      expect(vi.mocked(notifications.warn).mock.calls.some((c) => String(c[0]).includes('discard it again'))).toBe(true);
    });

    it('says how to remove a worktree it left, by a command that empties no folder of the user\'s', () => {
      const t2 = { taskId: 't2', order: 2, title: 'Task t2' };
      expect(refusedNotice('/w/2-t2', 'it is not a git worktree any more', t2, 'linux')).toBe('Left the worktree of task "Task t2" in place at /w/2-t2: it holds work Ordewell could not keep (it is not a git worktree any more). Save what you need from it, then remove it with `git worktree remove --force /w/2-t2`.');
      // Git for Windows walks into a junction the worktree holds; `rmdir /s` removes the junction itself.
      expect(refusedNotice('C:\\w\\2-t2', 'it is not a git worktree any more', t2, 'win32')).toBe('Left the worktree of task "Task t2" in place at C:\\w\\2-t2: it holds work Ordewell could not keep (it is not a git worktree any more). Save what you need from it, then remove it with `rmdir /s /q "C:\\w\\2-t2"` in a Command Prompt, then `git worktree prune`.');
    });

    it('says a worktree Windows held open holds no work at risk, and what to do about it', () => {
      const t2 = { taskId: 't2', order: 2, title: 'Task t2' };
      expect(refusedNotice('C:\\w\\2-t2', 'a process still holds it open, so it could not be deleted now', t2, 'win32', true)).toBe('Left the worktree of task "Task t2" in place at C:\\w\\2-t2: a process still holds it open, so it could not be deleted now. Close what is using it, then remove it with `rmdir /s /q "C:\\w\\2-t2"` in a Command Prompt, then `git worktree prune`.');
    });

    it('clears an adopted run up only while no run has opened on it and none of its tasks is live', async () => {
      async function savedRun() {
        const { runs } = setup();
        await runs.decide(async () => undefined);
        await runs.attemptCwd(task('t1', 1), 'fresh', runs.decision);
        await runs.integrate(task('t1', 1));
        runs.interrupt();
        return structuredClone(runs.planIsolation);
      }
      const merged = (env: ReturnType<typeof setup>) => { env.isolation.mergedByHand.add('t1'); return env; };

      const idle = merged(setup());
      expect(await idle.runs.adopt(await savedRun())).toBe('cleared');
      expect(idle.runs.planIsolation).toBeNull();
      expect(idle.listener.changed).not.toHaveBeenCalled();
      expect(idle.listener.closed).not.toHaveBeenCalled();

      const liveEnv = merged(setup());
      liveEnv.live.add('t1');
      expect(await liveEnv.runs.adopt(await savedRun())).toBe('changed');
      expect(ops(liveEnv.isolation)).not.toContain('discard');

      const opened = merged(setup());
      const adopting = opened.runs.adopt(await savedRun());
      opened.runs.open();
      expect(await adopting).toBe('changed');
      expect(ops(opened.isolation)).not.toContain('discard');
      expect(opened.runs.planIsolation?.run.id).toBe('run1');
    });

    it('mints fresh for a run that starts while the load-time clear deletes the old one', async () => {
      const { runs: first } = setup();
      await first.decide(async () => undefined);
      await first.attemptCwd(task('t1', 1), 'fresh', first.decision);
      await first.integrate(task('t1', 1));
      first.interrupt();
      const saved = structuredClone(first.planIsolation)!;

      const env = setup();
      env.isolation.mergedByHand.add('t1');
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const real = env.isolation.discard.bind(env.isolation);
      let entered = false;
      env.isolation.discard = async (run, opts) => { entered = true; await held; return real(run, opts); };

      const adopting = env.runs.adopt(saved);
      await vi.waitFor(() => expect(entered).toBe(true));
      // The user starts a run while the clear is deleting the old run's branches.
      const deciding = env.runs.decide(async () => undefined);
      await vi.waitFor(() => expect(env.runs.isOpen).toBe(true));
      release();
      await adopting;
      await deciding;

      // The run in force is the one that just opened, whole — not a record whose
      // branches were deleted under it.
      expect(env.runs.isolating).toBe(true);
      expect(env.runs.planIsolation).not.toBeNull();
      expect(env.runs.planIsolation!.run.tasks).toEqual({});
    });

    it('leaves the last run\'s worktrees in place when a new run is minted while a task is live in it', async () => {
      const { runs, isolation, live, notifications } = setup();
      await runs.decide(async () => undefined);
      await runs.attemptCwd(task('t1', 1), 'fresh', runs.decision);
      live.add('t1');
      runs.interrupt();

      await runs.decide(async () => undefined);

      expect(runs.planIsolation?.run.id).toBe('run2');
      expect(ops(isolation)).not.toContain('discard');
      expect(notifications.warn).toHaveBeenCalledWith('The last run\'s worktrees are left in place: Task "Task t1" is still running or waiting on you there.');
    });

    describe('an attempt left active with nothing live in it, as a start held at launch leaves one (ADR-0028)', () => {
      /** t1 landed and is in HEAD, as its record and git both say; t2's start was held, its record left `active`, and the run stopped. */
      async function stoppedMerged(t2HoldsWork: boolean) {
        const env = await closedRun('active');
        env.isolation.unlandedWork = new Set(t2HoldsWork ? ['t2'] : []);
        env.isolation.mergedByHand.add('t1');
        env.isolation.branchHolds = true;
        return env;
      }

      it.each([false, true])('keeps the run at Merge all, its worktree holding work or not (%s): cleared up, it would give any start a run from HEAD', async (holdsWork) => {
        const { runs, isolation, listener, notifications } = await stoppedMerged(holdsWork);

        expect(await runs.merge()).toEqual({ outcome: 'merged' });

        expect(ops(isolation)).not.toContain('discard');
        expect(runs.taskIsolation('t2')).toMatchObject({ state: 'active' });
        expect(listener.closed).not.toHaveBeenCalled();
        expect(notifications.info).toHaveBeenCalledWith('The run is not cleared up: Task "Task t2" was held at its start, so its worktree stays, and so do the run\'s branches.');
      });

      it('leaves a person\'s start that decides the next run to mint it from HEAD, replacing the stopped run with all it landed merged', async () => {
        const { runs, isolation } = await stoppedMerged(false);

        expect(await runs.decide(async () => undefined, true)).toEqual({ epoch: 2, mode: 'isolated' });

        expect(runs.planIsolation?.run.id).toBe('run2');
        expect(isolation.calls).toContainEqual({ op: 'discard', integration: 'delete-merged' });
      });

      it('leaves a run any other start decides to continue the stopped run, never asking git whether it is spent', async () => {
        const { runs, isolation } = await stoppedMerged(false);
        const asked = ops(isolation).filter((op) => op === 'findInHead').length;

        runs.open();
        await runs.decide(async () => undefined);

        expect(runs.planIsolation?.run.id).toBe('run1');
        expect(ops(isolation).filter((op) => op === 'findInHead')).toHaveLength(asked);
        expect(ops(isolation)).not.toContain('userBranchHolds');
        expect(ops(isolation)).not.toContain('discard');
      });

      it.each([
        ['its worktree holds work that never landed', async (env: Awaited<ReturnType<typeof stoppedMerged>>) => { env.isolation.unlandedWork = new Set(['t2']); }],
        // The records still say it is: git alone decides (rule 1).
        ['git finds landed work missing from HEAD', async (env: Awaited<ReturnType<typeof stoppedMerged>>) => { env.isolation.branchHolds = false; }],
        ['the attempt was kept', async (env: Awaited<ReturnType<typeof stoppedMerged>>) => { await env.runs.release('t2', { keep: true }); }],
        ['the task is live', async (env: Awaited<ReturnType<typeof stoppedMerged>>) => { env.live.add('t2'); }],
        // A child's code root, whatever git finds in it (ADR-0055 D17): a Continue held at its start leaves the record so.
        ['its worktree seats a child', async (env: Awaited<ReturnType<typeof stoppedMerged>>) => { env.runs.hostChild('t2', () => 'child-1'); }],
      ])('leaves even a person\'s start that decides the next run to continue the stopped run while %s', async (_why, arrange) => {
        const env = await stoppedMerged(false);
        await arrange(env);

        await env.runs.decide(async () => undefined, true);

        expect(env.runs.planIsolation?.run.id).toBe('run1');
        expect(ops(env.isolation).filter((op) => op === 'startRun')).toHaveLength(1);
        expect(ops(env.isolation)).not.toContain('discard');
      });

      it('keeps, at Merge all and at a person\'s next start, a run whose held start seats a child, its code root with it', async () => {
        const env = await stoppedMerged(false);
        env.runs.hostChild('t2', () => 'child-1');

        expect(await env.runs.merge()).toEqual({ outcome: 'merged' });
        await env.runs.decide(async () => undefined, true);

        expect(env.runs.planIsolation?.run.id).toBe('run1');
        expect(env.runs.childSession('t2')).toBe('child-1');
        expect(ops(env.isolation)).not.toContain('discard');
      });

      it('leaves a person\'s start to continue a stopped run that failed a landing, its failed task held out', async () => {
        const env = setup();
        env.isolation.unlandedWork = new Set();
        env.isolation.branchHolds = true;
        env.isolation.outcomes.set('t2', 'failed');
        await env.runs.decide(async () => undefined);
        for (const t of [task('t1', 1), task('t2', 2)]) {
          await env.runs.attemptCwd(t, 'fresh', env.runs.decision);
          await env.runs.integrate(t);
        }
        env.isolation.mergedByHand.add('t1');
        env.runs.interrupt();

        await env.runs.decide(async () => undefined, true);

        expect(env.runs.taskState('t2')).toBe('failed');
        expect(env.runs.planIsolation?.run.id).toBe('run1');
        expect(ops(env.isolation)).not.toContain('discard');
      });
    });

    it('leaves the run a start mints while Merge all clears the last one up in force', async () => {
      const env = setup();
      await env.runs.decide(async () => undefined);
      await env.runs.attemptCwd(task('t1', 1), 'fresh', env.runs.decision);
      await env.runs.integrate(task('t1', 1));
      env.runs.interrupt();
      let open!: () => void;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      const discard = env.isolation.discard.bind(env.isolation);
      const discarding = vi.spyOn(env.isolation, 'discard').mockImplementationOnce(async (run, opts) => { await gate; return discard(run, opts); });

      const merging = env.runs.merge();
      await vi.waitFor(() => expect(discarding).toHaveBeenCalledOnce());
      const deciding = env.runs.decide(async () => undefined);
      expect(await deciding).toEqual({ epoch: 2, mode: 'isolated' });
      open();
      expect(await merging).toEqual({ outcome: 'merged' });

      expect(env.runs.planIsolation?.run.id).toBe('run2');
      expect(env.runs.isolating).toBe(true);
      expect(env.listener.closed).not.toHaveBeenCalled();
      expect(env.runs.mergedRun).toBeNull();
    });
  });

  describe('integrate', () => {
    it('reports the record changed before the merge and again once it settles', async () => {
      const { runs, isolation, listener } = setup();
      await runs.decide(async () => undefined);
      const t1 = task('t1', 1);
      await runs.attemptCwd(t1, 'fresh', runs.decision);
      const release = isolation.holdIntegration('t1');
      vi.mocked(listener.changed).mockClear();

      const landing = runs.integrate(t1);
      await vi.waitFor(() => expect(listener.changed).toHaveBeenCalledTimes(1));
      expect(runs.planIsolation?.run.landing?.taskId).toBe('t1');
      release();

      expect(await landing).toBe('merged');
      expect(listener.changed).toHaveBeenCalledTimes(2);
    });

    it('answers failed, never a throw, when git errors or there is no run', async () => {
      const { runs, isolation } = setup();
      const t1 = task('t1', 1);
      expect(await runs.integrate(t1)).toBe('failed');

      await runs.decide(async () => undefined);
      await runs.attemptCwd(t1, 'fresh', runs.decision);
      vi.spyOn(isolation, 'integrate').mockRejectedValueOnce(new Error('hook failed'));
      expect(await runs.integrate(t1)).toBe('failed');
    });

    it('counts a repair git cannot check against it, in the repo that conflicted', async () => {
      const { runs, isolation } = setup();
      await runs.decide(async () => undefined);
      const t1 = task('t1', 1);
      await runs.attemptCwd(t1, 'fresh', runs.decision);
      runs.planIsolation!.run.tasks.t1.conflictRepo = 'api';
      vi.spyOn(isolation, 'verifyRepair').mockRejectedValueOnce(new Error('git died'));

      expect(await runs.verifyRepair(t1)).toEqual({ ok: false, reason: 'failed', repo: 'api' });
    });
  });

  describe('release', () => {
    it('removes a worktree the task no longer needs', async () => {
      const { runs, isolation, listener } = setup();
      await runs.decide(async () => undefined);
      await runs.attemptCwd(task('t1', 1), 'fresh', runs.decision);

      await runs.release('t1', { keep: false });

      expect(isolation.calls).toContainEqual({ op: 'release', taskId: 't1', keep: false });
      expect(runs.taskIsolation('t1')).toEqual({ state: 'none' });
      expect(listener.changed).toHaveBeenCalled();
    });

    it('keeps a worktree for inspection', async () => {
      const { runs } = setup();
      await runs.decide(async () => undefined);
      await runs.attemptCwd(task('t1', 1), 'fresh', runs.decision);

      await runs.release('t1', { keep: true });

      expect(runs.taskIsolation('t1')).toMatchObject({ state: 'kept' });
    });

    it('waits for a merge in flight before touching the worktree', async () => {
      const { runs, isolation } = setup();
      await runs.decide(async () => undefined);
      await runs.attemptCwd(task('t1', 1), 'fresh', runs.decision);
      let settle!: (outcome: IsolationOutcome) => void;
      const integration = new Promise<IsolationOutcome>((resolve) => { settle = resolve; });

      const released = runs.release('t1', { keep: false }, integration);
      await Promise.resolve();
      expect(isolation.taskIdsFor('release')).toEqual([]);

      settle('merged');
      await released;
      expect(isolation.taskIdsFor('release')).toEqual(['t1']);
    });

    it('does nothing for a task the run has no record of', async () => {
      const { runs, isolation } = setup();
      await runs.decide(async () => undefined);

      await runs.release('ghost', { keep: false });

      expect(isolation.taskIdsFor('release')).toEqual([]);
    });
  });

  it('forgets a resolver link as it hands it back', async () => {
    const { runs } = setup();
    await runs.decide(async () => undefined);

    runs.linkResolver('r1', 't1');
    expect(runs.planIsolation?.resolvers).toEqual({ r1: 't1' });

    expect(runs.takeResolver('r1')).toBe('t1');
    expect(runs.takeResolver('r1')).toBeUndefined();
  });
});

describe('IsolationRunController: the shared install, checked and never repaired (ADR-0013)', () => {
  const dirs: string[] = [];
  afterEach(async () => { while (dirs.length) await removeDir(dirs.pop()!); });

  /** A checkout with `a` declared and installed, as the user's own would be. */
  function installedCheckout(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-run-install-')));
    dirs.push(root);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', dependencies: { a: '^1' } }));
    writeFileSync(join(root, 'package-lock.json'), '{}');
    mkdirSync(join(root, 'node_modules', 'a'), { recursive: true });
    writeFileSync(join(root, 'node_modules', 'a', 'package.json'), '{"name":"a"}');
    return root;
  }
  function controller(root: string, isolation = new FakeWorktreeIsolation()) {
    const listener: IsolationRunListener = { changed: vi.fn(), blocked: vi.fn(), handoff: vi.fn(), closed: vi.fn(), ended: vi.fn(), notice: vi.fn(), resolversEnded: vi.fn(), branchRepairEnded: vi.fn(), tookIn: vi.fn() };
    const notifications = fakeNotification();
    const live = new Set<string>();
    const plan = { reads: 0 };
    const labels: Record<string, string> = { t1: '#1 (codex)', t2: '#2 (opencode)', t3: '#3 (claude)' };
    const runs = new IsolationRunController({
      isolation, config: fakeConfig(), notifications, workspaceRoot: () => root, listener,
      liveTasks: () => live, landedOn: () => [], taskLabels: () => { plan.reads++; return (id) => labels[id]; },
    });
    const installNotices = () => vi.mocked(listener.notice).mock.calls.filter(([, message]) => message.includes('node_modules'));
    return { runs, live, notifications, installNotices, plan };
  }

  it('checks the install as a run the user goes on with from a dirty tree starts, afresh after the last run', async () => {
    const root = installedCheckout();
    const isolation = new FakeWorktreeIsolation();
    isolation.availability = { active: false, reason: 'disabled' };
    const { runs, installNotices } = controller(root, isolation);
    mkdirSync(join(root, '.git'));
    rmSync(join(root, 'node_modules', 'a', 'package.json'));
    await runs.decide(async () => undefined);
    expect(installNotices()).toHaveLength(1);
    await runs.close();

    isolation.availability = { active: false, reason: 'dirty' };
    const resume = vi.fn(async () => undefined);
    expect(await runs.decide(resume)).toBe('blocked');
    expect(await runs.continueBlocked('shared')).toBe(resume);
    await runs.decide(resume);

    expect(installNotices()).toEqual([
      ['warn', expect.stringContaining(`\`${join(root, 'node_modules')}\` is incomplete: 1 of 1 declared packages are missing (a).`)],
      ['warn', expect.stringContaining(`\`${join(root, 'node_modules')}\` is incomplete: 1 of 1 declared packages are missing (a).`)],
    ]);
  });

  it('warns once as a run starts over an incomplete install, with what to run, and holds nothing', async () => {
    const root = installedCheckout();
    rmSync(join(root, 'node_modules', 'a', 'package.json'));
    const { runs, notifications, installNotices } = controller(root);

    expect(await runs.decide(async () => undefined)).toEqual({ epoch: 1, mode: 'isolated' });
    await runs.decide(async () => undefined);

    expect(installNotices()).toEqual([['warn', expect.stringContaining(`\`${join(root, 'node_modules')}\` is incomplete: 1 of 1 declared packages are missing (a). Tasks build and test against this install`)]]);
    expect(notifications.warn).toHaveBeenCalledWith(expect.stringContaining('Run `npm ci`'));
  });

  it('starts a shared run whose host config names no workspace repos, as a hand-made one may not', async () => {
    const isolation = new FakeWorktreeIsolation();
    isolation.availability = { active: false, reason: 'disabled' };
    const partial: Partial<ReturnType<typeof fakeConfig>> = fakeConfig();
    delete partial.workspaceRepos;
    const listener: IsolationRunListener = { changed: vi.fn(), blocked: vi.fn(), handoff: vi.fn(), closed: vi.fn(), ended: vi.fn(), notice: vi.fn(), resolversEnded: vi.fn(), branchRepairEnded: vi.fn(), tookIn: vi.fn() };
    const runs = new IsolationRunController({
      isolation, config: partial as ReturnType<typeof fakeConfig>, notifications: fakeNotification(), workspaceRoot: () => installedCheckout(), listener, liveTasks: () => new Set(), landedOn: () => [],
    });

    expect(await runs.decide(async () => undefined)).toEqual({ epoch: 1, mode: 'shared' });
    expect(() => runs.checkInstallsAfter('t1')).not.toThrow();
  });

  it('warns once when an attempt ends with the install gone from whole, naming every task running and blaming none', async () => {
    const root = installedCheckout();
    const { runs, live, installNotices } = controller(root);
    await runs.decide(async () => undefined);
    live.add('t2');
    expect(installNotices()).toEqual([]);

    rmSync(join(root, 'node_modules'), { recursive: true });
    mkdirSync(join(root, 'node_modules'));
    runs.checkInstallsAfter('t1');
    runs.checkInstallsAfter('t2');

    expect(installNotices()).toEqual([['warn', `\`${join(root, 'node_modules')}\` became incomplete during this run (1 of 1 declared packages missing: a). Tasks running since it was last whole: #2 (opencode), #1 (codex). An install you ran yourself does this too. Run \`npm ci\` in \`${root}\` once no task is running.`]]);
  });

  it('reads the plan once as an attempt ends, however many tasks are live', async () => {
    const root = installedCheckout();
    const { runs, live, plan } = controller(root);
    await runs.decide(async () => undefined);
    live.add('t1');
    live.add('t2');
    live.add('t3');
    plan.reads = 0;

    runs.checkInstallsAfter('t1');

    expect(plan.reads).toBe(1);
  });

  it('leaves out of the warning a task whose end found the install whole, though still listed as live', async () => {
    const root = installedCheckout();
    const { runs, live, installNotices } = controller(root);
    await runs.decide(async () => undefined);
    live.add('t1');
    live.add('t2');
    runs.checkInstallsAfter('t1');
    live.delete('t1');
    live.add('t3');

    rmSync(join(root, 'node_modules'), { recursive: true });
    mkdirSync(join(root, 'node_modules'));
    runs.checkInstallsAfter('t2');

    expect(installNotices()).toEqual([['warn', expect.stringContaining('Tasks running since it was last whole: #2 (opencode), #3 (claude).')]]);
  });
});
