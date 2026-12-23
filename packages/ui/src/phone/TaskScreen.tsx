import { useCallback, useEffect, useState } from 'react';
import type { SurfaceTask, Task, TaskModelAssignment, TaskType } from '@ordewell/core';
import { cardEditable, scriptTaskText, taskRowView, titledTaskRefOf, walkPlan } from '@ordewell/core/plan-utils';
import { ChevronLeft } from 'lucide-react';
import { TaskLogBridgeContext } from '../bridge';
import { checkLabel, verdictSummary } from '../chat/checkLabel';
import TaskHandoff from '../chat/components/TaskHandoff';
import { OpenLinkContext } from '../chat/openLink';
import { taskScreenActions } from '../chat/taskActions';
import { TaskAssignmentReadout } from '../chat/components/TaskAssignment';
import { runnerOptionsFor, RunnerOptionItem } from '../chat/components/TaskCard';
import { runnerChoicesOf, taskRunnerOptionsOf } from '../chat/plannerView';
import { DEFAULT_MODEL_LABEL } from '../design/assignment';
import { Button } from '../design/Button';
import { LoadingState } from '../design/LoadingState';
import { useRunnerName } from '../design/runners';
import { StatusIndicator, statusLineOf, statusOf } from '../design/status';
import type { DaemonTransport } from '../host/daemonTransport';
import type { ChangedFile } from '../shared/taskDiff';
import TaskLogApp from '../tasklog/TaskLogApp';
import { readFilePatch, readTaskFiles, type FilePatchLines, type TaskFiles } from './changes';
import { ModelFields, SelectField } from './fields';
import { useConnected } from './SettingsScreen';
import { useSession } from './useSession';
import type { PhoneSessionHost } from './phoneSessionHost';
import type { PhoneTransport } from './phoneTransport';

type View = 'log' | 'changes' | 'details';

const VIEWS: readonly { id: View; label: string }[] = [{ id: 'log', label: 'Log' }, { id: 'changes', label: 'Changes' }, { id: 'details', label: 'Details' }];

/** One task: where it stands, what can be done to it, and its log, its changes or what it was asked and handed over. */
export function TaskScreen({ taskId, host, transport, onBack, onAnswer }: {
  taskId: string;
  host: PhoneSessionHost;
  transport: PhoneTransport;
  onBack: () => void;
  /** Show the list its question is answered in. */
  onAnswer: () => void;
}): JSX.Element {
  const { state, readOnly, sessionId } = useSession(host);
  const runnerName = useRunnerName();
  const [view, setView] = useState<View>('log');
  const openLink = useCallback((url: string) => { void host.handle({ type: 'openLink', url }); }, [host]);

  const tasks = state.plan?.tasks ?? [];
  const placed = [...walkPlan(tasks)].find((p) => p.task.id === taskId);
  const live = [...walkPlan(state.run.tasks)].find((p) => p.task.id === taskId)?.task;
  const back = (
    <button type="button" className="phone-back" onClick={onBack}><ChevronLeft size={20} aria-hidden="true" />Plan</button>
  );
  if (!placed) return <div className="phone-task">{back}<p className="phone-empty">This task is no longer in the plan.</p></div>;

  const { task } = placed;
  const subject = { ...(live ?? task), type: task.type as TaskType, assignedModel: (live ?? task).assignedModel ?? undefined };
  const row = taskRowView(subject, { tasks: state.run.tasks.length > 0 ? state.run.tasks : tasks });
  const status = statusOf(row.status);
  const runner = live?.assignedRunner ?? task.assignedRunner;
  const actions = readOnly ? [] : taskScreenActions({ id: task.id, type: task.type, status: (live ?? task).status }, row, state.isExecuting);
  const waits = (state.run.escalations ?? []).some((e) => e.task?.id === taskId);

  return (
    <div className="phone-task">
      <header className="phone-task-head">
        {back}
        <h2>#{placed.label} {task.title}</h2>
        <p className="phone-task-status">
          <StatusIndicator status={status.id} />
          <span>{statusLineOf(row, status, live?.idleSince)}{task.type === 'ai' && runner ? ` · ${runnerName(runner)}` : ''}</span>
        </p>
        {(actions.length > 0 || waits) && (
          <div className="phone-task-actions">
            {waits && !readOnly && <Button variant="primary" onClick={onAnswer}>Answer…</Button>}
            {actions.map((action) => <Button key={action.label} onClick={() => { void host.handle(action.message); }}>{action.label}</Button>)}
          </div>
        )}
        <div className="phone-tabs" role="tablist" aria-label="Task">
          {VIEWS.map(({ id, label }) => (
            <button key={id} type="button" role="tab" className="phone-tab" aria-selected={view === id} aria-controls="task-view" onClick={() => setView(id)}>{label}</button>
          ))}
        </div>
      </header>
      <div className="phone-view" id="task-view" role="tabpanel" aria-label={VIEWS.find((v) => v.id === view)?.label}>
        {view === 'log' && (
          <TaskLogBridgeContext.Provider value={host.taskLog(taskId)}>
            <OpenLinkContext.Provider value={openLink}>
              <TaskLogApp composerLabel={`Message #${placed.label}`} onShowCheckpoint={onAnswer} />
            </OpenLinkContext.Provider>
          </TaskLogBridgeContext.Provider>
        )}
        {view === 'changes' && <Changes transport={transport} sessionId={sessionId} taskId={taskId} settled={(live ?? task).status} />}
        {view === 'details' && <Details assignment={task.type === 'ai' && <Assignment host={host} transport={transport} task={task as Task} />} task={task} tasks={tasks} onReadFull={() => setView('log')} />}
      </div>
    </div>
  );
}

