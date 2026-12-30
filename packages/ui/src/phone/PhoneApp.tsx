import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { SurfaceTask } from '@ordewell/core';
import { needsYou, planList, planProgressCount, titledTaskRefOf, walkPlan, withRunStatus } from '@ordewell/core/plan-utils';
import ChatApp, { type ChatLayout } from '../chat/App';
import { useChildAnswers, useChildDrafts } from '../chat/childDrafts';
import { NO_CHILD_NOTICE, UndeliveredAnswers, type ChildNotice } from '../chat/components/ChildPlanPanel';
import type { ReadingBack } from '../shared/readingBack';
import EscalationInbox from '../chat/components/EscalationInbox';
import { OpenNeedsYouContext } from '../chat/planFilter';
import { useEscalationAnswers } from '../chat/components/escalationAnswers';
import { OpenLinkContext } from '../chat/openLink';
import { runActions } from '../chat/runActions';
import { TouchContext, type KeptDraft, type TouchSurface } from '../chat/touch';
import { ChatBridgeContext } from '../bridge';
import { Button } from '../design/Button';
import { LoadingState } from '../design/LoadingState';
import { ChildScreen } from './ChildScreen';
import { ANSWERS, CHAT, childChat, NEEDS, PhoneDrafts, PLAN_ANSWERS, taskChat } from './drafts';
import type { PhoneFiles } from './files';
import { landOn, leaveLanding } from './landing';
import { answerTo, PHONE_COMMANDS } from './commands';
import type { PhoneSessionHost } from './phoneSessionHost';
import { above, keptText, MAIN, MAIN_PLAN, pathTo, readKept, subplannersOf, type Place, type PlanLook } from './place';
import { FilteredPlan } from './PlanFilter';
import { barTitle, useScreen, type PhoneNavigation } from './navigation';
import type { PhoneTransport } from './phoneTransport';
import type { OnAppSays } from './PhoneRoot';
import { SettingsScreen, useConnected } from './SettingsScreen';
import { ChildTaskScreen, PlanWait, TaskScreen } from './TaskScreen';
import { Trail } from './Trail';
import { useSession } from './useSession';

/** Behind the app's own sign the first time (navigation.ts): the same wait goes on until there is something to read. */
const LOADING = 'Loading the session…';

type View = 'chat' | 'plan' | 'needs';

/** One of ui's chat instances over the session, as Desktop mounts them: the conversation, or the plan's rows, whose tap opens the task. */
function Surface({ host, layout, onOpenTask, earlier }: { host: PhoneSessionHost; layout: Exclude<ChatLayout, 'chat'>; onOpenTask: (taskId: string) => void; earlier?: ReadingBack }): JSX.Element {
  const bridge = useMemo(() => host.port(layout), [host, layout]);
  const openLink = useCallback((url: string) => { bridge.post({ type: 'openLink', url }); }, [bridge]);
  const readBack = useMemo(() => earlier && { state: earlier, onLoad: () => host.readOlder() }, [host, earlier]);
  const selection = useMemo(() => ({
    taskId: null,
    onChange: (taskId: string | null) => { if (taskId !== null) onOpenTask(taskId); },
    onOpen: onOpenTask,
  }), [onOpenTask]);
  return (
    <ChatBridgeContext.Provider value={bridge}>
      <OpenLinkContext.Provider value={openLink}>
        {/* A task inside a task opens its own screen too, where its card here would only unfold in the list. */}
        <div className="phone-surface" onClickCapture={(event) => {
          const inner = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-subtask-id]') : null;
          // Its own buttons, and the form one of them opens, do what they say.
          if (!inner?.dataset.subtaskId || (event.target as Element).closest('.task-row-action, .child-question')) return;
          event.stopPropagation();
          onOpenTask(inner.dataset.subtaskId);
        }}>
          <ChatApp layout={layout} selection={selection} readBack={readBack} />
        </div>
      </OpenLinkContext.Provider>
    </ChatBridgeContext.Provider>
  );
}

