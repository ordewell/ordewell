import { flattenTasks, isSettledTask, type Task } from '../models/Task';
import { checkOf } from '../models/Loop';
import { namedFew } from '../models/Board';
import { onOneLine } from '../models/lineBreaks';
import { afterAllReader } from './AfterAll';
import { resolveTaskRef, titledTaskRefOf } from './TaskRefs';

/** What changes code: a task that may act on what a search found. An ops task acts outside the repository. */
const changesCode = (task: Task, readOnly: (task: Task) => boolean): boolean => task.type === 'delegated' ? !task.readOnly : task.type === 'ai' && !task.ops && !readOnly(task);

const briefOf = (task: Task): string => `${task.title}\n${task.prompt ?? ''}\n${task.goal ?? ''}`;

const PATH = /[\w.@-]+(?:\/[\w.@-]+)+/g;
const REF = /#\d+(?:\.\d+)*/g;

/** Whether two written paths can be one file: a finding may name it from the workspace's root and a brief from its repository's. */
const samePath = (a: string, b: string): boolean => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);

/** Whether `brief` rests on what `search` found, as far as text shows it: it names the search, or a file one of its findings cites. */
function restsOn(brief: string, search: Task, plan: readonly Task[]): boolean {
  if ([...brief.matchAll(REF)].some(([ref]) => resolveTaskRef(plan, ref)?.id === search.id)) return true;
  const cited = [...(search.handoff?.findings ?? []).flatMap((finding) => finding.evidence ?? []), ...(search.handoff?.artifacts ?? [])].flatMap((ref) => (ref.kind === 'file' ? [ref.path] : []));
  const named = [...brief.matchAll(PATH)].map(([path]) => path.replace(/[.]+$/, ''));
  return cited.some((path) => named.some((one) => samePath(one, path)));
}

/** Everything `tasks` depend on, directly or not, walked once: a long session holds hundreds of change tasks. */
function dependedOn(plan: readonly Task[], tasks: readonly Task[]): ReadonlySet<string> {
  const byId = new Map(flattenTasks(plan).map((task) => [task.id, task]));
  const depsOf = afterAllReader(plan);
  const seen = new Set<string>();
  const pending = [...tasks];
  for (let task = pending.pop(); task; task = pending.pop()) {
    for (const id of depsOf(task)) {
      if (seen.has(id)) continue;
      seen.add(id);
      const next = byId.get(id);
      if (next) pending.push(next);
    }
  }
  return seen;
}

/**
 * The change tasks a planner wrote after its searches ended, with no
 * dependency on one (ADR-0047): each would read again what a search has read,
 * from findings its planner typed again, since `read` refuses a task nothing
 * leads to. Only findings no change task depends on count, so a search once acted on
 * is not brought up for good. In a plan that has changed code before, only a
 * brief that names the search or a file it cites is told of it: most work of a
 * long session rests on no search at all.
 */
export function unreadSearches(before: readonly Task[], after: readonly Task[], readOnly: (task: Task) => boolean): string[] {
  const ended = after.filter((task) => task.type === 'ai' && readOnly(task) && task.status === 'completed');
  const found = ended.filter((task) => (task.handoff?.findingCount ?? 0) > 0);
  if (found.length === 0) return [];
  const all = flattenTasks(after);
  const stood = new Map(flattenTasks(before).map((task) => [task.id, briefOf(task)]));
  const written = after.filter((task) => changesCode(task, readOnly) && !isSettledTask(task) && !checkOf(all, task.id) && stood.get(task.id) !== briefOf(task));
  if (written.length === 0) return [];
  const isWritten = new Set(written.map((task) => task.id));
  const actedOn = dependedOn(after, after.filter((task) => changesCode(task, readOnly) && !isWritten.has(task.id)));
  const unread = found.filter((search) => !actedOn.has(search.id));
  if (unread.length === 0) return [];
  const first = !before.some((task) => changesCode(task, readOnly));
  const told = written.flatMap((task) => {
    const read = dependedOn(after, [task]);
    if (ended.some((search) => read.has(search.id))) return [];
    const missed = first ? unread : unread.filter((search) => restsOn(briefOf(task), search, after));
    return missed.length > 0 ? [{ task, missed }] : [];
  });
  if (told.length === 0) return [];
  const missed = unread.filter((search) => told.some((one) => one.missed.includes(search)));
  const tasks = namedFew(told.map(({ task }) => JSON.stringify(onOneLine(task.title))));
  return [`${tasks} depend${told.length === 1 ? 's' : ''} on no finished search, and no earlier change task read what these found: ${namedFew(missed.map((search) => titledTaskRefOf(after, search.id) ?? search.id))}. Where a task rests on one, make it depend on it: it then reads the findings and the map of the code itself, and its brief only names those it acts on.`];
}
