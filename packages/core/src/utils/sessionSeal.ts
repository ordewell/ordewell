import { closeSync, existsSync, linkSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'fs';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { basename, join } from 'path';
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
/** When the key was made on a machine that had run Ordewell before: the boundary files saved before sealing lie behind. */
const SINCE_FILE = 'session-seal.since';
const SEAL_TAIL = /,"seal":"([0-9a-f]{64})"\}\s*$/;

const keys = new Map<string, Buffer>();

function keyPath(): string {
  return join(globalDataDir(), KEY_FILE);
}

function sincePath(): string {
  return join(globalDataDir(), SINCE_FILE);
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
  const found = readKey(file);
  if (found) markSince(keyBoundaryMs());
  const read = found ?? makeKey(file);
  if (read) keys.set(file, read);
  return read;
}

/**
 * Makes the user's key now, where startup first makes Ordewell's folder, rather
 * than on the first session or state read. Until it exists, a file that arrives
 * in a workspace after the first launch cannot be told from one saved before
 * the key, so the key's time and the first run's must coincide.
 */
export function ensureSealKey(): void {
  sealKey();
}

/**
 * The first key's time stays the boundary: a key made again later does not
 * move it. Written too where a key is found with no boundary beside it, as a
 * build from before the since file left every key it made: from that key's own
 * time, so a build of either kind on this machine reads the same cut-off
 * ({@link keyBoundaryMs} says where none can be told).
 */
function markSince(at: number | null): void {
  if (at === null) return;
  try {
    writeFileSync(sincePath(), String(at), { flag: 'wx', mode: 0o600 });
  } catch { /* already marked, or unwritable: then the key's own time is read instead */ }
}

/**
 * When the key on disk was made. It is written once, at its making, and never
 * again, so its last write is its making where the file system keeps no birth
 * time; the earlier of the two where it does, since some report the change
 * time, which the link into place moves, as the birth. Null with no key.
 */
function keyMadeMs(): number | null {
  try {
    const { birthtimeMs, mtimeMs } = statSync(keyPath());
    return Math.floor(birthtimeMs > 0 ? Math.min(birthtimeMs, mtimeMs) : mtimeMs);
  } catch {
    return null;
  }
}

/**
 * The key's time, as the boundary for a key found with no since file; null
 * where the file system keeps no birth time. A fresh machine's first launch
 * of a build that wrote no since file left a key alone too, and only the
 * folder's birth, which bounds what is trusted from below, tells that key from
 * one made on upgrading: without it, every repository cloned before that first
 * launch would read as the user's own. There nothing predates such a key, and
 * a session saved before it is put back with `ordewell sessions restore`.
 */
function keyBoundaryMs(): number | null {
  return firstRunMs() > 0 ? keyMadeMs() : null;
}

