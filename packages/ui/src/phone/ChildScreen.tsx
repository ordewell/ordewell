import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ChildPlanEntry, Task } from '@ordewell/core';
import { planProgressCount, walkPlan, withRunStatus } from '@ordewell/core/plan-utils';
import { ChatBridgeContext } from '../bridge';
import { childNames } from '../chat/childAttempts';
import type { ChildComposer, KeptAnswers } from '../chat/childDrafts';
import { ChildMessageBox, ChildQuestions, offeredQuestions, PlanFacts, UndeliveredAnswers, withGoal } from '../chat/components/ChildPlanPanel';
import ChildPlanTasks, { childTaskRows } from '../chat/components/ChildPlanTasks';
import { ConversationBlocks } from '../chat/components/ChatMessage';
import PlanHeader from '../chat/components/PlanHeader';
import TreePlans, { lookOf } from '../chat/components/TreePlans';
import { useFollowOutput } from '../chat/followOutput';
import { OpenLinkContext } from '../chat/openLink';
import { planStatusCounts } from '../chat/planFilter';
import { LoadingState } from '../design/LoadingState';
import type { StatusId } from '../design/status';
import { patchedBlocks } from '../shared/conversationPatch';
import { rootTaskActions, TaskFacts } from './TaskScreen';
import { TaskHead, ViewTabs } from './TaskHead';
import { FilteredPlan } from './PlanFilter';
import { landOn } from './landing';
import { pathTo, subplannersOf, type PlanLook } from './place';
import type { PhoneSessionHost } from './phoneSessionHost';
import { useSession } from './useSession';

export interface ChildScreenProps {
  childId: string;
  host: PhoneSessionHost;
  look: PlanLook;
  onLook: (look: PlanLook) => void;
  /** The task a person was sent to, for as long as it is the last thing asked of this screen. */
  land?: { taskId: string };
  composer: (child: ChildPlanEntry) => ChildComposer;
  answers: KeptAnswers;
  onOpenTask: (task: { id: string; type: string }) => void;
  onOpenChild: (childId: string, taskId?: string) => void;
}

/** Its state where the computer is too old to send its row in the tree. */
const PLAIN: Record<ChildPlanEntry['state'], { status: StatusId; label: string }> = {
  working: { status: 'running', label: 'Running' }, parked: { status: 'not-started', label: 'Between turns' }, ended: { status: 'not-started', label: 'Ended' },
};

