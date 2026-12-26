import type { TaskDiffResponse } from '@ordewell/core';
import { DaemonRefusal } from '@ordewell/core/plan-utils';
import { daemonCall, messageOf, type DaemonTransport } from '../host/daemonTransport';
import { parseTaskDiffList, taskFilePatch, type ChangedFile } from '../shared/taskDiff';

export type TaskFiles = { files: ChangedFile[]; note?: string } | { nothing: string } | { error: string };

export interface PatchLine {
  kind: 'head' | 'added' | 'removed' | 'same';
  text: string;
}

export type FilePatchLines = PatchLine[] | { nothing: string } | { error: string };

/** A patch past this many lines is cut: a phone is no place to read a generated file. */
export const MAX_PATCH_LINES = 1500;

/** A task of the session on screen, or of the subplanner `childId` below it. */
export interface TaskAt {
  sessionId: string;
  childId?: string;
  taskId: string;
}

const TOO_OLD = 'This computer cannot show what a subplanner\'s task changed yet. Update Ordewell on the computer, then try again.';

/** The daemon's own words for these are for a planner: worktrees, isolated runs and git commands. */
const NO_RUN = 'No changes to show: this session has no run to read them from.';

/** One cause covers both, and a run that shares the checkout: only the words tell them apart (taskDiffRead.ts). */
const OVER: ReadonlyArray<[RegExp, string]> = [
  [/run was merged and closed/, 'No changes kept for this task. What this run merged is in your branch on the computer.'],
  [/run that landed this task has closed/, 'This run has ended. If its changes were merged, they are in your branch on the computer.'],
];

function nothingOf({ cause, reason }: { cause: string; reason: string }): { error: string } | { nothing: string } {
  if (cause === 'error') return { error: reason };
  return { nothing: cause === 'no-run' ? NO_RUN : OVER.find(([said]) => said.test(reason))?.[1] ?? reason };
}

async function read(transport: DaemonTransport, { sessionId, childId, taskId }: TaskAt, file?: { repo: string; path: string }): Promise<TaskDiffResponse> {
  if (childId === undefined) return daemonCall(transport, 'plans.taskDiff', { sessionId, taskId, ...(file ?? {}) });
  try {
    return await daemonCall(transport, 'children.taskDiff', { id: sessionId, childId, taskId, ...(file ?? {}) });
  } catch (error) {
    // A computer without the route refuses it to a phone, as it does every path it does not know.
    if (error instanceof DaemonRefusal && !error.code && (error.status === 403 || error.status === 404)) throw new Error(TOO_OLD);
    throw error;
  }
}

/** The files a task changed, in the daemon's own words where it has none to show. */
export async function readTaskFiles(transport: DaemonTransport, at: TaskAt): Promise<TaskFiles> {
  try {
    const answer = await read(transport, at);
    if (!answer.available) return nothingOf(answer);
    const { files, savedPatch } = parseTaskDiffList(answer.text);
    if (files.length === 0) return { nothing: 'This task has changed no files.' };
    return { files, ...(savedPatch ? { note: savedPatch } : {}) };
  } catch (error) {
    return { error: messageOf(error) };
  }
}

export async function readFilePatch(transport: DaemonTransport, at: TaskAt, { repo, path }: ChangedFile): Promise<FilePatchLines> {
  try {
    const answer = await read(transport, at, { repo, path });
    if (!answer.available) return nothingOf(answer);
    const lines = patchLines(taskFilePatch(answer.text));
    return lines.length > 0 ? lines : { nothing: 'No text to show: the file is binary, or only its mode changed.' };
  } catch (error) {
    return { error: messageOf(error) };
  }
}

/** A unified patch's hunks, without git's own header lines. */
export function patchLines(patch: string): PatchLine[] {
  const lines: PatchLine[] = [];
  let within = false;
  for (const text of patch.split('\n')) {
    if (text.startsWith('@@ ')) {
      within = true;
      lines.push({ kind: 'head', text });
    } else if (within && (text.startsWith('+') || text.startsWith('-') || text.startsWith(' '))) {
      lines.push({ kind: text[0] === '+' ? 'added' : text[0] === '-' ? 'removed' : 'same', text: text.slice(1) });
    } else if (text.startsWith('diff ')) {
      within = false;
    }
    if (lines.length > MAX_PATCH_LINES) {
      lines[MAX_PATCH_LINES] = { kind: 'head', text: 'The rest is not shown here. Open it on the computer.' };
      return lines.slice(0, MAX_PATCH_LINES + 1);
    }
  }
  return lines;
}
