import { checkoutRule, handoffBranchName, mergeTarget, reposWithWork } from '@ordewell/core/plan-utils';
import type { IsolationHandoff, IsolationMergeBlock, MergePreflightResponse } from '@ordewell/core';
import { mergeAllConfirmation, type ConfirmationRequest } from '@ordewell/ui/host';

/*
 * Merge all's preflight (ADR-0062 G8), as the dialog asks it: where the run
 * lands, what merging costs, and the user's own uncommitted files the merge
 * would collide with, per repository. Pure: the flow that calls the daemon is
 * mergeAll.ts.
 */

export type PreflightChoice = 'merge' | 'stash' | 'commit' | 'review';

export interface PreflightRow {
  repo: string;
  /** The branch it lands on, worded for a run that started detached too. */
  branch: string;
  /** What is checked out in place of that branch, so that a merge now would be refused. */
  elsewhere?: string;
  overlap: string[];
  otherDirty: boolean;
}

export interface PreflightModel {
  rows: PreflightRow[];
  /** Some repository holds an uncommitted file the merge also changes: merging now is not offered. */
  overlapping: boolean;
  request: ConfirmationRequest<PreflightChoice>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The daemon's answer, checked: a page trusts nothing it did not parse. */
export function parsePreflight(data: unknown): MergePreflightResponse | undefined {
  if (!isRecord(data) || typeof data.runId !== 'string' || typeof data.stashMessage !== 'string' || !Array.isArray(data.repos)) return undefined;
  const repos: MergePreflightResponse['repos'] = [];
  for (const raw of data.repos) {
    if (!isRecord(raw) || typeof raw.repo !== 'string' || !Array.isArray(raw.overlap)) return undefined;
    if (!raw.overlap.every((p): p is string => typeof p === 'string')) return undefined;
    repos.push({ repo: raw.repo, branch: typeof raw.branch === 'string' ? raw.branch : null, overlap: raw.overlap, otherDirty: raw.otherDirty === true, ...(typeof raw.checkedOut === 'string' || raw.checkedOut === null ? { checkedOut: raw.checkedOut } : {}) });
  }
  return { runId: data.runId, repos, stashMessage: data.stashMessage };
}

export function repoName(repo: string): string {
  return repo === '.' ? 'the workspace' : repo;
}

/** What was said about one repository. The workspace's own needs no name, so what was said starts the line. */
export function repoLine(repo: string, said: string): string {
  return repo === '.' ? said.charAt(0).toUpperCase() + said.slice(1) : `${repoName(repo)}: ${said}`;
}

type Handoff = Pick<IsolationHandoff, 'repos' | 'landed'>;

/**
 * The dialog for a preflight's answer. The merge's own words are ui's
 * (`mergeAllConfirmation`), so every host says the same thing; what this adds
 * is the integration branch by name and the files in the way.
 *
 * `opsRunning` names each ops task running in the checkout. Beside one, Stash
 * is not offered (ADR-0020): it takes the person's files out of the checkout
 * the task acts from, and puts them back after, under its feet.
 */
export function preflightModel(response: MergePreflightResponse, handoff: Handoff | null, midRun: boolean, opsRunning: readonly string[] = [], interrupted?: string): PreflightModel {
  // A repository the run left as it was gets no merge, so it is not said to.
  const landing = handoff ? response.repos.filter((r) => reposWithWork(handoff).includes(r.repo) || !handoff.repos.some(({ path }) => path === r.repo)) : response.repos;
  const rows = landing.map((r) => ({
    repo: r.repo,
    branch: r.branch ?? 'the detached HEAD it started on',
    ...(r.checkedOut === undefined ? {} : { elsewhere: r.checkedOut ?? 'no branch (a detached HEAD)' }),
    overlap: r.overlap,
    otherDirty: r.otherDirty,
  }));
  const overlapping = rows.some((r) => r.overlap.length > 0);
  const target = handoff ? mergeTarget(handoff) : 'the branch you have checked out';
  const merge = mergeAllConfirmation(target, handoff ? checkoutRule(handoff) : '', midRun, undefined, interrupted);
  const detail: string[] = [];
  if (handoff && handoff.repos.length > 0) {
    // Once the run is over the question itself says what is removed; mid-run it does not.
    detail.push(midRun
      ? `The integration branch ${handoffBranchName(handoff)} is merged, then the task worktrees are cleaned up.`
      : `The integration branch is ${handoffBranchName(handoff)}.`);
  }
  const stashing = overlapping && opsRunning.length === 0;
  if (stashing) {
    detail.push('You have uncommitted changes to files the run also changed. Commit them first, or stash them and restore them after.');
  } else if (overlapping) {
    const named = opsRunning.join(', ');
    detail.push(`You have uncommitted changes to files the run also changed. Commit them first. Stash is not offered while ops task ${named} ${opsRunning.length === 1 ? 'is' : 'are'} running in your checkout: it would take your files out from under ${opsRunning.length === 1 ? 'it' : 'them'}.`);
  } else if (rows.some((r) => r.otherDirty)) {
    detail.push('Your other uncommitted changes do not touch what the run changed, and stay as they are.');
  }
  const choices = !overlapping
    ? [{ id: 'merge' as const, label: 'Merge' }]
    : stashing
      ? [{ id: 'stash' as const, label: 'Stash and merge' }, { id: 'commit' as const, label: 'Commit first' }]
      : [{ id: 'commit' as const, label: 'Commit first' }];
  return {
    rows,
    overlapping,
    request: { kind: 'merge_all', message: merge.message, ...(detail.length ? { detail: detail.join('\n\n') } : {}), choices },
  };
}

/** The repositories a Stash choice sets files aside in, each with the files it sets aside. */
export function stashPlan(response: MergePreflightResponse): Array<{ repo: string; paths: string[] }> {
  return response.repos.filter((r) => r.overlap.length > 0).map((r) => ({ repo: r.repo, paths: r.overlap }));
}

/** Stash and merge where a merge is held, or why it is not offered there. */
export type StashOffer =
  | { kind: 'stash'; plan: Array<{ repo: string; paths: string[] }> }
  | { kind: 'reason'; reason: string };

/**
 * Whether Merge all's own Stash clears what holds a merge back (the gate and
 * the stopped notice, ADR-0062 G8): offered only where the preflight would
 * offer it and its stash takes every file in the way. The preflight sets
 * aside only files the merge changes and git does not ignore, so an ignored
 * file the merge writes, an untracked one where it writes a folder, or a staged change a merge commit is refused over, is left
 * to the person, and said. Null when no uncommitted change holds it.
 */
export function stashOffer(heldBy: readonly IsolationMergeBlock[], response: MergePreflightResponse, opsRunning: readonly string[] = []): StashOffer | null {
  const changes = heldBy.filter((b) => b.reason === 'uncommitted-changes');
  if (changes.length === 0) return null;
  const reason = (text: string): StashOffer => ({ kind: 'reason', reason: `Stash and merge is not offered${text}` });
  if (changes.length < heldBy.length) return reason(': more than your uncommitted changes holds this merge back.');
  if (opsRunning.length > 0) {
    const one = opsRunning.length === 1;
    return reason(` while ops task ${opsRunning.join(', ')} ${one ? 'is' : 'are'} running in your checkout: it would take your files out from under ${one ? 'it' : 'them'}. Commit your changes, or wait for ${one ? 'it' : 'them'} to finish.`);
  }
  const left = changes.flatMap((b) => {
    const set = new Set(response.repos.find((r) => r.repo === b.repo)?.overlap ?? []);
    return b.files.filter((file) => !set.has(file)).map((file) => (b.repo === '.' ? file : `${file} in ${b.repo}`));
  });
  const plan = stashPlan(response);
  if (left.length > 0 || plan.length === 0) {
    const named = left.length === 0 ? 'your uncommitted files' : left.length === 1 ? left[0] : `${left.slice(0, -1).join(', ')}, and ${left[left.length - 1]},`;
    return reason(`: ${named} ${left.length === 1 ? 'is' : 'are'} in the merge's way, and it would not set ${left.length === 1 ? 'that file' : 'those files'} aside. Commit, move or unstage ${left.length === 1 ? 'it' : 'them'} yourself.`);
  }
  return { kind: 'stash', plan };
}
