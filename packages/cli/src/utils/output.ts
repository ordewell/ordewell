import { isInterrupted, taskStatusKind, type SessionRunActivity } from '@ordewell/core';
import { graphemes, sanitize, stripAnsi, truncate, width } from '../tui/ansi';

export function iconFor(status: string): string {
  switch (taskStatusKind({ status })) {
    case 'done': return '\x1b[32m✓\x1b[0m';
    case 'running':
    case 'quiet': return '\x1b[34m⟳\x1b[0m';
    case 'failed': return '\x1b[31m✗\x1b[0m';
    case 'blocked': return '\x1b[33m⊘\x1b[0m';
    case 'skipped': return '\x1b[90m»\x1b[0m';
    // Cut off by a restart: it waits to be taken up again, marked as a wait is.
    case 'interrupted':
    case 'awaiting': return '\x1b[33m?\x1b[0m';
    case 'todo': return '\x1b[90m○\x1b[0m';
  }
}

/** A task's mark: one a restart cut off did not fail, and waits to be taken up again (ADR-0081). */
export function taskIcon(task: Parameters<typeof isInterrupted>[0]): string {
  return iconFor(isInterrupted(task) ? 'awaiting_user' : task.status);
}

/**
 * A saved plan's status as a session row says it. A plan the user ran keeps
 * 'approved' after its run stops, ends or merges, and there is no approving a
 * plan (one verb: Run), so it reads as started; the desktop sidebar says the same.
 */
const SESSION_STATUS_WORD: Readonly<Record<string, string>> = {
  approved: 'started',
  completed: 'settled',
};

export function sessionStatusWord({ run, status }: { run?: SessionRunActivity; status: string }): string {
  if (!run) return SESSION_STATUS_WORD[status] ?? status;
  // A run on another host is visible through its lease, without task counts.
  return typeof run.done === 'number' && typeof run.total === 'number'
    ? `running ${run.done}/${run.total}`
    : 'running';
}

/** How long ago a session was made, for a question that has to tell two apart. */
export function sessionAgeWords(createdAt: string, now: number = Date.now()): string {
  const at = Date.parse(createdAt);
  if (Number.isNaN(at)) return 'at an unknown time';
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return 'just now';
  const [count, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 24 * 60 ? [Math.floor(minutes / 60), 'hour'] : [Math.floor(minutes / (24 * 60)), 'day'];
  return `${count} ${unit}${count === 1 ? '' : 's'} ago`;
}

/** One preview row, regardless of the whitespace in the saved goal. */
export function sessionGoalPreview(goal: string, maxWidth: number): string {
  return truncate(sanitize(goal).replace(/\s+/g, ' ').trim(), maxWidth);
}

/**
 * How many rows a terminal this wide draws one line on. Not its width over the
 * columns: a two-column character that does not fit in the last one moves down whole.
 */
export function screenRows(line: string, columns: number): number {
  let rows = 1;
  let used = 0;
  for (const char of graphemes(stripAnsi(line))) {
    const cells = width(char);
    if (used + cells > columns) {
      rows++;
      used = 0;
    }
    used += cells;
  }
  return rows;
}
