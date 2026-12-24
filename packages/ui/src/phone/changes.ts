import type { TaskDiffResponse } from '@ordewell/core';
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

async function read(transport: DaemonTransport, sessionId: string, taskId: string, file?: { repo: string; path: string }): Promise<TaskDiffResponse> {
  return daemonCall(transport, 'plans.taskDiff', { sessionId, taskId, ...(file ?? {}) });
}

/** The files a task changed, in the daemon's own words where it has none to show. */
export async function readTaskFiles(transport: DaemonTransport, sessionId: string, taskId: string): Promise<TaskFiles> {
  try {
    const answer = await read(transport, sessionId, taskId);
    if (!answer.available) return answer.cause === 'error' ? { error: answer.reason } : { nothing: answer.reason };
    const { files, savedPatch } = parseTaskDiffList(answer.text);
    if (files.length === 0) return { nothing: 'This task has changed no files.' };
    return { files, ...(savedPatch ? { note: savedPatch } : {}) };
  } catch (error) {
    return { error: messageOf(error) };
  }
}

export async function readFilePatch(transport: DaemonTransport, sessionId: string, taskId: string, { repo, path }: ChangedFile): Promise<FilePatchLines> {
  try {
    const answer = await read(transport, sessionId, taskId, { repo, path });
    if (!answer.available) return answer.cause === 'error' ? { error: answer.reason } : { nothing: answer.reason };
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
