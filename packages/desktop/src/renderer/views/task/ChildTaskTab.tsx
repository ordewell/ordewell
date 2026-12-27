import { uiText } from '@ordewell/core/plan-utils';
import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import type { TaskType } from '@ordewell/core';
import { taskRowView, walkPlan } from '@ordewell/core/plan-utils';
import { MermaidContext, OpenLinkContext, OpenPatchContext, TaskLogApp, TaskLogBridgeContext, useFocusAfter } from '@ordewell/ui';
import { renderMermaid } from '@ordewell/ui/mermaid';
import { childTaskStoppable, RESUMES_ITSELF, taskRefBelow } from '@ordewell/ui/host';
import { Button, RunnerBadge, StatusIndicator, Tabs, statusLineOf, statusOf } from '@ordewell/ui/design';
import type { FrameApi, Tab, TabRef } from '../../frame/api';
import type { DaemonHost } from '../../session/DaemonHost';
import { useSession } from '../../session/useSession';
import { assignmentOf, openFileTab, openTaskLogLink, TaskDetails, useAssignedRunnerName } from './taskParts';

export const CHILD_TASK_KIND = 'child-task';

/** Both ids in one, since a task's own means nothing outside the plan that holds it. */
export function childTaskTab(sessionId: string, childId: string, taskId: string, title: string): TabRef {
  return { kind: CHILD_TASK_KIND, id: `${encodeURIComponent(childId)}/${encodeURIComponent(taskId)}`, title, scope: { kind: 'task', sessionId, taskId } };
}

const VIEWS = [{ id: 'chat', label: uiText('Chat') }, { id: 'details', label: uiText('Details') }] as const;

/** What became of the last thing asked of this task, which the chat says where the plan is open and a tab must say itself. */
function useTaskNotice(host: DaemonHost, childId: string, taskId: string): [string, () => void] {
  const [notice, setNotice] = useState('');
  useEffect(() => host.port('child-task').subscribe((message) => {
    if (message.type === 'childNotice' && message.childId === childId && message.taskId === taskId) setNotice(message.message);
  }), [host, childId, taskId]);
  return [notice, () => setNotice('')];
}

/** Opened from the planner's own tab, it hides what opened it: the focus goes on to the task's name. */
function useFocusFromHidden(heading: RefObject<HTMLElement>, drawn: boolean): void {
  useEffect(() => {
    const at = document.activeElement;
    if (drawn && (!at || at === document.body || at.closest('[hidden]'))) heading.current?.focus();
  }, [heading, drawn]);
}

/** It goes with the task's run, and leaves the focus on the task's name. */
function StopTask({ label, onStop }: { label: string; onStop(): void }): JSX.Element {
  const button = useRef<HTMLButtonElement>(null);
  useFocusAfter(button, (own) => [own.closest('.session-task-header')?.querySelector('h2')]);
  return <Button ref={button} size="sm" aria-label={label} onClick={(event) => { if (event.detail < 2) onStop(); }}>{uiText('Stop')}</Button>;
}

/**
 * One task of a subplanner's plan followed in its own tab, as the root's own
 * is (TaskTab): its chat, its details and a stop. It names the plan it belongs
 * to, and what it can do is what a child plan takes from a person: words to a
 * running task, and a stop (ADR-0055 D20).
 */
