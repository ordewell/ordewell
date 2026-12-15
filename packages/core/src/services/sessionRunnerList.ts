import type { RunnerId } from '../models/Task';

/**
 * A session's enabled-runner list as a session file or a request holds it
 * (ADR-0086), each id once, in order; undefined for anything but a list of
 * ids, so a hand-edited file opens on the default rather than failing. An id
 * no manifest names is kept here and left out where the list is read, as the
 * settings file's is, so a runner installed again comes back on.
 */
export function sessionRunnerListOf(raw: unknown): RunnerId[] | undefined {
  if (!Array.isArray(raw) || !raw.every((id): id is string => typeof id === 'string')) return undefined;
  return [...new Set(raw)];
}

/** Whether two lists switch on the same runners: the order a list was built in means nothing. */
export function sameRunnerList(a: readonly RunnerId[], b: readonly RunnerId[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((id) => right.has(id));
}