/** A screen that stays as it was while another is over it, and moves as the app's own do: in from the side, and back from under. */
function Layer({ shown, first = false, children }: { shown: boolean; first?: boolean; children: ReactNode }): JSX.Element {
  const covered = useRef(false);
  if (!shown) covered.current = true;
  return <div className={`phone-session${covered.current ? ' phone-returns' : first ? '' : ' phone-enters'}`} hidden={!shown}>{children}</div>;
}

interface NeedsYouProps {
  host: PhoneSessionHost;
  onOpenTask: (taskId: string) => void;
  /** The task whose question a person came to answer. */
  land?: { taskId: string };
  /** The notes half written on its cards. */
  notes: KeptDraft;
}

/** What waits on the person (ADR-0053): the chat's own list, with a screen to itself. */
function NeedsYou(props: NeedsYouProps): JSX.Element {
  const { host } = props;
  const bridge = useMemo(() => host.port('needs-you'), [host]);
  return <ChatBridgeContext.Provider value={bridge}><NeedsYouList {...props} /></ChatBridgeContext.Provider>;
}

function NeedsYouList({ host, onOpenTask, land, notes }: NeedsYouProps): JSX.Element {
  const { state, readOnly } = useSession(host);
  const answers = useEscalationAnswers(useCallback((answer) => { void host.handle({ type: 'answerEscalation', ...answer }); }, [host]));
  const escalations = state.run.escalations ?? [];
  // At its own card: on another's, the button under the thumb would act on the wrong task.
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (land) landOn([...list.current?.querySelectorAll<HTMLElement>('[data-waiting-task]') ?? []].find(({ dataset }) => dataset.waitingTask === land.taskId));
  }, [land]);
  const answered = land !== undefined && !escalations.some(({ plan, task }) => !plan && task?.id === land.taskId);
  useEffect(() => { if (answered) leaveLanding(list.current); }, [answered]);
  if (readOnly) return <p className="phone-empty">Answer this on the computer, where the session is open.</p>;
  if (escalations.length === 0 && answers.refusals.length === 0) return <p className="phone-empty">Nothing needs you.</p>;
  return (
    <div ref={list}>
      <EscalationInbox escalations={escalations} answers={answers} kept={notes} open onToggle={() => undefined} onOpenTask={onOpenTask}
        onOpenPlan={(childId, taskId) => { void host.handle({ type: 'openChild', childId, taskId }); }} />
    </div>
  );
}

/** What came of something, until the person has read it. */
function Said({ text, alert = false, onDone }: { text: string; alert?: boolean; onDone: () => void }): JSX.Element {
  return <p className="phone-notice phone-problem" role={alert ? 'alert' : 'status'}><span>{text}</span> <button type="button" className="phone-link" onClick={onDone}>OK</button></p>;
}

/** Run and Stop, over the plan they act on. Merging is the handoff card's, in the plan itself. */
function RunBar({ host }: { host: PhoneSessionHost }): JSX.Element | null {
  const { state, readOnly } = useSession(host);
  const actions = runActions(state);
  if (readOnly || (!actions.has('run') && !actions.has('stop') && !state.starting)) return null;
  return (
    <div className="phone-run-bar">
      {state.starting && !actions.has('stop') && <Button size="lg" disabled aria-busy="true">Starting…</Button>}
      {actions.has('run') && <Button size="lg" variant="primary" onClick={() => { void host.handle({ type: 'sendSystemCommand', command: 'executePlan' }); }}>Run</Button>}
      {actions.has('stop') && <Button size="lg" variant="danger" onClick={() => { void host.handle({ type: 'sendSystemCommand', command: 'stopExecution' }); }}>Stop</Button>}
    </div>
  );
}

/**
 * The session screen: Chat, Plan and Needs you, one at a time, and over them a
 * subplanner, one inside it, and a task of any of them (place.ts). What was
 * gone through to get there stays mounted, so a draft and a place in the
 * conversation outlive a look further down. The app draws the title, the way
 * back and what the connection is doing (navigation.ts).
 */
