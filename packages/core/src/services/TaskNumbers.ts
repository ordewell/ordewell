import { walkPlan, type TreeTask } from './PlanTree';

/**
 * A task's number (ADR-0012 T11): `order`, the "#3" a brief, a handoff, a
 * message and a person name it by. It is given once and never again, so it
 * says nothing of where the task stands in the list: that is its place in the
 * array that holds it. This module gives the numbers, keeps the ones whose
 * task is gone with what became of it, and says so when one is named.
 */

/** A number whose task is no longer under it. */
export interface GoneTask {
  /** As it was shown: "3", or "2.1" for a subtask. */
  number: string;
  id: string;
  title: string;
  how: 'removed' | 'merged' | 'split' | 'moved' | 'rewritten';
  /** The numbers of what a merge, a split or a move made of it. */
  into?: string[];
}

/** What a plan saves of the numbers it gave. Its presence says the saved list stands in its own order, not in its numbers'. */
export interface TaskNumbers {
  /** The highest number a top-level task ever had. */
  last: number;
  gone: GoneTask[];
}

export const NO_NUMBERS: TaskNumbers = { last: 0, gone: [] };

/** What numbering asks of a task; a surface's own shape of one has it too. */
type Numbered<T> = TreeTask<T>;

const LABEL = /^\d+(\.\d+)*$/;
/** Past this a number read off a file is damage, and counting on from it would soon give one twice. */
const HIGHEST = 1_000_000_000;
const isNumber = (order: unknown): order is number => typeof order === 'number' && Number.isInteger(order) && order >= 0 && order <= HIGHEST;
const isLabel = (label: unknown): label is string => typeof label === 'string' && LABEL.test(label) && label.split('.').map(Number).every(isNumber);
const labelOf = (prefix: string, order: number): string => (prefix ? `${prefix}.${order}` : String(order));

export interface NumberingOf {
  /** For each task a merge or a split built, the ids of the tasks it was built from. */
  made?: ReadonlyMap<string, readonly string[]>;
  /** Tasks that share an id with one of the plan and are not that task (see `PlanChangeCheck`). */
  anew?: ReadonlySet<string>;
  /** A whole plan was written, so what it leaves out was not removed one by one. */
  rewrite?: boolean;
}

/**
 * `after` with its numbers: a task `before` holds under the same parent keeps
 * the one it had there, and any other takes the next no task ever had. What
 * `after` says of a number itself is not read. `numbers` comes back with what
 * left the plan.
 */
export function numberTasks<T extends Numbered<T>>(before: readonly T[], after: readonly T[], numbers: TaskNumbers, how: NumberingOf = {}): { tasks: T[]; numbers: TaskNumbers } {
  const had = new Map([...walkPlan(before)].map(({ task, parent, label }) => [task.id, { order: task.order, parent: parent?.id, label }]));
  const highest = new Map<string, number>([['', numbers.last]]);
  for (const label of [...[...had.values()].map((was) => was.label), ...numbers.gone.map((g) => g.number)]) {
    const at = label.lastIndexOf('.');
    const prefix = at < 0 ? '' : label.slice(0, at);
    highest.set(prefix, Math.max(highest.get(prefix) ?? 0, Number(label.slice(at + 1)) || 0));
  }
  const level = (tasks: readonly T[], prefix: string, parent: string | undefined): T[] => {
    const kept = new Map<string, number>();
    const taken = new Set<number>();
    for (const { id } of tasks) {
      const was = how.anew?.has(id) ? undefined : had.get(id);
      if (!was || was.parent !== parent || !isNumber(was.order) || taken.has(was.order)) continue;
      kept.set(id, was.order);
      taken.add(was.order);
    }
    let last = [...taken].reduce((max, n) => Math.max(max, n), highest.get(prefix) ?? 0);
    return tasks.map((t) => {
      const order = kept.get(t.id) ?? ++last;
      return { ...t, order, subtasks: level(t.subtasks ?? [], labelOf(prefix, order), t.id) };
    });
  };
  const tasks = level(after, '', undefined);
  return { tasks, numbers: numbersAfter(before, tasks, numbers, how) };
}

/** `numbers` once the plan went from `before` to `after`, which holds its numbers already. */
export function numbersAfter<T extends Numbered<T>>(before: readonly T[], after: readonly T[], numbers: TaskNumbers, { made = new Map(), rewrite = false, anew = new Set() }: NumberingOf = {}): TaskNumbers {
  const now = new Map([...walkPlan(after)].map(({ task, label }) => [task.id, label]));
  const became = new Map<string, { number: string; from: number }[]>();
  for (const [id, from] of made) {
    const number = now.get(id);
    if (number) for (const source of from) became.set(source, [...became.get(source) ?? [], { number, from: from.length }]);
  }
  const gone = new Map<string, Pick<GoneTask, 'how' | 'into'>>();
  const entries: GoneTask[] = [];
  for (const { task, parent, label } of walkPlan(before)) {
    const number = now.get(task.id);
    if (number === label || !isLabel(label)) continue;
    const results = became.get(task.id);
    let fate: Pick<GoneTask, 'how' | 'into'>;
    if (number && !anew.has(task.id)) fate = { how: 'moved', into: [number] };
    else if (results) fate = { how: results.length === 1 && results[0].from > 1 ? 'merged' : 'split', into: results.map((r) => r.number) };
    // A subtask goes the way of the task it was part of.
    else fate = (parent && gone.get(parent.id)) || { how: rewrite ? 'rewritten' : 'removed' };
    if (fate.how !== 'moved') gone.set(task.id, fate);
    entries.push({ number: label, id: task.id, title: task.title, ...fate });
  }
  return standing({ last: numbers.last, gone: [...numbers.gone, ...entries] }, after);
}

