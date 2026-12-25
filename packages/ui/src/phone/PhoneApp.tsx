import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { planProgressCount, titledTaskRefOf, withRunStatus } from '@ordewell/core/plan-utils';
import ChatApp, { type ChatLayout } from '../chat/App';
import EscalationInbox from '../chat/components/EscalationInbox';
import { useEscalationAnswers } from '../chat/components/escalationAnswers';
import { OpenLinkContext } from '../chat/openLink';
import { runActions } from '../chat/runActions';
import { TouchContext, type TouchSurface } from '../chat/touch';
import { ChatBridgeContext } from '../bridge';
import { Button } from '../design/Button';
import { LoadingState } from '../design/LoadingState';
import { PHONE_COMMANDS, type PhoneSessionHost } from './phoneSessionHost';
import { barTitle, useScreen, type PhoneNavigation } from './navigation';
import type { PhoneTransport } from './phoneTransport';
import type { OnSettings } from './PhoneRoot';
import { SettingsScreen, useConnected } from './SettingsScreen';
import { TaskScreen } from './TaskScreen';
import { useSession } from './useSession';

const TOUCH: TouchSurface = { commands: PHONE_COMMANDS };

/** Behind the app's own sign the first time (navigation.ts): the same wait goes on until there is something to read. */
const LOADING = 'Loading the session…';

type View = 'chat' | 'plan' | 'needs';

/** One of ui's chat instances over the session, as Desktop mounts them: the conversation, or the plan's rows, whose tap opens the task. */
function Surface({ host, layout, onOpenTask }: { host: PhoneSessionHost; layout: Exclude<ChatLayout, 'chat'>; onOpenTask: (taskId: string) => void }): JSX.Element {
  const bridge = useMemo(() => host.port(layout), [host, layout]);
  const openLink = useCallback((url: string) => { bridge.post({ type: 'openLink', url }); }, [bridge]);
  const selection = useMemo(() => ({
    taskId: null,
    onChange: (taskId: string | null) => { if (taskId !== null) onOpenTask(taskId); },
    onOpen: onOpenTask,
  }), [onOpenTask]);
  return (
    <ChatBridgeContext.Provider value={bridge}>
      <OpenLinkContext.Provider value={openLink}>
        <ChatApp layout={layout} selection={selection} />
      </OpenLinkContext.Provider>
    </ChatBridgeContext.Provider>
  );
}

/** What waits on the person (ADR-0053): the chat's own list, with a screen to itself. */
function NeedsYou({ host, onOpenTask }: { host: PhoneSessionHost; onOpenTask: (taskId: string) => void }): JSX.Element {
  const bridge = useMemo(() => host.port('needs-you'), [host]);
  return <ChatBridgeContext.Provider value={bridge}><NeedsYouList host={host} onOpenTask={onOpenTask} /></ChatBridgeContext.Provider>;
}

