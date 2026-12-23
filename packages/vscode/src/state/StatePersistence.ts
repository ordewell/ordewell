import { LegacyPlanState, Session, SessionHeldError, describeHeld, flattenTasks, saveState, loadState, saveSession, loadSession, savedSessionGone, isUserMessage, type Task } from '@ordewell/core';
import type { ChatViewProvider } from '../providers/ChatViewProvider';
import { workspaceFolderRoot } from '../adapters/workspaceFolder';

export interface PersistenceDeps {
  session: Session;
  chatProvider: ChatViewProvider;
  getCurrentPlan: () => LegacyPlanState;
  setCurrentPlan: (plan: LegacyPlanState) => void;
  getCurrentGoal: () => string;
  setCurrentGoal: (goal: string) => void;
  /** Give a saved plan with no runner list of its own the default, before the session adopts it (ADR-0086). */
  seedRunners: (plan: LegacyPlanState, sessionId: string | undefined) => void;
  workspaceRoot: () => string;
  log: (msg: string) => void;
  /** Said to the user, not only to the output channel. */
  warn: (msg: string) => void;
}

/** Null once the session is written; otherwise why nothing was, for a caller that tells the user. */
export function saveCurrentSession(deps: PersistenceDeps): string | null {
  const plan = deps.getCurrentPlan();
  if (plan.tasks.length === 0) return 'it has no tasks yet.';
  const goal = deps.getCurrentGoal() || plan.tasks[0]?.title || '(untitled)';
  // The Session's own saves check the lease; this one writes the file directly (ADR-0049).
  const held = deps.session.heldElsewhere();
  if (held) {
    deps.log(`Session not saved: ${describeHeld(held)}`);
    return describeHeld(held);
  }
  try {
    const meta = saveSession(plan, goal, deps.workspaceRoot(), deps.session.sessionId);
    deps.log(`Session saved: ${meta.id}: "${goal}" (${meta.taskCount} tasks)`);
    return null;
  } catch (err) {
    deps.log(`Session save error: ${err}`);
    return err instanceof Error ? err.message : String(err);
  }
}

/** Whether `saved` is stopped on the attempt `was` has: a script keeps no ledger, only the number saved with its claim. */
function stoppedSameAttempt(saved: Task, was: Task): boolean {
  if (saved.type === 'script') return saved.scriptAttempt === was.scriptAttempt;
  const last = saved.attemptUsage?.at(-1);
  return last?.outcome === 'stopped' && last.attempt === was.attemptUsage?.at(-1)?.attempt;
}

/**
 * Closing the window stops its run, and the session saves that stop after the
 * restore snapshot was written. A task the snapshot caught running, and the
 * session holds only as stopped on that attempt, was cut by the close: it
 * reads as after a crash, so Resume run continues it, lands work that had
 * passed without running it again, and never runs a script or an ops task
 * again by itself (ADR-0081).
 */
function undoStopOfClose(saved: LegacyPlanState, snapshot: LegacyPlanState): void {
  const atClose = new Map(flattenTasks(snapshot.tasks).map((task) => [task.id, task]));
  for (const task of flattenTasks(saved.tasks)) {
    const was = atClose.get(task.id);
    if (task.status !== 'pending' || !was || !stoppedSameAttempt(task, was)) continue;
    // What `loadState` makes of a task caught running: interrupted, or settled by the verdict its log holds.
    if (was.status !== 'failed' && was.status !== 'completed' && was.awaitingReason !== 'landing-failed') continue;
    task.status = was.status;
    task.verdict = was.verdict;
    task.awaitingReason = was.awaitingReason;
  }
}

export function restoreState(deps: PersistenceDeps): void {
  // A window with no folder has no project to resume, and is not told so
  // until it asks for one (task #47).
  if (workspaceFolderRoot() === undefined) {
    deps.log('No folder open: no session to restore.');
    return;
  }
  deps.log('Attempting to restore state...');
  // Keyed by workspace root, never process.cwd(): the extension host's cwd is
  // shared across windows, so an unkeyed state file leaks one workspace's
  // plan into another on restore.
  const restored = loadState(deps.workspaceRoot());
  // Task settlements save the session before the restore snapshot is next
  // written. After a crash, reopening that older snapshot under the same id
  // would overwrite completed work on the next save.
  const latest = restored?.sessionId ? loadSession(restored.sessionId, deps.workspaceRoot()) : null;
  // Deleted from another surface while no window was open: restoring its snapshot would save it back.
  if (restored?.sessionId && restored.sessionSaved && !latest && savedSessionGone(restored.sessionId, deps.workspaceRoot())) {
    deps.log(`Session ${restored.sessionId} was deleted since this window last had it open: not restored.`);
    return;
  }
  const saved = latest && restored && Date.parse(latest.meta.updatedAt) >= Date.parse(restored.plan.lastUpdated)
    ? latest.plan
    : restored?.plan;
  if (restored && saved && saved !== restored.plan) undoStopOfClose(saved, restored.plan);
  const hasDialogue = (saved?.conversationHistory?.length ?? 0) > 0;
  // A planning conversation that hasn't produced tasks yet is still a session
  // worth restoring — otherwise a window reload mid-dialogue loses the chat.
  if (saved && (saved.tasks.length > 0 || hasDialogue)) {
    deps.log(`Restoring saved plan with ${saved.tasks.length} tasks, status: ${saved.status}`);
    const shownBefore = { plan: deps.getCurrentPlan(), goal: deps.getCurrentGoal() };
    deps.setCurrentPlan(saved);

    // The goal is not persisted on the plan; recover it from the dialogue so
    // later turns (session labels, goal display) don't run with an empty goal.
    if (!deps.getCurrentGoal()) {
      const firstUserMessage = saved.conversationHistory?.find(isUserMessage)?.content;
      if (firstUserMessage) deps.setCurrentGoal(firstUserMessage);
    }

    // The plan's own status stays as saved: an older plan's approval is read
    // from it once, as the Session adopts it.
    // Adopt the plan into the Session so its tasks are executable and the
    // conversation can resume when the user sends a message. The saved id keeps
    // later persists in the session file the run was already writing; without
    // it (an older state file) the Session's fresh id would fork a new one, so
    // the restore itself never persists.
    try {
      deps.seedRunners(saved, restored?.sessionId);
      deps.session.loadPlan(saved, deps.getCurrentGoal(), deps.workspaceRoot(), { sessionId: restored?.sessionId, persist: false });
    } catch (err) {
      // Another host is running it (ADR-0049): this window shows nothing it
      // could neither run nor save, and says who has it.
      if (err instanceof SessionHeldError) {
        deps.setCurrentPlan(shownBefore.plan);
        deps.setCurrentGoal(shownBefore.goal);
        deps.log(`Restored session not opened: ${err.message}`);
        deps.warn(err.message);
        return;
      }
      deps.log(`Restored plan could not be loaded into the session: ${err}`);
    }
    deps.chatProvider.conversation.reload(saved);
    if (saved.tasks.length > 0) {
      deps.chatProvider.setState('planDraft');
      deps.chatProvider.showPlan(saved, 'draft');
    }
    deps.log(`Restored plan with ${saved.tasks.length} tasks, not running (saved as ${saved.status})`);
  } else {
    deps.log('No saved state found');
  }
}

export function persistState(deps: PersistenceDeps): void {
  const plan = deps.getCurrentPlan();
  if (plan.tasks.length === 0 && !(plan.conversationHistory && plan.conversationHistory.length > 0)) return;
  plan.lastUpdated = new Date().toISOString();
  saveState(plan, deps.workspaceRoot(), deps.session.sessionId);
}
