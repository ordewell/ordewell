import React, { useEffect, useRef, useState } from 'react';
import type { ChildPlanEntry, ChildPlanView, DisplayBlock, RunTask, SurfaceTask, Task } from '@ordewell/core';
import { planProgressCount, scriptTaskText } from '@ordewell/core/plan-utils';
// By path, as the plan list draws it: chat stays free of Lucide.
import { StatusIndicator, statusOf } from '../../design/status';
import { patchedBlocks, type PatchedView } from '../../shared/conversationPatch';
import type { WebviewToHost } from '../../shared/protocol';
import type { ChildAnswers, ChildComposer, Undelivered, UndeliveredPart, UndeliveredWords } from '../childDrafts';
import { childNames, type ChildOwner } from '../childAttempts';
import { ConversationBlocks } from './ChatMessage';
import { stagesOf } from './PlanCardGroup';
import PlanHeader, { goalTitle } from './PlanHeader';
import { cardRowView } from './TaskCard';
import TaskSummary, { DelegatedMeta } from './TaskSummary';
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

/** The questions this plan draws a form for, as task id and question: a refused answer to any other has no form to return to. */
function offeredQuestions(plan: ChildPlanView['plan'], run: readonly RunTask[]): Set<string> {
  const offered = new Set<string>();
  const walk = (tasks: readonly SurfaceTask[]) => {
    for (const task of tasks) {
      const live = findTask(run, task.id);
      if (live?.awaitingReason === 'checkpoint' && live.checkpoint) offered.add(JSON.stringify([task.id, live.checkpoint]));
      walk(task.subtasks);
    }
  };
  walk(plan?.tasks ?? []);
  return offered;
}

/** A question to go and answer elsewhere, marked as every row that needs the person is. */
function WaitingQuestion({ onOpen, children }: { onOpen: () => void; children: React.ReactNode }) {
  return <button type="button" className="child-waiting" onClick={onOpen}>
    <span aria-hidden="true"><StatusIndicator status="needs-you" size={14} /></span>
    <span>{children}</span>
  </button>;
}

/**
 * Where the tree is waiting on a person. A child's questions stay out of the
 * root inbox (ADR-0055 D20), and a depth-2 one has no row in the root's plan at
 * all, so this is how it is found without opening each child in turn.
 */
export function ChildQuestions({ tree, current, onOpen }: { tree: readonly ChildPlanEntry[]; current?: string; onOpen: (childId: string) => void }) {
  const waiting = tree.filter((entry) => entry.sessionId !== current && entry.checkpoints?.length);
  if (waiting.length === 0) return null;
  return <div className="child-questions" role="region" aria-label="Questions in subplanners">
    {waiting.map((entry) => <WaitingQuestion key={entry.sessionId} onOpen={() => onOpen(entry.sessionId)}>A question waits in {entry.title}</WaitingQuestion>)}
  </div>;
}

/** The child plans of one delegated task, to pick from. It takes the focus, which also scrolls it into view from a row far down the plan. */
export function ChildChoice({ entries, owner, onOpen, onClose }: { entries: readonly ChildPlanEntry[]; owner: ChildOwner; onOpen: (childId: string) => void; onClose: () => void }) {
  const region = useRef<HTMLDivElement>(null);
  useEffect(() => { region.current?.focus(); }, []);
  const names = childNames(entries, owner);
  return <div className="child-choice" role="region" aria-label="Subplanner sessions" tabIndex={-1} ref={region}>
    <button type="button" className="task-row-action" onClick={onClose}>Close</button>
    {entries.map((entry, i) => <button type="button" className="task-row-action" key={entry.sessionId} onClick={() => onOpen(entry.sessionId)}>{names[i]}</button>)}
    {entries.length === 0 && <p>No child plan has started.</p>}
  </div>;
}

const LABELS: Record<UndeliveredPart, Record<UndeliveredWords['field'], string>> = {
  refused: { words: 'Your answer:', reason: 'Your rejection reason:', raise: 'Your raise (tokens):' },
  unsent: { words: 'Your answer, not sent:', reason: 'Your rejection reason, not sent:', raise: 'Your raise (tokens), not sent:' },
};

