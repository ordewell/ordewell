import { useEffect, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import type { TaskType } from '@ordewell/core';
import { AFTER_ALL, AFTER_ALL_TEXT, taskRowView, titledTaskRefOf, walkPlan } from '@ordewell/core/plan-utils';
import { MermaidContext, OpenLinkContext, OpenPatchContext, TaskLogApp, TaskLogBridgeContext } from '@ordewell/ui';
import { renderMermaid } from '@ordewell/ui/mermaid';
import {
  Button, IconButton, RunnerBadge, RunnerGlyph, StatusIndicator, Tabs, statusLineOf, statusOf,
} from '@ordewell/ui/design';
import type { FrameApi, Tab, Unregister } from '../../frame/api';
import { SETTINGS_TAB } from '../../frame/commands';
import { PLANNER_TAB } from '../../frame/layout';
import { daemonHost, type DaemonHost } from '../../session/DaemonHost';
import { useSession } from '../../session/useSession';
import { signedOutByRunner } from '../../signIn';
import { all } from '../Stub';
import { TaskChanges } from '../changes/ChangesSidebar';
import { NodeMenu, type MenuAnchor } from '../graph/NodeMenu';
import { CHILD_TASK_KIND, ChildTaskTab, childTaskTab } from './ChildTaskTab';
import { taskDraft } from './taskDrafts';
import { taskTabActions, type TaskTabAction } from './taskActions';
import { openAttachment } from '../attachment/AttachmentTab';
import { assignmentOf, openFileTab, openTaskLogLink, TaskDetails, useAssignedRunnerName } from './taskParts';
import { requestTaskView, useTaskViewRequest, type TaskView } from './taskView';

/** A task's place in the header: its order, as a link that opens its own tab. */
function TaskLinks({ label, ids, labels, host }: { label: string; ids: readonly string[]; labels: ReadonlyMap<string, { label: string; title: string }>; host: DaemonHost }): JSX.Element | null {
  if (ids.length === 0) return null;
  return (
    <span className="session-task-links" aria-label={label}>
      <span aria-hidden="true">{label === 'Depends on' ? '⇠' : '⇢'}</span>
      {ids.map((id) => {
        // "*" names no one task to link to (ADR-0077).
        if (id === AFTER_ALL) return <span key={id} className="session-task-link">{AFTER_ALL_TEXT}</span>;
        const placed = labels.get(id);
        return placed && (
          <button key={id} type="button" className="session-task-link" title={`#${placed.label} ${placed.title}`}
            onClick={() => host.revealTask(id)}>
            #{placed.label}
          </button>
        );
      })}
    </span>
  );
}

const VIEWS: readonly { id: TaskView; label: string }[] = [
  { id: 'details', label: 'Details' },
  { id: 'chat', label: 'Chat' },
  { id: 'changes', label: 'Changes' },
];

/**
 * One task followed in its own tab (docs/desktop/design.md, W6): a header
 * that says where it stands and what can be done to it, over its details, its
 * chat with the runner, or the files it changed. `tab.id` is the task id.
 */
export function TaskTab({ tab, host, api }: { tab: Tab; host: DaemonHost; api: FrameApi }): JSX.Element {
  const session = useSession(host);
  const runnerName = useAssignedRunnerName();
  const request = useTaskViewRequest(tab.id);
  const [view, setView] = useState<TaskView>(request?.view ?? 'details');
  const [menuAt, setMenuAt] = useState<MenuAnchor | null>(null);
  const more = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (request) setView(request.view); }, [request]);

  // The plan holds what the task was asked and handed over; the run, what it is doing now.
  const tasks = session.state.plan?.tasks ?? [];
  const placed = [...walkPlan(tasks)].find((p) => p.task.id === tab.id);
  const live = [...walkPlan(session.state.run.tasks)].find((p) => p.task.id === tab.id)?.task;
  if (!placed) return <p className="frame-empty">This task is not in the session's plan.</p>;
  const task = placed.task;
  const subject = { ...(live ?? task), type: task.type as TaskType, assignedModel: (live ?? task).assignedModel ?? undefined };
  const row = taskRowView(subject, { tasks: session.state.run.tasks.length > 0 ? session.state.run.tasks : tasks });
  const status = statusOf(row.status);
  const statusLine = statusLineOf(row, status, live?.idleSince);
  const runnerId = live?.assignedRunner ?? task.assignedRunner;
  const runner = runnerName(runnerId);
  const labels = new Map([...walkPlan(tasks)].map((p) => [p.task.id, { label: p.label, title: p.task.title }]));
  const dependents = [...walkPlan(tasks)].filter((p) => p.task.dependencies.includes(task.id)).map((p) => p.task.id);
  const isolation = live?.isolation;
  const branch = isolation && isolation.state !== 'none' ? isolation.branch : undefined;
  const signIn = runnerId ? signedOutByRunner(session.state.planner.backends)[runnerId] : undefined;
  const actions = taskTabActions({ id: task.id, type: task.type, status: (live ?? task).status }, row, session.state.isExecuting, signIn);
  const [first, ...rest] = actions;
  const ref = `#${placed.label} ${task.title}`;
  const act = (action: TaskTabAction): void => { void host.handle(action.message); };
  const panelId = `task-view-${tab.id}`;

  return (
    <div className="session-task">
      <header className="session-task-header">
        <div className="session-task-line">
          <StatusIndicator status={status.id} />
          <h2 title={ref}>#{placed.label} {task.title}</h2>
          <span className="session-task-status" title={statusLine}>{statusLine}</span>
          <Tabs className="session-task-views" label="Task view" tabs={VIEWS} active={view} panelId={panelId}
            onSelect={(id) => setView(id as TaskView)} />
        </div>
        <div className="session-task-line session-task-meta">
          {task.type === 'ai' && runnerId && <RunnerBadge runner={runnerId} />}
          <span className="session-task-assignment">{assignmentOf(task)}</span>
          <TaskLinks label="Depends on" ids={task.dependencies} labels={labels} host={host} />
          <TaskLinks label="Needed by" ids={dependents} labels={labels} host={host} />
          {branch && <code className="session-task-branch" title={branch}>{branch}</code>}
          <span className="session-task-actions">
            {branch && <Button size="sm" variant="ghost" onClick={() => setView('changes')}>Diff</Button>}
            {first && <Button size="sm" onClick={() => act(first)}>{first.label}</Button>}
            {rest.length > 0 && (
              <IconButton ref={more} icon={MoreHorizontal} label={`More for ${ref}`} aria-haspopup="menu" aria-expanded={menuAt !== null}
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  setMenuAt(menuAt ? null : { x: rect.right - 180, y: rect.bottom + 4 });
                }} />
            )}
          </span>
        </div>
        {signIn && (
          <p className="session-task-auth" role="status" title={signIn.hint}>{signIn.hint}</p>
        )}
      </header>
      {menuAt && (
        <NodeMenu commands={rest.map((action, index) => ({ id: String(index), label: action.label }))} at={menuAt} label={`Commands for ${ref}`} anchor={more}
          onPick={(id) => { setMenuAt(null); more.current?.focus(); act(rest[Number(id)]); }}
          onClose={() => { setMenuAt(null); more.current?.focus(); }} />
      )}
      <div id={panelId} role="tabpanel" className="session-task-view" aria-label={VIEWS.find((v) => v.id === view)?.label}>
        {view === 'details' && (
          // The handoff here opens its patch as the chat's handoff does.
          <OpenPatchContext.Provider value={(path) => openFileTab(api, path)}>
            <TaskDetails task={task} tasks={tasks} onOpenChat={() => setView('chat')} />
          </OpenPatchContext.Provider>
        )}
        {view === 'chat' && (
          <div className="session-task-chat">
            <TaskLogBridgeContext.Provider value={host.taskLog(tab.id)}>
              <OpenLinkContext.Provider value={openTaskLogLink}>
                <MermaidContext.Provider value={renderMermaid}>
                  <TaskLogApp key={`${host.sessionId}/${tab.id}`} draft={taskDraft(host.sessionId, tab.id)}
                    composerLabel={`Message #${placed.label}${runner ? ` · ${runner}` : ''}`} onShowCheckpoint={() => host.revealTask(tab.id, { checkpoint: true })} />
                </MermaidContext.Provider>
              </OpenLinkContext.Provider>
            </TaskLogBridgeContext.Provider>
          </div>
        )}
        {view === 'changes' && (
          <div className="session-task-changes">
            {live
              ? <TaskChanges api={api} host={host} task={live} label={placed.label} />
              : <p className="muted">Not run yet: it has changed nothing.</p>}
          </div>
        )}
      </div>
    </div>
  );
}

