import { uiText } from '@ordewell/core/plan-utils';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { ChildPlanEntry, ChildPlanView, DisplayBlock, RunTask, SurfaceTask, Task, TreePlanRow } from '@ordewell/core';
import { spendCount, planProgressCount } from '@ordewell/core/plan-utils';
// By path, as the plan list draws it: chat stays free of Lucide.
import { StatusIndicator } from '../../design/status';
import { patchedBlocks, type PatchedView } from '../../shared/conversationPatch';
import type { WebviewToHost } from '../../shared/protocol';
import type { ChildAnswers, ChildComposer, Undelivered, UndeliveredPart, UndeliveredWords } from '../childDrafts';
import { isBuiltinSlashCommand } from '../../shared/slashCommands';
import { MESSAGE_OR_COMMANDS, useFittingPlaceholder } from '../fittingPlaceholder';
import { fromKeyboard, type SkillEntry } from '../slashSuggestions';
import { useTouch } from '../touch';
import { useCommandList } from './CommandList';
import { childNames, type ChildOwner } from '../childAttempts';
import { ConversationBlocks } from './ChatMessage';
import ChildPlanTasks, { childPlanList, childPlanLooks, findTask, StopPlanButton } from './ChildPlanTasks';
import PlanHeader, { goalTitle } from './PlanHeader';

/** The questions this plan draws a form for, as task id and question: a refused answer to any other has no form to return to. */
export function offeredQuestions(plan: ChildPlanView['plan'], run: readonly RunTask[]): Set<string> {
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
 * Where the tree waits on a person: a question its subplanner read and left,
 * never one it is still on (ADR-0053). `listed` are the plans whose waits
 * Needs you already lists on the same screen, which are not said twice.
 */
export function ChildQuestions({ tree, current, listed, onOpen }: { tree: readonly ChildPlanEntry[]; current?: string; listed?: ReadonlySet<string>; onOpen: (childId: string) => void }) {
  const waiting = tree.filter((entry) => entry.sessionId !== current && !listed?.has(entry.sessionId) && entry.leftToPerson?.length);
  if (waiting.length === 0) return null;
  return <div className="child-questions" role="region" aria-label={uiText("Questions in subplanners")}>
    {waiting.map((entry) => <WaitingQuestion key={entry.sessionId} onOpen={() => onOpen(entry.sessionId)}>{uiText("A question waits in")} {entry.title}</WaitingQuestion>)}
  </div>;
}

/** The child plans of one delegated task, to pick from. It takes the focus, which also scrolls it into view from a row far down the plan. */
export function ChildChoice({ entries, owner, onOpen, onClose }: { entries: readonly ChildPlanEntry[]; owner: ChildOwner; onOpen: (childId: string) => void; onClose: () => void }) {
  const region = useRef<HTMLDivElement>(null);
  useEffect(() => { region.current?.focus(); }, []);
  const names = childNames(entries, owner);
  return <div className="child-choice" role="region" aria-label={uiText("Subplanner sessions")} tabIndex={-1} ref={region}>
    <button type="button" className="task-row-action" onClick={onClose}>{uiText("Close")}</button>
    {entries.map((entry, i) => <button type="button" className="task-row-action" key={entry.sessionId} onClick={() => onOpen(entry.sessionId)}>{names[i]}</button>)}
    {entries.length === 0 && <p>{uiText("No child plan has started.")}</p>}
  </div>;
}

const LABELS: Record<UndeliveredPart, Record<UndeliveredWords['field'], string>> = {
  refused: { words: uiText('Your answer:'), reason: uiText('Your rejection reason:'), raise: uiText('Your raise (tokens):') },
  unsent: { words: uiText('Your answer, not sent:'), reason: uiText('Your rejection reason, not sent:'), raise: uiText('Your raise (tokens), not sent:') },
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
          <p>{uiText("Question:")}</p>
          <blockquote>{item.question}</blockquote>
          {words.map(({ field, text }) => <React.Fragment key={field}><p>{LABELS[kind][field]}</p><blockquote>{text}</blockquote></React.Fragment>)}
          {refused && <p>{refused.error}</p>}
          <button type="button" className="task-row-action" onClick={() => onDismiss(item, kind)}>{uiText("Dismiss")}</button>
        </div>;
      })}
    </section>;
  };
  return <>{part('refused', uiText('Answers not delivered'))}{part('unsent', uiText('Words not sent'))}</>;
}

/** Whose news it is: a panel shows only its own, and an empty id is nobody's in particular. */
export interface ChildNotice {
  childId: string;
  message: string;
  /** The words or the answer that did not go, for a surface that keeps this until they do. */
  about?: string;
}

export const NO_CHILD_NOTICE: ChildNotice = { childId: '', message: '' };