/**
 * What a person wrote to questions that have no form left to return to. Two
 * lists, because the words that went to the host and were refused are not the
 * words that were only typed, and a person must be able to trust which is which.
 */
export function UndeliveredAnswers({ items, onDismiss, named = false }: { items: readonly Undelivered[]; onDismiss: (item: Undelivered, part: UndeliveredPart) => void; named?: boolean }) {
  const part = (kind: UndeliveredPart, heading: string) => {
    const shown = items.filter((item) => item[kind] !== undefined);
    if (shown.length === 0) return null;
    return <section aria-label={heading}>
      <h3>{heading}</h3>
      {shown.map((item) => {
        const refused = kind === 'refused' ? item.refused : undefined;
        const words = refused?.words ?? item.unsent ?? [];
        return <div className="child-undelivered" key={JSON.stringify([item.childId, item.taskId, item.question])}>
          {named && <p>{item.title}</p>}
          <p>Question:</p>
          <blockquote>{item.question}</blockquote>
          {words.map(({ field, text }) => <React.Fragment key={field}><p>{LABELS[kind][field]}</p><blockquote>{text}</blockquote></React.Fragment>)}
          {refused && <p>{refused.error}</p>}
          <button type="button" className="task-row-action" onClick={() => onDismiss(item, kind)}>Dismiss</button>
        </div>;
      })}
    </section>;
  };
  return <>{part('refused', 'Answers not delivered')}{part('unsent', 'Words not sent')}</>;
}

/** Whose news it is: a panel shows only its own, and an empty id is nobody's in particular. */
export interface ChildNotice { childId: string; message: string }

export const NO_CHILD_NOTICE: ChildNotice = { childId: '', message: '' };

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

/** The plans between the root and this child, outermost first; `whole` is false where the tree has not been told of one yet. */
function plansAbove(child: ChildPlanEntry, tree: readonly ChildPlanEntry[]): { above: ChildPlanEntry[]; whole: boolean } {
  const above: ChildPlanEntry[] = [];
  let at = child;
  while (at.depth > 1) {
    const parent = tree.find((entry) => entry.sessionId === at.parent);
    if (!parent || above.includes(parent)) return { above, whole: false };
    above.unshift(parent);
    at = parent;
  }
  return { above, whole: true };
}

/**
 * The conversation opening on the goal. A subplanner is given its goal as its
 * first message, so the goal is drawn as that message until it arrives, and
 * never a second time beside it.
 */
function withGoal(blocks: DisplayBlock[], goal: string | undefined): DisplayBlock[] {
  const text = goal?.trim();
  if (!text) return blocks;
  const first = blocks.find((block) => block.type === 'message' && block.role === 'user');
  if (first?.type === 'message' && first.text.includes(text)) return blocks;
  return [{ type: 'message', id: 'child-goal', role: 'user', text, streaming: false }, ...blocks];
}

/** The planner's composer, for a child: Enter sends and Shift+Enter takes a new line. A child takes words alone, so no commands and no files. */
function ChildMessageBox({ composer }: { composer: ChildComposer }) {
  return <form className="chat-input child-plan-message" onSubmit={(event) => { event.preventDefault(); composer.send(); }}>
    <div className="chat-input-wrapper"><div className="chat-input-inner"><div className="chat-input-row">
      <textarea aria-label="Message subplanner" placeholder="Message the subplanner…" rows={2} value={composer.text}
        onChange={(event) => composer.write(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          composer.send();
        }} />
      <button type="submit" className="send-btn" aria-label="Send" title="Send (Enter)" disabled={composer.sending || !composer.text.trim()}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M2 8L14 2L8 14L6.5 9.5L2 8Z" fill="currentColor" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        </svg>
      </button>
    </div></div></div>
  </form>;
}

interface ChildPlanPanelProps {
  view: ChildPlanView;
  tree: readonly ChildPlanEntry[];
  conversation: PatchedView;
  notice: ChildNotice;
  composer: ChildComposer;
  answers: ChildAnswers;
  /** The root plan's own waiting question, kept in reach while a child is read. */
  rootQuestion?: string;
  post: (message: WebviewToHost) => void;
  /** The session's own goal: the name of the plan above a first-level child. */
  rootGoal?: string;
  onOpen: (childId: string) => void;
  onBack: () => void;
  onRoot: () => void;
  onRootQuestion: () => void;
}

