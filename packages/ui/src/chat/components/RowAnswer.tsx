import React, { createContext, useContext, useState } from 'react';
import type { CheckpointAnswerKind, RunTask, Task } from '@ordewell/core';
import type { AnswerDraft, ChildAnswers } from '../childDrafts';
import CheckpointPanel from './CheckpointPanel';
import type { EscalationGuide } from './EscalationGuideParts';

/** What the rows of the session's own plan answer with: the drafts and the answers on their way, kept above the rows so neither goes with one. */
export interface RowAnswers extends Pick<ChildAnswers, 'draft' | 'edit' | 'refusal'> {
  give: (...given: Parameters<ChildAnswers['give']>) => void;
  /** Answered here, though the run still carries the question: its form stays shut, unless the answer is refused. */
  given: (taskId: string, question: string) => boolean;
  /** Its question is a subplanner's, whose answer takes words and a raise of its budget (ADR-0056 M5, M8). */
  delegated: (taskId: string) => boolean;
  /** The waiting list's plain words for a task's question, where the daemon sent them. */
  guide: (taskId: string) => EscalationGuide | undefined;
}

export const RowAnswersContext = createContext<RowAnswers | null>(null);

/** What a task waiting at a checkpoint asks. */
export function questionOf(task: Pick<Task, 'awaitingReason' | 'status'>, run: Pick<RunTask, 'checkpoint'> & Partial<Pick<RunTask, 'status' | 'awaitingReason' | 'atLimit'>> | undefined): string | undefined {
  const waits = (run?.status ?? task.status) === 'awaiting_user' && (run?.awaitingReason ?? task.awaitingReason) === 'checkpoint';
  return waits ? run?.checkpoint || undefined : undefined;
}

interface AnswerableProps {
  taskId: string;
  title: string;
  question: string;
  delegated: boolean;
  /** Asked at the person's own token limit (ADR-0056 M5). */
  atLimit?: boolean;
  /** Off below the root, where a raise is the plan's above to give (ADR-0056 M8). */
  raisable?: boolean;
  /** Its answer is out. */
  answering: boolean;
  /** Why the last answer was not taken. */
  refusal?: string;
  draft: AnswerDraft;
  onDraft: (draft: AnswerDraft) => void;
  guide?: EscalationGuide;
  onAnswer: (answer: CheckpointAnswerKind, words?: string, raiseTokens?: number) => void;
}

/** A task's question with its answers, on its own row. Disabled rather than replaced while the answer is out: a refusal has to find the person's words where they left them. */
export function AnswerableQuestion({ taskId, title, question, delegated, atLimit, raisable = true, answering, refusal, draft, onDraft, guide, onAnswer }: AnswerableProps) {
  return <fieldset className="child-question" disabled={answering} aria-label={`Question on ${title}`} onClick={(event) => event.stopPropagation()}>
    {refusal && <p className="child-question-refusal" role="alert">Not answered: {refusal}</p>}
    <CheckpointPanel taskId={taskId} summary={question} delegated={delegated} atLimit={atLimit} raisable={raisable} draft={draft} onDraft={onDraft} guide={guide}
      onApprove={(words, raiseTokens) => onAnswer('approve', words, raiseTokens)} onReply={(words) => onAnswer('reply', words)} onReject={(reason) => onAnswer('reject', reason)} />
  </fieldset>;
}

/** A row's question, and the form for it while that is open. */
export interface RowQuestion {
  /** Absent once it is answered. */
  question: string | undefined;
  open: boolean;
  onOpen: (open: boolean) => void;
  form: React.ReactNode;
}

/**
 * What a row of the session's own plan asks. The form opens on Answer, with
 * its card, and by itself where it holds words the person has not got through
 * or its answer was refused: that must not wait behind a button.
 */
export function useRowQuestion(task: Pick<Task, 'id' | 'title' | 'awaitingReason' | 'status'>, run: Parameters<typeof questionOf>[1], expanded = false): RowQuestion {
  const answers = useContext(RowAnswersContext);
  const [chosen, onOpen] = useState<boolean | null>(null);
  const question = questionOf(task, run);
  if (!answers || question === undefined || answers.given(task.id, question)) return { question: undefined, open: false, onOpen, form: null };
  const draft = answers.draft(task.id, question);
  const refusal = answers.refusal(task.id, question);
  const open = expanded || (chosen ?? Boolean(refusal || draft.words || draft.reason || draft.raise || draft.rejecting));
  return {
    question, open, onOpen,
    form: open && <AnswerableQuestion key={question} taskId={task.id} title={task.title} question={question} delegated={answers.delegated(task.id)} atLimit={run?.atLimit === true} answering={false} refusal={refusal} guide={answers.guide(task.id)}
      draft={draft} onDraft={(next) => answers.edit(task.id, question, next)}
      // That it was shut once is over with this answer: its refusal opens it.
      onAnswer={(answer, words, raiseTokens) => { if (chosen === false) onOpen(null); answers.give(task.id, { question, answer, words, raiseTokens }); }} />,
  };
}
