import { uiText } from '@ordewell/core/plan-utils';
import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { RunTask, SurfaceTask, Task, TaskModelAssignment, TaskType } from '@ordewell/core';
import { cardEditable, scriptTaskText, taskRowView, titledTaskRefOf, walkPlan } from '@ordewell/core/plan-utils';
import { TaskLogBridgeContext } from '../bridge';
import { checkLabel, verdictSummary } from '../chat/checkLabel';
import TaskHandoff from '../chat/components/TaskHandoff';
import { OpenLinkContext } from '../chat/openLink';
import type { HostState } from '../chat/hostState';
import { taskScreenActions, type TaskScreenAction } from '../chat/taskActions';
import { TaskAssignmentReadout } from '../chat/components/TaskAssignment';
import { runnerOptionsFor, RunnerOptionItem } from '../chat/components/TaskCard';
import { runnerChoicesOf, taskRunnerOptionsOf } from '../chat/plannerView';
import { DEFAULT_MODEL_LABEL } from '../design/assignment';
import { Button } from '../design/Button';
import { LoadingState } from '../design/LoadingState';
import { useRunnerName } from '../design/runners';
import { statusLineOf, statusOf } from '../design/status';
import { childTaskStoppable, RESUMES_ITSELF, taskRefBelow } from '../host/childTask';
import type { DaemonTransport } from '../host/daemonTransport';
import type { TaskRead } from '../host/SessionParts';
import type { TaskLogViewHost } from '../host/TaskLogViewHost';
import type { ChangedFile } from '../shared/taskDiff';
import TaskLogApp from '../tasklog/TaskLogApp';
import { readFilePatch, readTaskFiles, type FilePatchLines, type TaskAt, type TaskFiles } from './changes';
import { ModelFields, SelectField } from './fields';
import { TaskHead, ViewTabs } from './TaskHead';
import { useConnected } from './SettingsScreen';
import { useSession } from './useSession';
import type { PhoneSessionHost } from './phoneSessionHost';
import type { PhoneTransport } from './phoneTransport';

type View = 'log' | 'changes' | 'details';

const VIEWS: readonly { id: View; label: string }[] = [{ id: 'log', label: 'Log' }, { id: 'changes', label: 'Changes' }, { id: 'details', label: 'Details' }];

/** A task in the plan that holds it, and as its run has it now. */
function placedIn(taskId: string, tasks: readonly SurfaceTask[], run: readonly RunTask[]) {
  const placed = [...walkPlan(tasks)].find((p) => p.task.id === taskId);
  if (!placed) return undefined;
  const { task, label } = placed;
  const live = [...walkPlan(run)].find((p) => p.task.id === taskId)?.task;
  const subject = { ...(live ?? task), type: task.type as TaskType, assignedModel: (live ?? task).assignedModel ?? undefined };
  return { task, label, live, now: live ?? task, row: taskRowView(subject, { tasks: run.length > 0 ? run : tasks }) };
}

/** What can be done to a task of the main plan, as its card on the desktop offers it. */
export function rootTaskActions(state: HostState, taskId: string): TaskScreenAction[] {
  const placed = placedIn(taskId, state.plan?.tasks ?? [], state.run.tasks);
  return placed ? taskScreenActions({ id: taskId, type: placed.task.type, status: placed.now.status }, placed.row, state.isExecuting) : [];
}

