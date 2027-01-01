import { executionSummary, type ExecutionSummary, type RunView, type SessionMessage } from '../services/SessionMessage';
import { walkPlan } from '../services/PlanTree';
import { isInterrupted } from '../models/cutReasons';
import { isTaskRunning } from '../taskRow/status';
import { providerRunnerLabel } from '../services/providerRunners';
import { RUNNER_LABELS } from '../services/runnerCatalog';

/** The conversation line for a task starting, worded the same on every surface. */
export function taskStartedNotice(title: string, runner?: string): string {
  if (!runner) return `Started "${title}"`;
  // A runner Ordewell does not ship keeps its id: that is the only name it has.
  const name = Object.hasOwn(RUNNER_LABELS, runner) ? RUNNER_LABELS[runner] : providerRunnerLabel(runner) ?? runner;
  return `Started "${title}" · ${name}`;
}

/** What a surface says differently from the others about the line a run message earns. */
export interface RunNoticeOptions {
  /**
   * How this surface runs a plan (the TUI's `/run`), which is what signs it
   * off (ADR-0035). A surface that shows a button for it names nothing, and
   * the line then stops at the ask.
   */
  runWith?: string;
}

/**
 * The conversation line a run message earns, or null when it earns none.
 * Every surface calls this with each message it receives, so a run reads the
 * same in the TUI, VS Code and the desktop app (ADR-0017): the wording and the
 * decision to speak at all are made here, not rebuilt from the raw message by
 * each surface.
 *
 * `run` is the run as it stood before the message folded into it. A start
 * notice depends on that: a task the run already shows at work has started
 * once, and a second notice for it is a duplicate that slipped through (a
 * retry comes back through pending, so a genuine second start still speaks).
 */
export function runNotice(message: SessionMessage, run: RunView, { runWith }: RunNoticeOptions = {}): string | null {
  switch (message.type) {
    case 'task_started': {
      const known = [...walkPlan(run.tasks)].find(({ task }) => task.id === message.taskId);
      return known && isTaskRunning(known.task) ? null : taskStartedNotice(message.title, message.runner);
    }
    case 'review_needed':
      return runWith ? `Plan needs your sign-off: ${runWith} to continue.` : 'Plan needs your sign-off.';
    // Running a draft is the Run itself, and the timeline's own line ("You
    // started the plan.") says so: a second line here once named an approve
    // the user never gave, since there is one verb for it.
    case 'review_approved':
      return null;
    case 'execution_complete':
      return executionNotice('finished', message.summary, cutOff(run));
    // A stop sends no tally, and defaulting it to zero reported a run halted
    // after four of five tasks as "0/5 complete". The run holds each task's
    // status as the stream last said it, so count those.
    case 'execution_stopped':
      return executionNotice('stopped', executionSummary([...walkPlan(run.tasks)].map(({ task }) => task)), cutOff(run));
    default:
      return null;
  }
}

/** A summary's `failed` counts the tasks a restart cut, which the run view tells apart (ADR-0081). */
const cutOff = (run: RunView): number => [...walkPlan(run.tasks)].filter(({ task }) => isInterrupted(task)).length;

function executionNotice(verb: 'finished' | 'stopped', { completed, total, failed, blocked, skipped }: ExecutionSummary, cut: number): string {
  const broke = Math.max(0, failed - cut);
  const failures = `${broke > 0 ? ` · ${broke} failed` : ''}${cut > 0 ? ` · ${cut} interrupted` : ''}${blocked ? ` · ${blocked} blocked` : ''}${skipped ? ` · ${skipped} skipped` : ''}`;
  return `Execution ${verb}: ${completed}/${total} tasks complete${failures}.`;
}
