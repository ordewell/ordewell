import { MAX_ATTACHMENTS_PER_MESSAGE } from '@ordewell/core';
import { applyKey } from '../editor';
import type { Key } from '../keys';
import { mayNameFiles, type ComposerFile } from '../attachFiles';
import { viewOnly, type TuiState } from '../state';
import { reportError, step, type Action, type Step } from './shared';

/*
 * The files on the planner composer: an image pasted from the clipboard, or
 * an image or PDF dragged onto the terminal. They wait there, checked, and go
 * with the next message the planner composer sends. A task's composer talks
 * to a runner, and a plan below the root takes plain messages, so neither
 * takes files.
 */

/** Whether the composer on screen is the planner's, the one that sends files. */
function plannerComposer(state: TuiState): boolean {
  return !state.taskView && !state.child && !viewOnly(state);
}

/**
 * A paste on the planner composer that is a file: an empty one, which is how
 * a terminal hands over a paste with an image and no text on the clipboard,
 * reads the clipboard's image; one whose words are all image or PDF paths
 * is checked against the disk. Anything else is typed, so null.
 */
export function pasteFiles(state: TuiState, key: Key): Step | null {
  if (key.name !== 'paste' || !plannerComposer(state)) return null;
  const text = key.text ?? '';
  if (text === '') return step(state, [{ type: 'pasteClipboardImage' }]);
  return mayNameFiles(text, process.platform) ? step(state, [{ type: 'attachDropped', text }]) : null;
}

/** Backspace on an empty planner draft takes the newest file off the composer. */
export function dropNewestFile(state: TuiState, key: Key): Step | null {
  if (key.name !== 'backspace' || state.editor.text !== '' || state.composerFiles.length === 0 || !plannerComposer(state)) return null;
  return step({ ...state, composerFiles: state.composerFiles.slice(0, -1) });
}

/** The files a paste took join the composer, up to a message's cap; each refusal says why. */
export function filesTaken(state: TuiState, { files, refused, text }: Extract<Action, { type: 'filesTaken' }>): Step {
  const room = Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - state.composerFiles.length);
  const over = files.length > room ? [`A message carries at most ${MAX_ATTACHMENTS_PER_MESSAGE} files: send these, then attach the rest.`] : [];
  let next: TuiState = { ...state, composerFiles: [...state.composerFiles, ...files.slice(0, room)] };
  for (const message of [...refused, ...over]) next = reportError(next, message);
  if (text) next = { ...next, editor: applyKey(next.editor, { name: 'paste', text }) };
  return step(next);
}

/**
 * Files a send could not deliver, or given back with their words, come back
 * to the composer, ahead of any attached since: every one of them, even past
 * the cap on a message, which a send then waits on ({@link overCap}).
 */
export function filesBack(state: TuiState, files: readonly ComposerFile[] | undefined): TuiState {
  if (!files?.length) return state;
  return { ...state, composerFiles: [...files, ...state.composerFiles] };
}

/** Why the composer's `files` cannot go as one message, or null when they can. */
export function overCap(files: readonly ComposerFile[]): string | null {
  const over = files.length - MAX_ATTACHMENTS_PER_MESSAGE;
  return over > 0 ? `A message carries at most ${MAX_ATTACHMENTS_PER_MESSAGE} files: remove ${over} (backspace on an empty draft takes the newest), then send.` : null;
}
