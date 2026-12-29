import * as fs from 'fs';
import * as path from 'path';
import { flattenTasks, readSessionFile, sessionFileOf, sessionFingerprint, SessionTakeOverRefusal, takeOverSession, UnreadableSessionError, type SessionData, type SessionDifference } from '@ordewell/core';
import { expandSessionId, flag, flagGiven, hasFlag, positionals, saveLastSession, workspaceOf } from '../utils';
import { sessionGoalPreview } from '../utils/output';
import { sanitize } from '../tui/ansi';
import { fail } from './shared';

export const TAKE_OVER_USAGE = 'ordewell sessions fingerprint <session file or id> [--json] | ordewell sessions take-over <session file> --approved <fingerprint> [--parts <file>] [--workspace /path]';

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** A session file by its path, else a saved session by its id. */
function fileOf(target: string, workspace: string): string {
  if (fs.existsSync(target) && fs.statSync(target).isFile()) return path.resolve(target);
  return sessionFileOf(expandSessionId(target, workspace), workspace) ?? fail(`No session file or saved session "${target}" was found in ${workspace}.`);
}

/** Print the fingerprint of a session as its file holds it, whoever wrote it: nothing is opened or changed. */
export function handleSessionsFingerprint(subArgs: string[]): void {
  const [, target] = positionals(subArgs);
  if (target === undefined) fail(`Usage: ${TAKE_OVER_USAGE}`);
  try {
    const session = readSessionFile(fileOf(target, workspaceOf(subArgs)));
    const made = sessionFingerprint(session);
    if (hasFlag(subArgs, '--json')) {
      console.log(JSON.stringify(made, null, 2));
      return;
    }
    console.log(made.fingerprint);
    // What a plan's page does not show counts too, so it is said here.
    console.error(`It covers "${sanitize(sessionGoalPreview(session.meta.goal, 80))}": ${contentsOf(session)}.`);
  } catch (err) {
    if (err instanceof UnreadableSessionError) fail(err.message);
    throw err;
  }
}

function contentsOf({ plan }: SessionData): string {
  return [
    count(flattenTasks(plan.tasks).length, 'task'),
    count(plan.conversationHistory?.length ?? 0, 'message'),
    plan.planner ? `planner ${sanitize(String(plan.planner.provider))}` : 'no planner choice',
    plan.runSettings ? 'its own run settings' : 'no run settings of its own',
  ].join(', ');
}

/** Ids and field names are the file's own text: anything but plain characters is shown escaped, so none hides or moves the cursor. */
const shown = (text: string): string => (/^[\x21-\x7e]+$/.test(text) ? text : JSON.stringify(text).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`));

function differenceLines(differences: readonly SessionDifference[], file: string): string[] {
  const orders = new Map(flattenTasks(readSessionFile(file).plan.tasks).map((task) => [task.id, Number(task.order)]));
  const naming = (id: string): string => (Number.isInteger(orders.get(id)) ? `#${orders.get(id)} ${shown(id)}` : shown(id));
  return differences.map(({ kind, task, field }) => {
    if (task === undefined) return `  ${shown(field ?? '')} ${kind}`;
    return field === undefined ? `  task ${naming(task)} ${kind}` : `  task ${naming(task)}: ${shown(field)} ${kind}`;
  });
}

/** The approved plan's parts, as `sessions fingerprint --json` printed them; core holds them to the approved fingerprint. */
function readParts(file: string): Record<string, string> {
  try {
    const { parts } = JSON.parse(fs.readFileSync(file, 'utf-8')) as { parts?: unknown };
    if (typeof parts === 'object' && parts !== null && Object.values(parts).every((part) => typeof part === 'string')) return parts as Record<string, string>;
  } catch { /* said below */ }
  return fail(`${file} does not hold what \`ordewell sessions fingerprint --json\` prints.`);
}

/**
 * Open a session from another machine as this one's own, if it is the plan a
 * person approved (ADR-0092). On the files themselves, with no daemon and no
 * question asked: the fingerprint is the answer.
 */
export function handleSessionsTakeOver(subArgs: string[]): void {
  const workspace = workspaceOf(subArgs);
  const [, file] = positionals(subArgs);
  const approved = flag(subArgs, '--approved')?.trim();
  const partsFile = flag(subArgs, '--parts');
  if (file === undefined || !approved || (flagGiven(subArgs, '--parts') && !partsFile)) fail(`Usage: ${TAKE_OVER_USAGE}`);
  const parts = partsFile === undefined ? undefined : readParts(partsFile);
  try {
    const taken = takeOverSession(file, { workspace, approved, ...(parts ? { parts } : {}) });
    saveLastSession(taken.sessionId, taken.goal, taken.runners, workspace);
    console.log(`${taken.already ? 'Already here as the approved plan' : 'Took over'} ${taken.sessionId} ("${sanitize(sessionGoalPreview(taken.goal, 50))}"): ${count(taken.tasks, 'task')}, ${count(taken.messages, 'message')} of conversation.`);
    if (taken.attachments > 0) console.log(`  It names ${count(taken.attachments, 'attached file')}, which a session file does not hold: tasks and the planner go on without ${taken.attachments === 1 ? 'it' : 'them'}.`);
    console.log('  `ordewell run` to execute.');
  } catch (err) {
    if (!(err instanceof SessionTakeOverRefusal)) throw err;
    const what = err.differences.length > 0 ? ['What differs from the approved plan:', ...differenceLines(err.differences, file)] : [];
    fail(...err.message.split('\n'), ...what);
  }
}
