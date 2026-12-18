import { closeSync, existsSync, linkSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'fs';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { join } from 'path';
import { globalDataDir } from './globalDataDir';
import { ensurePrivateDir } from './privateFile';
import type { LegacyPlanState } from '../models/Task';

/**
 * Whether a session file is one Ordewell wrote on this machine, for this user.
 * A file under `.ordewell/` can arrive with the folder — committed, copied,
 * unpacked from an archive — and what it says of the user's approval and
 * conversation would then be whatever its author wrote. So every write ends
 * the file with an HMAC of what precedes it, keyed by a secret that never
 * leaves the user's home; a file that does not end in one this key made is
 * not the user's record of anything.
 *
 * The seal is the file's last field, written as text and checked as text, so
 * no re-serialisation has to reproduce the bytes it covers.
 */

const KEY_FILE = 'session-seal.key';
const SEAL_TAIL = /,"seal":"([0-9a-f]{64})"\}\s*$/;

const keys = new Map<string, Buffer>();

function keyPath(): string {
  return join(globalDataDir(), KEY_FILE);
}

/**
 * The user's key, made on first use. Made under a fresh name and linked into
 * place, so two processes starting at once agree on one key, and no reader
 * sees a half-written one. Null when the home can be neither read nor written:
 * nothing is then sealed, and nothing reads as sealed.
 */
function sealKey(): Buffer | null {
  const file = keyPath();
  const known = keys.get(file);
  if (known) return known;
  const read = readKey(file) ?? makeKey(file);
  if (read) keys.set(file, read);
  return read;
}

function readKey(file: string): Buffer | null {
  try {
    const key = Buffer.from(readFileSync(file, 'utf-8').trim(), 'base64url');
    return key.length >= 32 ? key : null;
  } catch {
    return null;
  }
}

function makeKey(file: string): Buffer | null {
  const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    ensurePrivateDir(globalDataDir());
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeSync(fd, randomBytes(32).toString('base64url'));
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, file);
    } catch (err: unknown) {
      // EEXIST: another process made it first, and theirs is the key. Anything
      // else is a file system without hard links, where a rename has to do.
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' && !existsSync(file)) renameSync(temp, file);
    }
    return readKey(file);
  } catch {
    return null;
  } finally {
    try { unlinkSync(temp); } catch { /* never made, or gone */ }
  }
}

function mac(key: Buffer, body: string): string {
  return createHmac('sha256', key).update(body, 'utf-8').digest('hex');
}

/**
 * `json` is a JSON object as text; the same object with the seal as its last
 * field. Unsealed when there is no key to seal with: it then reads back as
 * a file this machine did not write, which costs approval, never grants it.
 */
export function sealJson(json: string): string {
  const key = sealKey();
  const body = json.trimEnd();
  if (!key || !body.endsWith('}') || body === '{}') return json;
  return `${body.slice(0, -1)},"seal":"${mac(key, body)}"}`;
}

/** Whether `text`, as read from disk, ends in a seal this user's key made over everything before it. */
export function isSealed(text: string): boolean {
  const tail = SEAL_TAIL.exec(text);
  if (!tail) return false;
  const key = sealKey();
  if (!key) return false;
  const body = `${text.slice(0, tail.index)}}`;
  return timingSafeEqual(Buffer.from(mac(key, body), 'hex'), Buffer.from(tail[1], 'hex'));
}

/** The seal is the file's, not the plan's: a reader that writes the object back drops it, and the write seals anew. */
export function withoutSeal<T extends object>(parsed: T): T {
  const rest = { ...parsed } as Record<string, unknown>;
  delete rest.seal;
  return rest as T;
}

/**
 * What a plan from a file this machine did not write keeps: its tasks, to look
 * at and run once the user approves them, and nothing said in the user's name —
 * no approval, no research approvals, no conversation or queued input for the
 * planner to take as theirs. A notice in the conversation says why. In place.
 */
export function distrustPlan(plan: LegacyPlanState, warn: (claimed: string) => void): void {
  const claimed = plan.approved === true || (plan.approvedTasks?.length ?? 0) > 0 || (plan.researchApprovals?.length ?? 0) > 0
    || (plan.conversationHistory?.length ?? 0) > 0 || (plan.pendingTurns?.length ?? 0) > 0 || (plan.queuedMessages?.length ?? 0) > 0;
  if (claimed) warn('opened without its approval or conversation');
  plan.approved = false;
  plan.approvedTasks = [];
  delete plan.researchApprovals;
  delete plan.pendingTurns;
  delete plan.queuedMessages;
  delete plan.plannerResend;
  delete plan.plannerContextPause;
  delete plan.plannerSession;
  plan.conversationHistory = claimed ? [{ role: 'assistant', kind: 'system', content: UNSEALED_NOTICE, timestamp: new Date().toISOString() }] : [];
}

export const UNSEALED_NOTICE = 'Ordewell did not save this session on this machine, so it opened without its approval or its conversation. Read the plan, and run it yourself if you want it to run.';
