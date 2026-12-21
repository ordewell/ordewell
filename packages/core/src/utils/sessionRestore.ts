import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import type { SessionData } from '../models/Session';
import type { LegacyPlanState } from '../models/Task';
import { describeHeld, processLeaseHost, SessionHeldError } from '../services/sessionLease';
import { getSessionsDir } from './sessionDir';
import { COPY_MARK, isSealed, predatesSealing, withoutSeal } from './sessionSeal';
import { sessionFileOf, writeOwnSession } from './sessionStore';

/**
 * How a session file will open here: `sealed` by this machine's key,
 * `pre-sealing` (saved here before there was a key, and kept as the user's),
 * `foreign` (opened without its approval or conversation), or `stripped`: it
 * opened foreign once, and what it held then is kept beside it in a copy that
 * `ordewell sessions restore` can put back.
 */
export type SessionOpening = 'sealed' | 'pre-sealing' | 'foreign' | 'stripped';

export interface SessionFileOpening {
  /** The file's name in the workspace's sessions directory. */
  file: string;
  sessionId?: string;
  goal?: string;
  opens: SessionOpening;
  /** The `.unsealed-*` copies kept beside it, newest first. */
  copies: string[];
}

/** Whether `name` is a copy `keepUnsealedCopy` kept of a session file. */
const isCopy = (name: string): boolean => name.includes(`.json${COPY_MARK}`);

/**
 * The copies kept in `sessionsDir` (whose entries are `names`), by the id of
 * the session each holds, newest first. By the id, not by the name: a copy
 * keeps the name its session's file had when it was kept, and planning again
 * or a new goal saves the session under another.
 */
function copiesById(sessionsDir: string, names: string[]): Map<string, string[]> {
  const found: { name: string; id: string; at: number }[] = [];
  for (const name of names.filter(isCopy)) {
    const full = path.join(sessionsDir, name);
    const id = sessionIn(full)?.meta.id;
    if (id === undefined) continue;
    let at = -Infinity;
    try {
      at = fs.statSync(full).mtimeMs;
    } catch { /* gone since: listed last */ }
    found.push({ name, id, at });
  }
  const byId = new Map<string, string[]>();
  for (const { name, id } of found.sort((a, b) => b.at - a.at)) byId.set(id, [...(byId.get(id) ?? []), name]);
  return byId;
}

function namesIn(sessionsDir: string): string[] {
  try {
    return fs.readdirSync(sessionsDir);
  } catch {
    return [];
  }
}

/**
 * The file a session file's name leads to: itself, or where it no longer
 * exists, the file now holding the session its copies hold, as the name a
 * notice gave leads once the session is saved under another.
 */
function currentFile(workspace: string, sessionsDir: string, named: string, names: string[]): string {
  if (fs.existsSync(named)) return named;
  const ids = new Set(names
    .filter((name) => name.startsWith(`${path.basename(named)}${COPY_MARK}`))
    .map((name) => sessionIn(path.join(sessionsDir, name))?.meta.id)
    .filter((id): id is string => id !== undefined));
  const [id] = ids;
  return ids.size === 1 ? sessionFileOf(id, workspace) ?? named : named;
}

function openingOf(full: string, text: string, session: SessionData, copies: string[]): SessionOpening {
  const sealed = isSealed(text);
  const trusted = sealed || predatesSealing(full, text);
  // A stripped session saved since is sealed; what it kept of its goal says it was read as foreign.
  if (copies.length > 0 && (!trusted || (session.plan as { goalFromFile?: unknown } | undefined)?.goalFromFile === true)) return 'stripped';
  if (sealed) return 'sealed';
  return trusted ? 'pre-sealing' : 'foreign';
}

/** Why a restore will not go ahead, in the user's words. */
export class SessionRestoreRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionRestoreRefusal';
  }
}

/** What a restore would put back, and where, read before anything is written. */
export interface RestorePreview {
  workspace: string;
  /** The session file, absolute. */
  file: string;
  sessionId: string;
  /** The copy it would be restored from, absolute. */
  copy: string;
  /** The copy's goal, creation time and number of conversation messages. */
  goal: string;
  createdAt: string;
  messages: number;
  /** Where the file as it is now would be kept, absolute. */
  aside: string;
}

function asideOf(file: string, text: string): string {
  return `${file}.before-restore-${createHash('sha256').update(text, 'utf-8').digest('hex').slice(0, 12)}`;
}

function sameDir(a: string, b: string): boolean {
  try {
    return fs.realpathSync.native(a) === fs.realpathSync.native(b);
  } catch {
    return false;
  }
}

/** A name in the sessions directory, or a path the user typed, which must lead there. */
function inSessionsDir(sessionsDir: string, name: string): string | null {
  const full = path.isAbsolute(name) || name.includes('/') || name.includes(path.sep) ? path.resolve(name) : path.join(sessionsDir, name);
  return sameDir(path.dirname(full), sessionsDir) ? path.join(sessionsDir, path.basename(full)) : null;
}

function sessionIn(file: string): SessionData | null {
  try {
    const session = withoutSeal(JSON.parse(fs.readFileSync(file, 'utf-8')) as SessionData);
    return typeof session?.meta?.id === 'string' ? session : null;
  } catch {
    return null;
  }
}