/** One task of the main plan. */
export function TaskScreen({ taskId, host, transport, onAnswer, subplanner }: {
  taskId: string;
  host: PhoneSessionHost;
  transport: PhoneTransport;
  /** Show the list its question is answered in. */
  onAnswer: () => void;
  /** Opens the subplanner that carries it out, for a delegated task that has one. */
  subplanner?: () => void;
}): JSX.Element {
  const { state, readOnly, sessionId, planRead } = useSession(host);
  const read = planRead ? undefined : host.taskRead(taskId);
  useEffect(() => { host.lookAtTask(taskId); return () => host.lookAtTask(undefined); }, [host, taskId]);
  // The plan it is of may come after it, and a read lost with the connection is made again with it.
  useEffect(() => { if (read === 'loading') host.lookAtTask(taskId); }, [host, taskId, read]);
  if (planRead) return <PlanWait what="task" lost={planRead === 'lost'} onAgain={() => host.readPlanAgain()} />;
  const tasks = state.plan?.tasks ?? [];
  const task = [...walkPlan(tasks)].find((p) => p.task.id === taskId)?.task;
  return (
    <TaskView
      host={host} transport={transport} at={{ sessionId, taskId }} tasks={tasks} run={state.run.tasks} log={host.taskLog(taskId)} onAnswer={onAnswer}
      read={read} onReadAgain={() => host.lookAtTask(taskId)}
      waits={!readOnly && (state.run.escalations ?? []).some((e) => !e.plan && e.task?.id === taskId)}
      actions={readOnly ? [] : rootTaskActions(state, taskId)} subplanner={subplanner}
      assignment={task?.type === 'ai' && <Assignment host={host} transport={transport} task={task as Task} />}
    />
  );
}

/** Where the plan would be, while it is on its way behind the chat, or when it did not come. */
export function PlanWait({ what, lost, onAgain }: { what: 'plan' | 'task'; lost: boolean; onAgain: () => void }): JSX.Element {
  if (!lost) return <LoadingState label={uiText('Loading the {what}…', { what })} />;
  return <div className="phone-empty" role="alert"><p>{uiText("The plan did not arrive.")}</p><Button size="lg" onClick={onAgain}>{uiText("Try again")}</Button></div>;
}

/** One task of a subplanner's plan: what a person can do there is send its runner words, and stop it (ADR-0055 D20). */
export function ChildTaskScreen({ childId, taskId, host, transport, onAnswer, onAsk }: {
  childId: string; taskId: string; host: PhoneSessionHost; transport: PhoneTransport; onAnswer: () => void;
  /** Opens the chat of the subplanner whose task it is. */
  onAsk: () => void;
}): JSX.Element {
  const { sessionId } = useSession(host);
  const child = host.childPlan(childId);
  const { view, gone } = useSyncExternalStore(child.subscribe, child.getSnapshot);
  if (!view) return gone ? <p className="phone-empty" role="status">{gone}</p> : <LoadingState label={uiText("Loading the task…")} />;
  const tasks = view.plan?.tasks ?? [];
  const placed = placedIn(taskId, tasks, view.run.tasks);
  const open = view.child.state !== 'ended';
  const [why, restart] = placed?.row.holdReason?.split('; ') ?? [];
  // The hold names the main plan's controls, which a task here has none of.
  const stopped = why !== undefined && restart !== undefined && /\b(retry|force start|start it again)\b/.test(restart) ? why : undefined;
  return (
    <TaskView
      host={host} transport={transport} at={{ sessionId, childId, taskId }} tasks={tasks} run={view.run.tasks} log={child.log(taskId)} onAnswer={onAnswer}
      inPlan={(label) => taskRefBelow(view.child.node, label)}
      waits={open && placed?.live?.awaitingReason === 'checkpoint' && Boolean(placed.live.checkpoint)}
      actions={placed && childTaskStoppable(view.child, placed.row, { type: placed.task.type, status: placed.now.status }) ? [{ label: 'Stop', message: { type: 'stopChildTask', childId, taskId } }] : []}
      hold={stopped}
      note={gone ?? (open && placed?.row.actions.includes('cancel-resume') ? RESUMES_ITSELF
        : open && stopped !== undefined && <><span>{uiText("Only its subplanner can start it again. Ask it to in its chat.")}</span> <button type="button" className="phone-link" onClick={onAsk}>{uiText("Open its chat")}</button></>)}
      assignment={placed?.task.type === 'ai' && <section aria-label={uiText("Runner and model")}><h3>{uiText("Runner and model")}</h3><TaskAssignmentReadout task={placed.task as Task} /></section>}
    />
  );
}

