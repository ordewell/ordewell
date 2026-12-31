// Helpers shared by the branchRepair files: a run whose work conflicts with what is new on the user's branch, and the agent that repairs it.

import { expect, vi } from 'vitest';
import { writeFileSync } from 'fs';
import { join } from 'path';
import type { IsolationRun, IWorktreeIsolation } from '../../interfaces/IWorktreeIsolation';
import type { IRunner } from '../../interfaces/IRunner';
import { createTask, type LegacyPlanState, type Task } from '../../models/Task';
import { fakeConfig, FakeRunnerSession } from '../../testing';
import { createWorktreeIsolation } from '../GitWorktreeIsolation';
import { LeaseHost } from '../sessionLease';
import { write } from './baseTakeInKit';
import { git, task } from './gitWorktreeIsolationKit';
import { makeSession } from './sessionTestKit';

/** The repair as the scheduler asks git for it: the conflict read, its task's branch held at the user's tip. */
export async function held(iso: IWorktreeIsolation, run: IsolationRun, order: number, repos: string[] = ['.']): Promise<Task> {
  const conflicts = await iso.branchConflicts!(run, repos);
  expect(conflicts).not.toBeNull();
  const group = run.repos.length > 1;
  const repair: Task = { ...task(order, 'Resolve conflicts with main'), ...(group ? { repos: conflicts!.map((c) => c.repo) } : {}) };
  (run.branchRepairs ??= []).push({ taskId: repair.id, before: 0, sides: Object.fromEntries(conflicts!.map(({ repo, ours, theirs }) => [repo, { ours, theirs }])) });
  await iso.prepare(repair, run, 'fresh', { holds: conflicts! });
  return repair;
}

/** What a repair's agent does in one repository: merges the integration branch, and settles each file as `files` says. */
export function mergeBy(cwd: string, integration: string, files: Record<string, string>): void {
  try { git(cwd, 'merge', '--no-edit', integration); } catch { /* it conflicts, which is what the agent is here for */ }
  for (const [name, content] of Object.entries(files)) writeFileSync(join(cwd, name), content);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'Both sides');
}

/** This process, as every session here is one of its: a test that opens one again takes it from no other. */
const host = new LeaseHost();

export type RepairAct = (cwd: string, integration: string, prompt: string) => void | 'hang';

/**
 * A session with real git over `dir` whose one planned task, `change`, writes
 * the files it is given. Every other task it is asked to run is a repair, done
 * by the act `repairs` set last.
 */
export function runningSession(dir: string, files: { change: Record<string, string> }, over: { config?: Parameters<typeof fakeConfig>[0]; plan?: Partial<LegacyPlanState>; task?: Partial<Task>; saved?: LegacyPlanState; sessionId?: string } = {}) {
  let act: RepairAct = () => { throw new Error('no repair was expected'); };
  let beforeDone = () => undefined as void;
  const broadcast = vi.fn();
  const prompts: string[] = [];
  const agents: FakeRunnerSession[] = [];
  const notices: string[] = [];
  const runner: IRunner = {
    spawn: vi.fn(async (opts: Parameters<IRunner['spawn']>[0]) => {
      const agent = new FakeRunnerSession(`s-${opts.taskId}`, opts.taskId);
      agents.push(agent);
      setTimeout(() => {
        if (opts.taskId === 'change') {
          write(opts.cwd, files.change);
          beforeDone();
        } else if (opts.taskId !== 'ops') {
          prompts.push(opts.prompt);
          if (act(opts.cwd, session.planState!.isolation!.run.repos[0].integrationBranch, opts.prompt) === 'hang') return;
        }
        agent.reportComplete({ status: 'done', summary: 'Done.' });
      }, 5);
      return agent;
    }),
    stop: vi.fn(), stopAll: vi.fn(), activeCount: 0,
  };
  const config = fakeConfig({ worktreeIsolation: true, conflictRepairAttempts: 2, ...over.config });
  const session = makeSession({
    config, runner, broadcast, workspaceRoot: () => dir, sessionId: over.sessionId ?? 'session-1', leaseHost: host,
    isolation: createWorktreeIsolation({ config, resolvePath: async () => process.env.PATH ?? '' }),
    onNotice: (notice) => notices.push(notice.message),
  });
  const plan: LegacyPlanState = over.saved ?? {
    tasks: [createTask({ id: 'change', order: 1, title: 'Change it', prompt: 'change', assignedRunner: 'codex', assignedModel: { modelId: 'gpt-x', modelLabel: 'GPT X' }, taskMode: 'build', ...over.task })],
    generatedAt: '2026-12-28T00:00:00Z', lastUpdated: '2026-12-28T00:00:00Z', status: 'approved', runners: ['codex'], ...over.plan,
  };
  session.loadPlan(plan, 'goal', dir);
  const added = () => session.planTasks.filter((t) => t.id !== 'change' && t.title.startsWith('Resolve conflicts'));
  return {
    session, runner, prompts, agents, notices, added,
    repairs(next: RepairAct) { act = next; },
    beforeDone(next: () => void) { beforeDone = next; },
    /** How often the run was told to have ended. */
    ends: () => broadcast.mock.calls.filter(([message]) => (message as { type: string }).type === 'execution_complete').length,
    handoff: () => session.runMergeView(),
    async ran() {
      await session.execute({ command: 'run_plan' }, { kind: 'user' });
      await vi.waitFor(() => expect(session.planTasks.find((t) => t.id === 'change')?.status).toBe('completed'), { timeout: 20_000 });
    },
    mergeAll: () => session.execute({ command: 'merge_all' }, { kind: 'user' }),
    async repaired(): Promise<Task> {
      return vi.waitFor(() => {
        const repair = added().at(-1);
        expect(repair?.status, notices.join('\n')).toBe('completed');
        return repair!;
      }, { timeout: 25_000 });
    },
  };
}
