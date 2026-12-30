import * as fs from 'fs';
import * as path from 'path';
import type { IsolationRun } from '../interfaces/IWorktreeIsolation';
import type { LegacyPlanState, PlanState, ResearchLogEntry } from '../models/Task';
import { dropInvalidPlannerSession, dropRetiredPlanFields, failInterruptedTasks, migratePlanState, migrateLoadedTasks, releaseMadeManual, settleOwedRepairs } from '../models/Task';
import { migratePlanStateIsolation } from '../services/isolationRecord';
import { interruptedFacts } from '../services/lastGoalWords';
import { settleReachedVerdicts } from '../models/settleFromLog';
import { listTaskLogAttempts, readTaskLog, releaseTaskLogs, type TaskLogLocation } from './taskLogStore';
import { listedPlanStatus, type SessionMeta, type SessionData } from '../models/Session';
import { defaultLogger, type ILogger } from '../interfaces/ILogger';
import { lookAtDeletionClock } from './deletionClock';
import { ensureDir, ensureStateDirIgnored, getStateDir, writeFileAtomic } from './fsHelpers';
import { mintSessionId } from './sessionId';
import { lastOpenedTimes } from './sessionOpened';
import { getSessionsDir, hasOwnDataDir, idSegment } from './sessionDir';
import { leaseFile, readLeaseRecord } from './leaseRecord';
import { sessionTrimmedAt } from './sessionTrim';
import { distrustPlan, holdsConversation, keepUnsealedCopy, savedOnThisMachine, sealJson, withoutSeal } from './sessionSeal';
import { leaseParts } from './leaseRecord';

export { idSegment };

/**
 * The directory beside a session's file for what it keeps outside that file —
 * its task logs (ADR-0018, P1). It goes when the session does. A child's sits
 * under its root's at every depth, so it goes with its root and no prune or
 * sweep of a worktree reaches it (ADR-0055 D11).
 */
export function sessionDataDir(sessionId: string, baseDir?: string, rootSessionId?: string): string {
  return rootSessionId === undefined
    ? path.join(getSessionsDir(baseDir), idSegment(sessionId))
    : path.join(childSessionsDir(rootSessionId, baseDir), idSegment(sessionId));
}

const CHILDREN_SUBDIR = 'children';

function childSessionsDir(rootSessionId: string, baseDir?: string): string {
  return path.join(sessionDataDir(rootSessionId, baseDir), CHILDREN_SUBDIR);
}

/** Where a child session's state lives. `baseDir` is the state root: the root Session's workspace, never a worktree. */
export interface ChildSessionPlace {
  baseDir: string;
  rootSessionId: string;
  sessionId: string;
}

const RESEARCH_LOG_FILE = 'research-log.json';

/** A child's file has a name of its own: nothing lists these by goal, and a directory it shares with its logs is not scanned for it. */
const CHILD_SESSION_FILE = 'session.json';

function childSessionPath({ baseDir, rootSessionId, sessionId }: ChildSessionPlace): string {
  return path.join(sessionDataDir(sessionId, baseDir, rootSessionId), CHILD_SESSION_FILE);
}

function researchLogPath(sessionId: string, baseDir?: string, rootSessionId?: string): string {
  return path.join(sessionDataDir(sessionId, baseDir, rootSessionId), RESEARCH_LOG_FILE);
}

/** What stands for a plan with no log, so that one also has a write to remember. */
const NO_RESEARCH_LOG: readonly ResearchLogEntry[] = [];

/**
 * What each file last took, entry by entry, in order. A planner turn builds
 * its log as a new array every time, so the array says nothing of whether
 * anything was added; the entries do: the log is append-only, and one that is
 * the same entries in the same order is what the file already holds. Kept by
 * file because a log can come back to a file that has held another since, as
 * the one for no log does. Weak so that a comparison does not keep a closed
 * session's trace in memory; an entry that was collected is not the one in the
 * log being saved, so it reads as a change and costs one write.
 */
const writtenLogs = new Map<string, WeakRef<ResearchLogEntry>[]>();

function holdsSame(file: string, log: readonly ResearchLogEntry[]): boolean {
  const written = writtenLogs.get(file);
  return written !== undefined && written.length === log.length && written.every((ref, i) => ref.deref() === log[i]);
}

