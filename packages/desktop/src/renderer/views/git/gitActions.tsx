import { uiText } from '@ordewell/core/plan-utils';
import type { ConfirmDifference, LandingBranchHeld } from '@ordewell/core';
import { DaemonRefusal } from '@ordewell/core/plan-utils';
import type { FrameApi } from '../../frame/api';
import { PLANNER_TAB } from '../../frame/layout';
import { daemonHost } from '../../session/DaemonHost';
import { confirmWith } from '../../session/ConfirmDialog';
import { messageOf } from '../../session/daemon';
import { readLog, runGitAction, type BranchInfo, type Branches, type GitAction, type StashInfo } from './gitData';
import { notifyCheckoutChange } from '../checkout/checkoutEvents';
import { plural, repoDisplay, splitUpstream } from './gitModel';
import { gitStoreFor, runName } from './gitStore';
import './git.css';

/*
 * The Git view's actions on the user's checkout (ADR-0062 G1–G7). Each one
 * says which repository, branch and worktree it acts on before it runs, sends
 * what it said so the daemon can check it against the repository now, and
 * words a refusal as what happened: a run holds the branch, the repository
 * moved since it was shown, git said no.
 */

export interface GitContext {
  api: FrameApi;
  repo: string;
  branches: Branches;
}

/** The three things every confirm names. */
interface Target {
  branch: string;
  /** What is notable about the branch: commits not merged, the upstream a pull reads. */
  branchNote?: string;
  /** The worktree, as a sentence: the person's own checkout is the only one an action acts on. */
  worktree?: string;
}

function checkoutPath(ctx: GitContext): string {
  return ctx.branches.worktrees.find((tree) => tree.main)?.path ?? repoDisplay(ctx.api.workspace, ctx.repo).path;
}

function TargetRows({ ctx, target }: { ctx: GitContext; target: Target }): JSX.Element {
  const repo = repoDisplay(ctx.api.workspace, ctx.repo);
  return (
    <dl className="git-target">
      <dt>{uiText('Repository')}</dt>
      <dd>{repo.name} <span className="muted">{repo.path}</span></dd>
      <dt>{uiText('Branch')}</dt>
      <dd>{target.branch}{target.branchNote && <span className="muted"> — {target.branchNote}</span>}</dd>
      <dt>{uiText('Worktree')}</dt>
      <dd>{target.worktree ?? uiText('your checkout')} <span className="muted">{checkoutPath(ctx)}</span></dd>
    </dl>
  );
}

/** Asks one yes/no question that names its target; Cancel and Esc are no. */
async function ask(ctx: GitContext, question: { message: string; detail?: string; yes: string; target: Target; destructive?: boolean }): Promise<boolean> {
  const answer = await confirmWith(
    {
      kind: 'git_action',
      message: question.message,
      ...(question.detail ? { detail: question.detail } : {}),
      ...(question.destructive ? { destructive: true } : {}),
      choices: [{ id: 'yes', label: question.yes }],
    },
    <TargetRows ctx={ctx} target={question.target} />,
  );
  return answer === 'yes';
}

const BANNER = 'git-action';

function say(ctx: GitContext, tone: 'warning' | 'error', title: string, body?: string): void {
  const off = ctx.api.showBanner({ id: BANNER, tone, title, ...(body ? { body } : {}), actions: [{ label: uiText('Dismiss'), run: () => off() }] });
}

/** A live run holds this branch: said in words, with the way to the run (ADR-0062 G7). */
async function refuse(ctx: GitContext, verb: string, held: LandingBranchHeld): Promise<void> {
  const store = gitStoreFor(ctx.api);
  const runs = await store.runsFor([held]);
  const run = runName(runs, held);
  const answer = await confirmWith(
    {
      kind: 'git_landing_branch_held',
      message: `Can’t ${verb} ${held.branch}`,
      detail: uiText('{upperCase}{slice} is live, and it lands on {branch}. Switching or deleting it now would land the run’s work somewhere else. Wait for the run to finish, or stop it first.', { upperCase: run[0]!.toUpperCase(), slice: run.slice(1), branch: held.branch }),
      cancelLabel: 'Close',
      choices: [{ id: 'open', label: uiText('Open run') }],
    },
    <TargetRows ctx={ctx} target={{ branch: uiText('{run} lands here', { run }), worktree: uiText('your checkout') }} />,
  );
  if (answer !== 'open') return;
  await openRun(ctx.api, held);
}

