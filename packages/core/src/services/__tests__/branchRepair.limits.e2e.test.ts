// When a conflict with the user's branch is not repaired, or not again (ADR-0015): a repair that fails, the limit, a restart, the switches. Helpers: branchRepairKit.ts

import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { failInterruptedTasks, settleOwedRepairs, type LegacyPlanState } from '../../models/Task';
import { removeDir } from '../../testing';
import { git, hasGit, repo, roots } from './gitWorktreeIsolationKit';
import { userCommits } from './baseTakeInKit';
import { mergeBy, runningSession, type RepairAct } from './branchRepairKit';

afterEach(async () => {
  vi.unstubAllEnvs();
  while (roots.length) await removeDir(roots.pop()!);
});

/** The plan as a load takes it off disk: what was running has been cut short. */
function settledOffDisk(plan: LegacyPlanState): LegacyPlanState {
  failInterruptedTasks(plan.tasks, '2026-12-28T00:00:00Z');
  settleOwedRepairs(plan);
  return plan;
}

const byHand = /Merge ordewell\/\S+ with git and resolve the conflict in README\.md/;
const both: RepairAct = (cwd, integration) => mergeBy(cwd, integration, { 'README.md': 'both\n' });
/** The agent says it is done and merged nothing. */
const nothing: RepairAct = () => undefined;

async function conflicted(over: Parameters<typeof runningSession>[2] = {}) {
  const dir = repo();
  const s = runningSession(dir, { change: { 'README.md': 'from the run\n' } }, over);
  await s.ran();
  userCommits(dir, { 'README.md': 'from the user\n' });
  return { dir, s, failed: (n: number) => vi.waitFor(() => { expect(s.added().map((t) => t.awaitingReason ?? t.status)).toHaveLength(n); expect(s.added().at(-1)).toMatchObject({ status: 'awaiting_user', awaitingReason: 'conflict' }); }, { timeout: 25_000 }) };
}

describe.skipIf(!hasGit)('a repair of a conflict with the user\'s branch that fails', () => {
  it('leaves the user what a conflict always asked, is not repeated for the same two sides, and stops at the limit', async () => {
    const { dir, s, failed } = await conflicted();
    s.repairs(nothing);
    await s.mergeAll();
    await failed(1);
    expect(s.notices.at(-1)).toMatch(byHand);
    expect(git(dir, 'status', '--porcelain')).toBe('');

    const again = await s.mergeAll();
    expect(again).toMatchObject({ payload: { result: { outcome: 'conflict', files: ['README.md'] } } });
    expect(again.payload).not.toHaveProperty('result.repairedBy');
    expect(s.prompts).toHaveLength(1);

    userCommits(dir, { 'README.md': 'from the user, again\n' });
    expect((await s.mergeAll()).message).toContain('repairs it');
    await failed(2);
    // The first is not left waiting beside the one that took its place.
    expect(s.added()[0].status).toBe('skipped');
    // Its branch held nothing but the user's own commits, so nothing of it is kept or said to be.
    expect(s.notices.filter((n) => /kept on|preserved/i.test(n))).toEqual([]);
    expect(git(dir, 'branch', '--list', 'ordewell/*', '--format=%(refname:short)').split('\n').filter((b) => /resolve-conflicts/.test(b))).toHaveLength(1);
    expect(s.session.isolationView()?.tasks[s.added()[1].id]).toMatchObject({ repair: { attempt: 2, limit: 2 } });

    userCommits(dir, { 'README.md': 'from the user, a third time\n' });
    const third = await s.mergeAll();
    expect(third.payload).not.toHaveProperty('result.repairedBy');
    expect(s.prompts).toHaveLength(2);
  });

  it('leaves conflict markers behind: it does not land', async () => {
    const { s, failed, dir } = await conflicted();
    const before = git(dir, 'rev-parse', s.session.planState!.isolation!.run.repos[0].integrationBranch);
    s.repairs((cwd, integration) => mergeBy(cwd, integration, {}));
    await s.mergeAll();
    await failed(1);
    expect(s.notices.at(-1)).toContain('left conflict markers in README.md');
    expect(git(dir, 'rev-parse', s.session.planState!.isolation!.run.repos[0].integrationBranch)).toBe(before);
  });

  it('is out of the way once the user settled the conflict with git: Merge all closes the run', async () => {
    const { dir, s, failed } = await conflicted();
    s.repairs(nothing);
    await s.mergeAll();
    await failed(1);
    mergeBy(dir, s.session.planState!.isolation!.run.repos[0].integrationBranch, { 'README.md': 'as the user has it\n' });
    expect((await s.mergeAll()).message).toContain('Merged');
    // The run may have been closing as they merged: it is that close, then, which clears it up.
    await vi.waitFor(() => expect(s.added()[0]).toMatchObject({ status: 'skipped', skipReason: 'not needed: the conflict it was added for is gone' }));
    await vi.waitFor(() => expect(s.session.planState?.isolation).toBeUndefined());
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('as the user has it\n');
  });
});

