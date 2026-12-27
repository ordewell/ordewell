import { uiText, taskStatusKind, type SessionRunActivity } from '@ordewell/core';
import { graphemes, sanitize, stripAnsi, truncate, width } from '../tui/ansi';

export function iconFor(status: string): string {
  switch (taskStatusKind({ status })) {
    case 'done': return '\x1b[32m✓\x1b[0m';
    case 'running':
    case 'quiet': return '\x1b[34m⟳\x1b[0m';
    case 'failed': return '\x1b[31m✗\x1b[0m';
    case 'blocked': return '\x1b[33m⊘\x1b[0m';
    case 'skipped': return '\x1b[90m»\x1b[0m';
    case 'awaiting': return '\x1b[33m?\x1b[0m';
    case 'todo': return '\x1b[90m○\x1b[0m';
  }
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
  if (!run) return Object.hasOwn(SESSION_STATUS_WORD, status) ? uiText(SESSION_STATUS_WORD[status]) : status;
  // A run on another host is visible through its lease, without task counts.
  return typeof run.done === 'number' && typeof run.total === 'number'
    ? `${uiText('running')} ${run.done}/${run.total}`
    : uiText('running');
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
