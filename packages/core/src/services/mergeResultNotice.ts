import type { IsolationLandedTask, IsolationMergeBlock, IsolationMergeResult } from '../interfaces/IWorktreeIsolation';
import { SELF_REPO } from './repoPath';
import { capConflictFiles } from './conflictFiles';

// `inChildPlan`, below: a child plan's run merges into its delegated task's branch, in that task's worktree, never the user's (ADR-0055 D12).

/** What a run of a one-repo workspace merges into, and the tree that is checked out in, as whoever reads of the run calls them. */
export const branchWords = (inChildPlan = false): string => place(SELF_REPO, inChildPlan);
export const checkoutWords = (inChildPlan = false): string => tree(SELF_REPO, inChildPlan);

/** The tree a merge goes into, as the user calls it: a workspace that is one repo has it at ".", which no user calls it. */
function tree(repo: string, inChildPlan: boolean): string {
  if (repo !== SELF_REPO) return repo;
  return inChildPlan ? 'its delegated task\'s worktree' : 'your checkout';
}

/** Build output a run committed can stand in a merge's way by the thousand. */
const FILES_NAMED = 20;

const inFiles = (files: readonly string[] | undefined): string => (files?.length ? ` in ${capConflictFiles([...files], FILES_NAMED)}` : '');

/** One repo that kept "Merge all" from touching anything, as part of one line. */
export function blockNotice({ repo, reason, files, expected, actual, rebasing, branch, commits, setting, effect }: IsolationMergeBlock, inChildPlan = false): string {
  const where = tree(repo, inChildPlan);
  switch (reason) {
    case 'merge-in-progress': return `${where} has a merge in progress`;
    case 'conflict': return `${where} would conflict in ${files.join(', ')}`;
    case 'uncommitted-changes': return `${where} has uncommitted changes to ${capConflictFiles(files, FILES_NAMED)}`;
    case 'partial-landing': return `${where} holds part of a task whose landing could not be rolled back`;
    case 'wrong-branch': return `${where} is ${actual ? `on ${actual}` : rebasing ? 'in the middle of a rebase' : 'on a detached HEAD'}; this run started on ${expected}`;
    case 'index-locked': return `another git process held ${where}'s index lock (.git/index.lock)`;
    case 'integration-gone': return integrationGoneNotice(repo, branch);
    case 'dropped-commits': return droppedCommitsNotice(repo, branch, commits);
    case 'git-setting': return gitSettingNotice(repo, setting, effect);
    case 'git-error': return `git could not check ${where}`;
  }
}

/** A repo whose integration branch is gone though the run landed work there, as a clause; Merge all and a task's start both say it. */
export function integrationGoneNotice(repo: string, branch = 'its integration branch'): string {
  return `${branch} is gone from ${repo === SELF_REPO ? 'your repository' : repo}, and it held work this run landed there`;
}

/** A repo whose user took commits off their branch that the run had taken in, as a clause. */
export function droppedCommitsNotice(repo: string, branch = 'your branch', commits: readonly string[] = []): string {
  const named = commits.length > 0 ? ` (${commits.map((subject) => `"${subject}"`).join(', ')})` : '';
  return `${branch}${repo === SELF_REPO ? '' : ` in ${repo}`} no longer has commits this run took in from it${named}, and merging would bring them back`;
}

/** A repo whose user's own git setting stands against the merge, as a clause. */
export function gitSettingNotice(repo: string, setting = 'a merge setting', effect = 'refuse it'): string {
  return `the git setting ${setting}${repo === SELF_REPO ? '' : `, in ${repo},`} has git ${effect}`;
}

/** Every repo's reason, in the order "Merge all" named them, so a surface can list them or join them. */
export function blockNotices(blocked: readonly IsolationMergeBlock[], inChildPlan = false): string[] {
  return blocked.map((block) => blockNotice(block, inChildPlan));
}

/** Where a merge stopped, as the user calls it. */
function place(repo: string, inChildPlan: boolean): string {
  if (repo !== SELF_REPO) return repo;
  return inChildPlan ? 'its delegated task\'s branch' : 'your branch';
}

/**
 * Why an automatic merge stopped for the user, and what they do about it, as
 * a clause: what a conflict, a partial landing or a git error leaves them to
 * put right, which nothing but them clears.
 */
export function stoppedForYou(stop: Exclude<IsolationMergeResult, { outcome: 'merged' }>, inChildPlan = false): string {
  switch (stop.outcome) {
    case 'conflict':
      return `merging into ${place(stop.repo, inChildPlan)} conflicts${stop.files?.length ? ` in ${stop.files.join(', ')}` : ''}: merge it with git and resolve the conflict, or change ${inChildPlan ? 'that' : 'your'} branch so it no longer conflicts`;
    case 'failed':
      return stop.error
        ? `git said "${stop.error}"${stop.repo === SELF_REPO ? '' : ` in ${stop.repo}`}: put right what it names`
        : `${place(stop.repo, inChildPlan)} could not take the merge: look at it with git`;
    case 'blocked':
      return `${blockNotices(stop.blocked, inChildPlan).join('; ')}: put that right with git`;
  }
}

