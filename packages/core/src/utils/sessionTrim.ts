import * as fs from 'fs';
import { promises as fsp } from 'fs';
import * as path from 'path';
import type { SessionMeta } from '../models/Session';
import { TRIM_AFTER_DAYS } from '../services/leftoverWords';
import { writeFileAtomic } from './fsHelpers';
import { opensRecordedSince } from './sessionOpened';
import { pinsRecordedSince } from './sessionPins';
import { savedWhileRunning, sessionDataDir } from './sessionStore';

/*
 * A session nobody has opened for a while keeps what reopening it needs, and
 * gives up the raw records behind it: each attempt's event log and script
 * output (`tasks/<task>/*.jsonl`, `*.output.txt`), the planner's research
 * trace, and whatever was attached, its children's too. The session file,
 * whose plan holds the conversation and every task's report, stays, and so
 * does each read-only attempt's saved patch (ADR-0050): it is work, not a log.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Kept in the data dir, not the session file: a save rewrites the whole header, and a trim is no change of the session's own. */
const MARK_FILE = 'trimmed.json';
const CHILDREN_SUBDIR = 'children';
const TASKS_SUBDIR = 'tasks';
const RESEARCH_LOG_FILE = 'research-log.json';
const ATTACHMENTS_SUBDIR = 'attachments';
const RAW_TASK_FILE = /^[1-9]\d*\.(jsonl|output\.txt)$/;

const time = (at: string | undefined): number => (at === undefined ? NaN : Date.parse(at));

/**
 * Whether a listed session is due a trim at `now`: unpinned, and neither
 * opened, saved nor created in the last `days` days. A save counts: no
 * session from before `lastOpenedAt` was recorded has one, and not every way
 * back into a session records an open. One trimmed since it was last opened
 * and last saved has nothing more to give. 0 turns cleanup off.
 */
export function trimDue(meta: SessionMeta, pinned: boolean, now: Date, days: number = TRIM_AFTER_DAYS): boolean {
  if (pinned || days <= 0) return false;
  const last = Math.max(...[meta.lastOpenedAt, meta.updatedAt, meta.createdAt].map(time).filter((at) => !Number.isNaN(at)));
  if (!Number.isFinite(last) || now.getTime() - last < days * DAY_MS) return false;
  const trimmed = time(meta.trimmedAt);
  return Number.isNaN(trimmed) || trimmed < last;
}

/** When the session's logs were last trimmed, or undefined for one never trimmed. */
export function sessionTrimmedAt(sessionId: string, baseDir?: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(sessionDataDir(sessionId, baseDir), MARK_FILE), 'utf-8'));
  } catch {
    return undefined;
  }
  const at = (parsed as { trimmedAt?: unknown } | null)?.trimmedAt;
  return typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? at : undefined;
}

/**
 * Remove a session's raw logs and record when; the bytes they held. Null,
 * removing nothing, for a session saved with a task still at work: the load
 * that settles such a task reads its verdict from the attempt's log
 * (ADR-0081). Null too while the workspace's record of opens cannot vouch for
 * the last `days` days (`opensRecordedSince`), or its list of pins cannot
 * (`pinsRecordedSince`): a session opened in them would read as unopened, and
 * a pinned one as unpinned. The caller has made sure nobody holds the session.
 */
export async function trimSession(sessionId: string, baseDir: string, now: Date, days: number = TRIM_AFTER_DAYS): Promise<{ bytes: number } | null> {
  if (days <= 0 || savedWhileRunning(sessionId, baseDir)) return null;
  const since = new Date(now.getTime() - days * DAY_MS);
  if (!opensRecordedSince(baseDir, since) || !pinsRecordedSince(baseDir, since)) return null;
  const data = sessionDataDir(sessionId, baseDir);
  const bytes = await trimDataDir(data);
  writeFileAtomic(path.join(data, MARK_FILE), `${JSON.stringify({ trimmedAt: now.toISOString() })}\n`);
  return { bytes };
}

/** One session's data dir, then each child's beneath it, at every depth (ADR-0055 D11). */
async function trimDataDir(dir: string): Promise<number> {
  let bytes = await removed(path.join(dir, RESEARCH_LOG_FILE)) + await removed(path.join(dir, ATTACHMENTS_SUBDIR));
  for (const task of await entries(path.join(dir, TASKS_SUBDIR))) {
    const taskDir = path.join(dir, TASKS_SUBDIR, task);
    for (const file of await entries(taskDir)) if (RAW_TASK_FILE.test(file)) bytes += await removed(path.join(taskDir, file));
  }
  for (const child of await entries(path.join(dir, CHILDREN_SUBDIR))) bytes += await trimDataDir(path.join(dir, CHILDREN_SUBDIR, child));
  return bytes;
}

async function entries(dir: string): Promise<string[]> {
  try {
    return await fsp.readdir(dir);
  } catch {
    return [];
  }
}

async function removed(p: string): Promise<number> {
  const bytes = await bytesUnder(p);
  await fsp.rm(p, { recursive: true, force: true });
  return bytes;
}

/** What a session's data dir holds on disk, in bytes: its logs, its children's, everything kept beside its file. */
export function sessionDataBytes(sessionId: string, baseDir?: string): Promise<number> {
  return bytesUnder(sessionDataDir(sessionId, baseDir));
}

/** The bytes under `p`, links counted as themselves: a task workspace links the real one's dependencies in. */
export async function bytesUnder(p: string): Promise<number> {
  let stat;
  try {
    stat = await fsp.lstat(p);
  } catch {
    return 0;
  }
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const entry of await entries(p)) total += await bytesUnder(path.join(p, entry));
  return total;
}
