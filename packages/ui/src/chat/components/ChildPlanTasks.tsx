import React, { useRef, useState } from 'react';
import type { ChildPlanEntry, ChildPlanView, RunTask, Task, TaskRowView } from '@ordewell/core';
import { scriptTaskText } from '@ordewell/core/plan-utils';
import { statusOf, type StatusId, type StatusLook } from '../../design/status';
import type { WebviewToHost } from '../../shared/protocol';
import type { ChildAnswers } from '../childDrafts';
import { childNames } from '../childAttempts';
import { useFocusAfter } from '../focusAfter';
import { usePlanFilterActive } from '../planFilter';
import { stagesOf } from './PlanCardGroup';
import { cardRowView, firstLine, TaskFold } from './TaskCard';
import TaskSummary, { DelegatedMeta } from './TaskSummary';
import { childTaskStoppable, RESUMES_ITSELF } from '../../host/childTask';
import CheckpointPanel, { type CheckpointDraft } from './CheckpointPanel';

/** A task by id, its subtasks searched too. */
export function findTask<T extends { id: string; subtasks: readonly NoInfer<T>[] }>(tasks: readonly T[], id: string): T | undefined {
  for (const task of tasks) {
    if (task.id === id) return task;
    const found = findTask(task.subtasks, id);
    if (found) return found;
  }
  return undefined;
}

interface AnswerableProps {
  taskId: string;
  title: string;
  question: string;
  delegated: boolean;
  answering: boolean;
  draft: CheckpointDraft;
  onDraft: (draft: CheckpointDraft) => void;
  onAnswer: (answer: 'approve' | 'reject', words?: string) => void;
}

/**
 * Disabled rather than replaced while the answer is out: a refusal has to find
 * the person's words where they left them. A raise is the parent's to give
 * (ADR-0056 M8), so the panel offers none here.
 */
function AnswerableQuestion({ taskId, title, question, delegated, answering, draft, onDraft, onAnswer }: AnswerableProps) {
  const [pausedAt] = useState(() => Date.now());
  return <fieldset className="child-question" disabled={answering} aria-label={`Question on ${title}`}>
    <CheckpointPanel taskId={taskId} taskTitle={title} summary={question} pausedAt={pausedAt} delegated={delegated} raisable={false} draft={draft} onDraft={onDraft}
      onApprove={(words) => onAnswer('approve', words)} onReject={(reason) => onAnswer('reject', reason)} />
  </fieldset>;
}

/** One top-level task of a child plan, as its row reads it now. */
export interface ChildTaskRow {
  task: Task;
  live: RunTask | undefined;
  row: TaskRowView;
  look: StatusLook;
  stage: number;
}

/** The plan's top-level tasks by stage, each stage in the plan's own order. Never "Waiting for merge": a child's work lands in its parent's by itself (ADR-0055), so that merge is not the person's to make. */
export function childTaskRows(plan: Task[], run: readonly RunTask[]): ChildTaskRow[] {
  const stages = stagesOf(plan);
  return plan.map((task): ChildTaskRow => {
    const live = findTask(run, task.id);
    const row = cardRowView(task, live, { tasks: plan });
    return { task, live, row, look: statusOf(row.status), stage: stages.get(task.id)! };
  }).sort((a, b) => a.stage - b.stage);
}

/** A plan this long is drawn whole; a longer one shows at most as many rows and folds the rest, so the conversation stays in reach. */
const SHORT = 8;
/** What comes next fills a longer plan's rows only up to here. */
const NEXT_TO = 4;
const NOT_STARTED = 4;

/** What asks for an eye first. What has ended well asks for none, and is only in the whole list. */
const FIRST: Partial<Record<StatusId, number>> = { 'needs-you': 0, failed: 1, stalled: 2, running: 2, planning: 2, blocked: 3, 'not-started': NOT_STARTED };

const countTasks = (tasks: readonly Task[]): number => tasks.reduce((n, task) => n + 1 + countTasks(task.subtasks), 0);