/** Opens the run a branch belongs to, and its task's tab when the branch is a task's, the planner's when not. */
export async function openRun(api: FrameApi, owner: { sessionId: string; taskId?: string }): Promise<void> {
  const host = daemonHost(api.workspace);
  if (host.sessionId !== owner.sessionId) await host.open(owner.sessionId);
  if (owner.taskId) host.revealTask(owner.taskId);
  else api.openTab(PLANNER_TAB);
}

type Outcome = { done: true } | { stale: ConfirmDifference } | { done: false };

/**
 * Sends one action. `verb` completes "Can’t …" and "Could not …"; `done` is
 * what is announced. A refusal is shown here and answered as `done: false`,
 * except a stale confirm, which the caller draws again with what is there now.
 */
async function perform(ctx: GitContext, action: GitAction, verb: string, done: string): Promise<Outcome> {
  const store = gitStoreFor(ctx.api);
  try {
    const result = await runGitAction(ctx.api.workspace, ctx.repo, action);
    await store.refresh(ctx.repo);
    // The Checkout reads the same working tree: a switch, pull or stash changes what it lists.
    notifyCheckoutChange();
    ctx.api.announce(done);
    if (result.warning) say(ctx, 'warning', done, result.warning);
    return { done: true };
  } catch (error) {
    if (error instanceof DaemonRefusal) {
      const held = error.code === 'landing_branch_held' ? error.landingBranchHeld : undefined;
      if (held) { await refuse(ctx, verb, held); return { done: false }; }
      const stale = error.code === 'confirm_stale' ? error.confirmStale : undefined;
      if (stale) return { stale };
      // A stash that is gone, a branch Ordewell made, git's own refusal: the lists may have moved, so they are read again.
      void store.refresh(ctx.repo);
      say(ctx, 'error', error.code === 'git_failed' ? `Git could not ${verb}` : `Could not ${verb}`, error.message);
      return { done: false };
    }
    say(ctx, 'error', `Could not ${verb}`, messageOf(error));
    return { done: false };
  }
}

const MAX_REDRAWS = 3;

export async function switchBranch(ctx: GitContext, branch: string): Promise<void> {
  const from = ctx.branches.current ?? uiText('a detached HEAD');
  const ok = await ask(ctx, {
    message: uiText('Switch {from} to {branch}?', { from, branch }),
    detail: uiText('Your uncommitted changes come with you when they fit the other branch; git refuses the switch when they do not.'),
    yes: `Switch to ${branch}`,
    target: { branch: `${from} → ${branch}` },
  });
  if (!ok) return;
  await perform(ctx, { route: 'git.switch', branch }, `switch away from ${from}`, uiText('Switched {name} to {branch}.', { name: repoDisplay(ctx.api.workspace, ctx.repo).name, branch }));
}

/** Whether deleting `branch` would drop commits no other branch holds: a guess the daemon checks, and corrects when it is wrong. */
async function guessUnmerged(ctx: GitContext, branch: BranchInfo): Promise<boolean> {
  if (branch.upstream) return branch.ahead > 0;
  try {
    const page = await readLog(ctx.api.workspace, ctx.repo, { limit: 200 });
    return !page.commits.some((commit) => commit.sha === branch.sha);
  } catch {
    return true;
  }
}