/**
 * A session's research trace is kept with its task logs, not in its file: it
 * changes only with a planner turn, and it can outweigh the rest of the plan,
 * on every save of a run. Written before the session file, and a trace only: a
 * crash between the two leaves it a step ahead of a plan that reads fine
 * without it. What a write did not finish is not remembered, so the next save
 * writes it again; the file itself is replaced whole or not at all.
 */
function saveResearchLog(log: readonly ResearchLogEntry[], file: string): void {
  if (fs.existsSync(file) ? holdsSame(file, log) : log.length === 0) return;
  writeFileAtomic(file, JSON.stringify(log));
  writtenLogs.set(file, log.map((entry) => new WeakRef(entry)));
}

/**
 * The state directories already checked for their ignore file in this process:
 * it is written once and left alone, so a save need not read it again.
 */
const ignoredStateDirs = new Set<string>();

function ensureStateDirIgnoredOnce(baseDir?: string): void {
  const dir = getStateDir(baseDir);
  if (ignoredStateDirs.has(dir)) return;
  ensureStateDirIgnored(baseDir);
  ignoredStateDirs.add(dir);
}

/** A file from before the log moved out holds its own, and the next save moves it. */
function restoreResearchLog(plan: LegacyPlanState, sessionId: string, file: string, logger: ILogger): void {
  if (plan.researchLog) return;
  try {
    plan.researchLog = JSON.parse(fs.readFileSync(file, 'utf-8')) as ResearchLogEntry[];
  } catch (err: unknown) {
    // No file is a session with no research; a bad one costs the trace, not the session.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') logger.warn('sessionStore', `failed to read the research log of ${sessionId}; going on without it`, err);
  }
}

const REJECTION_MESSAGE = 'This session was created with an older version of Ordewell. Please re-plan.';

/** A file is listed only when it carries the header every surface reads; a parsed object is not enough. */
function isSessionMeta(value: unknown): value is SessionMeta {
  if (!value || typeof value !== 'object') return false;
  const meta = value as Record<string, unknown>;
  return typeof meta.id === 'string' && meta.id !== ''
    && typeof meta.createdAt === 'string' && !Number.isNaN(Date.parse(meta.createdAt));
}

/** Whether a parsed file is a session this version lists: a usable header, and not one from before a plan had runners. */
export function hasOwnHeader(parsed: unknown): parsed is SessionData {
  return !!parsed && typeof parsed === 'object' && !hasScalarRunner(parsed) && isSessionMeta((parsed as SessionData).meta);
}

function hasScalarRunner(parsed: { meta?: unknown; plan?: unknown }): boolean {
  const meta = parsed.meta as Record<string, unknown> | undefined;
  const plan = parsed.plan as Record<string, unknown> | undefined;
  return (typeof meta?.runner === 'string') || (typeof plan?.runner === 'string');
}

