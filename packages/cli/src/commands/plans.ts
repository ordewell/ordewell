import { spendCount, type ChildPlanEntry, type TreeOverview, type TreePlanRow } from '@ordewell/core';
import type { ApiClient } from '../apiClient';
import { expandSessionId, flag, hasFlag, positionals, readLastSession, workspaceOf } from '../utils';
import { iconFor } from '../utils/output';
import { belowFailure, oneLine, planPath } from './belowRoot';
import { connect, fail } from './shared';

const USAGE = 'Usage: ordewell plans [session] [plan] [--session-id <id>] [--workspace /path] [--json]\nA plan is written as this command prints it: 1, or 1/2 for the second plan under it.';
const PATH = /^(?:root\/)?[1-9]\d*(?:\/[1-9]\d*)*$/;

/** The session and the plan the words name. One number can be either, and is then refused rather than read as one of them. */
function targetOf(subArgs: string[]): { sessionId: string; path?: string; scope: string } {
  const workspace = workspaceOf(subArgs);
  const words = positionals(subArgs);
  const flagged = flag(subArgs, '--session-id');
  const last = readLastSession(workspace)?.sessionId;
  if (words.length > (flagged ? 1 : 2)) fail(USAGE);
  const [first, second] = words;
  let session = flagged;
  let path = flagged ? first : second;
  if (!flagged && first !== undefined && second === undefined) {
    const full = expandSessionId(first, workspace);
    if (PATH.test(first) && full !== first) fail(`"${first}" could be plan ${first} of the last session or ${full}: say which with --session-id.`);
    if (PATH.test(first)) path = first;
    else session = full;
  } else if (!flagged && first !== undefined) {
    session = expandSessionId(first, workspace);
  }
  if (path !== undefined && !PATH.test(path)) fail(`"${path}" is not a plan.`, USAGE);
  const sessionId = session ?? last;
  if (!sessionId) fail(`No session specified. Use --session-id <id> or run \`ordewell plan\` in ${workspace} first.`);
  return { sessionId, ...(path ? { path: planPath(path) } : {}), scope: sessionId === last ? '' : ` --session-id ${sessionId}` };
}

/** Every page of the view, since a printed list has no next one to press. */
async function wholeTree(api: ApiClient, sessionId: string, under?: string): Promise<TreeOverview> {
  const first = await api.getPlanTree(sessionId, under ? { under } : {});
  const plans = new Map(first.plans.map((plan) => [plan.sessionId, plan]));
  for (let next = first.next; next;) {
    const page = await api.getPlanTree(sessionId, { ...(under ? { under } : {}), from: next });
    for (const plan of page.plans) plans.set(plan.sessionId, plan);
    next = page.next !== undefined && page.next > next ? page.next : undefined;
  }
  return { ...first, plans: [...plans.values()], next: undefined };
}

const COUNTS = [['running', 'running'], ['waiting', 'waiting'], ['failed', 'failed'], ['skipped', 'skipped']] as const;
const ENDED: Partial<Record<TreePlanRow['status'], string>> = { completed: 'done', failed: 'failed', skipped: 'skipped' };

/** Each plan under the one above it, in the order they were opened. */
const byPath = (a: TreePlanRow, b: TreePlanRow): number => {
  const [one, two] = [a, b].map(({ node }) => planPath(node).split('/').map(Number)) as [number[], number[]];
  for (let i = 0; i < Math.min(one.length, two.length); i += 1) if (one[i] !== two[i]) return (one[i] ?? 0) - (two[i] ?? 0);
  return one.length - two.length;
};

function planLines(plan: TreePlanRow, waits: string[]): string[] {
  const path = planPath(plan.node);
  const pad = ' '.repeat(path.length + 2);
  const over = plan.state === 'ended';
  const total = plan.tasks && Object.values(plan.tasks).reduce((sum: number, n: number) => sum + n, 0);
  const counts = plan.tasks ? [`${plan.tasks.completed} of ${total} done`, ...COUNTS.flatMap(([key, word]) => (plan.tasks?.[key] ? [`${plan.tasks[key]} ${word}`] : []))].join(', ') : '';
  const tokens = plan.tokens ? `${spendCount(plan.tokens.spent, plan.tokens.estimated)} tokens spent${over ? '' : `, ${spendCount(plan.tokens.left, plan.tokens.estimated)} left`}` : '';
  const doing = [counts, tokens].filter(Boolean).join(' · ');
  return [
    `${path}  ${oneLine(plan.title)} (task ${plan.task}): ${over ? ENDED[plan.status] ?? 'ended' : plan.state}`,
    ...(doing ? [`${pad}${doing}`] : []),
    ...(waits.length > 0 ? waits.map((line) => `${pad}${line}`) : plan.waitsFor ? [`${pad}waits for ${oneLine(plan.waitsFor, 160)}`] : []),
  ];
}

/**
 * How the plans below a session's own are doing (ADR-0055 D20), or one of them
 * with its tasks, named as `cancel`, `continue` and `checkpoint` take them.
 */
export async function handlePlans(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const { sessionId, path, scope } = targetOf(subArgs);
  const api = await connect(subArgs, injectedApi);
  let view: TreeOverview;
  let children: readonly ChildPlanEntry[];
  try {
    view = await wholeTree(api, sessionId, path);
    ({ children } = await api.listChildren(sessionId));
  } catch (err) {
    fail(belowFailure(err, 'list the plans of a session'));
  }
  if (hasFlag(subArgs, '--json')) {
    console.log(JSON.stringify(view, null, 2));
    return;
  }

  const left = (plan: TreePlanRow): string[] => (plan.state === 'ended' ? [] : children.find((child) => child.sessionId === plan.sessionId)?.leftToPerson ?? []);
  const { at, tasks = [] } = view;
  if (at) {
    const asked = left(at).flatMap((id) => tasks.find((task) => task.id === id) ?? []);
    const waits = asked.length > 0 ? ['waits for you:', ...asked.map(({ ref }) => `  \`ordewell checkpoint ${ref} approve|reject [reason]${scope}\``)] : [];
    for (const line of planLines(at, waits)) console.log(line);
    console.log('');
    for (const task of tasks) console.log(`  ${task.ref}  ${iconFor(task.status)} ${oneLine(task.title)}${task.plan ? ` (plan ${planPath(task.plan)})` : ''}`);
    if (view.moreTasks) console.log(`  +${view.moreTasks} more, those done left out first`);
    if (tasks.length === 0) console.log('  No task yet.');
    console.log('');
    if (at.state !== 'ended') console.log(`Act on a task: \`ordewell cancel|continue|checkpoint ${planPath(at.node)}:#<n>${scope}\`.`);
  }
  if (view.total === 0) {
    if (!at) console.log('No subplanner has started in this session yet.');
    return;
  }
  const { working, parked, ended } = view.states;
  const said = ([[working, 'working'], [parked, 'parked'], [ended, 'ended']] as const).filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`).join(', ');
  console.log(`${view.total} plan${view.total === 1 ? '' : 's'}${at ? ' below it' : ''}: ${said}.\n`);
  const top = at ? at.depth : 0;
  for (const plan of [...view.plans].sort(byPath)) {
    const waits = left(plan).length > 0 ? [`waits for you: \`ordewell plans ${planPath(plan.node)}${scope}\` shows what`] : [];
    const indent = '  '.repeat(Math.max(0, plan.depth - top - 1));
    for (const line of planLines(plan, waits)) console.log(`${indent}${line}`);
  }
}
