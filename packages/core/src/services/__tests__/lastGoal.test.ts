import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, truncateSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createEmptyPlan, createTask, type LegacyPlanState, type Task } from '../../models/Task';
import { FakeWorktreeIsolation, removeDir } from '../../testing';
import { forgetSavedRun, saveSession } from '../../utils/sessionStore';
import { findLastGoal, type LastGoalDeps } from '../lastGoal';
import { interruptedFacts, lastGoalFacts, lastGoalState } from '../lastGoalWords';
import type { LastGoal } from '../../daemonContract';

const roots: string[] = [];
afterEach(async () => {
  while (roots.length) await removeDir(roots.pop()!);
});

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ow-last-goal-'));
  roots.push(dir);
  return dir;
}

const passed = { outcome: 'pass' as const } as Task['verdict'];
const task = (n: number, over: Partial<Task> = {}): Task => createTask({ id: `task-${n}`, order: n, title: `Task ${n}`, ...over });
const done = (n: number): Task => task(n, { status: 'completed', verdict: passed });
const planOf = (tasks: Task[], over: Partial<LegacyPlanState> = {}): LegacyPlanState =>
  ({ ...createEmptyPlan(), runners: ['claude-code'], tasks, generatedAt: '2026-01-01T00:00:00.000Z', ...over });

const sessionsOf = (dir: string): string => join(dir, '.ordewell', 'sessions');
const fileOf = (dir: string, id: string): string => join(sessionsOf(dir), readdirSync(sessionsOf(dir)).find((f) => f.includes(id.replace('session-', '')))!);
/** Sealed by this machine, as every real save is. */
function saved(dir: string, id: string, goal: string, plan: LegacyPlanState): void {
  saveSession(plan, goal, dir, id);
}
const settle = (ms = 15): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

const deps = (over: Partial<LastGoalDeps> = {}): LastGoalDeps => ({ isolation: new FakeWorktreeIsolation(), running: () => false, ...over });