function sanitizeName(goal: string): string {
  return goal
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function filenameStem(session: SessionMeta): string {
  const date = new Date(session.createdAt).toISOString().replace(/:/g, '-').replace(/\..+/, '');
  return `${date}_${sanitizeName(session.goal) || 'session'}`;
}

/**
 * The id's random part names the file. Its first eight characters used to,
 * which stopped distinguishing anything once ids became `session-<hex>`: two
 * sessions with one goal saved in the same second — a conversation forked
 * twice — wrote the same file.
 */
function sessionFilename(session: SessionMeta): string {
  return `${filenameStem(session)}_${session.id.replace(/^session-/, '').slice(0, 8)}.json`;
}

/**
 * The endings a session's file has had: the one {@link sessionFilename} gives,
 * and the one it gave before, the id's first eight characters, still on disk
 * for sessions saved then.
 */
export const filenameEndings = (sessionId: string): string[] =>
  [sessionId.replace(/^session-/, ''), sessionId].map((id) => `_${id.slice(0, 8)}.json`);

/**
 * The name each id was last written under, per sessions directory. A save
 * under the same name has nothing left behind to remove, so only a save whose
 * name changed — a new goal or creation time, or the first in this process —
 * looks for other files.
 */
const writtenNames = new Map<string, string>();

/**
 * One id, one file. A session's name follows its goal and creation time, so a
 * save that changes either — a draft planned again under the same id, or a
 * session saved under the older name — would otherwise leave the file it
 * replaces beside it, and every surface would list the id twice and read
 * whichever file came first. Only a file named for this id that really holds
 * it is removed: a name's id part is a prefix, which another id can share.
 * Removed after the new file is in place, so a crash between keeps both.
 */
function dropOtherFiles(sessionsDir: string, meta: SessionMeta, filename: string): void {
  const key = path.join(sessionsDir, meta.id);
  if (writtenNames.get(key) === filename) return;
  const endings = filenameEndings(meta.id);
  for (const other of fs.readdirSync(sessionsDir)) {
    if (other === filename || !endings.some((ending) => other.endsWith(ending))) continue;
    try {
      const held = (JSON.parse(fs.readFileSync(path.join(sessionsDir, other), 'utf-8')) as SessionData).meta?.id;
      if (held === meta.id) fs.unlinkSync(path.join(sessionsDir, other));
    } catch {
      // Unreadable, or gone already: not provably this session's, so it stays.
    }
  }
  writtenNames.set(key, filename);
}

/** The file a save writes: the header, and the plan without its research trace, which goes beside it. */
function sessionData(plan: LegacyPlanState, goal: string, id: string | undefined): { meta: SessionMeta; researchLog: readonly ResearchLogEntry[]; session: SessionData } {
  const now = new Date().toISOString();

  const meta: SessionMeta = {
    id: id || mintSessionId(),
    goal: goal || '(untitled)',
    runners: plan.runners,
    taskCount: plan.tasks.flatMap((t) => [t, ...(((t as unknown) as { subtasks?: unknown[] }).subtasks || [])]).length,
    status: listedPlanStatus(plan),
    createdAt: plan.generatedAt || now,
    updatedAt: now,
  };

  const { researchLog, ...kept } = plan;
  dropRetiredPlanFields(kept);
  return { meta, researchLog: researchLog ?? NO_RESEARCH_LOG, session: { meta, plan: kept } };
}

export function saveSession(plan: LegacyPlanState, goal: string, baseDir?: string, id?: string): SessionMeta {
  const sessionsDir = getSessionsDir(baseDir);
  ensureDir(sessionsDir);
  ensureStateDirIgnoredOnce(baseDir);
  lookAtDeletionClock();

  const { meta, researchLog, session } = sessionData(plan, goal, id);
  saveResearchLog(researchLog, researchLogPath(meta.id, baseDir));

  const filename = sessionFilename(meta);
  const filePath = path.join(sessionsDir, filename);

  writeFileAtomic(filePath, sealJson(JSON.stringify(session)));
  dropOtherFiles(sessionsDir, meta, filename);

  return meta;
}

/** Saved beside the child's logs, in the root's directory; `listSessions` never sees it (ADR-0055 D11). */
export function saveChildSession(plan: LegacyPlanState, goal: string, place: ChildSessionPlace): SessionMeta {
  ensureStateDirIgnoredOnce(place.baseDir);
  const { meta, researchLog, session } = sessionData(plan, goal, place.sessionId);
  saveResearchLog(researchLog, researchLogPath(place.sessionId, place.baseDir, place.rootSessionId));
  writeFileAtomic(childSessionPath(place), sealJson(JSON.stringify(session)));
  return meta;
}

/** The ids of every child saved under a root, at any depth. */
export function listChildSessions(rootSessionId: string, baseDir?: string): string[] {
  const dir = childSessionsDir(rootSessionId, baseDir);
  const named = (entry: string): string | null => {
    try {
      const session = JSON.parse(fs.readFileSync(path.join(dir, entry, CHILD_SESSION_FILE), 'utf-8')) as SessionData;
      return isSessionMeta(session.meta) ? session.meta.id : null;
    } catch {
      return null;
    }
  };
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return entries.map(named).filter((id): id is string => id !== null);
}

/**
 * Whether anything is kept where a root's children are, for a caller that must
 * not miss one: {@link listChildSessions} passes over a child it cannot read.
 * A folder that cannot be read is raised.
 */
export function mayHaveChildSessions(rootSessionId: string, baseDir?: string): boolean {
  try {
    return fs.readdirSync(childSessionsDir(rootSessionId, baseDir)).length > 0;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

export function listSessions(baseDir?: string, logger: ILogger = defaultLogger): SessionMeta[] {
  const sessionsDir = getSessionsDir(baseDir);
  if (!fs.existsSync(sessionsDir)) return [];

  const files = fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json'));

  const listed = files
    .map((f) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf-8'));
      } catch (err: unknown) {
        // Only unparseable content is moved aside: an I/O error (EACCES, EMFILE)
        // says nothing about the file, and renaming a good session would hide it
        // from every surface long after the error cleared.
        if (err instanceof SyntaxError) return moveAside(sessionsDir, f, 'is not valid JSON', logger);
        logger.warn('sessionStore', `failed to read session file ${f}; skipping`, err);
        return null;
      }
      if (!parsed || typeof parsed !== 'object') {
        return moveAside(sessionsDir, f, 'is not a session: no usable id and creation time', logger);
      }
      if (hasScalarRunner(parsed as Record<string, unknown>)) {
        logger.warn('sessionStore', `session file ${f}: ${REJECTION_MESSAGE}`);
        return null;
      }
      const session = parsed as SessionData;
      if (!isSessionMeta(session.meta)) return moveAside(sessionsDir, f, 'is not a session: no usable id and creation time', logger);
      if (!holdsUnmerged(session)) return session.meta;
      const interrupted = cutOffAt(session);
      return { ...session.meta, unmerged: true as const, ...(interrupted ? { interrupted } : {}) };
    })
    .filter((m): m is SessionMeta => m !== null)
    .reduce(newestPerId, new Map<string, SessionMeta>());
  const opened = lastOpenedTimes(baseDir ?? process.cwd());
  return [...listed.values()]
    .map((meta) => (Object.hasOwn(opened, meta.id) ? { ...meta, lastOpenedAt: opened[meta.id] } : meta))
    .map((meta) => withTrimmedAt(meta, baseDir))
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

/** Whether the session's own run landed work that is not in the user's branch, read from its record alone: a list asks no git. */
function holdsUnmerged({ meta, plan }: SessionData): boolean {
  const run = runOf(plan) as Partial<IsolationRun> | undefined;
  // Another session's run is that one's, and a child plan's its root's (ADR-0055 D11).
  if (!run || run.session !== meta.id || run.stateRoot !== undefined) return false;
  return Object.values(run.tasks ?? {}).some((record) => record.status === 'merged' && !record.inHead && Object.values(record.repos ?? {}).some((repo) => repo.changed === true));
}

/** How far a session's run came where it was cut off. A plan of a shape this version cannot read says nothing, and hides no other session. */
function cutOffAt({ plan }: SessionData): string | undefined {
  try {
    return interruptedFacts(plan.tasks);
  } catch {
    return undefined;
  }
}

function withTrimmedAt(meta: SessionMeta, baseDir: string | undefined): SessionMeta {
  const trimmedAt = sessionTrimmedAt(meta.id, baseDir);
  return trimmedAt === undefined ? meta : { ...meta, trimmedAt };
}

const savedAt = (meta: SessionMeta | undefined): number => {
  const at = Date.parse(meta?.updatedAt ?? '');
  return Number.isNaN(at) ? -Infinity : at;
};

/** Two files holding one id, as older versions could leave (see {@link dropOtherFiles}), list as the one saved last. */
function newestPerId(kept: Map<string, SessionMeta>, meta: SessionMeta): Map<string, SessionMeta> {
  const other = kept.get(meta.id);
  if (!other || savedAt(meta) > savedAt(other)) kept.set(meta.id, meta);
  return kept;
}

/**
 * A file that will not parse is not merely skipped: every surface would show
 * the session gone with no explanation. It is renamed out of the `.json` set
 * so the loss is visible and the bytes are kept for inspection — never deleted,
 * since they may be all that is left of the user's work.
 */
function moveAside(sessionsDir: string, file: string, reason: string, logger: ILogger): null {
  const aside = `${file}.${Date.now()}.corrupt`;
  try {
    fs.renameSync(path.join(sessionsDir, file), path.join(sessionsDir, aside));
    logger.warn('sessionStore', `session file ${file} ${reason}; moved aside to ${aside} rather than overwritten`);
  } catch {
    logger.warn('sessionStore', `failed to read session file ${file}; skipping`);
  }
  return null;
}

/** A session's file as read: `sealed` when Ordewell wrote it on this machine (see `sessionSeal`). */
interface SessionFile {
  file: string;
  session: SessionData;
  sealed: boolean;
}

/**
 * A session is read from the file named for it when there is one; a renamed
 * file is still found by what it holds. Of several files holding the id, as
 * older versions could leave, the one saved last is the session; the rest are
 * what a save would have removed.
 */
function sessionFiles(sessionsDir: string, sessionId: string, logger: ILogger): SessionFile[] {
  const files = fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json'));
  const endings = filenameEndings(sessionId);
  const named = files.filter((f) => endings.some((ending) => f.endsWith(ending)));
  const holding = (candidates: string[]): SessionFile[] => candidates.flatMap((file) => {
    try {
      const text = fs.readFileSync(path.join(sessionsDir, file), 'utf-8');
      const session = withoutSeal(JSON.parse(text) as SessionData);
      return session.meta.id === sessionId ? [{ file, session, sealed: savedOnThisMachine(path.join(sessionsDir, file), text) }] : [];
    } catch (err: unknown) {
      logger.warn('sessionStore', `failed to read session file ${file}; skipping`, err);
      return [];
    }
  });
  const found = holding(named);
  return (found.length > 0 ? found : holding(files.filter((f) => !named.includes(f))))
    .sort((a, b) => savedAt(b.session.meta) - savedAt(a.session.meta));
}

/**
 * Every file {@link deleteSession} would remove for a session, as saved: no
 * load has settled a task in it. One that cannot be read, which every other
 * reader passes over, is raised, moved aside ({@link moveAside}) or not: it may
 * be the newest.
 */
export function savedCopies(sessionId: string, baseDir?: string): SessionData[] {
  const sessionsDir = getSessionsDir(baseDir);
  const damaged = fs.readdirSync(sessionsDir).find((f) => f.endsWith('.corrupt') && filenameEndings(sessionId).some((ending) => f.includes(`${ending}.`)));
  if (damaged) throw new Error(`a damaged copy of the session was moved aside to ${damaged}`);
  const raise: ILogger = { warn: (_scope, message, err) => { throw new Error(message, { cause: err }); } };
  return sessionFiles(sessionsDir, sessionId, raise).map(({ session }) => session);
}

/**
 * Every file of the folder a load could read `sessionId` from, or a save of it
 * could write over: each that holds the id, whatever its name, and each named
 * for it that will not parse. `own` as {@link savedOnThisMachine} has it.
 */
export function filesOfSession(sessionId: string, baseDir?: string): { file: string; text: string; own: boolean }[] {
  const sessionsDir = getSessionsDir(baseDir);
  if (!fs.existsSync(sessionsDir)) return [];
  const endings = filenameEndings(sessionId);
  const holdsId = (name: string, text: string): boolean => {
    try {
      return (JSON.parse(text) as Partial<SessionData> | null)?.meta?.id === sessionId;
    } catch {
      return endings.some((ending) => name.toLowerCase().endsWith(ending.toLowerCase()));
    }
  };
  return fs.readdirSync(sessionsDir, { withFileTypes: true }).filter((entry) => entry.name.endsWith('.json') && !entry.isDirectory()).flatMap(({ name }) => {
    const file = path.join(sessionsDir, name);
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf-8');
    } catch (err: unknown) {
      // A link that leads nowhere holds no session. Any other failure may hide the user's own, so it is raised.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    return holdsId(name, text) ? [{ file, text, own: savedOnThisMachine(file, text) }] : [];
  });
}

/** The file a session is read from, or null when none holds it. */
export function sessionFileOf(sessionId: string, baseDir?: string): string | null {
  const sessionsDir = getSessionsDir(baseDir);
  if (!fs.existsSync(sessionsDir)) return null;
  const found = findSessionFile(sessionsDir, sessionId, defaultLogger);
  return found ? path.join(sessionsDir, found.file) : null;
}

/**
 * Write `session` over `file` as every save writes a session: whole or not at
 * all, sealed by this machine's key. For a session the user has said is their
 * own, as it is, header and all: a restore from the copy a foreign read kept.
 */
export function writeOwnSession(file: string, session: SessionData): void {
  writeFileAtomic(file, sealJson(JSON.stringify(withoutSeal(session))));
}

/**
 * Drop run `runId` from a saved session nobody holds, its header as it was:
 * a leftovers sweep freeing an old run is no change of the session's own, so
 * the session keeps its place in the list. `merged` names the run as the
 * plan's `mergedRun`, as a clear-up of a run the user merged does. False when
 * the file no longer holds that run.
 */
export function forgetSavedRun(sessionId: string, runId: string, opts: { merged: boolean }, baseDir?: string): boolean {
  const sessionsDir = getSessionsDir(baseDir);
  if (!fs.existsSync(sessionsDir)) return false;
  const found = findSessionFile(sessionsDir, sessionId, defaultLogger);
  if (!found || runOf(found.session.plan)?.id !== runId) return false;
  const plan = { ...found.session.plan };
  delete plan.isolation;
  if (opts.merged) plan.mergedRun = runId;
  // Sealed only if it was: a sweep's rewrite must not vouch for a file this machine did not write.
  const json = JSON.stringify({ ...found.session, plan });
  const file = path.join(sessionsDir, found.file);
  const { atime, mtime } = fs.statSync(file);
  writeFileAtomic(file, found.sealed ? sealJson(json) : json);
  // Its time is when the session last changed, which a search for the newest goes by (`findLastGoal`).
  fs.utimesSync(file, atime, mtime);
  return true;
}

/**
 * Whether the session's file, as saved, holds a task at work: a host that
 * died mid-run, whose task a load settles from the attempt's log (ADR-0081).
 * Read raw, since a load has already settled or failed it.
 */
export function savedWhileRunning(sessionId: string, baseDir?: string): boolean {
  const sessionsDir = getSessionsDir(baseDir);
  if (!fs.existsSync(sessionsDir)) return false;
  const tasks = findSessionFile(sessionsDir, sessionId, defaultLogger)?.session.plan.tasks ?? [];
  return tasks.some(function atWork(task): boolean {
    return task.status === 'in_progress' || (task.subtasks ?? []).some(atWork);
  });
}

/**
 * Whether a session is saved under this id, read only from the files named as
 * a save names them now: a new conversation asks this before it takes an id,
 * and parsing every session, or every one under the older name all ids shared,
 * would cost each new one the whole directory.
 */
export function hasSavedSession(sessionId: string, baseDir?: string): boolean {
  const sessionsDir = getSessionsDir(baseDir);
  if (!fs.existsSync(sessionsDir)) return false;
  const [ending] = filenameEndings(sessionId);
  return fs.readdirSync(sessionsDir).some((file) => {
    if (!file.endsWith(ending)) return false;
    try {
      return (JSON.parse(fs.readFileSync(path.join(sessionsDir, file), 'utf-8')) as SessionData).meta?.id === sessionId;
    } catch {
      return false;
    }
  });
}

/**
 * Whether a session that was saved is gone as a delete leaves it: its file
 * and what is kept beside it. Anything less certain answers false, since a
 * caller gives up a copy of the session on a yes: a folder or a file that
 * cannot be read, a file of its name that does not parse or was moved aside
 * as corrupt, or logs of its own still there, which a delete takes too.
 */
export function savedSessionGone(sessionId: string, baseDir?: string): boolean {
  const sessionsDir = getSessionsDir(baseDir);
  const endings = filenameEndings(sessionId);
  try {
    const files = fs.readdirSync(sessionsDir);
    if (files.some((file) => file.endsWith('.corrupt') && endings.some((ending) => file.includes(`${ending}.`)))) return false;
    const mayHoldIt = (file: string): boolean => {
      const text = fs.readFileSync(path.join(sessionsDir, file), 'utf-8');
      try {
        return (JSON.parse(text) as SessionData | null)?.meta?.id === sessionId;
      } catch {
        return endings.some((ending) => file.endsWith(ending));
      }
    };
    if (files.some((file) => file.endsWith('.json') && mayHoldIt(file))) return false;
    // A lease is no work of the session's: a host that died leaves one, and a delete may leave one for a live holder to read.
    return !files.includes(idSegment(sessionId))
      || fs.readdirSync(sessionDataDir(sessionId, baseDir)).every((name) => name === leaseParts(sessionId).at(-1));
  } catch {
    return false;
  }
}

function findSessionFile(sessionsDir: string, sessionId: string, logger: ILogger): SessionFile | null {
  return sessionFiles(sessionsDir, sessionId, logger)[0] ?? null;
}

/**
 * The session a loaded plan's run is named after when it names none: `savedBy`,
 * the session whose own file (or restore file) holds it, only when no other
 * session's file holds that run as well. Builds before runs named their session
 * saved a run into whichever session adopted it (a VS Code window reload
 * restored under a fresh id, a plan loaded with no id), so of several holders
 * any may be a copy, whose record would prune the worktrees the run's maker is
 * still working in. Nothing then shows whose run it is: it stays unnamed, and
 * no holder adopts it (ADR-0013). A holder naming `savedBy` confirms it.
 */
export function ownerOfSavedRun(plan: unknown, savedBy: string | undefined, baseDir?: string): string | undefined {
  return ownerOnLoad(plan, savedBy, getSessionsDir(baseDir));
}

/**
 * `ownFile` is the file the plan was just read from, skipped unread. Only that
 * file: one merely named like `savedBy`'s may be another session's whose id
 * shares its first characters, so the rest are told apart by the id they hold.
 */
function ownerOnLoad(plan: unknown, savedBy: string | undefined, sessionsDir: string, ownFile?: string): string | undefined {
  const run = runOf(plan);
  if (!savedBy || !run || run.session !== undefined || typeof run.id !== 'string') return savedBy;
  if (!fs.existsSync(sessionsDir)) return savedBy;
  for (const file of fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json') && f !== ownFile)) {
    let other: { meta?: { id?: unknown }; plan?: unknown };
    try {
      other = JSON.parse(fs.readFileSync(path.join(sessionsDir, file), 'utf-8')) as typeof other;
    } catch { continue; } // An unreadable file holds no run anyone could adopt.
    if (other?.meta?.id === savedBy) continue;
    const held = runOf(other?.plan);
    if (held?.id === run.id && held.session !== savedBy) return undefined;
  }
  return savedBy;
}

function runOf(plan: unknown): { id?: unknown; session?: unknown } | undefined {
  const run = (plan as { isolation?: { run?: unknown } } | null | undefined)?.isolation?.run;
  return run && typeof run === 'object' ? run as { id?: unknown; session?: unknown } : undefined;
}

/**
 * A verdict its attempt reached before the host died settles the task, from
 * the session's task logs; only the rest were interrupted (ADR-0081). Every
 * load of a plan a session saved does this, its restore snapshot's too, so no
 * copy of the plan undoes what another settled.
 */
export function settleFromTaskLogs(plan: LegacyPlanState, logs: TaskLogLocation): void {
  settleReachedVerdicts(plan, (taskId) => {
    const attempt = listTaskLogAttempts(logs, taskId).at(-1);
    return attempt === undefined ? undefined : { attempt, events: readTaskLog(logs, taskId, attempt) };
  });
}

/** `keepUnsealedCopy` of the file as it is now; null where it cannot be read or kept. */
function keptAside(file: string, logger: ILogger): string | null {
  try {
    const kept = keepUnsealedCopy(file, fs.readFileSync(file, 'utf-8'));
    if (kept === null) logger.warn('sessionStore', `could not keep a copy of ${file} before it is rewritten`);
    return kept;
  } catch (err: unknown) {
    logger.warn('sessionStore', `could not keep a copy of ${file} before it is rewritten`, err);
    return null;
  }
}

/** Sessions already said to be unsealed: a sweep reads every session, every time, and a file it never saves stays unsealed. */
const warnedUnsealed = new Set<string>();

/**
 * What every load does to a saved session before anyone reads it. A file this
 * machine did not write is read for its tasks only (see `distrustPlan`).
 */
function settledOnLoad(session: SessionData, researchLog: string, logs: TaskLogLocation, logger: ILogger, savedBy: string | undefined, unsealedFile: string | null): { meta: SessionMeta; plan: LegacyPlanState } {
  const plan = session.plan as LegacyPlanState;
  if (unsealedFile !== null) {
    // Before a save rewrites it: the conversation dropped here may be the user's own, from before files were sealed.
    const keptIn = holdsConversation(plan) ? keptAside(unsealedFile, logger) : null;
    distrustPlan(plan, (what) => {
      if (warnedUnsealed.has(session.meta.id)) return;
      warnedUnsealed.add(session.meta.id);
      logger.warn('sessionStore', `session ${session.meta.id} was not saved by Ordewell on this machine; ${what}${keptIn ? `; the file as it was is kept as ${keptIn}` : ''}`);
    }, keptIn ?? undefined);
  }
  restoreResearchLog(plan, session.meta.id, researchLog, logger);
  settleFromTaskLogs(plan, logs);
  failInterruptedTasks(plan.tasks, new Date().toISOString());
  migratePlanStateIsolation(plan, savedBy);
  settleOwedRepairs(plan);
  releaseMadeManual(plan.tasks);
  migrateLoadedTasks(plan.tasks);
  dropInvalidPlannerSession(plan);
  dropRetiredPlanFields(plan);
  return { meta: session.meta, plan };
}

/** A child is read only through its root, and only when asked for (ADR-0055 D17). */
export function loadChildSession(place: ChildSessionPlace, logger: ILogger = defaultLogger): { meta: SessionMeta; plan: LegacyPlanState } | null {
  let parsed: unknown;
  let sealed: boolean;
  try {
    const text = fs.readFileSync(childSessionPath(place), 'utf-8');
    parsed = withoutSeal(JSON.parse(text) as object);
    sealed = savedOnThisMachine(childSessionPath(place), text);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') logger.warn('sessionStore', `failed to read child session ${place.sessionId}`, err);
    return null;
  }
  const session = parsed as SessionData;
  return isSessionMeta(session?.meta) ? settledOnLoad(session, researchLogPath(place.sessionId, place.baseDir, place.rootSessionId), place, logger, session.meta.id, sealed ? null : childSessionPath(place)) : null;
}

export function loadSession(sessionId: string, baseDir?: string, logger: ILogger = defaultLogger): { meta: SessionMeta; plan: LegacyPlanState } | null {
  return loaded(sessionId, baseDir, logger, true);
}

/**
 * A session loaded for a reader that neither adopts nor saves it, as a sweep
 * over every saved session does. A run saved before runs named their session
 * stays unnamed: whose it is matters only to a session adopting it, and
 * {@link ownerOfSavedRun} reads every session file to say, which a sweep would
 * pay once per session, on every sweep, while those files stay unsaved (ADR-0013).
 */
export function readSession(sessionId: string, baseDir?: string, logger: ILogger = defaultLogger): { meta: SessionMeta; plan: LegacyPlanState } | null {
  return loaded(sessionId, baseDir, logger, false);
}

function loaded(sessionId: string, baseDir: string | undefined, logger: ILogger, naming: boolean): { meta: SessionMeta; plan: LegacyPlanState } | null {
  const sessionsDir = getSessionsDir(baseDir);
  if (!fs.existsSync(sessionsDir)) return null;
  try {
    const found = findSessionFile(sessionsDir, sessionId, logger);
    if (found) {
      if (hasScalarRunner(found.session)) {
        logger.warn('sessionStore', `session file ${found.file}: ${REJECTION_MESSAGE}`);
        return null;
      }
      const savedBy = naming ? ownerOnLoad(found.session.plan, sessionId, sessionsDir, found.file) : undefined;
      const settled = settledOnLoad(found.session, researchLogPath(sessionId, baseDir), { baseDir: baseDir ?? process.cwd(), sessionId }, logger, savedBy, found.sealed ? null : path.join(sessionsDir, found.file));
      return { ...settled, meta: withTrimmedAt(settled.meta, baseDir) };
    }
  } catch (err: unknown) {
    logger.warn('sessionStore', `failed to list sessions directory while searching for ${sessionId}`, err);
  }
  return null;
}

export function loadSessionPlanState(sessionId: string, baseDir?: string, logger: ILogger = defaultLogger): { meta: SessionMeta; plan: PlanState } | null {
  const result = loadSession(sessionId, baseDir, logger);
  if (!result) return null;
  return { meta: result.meta, plan: migratePlanState(result.plan) };
}

export function getLatestSession(baseDir?: string, logger: ILogger = defaultLogger): { meta: SessionMeta; plan: LegacyPlanState } | null {
  const sessions = listSessions(baseDir, logger);
  if (sessions.length === 0) return null;
  return loadSession(sessions[0].id, baseDir, logger);
}

/** A record that tells the session's holder of this delete stays for it to read, and to remove (ADR-0049 L9). */
function removeSessionData(sessionId: string, baseDir?: string): void {
  if (!hasOwnDataDir(sessionId, baseDir)) return;
  const dir = sessionDataDir(sessionId, baseDir);
  releaseTaskLogs(dir);
  const lease = leaseFile(sessionId, baseDir);
  if (!readLeaseRecord(lease)?.deleted) {
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  }
  for (const name of fs.readdirSync(dir)) {
    if (name !== path.basename(lease)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
}

export function deleteSession(sessionId: string, baseDir?: string, logger: ILogger = defaultLogger): boolean {
  const sessionsDir = getSessionsDir(baseDir);
  if (!fs.existsSync(sessionsDir)) return false;
  try {
    removeSessionData(sessionId, baseDir);
  } catch (err: unknown) {
    logger.warn('sessionStore', `failed to remove the task logs of ${sessionId}`, err);
  }
  try {
    const found = sessionFiles(sessionsDir, sessionId, logger);
    for (const { file } of found) fs.unlinkSync(path.join(sessionsDir, file));
    if (found.length > 0) return true;
  } catch (err: unknown) {
    logger.warn('sessionStore', `failed to list sessions directory for deletion of ${sessionId}`, err);
  }
  return false;
}