export function PhoneApp({ host, transport, navigation, onSettings, onWaiting, kept, drafts: given, files }: {
  host: PhoneSessionHost; transport: PhoneTransport; navigation: PhoneNavigation; onSettings?: OnAppSays; onWaiting?: OnAppSays;
  /** Where the page before this one was. */
  kept?: string;
  /** What was typed on it and not sent. */
  drafts?: PhoneDrafts;
  files?: PhoneFiles;
}): JSX.Element {
  const [drafts] = useState(() => given ?? new PhoneDrafts());
  const notes = useMemo(() => drafts.of(NEEDS), [drafts]);
  const session = useSession(host);
  const { state, children: tree } = session;
  const { skills } = state;
  const connected = useConnected(transport);
  const outdated = !connected || session.behind === true;
  const touch = useMemo((): TouchSurface => ({ commands: PHONE_COMMANDS, childSkills: skills.filter((skill) => !skill.userOnly), answerInChild: (command) => answerTo(command, 'in the main planner\'s chat'), draft: drafts.of(CHAT), answers: drafts.of(PLAN_ANSWERS), behind: outdated, files: files?.of(CHAT), sentFiles: files?.sent }), [drafts, files, skills, outdated]);
  const [was] = useState(() => readKept(kept));
  const [place, setPlace] = useState<Place>(was?.place ?? MAIN);
  const { taskId: onTask, childId: inChild } = place;
  const [removedFiles] = useState(() => new Set<string>());
  const taskTouch = useMemo((): TouchSurface => ({ commands: PHONE_COMMANDS, removedFiles, ...(onTask === undefined ? {} : { draft: drafts.of(taskChat(inChild, onTask)), sends: drafts.sendsTo(taskChat(inChild, onTask)) }), ...(onTask === undefined || inChild !== undefined ? {} : { files: files?.of(taskChat(undefined, onTask)) }) }), [drafts, files, inChild, onTask, removedFiles]);
  const [looks, setLooks] = useState<Readonly<Record<string, PlanLook>>>(was?.looks ?? {});
  const setLook = useCallback((plan: string, look: PlanLook) => setLooks((now) => ({ ...now, [plan]: look })), []);
  const main = looks[MAIN_PLAN] ?? {};
  const view: View = main.view === 'plan' || main.view === 'needs' ? main.view : 'chat';
  const setView = useCallback((next: View) => setLooks((now) => ({ ...now, [MAIN_PLAN]: { ...now[MAIN_PLAN], view: next } })), []);
  const atMain = place.childId === undefined && place.taskId === undefined;
  const [settings, setSettings] = useState(false);
  useEffect(() => onSettings?.(() => setSettings(true)), [onSettings]);
  const waiting = needsYou(state.run.escalations)?.count ?? 0;
  const tasks = withRunStatus(state.plan?.tasks ?? [], state.run.tasks);
  // Until the plan is there its progress is known from the chat's read.
  const { done, total } = session.progress ?? planProgressCount(tasks);
  const offered = state.runSettings?.delegationOffered === true;
  const listed = useMemo(() => planList<SurfaceTask>({ tasks: state.plan?.tasks ?? [], run: state.run, plans: offered ? tree : undefined }), [state.plan, state.run, offered, tree]);

  // A session that waits on the person opens on what it waits for, until they choose for themselves: writing here is choosing.
  const chosen = useRef(was !== undefined);
  useEffect(() => {
    if (!chosen.current && waiting > 0) setView('needs');
    if (waiting > 0) chosen.current = true;
  }, [waiting, setView]);
  const choose = useCallback((next: View): void => { chosen.current = true; setView(next); }, [setView]);
  const openNeeds = useCallback(() => choose('needs'), [choose]);
  const toMain = useCallback((next: View): void => { setPlace(MAIN); choose(next); }, [choose]);
  useEffect(() => onWaiting?.(() => { setSettings(false); toMain('needs'); }), [onWaiting, toMain]);

  // The chat draws an error where it is read; on every other view it is said here.
  const [problem, setProblem] = useState('');
  useEffect(() => host.port('problems').subscribe((msg) => { if (msg.type === 'showError') setProblem(msg.error); }), [host]);
  const inChat = view === 'chat' && atMain && !settings;
  useEffect(() => { if (inChat) setProblem(''); }, [inChat, problem]);
  // Merge is tapped on the plan, and its card goes with it: the line that says so is in the chat.
  const [merged, setMerged] = useState(false);
  useEffect(() => host.port('problems').subscribe((msg) => { if (msg.type === 'merged') setMerged(true); }), [host]);
  useEffect(() => { if (inChat) setMerged(false); }, [inChat, merged]);

  // What a person writes and answers below is kept here, above the screens it is written on.
  const below = useMemo(() => host.port('below'), [host]);
  const [notice, setNotice] = useState<ChildNotice>(NO_CHILD_NOTICE);
  // Words that went are in the chat they went to, so that is said in passing; any other news waits to be read.
  const [sent, setSent] = useState<ChildNotice>(NO_CHILD_NOTICE);
  // What did not go, and has since, is no news any more.
  const landed = useCallback((about: string) => setNotice((now) => (now.about === about ? NO_CHILD_NOTICE : now)), []);
  const composer = useChildDrafts(below, useCallback((said: ChildNotice) => (said.childId ? setSent : setNotice)(said), []), landed, useCallback((childId: string) => drafts.of(childChat(childId)), [drafts]));
  useEffect(() => {
    if (!sent.message) return undefined;
    const timer = setTimeout(() => setSent(NO_CHILD_NOTICE), 4_000);
    return () => clearTimeout(timer);
  }, [sent]);
  const answers = useChildAnswers(below, setNotice, landed, useMemo(() => drafts.of(ANSWERS), [drafts]));
  useEffect(() => below.subscribe((msg) => { if (msg.type === 'childNotice') setNotice({ childId: msg.childId, message: msg.message }); }), [below]);

  const [land, setLand] = useState<{ childId: string; taskId: string }>();
  const [answering, setAnswering] = useState<{ taskId: string }>();
  const go = useCallback((to: Place) => { chosen.current = true; setPlace(to); }, []);
  const openTask = useCallback((taskId: string) => go({ taskId }), [go]);
  const openChild = useCallback((childId: string, taskId?: string) => {
    setLand(taskId === undefined ? undefined : { childId, taskId });
    if (taskId !== undefined) setLook(childId, { view: 'plan' });
    go({ childId });
  }, [go, setLook]);
  const openChildTask = useCallback((childId: string, taskId: string) => go({ childId, taskId }), [go]);
  useEffect(() => {
    host.setNavigator({ openTask, openChild, openChildTask, openFile: () => undefined, showPlan: () => choose('plan'), showPlanner: () => toMain('chat'), showNeedsYou: openNeeds, showSettings: () => setSettings(true) });
    return () => host.setNavigator(null);
  }, [host, openTask, openChild, openChildTask, choose, toMain, openNeeds]);

  /** A row of a plan: a delegated task is its subplanner, once it has one. */
  const openRow = (holder: string | undefined, task: { id: string; type: string }): void => {
    const { current } = task.type === 'delegated' ? subplannersOf(holder ?? host.sessionId, task.id, tree) : {};
    if (current) openChild(current.sessionId);
    else go({ ...(holder === undefined ? {} : { childId: holder }), taskId: task.id });
  };

  // A subplanner's own word on where it hangs, until the tree is told: a page made anew has nothing else to go up by.
  const { childId: at } = place;
  const own = at === undefined || !host.showing || tree.some(({ sessionId }) => sessionId === at) ? undefined : host.childPlan(at).getSnapshot().view?.child;
  const known = own ? [...tree, own] : tree;
  const path = pathTo(at, known);
  // Only what was gone through is drawn: one opened from afar has its plans above it still to be read.
  const gone = useRef<readonly string[]>([]);
  gone.current = path.filter((id) => id === place.childId || gone.current.includes(id));
  const nameOf = (childId: string): string => tree.find(({ sessionId }) => sessionId === childId)?.title ?? host.childPlan(childId).getSnapshot().view?.child.title ?? 'Subplanner';

  const [asked, setAsked] = useState(false);
  const failed = !host.showing && session.opening === undefined && Boolean(state.error);
  const holds = place.childId === undefined ? tasks : !host.showing ? [] : host.childPlan(place.childId).getSnapshot().view?.plan?.tasks ?? [];
  const inner = settings ? 'Settings'
    : place.taskId !== undefined ? barTitle(titledTaskRefOf(holds, place.taskId) ?? 'Task')
      : place.childId !== undefined ? barTitle(nameOf(place.childId)) : undefined;
  const back = useRef(() => undefined as void);
  back.current = () => { if (settings) setSettings(false); else go(above(place, known)); };
  const leave = useCallback(() => back.current(), []);
  // The session is drawn under the one loading sign, so it is whole when the sign goes. A step behind the host, as each chat instance is.
  const drawn = host.showing && session.conversation === 'drawn';
  const [ready, setReady] = useState(drawn);
  useEffect(() => setReady(drawn), [drawn]);
  useEffect(() => host.keepSent(drafts.sending(CHAT)), [host, drafts]);
  useEffect(() => { if (drawn && connected) void host.giveBackSent(); }, [host, drawn, connected]);
  const lost = host.showing && session.conversation === 'lost';
  useScreen(navigation, ready || failed || lost, ready ? inner : undefined, leave, ready ? keptText({ place, looks }, known) : kept);
  // The name of what is on screen may come with its plan, a moment after it.
  const [, named] = useState(0);
  // Not before the session itself is there: until then the host is on a blank one, whose subplanners go with it.
  const { showing } = host;
  // Nobody knows how it goes on: what was at work is drawn as it was, with nothing that moves (phone.css).
  const behind = outdated || (at !== undefined && showing && host.childPlan(at).getSnapshot().behind);
  useEffect(() => (at === undefined || !showing ? undefined : host.childPlan(at).subscribe(() => named((n) => n + 1))), [host, at, showing]);

  if (!host.showing) {
    return (
      <main className="phone phone-wait">
        {failed
          ? (
            <div className="phone-empty" role="alert">
              <p>{state.error}</p>
              {host.leftAlone && <p>It was tried twice, and is not tried again by itself. Nothing is lost: the computer has all of it.</p>}
              {!connected && asked && <p>It opens when the connection is back.</p>}
              <Button size="lg" onClick={() => { setAsked(true); void host.tryAgain(); }}>Try again</Button>
            </div>
          )
          // Behind the app's own wait the first time; after a failure the page is on screen, and says it itself.
          : <LoadingState label={LOADING} />}
      </main>
    );
  }

  const { current: carries } = place.taskId === undefined || place.childId !== undefined ? {} : subplannersOf(host.sessionId, place.taskId, tree);
  const subplanner = carries && (() => openChild(carries.sessionId));

  const tab = (id: View, label: string, note: string | undefined, spoken: string): JSX.Element => (
    <button key={id} type="button" role="tab" id={`tab-${id}`} aria-selected={view === id} aria-controls={`view-${id}`} aria-label={spoken}
      className="phone-tab" data-attention={id === 'needs' && waiting > 0 ? true : undefined} onClick={() => choose(id)}>
      {label}{note !== undefined && <span className="phone-tab-note">{note}</span>}
    </button>
  );

  return (
    <TouchContext.Provider value={touch}>
      <main className={ready ? 'phone' : 'phone phone-covered'} data-behind={behind || undefined}>
        {!ready && (
          <div className="phone-cover">
            {lost ? (
              <div className="phone-empty" role="alert">
                <p>{session.disconnected !== null ? `${session.disconnected}.` : 'The conversation did not arrive.'}</p>
                {!connected && <p>It is read again when the connection is back.</p>}
                <Button size="lg" onClick={() => { void host.tryAgain(); }}>Try again</Button>
              </div>
            ) : <LoadingState label={LOADING} />}
          </div>
        )}
        {problem && !inChat && (
          <Said alert text={problem} onDone={() => setProblem('')} />
        )}
        {merged && !inChat && <Said text="Merged into your branch." onDone={() => setMerged(false)} />}
        {/* Of a subplanner, and said wherever the person is by now: it may be what they wrote that did not go. */}
        {notice.message && !settings && <Said text={notice.message} onDone={() => setNotice(NO_CHILD_NOTICE)} />}
        <Layer first shown={atMain && !settings}>
          <div className="phone-tabs" role="tablist" aria-label="Session">
            {tab('chat', 'Chat', undefined, 'Chat')}
            {tab('plan', 'Plan', total > 0 ? `${done}/${total}` : undefined, total > 0 ? `Plan, ${done} of ${total} done` : 'Plan')}
            {tab('needs', 'Needs you', waiting > 0 ? String(waiting) : undefined, waiting > 0 ? `Needs you, ${waiting} waiting` : 'Needs you')}
          </div>
          {session.readOnly && <p className="phone-notice" role="note">This session is open in another window on the computer, so you can only read it here.</p>}
          {session.disconnected !== null && (
            <p className="phone-notice" role="status">{session.disconnected}. <button type="button" className="phone-link" onClick={() => host.reconnectSession()}>Connect again</button></p>
          )}
          <section className="phone-view" id="view-chat" role="tabpanel" aria-labelledby="tab-chat" hidden={view !== 'chat'} onInput={() => { chosen.current = true; }}>
            <Surface host={host} layout="conversation" onOpenTask={openTask} earlier={session.earlier} />
          </section>
          <section className="phone-view" id="view-plan" role="tabpanel" aria-labelledby="tab-plan" hidden={view !== 'plan'}>
            {session.planRead ? <PlanWait what="plan" lost={session.planRead === 'lost'} onAgain={() => host.readPlanAgain()} /> : <FilteredPlan list={listed} filter={main.filter} onFilter={(filter) => setLook(MAIN_PLAN, { ...main, filter })}>
              <div className="phone-waits">
                <UndeliveredAnswers named items={answers.stranded({ inTree: (childId) => tree.some(({ sessionId }) => sessionId === childId), offered: () => false })} onDismiss={answers.dismiss} />
              </div>
              <OpenNeedsYouContext.Provider value={openNeeds}><Surface host={host} layout="plan" onOpenTask={(id) => openRow(undefined, [...walkPlan(tasks)].find(({ task }) => task.id === id)?.task ?? { id, type: 'ai' })} /></OpenNeedsYouContext.Provider>
            </FilteredPlan>}
            <RunBar host={host} />
          </section>
          <section className="phone-view" id="view-needs" role="tabpanel" aria-labelledby="tab-needs" hidden={view !== 'needs'}>
            <div className="phone-scroll phone-needs"><NeedsYou host={host} onOpenTask={openTask} land={answering} notes={notes} /></div>
          </section>
        </Layer>
        {gone.current.map((childId) => (
          <Layer key={childId} shown={place.childId === childId && place.taskId === undefined && !settings}>
            <Trail onMain={() => go(MAIN)} above={pathTo(childId, known).slice(0, -1).map((id) => ({ id, title: nameOf(id), go: () => go({ childId: id }) }))} />
            {sent.message && sent.childId === childId && <p className="phone-notice" role="status">{sent.message}</p>}
            <ChildScreen childId={childId} host={host} look={looks[childId] ?? {}} onLook={(look) => setLook(childId, look)} {...(land?.childId === childId ? { land } : {})}
              composer={composer} answers={answers} onOpenTask={(task) => openRow(childId, task)} onOpenChild={openChild} />
          </Layer>
        ))}
        {place.taskId !== undefined && (
          <Layer key={`${place.childId ?? ''}/${place.taskId}`} shown={!settings}>
            <TouchContext.Provider value={taskTouch}>{place.childId === undefined ? (
              <TaskScreen taskId={place.taskId} host={host} transport={transport} onAnswer={() => { setAnswering({ taskId: place.taskId! }); toMain('needs'); }} subplanner={subplanner} />
            ) : (
              <>
                <Trail onMain={() => go(MAIN)} above={path.map((id) => ({ id, title: nameOf(id), go: () => go({ childId: id }) }))} />
                <ChildTaskScreen childId={place.childId} taskId={place.taskId} host={host} transport={transport} onAnswer={() => openChild(place.childId!, place.taskId)}
                  onAsk={() => { setLook(place.childId!, { ...looks[place.childId!], view: 'chat' }); openChild(place.childId!); }} />
              </>
            )}</TouchContext.Provider>
          </Layer>
        )}
        {settings && <SettingsScreen host={host} transport={transport} />}
      </main>
    </TouchContext.Provider>
  );
}