describe.skipIf(!hasGit)('a run that clears itself up beside such a repair', () => {
  it('leaves no repair waiting on the user, once they merged by hand while it was failing', async () => {
    const { dir, s } = await conflicted();
    s.repairs((_cwd, integration) => { mergeBy(dir, integration, { 'README.md': 'as the user has it\n' }); });
    await s.mergeAll();
    await vi.waitFor(() => expect(s.session.planState?.isolation).toBeUndefined(), { timeout: 25_000 });
    await vi.waitFor(() => expect(s.added()[0]).toMatchObject({ status: 'skipped', skipReason: 'not needed: the conflict it was added for is gone' }));
  });
});

describe.skipIf(!hasGit)('a restart in the middle of such a repair', () => {
  it('spends no repair twice, and the next Merge all goes on with the same task', async () => {
    const { dir, s } = await conflicted();
    s.repairs(() => 'hang');
    await s.mergeAll();
    await vi.waitFor(() => expect(s.prompts).toHaveLength(1), { timeout: 20_000 });
    const saved = structuredClone(s.session.planState!);
    expect(saved.isolation!.run.tasks[s.added()[0].id].status).toBe('repairing');

    const next = runningSession(dir, { change: {} }, { saved: settledOffDisk(saved) });
    await vi.waitFor(() => expect(next.session.planState?.isolation?.run.tasks[next.added()[0].id].status).toBe('conflict'), { timeout: 20_000 });
    next.repairs(both);
    expect((await next.mergeAll()).message).toContain('repairs it');
    const repair = await next.repaired();
    expect(next.added()).toHaveLength(1);
    expect(next.session.planState!.isolation!.run.tasks[repair.id].repairs).toBe(2);
    expect((await next.mergeAll()).message).toContain('Merged');
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('both\n');
  });
});

describe.skipIf(!hasGit)('in Guarded', () => {
  it('starts as any repair does, in the mode of the task whose work it repairs, and asks the user nothing new', async () => {
    const { s } = await conflicted({ config: { autonomousMode: false } });
    s.repairs(both);
    await s.mergeAll();
    const repair = await s.repaired();
    expect(s.session.isApproved(repair.id)).toBe(true);
    const [work, repairs] = vi.mocked(s.runner.spawn).mock.calls.map(([opts]) => opts);
    expect(repairs.mode).toEqual(work.mode);
  });
});

describe.skipIf(!hasGit)('a conflict no agent is asked to repair', () => {
  const asBefore = async (over: Parameters<typeof runningSession>[2] = {}, before: (dir: string) => void = () => undefined) => {
    const { dir, s } = await conflicted(over);
    before(dir);
    const { message, payload } = await s.mergeAll();
    expect({ added: s.added(), spawned: vi.mocked(s.runner.spawn).mock.calls.length, payload }).toEqual({ added: [], spawned: 1, payload: { kind: 'merge', result: { outcome: 'conflict', repo: '.', files: ['README.md'] } } });
    expect(message).toContain('README.md');
  };

  it('with ORDEWELL_NO_TAKE_IN=1', async () => {
    vi.stubEnv('ORDEWELL_NO_TAKE_IN', '1');
    await asBefore();
  });

  it('with conflict repair off', () => asBefore({ config: { conflictRepairAttempts: 0 } }));

  it('where the user\'s commits change what an agent loads as it starts', () => asBefore({}, (dir) => { userCommits(dir, { '.mcp.json': '{}\n' }); expect(existsSync(join(dir, '.mcp.json'))).toBe(true); }));
});
