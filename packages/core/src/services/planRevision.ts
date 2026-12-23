import { UPDATABLE_FIELDS, type Task } from '../models/Task';

/**
 * Which plan a client is looking at, so an edit made on an older one can be
 * refused (ADR-0084 M8). Read from what an edit may change, not counted: a
 * task running, passing or spending changes nothing here, and no saved session
 * has to carry it. Browser-safe, as every serialized plan names it.
 */
export function planRevision(tasks: ReadonlyArray<EditableTask>): string {
  return fingerprint(stable(tasks.map(editable)));
}

type EditableTask = Partial<Omit<Task, 'subtasks'>> & { subtasks?: ReadonlyArray<EditableTask> };

function editable(task: EditableTask): unknown {
  return [task.id, ...UPDATABLE_FIELDS.map((field) => (task as Partial<Task>)[field] ?? null), (task.subtasks ?? []).map(editable)];
}

// Key order is not a change: a task read back from a file may name them otherwise.
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stable(record[key])}`).join(',')}}`;
}

/** Two FNV-1a passes: no secret and no adversary, only "is this the same text". */
export function fingerprint(text: string): string {
  const pass = (seed: number): string => {
    let hash = seed;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
    return (hash >>> 0).toString(16).padStart(8, '0');
  };
  return `${pass(0x811c9dc5)}${pass(0x1000193)}`;
}
