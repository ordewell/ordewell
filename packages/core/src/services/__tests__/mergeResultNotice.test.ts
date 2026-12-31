import { describe, it, expect } from 'vitest';
import { blockNotice, blockNotices, describeMergeResult, mergeOutcome, repairedLanded, repairedNotice, retriesWhen, stoppedForYou } from '../mergeResultNotice';
import type { IsolationLandedTask } from '../../interfaces/IWorktreeIsolation';

const repairedTask = (order: number, files?: string[]): IsolationLandedTask => ({
  taskId: `r${order}`, order, title: `Task ${order}`, ...(files ? { repairedFiles: files } : {}),
});

describe('repairedNotice — the landing note a surface appends', () => {
  it('says nothing when no landed task was repaired', () => {
    expect(repairedNotice({ landed: [{ taskId: 'p', order: 1, title: 'Task p' }] })).toBe('');
  });

  it('names a repaired task and its files, as a leading-space sentence', () => {
    expect(repairedNotice({ landed: [repairedTask(1, ['a.ts', 'b.ts'])] })).toBe(' Task 1 (a.ts, b.ts) landed through a conflict repair.');
  });

  it('names more than one repaired task', () => {
    expect(repairedNotice({ landed: [repairedTask(1, ['a.ts']), repairedTask(2, ['b.ts']), repairedTask(3)] }))
      .toBe(' Task 1 (a.ts) and Task 2 (b.ts) landed through conflict repairs.');
  });

  it('names no task whose repair listed no file, and leaves no empty brackets', () => {
    expect(repairedNotice({ landed: [repairedTask(1, [])] })).toBe('');
    expect(repairedLanded({ landed: [repairedTask(1, [])] })).toEqual([]);
  });

  it('leaves no empty brackets in a merge note either', () => {
    expect(mergeOutcome({ outcome: 'merged' }, 'ordewell/r1/integration', false, [repairedTask(1, [])]).message)
      .toBe('Merged ordewell/r1/integration into your checked-out branch.');
  });
});

