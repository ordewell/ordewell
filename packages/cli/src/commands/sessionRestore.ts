import * as path from 'path';
import { previewRestore, restoreSession, sessionOpenings, SessionRestoreRefusal, type RestorePreview, type SessionOpening } from '@ordewell/core';
import { expandSessionId, flag, hasFlag, positionals, workspaceOf } from '../utils';
import { sessionGoalPreview } from '../utils/output';
import { askYesNo } from './shared';

export const RESTORE_USAGE = 'Usage: ordewell sessions restore [--list] [--json] | ordewell sessions restore <session file or id> [--from <copy>] [--dry-run] [--yes] [--workspace /path]';

const OPENS_AS: Record<SessionOpening, string> = {
  sealed: 'sealed',
  'pre-sealing': 'kept as pre-sealing',
  foreign: 'foreign',
  stripped: 'stripped, copy beside it',
};

const restoreCommand = (file: string): string => `ordewell sessions restore ${file}`;

export interface RestoreIo {
  /** Asked before anything is written, unless `--yes`. */
  confirm?: (question: string) => Promise<boolean>;
  /** Whether there is a terminal to ask on. */
  interactive?: boolean;
}

function refuse(message: string): never {
  console.error(message);
  process.exit(1);
}

function list(workspace: string, asJson: boolean): void {
  const sessions = sessionOpenings(workspace);
  if (asJson) {
    console.log(JSON.stringify({ workspace, sessions }, null, 2));
    return;
  }
  if (sessions.length === 0) {
    console.log(`No session files in ${workspace}.`);
    return;
  }
  const width = Math.max(...sessions.map((s) => OPENS_AS[s.opens].length));
  console.log(`How each session file in ${path.join(workspace, '.ordewell', 'sessions')} will open:\n`);
  for (const s of sessions) {
    console.log(`  ${OPENS_AS[s.opens].padEnd(width)}  ${s.file}  ${sessionGoalPreview(s.goal ?? '', 50)}`);
    if (s.opens === 'stripped') console.log(`  ${''.padEnd(width)}  to put its conversation back: ${restoreCommand(s.file)}`);
  }
}

function showPreview(preview: RestorePreview): void {
  console.log(`Restore ${path.basename(preview.file)} from ${path.basename(preview.copy)}:`);
  console.log(`  Goal:     ${sessionGoalPreview(preview.goal, 200)}`);
  console.log(`  Created:  ${preview.createdAt}`);
  console.log(`  Holds:    ${preview.messages} messages of conversation`);
  console.log('Its conversation and approvals will count as your own: the planner reads them as yours, and the tasks it approved can run.');
  console.log(`The file as it is now is kept as ${path.basename(preview.aside)}.`);
}

/**
 * Puts back a session a foreign read stripped, from the copy kept beside it,
 * once the user says its conversation is theirs; or lists how every session
 * file will open. Local: it writes the file with this machine's key, and holds
 * the session's lease while it does, so it runs with no daemon.
 */
export async function handleSessionsRestore(subArgs: string[], io: RestoreIo = {}): Promise<void> {
  const workspace = workspaceOf(subArgs);
  const [, target] = positionals(subArgs);
  if (target === undefined || hasFlag(subArgs, '--list')) {
    if (target !== undefined) refuse(RESTORE_USAGE);
    list(workspace, hasFlag(subArgs, '--json'));
    return;
  }
  let preview: RestorePreview;
  try {
    preview = previewRestore(workspace, target.endsWith('.json') ? target : expandSessionId(target, workspace), flag(subArgs, '--from'));
  } catch (err) {
    if (err instanceof SessionRestoreRefusal) refuse(err.message);
    throw err;
  }
  showPreview(preview);
  if (hasFlag(subArgs, '--dry-run')) {
    console.log('Dry run: nothing was changed.');
    return;
  }
  if (!hasFlag(subArgs, '--yes')) {
    if (!(io.interactive ?? Boolean(process.stdin.isTTY))) refuse('There is no terminal to confirm on. Pass --yes to restore without a prompt.');
    if (!(await (io.confirm ?? askYesNo)('Restore it?'))) refuse('Nothing was changed.');
  }
  try {
    const { aside } = restoreSession(preview);
    console.log(`Restored ${path.basename(preview.file)}: it opens with its conversation. The file as it was is kept as ${path.basename(aside)}.`);
  } catch (err) {
    if (err instanceof SessionRestoreRefusal) refuse(err.message);
    throw err;
  }
}
