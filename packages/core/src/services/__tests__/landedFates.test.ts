import { describe, expect, it } from 'vitest';
import type { IsolationRun } from '../../interfaces/IWorktreeIsolation';
import { discardedLanded, landedLine, observeLanded, type LandedFates } from '../landedFates';
import { PlannerBriefing, type BriefingSource } from '../PlannerBriefing';

const run = (id: string, tasks: Record<string, boolean>, over: Partial<IsolationRun> = {}) => ({
  id,
  tasks: Object.fromEntries(Object.entries(tasks).map(([taskId, inHead]) => [taskId, { taskId, status: 'merged', repos: { '.': { changed: true } }, ...(inHead ? { inHead: true } : {}) }])),
  ...over,
}) as unknown as IsolationRun;

const INTO = "the user's branch";
const line = (told: LandedFates, now: LandedFates) => landedLine(told, now, INTO);

describe('what became of landed work', () => {
  it('is read off the run while there is one, a merge taken back out included', () => {
    const merged = observeLanded(undefined, run('r1', { a: true, b: false }), null);
    expect(merged).toEqual({ run: 'r1', tasks: { a: 'merged', b: 'waiting' } });
    expect(observeLanded(merged, run('r1', { a: false, b: false }), null)?.tasks).toEqual({ a: 'waiting', b: 'waiting' });
  });

  it('leaves out a task that landed no change', () => {
    const empty = run('r1', {});
    empty.tasks.a = { taskId: 'a', status: 'merged', repos: { '.': { changed: false } } } as never;
    expect(observeLanded(undefined, empty, null)?.tasks).toEqual({});
  });

  it.each([['r1', 'merged'], [null, 'discarded'], ['r0', 'discarded']])('with its run gone and %s the merged one, is %s', (mergedRun, fate) => {
    const waiting = observeLanded(undefined, run('r1', { a: false }), null);
    expect(observeLanded(waiting, null, mergedRun)?.tasks).toEqual({ a: fate });
  });

  it('stays known through the runs that follow', () => {
    const first = observeLanded(observeLanded(undefined, run('r1', { a: false }), null), null, 'r1');
    expect(observeLanded(first, run('r2', { b: false }), null)).toEqual({ run: 'r2', tasks: { a: 'merged', b: 'waiting' } });
  });

  it('is reverted only where the ledger let the landing go, not where a retry dropped its record', () => {
    const waiting = observeLanded(undefined, run('r1', { a: false, b: false }), null);
    const after = run('r1', {}, { reverted: true, landings: { b: { '.': ['c1'] } } } as never);
    expect(observeLanded(waiting, after, null)?.tasks).toEqual({ a: 'reverted', b: 'waiting' });
  });

  it('is discarded, never merged, where a discard deleted the branch and kept a record', () => {
    const waiting = observeLanded(undefined, run('r1', { a: false, b: false }), null)!;
    const left = run('r1', { a: true });
    const after = discardedLanded(observeLanded(waiting, left, null)!, waiting.tasks, left);
    expect(after.tasks).toEqual({ a: 'discarded', b: 'discarded' });
    expect(observeLanded(after, left, null)?.tasks).toEqual({ a: 'discarded', b: 'discarded' });
  });

  it('still waits where a discard was refused before it took anything', () => {
    const left = run('r1', { a: false });
    const waiting = observeLanded(undefined, left, null)!;
    expect(discardedLanded(waiting, waiting.tasks, left).tasks).toEqual({ a: 'waiting' });
  });
});

describe('landed work whose integration branch is gone', () => {
  const gone = run('r1', { a: true });
  gone.tasks.a.branchGone = true;

  it('is called neither merged nor waiting, also where the run was cleared before anyone looked', () => {
    const waiting = observeLanded(undefined, run('r1', { a: false }), null);
    expect(observeLanded(waiting, gone, null)?.tasks).toEqual({ a: 'gone' });
    expect(observeLanded(waiting, null, 'r1', gone)?.tasks).toEqual({ a: 'gone' });
  });

  it('is no longer called merged where a merge git found before went with it', () => {
    expect(observeLanded({ run: 'r1', tasks: { a: 'merged' } }, gone, null)?.tasks).toEqual({ a: 'undone' });
  });
});

describe('the line itself', () => {
  it.each<[LandedFates, LandedFates, string | null]>([
    [{}, {}, null],
    [{}, { a: 'waiting' }, null],
    [{ a: 'merged' }, { a: 'merged', b: 'waiting' }, null],
    [{}, { a: 'merged' }, "Landed work: 1 task merged into the user's branch; none waits to be merged."],
    [{ a: 'merged' }, { a: 'merged', b: 'merged', c: 'merged', d: 'waiting', e: 'waiting' }, "Landed work: 2 tasks merged into the user's branch; 2 still wait to be merged."],
    [{}, { a: 'merged', b: 'discarded', c: 'reverted' }, "Landed work: 1 task merged into the user's branch, 1 discarded (work gone), 1 reverted; none waits to be merged."],
    [{ a: 'merged' }, { a: 'waiting' }, 'Landed work: 1 task waits to be merged.'],
    [{ a: 'merged' }, { a: 'undone', b: 'merged' }, "Landed work: 1 task merged into the user's branch, 1 no longer in the user's branch as merged (taken out or rewritten); none waits to be merged."],
    // Nobody knows whether it is merged, so nothing is said of it, nor that nothing waits.
    [{}, { a: 'gone' }, null],
    [{ a: 'waiting' }, { a: 'gone', b: 'merged' }, "Landed work: 1 task merged into the user's branch."],
  ])('told %j, now %j', (told, now, said) => { expect(line(told, now)).toBe(said); });
});

describe('what the planner hears of it', () => {
  function briefing() {
    const at = { fates: {} as LandedFates, compactions: 0 };
    const b = new PlannerBriefing({ autorun: () => false, scope: () => ({ enabledRunners: [], allowlist: {} }), tasks: () => [], compactions: () => at.compactions, surfaceFacts: () => null, landed: () => ({ fates: at.fates, into: INTO }) } as unknown as BriefingSource);
    b.opened(false);
    return { at, b };
  }
  const MERGED = "Landed work: 1 task merged into the user's branch; none waits to be merged.";

  it('is said again by the turn after one that gave no answer, and then no more', () => {
    const { at, b } = briefing();
    at.fates = { a: 'merged' };
    expect(b.brief().blocks).toEqual([MERGED]);
    const turn = b.brief();
    expect(turn.blocks).toEqual([MERGED]);
    turn.heard();
    expect(b.brief().blocks).toEqual([]);
  });

  it('is said again where a compaction may have taken it out', () => {
    const { at, b } = briefing();
    at.fates = { a: 'merged' };
    b.brief().heard();
    at.compactions = 1;
    const turn = b.brief();
    expect(turn.blocks).toEqual([MERGED]);
    turn.heard();
    expect(b.brief().blocks).toEqual([]);
  });

  it('is not said of a merge the planner made itself, whose answer told it', () => {
    const { at, b } = briefing();
    at.fates = { a: 'waiting' };
    const turn = b.brief();
    at.fates = { a: 'merged' };
    b.landedKnown();
    turn.heard();
    expect(b.brief().blocks).toEqual([]);
  });

  it('counts what moved while a turn ran for the turn after it', () => {
    const { at, b } = briefing();
    at.fates = { a: 'waiting' };
    const turn = b.brief();
    at.fates = { a: 'merged' };
    turn.heard();
    expect(b.brief().blocks).toEqual([MERGED]);
  });
});