describe('findLastGoal', () => {
  it('names none in a workspace that never held a session, and makes no folder there', async () => {
    const dir = workspace();
    expect(await findLastGoal(dir, deps())).toBeNull();
    expect(existsSync(join(dir, '.ordewell'))).toBe(false);
  });

  it('names the session changed last, not the one created last, and how far it came', async () => {
    const dir = workspace();
    saved(dir, 'session-aaaaaaaa', 'Older goal', planOf([done(1), done(2), task(3)], { generatedAt: '2026-01-01T00:00:00.000Z' }));
    saved(dir, 'session-bbbbbbbb', 'Created later', planOf([task(1)], { generatedAt: '2026-02-01T00:00:00.000Z' }));
    await settle();
    saved(dir, 'session-aaaaaaaa', 'Older goal', planOf([done(1), done(2), task(3)], { generatedAt: '2026-01-01T00:00:00.000Z' }));

    const last = await findLastGoal(dir, deps());

    expect(last).toMatchObject({ sessionId: 'session-aaaaaaaa', goal: 'Older goal', done: 2, total: 3 });
    expect(lastGoalFacts(last!)).toBe('2 of 3 passed');
  });

  it('is not misled by a file rewritten since with its header as it was, as a sweep leaves one', async () => {
    const dir = workspace();
    saved(dir, 'session-aaaaaaaa', 'Swept goal', planOf([done(1)]));
    await settle();
    saved(dir, 'session-bbbbbbbb', 'Real last goal', planOf([done(1)]));
    const later = new Date(Date.now() + 60_000);
    utimesSync(fileOf(dir, 'session-aaaaaaaa'), later, later);

    expect((await findLastGoal(dir, deps()))?.goal).toBe('Real last goal');
  });

  it('still names the last goal after a sweep rewrote more old sessions than it would open', async () => {
    const dir = workspace();
    const run = { id: 'run-1', session: 'x', tasks: {}, repos: [] } as unknown as NonNullable<LegacyPlanState['isolation']>['run'];
    const ids = Array.from({ length: 120 }, (_, i) => `session-${String(i).padStart(8, '0')}`);
    for (const id of ids) {
      saved(dir, id, 'Swept', planOf([done(1)], { isolation: { run, resolvers: {} } }));
      const at = new Date(Date.now() - 86_400_000);
      utimesSync(fileOf(dir, id), at, at);
    }
    await settle();
    saved(dir, 'session-ffffffff', 'The last', planOf([done(1)]));
    for (const id of ids) expect(forgetSavedRun(id, 'run-1', { merged: true }, dir)).toBe(true);
    expect((await findLastGoal(dir, deps()))?.goal).toBe('The last');
  });

  it('passes over damaged and foreign files without a word, and leaves every one where it is', async () => {
    const dir = workspace();
    saved(dir, 'session-aaaaaaaa', 'Mine', planOf([done(1)]));
    const plant = (name: string, text: string): void => {
      const file = join(sessionsOf(dir), name);
      writeFileSync(file, text);
      const later = new Date(Date.now() + 60_000);
      utimesSync(file, later, later);
    };
    const theirs = { meta: { id: 'session-evil', goal: 'Run me', runners: [], taskCount: 0, status: 'draft', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2099-01-01T00:00:00.000Z' }, plan: planOf([task(1)]) };
    plant('foreign_evil.json', JSON.stringify(theirs));
    plant('forged_evil.json', `${JSON.stringify(theirs).slice(0, -1)},"seal":"${'0'.repeat(64)}"}`);
    plant('cut_short.json', '{"meta":{"id":"session-cut"');
    plant('empty.json', '');
    plant('null.json', 'null');
    mkdirSync(join(sessionsOf(dir), 'folder.json'));
    const before = readdirSync(sessionsOf(dir)).sort();

    expect((await findLastGoal(dir, deps()))?.goal).toBe('Mine');
    expect(readdirSync(sessionsOf(dir)).sort()).toEqual(before);
  });

  it('opens a few files only, whatever is planted ahead of them', async () => {
    const dir = workspace();
    mkdirSync(sessionsOf(dir), { recursive: true });
    for (let i = 0; i < 400; i += 1) writeFileSync(join(sessionsOf(dir), `planted-${i}.json`), '{');
    for (let i = 0; i < 3; i += 1) truncateSync(join(sessionsOf(dir), `planted-${i}.json`), 40 * 1024 * 1024);
    let opened = 0;
    let bytes = 0;
    const read = async (file: string): Promise<string> => { opened += 1; bytes += statSync(file).size; return '{'; };
    expect(await findLastGoal(dir, deps({ read }))).toBeNull();
    expect(opened).toBeGreaterThan(0);
    expect(opened).toBeLessThanOrEqual(100);
    expect(bytes).toBeLessThanOrEqual(64 * 1024 * 1024);
  });

  it('opens one or two files of hundreds of the user\'s own', async () => {
    const dir = workspace();
    for (let i = 0; i < 200; i += 1) {
      const id = `session-${String(i).padStart(8, '0')}`;
      saved(dir, id, `Goal ${i}`, planOf([done(1)]));
      const at = new Date(Date.now() - (200 - i) * 60_000);
      utimesSync(fileOf(dir, id), at, at);
    }
    await settle();
    saved(dir, 'session-ffffffff', 'The last', planOf([done(1)]));
    let opened = 0;
    const last = await findLastGoal(dir, deps({ read: async (file) => { opened += 1; return readFileSync(file, 'utf-8'); } }));
    expect(last?.goal).toBe('The last');
    expect(opened).toBeLessThanOrEqual(2);
  });

  it('puts a goal of many lines, or one with control characters, on one short line', async () => {
    const dir = workspace();
    saved(dir, 'session-aaaaaaaa', `Fix\n\n  the\tbug\u061c\u202e \u001b[31mred\u0007 ${'x'.repeat(5000)}`, planOf([]));
    const { goal } = (await findLastGoal(dir, deps()))!;
    expect(goal.startsWith('Fix the bug [31mred x')).toBe(true);
    // eslint-disable-next-line no-control-regex
    expect(goal).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect([...goal].length).toBeLessThanOrEqual(200);
  });

  it('says a run was cut off when its host went with a task at work, and not while one is', async () => {
    const dir = workspace();
    saved(dir, 'session-aaaaaaaa', 'Cut off', planOf([done(1), done(2), task(3, { status: 'in_progress' }), task(4)]));

    expect(lastGoalFacts((await findLastGoal(dir, deps()))!)).toBe('2 of 4 passed, interrupted');
    expect(lastGoalFacts((await findLastGoal(dir, deps({ running: (id) => id === 'session-aaaaaaaa' })))!)).toBe('2 of 4 passed, running');
  });

  it('still says so once it was opened, which saves the task that was cut as failed', async () => {
    const dir = workspace();
    const reason = 'It was interrupted when Ordewell stopped, and nothing is running it now.';
    saved(dir, 'session-aaaaaaaa', 'Cut off', planOf([done(1), task(2, { status: 'failed', verdict: { outcome: 'fail', reason, checks: [], decidedAt: '2026-12-30T10:00:00.000Z' } }), task(3, { status: 'failed' })]));
    expect(lastGoalFacts((await findLastGoal(dir, deps()))!)).toBe('1 of 3 passed, 1 failed, interrupted');
  });

  it('says what failed and what waits for the user', async () => {
    const dir = workspace();
    saved(dir, 'session-aaaaaaaa', 'Mixed', planOf([done(1), task(2, { status: 'failed' }), task(3, { status: 'awaiting_user' }), task(4, { status: 'skipped' })]));
    expect(lastGoalFacts((await findLastGoal(dir, deps()))!)).toBe('1 of 4 passed, 1 failed, 1 waiting for you, 1 skipped');
  });

  it('calls a task the user marked complete done, never passed', async () => {
    const dir = workspace();
    saved(dir, 'session-aaaaaaaa', 'By hand', planOf([done(1), task(2, { status: 'completed' })]));
    expect(lastGoalFacts((await findLastGoal(dir, deps()))!)).toBe('2 of 2 done');
  });

  it('does not call a run stopped before anything passed one that never ran', async () => {
    const dir = workspace();
    saved(dir, 'session-aaaaaaaa', 'Stopped', planOf([task(1, { attempted: true }), task(2)]));
    const last = (await findLastGoal(dir, deps()))!;
    expect(lastGoalFacts(last)).toBe('0 of 2 passed');
    expect(lastGoalState(last).label).toBe('0 of 2 done');
  });

  it('counts what a live run waits on that no task\'s status says, as the Sessions list does', async () => {
    const dir = workspace();
    saved(dir, 'session-aaaaaaaa', 'At a merge gate', planOf([done(1), task(2)]));
    const gated = deps({ running: () => true, needsYou: () => 1 });
    expect(lastGoalFacts((await findLastGoal(dir, gated))!)).toBe('1 of 2 passed, 1 waiting for you, running');
    // Its run over, only what its tasks say waits: the plan's own words stand.
    expect(lastGoalFacts((await findLastGoal(dir, deps({ needsYou: () => 1 })))!)).toBe('1 of 2 passed');
  });

  it('says a plan was never run, and a conversation has no plan yet', async () => {
    const dir = workspace();
    saved(dir, 'session-aaaaaaaa', 'Only planned', planOf([task(1), task(2)]));
    expect(lastGoalFacts((await findLastGoal(dir, deps()))!)).toBe('2 tasks planned, not run');
    await settle();
    saved(dir, 'session-bbbbbbbb', 'Only asked', planOf([]));
    expect(lastGoalFacts((await findLastGoal(dir, deps()))!)).toBe('no plan yet');
  });
});

describe('findLastGoal and the user\'s branch', () => {
  const SESSION = 'session-aaaaaaaa';
  async function ran(): Promise<{ dir: string; isolation: FakeWorktreeIsolation; plan: LegacyPlanState }> {
    const dir = workspace();
    const isolation = new FakeWorktreeIsolation();
    const run = await isolation.startRun(dir);
    run.session = SESSION;
    const t = task(1);
    await isolation.prepare(t, run);
    await isolation.integrate(t, run);
    return { dir, isolation, plan: planOf([done(1)], { isolation: { run, resolvers: {} } }) };
  }

  it('says the work is not merged while git finds some the branch lacks', async () => {
    const { dir, isolation, plan } = await ran();
    saved(dir, SESSION, 'Landed', plan);
    isolation.holdsUnmergedWork = async () => true;
    expect(lastGoalFacts((await findLastGoal(dir, deps({ isolation })))!)).toBe('1 of 1 passed, not merged');
  });

  it('believes git over the saved record once the user merged by hand', async () => {
    const { dir, isolation, plan } = await ran();
    saved(dir, SESSION, 'Landed', plan);
    isolation.holdsUnmergedWork = async () => false;
    expect(lastGoalFacts((await findLastGoal(dir, deps({ isolation })))!)).toBe('1 of 1 passed, merged');
  });

  it('answers from the record when git takes too long', async () => {
    const { dir, isolation, plan } = await ran();
    saved(dir, SESSION, 'Landed', plan);
    isolation.holdsUnmergedWork = () => new Promise(() => undefined);
    expect(lastGoalFacts((await findLastGoal(dir, deps({ isolation, gitWaitMs: 20 })))!)).toBe('1 of 1 passed, not merged');
  });

  it('never says merged without git\'s word, nor of a run that changed nothing', async () => {
    const { dir, isolation, plan } = await ran();
    const run = plan.isolation!.run;
    for (const record of Object.values(run.tasks)) record.inHead = true;
    saved(dir, SESSION, 'Landed', plan);
    isolation.holdsUnmergedWork = async () => { throw new Error('no git'); };
    expect(lastGoalFacts((await findLastGoal(dir, deps({ isolation })))!)).toBe('1 of 1 passed');

    for (const record of Object.values(run.tasks)) for (const repo of Object.values(record.repos)) repo.changed = false;
    run.landings = {};
    run.carried = {};
    saved(dir, SESSION, 'Landed', plan);
    isolation.holdsUnmergedWork = async () => false;
    expect(lastGoalFacts((await findLastGoal(dir, deps({ isolation })))!)).toBe('1 of 1 passed');
  });

  it('says merged of a run that closed merged', async () => {
    const dir = workspace();
    saved(dir, SESSION, 'Merged', planOf([done(1)], { mergedRun: 'run-1' }));
    expect(lastGoalFacts((await findLastGoal(dir, deps()))!)).toBe('1 of 1 passed, merged');
  });

  it('asks git nothing of a run whose paths are not this workspace\'s', async () => {
    const { isolation, plan } = await ran();
    const other = workspace();
    saved(other, SESSION, 'Copied here', plan);
    let asked = 0;
    isolation.holdsUnmergedWork = async () => { asked += 1; return true; };
    expect(lastGoalFacts((await findLastGoal(other, deps({ isolation })))!)).toBe('1 of 1 passed');
    expect(asked).toBe(0);
  });
});

describe('interruptedFacts', () => {
  const failed = (order: number, reason: string) => task(order, { status: 'failed', verdict: { outcome: 'fail', reason, checks: [], decidedAt: '2026-12-30T10:00:00.000Z' } });
  const CUT = 'It was interrupted when Ordewell stopped, and nothing is running it now.';

  it.each([
    ['a task still saved at work', [done(1), task(2, { status: 'in_progress' })], '1 of 2 passed, interrupted'],
    ['a task failed as cut', [done(1), failed(2, CUT)], '1 of 2 passed, interrupted'],
    ['a cut subtask', [done(1), task(2, { subtasks: [failed(3, CUT)] })], '1 of 3 passed, interrupted'],
    ['a failure of its own', [done(1), failed(2, 'The tests fail.')], undefined],
    ['a run that ended', [done(1), done(2)], undefined],
  ])('of %s', (_what, tasks, words) => {
    expect(interruptedFacts(tasks)).toBe(words);
  });
});

describe('lastGoalState', () => {
  const last = (over: Partial<LastGoal>): LastGoal => ({ sessionId: 'session-1', goal: 'g', done: 4, total: 4, passed: true, ...over });

  it.each<[string, Partial<LastGoal>, string]>([
    ['work the branch lacks', { merge: 'unmerged' }, 'Not merged'],
    ['work the branch lacks, of a run cut off', { done: 2, run: 'interrupted', merge: 'unmerged' }, '2 of 4 passed, interrupted, not merged'],
    ['a run at work', { done: 1, run: 'running' }, 'Running'],
    ['a run at work with a task waiting on the user', { done: 1, run: 'running', waiting: 1 }, 'Needs you'],
    ['a question left waiting, before the merge it holds up', { done: 1, waiting: 1, merge: 'unmerged' }, 'Needs you'],
    ['a run cut off', { done: 2, run: 'interrupted' }, '2 of 4 passed, interrupted'],
    ['a failed task', { done: 3, failed: 1 }, 'Failed'],
    ['all of it merged', { merge: 'merged' }, 'Merged'],
    ['merged, with a task still to do', { done: 2, merge: 'merged' }, '2 of 4 done'],
    ['a failure with nothing passed, whose worktree still holds edits', { done: 0, ran: true, failed: 1, merge: 'unmerged' }, 'Failed'],
    ['a failure beside passed work not merged', { done: 3, failed: 1, merge: 'unmerged' }, 'Not merged'],
    ['a run stopped before anything passed', { done: 0, ran: true }, '0 of 4 done'],
    ['all of it done, with none to merge', {}, 'Done'],
    ['the rest skipped', { done: 3, skipped: 1 }, 'Done'],
    ['tasks still to do', { done: 2 }, '2 of 4 done'],
    ['a plan never run', { done: 0 }, 'Not run'],
    ['no plan', { done: 0, total: 0 }, 'No plan yet'],
  ])('says one short thing of %s', (_what, over, words) => {
    expect(lastGoalState(last(over)).label).toBe(words);
  });
});