export async function deleteBranch(ctx: GitContext, name: string, redraw?: { unmerged: boolean; note: string; times: number }): Promise<void> {
  const branch = ctx.branches.local.find((b) => b.name === name);
  if (!branch) return;
  const unmerged = redraw?.unmerged ?? await guessUnmerged(ctx, branch);
  const into = ctx.branches.current ?? 'HEAD';
  const ok = await ask(ctx, {
    message: uiText('Delete branch {name}?', { name }),
    detail: [
      redraw?.note,
      unmerged
        ? 'Its commits are not all merged elsewhere. Deleting it leaves them reachable only through the reflog.'
        : 'Everything on it is merged, so deleting it loses no commits.',
    ].filter(Boolean).join(' '),
    yes: `Delete ${name}`,
    destructive: true,
    target: { branch: name, branchNote: unmerged ? `commits not merged into ${into}` : `merged into ${into}`, worktree: uiText('your checkout (not checked out here)') },
  });
  if (!ok) return;
  const outcome = await perform(ctx, { route: 'git.branchDelete', branch: name, unmerged }, `delete ${name}`, `Deleted ${name}.`);
  if ('stale' in outcome && (redraw?.times ?? 0) < MAX_REDRAWS) {
    const now = typeof outcome.stale.now === 'boolean' ? outcome.stale.now : unmerged;
    await gitStoreFor(ctx.api).refresh(ctx.repo);
    await deleteBranch(ctx, name, { unmerged: now, note: uiText('It changed since you looked: the repository holds something different now.'), times: (redraw?.times ?? 0) + 1 });
  } else if ('stale' in outcome) {
    say(ctx, 'error', `Could not delete ${name}`, uiText('The repository keeps changing under it. Try again once it settles.'));
  }
}

export async function createBranch(ctx: GitContext, name: string, from: string, switchTo: boolean): Promise<boolean> {
  const outcome = await perform(
    ctx,
    { route: 'git.branch', name, from, switch: switchTo },
    `create ${name}`,
    switchTo ? uiText('Created {name} from {from} and switched to it.', { name, from }) : uiText('Created {name} from {from}.', { name, from }),
  );
  return 'done' in outcome && outcome.done;
}

export async function stashChanges(ctx: GitContext, message: string): Promise<void> {
  const branch = ctx.branches.current ?? uiText('a detached HEAD');
  const text = message.trim();
  const ok = await ask(ctx, {
    message: uiText('Stash your changes on {branch}?', { branch }),
    detail: text ? uiText('Saved as “{text}”. Your checkout goes back to the last commit.', { text }) : uiText('Your checkout goes back to the last commit; the stash keeps what you had.'),
    yes: uiText('Stash changes'),
    target: { branch },
  });
  if (!ok) return;
  await perform(ctx, { route: 'git.stash', ...(text ? { message: text } : {}) }, uiText('stash your changes'), uiText('Stashed your changes.'));
}

export async function popStash(ctx: GitContext, stash: StashInfo): Promise<void> {
  const branch = ctx.branches.current ?? uiText('a detached HEAD');
  const ok = await ask(ctx, {
    message: uiText('Pop {ref}?', { ref: stash.ref }),
    detail: uiText('“{message}” is applied to your checkout and leaves the list once it applies cleanly.', { message: stash.message }),
    yes: `Pop ${stash.ref}`,
    target: { branch, branchNote: `applied on top of ${branch}` },
  });
  if (!ok) return;
  await perform(ctx, { route: 'git.stashPop', stash: stash.sha }, `pop ${stash.ref}`, `Popped ${stash.ref}.`);
}

export async function dropStash(ctx: GitContext, stash: StashInfo): Promise<void> {
  const branch = ctx.branches.current ?? uiText('a detached HEAD');
  const ok = await ask(ctx, {
    message: uiText('Drop {ref}?', { ref: stash.ref }),
    detail: uiText('“{message}” is deleted from the stash list, and its changes with it.', { message: stash.message }),
    yes: `Drop ${stash.ref}`,
    destructive: true,
    target: { branch, branchNote: uiText('not changed') },
  });
  if (!ok) return;
  await perform(ctx, { route: 'git.stashDrop', stash: stash.sha }, `drop ${stash.ref}`, `Dropped ${stash.ref}.`);
}

