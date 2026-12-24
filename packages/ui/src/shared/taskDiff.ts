/*
 * The task diff route's text (`readTaskDiff`), parsed: which files a task
 * changed, and one file's patch.
 */

export type ChangeLetter = 'A' | 'M' | 'D';

export interface ChangedFile {
  repo: string;
  path: string;
  /** Null for a binary change. */
  added: number | null;
  removed: number | null;
  /** Absent when no read said how it changed. */
  status?: ChangeLetter;
}

export interface TaskDiffList {
  files: ChangedFile[];
  /** The saved-patch line of a task whose worktree is gone (ADR-0050): what the list is read from. */
  savedPatch?: string;
}

const LIST_LINE = /^\[repo (.+?)\] (.+): (?:\+(\d+) -(\d+)|binary change)$/;
const SAVED_HEAD = /^The patch attempt \d+ saved, against commit [0-9a-f]+;/;

/** The route's list form: one line per file, or one saying none changed. */
export function parseTaskDiffList(text: string): TaskDiffList {
  const list: TaskDiffList = { files: [] };
  for (const line of text.split('\n')) {
    if (SAVED_HEAD.test(line)) { list.savedPatch = line; continue; }
    const match = LIST_LINE.exec(line);
    if (!match) continue;
    const [, repo, path, added, removed] = match;
    list.files.push({ repo: repo!, path: path!, added: added === undefined ? null : Number(added), removed: removed === undefined ? null : Number(removed) });
  }
  return list;
}

/** One file's patch from the route's path form, without the `[repo X] path` line it opens with. */
export function taskFilePatch(text: string): string {
  return /^\[repo .+?\] .*\n/.test(text) ? text.slice(text.indexOf('\n') + 1) : text;
}