export function ChildTaskTab({ tab, host, api }: { tab: Tab; host: DaemonHost; api: FrameApi }): JSX.Element {
  useSession(host);
  const runnerName = useAssignedRunnerName();
  const [childId = '', taskId = ''] = tab.id.split('/').map(decodeURIComponent);
  const child = host.childPlan(childId);
  const { view, gone } = useSyncExternalStore(child.subscribe, child.getSnapshot);
  const [notice, dismiss] = useTaskNotice(host, childId, taskId);
  const heading = useRef<HTMLHeadingElement>(null);
  const [shown, setShown] = useState<string>('chat');
  useFocusFromHidden(heading, !!view);

  if (!view) return <p className="frame-empty" role="status">{gone ?? uiText('Reading the subplanner\'s plan…')}</p>;
  const tasks = view.plan?.tasks ?? [];
  const placed = [...walkPlan(tasks)].find((p) => p.task.id === taskId);
  if (!placed) return <p className="frame-empty">{uiText('This task is not in the plan of {title} any more.', { title: view.child.title })}</p>;
  const { task } = placed;
  const live = [...walkPlan(view.run.tasks)].find((p) => p.task.id === taskId)?.task;
  const subject = { ...(live ?? task), type: task.type as TaskType, assignedModel: (live ?? task).assignedModel ?? undefined };
  const row = taskRowView(subject, { tasks: view.run.tasks.length > 0 ? view.run.tasks : tasks });
  const status = statusOf(row.status);
  const statusLine = statusLineOf(row, status, live?.idleSince);
  const runnerId = live?.assignedRunner ?? task.assignedRunner;
  const ref = taskRefBelow(view.child.node, `#${placed.label} ${task.title}`);
  const plan = view.child.title;
  const resumes = view.child.state !== 'ended' && row.actions.includes('cancel-resume');
  const stoppable = childTaskStoppable(view.child, row, subject);
  const openPlan = (): void => { void host.handle({ type: 'openChild', childId }); };
  const panelId = `child-task-view-${tab.id}`;

  return (
    <div className="session-task">
      <header className="session-task-header">
        <div className="session-task-line">
          <StatusIndicator status={status.id} />
          <h2 title={ref} ref={heading} tabIndex={-1}>{ref}</h2>
          <span className="session-task-status" title={statusLine}>{statusLine}</span>
          <Tabs className="session-task-views" label={uiText("Task view")} tabs={VIEWS} active={shown} panelId={panelId} onSelect={setShown} />
        </div>
        <div className="session-task-line session-task-meta">
          <span className="session-task-plan">{uiText('In subplanner')} <button type="button" className="session-task-link" aria-label={`Open subplanner: ${plan}`} title={plan} onClick={openPlan}>{plan}</button></span>
          {task.type === 'ai' && runnerId && <RunnerBadge runner={runnerId} />}
          <span className="session-task-assignment">{assignmentOf(task)}</span>
          {stoppable && (
            <span className="session-task-actions">
              <StopTask label={`Stop ${ref}, in ${plan}`} onStop={() => { void host.handle({ type: 'stopChildTask', childId, taskId }); }} />
            </span>
          )}
        </div>
        {gone && <p className="session-task-notice" role="status">{gone}</p>}
        {resumes && <p className="session-task-notice">{RESUMES_ITSELF}</p>}
        {notice && (
          <p className="session-task-notice" role="status">
            {notice} <button type="button" className="session-task-link" onClick={() => { dismiss(); heading.current?.focus(); }}>{uiText('Dismiss')}</button>
          </p>
        )}
      </header>
      <div id={panelId} role="tabpanel" className="session-task-view" aria-label={VIEWS.find((v) => v.id === shown)?.label}>
        {shown === 'details'
          ? (
            <OpenPatchContext.Provider value={(path) => openFileTab(api, path)}>
              <TaskDetails task={task} tasks={tasks} onOpenChat={() => setShown('chat')} />
            </OpenPatchContext.Provider>
          )
          : (
            <div className="session-task-chat">
              <TaskLogBridgeContext.Provider value={child.log(taskId)}>
                <OpenLinkContext.Provider value={openTaskLogLink}>
                  <MermaidContext.Provider value={renderMermaid}>
                    <TaskLogApp composerLabel={`Message ${taskRefBelow(view.child.node, `#${placed.label}`)}${runnerId ? ` · ${runnerName(runnerId)}` : ''}, in ${plan}`} onShowCheckpoint={openPlan} />
                  </MermaidContext.Provider>
                </OpenLinkContext.Provider>
              </TaskLogBridgeContext.Provider>
            </div>
          )}
      </div>
    </div>
  );
}
