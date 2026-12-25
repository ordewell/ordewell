import * as path from 'path';
import { isRunnerApproval, type ApprovalRequest } from '../interfaces/IApproval';
import type { IRunner, IRunnerSession, StructuredEvent } from '../interfaces/IRunner';
import { runnerToolSubject } from '../conversation/taskLog';
import type { PendingApprovals } from './PendingApprovals';
import { classifyRunnerRequest, realpathOnDisk, type RunnerRequestVerdict } from './runnerRequestShapes';

type PermissionRequest = Extract<StructuredEvent, { type: 'permission_request' }>;

function runnerRequest(taskId: string, event: PermissionRequest): ApprovalRequest {
  return {
    kind: 'runner_tool',
    subject: runnerToolSubject(event.name, event.detail),
    scope: event.name,
    detail: event.detail,
    taskId,
    allowForTask: (event.suggestions?.length ?? 0) > 0,
  };
}

/** All a runner's request asks for: its subject, or the whole call where the subject names a command of several lines by its first. */
export function requestWords({ subject, scope, detail }: ApprovalRequest): string {
  return detail && / … \+\d+ lines?\)?$/.test(subject) ? `${scope} ${detail}` : subject;
}

/**
 * How long a request waits at Act before it is denied (ADR-0029's narrow
 * allow): the supervisor may be down, usage-limited or cooling down, and a
 * request nobody answers would hold its task, and its slot, for good. Fixed,
 * not a setting: a person is not who it waits for.
 */
export const ACT_DECISION_MS = 10 * 60_000;

/** How long of that a checkpoint is its planner's alone: past it a person may answer too, whatever keeps the planner from it (ADR-0053). */
export const PLANNER_DECISION_MS = ACT_DECISION_MS / 2;

/** The note a request denied for want of an answer at Act carries to its runner. */
export const NO_DECISION_NOTE = 'no decision in time, retry in a simpler form';

export interface RunnerApprovalsPolicy {
  /** The user delegated this run to an Act supervisor: its requests are decided without a person. */
  actsForUser(): boolean;
  /** The task's own worktree in the open run; null where it has none (a folder that is no repository, an ops task in the checkout). */
  worktreeOf(taskId: string): string | null;
}

const NEVER_ACTS: RunnerApprovalsPolicy = { actsForUser: () => false, worktreeOf: () => null };

/** What a waiting request asked, as the classifier reads it. */
interface Asked {
  taskId: string;
  tool: string;
  /** The shell text, when the request carried one. */
  command: string | undefined;
  /** Where the runner said the command runs; null when it did not say. */
  cwd: string | null;
  deadline: ReturnType<typeof setTimeout> | null;
}

/**
 * Carries a structured task's tool requests to the session's one approval
 * seam (ADR-0018, A1), so a runner's request is answered through
 * `resolveApproval` like any other — by a person on any surface, or by the
 * supervisor (#28), with nothing here assuming which.
 *
 * Like the task log, it sits around the runner rather than inside the
 * orchestrator: every way an attempt ends reaches the runner as a `stop`, and
 * that is where a task's open requests are denied, before the session goes,
 * so nothing is left waiting on a process that no longer exists.
 */
export class RunnerApprovals {
  /** The open request ids of each live structured session. */
  private readonly open = new Map<string, Set<string>>();
  /** Every request still waiting, by its id. */
  private readonly asked = new Map<string, Asked>();

  constructor(private readonly approvals: PendingApprovals, private readonly policy: RunnerApprovalsPolicy = NEVER_ACTS) {}

  wrap(runner: IRunner): IRunner {
    return {
      spawn: async (opts) => {
        const session = await runner.spawn(opts);
        // Before returning, as the task log does: the first turn's events are
        // emitted on the next macrotask.
        this.watch(opts.taskId, session);
        return session;
      },
      stop: (sessionId) => {
        this.denySession(sessionId);
        return runner.stop(sessionId);
      },
      stopAll: () => {
        this.approvals.clear(isRunnerApproval);
        runner.stopAll();
      },
      get activeCount() { return runner.activeCount; },
    };
  }

  /** How many of a task's runner requests wait for an answer — what "waiting for approval" is derived from. */
  waiting(taskId: string): number {
    return this.approvals.outstanding().filter((p) => isRunnerApproval(p.request) && p.request.taskId === taskId).length;
  }

  /**
   * What the request classifier makes of a waiting request, with the task's
   * real worktree; undefined once it is no longer waiting. Only an allow here
   * lets the Act supervisor allow it (ADR-0029).
   */
  shapeOf(requestId: string): RunnerRequestVerdict | undefined {
    const asked = this.asked.get(requestId);
    if (!asked) return undefined;
    // A request with no shell text cannot be read: the classifier denies it as not a shell command.
    return classifyRunnerRequest({
      tool: asked.command === undefined ? '' : asked.tool,
      command: asked.command ?? '',
      cwd: asked.cwd,
      worktreeRoot: this.policy.worktreeOf(asked.taskId),
      // No attempt has a temp folder of its own yet, so none is named: outside a worktree nothing can be removed or written.
      tempRoots: [],
    }, realpathOnDisk);
  }

  /** The run was just delegated to Act: what already waits is held to the same deadline from now. */
  delegationChanged(): void {
    if (!this.policy.actsForUser()) return;
    for (const [id, asked] of this.asked) if (!asked.deadline) asked.deadline = this.armDeadline(id);
  }

  private armDeadline(requestId: string): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      const asked = this.asked.get(requestId);
      if (!asked) return;
      asked.deadline = null;
      // The user took the run back meanwhile: a person answers it now.
      if (!this.policy.actsForUser()) return;
      const shape = this.shapeOf(requestId);
      const hint = shape?.verdict === 'deny' ? `: ${shape.hint}` : '';
      this.approvals.resolve(requestId, { decision: 'deny', note: `${NO_DECISION_NOTE}${hint}` });
    }, ACT_DECISION_MS);
    // Never hold the process open on it.
    (timer as unknown as { unref?: () => void }).unref?.();
    return timer;
  }

  private watch(taskId: string, session: IRunnerSession): void {
    const open = new Set<string>();
    this.open.set(session.id, open);
    session.onEvent((event) => {
      // One the task's mode already answered has nothing left to ask.
      if (event.type === 'permission_request' && !event.decided) {
        open.add(event.id);
        const said = event.input?.command;
        const where = event.input?.cwd;
        this.asked.set(event.id, {
          taskId,
          tool: event.name,
          command: typeof said === 'string' ? said : undefined,
          // Not the spawn folder: a shell that keeps a `cd` may be anywhere below it.
          cwd: typeof where === 'string' && path.isAbsolute(where) ? where : null,
          deadline: this.policy.actsForUser() ? this.armDeadline(event.id) : null,
        });
        void this.approvals.decide(runnerRequest(taskId, event), {
          id: event.id,
          noTimeout: true,
          onDecision: (decision) => {
            open.delete(event.id);
            const asked = this.asked.get(event.id);
            if (asked?.deadline) clearTimeout(asked.deadline);
            this.asked.delete(event.id);
            session.answerPermission(event.id, decision);
          },
        });
      } else if (event.type === 'permission_withdrawn' && open.has(event.id)) {
        // Nothing left to answer; settling it takes it off every surface.
        this.approvals.resolve(event.id, { decision: 'deny' });
      }
    });
    session.onExit(() => {
      this.denySession(session.id);
      this.open.delete(session.id);
    });
  }

  private denySession(sessionId: string): void {
    for (const id of [...this.open.get(sessionId) ?? []]) this.approvals.resolve(id, { decision: 'deny' });
  }
}