/** One subplanner, at any depth, as the main planner is shown: its chat, its plan under the same filter, and what it was asked. */
export function ChildScreen({ childId, host, look, onLook, land, composer, answers, onOpenTask, onOpenChild }: ChildScreenProps): JSX.Element {
  const { children: tree, state } = useSession(host);
  const child = host.childPlan(childId);
  const { view, gone } = useSyncExternalStore(child.subscribe, child.getSnapshot);
  const conversation = useSyncExternalStore(child.conversation.subscribe, child.conversation.getSnapshot);
  const bridge = useMemo(() => host.port(`child-${childId}`), [host, childId]);
  const blocks = useMemo(() => withGoal(patchedBlocks(conversation), view?.goal), [conversation, view?.goal]);
  const [sent, setSent] = useState(0);
  const follow = useFollowOutput<HTMLDivElement>([blocks, look.view], { sent });
  const list = useRef<HTMLDivElement>(null);

  const drawn = view !== undefined;
  useEffect(() => {
    if (!land || !drawn) return;
    landOn([...list.current?.querySelectorAll<HTMLElement>('[data-child-task]') ?? []].find(({ dataset }) => dataset.childTask === land.taskId));
  }, [land, drawn]);

  if (!view) return gone ? <p className="phone-empty" role="status">{gone}</p> : <LoadingState label="Loading the subplanner…" />;

  const { child: entry, run } = view;
  const plan = (view.plan?.tasks ?? []) as Task[];
  const rows = childTaskRows(plan, run.tasks);
  const { done, total } = planProgressCount(withRunStatus(plan, run.tasks));
  const ended = entry.state === 'ended';
  // An ended child offers no form, so what was refused to it has none to return to.
  const offered = ended ? new Set<string>() : offeredQuestions(view.plan, run.tasks);
  const own = answers.of(entry);
  const words = composer(entry);
  const shows = look.view === 'plan' || look.view === 'details' ? look.view : 'chat';
  const status = view.row ? lookOf(view.row, Boolean(entry.leftToPerson?.length)) : PLAIN[entry.state];
  const { all: tries, current } = subplannersOf(entry.parent, entry.taskId ?? '', tree);
  const earlier = tries.filter((one) => one.sessionId !== childId);
  // The task it carries out, in the plan above it: the main plan, or a subplanner's this screen was reached through.
  const holder = entry.depth <= 1 ? { plan: state.plan?.tasks ?? [], run: state.run.tasks } : { plan: host.childPlan(entry.parent).getSnapshot().view?.plan?.tasks ?? [], run: host.childPlan(entry.parent).getSnapshot().view?.run.tasks ?? [] };
  const task = [...walkPlan(holder.plan)].find((placed) => placed.task.id === entry.taskId)?.task;
  const actions = [
    ...(ended ? [] : [{ label: 'Stop this plan', message: { type: 'stopChildPlan' as const, childId } }]),
    // What else can be done to a task is the main plan's own to offer, and of an attempt that is over nothing.
    ...(entry.depth <= 1 && entry.taskId !== undefined && (!current || current.sessionId === childId) ? rootTaskActions(state, entry.taskId).filter(({ message }) => message.type !== 'sendSystemCommand' || message.command !== 'cancel') : []),
  ];
  const below = tree.filter((one) => one.sessionId !== childId && pathTo(one.sessionId, tree).includes(childId));

  return (
    <ChatBridgeContext.Provider value={bridge}>
      <OpenLinkContext.Provider value={(url) => bridge.post({ type: 'openLink', url })}>
        <div className="phone-task">
          <TaskHead
            about="About this subplanner" title={entry.title} status={{ id: status.status, label: status.label }} line={[status.label, view.row?.waitsFor && `Waits for ${view.row.waitsFor}`].filter(Boolean).join(' · ')}
            onAnswer={offered.size > 0 ? () => onLook({ view: 'plan', filter: 'needs-you' }) : undefined}
            actions={actions} onAction={(action) => { void host.handle(action.message); }}
            views={<ViewTabs label="Subplanner" shown={shows} onShow={(next) => onLook({ ...look, view: next })} views={[{ id: 'chat', label: 'Chat' }, { id: 'plan', label: 'Plan', ...(total > 0 ? { note: `${done}/${total}`, spoken: `Plan, ${done} of ${total} done` } : {}) }, { id: 'details', label: 'Details' }]} />}
          />
          {gone && <p className="phone-notice" role="status">{gone}</p>}
          <div className="phone-view" hidden={shows !== 'chat'}>
            <div className="chat-container">
              <div className="message-list" ref={follow}>
                <ConversationBlocks blocks={blocks} onShowPlan={() => onLook({ ...look, view: 'plan' })} />
              </div>
              {entry.state === 'working' && <div className="chat-msg-working"><span className="chat-msg-spinner" aria-hidden="true" /> Working&hellip;</div>}
              {ended ? <p className="child-plan-closed"><strong>View only</strong><span>: this subplanner has ended.</span></p>
                : entry.refused ? <p className="child-plan-closed">{entry.refused}</p>
                  : <ChildMessageBox composer={{ ...words, send: () => { setSent((n) => n + 1); words.send(); } }} title={entry.title} />}
            </div>
          </div>
          <div className="phone-view" hidden={shows !== 'plan'}>
            <FilteredPlan counts={planStatusCounts(withRunStatus(plan, run.tasks))} filter={look.filter} onFilter={(filter) => onLook({ ...look, filter })}>
              <div className="plan-list" ref={list}>
                {ended && <p className="phone-hint">View only: this subplanner has ended.</p>}
                <ChildQuestions tree={below} onOpen={onOpenChild} />
                {rows.length > 0 && <PlanHeader looks={rows.map((row) => row.look)} />}
                {below.length > 0 && <TreePlans heading="Plans below" count={view.row?.below ?? below.length} under={view.row?.node ?? entry.node} tree={tree} onOpen={onOpenChild} />}
                <ChildPlanTasks view={view} rows={rows} tree={tree} answers={own} post={bridge.post} onOpen={onOpenChild} onOpenTask={onOpenTask} />
                {rows.length === 0 && <p className="phone-empty">{entry.state === 'working' ? 'The planner is drafting the plan.' : ended ? 'It ended without a plan.' : 'No plan yet.'}</p>}
                <UndeliveredAnswers items={own.undelivered((taskId, question) => offered.has(JSON.stringify([taskId, question])))} onDismiss={(item, part) => own.dismiss(item.taskId, item.question, part)} />
              </div>
            </FilteredPlan>
          </div>
          {shows === 'details' && (
            <div className="phone-scroll phone-details">
              {earlier.length > 0 && (
                <section aria-label="Other attempts">
                  <h3>Other attempts</h3>
                  {tries.map((one, i) => one.sessionId !== childId && <button key={one.sessionId} type="button" className="phone-row" onClick={() => onOpenChild(one.sessionId)}>{childNames(tries, [...walkPlan(holder.run)].find((placed) => placed.task.id === entry.taskId)?.task)[i]}</button>)}
                </section>
              )}
              {view.row && (view.row.tokens || view.row.waitsFor) && <section aria-label="Budget"><h3>Budget</h3><PlanFacts row={view.row} /></section>}
              {task && <TaskFacts task={task} tasks={holder.plan} onReadFull={() => onLook({ ...look, view: 'chat' })} />}
              <section aria-label="Goal"><h3>Goal</h3><pre className="phone-prompt">{view.goal ?? entry.title}</pre></section>
            </div>
          )}
        </div>
      </OpenLinkContext.Provider>
    </ChatBridgeContext.Provider>
  );
}
