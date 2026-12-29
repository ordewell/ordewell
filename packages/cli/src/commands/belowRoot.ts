import { DaemonRefusal, goneTaskText, resolveUserTaskRef, type RunTask, type TreePlanRow } from '@ordewell/core';
import type { ApiClient } from '../apiClient';
import { sanitize, truncate } from '../tui/ansi';
import { andBelow, livePlansBelow } from '../tui/state';

export { andBelow };

/** A plan below the root and its reference to a task, as `ordewell plans` prints it: `1/2:#3`. */
const BELOW = /^(?:root\/)?([1-9]\d*(?:\/[1-9]\d*)*):(\S.*)$/s;

export function parseBelow(written: string): { path: string; ref: string } | null {
  const [, path, ref] = BELOW.exec(written.trim()) ?? [];
  return path && ref ? { path, ref } : null;
}

const OLDER = 'The Ordewell server running here is an older version that cannot';
const RESTART = 'Restart it to update it: `ordewell stop --server`, then run the command again.';

/** A daemon that lacks a route answers a bare 404; everything else it says in its own words. */
export function belowFailure(err: unknown, cannot: string): string {
  return err instanceof DaemonRefusal && err.status === 404 && !err.code ? `${OLDER} ${cannot}. ${RESTART}` : (err as Error).message;
}

export const planPath = (node: string): string => node.replace(/^root\//, '');

/** An author's title on one line, as text a terminal does nothing with. */
export const oneLine = (text: string, cols = 80): string => truncate(sanitize(text).replace(/\s+/g, ' ').trim(), cols);

/** The same, whole, for a line that says what a person is asked about. */
export const wholeTitle = (title: string): string => oneLine(title, Infinity);

export const planNamed = (plan: Pick<TreePlanRow, 'node' | 'title'>): string => `plan ${planPath(plan.node)} "${oneLine(plan.title)}"`;

/** One task of a plan below the root, found where it was named and nowhere else. */
export interface BelowTask {
  /** As it was asked for, `1/2:#3`. */
  written: string;
  plan: TreePlanRow;
  task: RunTask;
}

/** Throws in plain words where the path names no one plan, or that plan has no such task. */
export async function findBelow(api: ApiClient, sessionId: string, written: string): Promise<BelowTask> {
  const named = parseBelow(written);
  if (!named) throw new Error(`"${written}" names no task below this plan.`);
  const { at } = await api.getPlanTree(sessionId, { under: named.path }).catch((err: unknown) => { throw new Error(belowFailure(err, 'reach a task in a subplanner\'s plan')); });
  if (!at) throw new Error(`"${named.path}" names no plan below this one. \`ordewell plans\` lists them.`);
  const { run } = await api.getChild(sessionId, at.sessionId);
  const task = resolveUserTaskRef(run.tasks, named.ref, run.taskNumbers);
  const gone = task ? undefined : goneTaskText(run.taskNumbers, run.tasks, named.ref);
  if (gone) throw new Error(`In p${planNamed(at).slice(1)}, ${gone}`);
  if (!task) throw new Error(`P${planNamed(at).slice(1)} has no task "${named.ref}". \`ordewell plans ${named.path}\` shows its tasks.`);
  return { written, plan: at, task };
}

/** How many plans stop with a delegated task: those below its own. */
export async function plansUnder(api: ApiClient, sessionId: string, { plan, task }: BelowTask): Promise<number> {
  const { children } = await api.listChildren(sessionId);
  const own = children.filter((child) => child.parent === plan.sessionId && child.taskId === task.id && child.state !== 'ended').at(-1);
  return own ? livePlansBelow(children, own.sessionId) : 0;
}

/** The question a task waits at, as the daemon compares it; undefined while it waits at none. */
export const questionOf = (task: RunTask): string | undefined => (task.status === 'awaiting_user' && task.awaitingReason === 'checkpoint' ? task.checkpoint : undefined);
