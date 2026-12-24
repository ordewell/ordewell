/** What a sweep of earlier runs' leftovers, and of old sessions and their logs, is said as, on every surface. */

/** How long a session goes unopened before the sweep trims its raw logs, unless the user chose otherwise (`sessionTrim`). */
export const TRIM_AFTER_DAYS = 60;

/** What a trimmed session says where its logs were. */
export const TRIMMED_LOGS_NOTE = 'Logs removed after a period of inactivity.';

/** A size as the lists write it: `512 B`, `2.0 KB`, `9.0 MB`. */
export function bytesWord(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  // From 1023.95 of a unit the tenth rounds to 1024.0, which is 1.0 of the next.
  if (bytes < 1023.95 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1023.95 * 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

const counted = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * "Freed 5.0 MB from 3 earlier runs and 2 landed tasks' worktrees.", either
 * part alone, or null when the sweep freed neither.
 */
export function freedWords(freed: { bytes: number; runs: number; worktrees?: number }): string | null {
  const from = [
    freed.runs > 0 ? counted(freed.runs, 'earlier run', 'earlier runs') : '',
    (freed.worktrees ?? 0) > 0 ? counted(freed.worktrees ?? 0, 'landed task\'s worktree', 'landed tasks\' worktrees') : '',
  ].filter(Boolean);
  return from.length > 0 ? `Freed ${bytesWord(freed.bytes)} from ${from.join(' and ')}.` : null;
}

/** "Removed 3.0 MB of logs from 2 sessions unopened for 90 days.", or null when it trimmed none. */
export function trimmedWords(trimmed: { bytes: number; sessions: number; days?: number } | undefined): string | null {
  return trimmed && trimmed.sessions > 0
    ? `Removed ${bytesWord(trimmed.bytes)} of logs from ${counted(trimmed.sessions, 'session', 'sessions')} unopened for ${trimmed.days ?? TRIM_AFTER_DAYS} days.`
    : null;
}

/** "Deleted 3 sessions unused for 90 days.", or null when it deleted none. */
export function deletedWords(deleted: { sessions: number; days: number } | undefined): string | null {
  return deleted && deleted.sessions > 0
    ? `Deleted ${counted(deleted.sessions, 'session', 'sessions')} unused for ${deleted.days} days.`
    : null;
}

/** A surface's one line for `leftovers_swept`: what went and how much waits for the user; null when neither. */
export function leftoversNotice(frame: { freed: { bytes: number; runs: number; worktrees?: number }; trimmed?: { bytes: number; sessions: number; days?: number }; deleted?: { sessions: number; days: number }; unmerged: number; unreadable: number }): string | null {
  const waiting = [
    frame.unmerged > 0 ? `${counted(frame.unmerged, 'earlier run', 'earlier runs')} with unmerged work` : '',
    frame.unreadable > 0 ? `${counted(frame.unreadable, 'folder', 'folders')} git can no longer read` : '',
  ].filter(Boolean);
  const left = waiting.length > 0 ? `Left for you: ${waiting.join(' and ')} (run \`ordewell leftovers\`, or see the desktop's Left over list).` : null;
  const said = [freedWords(frame.freed), trimmedWords(frame.trimmed), deletedWords(frame.deleted), left].filter(Boolean).join(' ');
  return said || null;
}