describe('blockNotice — one repo, one line', () => {
  it('words each reason a Merge all can stop on', () => {
    const branch = 'ordewell/r1/integration';
    expect(blockNotice({ repo: 'api', reason: 'merge-in-progress', files: [] })).toBe('api has a merge in progress');
    expect(blockNotice({ repo: 'api', reason: 'conflict', files: ['a.ts', 'b.ts'] })).toBe('api would conflict in a.ts, b.ts');
    expect(blockNotice({ repo: 'api', reason: 'uncommitted-changes', files: ['a.ts'] })).toBe('api has uncommitted changes to a.ts');
    expect(blockNotice({ repo: 'api', reason: 'partial-landing', files: [] })).toBe('api holds part of a task whose landing could not be rolled back');
    expect(blockNotice({ repo: 'api', reason: 'git-error', files: [] })).toBe('git could not check api');
    expect(blockNotice({ repo: '.', reason: 'wrong-branch', files: [], expected: 'main', actual: 'feature-x' }))
      .toBe('your checkout is on feature-x; this run started on main');
    expect(blockNotice({ repo: 'api', reason: 'wrong-branch', files: [], expected: 'main', rebasing: true }))
      .toBe('api is in the middle of a rebase; this run started on main');
    expect(blockNotice({ repo: 'api', reason: 'wrong-branch', files: [], expected: branch, actual: undefined }))
      .toBe(`api is on a detached HEAD; this run started on ${branch}`);
  });

  it('calls a workspace that is one repo the user\'s checkout, never "."', () => {
    expect(blockNotice({ repo: '.', reason: 'merge-in-progress', files: [] })).toBe('your checkout has a merge in progress');
    expect(blockNotice({ repo: '.', reason: 'conflict', files: ['a.ts'] })).toBe('your checkout would conflict in a.ts');
    expect(blockNotice({ repo: '.', reason: 'uncommitted-changes', files: ['x'] })).toBe('your checkout has uncommitted changes to x');
    const built = Array.from({ length: 22 }, (_, i) => `dist/${i}.js`);
    expect(blockNotice({ repo: '.', reason: 'uncommitted-changes', files: built })).toBe(`your checkout has uncommitted changes to ${built.slice(0, 20).join(', ')}, +2 more`);
    expect(blockNotice({ repo: '.', reason: 'partial-landing', files: [] })).toBe('your checkout holds part of a task whose landing could not be rolled back');
    expect(blockNotice({ repo: '.', reason: 'git-error', files: [] })).toBe('git could not check your checkout');
    expect(blockNotice({ repo: '.', reason: 'index-locked', files: [] })).toBe('another git process held your checkout\'s index lock (.git/index.lock)');
  });

  it('names the repo and the branch that is gone with work the run landed there', () => {
    const branch = 'ordewell/r1/integration';
    const dropped = { repo: '.', reason: 'dropped-commits', files: [], branch: 'main', commits: ['Too early'] } as const;
    expect(blockNotice({ ...dropped, files: [], commits: ['Too early'] })).toBe('main no longer has commits this run took in from it ("Too early"), and merging would bring them back');
    expect(blockNotice({ repo: 'api', reason: 'dropped-commits', files: [], branch: 'main' })).toBe('main in api no longer has commits this run took in from it, and merging would bring them back');
    expect(describeMergeResult({ outcome: 'blocked', blocked: [{ ...dropped, files: [], commits: ['Too early'] }] }, branch, false).message).toContain(`Commit again what you want to keep and press Merge all again, or merge ${branch} with git`);
    expect(blockNotice({ repo: 'api', reason: 'integration-gone', files: [], branch }))
      .toBe('ordewell/r1/integration is gone from api, and it held work this run landed there');
    expect(stoppedForYou({ outcome: 'blocked', blocked: [{ repo: '.', reason: 'integration-gone', files: [], branch }] }))
      .toBe('ordewell/r1/integration is gone from your repository, and it held work this run landed there: put that right with git');
  });

  it('names the user\'s git setting a merge would meet, and leaves the choice to them', () => {
    const block = { reason: 'git-setting' as const, files: [], setting: 'merge.ff=only', effect: 'refuse it, as the branch has commits this run does not' };
    expect(blockNotice({ repo: 'api', ...block })).toBe('the git setting merge.ff=only, in api, has git refuse it, as the branch has commits this run does not');
    expect(describeMergeResult({ outcome: 'blocked', blocked: [{ repo: '.', ...block }] }, 'ordewell/r1/integration', false).message)
      .toBe('Merged nothing: the git setting merge.ff=only has git refuse it, as the branch has commits this run does not. Merge ordewell/r1/integration with git the way you want it, or change the setting and press Merge all again.');
  });

  it('keeps every blocked repo in the order Merge all named them', () => {
    expect(blockNotices([
      { repo: 'api', reason: 'conflict', files: ['a.ts'] },
      { repo: 'web', reason: 'uncommitted-changes', files: ['b.ts'] },
    ])).toEqual(['api would conflict in a.ts', 'web has uncommitted changes to b.ts']);
  });
});

describe('a Merge all that had nothing to merge', () => {
  it.each([
    [false, false, 'Nothing was merged: no landed work is waiting for your checked-out branch.'],
    [true, false, 'Nothing was merged: no landed work is waiting for the checked-out branch of every repository.'],
    [false, true, "Nothing was merged: no landed work is waiting for its delegated task's branch."],
  ])('never says "Merged" (group %s, child plan %s)', (group, inChildPlan, message) => {
    expect(describeMergeResult({ outcome: 'merged', nothing: true }, 'ordewell/r1/integration', group, [repairedTask(1, ['a.ts'])], inChildPlan)).toEqual({ level: 'info', message });
  });

  it('is no failure', () => {
    expect(mergeOutcome({ outcome: 'merged', nothing: true }, 'ordewell/r1/integration', false).ok).toBe(true);
  });
});