/** When an automatic merge that stopped for the user is tried again, as a sentence without its full stop. */
export function retriesWhen(stop: Exclude<IsolationMergeResult, { outcome: 'merged' }>, inChildPlan = false): string {
  const repos = [...new Set(stop.outcome === 'blocked' ? stop.blocked.map((b) => b.repo) : [stop.repo])].filter((repo) => repo !== SELF_REPO);
  const where = repos.length > 0 ? ` in ${repos.join(', ')}` : '';
  // No surface offers a person Merge all on a child plan.
  return inChildPlan
    ? `Ordewell tries again by itself once its delegated task's branch moves${where}`
    : `Ordewell tries again by itself once your checked-out branch moves${where}, or when you use Merge all`;
}

/** What the user does next about repos one and the same thing kept back; empty where nothing single clears them, or it is for git to say. */
function nextStep(blocked: IsolationMergeBlock[], integration: string): string {
  const all = (reason: IsolationMergeBlock['reason']): boolean => blocked.length > 0 && blocked.every((b) => b.reason === reason);
  if (all('uncommitted-changes')) return ' Commit or stash them, then merge again.';
  if (all('merge-in-progress')) return ` Finish or abort ${blocked.length === 1 ? 'it' : 'them'}, then merge again.`;
  if (all('index-locked')) return ' Merge again once it is done.';
  if (blocked.length > 0 && blocked.every((b) => b.reason === 'dropped-commits')) return ` Commit again what you want to keep and press Merge all again, or merge ${integration} with git and leave out what you dropped.`;
  if (blocked.length > 0 && blocked.every((b) => b.reason === 'git-setting')) return ` Merge ${integration} with git the way you want it, or change the setting and press Merge all again.`;
  if (blocked.length === 0 || blocked.some((b) => b.reason !== 'wrong-branch')) return '';
  const rebasing = blocked.filter((b) => b.rebasing);
  if (rebasing.length > 0) {
    const where = rebasing.map((b) => (b.repo === SELF_REPO ? 'your checkout' : b.repo)).join(', ');
    return ` Finish or abort the rebase in ${where}${rebasing.length < blocked.length ? ' and check out the branch each other repository started on' : ''}, then press Merge all again.`;
  }
  const started = [...new Set(blocked.map((b) => b.expected))];
  return started.length === 1 && blocked.length === 1
    ? ` Check out ${started[0]} and press Merge all again.`
    : ' Check out the branch each repository started on and press Merge all again.';
}

/** What repairs the conflict a merge met, and what is left to do; empty where nothing does. */
function repairedByNotice(result: IsolationMergeResult): string {
  return result.outcome !== 'merged' && result.repairedBy ? ` "${result.repairedBy.title}" repairs it in the run: merge again once it has landed.` : '';
}

/** Which repos a "Merge all" that stopped part-way had merged already; merges into the user's branches are never undone. */
export function landedNotice(landed: string[]): string {
  if (landed.length === 0) return 'Nothing was merged.';
  return landed.length === 1 ? `${landed[0]} was merged already and stays merged.` : `${landed.join(', ')} were merged already and stay merged.`;
}

/** Landed tasks that only landed after a conflict repair (ADR-0015). */
export function repairedLanded(handoff: { landed: readonly IsolationLandedTask[] }): IsolationLandedTask[] {
  return handoff.landed.filter((t) => t.repairedFiles?.length);
}

/**
 * So the reviewer knows where to look (ADR-0015): every landed task that only
 * landed after a repair, with the files it was started for — a leading-space
 * sentence for appending after a full stop, empty when none did. A landing whose
 * record names no file is left out, so no empty brackets are ever printed.
 */
export function repairedNotice(handoff: { landed: readonly IsolationLandedTask[] }): string {
  const repaired = repairedLanded(handoff);
  if (repaired.length === 0) return '';
  const named = repaired.map((t) => `${t.title}${t.repairedFiles?.length ? ` (${capConflictFiles(t.repairedFiles)})` : ''}`);
  const list = named.length === 1 ? named[0] : `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`;
  return ` ${list} landed through ${repaired.length === 1 ? 'a conflict repair' : 'conflict repairs'}.`;
}

/**
 * How "Merge all" went, in words every surface shares. `group` is whether the
 * run spans more than a lone repo at `.`; only a merge into every repository
 * has something to say about that. `repaired` names the landed tasks that only
 * landed after a conflict repair (ADR-0015), so a clean-looking merge still
 * points review at what changed to get there.
 */