function NeedsYouList({ host, onOpenTask }: { host: PhoneSessionHost; onOpenTask: (taskId: string) => void }): JSX.Element {
  const { state, readOnly } = useSession(host);
  const answers = useEscalationAnswers(useCallback((answer) => { void host.handle({ type: 'answerEscalation', ...answer }); }, [host]));
  const escalations = state.run.escalations ?? [];
  if (readOnly) return <p className="phone-empty">Answer this on the computer, where the session is open.</p>;
  if (escalations.length === 0 && answers.refusals.length === 0) return <p className="phone-empty">Nothing needs you.</p>;
  return <EscalationInbox escalations={escalations} answers={answers} open onToggle={() => undefined} onOpenTask={onOpenTask}
    onOpenPlan={(childId, taskId) => { void host.handle({ type: 'openChild', childId, taskId }); }} />;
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
 * The session screen: Chat, Plan and Needs you, one at a time, and a task over
 * them. All three stay mounted, so a draft and a place in the conversation
 * outlive a look at the plan. The app draws the title, the way back and what
 * the connection is doing (navigation.ts).
 */
export function PhoneApp({ host, transport, navigation, onSettings }: { host: PhoneSessionHost; transport: PhoneTransport; navigation: PhoneNavigation; onSettings?: OnSettings }): JSX.Element {
  const session = useSession(host);
  const { state } = session;
  const [view, setView] = useState<View>('chat');
  const [taskId, setTaskId] = useState<string | null>(null);
  const [settings, setSettings] = useState(false);
  useEffect(() => onSettings?.(() => setSettings(true)), [onSettings]);
  const waiting = state.run.escalations?.length ?? 0;
  const tasks = withRunStatus(state.plan?.tasks ?? [], state.run.tasks);
  const { done, total } = planProgressCount(tasks);

  // A session that waits on the person opens on what it waits for, until they choose for themselves: writing here is choosing.
  const chosen = useRef(false);
  useEffect(() => {
    if (!chosen.current && waiting > 0) setView('needs');
    if (waiting > 0) chosen.current = true;
  }, [waiting]);
  const choose = (next: View): void => { chosen.current = true; setView(next); };

  // The chat draws an error where it is read; on every other view it is said here.
  const [problem, setProblem] = useState('');
  useEffect(() => host.port('problems').subscribe((msg) => { if (msg.type === 'showError') setProblem(msg.error); }), [host]);
  const inChat = view === 'chat' && taskId === null && !settings;
  useEffect(() => { if (inChat) setProblem(''); }, [inChat, problem]);

  const openTask = useCallback((id: string) => { chosen.current = true; setTaskId(id); }, []);
  useEffect(() => {
    host.setNavigator({ openTask, openFile: () => undefined, showPlan: () => choose('plan'), showPlanner: () => { setTaskId(null); choose('chat'); } });
    return () => host.setNavigator(null);
  }, [host, openTask]);

  const connected = useConnected(transport);
  const [asked, setAsked] = useState(false);
  const failed = !host.showing && session.opening === undefined && Boolean(state.error);
  const inner = settings ? 'Settings' : taskId !== null ? barTitle(titledTaskRefOf(tasks, taskId) ?? 'Task') : undefined;
  const leave = useCallback(() => { if (settings) setSettings(false); else setTaskId(null); }, [settings]);
  // The session is drawn under the one loading sign, so it is whole when the sign goes. A step behind the host, as each chat instance is.
  const drawn = host.showing && session.conversation === 'drawn';
  const [ready, setReady] = useState(drawn);
  useEffect(() => setReady(drawn), [drawn]);
  const lost = host.showing && session.conversation === 'lost';
  useScreen(navigation, ready || failed || lost, ready ? inner : undefined, leave);
  // The session comes back from under the screen that left it, as the app's own screens do.
  const covered = useRef(false);
  const returns = covered.current && inner === undefined;
  if (inner !== undefined) covered.current = true;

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

  const tab = (id: View, label: string, note: string | undefined, spoken: string): JSX.Element => (
    <button key={id} type="button" role="tab" id={`tab-${id}`} aria-selected={view === id} aria-controls={`view-${id}`} aria-label={spoken}
      className="phone-tab" data-attention={id === 'needs' && waiting > 0 ? true : undefined} onClick={() => choose(id)}>
      {label}{note !== undefined && <span className="phone-tab-note">{note}</span>}
    </button>
  );

  return (
    <TouchContext.Provider value={TOUCH}>
      <main className={ready ? 'phone' : 'phone phone-covered'}>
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
          <p className="phone-notice phone-problem" role="alert"><span>{problem}</span> <button type="button" className="phone-link" onClick={() => setProblem('')}>OK</button></p>
        )}
        <div className={returns ? 'phone-session phone-returns' : 'phone-session'} hidden={inner !== undefined}>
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
            <Surface host={host} layout="conversation" onOpenTask={openTask} />
          </section>
          <section className="phone-view" id="view-plan" role="tabpanel" aria-labelledby="tab-plan" hidden={view !== 'plan'}>
            <div className="phone-scroll"><Surface host={host} layout="plan" onOpenTask={openTask} /></div>
            <RunBar host={host} />
          </section>
          <section className="phone-view" id="view-needs" role="tabpanel" aria-labelledby="tab-needs" hidden={view !== 'needs'}>
            <div className="phone-scroll phone-needs"><NeedsYou host={host} onOpenTask={openTask} /></div>
          </section>
        </div>
        {taskId !== null && (
          <div className="phone-session phone-enters" hidden={settings}>
            <TaskScreen key={taskId} taskId={taskId} host={host} transport={transport}
              onAnswer={() => { setTaskId(null); choose('needs'); }} />
          </div>
        )}
        {settings && <SettingsScreen host={host} transport={transport} />}
      </main>
    </TouchContext.Provider>
  );
}