describe('describeMergeResult — repaired tasks (ADR-0015)', () => {
  const repaired: IsolationLandedTask[] = [
    { taskId: 'r', order: 1, title: 'Task r', repairedFiles: ['a.ts', 'b.ts'] },
  ];

  it('names a repaired task and its files alongside a clean merge', () => {
    const { message } = describeMergeResult({ outcome: 'merged' }, 'ordewell/r1/integration', false, repaired);
    expect(message).toBe(
      'Merged ordewell/r1/integration into your checked-out branch. Task r (a.ts, b.ts) landed through a conflict repair.',
    );
  });

  it('names more than one repaired task', () => {
    const both = [...repaired, { taskId: 's', order: 2, title: 'Task s', repairedFiles: ['c.ts'] }];
    const { message } = describeMergeResult({ outcome: 'merged' }, 'ordewell/r1/integration', true, both);
    expect(message).toBe(
      'Merged ordewell/r1/integration into the checked-out branch of every repository. Task r (a.ts, b.ts) and Task s (c.ts) landed through conflict repairs.',
    );
  });

  it('says nothing extra when no landed task was repaired', () => {
    const { message } = describeMergeResult({ outcome: 'merged' }, 'ordewell/r1/integration', false, []);
    expect(message).toBe('Merged ordewell/r1/integration into your checked-out branch.');
  });

  it('defaults to no repaired tasks when the caller has none to report', () => {
    const { message } = describeMergeResult({ outcome: 'merged' }, 'ordewell/r1/integration', false);
    expect(message).toBe('Merged ordewell/r1/integration into your checked-out branch.');
  });
});

describe('describeMergeResult — a repo off the branch the run started on', () => {
  const branch = 'ordewell/r1/integration';

  it('names the branch checked out, the one the run started on, and the fix', () => {
    const { level, message } = describeMergeResult({
      outcome: 'blocked',
      blocked: [{ repo: 'api', reason: 'wrong-branch', files: [], expected: 'main', actual: 'feature-x' }],
    }, branch, true);
    expect(level).toBe('warn');
    expect(message).toBe(
      'Merged nothing: api is on feature-x; this run started on main. Check out main and press Merge all again.',
    );
  });

  it('says which repositories merged before one whose uncommitted edit git would not merge over', () => {
    const { level, message } = describeMergeResult({
      outcome: 'blocked',
      blocked: [{ repo: 'web', reason: 'uncommitted-changes', files: ['web.txt'] }],
      landed: ['api'],
    }, branch, true);
    expect(level).toBe('warn');
    expect(message).toBe('Stopped before web, which is as it was: web has uncommitted changes to web.txt. api was merged already and stays merged.');
  });

  it('speaks of the checkout for a lone repository, and of a detached HEAD', () => {
    const { message } = describeMergeResult({
      outcome: 'blocked',
      blocked: [{ repo: '.', reason: 'wrong-branch', files: [], expected: 'main' }],
    }, branch, false);
    expect(message).toBe(
      'Merged nothing: your checkout is on a detached HEAD; this run started on main. Check out main and press Merge all again.',
    );
  });

  it('sends a repository mid-rebase to finish or abort it, not to check a branch out', () => {
    const { message } = describeMergeResult({
      outcome: 'blocked',
      blocked: [{ repo: 'api', reason: 'wrong-branch', files: [], expected: 'main', rebasing: true }],
    }, branch, true);
    expect(message).toBe(
      'Merged nothing: api is in the middle of a rebase; this run started on main. Finish or abort the rebase in api, then press Merge all again.',
    );
  });

  it('names every repository that is off, with the branch each started on', () => {
    const { message } = describeMergeResult({
      outcome: 'blocked',
      blocked: [
        { repo: 'api', reason: 'wrong-branch', files: [], expected: 'main', actual: 'x' },
        { repo: 'web', reason: 'wrong-branch', files: [], expected: 'develop', actual: 'main' },
      ],
    }, branch, true);
    expect(message).toBe(
      'Merged nothing: api is on x; this run started on main; web is on main; this run started on develop. Check out the branch each repository started on and press Merge all again.',
    );
  });
});

