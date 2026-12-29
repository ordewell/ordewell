import type { IConfig } from '../interfaces/IConfig';
import type { BranchConflict, IsolationMergeResult } from '../interfaces/IWorktreeIsolation';
import { createTask, type Task } from '../models/Task';
import type { IsolationRunController } from './IsolationRunController';
import { SELF_REPO } from './isolationRecord';
import type { PlanStore } from './PlanStore';
import { buildBranchRepairBrief } from './PlanPrompts';

export interface BranchRepairsDeps {
  runs: Pick<IsolationRunController, 'takesInBase' | 'branchRepair' | 'lastBranchRepair' | 'branchConflicts' | 'holdBranchConflict' | 'repairsOf' | 'taskState' | 'landedTitle' | 'inRepoGroup'>;
  config: Pick<IConfig, 'conflictRepairAttempts'>;
  store: Pick<PlanStore, 'get' | 'allTasks'>;
  /** The repair at work, or about to be with nobody asked. */
  underWay: (taskId: string) => boolean;
  /** Put the repair's task into the plan, approved: it goes on from work the user approved. Null where the plan takes none. */
  add?: (draft: Partial<Task>) => Readonly<Task> | null;
}

/** What a Merge all that conflicted leads to: the task that repairs it, whether its start is still owed, and the repair it takes the place of. */
export interface BranchRepairAnswer {
  task: Readonly<Task>;
  starts: boolean;
  replaces?: string;
}

/** The repos a Merge all found in conflict with the user's branch. */
export function conflictedRepos(result: IsolationMergeResult): string[] {
  if (result.outcome === 'conflict') return [result.repo];
  return result.outcome === 'blocked' ? result.blocked.filter((block) => block.reason === 'conflict').map((block) => block.repo) : [];
}

/**
 * Conflicts between a run and what is new on the user's branch (ADR-0015).
 * The user's tip is held as a task whose landing on the run conflicted, so the
 * one conflict repair there is repairs it: its worktree, evidence, count,
 * slot and approvals. This decides only whether there is one to start: one at
 * a time in a run, never again for the same two tips once it failed, and no
 * more of them than `conflictRepairAttempts` between two Merge alls that went
 * through.
 */
export class BranchRepairs {
  constructor(private readonly deps: BranchRepairsDeps) {}

  /** Null where the conflict is the user's to resolve. */
  async answer(result: IsolationMergeResult): Promise<BranchRepairAnswer | null> {
    const { runs, config, store, add } = this.deps;
    const repos = conflictedRepos(result);
    if (repos.length === 0 || !add || !runs.takesInBase) return null;
    const last = runs.lastBranchRepair();
    const lastTask = last && store.get(last.taskId);
    if (lastTask && this.deps.underWay(lastTask.id)) return { task: lastTask, starts: false };
    const conflicts = await runs.branchConflicts(repos);
    if (!conflicts) return null;
    // A repair is spent when it starts, and one whose record has gone had.
    const spent = !last ? 0 : runs.taskState(last.taskId) ? runs.repairsOf(last.taskId) : last.before + 1;
    if (spent >= config.conflictRepairAttempts) return null;
    if (last && conflicts.every(({ repo, ours, theirs }) => last.sides[repo]?.ours === ours && last.sides[repo].theirs === theirs)) {
      // Stopped, or cut short with its host: the same repair goes on. One that failed waits for a side to change.
      return !last.failed && lastTask && runs.taskState(last.taskId) === 'conflict' ? { task: lastTask, starts: true } : null;
    }
    const worker = this.worker(conflicts);
    if (!worker) return null;
    const draft = this.draft(conflicts, worker);
    const task = await runs.holdBranchConflict(createTask({ ...draft }), conflicts, spent, () => add(draft));
    return task && { task, starts: true, ...(lastTask ? { replaces: lastTask.id } : {}) };
  }

  /** Whose runner, model and mode it runs on: the task whose work the user's commits conflict with, as its own landing's repair would (ADR-0001). */
  private worker(conflicts: readonly BranchConflict[]): Readonly<Task> | undefined {
    const runs = (task: Readonly<Task> | undefined): task is Readonly<Task> => task?.type === 'ai' || task?.type === 'delegated';
    return conflicts.flatMap(({ changedBy }) => changedBy).map((id) => this.deps.store.get(id)).find(runs)
      ?? [...this.deps.store.allTasks].reverse().find((task) => runs(task) && this.deps.runs.taskState(task.id) === 'merged');
  }

  private draft(conflicts: readonly BranchConflict[], worker: Readonly<Task>): Partial<Task> & { id: string } {
    const group = this.deps.runs.inRepoGroup;
    const branches = [...new Set(conflicts.map(({ branch }) => branch))].join(', ');
    const where = group ? ` in ${conflicts.map(({ repo }) => repo).join(', ')}` : '';
    return {
      id: createTask().id,
      title: `Resolve conflicts with ${branches}${where}`,
      description: `Merge all met commits on ${branches} that conflict with this run's work${where}: resolve them on the run's side.`,
      type: 'ai',
      prompt: buildBranchRepairBrief(conflicts.map((conflict) => ({
        ...conflict,
        ...(conflict.repo === SELF_REPO ? { repo: undefined } : {}),
        tasks: conflict.changedBy.map((id) => this.deps.runs.landedTitle(id)),
      }))),
      assignedRunner: worker.assignedRunner,
      assignedModel: worker.assignedModel,
      ...(worker.type === 'ai' ? { taskMode: worker.taskMode } : {}),
      ...(group ? { repos: conflicts.map(({ repo }) => repo) } : {}),
      autonomy: 'AFK',
      sliceType: 'AFK',
      dependencies: [],
    };
  }
}
