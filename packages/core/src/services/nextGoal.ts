import { quotedSkillTokens } from '../conversation/skillTokens';
import { handoffReferenceText, type FindingSeverity } from '../models/Handoff';
import { flattenTasks, type ConversationMessage, type Task } from '../models/Task';
import { plainLine } from '../utils/textCut';
import { taskRefsOf } from './TaskRefs';

/*
 * One goal to go on with once a run's work is merged: a finding a task handed
 * over (ADR-0047) that nothing took up. It is read from the saved plan and its
 * transcript each time and kept nowhere, so a session opened again tomorrow
 * offers it still, and no model is asked. Its words are the task's, which a
 * repository can influence: they stand in quotes they cannot close, so the
 * planner does not read them as the person's own, a surface draws them as text,
 * and only the person sends them on.
 */

/** Worst first. `info` is not here: it tells the reader something and asks nothing. */
const OPEN: readonly FindingSeverity[] = ['blocker', 'major', 'minor'];
const MAX_TITLE = 100;

/**
 * A title that says it was dealt with, as a review reports what it mended: a
 * severity has no word for that. Only the plain forms count, so one that
 * speaks of fixing ("is not fixed", "Fixed-width columns") is still open.
 */
const SAYS_FIXED = [
  /^\W*(?:already |now )?(?:fixed|resolved)(?:\]|\)|:| (?:an?|the|by|in)\b)/i,
  /\((?:already |now )?(?:fixed|resolved)(?: (?:in|by|with|here|at)\b[^(),;]*)?\)/i,
  /(?:[,:;]| [–—-]) ?(?:already |now )?(?:fixed|resolved)(?: (?:in|by|with|here|at)\b[^(),;]*)?\.?$/i,
];

/** The goal as a message ready to edit and send, or undefined where the run left nothing open, or the person has moved on. */
export function nextGoal(plan: readonly Task[], history: readonly ConversationMessage[]): string | undefined {
  const tasks = flattenTasks([...plan]);
  const since = ended(tasks) ? offeredSince(history) : undefined;
  if (since === undefined) return undefined;
  const refs = taskRefsOf(plan);
  const left = tasks.filter((task) => endedAt(task) > since && !takenUp(task, tasks)).flatMap(({ id, handoff }) => [
    ...(handoff?.findings ?? []).map((finding) => ({ finding, ref: `${refs.get(id)}/${finding.id}` })),
    // What a delegated plan passed up to be decided; one of its own is among its findings already.
    ...(handoff?.subtree?.open ?? []).flatMap(({ ref, finding }) => (ref ? [{ finding, ref: handoffReferenceText(ref) }] : [])),
  ]).filter(({ finding }) => !SAYS_FIXED.some((form) => form.test(finding.title.trim())));
  for (const severity of OPEN) {
    const open = left.find(({ finding }) => finding.severity === severity);
    if (open) return `Take care of ${open.ref}: “${quotedSkillTokens(plainLine(open.finding.title, MAX_TITLE)).replace(/[“”]/g, '"')}”`;
  }
  return undefined;
}

/** Whether the merge is the last word: every task over, and nothing the person wrote since. True beside a next goal, and where the run left none. */
export function asksWhatNext(plan: readonly Task[], history: readonly ConversationMessage[]): boolean {
  return ended(flattenTasks([...plan])) && offeredSince(history) !== undefined;
}

const ended = (tasks: readonly Task[]): boolean => tasks.every(({ status }) => status === 'completed' || status === 'skipped');

/**
 * The time after which what a task left counts as new, once the last merge
 * stands with nothing the person wrote after it; undefined otherwise. That is
 * the merge before it whose offer they answered by writing something else, so
 * no finding is offered twice.
 */
function offeredSince(history: readonly ConversationMessage[]): number | undefined {
  let merged = false;
  let answered = false;
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if (entry.role === 'user' && !entry.kind) {
      if (!merged) return undefined;
      answered = true;
    } else if (isMerge(entry)) {
      if (answered) return Date.parse(entry.timestamp);
      merged = true;
    }
  }
  return merged ? -Infinity : undefined;
}

/** Merge all, whoever asked for it, or a merge the user's setting made, the one thing written in that setting's name. */
const isMerge = ({ actor, execution }: ConversationMessage): boolean =>
  actor === 'Ordewell setting' || (execution?.command === 'merge_all' && execution.outcome === 'done');

/**
 * Whether an agent began work once `task` had reported, and passed: it may
 * have fixed what was found, and no record says that it did not. So only the
 * run's last word is offered, which is what a closing check hands over.
 */
function takenUp(task: Task, tasks: readonly Task[]): boolean {
  const reported = endedAt(task);
  return tasks.some((other) => other.id !== task.id && other.status === 'completed' && (other.type === 'ai' || other.type === 'delegated') && startedAt(other) >= reported);
}

/** When the task's verdict was decided; never, where none says. */
const endedAt = (task: Task): number => timeOf(task.verdict?.decidedAt) ?? -Infinity;

/** When its last attempt started, or, on a plan that does not say, when it ended. */
const startedAt = (task: Task): number => timeOf(task.attemptUsage?.at(-1)?.startedAt) ?? endedAt(task);

function timeOf(iso: string | undefined): number | undefined {
  const at = Date.parse(iso ?? '');
  return Number.isNaN(at) ? undefined : at;
}
