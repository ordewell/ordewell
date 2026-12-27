import { uiText } from '@ordewell/core/plan-utils';
import type { AttemptUsage, SurfaceTask } from '@ordewell/core';
import { scriptTaskText, titledRefs, titledTaskRefOf, usageText } from '@ordewell/core/plan-utils';
import { checkLabel, TaskHandoff, verdictSummary } from '@ordewell/ui';
import { useRunnerName } from '@ordewell/ui/design';
import type { FrameApi } from '../../frame/api';

/* What a task's tab draws the same for a task of the session's plan and for one of a subplanner's. */

// A task chat's own bridge (TaskLogToHost) carries no openLink message (#444):
// it is this view's own route to the host, not the planner chat's, and has no
// call for one elsewhere. The window API it already exposes is enough here.
export function openTaskLogLink(url: string): void {
  void window.ordewell.shell.openExternal(url);
}

/** A workspace file in a preview tab, as the navigator opens one. */
export function openFileTab(api: FrameApi, path: string): void {
  api.openTab({ kind: 'file', id: path, title: path.split('/').pop() ?? path, scope: { kind: 'checkout' } }, { preview: true });
}

/** What runs a task, past its runner's own badge. */
export function assignmentOf(task: SurfaceTask): string {
  const model = task.assignedModel?.modelLabel || task.assignedModel?.modelId;
  return task.type === 'ai'
    ? [model ?? 'default model', task.assignedModel?.thinkingEffort, task.taskMode].filter(Boolean).join(' · ')
    : task.type === 'script' ? 'Script' : task.type === 'user' ? uiText('Yours to do') : 'Delegated';
}

/** The name of a task's or an attempt's runner; empty for one that ran none. */
export function useAssignedRunnerName(): (id: string | undefined) => string {
  const nameOf = useRunnerName();
  return (id) => (id ? nameOf(id) : '');
}

function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function VerdictSection({ verdict }: { verdict: SurfaceTask['verdict'] }): JSX.Element {
  if (!verdict) return <p className="muted">{uiText('No verdict yet.')}</p>;
  return (
    <div className={`task-review ${verdict.outcome === 'pass' ? 'review-pass' : 'review-neutral'}`}>
      <div className="task-review-summary">{verdictSummary(verdict)}</div>
      {verdict.checks.length > 0 && (
        <ul className="task-review-checks">
          {verdict.checks.map((check) => (
            <li key={check.name} className={`check-item ${check.skipped ? 'check-skipped' : check.passed ? 'check-passed' : 'check-failed'}`}>
              <span className="check-name">{checkLabel(check.name)}</span>
              <span className="check-status">{check.skipped ? 'skipped' : check.passed ? 'passed' : 'failed'}</span>
              {check.detail && <span className="check-detail">{check.detail}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Attempts({ attempts }: { attempts: readonly AttemptUsage[] }): JSX.Element {
  const runnerName = useAssignedRunnerName();
  if (attempts.length === 0) return <p className="muted">{uiText('Not run yet.')}</p>;
  return (
    <ol className="session-attempts">
      {attempts.map((a) => {
        const usage = usageText({ totals: a.totals });
        return (
          <li key={a.attempt}>
            {uiText('Attempt')} {a.attempt} · {runnerName(a.runner)} · {new Date(a.startedAt).toLocaleString()}
            {a.endedAt ? ` · ${duration(a.wallTimeMs)}` : uiText(' · running')}
            {usage && ` · ${usage}`}
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Everything the plan holds about one task, in the order a reader asks it:
 * did it pass and on what evidence, what it was asked, who ran it, what it
 * waited on, what it handed over, and each attempt. The cards' own pieces draw
 * the verdict and the handoff, so the tab says what a card says.
 */
export function TaskDetails({ task, tasks, onOpenChat }: { task: SurfaceTask; tasks: readonly SurfaceTask[]; onOpenChat(): void }): JSX.Element {
  const runnerName = useAssignedRunnerName();
  const model = task.assignedModel?.modelLabel || task.assignedModel?.modelId;
  const assignment = task.type === 'ai'
    ? [runnerName(task.assignedRunner), model ?? 'default model', task.assignedModel?.thinkingEffort, task.taskMode].filter(Boolean).join(' · ')
    : task.type === 'script' ? uiText('A script: it runs no agent') : task.type === 'user' ? uiText('You do this one') : 'Delegated';
  return (
    <div className="session-task-details">
      <section aria-label={uiText("Verdict")}>
        <h3>{uiText('Verdict')}</h3>
        <VerdictSection verdict={task.verdict} />
      </section>
      <section aria-label="Prompt">
        <h3>{uiText('Prompt')}</h3>
        <pre className="session-prompt">{task.type === 'script' ? scriptTaskText(task) : task.prompt || task.description}</pre>
      </section>
      <section aria-label={uiText("Assignment")}>
        <h3>{uiText('Assignment')}</h3>
        <p>{assignment}</p>
      </section>
      <section aria-label={uiText("Depends on")}>
        <h3>{uiText('Depends on')}</h3>
        {task.dependencies.length === 0
          ? <p className="muted">{uiText('Nothing: it can start at once.')}</p>
          : <ul>{titledRefs(task.dependencies, tasks).map((ref) => <li key={ref}>{ref}</li>)}</ul>}
      </section>
      <section aria-label={uiText('Handoff section')}>
        <h3>{uiText('Handoff')}</h3>
        {task.handoff
          ? <TaskHandoff handoff={task.handoff} taskName={(id) => titledTaskRefOf(tasks, id)} onReadFull={onOpenChat} />
          : <p className="muted">{uiText('Nothing handed over yet.')}</p>}
      </section>
      <section aria-label={uiText("Attempts")}>
        <h3>{uiText('Attempts')}</h3>
        <Attempts attempts={task.attemptUsage ?? []} />
      </section>
    </div>
  );
}
