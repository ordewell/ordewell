import type { IsolationRepo, IsolationRun } from '../interfaces/IWorktreeIsolation';
import { isAncestor, tryGit, type GitInvoker, type GitResult } from './gitExec';
import { baseTakeInsIn } from './LandingLedger';

/*
 * What of an integration branch is the run's own work, and what it took in
 * from the user's branch while it ran (ADR-0013). The branch is one line of
 * first parents: landings, reverts, and the merges that took the user's
 * commits in, which the ledger names. Both readings leave those out, so
 * nothing from outside is ever shown, counted or kept as the run's.
 */

/** The record is a file a task's commands can write, so what it names is a commit id or nothing. */
const SHA = /^[a-f0-9]{40,64}$/;

/**
 * The commit the run's own work in a repo is diffed against: its start, with
 * all it has taken in from the user's branch since.
 */
export async function ownWorkBase(invoker: GitInvoker, run: IsolationRun, repo: IsolationRepo): Promise<string> {
  for (const { merge, theirs, base } of [...baseTakeInsIn(run, repo.path)].reverse()) {
    if (![merge, theirs, base].every((commit) => SHA.test(commit))) continue;
    // One a crash cut short never reached the branch.
    if (await isAncestor(invoker, repo.root, merge, `refs/heads/${repo.integrationBranch}`) !== 'yes') continue;
    return (await tryGit(invoker, repo.root, ['cat-file', '-e', `${base}^{commit}`])).ok ? base : theirs;
  }
  return repo.baseRef;
}

/**
 * The newest commit of the run's own on a repo's integration branch: its tip,
 * less any take-in on top; the run's start where it has none. As `rev-parse`
 * answers for the branch where git cannot read it.
 */
export async function ownTip(invoker: GitInvoker, run: IsolationRun, repo: IsolationRepo): Promise<GitResult> {
  const tip = await tryGit(invoker, repo.root, ['rev-parse', '--verify', '-q', `refs/heads/${repo.integrationBranch}^{commit}`]);
  const own = tip.ok ? await ownCommits(invoker, run, repo) : null;
  return own ? { ...tip, stdout: own[0] ?? repo.baseRef } : tip;
}

/** The run's own commits on a repo's integration branch, newest first; null where it took in nothing, so every one is its own, or git cannot say. */
export async function ownCommits(invoker: GitInvoker, run: IsolationRun, repo: IsolationRepo): Promise<string[] | null> {
  const takenIn = new Set(baseTakeInsIn(run, repo.path).map(({ merge }) => merge));
  if (takenIn.size === 0) return null;
  const line = await tryGit(invoker, repo.root, ['rev-list', '--first-parent', `${repo.baseRef}..refs/heads/${repo.integrationBranch}`]);
  return line.ok ? line.stdout.split(/\r?\n/).filter((commit) => commit && !takenIn.has(commit)) : null;
}
