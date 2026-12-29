import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { flattenTasks, type Task } from '../models/Task';
import { describeHeld, processLeaseHost, SessionHeldError } from '../services/sessionLease';
import { leaseParts } from './leaseRecord';
import { coveredSession, fingerprintOfParts, isSessionFingerprint, readSessionFile, sessionDifferences, sessionFingerprint, UnreadableSessionError, type CoveredSession, type SessionDifference, type SessionFingerprint } from './sessionFingerprint';
import { canSeal, keepUnsealedCopy } from './sessionSeal';
import { filesOfSession, hasOwnHeader, saveSession, sessionDataDir } from './sessionStore';

/**
 * Opening here, with its conversation, a session planned on another machine:
 * only if it is the one a person approved (ADR-0092). The file is a
 * stranger's; the fingerprint is what the person hands over.
 */

/** Why a session was not taken over, in the user's words. Nothing was written. */
export class SessionTakeOverRefusal extends Error {
  /** What differs from the approved plan, where its parts were given to compare with. */
  readonly differences: SessionDifference[];
  constructor(message: string, differences: SessionDifference[] = []) {
    super(message);
    this.name = 'SessionTakeOverRefusal';
    this.differences = differences;
  }
}

export interface TakeOverOptions {
  workspace: string;
  /** The fingerprint the person approved. */
  approved: string;
  /** The approved plan's parts, to say what differs. Held to `approved`, so they may come from anywhere. */
  parts?: Record<string, string>;
}

export interface TakenOver {
  sessionId: string;
  goal: string;
  runners: string[];
  tasks: number;
  messages: number;
  /** Files sent with the conversation or its tasks, which a session's file only names. */
  attachments: number;
  /** It was here already, as this machine's own: nothing was written. */
  already: boolean;
}

/** An id is part of the file names made from it. */
const PLAIN_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Whether an attempt of the task has started: its work, logs and runner session are then on the machine that ran it. */
function hasStarted(task: Task): boolean {
  return task.attempted === true || (task.attemptUsage?.length ?? 0) > 0 || task.scriptAttempt !== undefined || task.runnerSessionId !== undefined
    || task.status === 'in_progress' || task.status === 'awaiting_user' || task.status === 'failed';
}

function attachmentsNamed({ plan }: CoveredSession): number {
  const holders: readonly { attachments?: unknown }[] = [...(plan.conversationHistory ?? []), ...(plan.pendingTurns ?? []), ...flattenTasks(plan.tasks)];
  return holders.reduce((sum, { attachments }) => sum + (Array.isArray(attachments) ? attachments.length : 0), 0);
}

function readGiven(file: string): { found: SessionFingerprint; covered: CoveredSession } {
  try {
    const session = readSessionFile(file);
    return { found: sessionFingerprint(session), covered: coveredSession(session) };
  } catch (err: unknown) {
    if (err instanceof UnreadableSessionError) throw new SessionTakeOverRefusal(err.message);
    // A file made to be nested past what can be read.
    if (err instanceof RangeError) throw new SessionTakeOverRefusal(`${file} cannot be read as a session.`);
    throw err;
  }
}

function assertApproved(found: SessionFingerprint, approved: string, parts: TakeOverOptions['parts']): void {
  if (!isSessionFingerprint(approved)) throw new SessionTakeOverRefusal('That is not a session fingerprint this version of Ordewell can compare. `ordewell sessions fingerprint` prints one.');
  if (parts !== undefined && fingerprintOfParts(parts) !== approved) throw new SessionTakeOverRefusal('The parts given are not those of the approved plan: they do not add up to its fingerprint.');
  if (found.fingerprint === approved) return;
  throw new SessionTakeOverRefusal(
    `This is not the plan that was approved, so it was not opened.\nApproved:  ${approved}\nThis file: ${found.fingerprint}`,
    parts === undefined ? [] : sessionDifferences(parts, found.parts),
  );
}

/**
 * What lies beside the session under its id came with the file, or is left
 * over: logs, a research trace, child plans. No fingerprint covers it and a
 * load reads it, so it is moved aside, kept under a name nothing reads. The
 * lease stays: it is held now.
 */