export function register(api: FrameApi): Unregister {
  const host = daemonHost(api.workspace);
  host.setNavigator({
    openTask: (taskId, view, options) => {
      const title = titledTaskRefOf(host.getSnapshot().state.plan?.tasks ?? [], taskId) ?? taskId;
      requestTaskView(taskId, view);
      api.openTab({ kind: 'task', id: taskId, title, scope: { kind: 'task', sessionId: host.sessionId, taskId } }, options);
    },
    openChildTask: (childId, taskId, title) => api.openTab(childTaskTab(host.sessionId, childId, taskId, title)),
    openFile: (path) => {
      openFileTab(api, path);
    },
    openAttachment: (sessionId, file) => openAttachment(api, sessionId, file),
    showPlan: () => api.showPlan(),
    showPlanner: () => api.openTab(PLANNER_TAB),
    showSessions: () => api.showActivity('sessions'),
    showSettings: () => api.openTab(SETTINGS_TAB),
  });
  const follow = (): void => api.showSession(host.sessionId);
  follow();
  return all(
    api.registerTabKind({ kind: 'task', icon: RunnerGlyph, entry: 'textarea.task-log-input', render: (tab) => <TaskTab tab={tab} host={host} api={api} /> }),
    api.registerTabKind({ kind: CHILD_TASK_KIND, icon: RunnerGlyph, entry: 'textarea.task-log-input', render: (tab) => <ChildTaskTab tab={tab} host={host} api={api} /> }),
    () => host.setNavigator(null),
    // A task tab reads the open session's plan: another session's would show its task as missing.
    host.subscribe(follow),
  );
}