/** The files a task changed, each opening onto its patch. Read again when the task moves on. */
function Changes({ transport, sessionId, taskId, settled }: { transport: DaemonTransport; sessionId: string; taskId: string; settled: string }): JSX.Element {
  const [files, setFiles] = useState<TaskFiles>();
  const [reads, setReads] = useState(0);
  useEffect(() => {
    let gone = false;
    void readTaskFiles(transport, sessionId, taskId).then((answer) => { if (!gone) setFiles(answer); });
    return () => { gone = true; };
  }, [transport, sessionId, taskId, settled, reads]);
  if (!files) return <LoadingState label="Reading the changes…" />;
  if ('error' in files) {
    return <div className="phone-empty" role="alert"><p>{files.error}</p><Button onClick={() => { setFiles(undefined); setReads((n) => n + 1); }}>Try again</Button></div>;
  }
  if ('nothing' in files) return <p className="phone-empty">{files.nothing}</p>;
  return (
    <div className="phone-scroll">
      {files.note && <p className="phone-notice">{files.note}</p>}
      <ul className="phone-files" aria-label="Changed files">
        {files.files.map((file) => <FileChange key={`${file.repo}\0${file.path}`} file={file} read={() => readFilePatch(transport, sessionId, taskId, file)} />)}
      </ul>
    </div>
  );
}

function FileChange({ file, read }: { file: ChangedFile; read: () => Promise<FilePatchLines> }): JSX.Element {
  const [open, setOpen] = useState(false);
  const [patch, setPatch] = useState<FilePatchLines>();
  const toggle = (): void => {
    setOpen(!open);
    if (open) return;
    setPatch(undefined);
    void read().then(setPatch);
  };
  const at = file.path.lastIndexOf('/') + 1;
  return (
    <li>
      <button type="button" className="phone-file" aria-expanded={open} onClick={toggle}>
        <span className="phone-file-name"><strong>{file.path.slice(at)}</strong>{at > 0 && <span className="phone-file-folder">{file.path.slice(0, at)}</span>}</span>
        {file.added === null
          ? <span className="phone-file-count">binary</span>
          : <span className="phone-file-count"><span className="phone-added">+{file.added}</span> <span className="phone-removed">−{file.removed}</span></span>}
      </button>
      {open && (!patch ? <LoadingState inline label="Reading the file…" />
        : 'error' in patch ? <p className="phone-empty" role="alert">{patch.error}</p>
          : 'nothing' in patch ? <p className="phone-empty">{patch.nothing}</p>
            : (
              // Focusable, so a long line can be scrolled to without a finger.
              <pre className="phone-patch" tabIndex={0}><code>{patch.map((line, i) => (
                <span key={i} className={`phone-patch-${line.kind}`}><span className="phone-patch-mark" aria-hidden="true">{line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ' '}</span>{line.text}{'\n'}</span>
              ))}</code></pre>
            ))}
    </li>
  );
}