function setAsideData(sessionId: string, workspace: string): void {
  const dir = sessionDataDir(sessionId, workspace);
  const lease = leaseParts(sessionId).at(-1);
  const names = fs.readdirSync(dir).filter((name) => name !== lease);
  if (names.length === 0) return;
  const aside = `${dir}.before-take-over-${randomBytes(6).toString('hex')}`;
  fs.mkdirSync(aside, { mode: 0o700 });
  for (const name of names) fs.renameSync(path.join(dir, name), path.join(aside, name));
}

/**
 * Open the session in `file` as this machine's own if its fingerprint is
 * `approved`, or throw {@link SessionTakeOverRefusal} with nothing written.
 * What is written is what the fingerprint covers and nothing else, from the
 * one read of the file that was checked, sealed with this machine's key.
 * Nothing starts, and no approval is added: starting the plan still is what
 * approves it here (ADR-0035).
 */
export function takeOverSession(file: string, { workspace, approved, parts }: TakeOverOptions): TakenOver {
  const { found, covered } = readGiven(file);
  assertApproved(found, approved, parts);
  const { id, goal, plan } = covered;
  if (!PLAIN_ID.test(id) || Number.isNaN(Date.parse(plan.generatedAt))) throw new SessionTakeOverRefusal('This session has no usable id or creation time.');
  if (!hasOwnHeader({ meta: { id, createdAt: plan.generatedAt }, plan })) throw new SessionTakeOverRefusal('This session was created with an older version of Ordewell that this one cannot open. Plan it again.');
  const started = flattenTasks(plan.tasks).filter(hasStarted);
  if (started.length > 0 || plan.isolation !== undefined || plan.mergedRun !== undefined) {
    throw new SessionTakeOverRefusal(`This session has already run${started.length > 0 ? ` (${started.map((task) => `#${task.order}`).join(', ')})` : ''}. Its work is on the computer it ran on, so only a plan that has not started can be taken over.`);
  }
  const taken: TakenOver = {
    sessionId: id, goal, runners: plan.runners ?? [], tasks: flattenTasks(plan.tasks).length, messages: plan.conversationHistory?.length ?? 0, attachments: attachmentsNamed(covered), already: false,
  };

  // Unsealed, it would open as a stranger's: without the conversation and settings just approved.
  if (!canSeal()) throw new SessionTakeOverRefusal('The key this computer marks its own sessions with could not be read or made, so the session would open without its conversation. Check that the .ordewell folder in your home can be written.');
  // A link came with the folder: what is kept under the session's id would go wherever it leads.
  if (fs.lstatSync(sessionDataDir(id, workspace), { throwIfNoEntry: false })?.isSymbolicLink()) throw new SessionTakeOverRefusal(`${sessionDataDir(id, workspace)} is a link. Remove it first.`);
  const held = processLeaseHost().peek(id, workspace);
  if (held) throw new SessionTakeOverRefusal(describeHeld(held));
  const lease = processLeaseHost().lease(() => undefined);
  try {
    lease.claim(id, workspace, () => {
      taken.already = holdsOwn(id, workspace, approved);
      if (taken.already) return;
      setAsideData(id, workspace);
      saveSession({ ...plan, lastUpdated: new Date().toISOString() }, goal, workspace, id);
    });
  } catch (err: unknown) {
    if (err instanceof SessionHeldError) throw new SessionTakeOverRefusal(err.message);
    throw err;
  } finally {
    lease.release();
  }
  return taken;
}

/**
 * Whether the workspace holds this very session as its own already, and only
 * that. Every file of the id is looked at, not just the one a load would pick:
 * a stranger's newer one must not hide the user's own from this. One of the
 * user's own that differs is their work, so it is never replaced; a
 * stranger's is put out of a load's way, once a copy of it is kept.
 */
function holdsOwn(id: string, workspace: string, approved: string): boolean {
  const files = filesOfSession(id, workspace);
  const own = files.filter((one) => one.own);
  if (own.some(({ file }) => readGiven(file).found.fingerprint !== approved)) {
    throw new SessionTakeOverRefusal(`This workspace already has session ${id}, and it is no longer the approved plan. It was left as it is: open it, or remove it first with \`ordewell sessions delete ${id}\`.`);
  }
  const strangers = files.filter((one) => !one.own);
  for (const { file, text } of strangers) {
    if (keepUnsealedCopy(file, text) === null) throw new SessionTakeOverRefusal(`A copy of ${path.basename(file)} could not be kept, so it was not replaced.`);
    fs.unlinkSync(file);
  }
  return own.length > 0 && strangers.length === 0;
}
