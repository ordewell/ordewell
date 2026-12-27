import { uiText } from '@ordewell/core/plan-utils';
import React from 'react';
import type { Task, TaskRowView } from '@ordewell/core';
import { statusLineOf, statusOf } from '../../design/status';
import { useRowQuestion } from './RowAnswer';
import { cardRowView, type TaskCardRun } from './TaskCard';
import TaskSummary from './TaskSummary';

interface RowAskButtonsProps {
  task: Pick<Task, 'id' | 'title'>;
  row: TaskRowView;
  className?: string;
  /** What it asks, where the form for it opens under the row. */
  question?: string;
  answering: boolean;
  onAnswering: (answering: boolean) => void;
  /** Where what it asks is answered, when that is its chat. */
  onOpenLog?: (taskId: string) => void;
  onRetry?: (taskId: string) => void;
}

/** What a row that needs the person offers for it: one Answer, wherever the answer is given, and a failed task's Retry. */
export function RowAskButtons({ task, row, className = 'task-row-action', question, answering, onAnswering, onOpenLog, onRetry }: RowAskButtonsProps) {
  const act = (does: () => void): React.MouseEventHandler => (event) => { event.stopPropagation(); does(); };
  return <>
    {question !== undefined && <button type="button" className={`${className} task-row-answer`} aria-label={`Answer ${task.title}`} aria-expanded={answering} onClick={act(() => onAnswering(!answering))}>{uiText("Answer")}</button>}
    {question === undefined && onOpenLog && row.chatAvailable && <button type="button" className={`${className} task-row-answer`} aria-label={`Answer ${task.title}`} title={uiText("Open its chat to answer")} onClick={act(() => onOpenLog(task.id))}>{uiText("Answer")}</button>}
    {onRetry && row.status === 'failed' && row.actions.includes('retry') && <button type="button" className={`${className} task-row-retry`} aria-label={`Retry ${task.title}`} onClick={act(() => onRetry(task.id))}>{uiText("Retry")}</button>}
  </>;
}

interface SubTaskRowProps {
  task: Task;
  parent: { order: number; label: string };
  siblings?: Task[];
  run?: TaskCardRun;
  onToggle: () => void;
  onOpenLog?: (taskId: string) => void;
  onRetry?: (taskId: string) => void;
}

/** A subtask under its task's closed row, as every row is drawn: there because it needs the person, or runs. */
export default function SubTaskRow({ task, parent, siblings, run, onToggle, onOpenLog, onRetry }: SubTaskRowProps) {
  const row = cardRowView(task, run, { tasks: siblings, parent });
  const { question, form, open: answering, onOpen: setAnswering } = useRowQuestion(task, run);
  const asks = row.approvals !== null || row.status === 'awaiting';
  const look = row.approvals ? statusOf('awaiting') : statusOf(row.status);
  const answersInChat = asks && question === undefined;
  return <div className="task-row-item task-row-subtask" data-subtask-id={task.id} data-status={look.id}>
    <TaskSummary task={task} row={row} density="row" status={look} line={statusLineOf(row, look, run?.idleSince)} idleSince={run?.idleSince} onToggle={onToggle} expanded={false}
      onOpenChat={onOpenLog && !answersInChat ? () => onOpenLog(task.id) : undefined}>
      <RowAskButtons task={task} row={row} question={question} answering={answering} onAnswering={setAnswering} onOpenLog={answersInChat ? onOpenLog : undefined} onRetry={onRetry} />
    </TaskSummary>
    {form}
  </div>;
}