export function describeMergeResult(
  result: IsolationMergeResult,
  branch: string,
  group: boolean,
  repaired: readonly IsolationLandedTask[] = [],
  inChildPlan = false,
): { level: 'info' | 'warn' | 'error'; message: string } {
  const { level, message } = howItWent(result, branch, group, repaired, inChildPlan);
  return { level, message: `${message}${repairedByNotice(result)}` };
}

function howItWent(result: IsolationMergeResult, branch: string, group: boolean, repaired: readonly IsolationLandedTask[], inChildPlan: boolean): { level: 'info' | 'warn' | 'error'; message: string } {
  const untouched = `${inChildPlan ? 'its delegated task\'s worktree' : 'your tree'} is as it was.`;
  switch (result.outcome) {
    case 'merged': {
      const into = inChildPlan
        ? `its delegated task's branch${group ? ' in every repository' : ''}`
        : group ? 'the checked-out branch of every repository' : 'your checked-out branch';
      if (result.nothing) return { level: 'info', message: `Nothing was merged: no landed work is waiting for ${into}.` };
      const base = `Merged ${branch} into ${into}.`;
      const repairedNoticeText = repairedNotice({ landed: repaired });
      return { level: 'info', message: `${base}${repairedNoticeText}` };
    }
    case 'blocked':
      // Refused by git part-way, in a repo a preflight could not look at first: those before it took theirs.
      if (result.landed?.length) {
        const stoppedAt = result.blocked.map((b) => b.repo).join(', ');
        return { level: 'warn', message: `Stopped before ${stoppedAt}, which is as it was: ${blockNotices(result.blocked, inChildPlan).join('; ')}. ${landedNotice(result.landed)}` };
      }
      return { level: 'warn', message: `Merged nothing: ${blockNotices(result.blocked, inChildPlan).join('; ')}.${inChildPlan ? '' : nextStep(result.blocked, branch)}` };
    case 'conflict':
      return {
        level: 'warn',
        message: result.repo === SELF_REPO
          ? `Merging ${branch} conflicted${inFiles(result.files)}, so nothing changed.`
          : `Merging ${branch} conflicted in ${result.repo}${result.files?.length ? ` (${result.files.join(', ')})` : ''}, so it was aborted there. ${landedNotice(result.landed ?? [])}`,
      };
    case 'failed': {
      const lone = result.repo === SELF_REPO;
      const where = lone ? '' : ` in ${result.repo}`;
      // Without git's words the only cause left is the user's own unfinished merge, the one case that never asks git.
      if (result.error) {
        return { level: 'error', message: `Could not merge ${branch}${where}: git said "${result.error}". ${lone ? `${untouched[0].toUpperCase()}${untouched.slice(1)}` : landedNotice(result.landed ?? [])}` };
      }
      return {
        level: 'error',
        message: lone
          ? `Could not merge ${branch}: finish or abort the merge already in progress, then try again.`
          : `Could not merge ${branch}${where}: finish or abort any merge in progress there, then try again. ${landedNotice(result.landed ?? [])}`,
      };
    }
  }
}

/** How a merge about to begin will be told; see {@link mergeWording}. */
export interface MergeWording {
  /** Why it stopped and what the user does next, as the one line every surface says of it. */
  stopped(result: Exclude<IsolationMergeResult, { outcome: 'merged' }>): string;
  /** What a merge that went through brought in through a conflict repair (ADR-0015): a leading-space sentence, or empty. */
  repaired: string;
}

/**
 * The words for the merge of a run, addressed to its user. Taken before it: a
 * full merge clears the run up, with the names it would be told by.
 */
export function mergeWording(branch: string, group: boolean, repaired: readonly IsolationLandedTask[], inChildPlan = false): MergeWording {
  return {
    // No person merges a child plan's branch by hand: it comes in through its task.
    stopped: (result) => (inChildPlan ? describeMergeResult(result, branch, group, repaired, true) : mergeOutcome(result, branch, group, repaired)).message,
    repaired: repairedNotice({ landed: repaired }),
  };
}

/**
 * What "Merge all" did and what the user can do next, in words every surface
 * shares: a group takes the shared wording and, when nothing or not everything
 * merged, is told the integration branches are plain branches to merge by hand;
 * a lone repo whose merge conflicted is told to resolve it with git.
 */
export function mergeOutcome(
  result: IsolationMergeResult,
  branch: string,
  group: boolean,
  repaired: readonly IsolationLandedTask[] = [],
): { ok: boolean; message: string } {
  const ok = result.outcome === 'merged';
  const underRepair = result.outcome !== 'merged' && result.repairedBy !== undefined;
  if (!group && result.outcome === 'conflict' && !result.landed?.length && !underRepair) {
    return { ok, message: `Merging ${branch} conflicted${inFiles(result.files)}, so nothing changed. Merge it with git and resolve the conflict.` };
  }
  const { message } = describeMergeResult(result, branch, group, repaired);
  return { ok, message: ok || !group || underRepair ? message : `${message} Each repository's ${branch} is a plain branch you can merge by hand.` };
}
