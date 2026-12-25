import React, { useRef, useState } from 'react';
import type { ChildPlanEntry, ChildPlanView, PlanList, PlanListRow, RunTask, Task } from '@ordewell/core';
import { planList, plansUnder, scriptTaskText, walkPlan } from '@ordewell/core/plan-utils';
import type { StatusLook } from '../../design/status';
import type { WebviewToHost } from '../../shared/protocol';
import type { ChildAnswers } from '../childDrafts';
import { childNames } from '../childAttempts';
import { useFocusAfter } from '../focusAfter';
import { planLookOf, planRowLine, planRowLook } from '../planFilter';
import GroupedRows from './GroupedRows';
import { BranchProvider, BranchToggle, PlanBranch } from './PlanBranch';
import { rowKeys, stagesOf } from './PlanCardGroup';
import { cardRowView, firstLine, TaskFold } from './TaskCard';
import TaskSummary from './TaskSummary';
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

/** A child plan's own list, by the rule every plan's is. */
export function childPlanList({ child, plan, run }: ChildPlanView, tree: readonly ChildPlanEntry[]): PlanList<Task> {
  return planList<Task>({ tasks: (plan?.tasks ?? []) as Task[], run, plans: tree, child });
}

/** How its header's bar marks each of its tasks. */
export function childPlanLooks(list: PlanList<Task>): StatusLook[] {
  return list.groups.flatMap(({ rows }) => rows.map(planLookOf));
}

/** A plan this long is drawn whole; a longer one shows what needs an eye and folds the rest, so the conversation stays in reach. */
const SHORT = 8;
/** Of what comes next, a longer plan shows this many. */
const NEXT_TO = 4;

const holdsQuestion = (live: RunTask | undefined): boolean => (live?.awaitingReason === 'checkpoint' && !!live.checkpoint) || !!live?.subtasks.some(holdsQuestion);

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
  list: PlanList<Task>;
  tree: readonly ChildPlanEntry[];
  answers: ChildAnswers;
  post: (message: WebviewToHost) => void;
  onOpen: (childId: string) => void;
  /** Open a plan below at the question it left to the person. */
  onAnswer: (childId: string, taskId: string) => void;
  /** On a phone a tap anywhere on a row opens the task, or its subplanner, on a screen that has what a row's buttons do; and the list, which has a screen and a filter to itself, is drawn whole. */
  onOpenTask?: (task: Task) => void;
}

/** A child plan's tasks, grouped as the main plan's are, or by stage while nothing of it has started; the whole of a long one on request. */
export default function ChildPlanTasks({ view, list, tree, answers, post, onOpen, onAnswer, onOpenTask }: ChildPlanTasksProps) {
  const { child } = view;
  const childId = child.sessionId;
  const [unstarted, setUnstarted] = useState<string | null>(null);
  const [whole, setWhole] = useState(false);
  // Not child.refused: that is a message's refusal, and an answer or a stop opens no turn.
  const answerable = child.state !== 'ended';
  const plan = (view.plan?.tasks ?? []) as Task[];
  const total = [...walkPlan<Task>(plan)].length;
  const long = total > SHORT && !onOpenTask;

  const planOf = new Map(plansUnder(childId, tree).map((entry) => [entry.taskId, entry]));

  const drawTask = (task: Task, place?: PlanListRow<Task>, parent?: { order: number; label: string }): React.ReactNode => {
    const live = findTask(view.run.tasks, task.id);
    const below = task.type === 'delegated' ? planOf.get(task.id) : undefined;
    const look = place && list.started ? planRowLook(place) : undefined;
    const row = place?.row ?? cardRowView(task, live, { tasks: plan, parent });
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
        <TaskSummary task={task} row={row} density="row" idleSince={live?.idleSince} status={look} line={look && place && planRowLine(place, look, live?.idleSince)} chatLabel={`Open chat of #${row.orderLabel} ${task.title}, in ${child.title}`}
          onToggle={onOpenTask && (() => onOpenTask(task))}
          onOpenChat={onOpenTask ? undefined : () => post({ type: 'openChildTaskLog', childId, taskId: task.id })}>
          {place?.asks && <button type="button" className="task-row-action task-row-answer" aria-label={`Answer in ${place.asks.plan.title}`} onClick={() => onAnswer(place.asks!.plan.sessionId, place.asks!.taskId)}>Answer</button>}
          {row.delegated?.stopping && <span className="task-delegated-stopping">{row.delegated.stopping}</span>}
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
      {below && <><BranchToggle plan={below} words /><PlanBranch plan={below} /></>}
      {task.subtasks.length > 0 && <ul className="subtasks">
        {task.subtasks.map((sub) => drawTask(sub, undefined, { order: task.order, label: row.orderLabel }))}
      </ul>}
    </li>;
  };


  const places = list.groups.flatMap(({ rows }) => rows);
  const place = new Map(places.map((one) => [one.task.id, one]));
  const stages = stagesOf(plan);
  const byStage = [...new Set(stages.values())].sort((a, b) => a - b).map((stage) => ({ stage, tasks: plan.filter(({ id }) => stages.get(id) === stage) }));
  const some = long && !whole;
  const keys = (event: React.KeyboardEvent<HTMLElement>): void => rowKeys(event, [], () => undefined);
  const rowsOf = (tasks: readonly Task[]) => <ul className="task-list task-list-rows" onKeyDown={keys}>{tasks.map((task) => drawTask(task, place.get(task.id)))}</ul>;
  return <BranchProvider tree={tree} onOpen={(id, taskId) => { if (taskId === undefined) onOpen(id); else onAnswer(id, taskId); }}>
    {long && <div className="child-plan-tasks-head">
      <h3 className="plan-stage-head">Tasks</h3>
      <button type="button" className="task-row-action" aria-expanded={whole} onClick={() => setWhole(!whole)}>{whole ? 'Show fewer tasks' : `Show all ${total} tasks`}</button>
    </div>}
    {list.started
      ? <GroupedRows list={list} as="ul" open={null} whole={whole} onKeyDown={keys} draw={(one) => drawTask(one.task, one)} {...(some ? { limits: { next: NEXT_TO } } : {})} />
      : some ? rowsOf(byStage.flatMap(({ tasks }) => tasks).filter(({ id }, i) => i < NEXT_TO || holdsQuestion(findTask(view.run.tasks, id))))
        : byStage.map(({ stage, tasks }) => <React.Fragment key={stage}>
          <h3 className="plan-stage-head">Stage {stage}</h3>
          {rowsOf(tasks)}
        </React.Fragment>)}
  </BranchProvider>;
}
