import { describe, expect, it } from 'vitest';
import type { IsolationMergeBlock, MergePreflightResponse } from '@ordewell/core';
import { parsePreflight, preflightModel, repoName, stashOffer, stashPlan } from '../preflight';
import { HANDOFF } from './fixtures';

const CLEAN: MergePreflightResponse = { runId: 'r1', stashMessage: 'ordewell: before merging r1', repos: [{ repo: '.', branch: 'main', overlap: [], otherDirty: false }] };
const OVERLAP: MergePreflightResponse = {
  runId: 'r1',
  stashMessage: 'ordewell: before merging r1',
  repos: [
    { repo: '.', branch: 'main', overlap: ['src/a.ts', 'src/b.ts'], otherDirty: true },
    { repo: 'web', branch: null, overlap: [], otherDirty: true },
  ],
};

describe('Merge all\'s preflight', () => {
  it('reads only an answer it can check', () => {
    expect(parsePreflight(CLEAN)).toEqual(CLEAN);
    expect(parsePreflight({ runId: 'r1', stashMessage: 'm', repos: [{ repo: '.', overlap: [3] }] })).toBeUndefined();
    expect(parsePreflight({ runId: 'r1', repos: [] })).toBeUndefined();
    expect(parsePreflight(null)).toBeUndefined();
  });

  it('offers a plain merge when nothing of the user\'s is in the way, naming where it lands', () => {
    const model = preflightModel(CLEAN, HANDOFF, false);
    expect(model.overlapping).toBe(false);
    expect(model.request.choices).toEqual([{ id: 'merge', label: 'Merge' }]);
    expect(model.request.message).toMatch(/^Merge the isolated run into main\./);
    expect(model.request.detail).toMatch(/^The integration branch is ordewell\/r1\/integration\.$/);
    expect(model.rows).toEqual([{ repo: '.', branch: 'main', overlap: [], otherDirty: false }]);
  });

  it('says first that the run was cut off, and how far it came', () => {
    expect(preflightModel(CLEAN, HANDOFF, false, [], '1 of 2 passed, interrupted').request.message)
      .toMatch(/^Merge the isolated run into main\. The run is not finished: 1 of 2 passed, interrupted\. /);
  });

  it('lists the overlapping files per repo and offers Stash or Commit, never a plain merge', () => {
    const model = preflightModel(OVERLAP, HANDOFF, false);
    expect(model.overlapping).toBe(true);
    expect(model.request.choices.map((c) => c.id)).toEqual(['stash', 'commit']);
    expect(model.request.detail).toMatch(/uncommitted changes to files the run also changed/);
    expect(model.rows.map((r) => [r.repo, r.branch, r.overlap])).toEqual([
      ['.', 'main', ['src/a.ts', 'src/b.ts']],
      ['web', 'the detached HEAD it started on', []],
    ]);
  });

  it('offers no Stash beside a running ops task, and says why (ADR-0020)', () => {
    const model = preflightModel(OVERLAP, HANDOFF, true, ['#3 "Deploy"']);
    expect(model.request.choices.map((c) => c.id)).toEqual(['commit']);
    expect(model.request.detail).toMatch(/Stash is not offered while ops task #3 "Deploy" is running in your checkout/);
    expect(preflightModel(CLEAN, HANDOFF, true, ['#3 "Deploy"']).request.choices.map((c) => c.id)).toEqual(['merge']);
  });

  it('says other uncommitted changes stay put when they do not overlap', () => {
    const model = preflightModel({ ...CLEAN, repos: [{ ...CLEAN.repos[0]!, otherDirty: true }] }, HANDOFF, false);
    expect(model.request.detail).toMatch(/do not touch what the run changed, and stay as they are/);
  });

  it('words a merge mid-run as one the run goes on after', () => {
    const { request } = preflightModel(CLEAN, HANDOFF, true);
    expect(request.message).toMatch(/^Merge what the run has landed so far/);
    expect(request.detail).toMatch(/ordewell\/r1\/integration is merged, then the task worktrees are cleaned up/);
  });

  it('lists only the repositories the merge changes', () => {
    const repo = (path: string, landed: typeof HANDOFF.landed) => ({ ...HANDOFF.repos[0]!, path, landed });
    const handoff = { ...HANDOFF, repos: [repo('api', HANDOFF.landed), repo('web', [])] };
    const model = preflightModel({ ...CLEAN, repos: [{ ...CLEAN.repos[0]!, repo: 'api' }, { ...CLEAN.repos[0]!, repo: 'web', branch: 'trunk' }] }, handoff, false);
    expect(model.rows.map((r) => r.repo)).toEqual(['api']);
  });

  it('stashes only the overlapping files, in the repos that hold them', () => {
    expect(stashPlan(OVERLAP)).toEqual([{ repo: '.', paths: ['src/a.ts', 'src/b.ts'] }]);
    expect(stashPlan(CLEAN)).toEqual([]);
  });

  it('names the workspace root in words', () => {
    expect([repoName('.'), repoName('web')]).toEqual(['the workspace', 'web']);
  });
});

describe('Stash and merge, for a merge the checkout holds back', () => {
  const held = (repo: string, files: string[]): IsolationMergeBlock => ({ repo, reason: 'uncommitted-changes', files });

  it('is not offered for any other block', () => {
    expect(stashOffer([{ repo: '.', reason: 'index-locked', files: [] }], OVERLAP)).toBeNull();
    expect(stashOffer([{ repo: '.', reason: 'wrong-branch', files: [], expected: 'main', actual: 'dev' }], OVERLAP)).toBeNull();
    expect(stashOffer([], OVERLAP)).toBeNull();
  });

  it('is offered when the preflight sets aside every file in the way, with the files it sets aside in each repository', () => {
    expect(stashOffer([held('.', ['src/a.ts'])], OVERLAP)).toEqual({ kind: 'stash', plan: [{ repo: '.', paths: ['src/a.ts', 'src/b.ts'] }] });
  });

  it('is offered for a block in one repository of several, setting aside only there', () => {
    const several: MergePreflightResponse = { ...OVERLAP, repos: [{ repo: '.', branch: 'main', overlap: [], otherDirty: true }, { repo: 'web', branch: 'main', overlap: ['app.ts'], otherDirty: false }] };
    expect(stashOffer([held('web', ['app.ts'])], several)).toEqual({ kind: 'stash', plan: [{ repo: 'web', paths: ['app.ts'] }] });
  });

  it('says why instead while an ops task runs in the checkout, as Merge all does', () => {
    expect(stashOffer([held('.', ['src/a.ts'])], OVERLAP, ['#3 "Deploy"'])).toEqual({
      kind: 'reason',
      reason: 'Stash and merge is not offered while ops task #3 "Deploy" is running in your checkout: it would take your files out from under it. Commit your changes, or wait for it to finish.',
    });
  });

  it('says why instead when something besides uncommitted changes holds the merge back', () => {
    expect(stashOffer([held('.', ['src/a.ts']), { repo: 'web', reason: 'merge-in-progress', files: [] }], OVERLAP)).toEqual({
      kind: 'reason',
      reason: 'Stash and merge is not offered: more than your uncommitted changes holds this merge back.',
    });
  });

  it('says why instead when a file in the way is not one the preflight sets aside', () => {
    // An untracked file where the merge writes a folder, or a staged change when the merge needs a merge commit.
    expect(stashOffer([held('.', ['src/a.ts', 'notes']), held('web', ['staged.ts'])], OVERLAP)).toEqual({
      kind: 'reason',
      reason: 'Stash and merge is not offered: notes, and staged.ts in web, are in the merge\'s way, and it would not set those files aside. Commit, move or unstage them yourself.',
    });
  });
});
