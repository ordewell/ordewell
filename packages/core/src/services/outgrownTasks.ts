import { flattenTasks, runsAsOps, type RunnerId, type Task } from '../models/Task';
import type { RunnerModeInfo } from './ModeResolver';
import { isReadOnly } from './TaskEdit';

type RunnerModes = Partial<Record<RunnerId, readonly RunnerModeInfo[]>>;

/**
 * The AI tasks an edit lets do more than they could before it (ADR-0035): out
 * of read-only, into or out of the workspace as an ops task, into a repo they
 * could not write, or a person's step made a runner's. Each leaves the
 * approved set, since a yes covers a task as it would have run. One an edit
 * narrows stays in it, and what its prompt says is not read here. A script
 * task's body has its own rule (`rewrittenScripts`).
 */
export function outgrownTasks(before: readonly Task[], after: readonly Task[], runnerModes: RunnerModes | undefined): string[] {
  const prior = new Map(flattenTasks(before).map((t) => [t.id, t]));
  return flattenTasks(after).filter((now) => {
    const was = prior.get(now.id);
    if (!was || now.type !== 'ai' || was.type === 'script') return false;
    if (was.type !== 'ai') return true;
    if (isReadOnly(now, { runnerModes })) return false;
    return isReadOnly(was, { runnerModes }) || runsAsOps(was) !== runsAsOps(now) || writesMoreRepos(was, now);
  }).map((t) => t.id);
}

/** A list names the only repos a change task may write; without one it may write them all (ADR-0014). */
function writesMoreRepos(was: Task, now: Task): boolean {
  if (runsAsOps(now) || !was.repos?.length) return false;
  return !now.repos?.length || now.repos.some((repo) => !was.repos?.includes(repo));
}