const asks = (live: RunTask | undefined): boolean => live?.awaitingReason === 'checkpoint' && !!live.checkpoint;
const holdsQuestion = (live: RunTask | undefined): boolean => asks(live) || !!live?.subtasks.some(holdsQuestion);

function firstRows(rows: readonly ChildTaskRow[]): ChildTaskRow[] {
  const ranked = rows.flatMap((row) => {
    // A task whose subtask asks is found by that question.
    const rank = holdsQuestion(row.live) ? 0 : FIRST[row.look.id];
    return rank === undefined ? [] : [{ row, rank }];
  }).sort((a, b) => a.rank - b.rank);
  return ranked.filter(({ row, rank }, i) => i < (rank === NOT_STARTED ? NEXT_TO : SHORT) || holdsQuestion(row.live)).map(({ row }) => row);
}

/** It goes away with what it stopped: the focus stays on the row, on the list where the row has folded away, or on the plan's name. */
function StopButton({ label, className = '', children, onStop }: { label: string; className?: string; children: string; onStop: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  useFocusAfter(button, (own) => [own.closest<HTMLElement>('.child-task'), own.closest<HTMLElement>('.child-plan-tasks'), own.closest('.child-plan-view')?.querySelector<HTMLElement>('h2')]);
  return <button type="button" className={`task-row-action ${className}`.trimEnd()} aria-label={label} ref={button}
    // The second press of a double click would only be told there is nothing left to stop.
    onClick={(event) => { if (event.detail < 2) onStop(); }}>{children}</button>;
}

/** Stops the whole plan, which the host asks about first. */
export function StopPlanButton({ child, post }: { child: ChildPlanEntry; post: (message: WebviewToHost) => void }) {
  if (child.state === 'ended') return null;
  return <StopButton label={`Stop this plan: ${child.title}`} className="child-plan-stop" onStop={() => post({ type: 'stopChildPlan', childId: child.sessionId })}>Stop this plan</StopButton>;
}

interface ChildPlanTasksProps {
  view: ChildPlanView;
  rows: readonly ChildTaskRow[];
  tree: readonly ChildPlanEntry[];
  answers: ChildAnswers;
  post: (message: WebviewToHost) => void;
  onOpen: (childId: string) => void;
  /** On a phone a tap anywhere on a row opens the task, or its subplanner, on a screen that has what a row's buttons do; and the list, which has a screen and a filter to itself, is drawn whole. */
  onOpenTask?: (task: Task) => void;
}

/** A child plan's tasks: a short plan by stage, and a long one by what needs an eye, with the whole of it on request. */
export default function ChildPlanTasks({ view, rows, tree, answers, post, onOpen, onOpenTask }: ChildPlanTasksProps) {
  const { child } = view;
  const childId = child.sessionId;
  const [unstarted, setUnstarted] = useState<string | null>(null);
  const [whole, setWhole] = useState(false);
  // Not child.refused: that is a message's refusal, and an answer or a stop opens no turn.
  const answerable = child.state !== 'ended';
  const plan = (view.plan?.tasks ?? []) as Task[];
  const total = countTasks(plan);
  const filtered = usePlanFilterActive();
  const long = total > SHORT && !onOpenTask;

  const drawTask = (task: Task, parent?: { order: number; label: string }): React.ReactNode => {
    const own = parent ? undefined : rows.find((one) => one.task === task);
    const live = own ? own.live : findTask(view.run.tasks, task.id);
    const row = own?.row ?? cardRowView(task, live, { tasks: plan, parent });
    const status = live?.status ?? task.status;
    // Its resume is the root user's to cancel, so a task that waits one out takes no stop here.
    const resumes = answerable && row.actions.includes('cancel-resume');
    const stoppable = childTaskStoppable(child, row, { type: task.type, status });
    const question = live?.awaitingReason === 'checkpoint' ? live.checkpoint : undefined;
    // A retried task keeps its ended child alongside the fresh one: both read.
    const descendants = task.type === 'delegated' ? tree.filter((entry) => entry.parent === childId && entry.taskId === task.id) : [];
    const names = childNames(descendants, live ?? task);
    return <li className="child-task" key={task.id} data-child-task={task.id} tabIndex={-1}>
      <div className="task-with-controls-top task-row-item"><div className={`task-card task-${task.type} task-row-card`}>
        <TaskSummary task={task} row={row} density="row" idleSince={live?.idleSince} chatLabel={`Open chat of #${row.orderLabel} ${task.title}, in ${child.title}`}
          onToggle={onOpenTask && (() => onOpenTask(task))}
          onOpenChat={onOpenTask ? undefined : () => post({ type: 'openChildTaskLog', childId, taskId: task.id })}>
          <DelegatedMeta delegated={row.delegated} />
          {!onOpenTask && <>
          {descendants.map((entry, i) =>
            <button type="button" className="task-row-action" key={entry.sessionId} data-opens={entry.sessionId} aria-label={`Open subplanner: ${names[i]}`} onClick={() => onOpen(entry.sessionId)}>
              {/* One child needs no telling apart: the row beside it has its name and its state. */}
              {descendants.length > 1 ? `Open subplanner: ${names[i]}` : 'Open subplanner'}
            </button>)}
          {task.type === 'delegated' && descendants.length === 0 && <button type="button" className="task-row-action" onClick={() => setUnstarted(task.id)}>Open subplanner</button>}
          {stoppable && <StopButton label={`Stop #${row.orderLabel} ${task.title}, in ${child.title}`} onStop={() => post({ type: 'stopChildTask', childId, taskId: task.id })}>
            {descendants.some((entry) => entry.state !== 'ended') ? 'Stop…' : 'Stop'}
          </StopButton>}
          </>}
        </TaskSummary>
        {resumes && <p className="child-task-note">{RESUMES_ITSELF}</p>}
        {row.failure && <p className="task-failure-peek">{row.failure}</p>}
        {task.type === 'delegated' && descendants.length === 0 && unstarted === task.id && <p className="child-task-note">No child plan has started.</p>}
        {/* Its subplanner's mandate approves it, not the user, so this is where the user can read it (ADR-0056 M9). */}
        {task.type === 'script' && <TaskFold label="Script" className="task-fold-script" preview={firstLine(scriptTaskText(task))}><pre className="task-script-body" aria-label="Script body">{scriptTaskText(task)}</pre></TaskFold>}
        {question && (answerable
          ? <AnswerableQuestion key={question} taskId={task.id} title={task.title} question={question} delegated={task.type === 'delegated'} answering={answers.out(task.id)} draft={answers.draft(task.id, question)} onDraft={(draft) => answers.edit(task.id, question, draft)} onAnswer={(answer, words) => { answers.give(task.id, { question, answer, words }); }} />
          : <p className="child-task-note">{question}</p>)}
      </div></div>
      {task.subtasks.length > 0 && <ul className="subtasks">
        {task.subtasks.map((sub) => drawTask(sub, { order: task.order, label: row.orderLabel }))}
      </ul>}
    </li>;
  };


  const byStage = [...new Set(rows.map(({ stage }) => stage))].map((stage) => ({ stage, tasks: rows.filter((row) => row.stage === stage) }));
  const list = (shown: readonly ChildTaskRow[]) => <ul className="task-list task-list-rows">{shown.map(({ task }) => drawTask(task))}</ul>;
  return <>
    {long && <div className="child-plan-tasks-head">
      <h3 className="plan-stage-head">Tasks</h3>
      <button type="button" className="task-row-action" aria-expanded={whole} onClick={() => setWhole(!whole)}>{whole ? 'Show fewer tasks' : `Show all ${total} tasks`}</button>
    </div>}
    {/* Under a filter a stage is no place any more: one list. */}
    {filtered ? list(rows) : long && !whole ? list(firstRows(rows)) : byStage.map(({ stage, tasks }) => <React.Fragment key={stage}>
      <h3 className="plan-stage-head">Stage {stage}</h3>
      {list(tasks)}
    </React.Fragment>)}
  </>;
}