/** The boundary files saved before sealing lie behind; null where nothing does. */
function sealingSince(): number | null {
  let text: string;
  try {
    text = readFileSync(sincePath(), 'utf-8');
  } catch {
    // Not written, and not writable when the key was found: the key's time is the same boundary.
    return keyBoundaryMs();
  }
  const since = Number(text);
  return Number.isFinite(since) ? since : null;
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
    // A home with no Ordewell in it has no files saved before sealing: on a fresh machine, nothing predates the key.
    // Said in the since file, so a later launch does not take this key's time for the boundary, as for a key with none.
    const upgrading = existsSync(globalDataDir());
    ensurePrivateDir(globalDataDir());
    markSince(upgrading ? Date.now() : 0);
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

/** Whether what is saved now reads back as the user's own: false where the key can be neither read nor made. */
export function canSeal(): boolean {
  return sealKey() !== null;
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

/**
 * When Ordewell's folder was born, which is when Ordewell first ran on this
 * machine: startup makes the folder before the key, so the key's own time says
 * nothing of it. Zero where the file system keeps no birth time or it cannot
 * be read, and then nothing is known to lie before the first run: what is
 * left of the files' own times is rewritten by every settings save, and would
 * strip sessions of users who did nothing but change a setting.
 */
function firstRunMs(): number {
  try {
    const born = statSync(globalDataDir()).birthtimeMs;
    return born > 0 ? born : 0;
  } catch {
    return 0;
  }
}

/**
 * Whether a file with no seal was last written after Ordewell first ran on
 * this machine and before this machine made its key: every file a release
 * from before sealing saved there. Those are the user's own, and reading them
 * as foreign would strip the approval, conversation and settings of every
 * session they had on upgrading. A file that arrives later — cloned, copied,
 * unpacked — has a change time (which no archive carries over) after the key
 * was made, and reads as foreign, as does any file saved since but by this
 * user's key. So does one that arrived before Ordewell's folder was born, where
 * the file system says when that was: a repository cloned before the first
 * launch is not the user's record of anything. A file that
 * carries a seal that does not verify is never one of these.
 */
export function predatesSealing(file: string, text: string): boolean {
  if (SEAL_TAIL.test(text) || !sealKey()) return false;
  try {
    const since = sealingSince();
    if (since === null) return false;
    const first = firstRunMs();
    const { mtimeMs, ctimeMs } = statSync(file);
    const saved = Math.max(mtimeMs, ctimeMs);
    return saved >= first && saved < since;
  } catch {
    return false;
  }
}

/** Whether `text`, read from `file`, is the user's own record: sealed by this user's key, or saved before there was one. */
export function savedOnThisMachine(file: string, text: string): boolean {
  return isSealed(text) || predatesSealing(file, text);
}

/** The seal is the file's, not the plan's: a reader that writes the object back drops it, and the write seals anew. */
export function withoutSeal<T extends object>(parsed: T): T {
  const rest = { ...parsed } as Record<string, unknown>;
  delete rest.seal;
  return rest as T;
}

/**
 * What a plan from a file this machine did not write keeps: its tasks, to look
 * at and run once the user approves them, and nothing said or chosen in the
 * user's name — no approval, no research approvals, no conversation, queued
 * input, decision record or supervisor wake-up for the planner to take as
 * theirs, and no run settings, planner or runner choice to stand in for the
 * user's own. A notice in the conversation says why. In place.
 */
export function distrustPlan(plan: LegacyPlanState, warn: (claimed: string) => void, keptIn?: string): void {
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
  delete plan.landed;
  // Adopted over the user's own settings on load: a supervisor at Act runs scripts with no card.
  delete plan.runSettings;
  delete plan.planner;
  delete plan.enabledRunners;
  // Sent to the planner as constraints in the user's words.
  delete plan.decisionRecord;
  delete plan.decisionRecordOverBudget;
  // Its wake-ups are re-armed on load and reach the planner as reports.
  delete plan.supervision;
  // Its run's worktrees are a folder's to ship, `.git` and all: no git of Ordewell's runs the filters their config names.
  markForeign(plan);
  // The session's goal, its name, is the file's: the planner is never told it as the user's.
  plan.goalFromFile = true;
  const notice = keptIn ? `${UNSEALED_NOTICE} ${keptNotice(keptIn)}` : UNSEALED_NOTICE;
  plan.conversationHistory = claimed ? [{ role: 'assistant', kind: 'system', content: notice, timestamp: new Date().toISOString() }] : [];
}

function markForeign(plan: LegacyPlanState): void {
  const tasks: unknown = (plan.isolation as { run?: { tasks?: unknown } } | undefined)?.run?.tasks;
  if (typeof tasks !== 'object' || tasks === null) return;
  for (const record of Object.values(tasks as Record<string, unknown>)) {
    if (typeof record === 'object' && record !== null) (record as { foreign?: true }).foreign = true;
  }
}

export const UNSEALED_NOTICE = 'Ordewell did not save this session on this machine, so it opened without its approval or its conversation. Read the plan, and run it yourself if you want it to run.';

/** What follows a session file's name in the name of a copy {@link keepUnsealedCopy} keeps. */
export const COPY_MARK = '.unsealed-';

/** Where the file as it was is kept, `keptIn` (as {@link keepUnsealedCopy} names it), and the command that puts it back. */
function keptNotice(keptIn: string): string {
  const at = keptIn.lastIndexOf(COPY_MARK);
  const file = at > 0 ? keptIn.slice(0, at) : keptIn;
  return `The file as it was, conversation and all, is kept beside it as ${keptIn}. If that conversation is your own, run \`ordewell sessions restore ${file}\` in this workspace: the session then opens with it, and its conversation and approvals count as yours.`;
}

/**
 * Whether an unsealed plan holds anything of a conversation that dropping it
 * would lose: more than a notice of this kind, which a session opened unsealed
 * before, and saved where no key could seal it, holds and nothing else.
 */
export function holdsConversation(plan: LegacyPlanState): boolean {
  const notice = (m: { kind?: string; content: string }): boolean => m.kind === 'system' && m.content.startsWith(UNSEALED_NOTICE);
  return (plan.conversationHistory ?? []).some((m) => !notice(m)) || (plan.pendingTurns?.length ?? 0) > 0
    || (plan.queuedMessages?.length ?? 0) > 0 || (plan.decisionRecord?.length ?? 0) > 0;
}

/**
 * Keeps `text`, an unsealed session file as read from `file`, beside it before
 * a save rewrites it without what {@link distrustPlan} drops: every session
 * saved before files were sealed reads as unsealed once, and its conversation
 * is the user's own. Named for its content, so loading it again keeps no
 * second copy, and not `.json`, so no one reads it as a session. The name it
 * is kept under; null where it could not be written.
 */
export function keepUnsealedCopy(file: string, text: string): string | null {
  const copy = `${file}${COPY_MARK}${createHash('sha256').update(text, 'utf-8').digest('hex').slice(0, 12)}`;
  try {
    writeFileSync(copy, text, { flag: 'wx', mode: 0o600 });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return null;
  }
  return basename(copy);
}
