import * as fs from 'fs';
import * as path from 'path';
import type { TaskLogEvent } from '../models/TaskLog';
import { ensureStateDirIgnored } from './fsHelpers';
import { idSegment, sessionDataDir } from './sessionStore';

/*
 * A structured task's log on disk (ADR-0018, P1):
 * `.ordewell/sessions/<session>/tasks/<task>/<attempt>.jsonl`, one
 * append-only file per attempt, one event per line. Earlier attempts are
 * kept; the whole tree goes with its session (`deleteSession`). A script
 * task's attempt keeps its output beside its log, in `<attempt>.output.txt`:
 * all of it up to 2 MB, past that its first and last 1 MB. The log holds
 * only the ends of a long one, far shorter. A
 * read-only attempt keeps the patch it saved there too, in `<attempt>.patch`
 * (ADR-0050).
 */

/**
 * Which session's logs, under which state root. A child's says which root it
 * sits under: a session id alone finds a root's (ADR-0055 D11).
 */
export interface TaskLogLocation {
  baseDir: string;
  sessionId: string;
  rootSessionId?: string;
}

/** One attempt's file, open for appending. */
export interface TaskLogFile {
  readonly attempt: number;
  /** On disk as this returns: a host that dies after it loses nothing of them. */
  append(events: readonly TaskLogEvent[]): void;
  /**
   * The attempt is over: nothing is held open for it from here on. A later
   * append, a verdict that settles once the runner is gone, still reaches the
   * file. Absent from a log that holds nothing open.
   */
  close?(): void;
}

const EXTENSION = '.jsonl';

interface OpenLog { readonly fd: number; readonly dev: bigint; readonly ino: bigint }

/**
 * How many logs are held open at once, over every session of the process.
 * Past it an append opens and closes a file, as one with nothing held would:
 * slower, never short of descriptors for the runners' pipes and for git.
 */
const MAX_OPEN_LOGS = 256;

/** The logs held open between appends, by path, the one written to longest ago first. */
const openLogs = new Map<string, OpenLog>();

function closeLog(file: string): void {
  const log = openLogs.get(file);
  if (!log) return;
  openLogs.delete(file);
  try {
    fs.closeSync(log.fd);
  } catch {
    // Every line was written before this: a close that fails is no failed append.
  }
}

/** Whether the file at `file` is still the one held open: a write to one moved or deleted since succeeds, and nobody reads it. */
function stillThere(file: string, log: OpenLog): boolean {
  try {
    const now = fs.statSync(file, { bigint: true });
    // Node's two stats may name one Windows volume differently, so there the file's own number decides, as in `openConfined`.
    return now.ino === log.ino && (process.platform === 'win32' || now.dev === log.dev);
  } catch {
    return false;
  }
}

/** The descriptor to append to `file` with, kept from its last append where that still leads there. */
function openLog(file: string): number {
  const held = openLogs.get(file);
  if (held && stillThere(file, held)) {
    openLogs.delete(file);
    openLogs.set(file, held);
    return held.fd;
  }
  closeLog(file);
  const fd = fs.openSync(file, 'a');
  try {
    const { dev, ino } = fs.fstatSync(fd, { bigint: true });
    openLogs.set(file, { fd, dev, ino });
  } catch (err: unknown) {
    fs.closeSync(fd);
    throw err;
  }
  if (openLogs.size > MAX_OPEN_LOGS) {
    const [oldest] = openLogs.keys();
    closeLog(oldest);
  }
  return fd;
}

/**
 * Let go of every log held open under `dir`, before it is removed: Windows
 * keeps a folder while a file in it is open. An append after it opens its
 * file again, or fails where the folder is gone.
 */
export function releaseTaskLogs(dir: string): void {
  const under = path.join(dir, path.sep);
  for (const file of [...openLogs.keys()]) if (file.startsWith(under)) closeLog(file);
}

function taskDir({ baseDir, sessionId, rootSessionId }: TaskLogLocation, taskId: string): string {
  return path.join(sessionDataDir(sessionId, baseDir, rootSessionId), 'tasks', idSegment(taskId));
}

/** The attempts a task has a log for, oldest first. */
export function listTaskLogAttempts(location: TaskLogLocation, taskId: string): number[] {
  let names: string[];
  try {
    names = fs.readdirSync(taskDir(location, taskId));
  } catch {
    return [];
  }
  return names
    .map((name) => (/^([1-9]\d*)\.jsonl$/.exec(name)?.[1]))
    .filter((n): n is string => n !== undefined)
    .map(Number)
    .sort((a, b) => a - b);
}