/** A record true of `tasks`: no number of theirs counts as gone, and none above {@link TaskNumbers.last}. */
function standing<T extends Numbered<T>>(numbers: TaskNumbers, tasks: readonly T[]): TaskNumbers {
  const live = new Set([...walkPlan(tasks)].map(({ label }) => label));
  const gone = numbers.gone.filter((g) => !live.has(g.number));
  const top = [...tasks.map((t) => t.order), ...gone.map((g) => Number(g.number.split('.')[0]))].filter(isNumber);
  return { last: top.reduce((max, n) => Math.max(max, n), numbers.last), gone };
}

/** The number a reference reads as, "3" of "#3"; undefined for an id or a title. */
const numberOf = (ref: string): string | undefined => {
  const label = ref.startsWith('#') ? ref.slice(1) : ref;
  return LABEL.test(label) ? label : undefined;
};

/** Whether a reference written so names a task by its number: "3", "#3" and "#2.1" do. */
export const readsAsNumber = (ref: string): boolean => numberOf(ref.trim()) !== undefined;

/** The task a reference names that is no longer under it: by its number, or by the id it had. The caller has found no task there. */
export function goneTask(numbers: TaskNumbers | undefined, ref: string | number): GoneTask | undefined {
  const written = String(ref).trim();
  const number = numberOf(written);
  return numbers?.gone.find((g) => g.number === number) ?? numbers?.gone.filter((g) => g.id === written && g.how !== 'moved').at(-1);
}

const listed = (items: readonly string[]): string => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')}${items.length > 2 || items.at(-2)!.includes(', ') ? ',' : ''} and ${items.at(-1)}`);

/**
 * What a reference that names no task named before, for a refusal to say:
 * that task's title and what became of it. Undefined where the plan never gave
 * the number, or a task holds it.
 */
export function goneTaskText<T extends Numbered<T>>(numbers: TaskNumbers | undefined, tasks: readonly T[], ref: string | number): string | undefined {
  const live = new Map([...walkPlan(tasks)].map(({ task, label }) => [label, task.title]));
  const found = goneTask(numbers, ref);
  if (!found || live.has(found.number)) return undefined;
  const fate = ({ how, into = [], number }: GoneTask, seen: readonly string[]): string => {
    const each = into.map((label) => {
      const later = numbers?.gone.find((g) => g.number === label);
      const title = live.get(label) ?? later?.title;
      const name = title === undefined ? `#${label}` : `#${label} ${JSON.stringify(title)}`;
      return later && !live.has(label) && !seen.includes(label) ? `${name}, which ${fate(later, [...seen, number])}` : name;
    });
    switch (how) {
      case 'removed': return 'was removed from the plan';
      case 'rewritten': return 'was left out when the plan was rewritten';
      case 'moved': return `is ${listed(each)} now`;
      default: return `was ${how} into ${listed(each)}`;
    }
  };
  return `#${found.number} was ${JSON.stringify(found.title)}, which ${fate(found, [])}.`;
}

/** A saved record as this build reads it: a file is not taken at its word. Undefined on one saved before a plan kept its numbers. */
function savedNumbers(value: unknown): TaskNumbers | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { last, gone } = value as { last?: unknown; gone?: unknown };
  const hows: readonly unknown[] = ['removed', 'merged', 'split', 'moved', 'rewritten'];
  const kept = (Array.isArray(gone) ? gone as unknown[] : []).flatMap((entry): GoneTask[] => {
    const g = (typeof entry === 'object' && entry !== null ? entry : {}) as Partial<GoneTask>;
    if (!isLabel(g.number) || typeof g.id !== 'string' || typeof g.title !== 'string' || !hows.includes(g.how)) return [];
    const into = Array.isArray(g.into) ? g.into.filter(isLabel) : [];
    return [{ number: g.number, id: g.id, title: g.title, how: g.how!, ...(into.length > 0 ? { into } : {}) }];
  });
  return { last: isNumber(last) ? last : 0, gone: kept };
}

/**
 * A saved plan's tasks and numbers as a load takes them. A plan saved before
 * it kept its numbers shows its tasks sorted by them, on every surface, so it
 * is listed so here once; each keeps the number it shows. A number two tasks
 * share, or none, is the one thing changed: the first keeps it.
 */
export function loadedNumbers<T extends Numbered<T>>(saved: readonly T[], record: unknown): { tasks: T[]; numbers: TaskNumbers } {
  const numbers = savedNumbers(record);
  const inOrder = (tasks: readonly T[]): T[] => [...tasks]
    .sort((a, b) => (Number.isFinite(a.order) ? a.order : Infinity) - (Number.isFinite(b.order) ? b.order : Infinity) || 0)
    .map((t) => ({ ...t, subtasks: inOrder(t.subtasks ?? []) }));
  const tasks = numbers ? [...saved] : inOrder(saved);
  return numberTasks(tasks, tasks, numbers ?? NO_NUMBERS);
}

/** Each task's place among its siblings, by id: what a list, a pick among waiting tasks and a landing go by. */
export function placesOf<T extends Numbered<T>>(tasks: readonly T[]): Map<string, number> {
  const places = new Map<string, number>();
  const level = (siblings: readonly T[]): void => siblings.forEach((t, i) => { places.set(t.id, i); level(t.subtasks ?? []); });
  level(tasks);
  return places;
}