/**
 * What restoring `target` (a session file's name or path, or a session id)
 * from its newest copy, or from `from`, would do. Throws
 * {@link SessionRestoreRefusal}; writes nothing.
 */
export function previewRestore(workspace: string, target: string, from?: string): RestorePreview {
  const sessionsDir = getSessionsDir(workspace);
  const names = namesIn(sessionsDir);
  const named = target.endsWith('.json') ? inSessionsDir(sessionsDir, target) : null;
  const file = target.endsWith('.json')
    ? named && currentFile(workspace, sessionsDir, named, names)
    : sessionFileOf(target, workspace);
  if (file === null) {
    throw new SessionRestoreRefusal(target.endsWith('.json')
      ? `${target} is not a session file of ${workspace}. Run this in the session's workspace, or pass --workspace.`
      : `No session "${target}" was found in ${workspace}.`);
  }
  const current = sessionIn(file);
  if (current === null) throw new SessionRestoreRefusal(`${path.basename(file)} cannot be read as a session in ${sessionsDir}.`);
  const copies = copiesById(sessionsDir, names).get(current.meta.id) ?? [];
  let copy: string;
  if (from !== undefined) {
    const given = inSessionsDir(sessionsDir, from);
    if (given === null || !copies.includes(path.basename(given))) {
      throw new SessionRestoreRefusal(`${from} is not a copy kept beside ${path.basename(file)}: its copies are named <session file>${COPY_MARK}<hash>, in ${sessionsDir}, and hold session ${current.meta.id}.`);
    }
    copy = given;
  } else {
    if (copies.length === 0) throw new SessionRestoreRefusal(`No copy is kept beside ${path.basename(file)}: there is nothing to restore it from.`);
    copy = path.join(sessionsDir, copies[0]);
  }
  const kept = sessionIn(copy);
  if (kept === null) throw new SessionRestoreRefusal(`${path.basename(copy)} cannot be read as a session.`);
  if (kept.meta.id !== current.meta.id) throw new SessionRestoreRefusal(`${path.basename(copy)} holds another session (${kept.meta.id}), not ${current.meta.id}.`);
  const held = processLeaseHost().peek(current.meta.id, workspace);
  if (held) throw new SessionRestoreRefusal(describeHeld(held));
  return {
    workspace,
    file,
    sessionId: current.meta.id,
    copy,
    goal: kept.meta.goal,
    createdAt: kept.meta.createdAt,
    messages: (kept.plan as LegacyPlanState | undefined)?.conversationHistory?.length ?? 0,
    aside: asideOf(file, fs.readFileSync(file, 'utf-8')),
  };
}

/**
 * Put `preview`'s copy back as the session, sealed with this machine's key,
 * so its conversation and approvals count as the user's own: the user has said
 * they are. The file as it is now is kept aside first. Holds the session's
 * lease while it writes, so no host has it open; throws
 * {@link SessionRestoreRefusal} when one does.
 */
export function restoreSession(preview: RestorePreview): { aside: string } {
  const lease = processLeaseHost().lease(() => undefined);
  let aside = preview.aside;
  try {
    lease.claim(preview.sessionId, preview.workspace, () => {
      const now = fs.readFileSync(preview.file, 'utf-8');
      aside = asideOf(preview.file, now);
      try {
        fs.writeFileSync(aside, now, { flag: 'wx', mode: 0o600 });
      } catch (err: unknown) {
        // Named for its content: one already there holds these very bytes.
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      const kept = sessionIn(preview.copy);
      if (kept === null || kept.meta.id !== preview.sessionId) throw new SessionRestoreRefusal(`${path.basename(preview.copy)} no longer holds session ${preview.sessionId}.`);
      writeOwnSession(preview.file, kept);
    });
  } catch (err: unknown) {
    if (err instanceof SessionHeldError) throw new SessionRestoreRefusal(err.message);
    throw err;
  } finally {
    lease.release();
  }
  return { aside };
}

/** Every session file in `workspace`, and how it will open. Reads only. */
export function sessionOpenings(workspace: string): SessionFileOpening[] {
  const sessionsDir = getSessionsDir(workspace);
  const names = namesIn(sessionsDir);
  const byId = copiesById(sessionsDir, names);
  return names.filter((name) => name.endsWith('.json')).sort().flatMap((file) => {
    const full = path.join(sessionsDir, file);
    let text: string;
    let session: SessionData;
    try {
      text = fs.readFileSync(full, 'utf-8');
      session = withoutSeal(JSON.parse(text) as SessionData);
    } catch {
      return [];
    }
    if (!session || typeof session !== 'object') return [];
    const copies = typeof session.meta?.id === 'string' ? byId.get(session.meta.id) ?? [] : [];
    return [{
      file,
      ...(typeof session.meta?.id === 'string' ? { sessionId: session.meta.id } : {}),
      ...(typeof session.meta?.goal === 'string' ? { goal: session.meta.goal } : {}),
      opens: openingOf(full, text, session, copies),
      copies,
    }];
  });
}