/** Which runner and model a task has, changed here for as long as Desktop's card allows it: until the task has started. */
function Assignment({ host, transport, task }: { host: PhoneSessionHost; transport: PhoneTransport; task: Task }): JSX.Element {
  const { state, readOnly } = useSession(host);
  const connected = useConnected(transport);
  const run = [...walkPlan(state.run.tasks)].find((placed) => placed.task.id === task.id)?.task;
  const holds = state.isExecuting || state.starting || state.activity.advancesOnItsOwn;
  const editable = !readOnly && cardEditable(holds, { status: run?.status ?? task.status }, run);
  // What was asked for stands until the plan is read again, which every answer brings.
  const [asked, setAsked] = useState<{ runner: string } | { model: TaskModelAssignment }>();
  useEffect(() => { setAsked(undefined); }, [task]);
  const send = (edit: { kind: 'runner'; runner: string } | { kind: 'model'; assignment: TaskModelAssignment }): void => {
    setAsked(edit.kind === 'runner' ? { runner: edit.runner } : { model: edit.assignment });
    void host.handle({ type: 'editTask', taskId: task.id, edit, ...(state.planRevision !== undefined ? { revision: state.planRevision } : {}) });
  };
  const runner = asked && 'runner' in asked ? asked.runner : task.assignedRunner;
  const model = asked && 'model' in asked ? asked.model : asked ? undefined : task.assignedModel;
  const options = runnerOptionsFor(taskRunnerOptionsOf(state.runnerList, runnerChoicesOf(state)), task.assignedRunner);
  const disabled = !connected || asked !== undefined;
  return (
    <section aria-label="Runner and model" aria-busy={asked !== undefined}>
      <h3>Runner and model</h3>
      {!editable ? <TaskAssignmentReadout task={task} /> : (
        <>
          {options.length > 0 && (
            <SelectField label="Runner" value={runner} disabled={disabled} onPick={(next) => send({ kind: 'runner', runner: next })}>
              {options.map((option) => <RunnerOptionItem key={option.id} runner={option} assigned={task.assignedRunner} />)}
            </SelectField>
          )}
          <ModelFields
            label="Model" models={state.modelsByRunner[runner] ?? []} current={model} unassigned={DEFAULT_MODEL_LABEL} disabled={disabled}
            hint={!connected ? 'This can be changed once the computer is connected.' : state.runnerDiscoveryErrors[runner]}
            onPick={(assignment) => send({ kind: 'model', assignment })}
          />
        </>
      )}
    </section>
  );
}

function Details({ assignment, task, tasks, onReadFull }: { assignment: React.ReactNode; task: SurfaceTask; tasks: readonly SurfaceTask[]; onReadFull: () => void }): JSX.Element {
  return (
    <div className="phone-scroll phone-details">
      {assignment}
      {task.handoff && (
        <section aria-label="Handoff">
          <h3>Handoff</h3>
          <TaskHandoff handoff={task.handoff} taskName={(id) => titledTaskRefOf(tasks, id)} onReadFull={onReadFull} />
        </section>
      )}
      {task.verdict && (
        <section aria-label="Verdict">
          <h3>Verdict</h3>
          <p>{verdictSummary(task.verdict)}</p>
          <ul>{task.verdict.checks.map((check) => (
            <li key={check.name}>{checkLabel(check.name)}: {check.skipped ? 'skipped' : check.passed ? 'passed' : 'failed'}{check.detail ? `. ${check.detail}` : ''}</li>
          ))}</ul>
        </section>
      )}
      <section aria-label="Prompt">
        <h3>{task.type === 'script' ? 'Script' : 'Prompt'}</h3>
        <pre className="phone-prompt">{task.type === 'script' ? scriptTaskText(task) : task.prompt || task.description}</pre>
      </section>
    </div>
  );
}