/** One child plan. App keys it by session, so another child starts clean, and holds what is written or answered to it. */
export default function ChildPlanPanel({ view, tree, conversation, notice, composer, answers, rootQuestion, rootGoal, post, onOpen, onBack, onRoot, onRootQuestion }: ChildPlanPanelProps) {
  const { child } = view;
  const childId = child.sessionId;
  const [unstarted, setUnstarted] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const tasks = useRef<HTMLElement>(null);
  // Not child.refused: that is a message's refusal, and an answer opens no turn.
  const answerable = child.state !== 'ended';

  useEffect(() => { heading.current?.focus(); }, []);

  // An ended child offers no form, so what was refused to it has none to return to.
  const offered = answerable ? offeredQuestions(view.plan, view.run.tasks) : new Set<string>();
  const undelivered = answers.undelivered((taskId, question) => offered.has(JSON.stringify([taskId, question])));

  const plan = (view.plan?.tasks ?? []) as Task[];
  const stages = stagesOf(plan);
  const planned = [...plan].sort((a, b) => stages.get(a.id)! - stages.get(b.id)! || a.order - b.order);
  const byStage = [...new Set(stages.values())].sort((a, b) => a - b)
    .map((stage) => ({ stage, tasks: planned.filter((task) => stages.get(task.id) === stage) }));

  const drawTask = (task: Task, parent?: { order: number; label: string }): React.ReactNode => {
    const live = findTask(view.run.tasks, task.id);
    const row = cardRowView(task, live, { tasks: plan, parent });
    const question = live?.awaitingReason === 'checkpoint' ? live.checkpoint : undefined;
    // A retried task keeps its ended child alongside the fresh one: both read.
    const descendants = task.type === 'delegated' ? tree.filter((entry) => entry.parent === childId && entry.taskId === task.id) : [];
    const names = childNames(descendants, live ?? task);
    return <li className="child-task" key={task.id}>
      <div className="task-with-controls-top task-row-item"><div className={`task-card task-${task.type} task-row-card`}>
        <TaskSummary task={task} row={row} density="row" idleSince={live?.idleSince}
          onOpenChat={() => post({ type: 'openChildTaskLog', childId, taskId: task.id })}>
          <DelegatedMeta delegated={row.delegated} />
          {descendants.map((entry, i) =>
            <button type="button" className="task-row-action" key={entry.sessionId} aria-label={`Open subplanner: ${names[i]}`} onClick={() => onOpen(entry.sessionId)}>
              {/* One child needs no telling apart: the row beside it has its name and its state. */}
              {descendants.length > 1 ? `Open subplanner: ${names[i]}` : 'Open subplanner'}
            </button>)}
          {task.type === 'delegated' && descendants.length === 0 && <button type="button" className="task-row-action" onClick={() => setUnstarted(task.id)}>Open subplanner</button>}
        </TaskSummary>
        {row.failure && <p className="task-failure-peek">{row.failure}</p>}
        {task.type === 'delegated' && descendants.length === 0 && unstarted === task.id && <p className="child-task-note">No child plan has started.</p>}
        {/* Its subplanner's mandate approves it, not the user, so this is where the user can read it (ADR-0056 M9). */}
        {task.type === 'script' && <pre className="task-script-body" aria-label="Script body">{scriptTaskText(task)}</pre>}
        {question && (answerable
          ? <AnswerableQuestion key={question} taskId={task.id} title={task.title} question={question} delegated={task.type === 'delegated'} answering={answers.out(task.id)} draft={answers.draft(task.id, question)} onDraft={(draft) => answers.edit(task.id, question, draft)} onAnswer={(answer, words) => { answers.give(task.id, { question, answer, words }); }} />
          : <p className="child-task-note">{question}</p>)}
      </div></div>
      {task.subtasks.length > 0 && <ul className="subtasks">
        {[...task.subtasks].sort((a, b) => a.order - b.order).map((sub) => drawTask(sub, { order: task.order, label: row.orderLabel }))}
      </ul>}
    </li>;
  };

  // Never "Waiting for merge": a child's work lands in its parent's by itself (ADR-0055), so that merge is not the person's to make.
  const looks = planned.map((task) => statusOf(cardRowView(task, findTask(view.run.tasks, task.id), { tasks: plan }).status));
  const progress = planProgressCount<Task | RunTask>(view.run.tasks.length > 0 ? view.run.tasks : plan);
  const { above, whole } = plansAbove(child, tree);
  const rootTitle = goalTitle(rootGoal);
  const parentTitle = child.depth <= 1 ? rootTitle : above.at(-1)?.title;
  const crumbs = [
    ...(whole && rootTitle ? [{ id: '', title: rootTitle, go: onRoot }] : []),
    ...above.map((entry) => ({ id: entry.sessionId, title: entry.title, go: () => onOpen(entry.sessionId) })),
  ];

  // A mouse selection in the panel must not fall to <body>, where VS Code
  // 1.143 refocuses the last-focused composer before a copy (see App.tsx).
  // The scroller is its own target, so arrow keys and Page Down still move it
  // after a click, and it holds the heading that takes the focus on opening.
  return <div className="chat-container child-plan-view" tabIndex={-1}>
    <div className="child-plan-scroll" tabIndex={-1}>
      <nav className="child-plan-nav" aria-label="Subplanner navigation">
        <button type="button" className="task-row-action child-plan-back" aria-label={`Back to ${parentTitle ?? 'parent'}`} onClick={onBack}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m12 19-7-7 7-7M19 12H5" /></svg>
          Back
        </button>
        {crumbs.length > 0 && <ol className="child-plan-crumbs">
          {crumbs.map((crumb) => <li key={crumb.id}><button type="button" title={crumb.title} onClick={crumb.go}>{crumb.title}</button></li>)}
        </ol>}
      </nav>
      {rootQuestion && <div className="child-questions"><WaitingQuestion onOpen={onRootQuestion}>A question awaits: {rootQuestion}</WaitingQuestion></div>}
      <ChildQuestions tree={tree} current={childId} onOpen={onOpen} />
      <header className="child-plan-head">
        <div className="child-plan-title">
          <h2 ref={heading} tabIndex={-1}>{child.title}</h2>
          {progress.total > 0 && <span className="child-plan-count">{progress.done} of {progress.total} done</span>}
        </div>
        {planned.length > 0 && <PlanHeader looks={looks} />}
      </header>
      <section className="child-plan-tasks" ref={tasks} tabIndex={-1} aria-label="Tasks">
        {byStage.map(({ stage, tasks: staged }) => <React.Fragment key={stage}>
          <h3 className="plan-stage-head">Stage {stage}</h3>
          <ul className="task-list task-list-rows">{staged.map((task) => drawTask(task))}</ul>
        </React.Fragment>)}
        {planned.length === 0 && <p className="plan-list-empty">{child.state === 'working' ? 'The planner is drafting the plan.' : child.state === 'ended' ? 'It ended without a plan.' : 'No plan yet.'}</p>}
      </section>
      <UndeliveredAnswers items={undelivered} onDismiss={(item, part) => answers.dismiss(item.taskId, item.question, part)} />
      <section className="child-plan-conversation" aria-label="Conversation">
        <h3 className="plan-stage-head">Conversation</h3>
        <ConversationBlocks blocks={withGoal(patchedBlocks(conversation), view.goal)} onShowPlan={() => tasks.current?.focus()} />
      </section>
    </div>
    {child.state === 'working' && <div className="chat-msg-working"><span className="chat-msg-spinner" aria-hidden="true" /> Working&hellip;</div>}
    {(!notice.childId || notice.childId === childId) && notice.message && <p className="child-plan-notice" role="status">{notice.message}</p>}
    {child.state === 'ended' ? <p className="child-plan-closed"><strong>View only</strong><span>: this subplanner has ended.</span></p>
      : child.refused ? <p className="child-plan-closed">{child.refused}</p>
        : <ChildMessageBox composer={composer} />}
  </div>;
}