describe('describeMergeResult — a merge git refused', () => {
  const branch = 'ordewell/r1/integration';

  it('quotes what git said for a lone repository instead of sending the user to a merge in progress', () => {
    const { level, message } = describeMergeResult({ outcome: 'failed', repo: '.', error: 'error: Your local changes to the following files would be overwritten by merge:' }, branch, false);
    expect(level).toBe('error');
    expect(message).toBe(`Could not merge ${branch}: git said "error: Your local changes to the following files would be overwritten by merge:". Your tree is as it was.`);
  });

  it('quotes what git said for the repository of a group, and names those already merged', () => {
    const { message } = describeMergeResult({ outcome: 'failed', repo: 'web', error: 'lint: subject is too long', landed: ['api'] }, branch, true);
    expect(message).toBe(`Could not merge ${branch} in web: git said "lint: subject is too long". api was merged already and stays merged.`);
  });

  it('still sends the user to their own merge in progress when git was never asked', () => {
    expect(describeMergeResult({ outcome: 'failed', repo: '.' }, branch, false).message)
      .toBe(`Could not merge ${branch}: finish or abort the merge already in progress, then try again.`);
    expect(describeMergeResult({ outcome: 'failed', repo: 'web', landed: ['api'] }, branch, true).message)
      .toBe(`Could not merge ${branch} in web: finish or abort any merge in progress there, then try again. api was merged already and stays merged.`);
  });
});

describe('mergeOutcome — the next step every surface gives', () => {
  const branch = 'ordewell/r1/integration';

  it('tells a lone repo with a conflict to merge it with git', () => {
    expect(mergeOutcome({ outcome: 'conflict', repo: '.', files: ['a.txt'] }, branch, false)).toEqual({
      ok: false,
      message: `Merging ${branch} conflicted in a.txt, so nothing changed. Merge it with git and resolve the conflict.`,
    });
  });

  it('names what repairs a conflict instead of asking for it to be resolved by hand', () => {
    const repairedBy = { taskId: 't9', title: 'Resolve conflicts with main' };
    expect(mergeOutcome({ outcome: 'conflict', repo: '.', files: ['a.txt'], repairedBy }, branch, false)).toEqual({
      ok: false,
      message: `Merging ${branch} conflicted in a.txt, so nothing changed. "Resolve conflicts with main" repairs it in the run: merge again once it has landed.`,
    });
    expect(mergeOutcome({ outcome: 'blocked', blocked: [{ repo: 'api', reason: 'conflict', files: ['src/a.ts'] }], repairedBy }, branch, true).message)
      .toBe('Merged nothing: api would conflict in src/a.ts. "Resolve conflicts with main" repairs it in the run: merge again once it has landed.');
  });

  it('tells a group that did not merge that each branch can be merged by hand', () => {
    const { ok, message } = mergeOutcome({
      outcome: 'blocked',
      blocked: [{ repo: 'api', reason: 'conflict', files: ['src/a.ts'] }],
    }, branch, true);

    expect(ok).toBe(false);
    expect(message).toBe(
      `Merged nothing: api would conflict in src/a.ts. Each repository's ${branch} is a plain branch you can merge by hand.`,
    );
  });

  it('words a clean merge of a lone repo as the branch the user has checked out', () => {
    expect(mergeOutcome({ outcome: 'merged' }, branch, false)).toEqual({ ok: true, message: `Merged ${branch} into your checked-out branch.` });
  });

  it('names each repo that blocked a group, why and in which files, before the hand-merge line', () => {
    const { ok, message } = mergeOutcome({
      outcome: 'blocked',
      blocked: [
        { repo: 'api', reason: 'conflict', files: ['src/a.ts'] },
        { repo: 'web', reason: 'uncommitted-changes', files: ['index.html'] },
      ],
    }, branch, true);

    expect(ok).toBe(false);
    expect(message).toContain('api would conflict in src/a.ts; web has uncommitted changes to index.html');
    expect(message).toContain(`Each repository's ${branch} is a plain branch you can merge by hand.`);
  });

  it('says which repos had landed when a group stopped part-way, and still offers the hand-merge', () => {
    const { ok, message } = mergeOutcome({ outcome: 'conflict', repo: 'web', files: ['w.txt'], landed: ['api'] }, branch, true);

    expect(ok).toBe(false);
    expect(message).toContain('conflicted in web (w.txt)');
    expect(message).toContain('api was merged already and stays merged.');
    expect(message).toContain(`Each repository's ${branch} is a plain branch you can merge by hand.`);
  });

  it('adds no hand-merge advice to a clean merge or a lone repo', () => {
    expect(mergeOutcome({ outcome: 'merged' }, branch, true)).toEqual({
      ok: true,
      message: `Merged ${branch} into the checked-out branch of every repository.`,
    });
    expect(mergeOutcome({ outcome: 'failed', repo: '.' }, branch, false).message)
      .toBe(`Could not merge ${branch}: finish or abort the merge already in progress, then try again.`);
  });
});