interface TaskViewProps {
  host: PhoneSessionHost;
  transport: PhoneTransport;
  at: TaskAt;
  /** The plan that holds it, and that plan's run. */
  tasks: readonly SurfaceTask[];
  run: readonly RunTask[];
  log: TaskLogViewHost;
  /** Whether a question of it waits for the person. */
  waits: boolean;
  onAnswer: () => void;
  actions: readonly TaskScreenAction[];
  assignment: ReactNode;
  note?: ReactNode;
  /** Why it is on hold, where the plan's own words for that would name a control it has not got. */
  hold?: string;
  subplanner?: () => void;
  /** What it was asked and handed over is on its way, or did not come. */
  read?: TaskRead;
  onReadAgain?: () => void;
  /** Its number as the whole tree names it. */
  inPlan?: (label: string) => string;
}

/** One task: where it stands, what can be done to it, and its log, its changes or what it was asked and handed over. */
function TaskView({ host, transport, at, tasks, run, log, waits, onAnswer, actions, assignment, note, hold, subplanner, read, onReadAgain, inPlan = (label) => label }: TaskViewProps): JSX.Element {
  const runnerName = useRunnerName();
  const [view, setView] = useState<View>('log');
  const [attempts, setAttempts] = useState<HTMLElement | null>(null);
  const openLink = useCallback((url: string) => { void host.handle({ type: 'openLink', url }); }, [host]);

  const placed = placedIn(at.taskId, tasks, run);
  if (!placed) return <div className="phone-task"><p className="phone-empty">{uiText("This task is no longer in the plan.")}</p></div>;

  const { task, live, now, row } = placed;
  const status = statusOf(row.status);
  const runner = live?.assignedRunner ?? task.assignedRunner;

  return (
    <div className="phone-task">
      <TaskHead
        title={task.title} status={status} line={`${statusLineOf(hold === undefined ? row : { ...row, holdReason: hold }, status, live?.idleSince)}${task.type === 'ai' && runner ? ` · ${runnerName(runner)}` : ''}`}
        onAnswer={waits ? onAnswer : undefined}
        actions={actions} onAction={(action) => { void host.handle(action.message); }} attemptsRef={setAttempts}
        views={<ViewTabs label={uiText("Task")} views={VIEWS} shown={view} onShow={setView} />}
      />
      {note && <p className="phone-notice" role="status">{note}</p>}
      {subplanner && <div className="phone-notice"><button type="button" className="phone-link" onClick={subplanner}>{uiText("Open its subplanner")}</button></div>}
      <div className="phone-view" role="tabpanel" aria-label={VIEWS.find((v) => v.id === view)?.label}>
        {view === 'log' && (
          <TaskLogBridgeContext.Provider value={log}>
            <OpenLinkContext.Provider value={openLink}>
              <TaskLogApp composerLabel={`Message ${inPlan(`#${placed.label}`)}`} onShowCheckpoint={onAnswer} headerIn={attempts} />
            </OpenLinkContext.Provider>
          </TaskLogBridgeContext.Provider>
        )}
        {view === 'changes' && <Changes transport={transport} at={at} settled={now.status} />}
        {view === 'details' && <Details assignment={assignment} task={task} tasks={tasks} onReadFull={() => setView('log')} read={read} onReadAgain={onReadAgain} />}
      </div>
    </div>
  );
}

/** The files a task changed, each opening onto its patch. Read again when the task moves on. */
function Changes({ transport, at, settled }: { transport: DaemonTransport; at: TaskAt; settled: string }): JSX.Element {
  const { sessionId, childId, taskId } = at;
  const [files, setFiles] = useState<TaskFiles>();
  const [reads, setReads] = useState(0);
  useEffect(() => {
    let gone = false;
    void readTaskFiles(transport, { sessionId, childId, taskId }).then((answer) => { if (!gone) setFiles(answer); });
    return () => { gone = true; };
  }, [transport, sessionId, childId, taskId, settled, reads]);
  if (!files) return <LoadingState label={uiText("Reading the changes…")} />;
  if ('error' in files) {
    return <div className="phone-empty" role="alert"><p>{files.error}</p><Button onClick={() => { setFiles(undefined); setReads((n) => n + 1); }}>{uiText("Try again")}</Button></div>;
  }
  if ('nothing' in files) return <p className="phone-empty">{files.nothing}</p>;
  return (
    <div className="phone-scroll">
      {files.note && <p className="phone-notice">{files.note}</p>}
      <ul className="phone-files" aria-label={uiText("Changed files")}>
        {files.files.map((file) => <FileChange key={`${file.repo}\0${file.path}`} file={file} read={() => readFilePatch(transport, at, file)} />)}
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
          ? <span className="phone-file-count">{uiText("binary")}</span>
          : <span className="phone-file-count"><span className="phone-added">+{file.added}</span> <span className="phone-removed">−{file.removed}</span></span>}
      </button>
      {open && (!patch ? <LoadingState inline label={uiText("Reading the file…")} />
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
    <section aria-label={uiText("Runner and model")} aria-busy={asked !== undefined}>
      <h3>{uiText("Runner and model")}</h3>
      {!editable ? <TaskAssignmentReadout task={task} /> : (
        <>
          {options.length > 0 && (
            <SelectField label="Runner" value={runner} disabled={disabled} onPick={(next) => send({ kind: 'runner', runner: next })}>
              {options.map((option) => <RunnerOptionItem key={option.id} runner={option} assigned={task.assignedRunner} />)}
            </SelectField>
          )}
          <ModelFields
            label={uiText("Model")} models={state.modelsByRunner[runner] ?? []} current={model} unassigned={DEFAULT_MODEL_LABEL} disabled={disabled}
            hint={!connected ? uiText("This can be changed once the computer is connected.") : state.runnerDiscoveryErrors[runner]}
            onPick={(assignment) => send({ kind: 'model', assignment })}
          />
        </>
      )}
    </section>
  );
}

/** What a task handed over, and how it was judged. */
export function TaskFacts({ task, tasks, onReadFull }: { task: SurfaceTask; tasks: readonly SurfaceTask[]; onReadFull: () => void }): JSX.Element {
  return (
    <>
      {task.handoff && (
        <section aria-label="Handoff">
          <h3>{uiText('Handoff')}</h3>
          <TaskHandoff handoff={task.handoff} taskName={(id) => titledTaskRefOf(tasks, id)} onReadFull={onReadFull} />
        </section>
      )}
      {task.verdict && (
        <section aria-label={uiText("Verdict")}>
          <h3>{uiText("Verdict")}</h3>
          <p>{verdictSummary(task.verdict)}</p>
          <ul>{task.verdict.checks.map((check) => (
            <li key={check.name}>{checkLabel(check.name)}: {check.skipped ? 'skipped' : check.passed ? 'passed' : 'failed'}{check.detail ? `. ${check.detail}` : ''}</li>
          ))}</ul>
        </section>
      )}
    </>
  );
}

function Details({ assignment, task, tasks, onReadFull, read, onReadAgain }: { assignment: ReactNode; task: SurfaceTask; tasks: readonly SurfaceTask[]; onReadFull: () => void; read?: TaskRead; onReadAgain?: () => void }): JSX.Element {
  if (read) {
    return (
      <div className="phone-scroll phone-details">
        {assignment}
        {read === 'loading' ? <LoadingState label={uiText("Loading the details…")} /> : <div className="phone-empty" role="alert"><p>{uiText("The details did not arrive.")}</p><Button size="lg" onClick={onReadAgain}>{uiText("Try again")}</Button></div>}
      </div>
    );
  }
  return (
    <div className="phone-scroll phone-details">
      {assignment}
      <TaskFacts task={task} tasks={tasks} onReadFull={onReadFull} />
      <section aria-label="Prompt">
        <h3>{task.type === 'script' ? uiText("Script") : 'Prompt'}</h3>
        <pre className="phone-prompt">{task.type === 'script' ? scriptTaskText(task) : task.prompt || task.description}</pre>
      </section>
    </div>
  );
}
