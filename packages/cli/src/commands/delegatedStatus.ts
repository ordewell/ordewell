import { awaitingLabel, delegatedRowView, isInterrupted, resumeLabel, walkPlan, type ChildPlanView, type Escalation, type RunTask, type Task } from '@ordewell/core';
import type { ApiClient } from '../apiClient';
import { sanitize, visibleQuestion } from '../tui/ansi';
import { askedText } from '../tui/askedText';
import { taskIcon } from '../utils/output';
import { planPath, wholeTitle } from './belowRoot';

/** The plan a delegated task of `parentId` has, when the daemon holds or saved one. */
export type ChildPlans = (parentId: string, taskId: string) => ChildPlanView | undefined;

/** The answer a wait takes, said after it. */
export interface AnswerWords {
  checkpoint: string;
  other: string;
  /** How a task paused on a usage limit goes on, when it does not by itself. */
  paused?: string;
}

/**
 * Every plan below `rootId`, one per delegated task: a fresh Retry leaves the
 * old child listed as ended, so the newest one still going wins, as in the TUI.
 * Nothing is loaded to answer this: a session the daemon does not hold has none.
 */
export async function readChildPlans(api: ApiClient, rootId: string): Promise<ChildPlans> {
  const views = new Map<string, ChildPlanView>();
  try {
    const { children } = await api.listChildren(rootId);
    const chosen = new Map<string, (typeof children)[number]>();
    for (const child of children) {
      if (!child.taskId) continue;
      const key = `${child.parent}\n${child.taskId}`;
      if (child.state !== 'ended' || (chosen.get(key)?.state ?? 'ended') === 'ended') chosen.set(key, child);
    }
    await Promise.all([...chosen].map(async ([key, child]) => {
      // One child that cannot be read leaves the others, and the status, standing.
      const view = await api.getChild(rootId, child.sessionId).catch(() => undefined);
      if (view) views.set(key, view);
    }));
  } catch {
    // The daemon holds no such session: the rows say what the saved plan knows.
  }
  return (parentId, taskId) => views.get(`${parentId}\n${taskId}`);
}

/** A delegated task's child at a glance: its counts, what it used, a Stop still winding down. */
export function summaryLines(task: Parameters<typeof delegatedRowView>[0]): string[] {
  const row = delegatedRowView(task);
  if (!row) return [];
  const glance = [row.counts, row.tokens].filter(Boolean).join(' · ');
  return [...(glance ? [glance] : []), ...(row.stopping ? [row.stopping] : [])];
}

/** What a task waits for: a person, with the question and how it is answered, or its runner's limit, with when it goes on. */
export function waitLines(task: (Pick<Task, 'id' | 'status' | 'awaitingReason' | 'resumeAt'> & Pick<RunTask, 'checkpoint'>) | undefined, escalations: readonly Escalation[], answer: AnswerWords): string[] {
  if (!task) return [];
  const lines: string[] = [];
  if (task.checkpoint) {
    const [first, ...rest] = visibleQuestion(task.checkpoint).trimEnd().split('\n');
    lines.push(`Checkpoint: ${first}`, ...rest.map((line) => `  ${line}`), answer.checkpoint);
  }
  for (const wait of escalations) {
    if (wait.task?.id !== task.id || (wait.kind !== 'input' && wait.kind !== 'approval')) continue;
    const [first, ...rest] = sanitize(askedText(wait, wait.reason)).replace(/[.\s]+$/, '').split('\n');
    lines.push(...[`Waiting for ${wait.kind}: ${first}`, ...rest.map((line) => `  ${line}`)].map((line, i) => (i === rest.length ? `${line}.` : line)), answer.other);
  }
  // What is asked says itself why the task waits.
  const why = lines.length === 0 ? awaitingLabel(task) : null;
  if (why) {
    const next = resumeLabel(task) ?? (task.awaitingReason === 'usage-limit' ? answer.paused : undefined);
    lines.push([why, ...(next ? [next] : [])].map((said) => `${said.replace(/[.\s]+$/, '')}.`).join(' '));
  }
  return lines;
}

/** A question below the root is its subplanner's unless it left it; a command answers it in that plan. Any other wait has the TUI alone. */
function answeredBelow(path: readonly string[], { child }: ChildPlanView, taskId: string, scope: string): AnswerWords {
  const command = `\`ordewell checkpoint ${planPath(child.node)}:#${path.at(-1) ?? ''} approve|reject [reason]${scope}\``;
  return {
    checkpoint: child.leftToPerson?.includes(taskId) ? `Its subplanner left it to you: ${command} answers it.` : `Its subplanner answers it. To answer it yourself: ${command}.`,
    other: `Its subplanner answers it. To answer it yourself: \`ordewell tui\`, then press Enter on task ${path.join(' and then on task ')}.`,
  };
}

/**
 * What a delegated task's child plan holds that its counts do not say: each
 * task waiting on a person, and each delegated task of its own, one level
 * further in. `path` is the labels leading to the delegated task, and `scope`
 * what a command needs to reach this session.
 */
export function childLines(plans: ChildPlans, parentId: string, delegated: { id: string; status: string }, path: readonly string[], scope: string): string[] {
  // A task retried and not started has no child of its own: the one the tree lists is the last attempt's.
  const view = delegated.status === 'pending' || delegated.status === 'approved' ? undefined : plans(parentId, delegated.id);
  if (!view) return [];
  const lines: string[] = [];
  for (const { task, label } of walkPlan(view.run.tasks)) {
    const here = [...path, label];
    const waits = waitLines(task, view.run.escalations ?? [], answeredBelow(here, view, task.id, scope));
    if (task.type !== 'delegated' && waits.length === 0) continue;
    lines.push(`${label}. ${taskIcon(task)} [${task.id.slice(-8)}]${task.type === 'delegated' ? ' [SUB]' : ''} ${wholeTitle(task.title)}`);
    const details = [...(isInterrupted(task) ? ['Interrupted'] : []), ...summaryLines(task), ...waits, ...childLines(plans, view.child.sessionId, task, here, scope)];
    lines.push(...details.map((line) => `    ${line}`));
  }
  return lines;
}
