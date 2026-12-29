import { flattenTasks, runsAsOps, type RunnerId, type Task } from '../models/Task';
import { underProtectedPath } from '../models/Delegation';
import { asksMoreGrants } from './Mandate';
import type { RunnerModeInfo } from './ModeResolver';
import { isReadOnly } from './TaskEdit';

type RunnerModes = Partial<Record<RunnerId, readonly RunnerModeInfo[]>>;

/**
 * The AI and delegated tasks an edit lets do more than they could before it
 * (ADR-0035): out of read-only, into or out of the workspace as an ops task,
 * into a repo they could not write, a person's step made a runner's, or a task
 * made a subplanner's, granted more or let into a protected path. Each leaves
 * the approved set, since a yes covers a task as it would have run. One an edit
 * narrows stays in it, and what its prompt or goal says is not read here, nor
 * is a budget, which has its own question (ADR-0056 M5). A script task's body
 * has its own rule (`rewrittenScripts`).
 */
export function outgrownTasks(before: readonly Task[], after: readonly Task[], runnerModes: RunnerModes | undefined): string[] {
  const prior = new Map(flattenTasks(before).map((t) => [t.id, t]));
  return flattenTasks(after).filter((now) => {
    const was = prior.get(now.id);
    if (!was || now.type === 'user' || now.type === 'script' || was.type === 'script') return false;
    if (was.type !== now.type) return true;
    if (now.type === 'delegated') return delegatesMore(was, now);
    if (isReadOnly(now, { runnerModes })) return false;
    return isReadOnly(was, { runnerModes }) || runsAsOps(was) !== runsAsOps(now) || writesMoreRepos(was, now);
  }).map((t) => t.id);
}

/** A list names the only repos a change task may write; without one it may write them all (ADR-0014). */
function writesMoreRepos(was: Task, now: Task): boolean {
  if (runsAsOps(now) || !was.repos?.length) return false;
  return !now.repos?.length || now.repos.some((repo) => !was.repos?.includes(repo));
}

/** A read-only one lands nothing, so there its protected paths hold nothing back. */
function delegatesMore(was: Task, now: Task): boolean {
  if (asksMoreGrants(was, now)) return true;
  if (now.readOnly) return false;
  return was.readOnly === true || (was.protectedPaths ?? []).some((path) => !(now.protectedPaths ?? []).some((rule) => covers(rule, path)));
}

/** The same rule, or the folder it is in; two patterns are told apart by their text alone. */
const covers = (rule: string, path: string): boolean => rule === path || (!`${rule}${path}`.includes('*') && underProtectedPath(path, rule));
