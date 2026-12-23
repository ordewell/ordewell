import type { Task } from '../models/Task';
import { runnerLabel } from './RunnerAccounts';

/**
 * Whose usage limit it is (#402): the account a runner signs in with, or,
 * with `model`, that one model's on it, which holds back no other model.
 */
export interface LimitScope {
  runner: string;
  model?: string;
}

/** One string per scope, for what waits on a limit or is held by it. A runner's own key is its id. */
export function limitKey({ runner, model }: LimitScope): string {
  return model === undefined ? runner : `${runner}\n${model}`;
}

export function limitOfKey(key: string): LimitScope {
  const at = key.indexOf('\n');
  return at < 0 ? { runner: key } : { runner: key.slice(0, at), model: key.slice(at + 1) };
}

/** Who hit the limit, for the user: "OpenCode", or "opencode/glm-5.3 on OpenCode". */
export function limitOwner({ runner, model }: LimitScope): string {
  return model === undefined ? runnerLabel(runner) : `${model} on ${runnerLabel(runner)}`;
}

/** The limit among `held` that a start on `runner` with `model` would meet, the account's first. */
export function heldBy(runner: string, model: string | undefined, ...held: (ReadonlySet<string> | undefined)[]): LimitScope | null {
  const meets = (scope: LimitScope) => held.some((keys) => keys?.has(limitKey(scope)));
  if (meets({ runner })) return { runner };
  return model !== undefined && meets({ runner, model }) ? { runner, model } : null;
}

/** A task paused on one model's limit and since assigned another model, which that limit does not hold. */
export function movedOffLimit(task: Readonly<Pick<Task, 'limitedModel' | 'assignedModel'>>): boolean {
  return task.limitedModel !== undefined && task.assignedModel !== undefined && task.assignedModel.modelId !== task.limitedModel;
}
