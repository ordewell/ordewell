import type { LegacyPlanState, PlanStatus, RunnerId } from './Task';

export interface SessionMeta {
  id: string;
  goal: string;
  runners: RunnerId[];
  taskCount: number;
  status: PlanStatus;
  createdAt: string;
  /** Stamped by every save, whoever made it: when the session last changed, not when anyone looked at it. */
  updatedAt: string;
  /**
   * When the user last opened it on any surface, as the daemon's open route
   * recorded; absent for one never opened since the field existed. A listing
   * adds it: no save writes it (see `sessionOpened`).
   */
  lastOpenedAt?: string;
  /**
   * When its raw logs were removed after the configured interval unopened
   * (`sessionTrim`); absent for one never trimmed. A listing or a load adds
   * it, from the data dir: no save writes it.
   */
  trimmedAt?: string;
  /**
   * Set while its run holds landed work the user's branch lacks, by the run's
   * own record; absent otherwise. A listing adds it: no save writes it.
   */
  unmerged?: true;
  /**
   * Beside `unmerged`, how far its run came where it was cut off: "1 of 2
   * passed, interrupted". By the saved record too, so of a run at work it says
   * nothing. A listing adds it: no save writes it.
   */
  interrupted?: string;
}

export interface SessionData {
  meta: SessionMeta;
  /** The full plan state — including conversationHistory, prdMarkdown, and queuedMessages. */
  plan: LegacyPlanState;
}

/**
 * A plan's status as its session is listed. A plan the user ran keeps
 * 'approved' through its run and after it ends or merges, so one whose every
 * task is done or skipped is listed 'completed': the lists say it settled,
 * not that it started.
 */
export function listedPlanStatus(plan: Pick<LegacyPlanState, 'status' | 'tasks'>): PlanStatus {
  const settled = plan.tasks.length > 0 && plan.tasks.every((task) => task.status === 'completed' || task.status === 'skipped');
  return plan.status === 'approved' && settled ? 'completed' : plan.status;
}
