import { vi } from 'vitest';
import type { IRunner } from '../../interfaces/IRunner';
import type { UsageRecord } from '../../models/Usage';
import type { Task } from '../../models/Task';
import { FakeRunnerSession } from '../../testing';
import type { Session } from '../createSession';
import { childTask, delegated } from './delegatedTaskKit';
import type { PlannerTurn as Turn } from './sessionTestKit';

/** The person's limit in these tests. */
export const LIMIT = 2_000_000;

/** A delegated task as a planner now writes one: no token budget. It lands nothing, so a done report needs no file. */
export const shared = (id: string, order: number, over: Partial<Task> = {}) => delegated({ id, order, budget: undefined, readOnly: true, protectedPaths: undefined, ...over });
export const reading = (id: string, order: number, dependencies: string[] = []) => ({ ...childTask(id, order, dependencies), readOnly: true });

/** A step that spends so much in one total and then passes, or works on. */
export const passes = (tokens: number): SpendingStep => ({ record: { inputTokens: tokens, aggregate: true }, passes: true });
export const spends = (tokens: number): SpendingStep => ({ record: { inputTokens: tokens } });

export const limitQuestions = (session: Session) => session.escalations().filter(({ atLimit }) => atLimit);

export const REPORT: Turn = async (tools) => {
  await tools.taskComplete!({ status: 'blocked', summary: 'a found the leak; b never ran.', reason: 'a found the leak; b never ran.' }, { signal: new AbortController().signal });
};

export interface SpendingStep {
  record: Partial<UsageRecord>;
  passes?: boolean;
  after?: number;
  /** Counted from here on, where a test must order it after something else. */
  when?: Promise<unknown>;
  failsTurn?: true;
  fails?: true;
  /** Its account is at a usage limit until then. */
  usageLimitUntil?: () => string;
}

/** Each spawn of a task takes the next of its steps: the usage it reports, then whether it passes or works on. */
export function spendingRunner(steps: Record<string, SpendingStep[]>) {
  const spawned: string[] = [];
  const starts: { taskId: string; prompt: string; resumed: boolean }[] = [];
  const stopped: string[] = [];
  const byId = new Map<string, string>();
  const runner: IRunner = {
    spawn: vi.fn(async (opts) => {
      const nth = spawned.filter((id) => id === opts.taskId).length;
      spawned.push(opts.taskId);
      starts.push({ taskId: opts.taskId, prompt: opts.prompt, resumed: opts.resumeSessionId !== undefined });
      const session = new FakeRunnerSession(`s-${opts.taskId}-${spawned.length}`, opts.taskId);
      byId.set(session.id, opts.taskId);
      const step = steps[opts.taskId]?.[nth] ?? { record: {}, passes: true };
      const act = () => {
        if (step.usageLimitUntil) {
          session.emitEvent({ type: 'error', message: 'You\'ve hit your usage limit.', usageLimit: { resetsAt: step.usageLimitUntil() } });
          session.emitTurnEnd('failed');
          return;
        }
        if (step.failsTurn) {
          session.emitEvent({ type: 'error', message: 'API Error: 502 Bad Gateway', usageLimit: false });
          session.emitTurnEnd('failed');
          return;
        }
        session.emitEvent({ type: 'usage', record: { source: 'claude-code', ...step.record } });
        if (step.fails) session.reportComplete({ status: 'failed', summary: 'It broke.', reason: 'It broke.' });
        if (step.passes) session.reportComplete({ status: 'done', summary: `${opts.taskId} is done.` });
      };
      if (step.when) void step.when.then(() => setTimeout(act, step.after ?? 5));
      else setTimeout(act, step.after ?? 5);
      return session;
    }),
    stop: vi.fn(async (id: string) => { stopped.push(byId.get(id) ?? id); }),
    stopAll: vi.fn(),
    activeCount: 0,
  };
  return { runner, spawned, starts, stopped };
}
