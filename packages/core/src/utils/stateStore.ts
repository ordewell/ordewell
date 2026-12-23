import * as fs from 'fs';
import * as path from 'path';
import { dropInvalidPlannerSession, dropRetiredPlanFields, failInterruptedTasks, LegacyPlanState, migrateLoadedTasks, releaseMadeManual, settleOwedRepairs } from '../models/Task';
import { defaultLogger, type ILogger } from '../interfaces/ILogger';
import { getStateDir, ensureDir, writeFileAtomic } from './fsHelpers';
import { migratePlanStateIsolation } from '../services/isolationRecord';
import { hasSavedSession, ownerOfSavedRun, settleFromTaskLogs } from './sessionStore';
import { distrustPlan, savedOnThisMachine, sealJson, withoutSeal } from './sessionSeal';

const STATE_FILE = 'state.json';

function getStatePath(baseDir: string): string {
  return path.join(getStateDir(baseDir), STATE_FILE);
}

/**
 * The restore state a surface reopens on start. The session id sits beside the
 * plan, not on it, so it never travels into a session file's `plan`; without
 * it a restore would persist under a freshly minted id and fork the session.
 */
export interface SavedState {
  plan: LegacyPlanState;
  /** Absent in a state file written before the id was kept. */
  sessionId?: string;
  /** The session had a file of its own when this was written, so one that has none now was deleted. Absent when it had none, or from a version that did not note it. */
  sessionSaved?: true;
}

const SESSION_ID_KEY = 'sessionId';
const SESSION_SAVED_KEY = 'sessionSaved';

/** A folder that cannot be read says nothing, and must not cost the snapshot. */
function isSaved(sessionId: string, baseDir: string): boolean {
  try {
    return hasSavedSession(sessionId, baseDir);
  } catch {
    return false;
  }
}

export function saveState(plan: LegacyPlanState, baseDir?: string, sessionId?: string): void {
  const dir = baseDir ?? process.cwd();
  const statePath = getStatePath(dir);
  ensureDir(path.dirname(statePath));
  plan.lastUpdated = new Date().toISOString();
  const file = sessionId ? { ...plan, [SESSION_ID_KEY]: sessionId, ...(isSaved(sessionId, dir) ? { [SESSION_SAVED_KEY]: true } : {}) } : plan;
  dropRetiredPlanFields(file);
  writeFileAtomic(statePath, sealJson(JSON.stringify(file, null, 2)));
}

export function loadState(baseDir?: string, logger: ILogger = defaultLogger): SavedState | null {
  const dir = baseDir ?? process.cwd();
  const statePath = getStatePath(dir);
  if (!fs.existsSync(statePath)) return null;
  try {
    const raw = fs.readFileSync(statePath, 'utf-8');
    const parsed = withoutSeal(JSON.parse(raw) as Record<string, unknown>);
    if (!Array.isArray(parsed.runners)) {
      logger.warn('stateStore', `rejecting state from ${statePath}: old format (scalar "runner" instead of "runners" array). Please re-plan.`);
      return null;
    }
    const sessionId: unknown = parsed[SESSION_ID_KEY];
    const sessionSaved = parsed[SESSION_SAVED_KEY] === true;
    delete parsed[SESSION_ID_KEY];
    delete parsed[SESSION_SAVED_KEY];
    const plan = parsed as unknown as LegacyPlanState;
    // As a session's own file: one this machine did not write is read for its tasks only.
    if (!savedOnThisMachine(statePath, raw)) distrustPlan(plan, (what) => logger.warn('stateStore', `restore state in ${statePath} was not saved by Ordewell on this machine; ${what}`));
    const savedBy = typeof sessionId === 'string' && sessionId ? sessionId : undefined;
    // Settled as a load of its session settles it: a snapshot written after a
    // verdict reached the log, but before the task did, must not fail it.
    if (savedBy) settleFromTaskLogs(plan, { baseDir: dir, sessionId: savedBy });
    failInterruptedTasks(plan.tasks, new Date().toISOString());
    // The restore file is the plan of the session it names, written by that session,
    // which may still have saved a copy of another's run into its own file.
    migratePlanStateIsolation(plan, ownerOfSavedRun(plan, savedBy, dir));
    settleOwedRepairs(plan);
    releaseMadeManual(plan.tasks);
    migrateLoadedTasks(plan.tasks);
    dropInvalidPlannerSession(plan);
    dropRetiredPlanFields(plan);
    return savedBy ? { plan, sessionId: savedBy, ...(sessionSaved ? { sessionSaved } : {}) } : { plan };
  } catch (err: unknown) {
    logger.warn('stateStore', `failed to load state from ${statePath}; falling back to empty state`, err);
    return null;
  }
}

export function clearState(baseDir?: string): void {
  const dir = baseDir ?? process.cwd();
  const statePath = getStatePath(dir);
  if (fs.existsSync(statePath)) fs.unlinkSync(statePath);
}

export function stateExists(baseDir?: string): boolean {
  const dir = baseDir ?? process.cwd();
  return fs.existsSync(getStatePath(dir));
}