/** The remote and branch a pull or push of the current branch means: its upstream's, else the first remote's under the branch's own name. */
export function syncTarget(branches: Branches): { remote: string; branch: string; tracked: boolean } | undefined {
  const current = branches.local.find((b) => b.current);
  if (!current) return undefined;
  if (current.upstream) return { ...splitUpstream(current.upstream), tracked: true };
  const remote = branches.remote[0]?.name.split('/')[0];
  return remote ? { remote, branch: current.name, tracked: false } : undefined;
}

export async function fetchRepo(ctx: GitContext): Promise<void> {
  const repo = repoDisplay(ctx.api.workspace, ctx.repo).name;
  const started = await gitStoreFor(ctx.api).sync(ctx.repo, 'fetch', async () => {
    await perform(ctx, { route: 'git.fetch' }, `fetch ${repo}`, `Fetched ${repo}.`);
  });
  if (!started) ctx.api.announce(uiText('{repo} is already syncing.', { repo }));
}

async function sync(ctx: GitContext, which: 'pull' | 'push', redraw = 0): Promise<void> {
  const current = ctx.branches.local.find((b) => b.current);
  const target = syncTarget(ctx.branches);
  if (!current || !target) return;
  const upstream = `${target.remote}/${target.branch}`;
  const pull = which === 'pull';
  const count = pull ? current.behind : current.ahead;
  const ok = await ask(ctx, {
    message: pull ? uiText('Pull {upstream} into {name}?', { upstream, name: current.name }) : uiText('Push {name} to {upstream}?', { name: current.name, upstream }),
    detail: pull
      ? uiText('Pulling changes the files in your checkout. Git refuses it when your uncommitted changes are in the way.')
      : target.tracked ? undefined : uiText('{name} has no upstream yet, so this publishes it to {remote}.', { name: current.name, remote: target.remote }),
    yes: pull ? `Pull from ${target.remote}` : `Push to ${target.remote}`,
    target: {
      branch: current.name,
      branchNote: target.tracked
        ? `${plural(count, 'commit')} ${pull ? 'behind' : 'ahead of'} ${upstream}`
        : `${pull ? 'reads' : 'writes'} ${upstream}`,
    },
  });
  if (!ok) return;
  const action = { remote: target.remote, branch: target.branch };
  // The mark goes up after the answer, not before the question: while the dialog is open nothing is running.
  let outcome: Outcome = { done: false };
  const started = await gitStoreFor(ctx.api).sync(ctx.repo, which, async () => {
    outcome = await perform(
      ctx,
      pull ? { route: 'git.pull', ...action } : { route: 'git.push', ...action },
      `${which} ${upstream}`,
      pull ? uiText('Pulled {upstream} into {name}.', { upstream, name: current.name }) : uiText('Pushed {name} to {upstream}.', { name: current.name, upstream }),
    );
  });
  if (!started) { ctx.api.announce(uiText('{name} is already syncing.', { name: repoDisplay(ctx.api.workspace, ctx.repo).name })); return; }
  if ('stale' in outcome) {
    // The branch or its upstream moved while the question was open: ask again about what is true now.
    await gitStoreFor(ctx.api).refresh(ctx.repo);
    if (redraw < MAX_REDRAWS) await sync({ ...ctx, branches: gitStoreFor(ctx.api).getSnapshot().branches ?? ctx.branches }, which, redraw + 1);
    else say(ctx, 'error', `Could not ${which} ${upstream}`, uiText('The repository keeps changing under it. Try again once it settles.'));
  }
}

export const pullBranch = (ctx: GitContext): Promise<void> => sync(ctx, 'pull');
export const pushBranch = (ctx: GitContext): Promise<void> => sync(ctx, 'push');