/**
 * Start an attempt's file, under the attempt's own number so its log and its
 * usage ledger name the same attempt. Without one, or when that file already
 * exists, it takes the next number after what is on disk: nothing saved is
 * ever overwritten.
 */
export function openTaskLog(location: TaskLogLocation, taskId: string, attempt?: number): TaskLogFile {
  ensureStateDirIgnored(location.baseDir);
  const dir = taskDir(location, taskId);
  fs.mkdirSync(dir, { recursive: true });
  const next = (listTaskLogAttempts(location, taskId).pop() ?? 0) + 1;
  let number = attempt !== undefined && Number.isInteger(attempt) && attempt >= 1 ? attempt : next;
  for (;;) {
    const file = path.join(dir, `${number}${EXTENSION}`);
    try {
      // `wx`: a second surface opening the same task's next attempt at the
      // same moment takes the number after, never the same file.
      fs.writeFileSync(file, '', { flag: 'wx' });
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') { number = Math.max(number + 1, next); continue; }
      throw err;
    }
    let over = false;
    return {
      attempt: number,
      append(events) {
        if (events.length === 0) return;
        const lines = events.map((e) => `${JSON.stringify(e)}\n`).join('');
        try {
          fs.appendFileSync(over ? file : openLog(file), lines);
        } catch (err: unknown) {
          closeLog(file);
          throw err;
        }
      },
      close() {
        over = true;
        closeLog(file);
      },
    };
  }
}

/**
 * Where a script task attempt's output goes, with its directory ready: all of
 * it up to 2 MB, past that its first and last 1 MB (`ScriptRunner`).
 * The caller writes the file; it is named for the attempt's number so it sits
 * beside the log, and is no attempt of its own.
 */
export function prepareTaskOutputFile(location: TaskLogLocation, taskId: string, attempt: number): string {
  ensureStateDirIgnored(location.baseDir);
  const dir = taskDir(location, taskId);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${attempt}.output.txt`);
}

/** Where a read-only attempt's saved patch is kept, beside its log (ADR-0050). */
export function taskPatchFile(location: TaskLogLocation, taskId: string, attempt: number): string {
  return path.join(taskDir(location, taskId), `${attempt}.patch`);
}

/**
 * Keep a read-only attempt's patch beside its log, in place of one it saved
 * before (ADR-0050). Written whole under another name first, so a reader
 * never finds half a patch. Returns where it is.
 */
export function saveTaskPatch(location: TaskLogLocation, taskId: string, attempt: number, patch: Buffer): string {
  ensureStateDirIgnored(location.baseDir);
  const file = taskPatchFile(location, taskId, attempt);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const partial = `${file}.${process.pid}-${Date.now()}.partial`;
  fs.writeFileSync(partial, patch, { flag: 'wx' });
  fs.renameSync(partial, file);
  return file;
}

/** A saved patch, or undefined when that attempt kept none. */
export function readTaskPatch(location: TaskLogLocation, taskId: string, attempt: number): Buffer | undefined {
  if (!Number.isInteger(attempt) || attempt < 1) return undefined;
  try {
    return fs.readFileSync(taskPatchFile(location, taskId, attempt));
  } catch {
    return undefined;
  }
}

/** How long one attempt's log is, in bytes, 0 when it has none. A log only grows, so one as long as before holds what it held. */
export function taskLogSize(location: TaskLogLocation, taskId: string, attempt: number): number {
  try {
    return fs.statSync(path.join(taskDir(location, taskId), `${attempt}${EXTENSION}`)).size;
  } catch {
    return 0;
  }
}

function isEvent(value: unknown): value is TaskLogEvent {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}

/**
 * One attempt's events, in order; empty when it has no log. A line that does
 * not parse is skipped — the last one, most likely, cut off by a crash
 * mid-write — so what was saved before it still reads.
 */
export function readTaskLog(location: TaskLogLocation, taskId: string, attempt: number): TaskLogEvent[] {
  if (!Number.isInteger(attempt) || attempt < 1) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(taskDir(location, taskId), `${attempt}${EXTENSION}`), 'utf-8');
  } catch {
    return [];
  }
  const events: TaskLogEvent[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isEvent(parsed)) events.push(parsed);
    } catch {
      // Skipped, as documented above.
    }
  }
  return events;
}
