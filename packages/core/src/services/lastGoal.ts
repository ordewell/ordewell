import { promises as fsp } from 'fs';
import * as path from 'path';
import type { LastGoal } from '../daemonContract';
import type { IsolationTaskRecord, IWorktreeIsolation } from '../interfaces/IWorktreeIsolation';
import { flattenTasks, type LegacyPlanState } from '../models/Task';
import type { SessionData } from '../models/Session';
import { getSessionsDir } from '../utils/sessionDir';
import { savedOnThisMachine } from '../utils/sessionSeal';
import { hasOwnHeader, settleFromTaskLogs } from '../utils/sessionStore';
import { hasLedgeredLanding } from './LandingLedger';
import { savedRunFault } from './savedRunCheck';

/*
 * The last goal of a workspace, for a start screen. A list of every session
 * parses every file, each a whole conversation; this one is asked for on every
 * launch, so it reads the newest files only. It changes nothing: a damaged
 * file is moved aside by whoever lists the sessions, never by a glance.
 */

export interface LastGoalDeps {
  isolation: Pick<IWorktreeIsolation, 'holdsUnmergedWork'>;
  /** Whether a live host has the session's run at work: a task saved in progress is then no interruption. */
  running(sessionId: string): boolean;
  /** How much a live run waits on the user by its host's own list: an approval or a merge gate is no task's status. */
  needsYou?(sessionId: string): number;
  /** How long git may take to say whether the work is merged before the saved record answers for it. */
  gitWaitMs?: number;
  read?(file: string): Promise<string>;
}

/** What one search reads at most, in files and in bytes: a folder of planted ones must not hold the daemon up. */
const MAX_OPENED = 100;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_GOAL = 200;
const GIT_WAIT_MS = 2000;

export async function findLastGoal(workspace: string, deps: LastGoalDeps): Promise<LastGoal | null> {
  const session = await newestOwn(getSessionsDir(workspace), deps.read ?? ((file) => fsp.readFile(file, 'utf-8')));
  if (!session) return null;
  try {
    return await described(session, workspace, deps);
  } catch {
    // Sealed, but of a shape this version cannot read: the sessions list says so when it is opened there.
    return null;
  }
}

/**
 * The session this user changed last. A save stamps `updatedAt` just before it
 * writes, so no file holds a stamp later than its own time on disk: read
 * newest first, the search ends once the best stamp is at or past the next
 * file's time. The time alone would not do: a sweep of an older version, or a
 * copy, leaves an old session with a new time. A search that runs out of its
 * allowance first names none, since a newer one may be among the unread.
 */
async function newestOwn(dir: string, read: (file: string) => Promise<string>): Promise<SessionData | null> {
  const names = await fsp.readdir(dir).catch((): string[] => []);
  const files = (await Promise.all(names.filter((name) => name.endsWith('.json')).map(async (name) => {
    const file = path.join(dir, name);
    // Not followed, and never a pipe, which a read would wait on for good.
    const stat = await fsp.lstat(file).catch(() => null);
    return stat?.isFile() ? [{ file, at: stat.mtimeMs, size: stat.size }] : [];
  }))).flat().sort((a, b) => b.at - a.at);

  let newest: { session: SessionData; at: number } | null = null;
  let bytes = 0;
  for (const [i, { file, at, size }] of files.entries()) {
    if (newest && newest.at >= at) break;
    bytes += size;
    if (i >= MAX_OPENED || bytes > MAX_BYTES) return null;
    const session = await ownSession(file, read);
    const saved = session ? Date.parse(session.meta.updatedAt ?? session.meta.createdAt) : NaN;
    if (session && !Number.isNaN(saved) && (!newest || saved > newest.at)) newest = { session, at: saved };
  }
  return newest?.session ?? null;
}

/** The file as this machine saved it; null for any other, a cloned repository's own included (see `sessionSeal`). */
async function ownSession(file: string, read: (file: string) => Promise<string>): Promise<SessionData | null> {
  try {
    const text = await read(file);
    if (!savedOnThisMachine(file, text)) return null;
    const parsed: unknown = JSON.parse(text);
    return hasOwnHeader(parsed) && Array.isArray(parsed.plan?.tasks) ? parsed : null;
  } catch {
    return null;
  }
}

async function described({ meta, plan }: SessionData, workspace: string, deps: LastGoalDeps): Promise<LastGoal> {
  const running = deps.running(meta.id);
  // As opening it would: an attempt that reached its verdict before its host went is no interruption.
  if (!running) settleFromTaskLogs(plan, { baseDir: workspace, sessionId: meta.id });
  const tasks = flattenTasks(plan.tasks);
  const count = (...statuses: string[]): number => tasks.filter((task) => statuses.includes(task.status)).length;
  const completed = tasks.filter((task) => task.status === 'completed');
  const [failed, skipped] = [count('failed'), count('skipped')];
  const waiting = Math.max(count('awaiting_user'), running ? deps.needsYou?.(meta.id) ?? 0 : 0);
  const merge = running ? undefined : await mergeOf(plan, meta.id, workspace, deps);
  return {
    sessionId: meta.id,
    goal: oneLine(String(meta.goal ?? '')),
    done: completed.length,
    total: tasks.length,
    ...(tasks.some((task) => task.attempted) ? { ran: true as const } : {}),
    ...(completed.every((task) => task.verdict?.outcome === 'pass') ? { passed: true as const } : {}),
    ...(failed ? { failed } : {}),
    ...(waiting ? { waiting } : {}),
    ...(skipped ? { skipped } : {}),
    ...(running ? { run: 'running' as const } : count('in_progress') ? { run: 'interrupted' as const } : {}),
    ...(merge ? { merge } : {}),
  };
}

/** Where the last run's work stands beside the user's branch; undefined where there is none to speak of. */
async function mergeOf(plan: LegacyPlanState, sessionId: string, workspace: string, deps: LastGoalDeps): Promise<LastGoal['merge']> {
  const run = plan.isolation?.run;
  if (!run) return plan.mergedRun ? 'merged' : undefined;
  // Another session's run, or a record that leads out of this workspace: no git is asked where it points.
  if (run.session !== sessionId || run.stateRoot !== undefined || savedRunFault(run, { workspaceRoot: workspace })) return undefined;
  const holds = await inTime(deps.isolation.holdsUnmergedWork(run), deps.gitWaitMs ?? GIT_WAIT_MS);
  // Without git's word the record can say that work waits, never that none does.
  if (holds === undefined) return Object.values(run.tasks).some((record) => !record.inHead && changed(record)) ? 'unmerged' : undefined;
  if (holds) return 'unmerged';
  return hasLedgeredLanding(run) || Object.values(run.tasks).some((record) => record.status === 'merged' && changed(record)) ? 'merged' : undefined;
}

const changed = (record: IsolationTaskRecord): boolean => Object.values(record.repos).some((repo) => repo.changed === true);

/** `answer`, or undefined once `ms` have passed or it fails. */
async function inTime<T>(answer: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); });
  try {
    return await Promise.race([answer.catch(() => undefined), late]);
  } finally {
    clearTimeout(timer);
  }
}

function oneLine(goal: string): string {
  // The start only, so a goal pasted by the page costs no more than a short one.
  // eslint-disable-next-line no-control-regex
  const flat = [...goal.slice(0, MAX_GOAL * 8).replace(/[\s\u0085]+/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f\u061c\ufeff\u200b-\u200f\u2028-\u202e\u2060-\u2069]/g, '').trim()];
  return flat.length > MAX_GOAL ? `${flat.slice(0, MAX_GOAL - 1).join('')}…` : flat.join('');
}