/** The plans between the root and this child, outermost first; `whole` is false where the tree has not been told of one yet. */
export function plansAbove(child: ChildPlanEntry, tree: readonly ChildPlanEntry[]): { above: ChildPlanEntry[]; whole: boolean } {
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
export function withGoal(blocks: DisplayBlock[], goal: string | undefined): DisplayBlock[] {
  const text = goal?.trim();
  if (!text) return blocks;
  const first = blocks.find((block) => block.type === 'message' && block.role === 'user');
  if (first?.type === 'message' && first.text.includes(text)) return blocks;
  return [{ type: 'message', id: 'child-goal', role: 'user', text, streaming: false }, ...blocks];
}

/** What the plan spent and has left, and what it cannot go on without. The words after "Waits for" may be an author's, so they are text and nothing else. */
export function PlanFacts({ row }: { row: TreePlanRow }) {
  if (!row.tokens && !row.waitsFor) return null;
  return <div className="child-plan-facts">
    {row.tokens && <p>{spendCount(row.tokens.spent, row.tokens.estimated)} {uiText("tokens spent,")} {spendCount(row.tokens.left, row.tokens.estimated)} {uiText("left")}</p>}
    {row.waitsFor && <p>{uiText("Waits for")} {row.waitsFor}</p>}
  </div>;
}

/** The planner's composer, for a child: Enter sends and Shift+Enter takes a new line, and on a phone Return does. A child takes words alone, so no commands and no files. */
export function ChildMessageBox({ composer, title }: { composer: ChildComposer; title: string }) {
  const touch = useTouch();
  const field = useRef<HTMLTextAreaElement>(null);
  const skills = touch?.childSkills ?? NO_SKILLS;
  const { list, follow } = useCommandList({ text: composer.text, write: composer.write, field, skills });
  const placeholder = useFittingPlaceholder(field, skills.length > 0 ? MESSAGE_OR_COMMANDS : undefined, uiText('Message this subplanner…'));
  const [refused, setRefused] = useState('');
  const send = () => {
    const typed = fromKeyboard(composer.text);
    if (touch?.answerInChild && isBuiltinSlashCommand(typed)) setRefused(touch.answerInChild(typed));
    else composer.send();
  };
  return <form className="chat-input child-plan-message" onSubmit={(event) => { event.preventDefault(); send(); }}>
    {touch && list}
    {refused && <p className="task-command-error" role="alert">{refused}</p>}
    <div className="chat-input-wrapper"><div className="chat-input-inner"><div className="chat-input-row">
      <textarea ref={field} aria-label={uiText("Message subplanner")} placeholder={touch ? placeholder : uiText('Message {title}…', { title })} rows={touch ? 1 : 2} value={composer.text}
        onChange={(event) => { setRefused(''); composer.write(event.target.value); follow(event.target); }}
        onSelect={(event) => follow(event.currentTarget)}
        onKeyDown={(event) => {
          if (touch || event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          send();
        }} />
      <button type="submit" className="send-btn" aria-label={uiText("Send")} title={uiText("Send (Enter)")} disabled={composer.sending || !composer.text.trim()}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M2 8L14 2L8 14L6.5 9.5L2 8Z" fill="currentColor" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        </svg>
      </button>
    </div></div></div>
  </form>;
}

const NO_SKILLS: readonly SkillEntry[] = [];

/** What to land on in a plan: the button of the child a person came back from, or a task they were sent to. */
export interface PanelLanding { opens?: string; task?: string }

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
  /** Where the focus goes once the plan is drawn; its heading, where nothing here says or it is not on screen. */
  land?: PanelLanding;
  /** The plans whose waits Needs you lists within reach of this panel. */
  listed?: ReadonlySet<string>;
  /** `from` is the child under it that a person goes up from. */
  onOpen: (childId: string, from?: string) => void;
  /** Open a plan below at the question it left to the person. */
  onAnswer: (childId: string, taskId: string) => void;
  onBack: () => void;
  onRoot: () => void;
  onRootQuestion: () => void;
}

/** One child plan. App keys it by session, so another child starts clean, and holds what is written or answered to it. */
export default function ChildPlanPanel({ view, tree, conversation, notice, composer, answers, rootQuestion, rootGoal, land, listed, post, onOpen, onAnswer, onBack, onRoot, onRootQuestion }: ChildPlanPanelProps) {
  const { child } = view;
  const childId = child.sessionId;
  const heading = useRef<HTMLHeadingElement>(null);
  const tasks = useRef<HTMLElement>(null);
  // Not child.refused: that is a message's refusal, and an answer opens no turn.
  const answerable = child.state !== 'ended';

  useEffect(() => {
    const marked = [...tasks.current?.querySelectorAll<HTMLElement>('[data-opens], [data-child-task]') ?? []];
    (marked.find(({ dataset }) => (land?.task === undefined ? land?.opens !== undefined && dataset.opens === land.opens : dataset.childTask === land.task)) ?? heading.current)?.focus();
  }, [land]);

  // An ended child offers no form, so what was refused to it has none to return to.
  const offered = answerable ? offeredQuestions(view.plan, view.run.tasks) : new Set<string>();
  const undelivered = answers.undelivered((taskId, question) => offered.has(JSON.stringify([taskId, question])));

  const plan = (view.plan?.tasks ?? []) as Task[];
  const list = useMemo(() => childPlanList(view, tree), [view, tree]);
  const progress = planProgressCount<Task | RunTask>(view.run.tasks.length > 0 ? view.run.tasks : plan);
  const { above, whole } = plansAbove(child, tree);
  const rootTitle = goalTitle(rootGoal);
  const parentTitle = child.depth <= 1 ? rootTitle : above.at(-1)?.title;
  const crumbs = [
    ...(whole && rootTitle ? [{ id: '', title: rootTitle, go: onRoot }] : []),
    ...above.map((entry, i) => ({ id: entry.sessionId, title: entry.title, go: () => onOpen(entry.sessionId, above[i + 1]?.sessionId ?? childId) })),
  ];

  // A mouse selection in the panel must not fall to <body>, where VS Code
  // 1.143 refocuses the last-focused composer before a copy (see App.tsx).
  // The scroller is its own target, so arrow keys and Page Down still move it
  // after a click, and it holds the heading that takes the focus on opening.
  return <div className="chat-container child-plan-view" tabIndex={-1}>
    <div className="child-plan-scroll" tabIndex={-1}>
      <nav className="child-plan-nav" aria-label={uiText("Subplanner navigation")}>
        <button type="button" className="task-row-action child-plan-back" aria-label={`Back to ${parentTitle ?? 'parent'}`} onClick={onBack}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m12 19-7-7 7-7M19 12H5" /></svg>
          {uiText("Back")}
        </button>
        {crumbs.length > 0 && <ol className="child-plan-crumbs">
          {crumbs.map((crumb) => <li key={crumb.id}><button type="button" title={crumb.title} onClick={crumb.go}>{crumb.title}</button></li>)}
        </ol>}
      </nav>
      {rootQuestion && <div className="child-questions"><WaitingQuestion onOpen={onRootQuestion}>{uiText("A question awaits:")} {rootQuestion}</WaitingQuestion></div>}
      <ChildQuestions tree={tree} current={childId} {...(listed ? { listed } : {})} onOpen={onOpen} />
      <header className="child-plan-head">
        <div className="child-plan-title">
          <h2 ref={heading} tabIndex={-1}>{child.title}</h2>
          {progress.total > 0 && <span className="child-plan-count">{progress.done} {uiText("of")} {progress.total} {uiText("done")}</span>}
          <StopPlanButton child={child} post={post} />
        </div>
        {plan.length > 0 && <PlanHeader looks={childPlanLooks(list)} />}
        {view.row && <PlanFacts row={view.row} />}
      </header>
      <section className="child-plan-tasks" ref={tasks} tabIndex={-1} aria-label={uiText("Tasks")}>
        <ChildPlanTasks view={view} list={list} tree={tree} answers={answers} post={post} onOpen={onOpen} onAnswer={onAnswer} />
        {plan.length === 0 && <p className="plan-list-empty">{child.state === 'working' ? uiText("The planner is drafting the plan.") : child.state === 'ended' ? uiText("It ended without a plan.") : uiText("No plan yet.")}</p>}
      </section>
      <UndeliveredAnswers items={undelivered} onDismiss={(item, part) => answers.dismiss(item.taskId, item.question, part)} />
      <section className="child-plan-conversation" aria-label={uiText("Conversation")}>
        <h3 className="plan-stage-head">{uiText("Conversation")}</h3>
        <ConversationBlocks blocks={withGoal(patchedBlocks(conversation), view.goal)} onShowPlan={() => tasks.current?.focus()} />
      </section>
    </div>
    {child.state === 'working' && <div className="chat-msg-working"><span className="chat-msg-spinner" aria-hidden="true" /> Working&hellip;</div>}
    {(!notice.childId || notice.childId === childId) && notice.message && <p className="child-plan-notice" role="status">{notice.message}</p>}
    {child.state === 'ended' ? <p className="child-plan-closed"><strong>{uiText("View only")}</strong><span>{uiText(": this subplanner has ended.")}</span></p>
      : child.refused ? <p className="child-plan-closed">{child.refused}</p>
        : <ChildMessageBox composer={composer} title={child.title} />}
  </div>;
}