describe('a child plan\'s run, which merges into its delegated task\'s branch (ADR-0055 D12)', () => {
  const branch = 'ordewell/r2/integration';
  const said = (result: Parameters<typeof describeMergeResult>[0], group = false) => describeMergeResult(result, branch, group, [], true).message;

  it('says where the work went, in one repository and in several', () => {
    expect(said({ outcome: 'merged' })).toBe(`Merged ${branch} into its delegated task's branch.`);
    expect(said({ outcome: 'merged' }, true)).toBe(`Merged ${branch} into its delegated task's branch in every repository.`);
  });

  it('tells nobody to press Merge all, which no surface offers on a child', () => {
    expect(said({ outcome: 'blocked', blocked: [{ repo: '.', reason: 'wrong-branch', files: [], expected: 'ordewell/r1/d', actual: 'main' }] }))
      .toBe('Merged nothing: its delegated task\'s worktree is on main; this run started on ordewell/r1/d.');
    expect(retriesWhen({ outcome: 'conflict', repo: 'web' }, true)).toBe('Ordewell tries again by itself once its delegated task\'s branch moves in web');
  });

  it('names that worktree and branch when git refuses', () => {
    expect(said({ outcome: 'failed', repo: '.', error: 'hook said no' }))
      .toBe(`Could not merge ${branch}: git said "hook said no". Its delegated task's worktree is as it was.`);
    expect(stoppedForYou({ outcome: 'failed', repo: '.' }, true)).toBe('its delegated task\'s branch could not take the merge: look at it with git');
  });
});

describe('what the user does next about a merge that was stopped', () => {
  const said = (reason: 'uncommitted-changes' | 'merge-in-progress' | 'index-locked', repos = ['.']) =>
    describeMergeResult({ outcome: 'blocked', blocked: repos.map((repo) => ({ repo, reason, files: ['a.ts'] })) }, 'ordewell/r1/integration', repos.length > 1).message;

  it('names the step that clears it, in one sentence after why', () => {
    expect(said('uncommitted-changes')).toBe('Merged nothing: your checkout has uncommitted changes to a.ts. Commit or stash them, then merge again.');
    expect(said('merge-in-progress')).toBe('Merged nothing: your checkout has a merge in progress. Finish or abort it, then merge again.');
    expect(said('merge-in-progress', ['api', 'web'])).toMatch(/Finish or abort them, then merge again\.$/);
    expect(said('index-locked')).toMatch(/index lock \(\.git\/index\.lock\)\. Merge again once it is done\.$/);
  });
});
