import React, { useState, useEffect, useCallback, useMemo, useReducer, useRef, useContext } from 'react';
import EmptyState, { type SignedOutPlannerRow } from './components/EmptyState';
import ErrorSignIn, { ErrorSignInContext, type ErrorSignInActions } from './components/ErrorSignIn';
import GetStarted, { type RedetectState } from './components/GetStarted';
import { useLookForAgents } from '../design/agentReady';
import { PLANNER_HINT, RUNNERS_HINT } from '../design/runSettings';
import { SubplannerNote, useSubplannerNote } from '../design/SubplannerNote';
import { orNames } from './runnerNames';
import ChatInput from './components/ChatInput';
import ElapsedTime from './components/ElapsedTime';
import PlannerResendBar from './components/PlannerResendBar';
import PlannerPauseBar from './components/PlannerPauseBar';
import EscalationInbox from './components/EscalationInbox';
import DockResizeHandle from './components/DockResizeHandle';
import { ConversationBlocks } from './components/ChatMessage';
import { findTask } from './components/ChildPlanTasks';
import ChildPlanPanel, { ChildChoice, ChildQuestions, NO_CHILD_NOTICE, offeredQuestions, UndeliveredAnswers, type ChildNotice, type PanelLanding } from './components/ChildPlanPanel';
import { reduceHost, runnersOn, INITIAL_HOST_STATE, type HostState } from './hostState';
import ModelSelector, { API_PROVIDER_LABELS } from './components/ModelSelector';
import { OpenNeedsYouContext } from './planFilter';
import PlanCardGroup from './components/PlanCardGroup';
import DecisionRecordPanel from './components/DecisionRecordPanel';
import PlanApprovalCard from './components/PlanApprovalCard';
import { OvertakenContext, overtakenByMerge } from './overtaken';
import { SpeakerLabelsContext } from './speakerLabels';
import { RemoveAttachmentsContext } from './removeAttachments';
import { SentFilesContext, useHostFiles } from './sentFiles';
import UsageLine from './components/UsageLine';
import PendingMessages, { type PendingMessage } from './components/PendingMessages';
import { PlanRevisionContext } from './planRevision';
import HandoffCard from './components/HandoffCard';
import { RowAnswersContext, type RowAnswers } from './components/RowAnswer';
import RunSettingsBlock from './components/RunSettingsBlock';
import type { RunnerSignInView } from './components/TaskCard';
import type { TaskDraft } from './components/NewTaskCard';
import type { ChildPlanEntry, ChildPlanView, CompactionBlock, DisplayBlock, GlobalRunSettings, MessageBlock, RunSettings, Task, TaskModelAssignment, RunnerId, RunnerAuth, SurfaceTask } from '@ordewell/core';
import { accountLimitsOf, AGENT_DEFAULT_MODEL, attachedNames, compactionText, DETECTING_AGENTS, DETECTING_AGENTS_DETAIL, describeRunnerSignIn, describeUnusedPlanningKey, exampleGoalsFor, isAccountRunnerId, needsYou, noModelListMessage, NO_PLANNER_MODEL, keyTipContext, orderByChoice, planList, planProgressCount, typedPlannerModelId, runnerHasNoModelList, setsUpKey, signInAction, vendorHasNoModelList, withRunStatus, signInOfVerdict, SUBPLANNER_PENDING, perTokenRunners, subplannerNoteAbout, SUPERVISOR_LEVEL_LABEL, TERMINAL_UI_SIGN_IN, type ComposerTipContext, type RunnerChoice, type RunnerSignIn } from '@ordewell/core/plan-utils';
import { plannerModelsOf, READY_CHOICE, runnerChoicesOf, taskRunnerOptionsOf } from './plannerView';
import RunnerChoiceNote, { type RunnerRecoveryView } from './components/RunnerChoiceNote';
import { DelegationOfferedContext, useDelegationOffered } from './delegationOffered';
import { useShortWindow } from './shortWindow';
import { planSummaryLabel, nextDock } from './planDock';
import { OpenPatchContext } from './openPatch';
import { useTouch } from './touch';
import { useFollowOutput } from './followOutput';
import { ReadBackSign, useReadBack, type ReadBack } from './readBack';
import { INBOX_OFF_NOTE, useInboxPrefs } from './inboxView';
import { useEscalationAnswers } from './components/escalationAnswers';
import { ROOT_ANSWERS, useChildAnswers, useChildDrafts } from './childDrafts';
import { isBuiltinSlashCommand, slashHelp } from '../shared/slashCommands';
import type { EscalationAnswer, HostToWebview, PlannerBackend, SettingsChange, SentFile } from '../shared/protocol';
import { applyConversationPatch, EMPTY_PATCHED_VIEW, patchedBlocks } from '../shared/conversationPatch';
import { useChatBridge } from '../bridge';
import { ModelDiscoveryContext, RunnerModelNotesContext } from './modelLoading';
import { RunnerNamesContext } from '../design/runners';
import { vendorListingFailures, vendorListingWarning } from './vendorListing';

const STOP_ARM_MS = 2_000;

type Updatable<T> = T | ((prev: T) => T);

/** The conversation without its last line when that line says the shown error again: the error card says it once. */
function withoutRepeatOf(blocks: DisplayBlock[], error: string): DisplayBlock[] {
  const last = blocks.at(-1);
  const repeats = last?.type === 'message' && (last.role === 'error' || last.role === 'system') && last.text.trim() === error.trim();
  return repeats ? blocks.slice(0, -1) : blocks;
}

/** The dock's word on the supervisor, when there is one to speak of. */
/**
 * The run settings on the plan bar (ADR-0030): the user's level, and during a
 * run the run's own where a guard, a failure or another window left it
 * different.
 */
function runSettingsSummary(shown: { run: GlobalRunSettings; delegationPending?: boolean } | null, runSettings: RunSettings | undefined, isExecuting: boolean, delegationOffered: boolean): React.ReactNode {
  if (!shown) return null;
  const { run, delegationPending } = shown;
  const delegation = run.delegationTokens > 0 ? 'Subplanners on' : delegationPending ? 'Subplanners off' : null;
  const level = SUPERVISOR_LEVEL_LABEL[run.supervisorLevel];
  const actual = !isExecuting || !runSettings ? null
    : runSettings.unsupervised ? 'unsupervised'
    : (runSettings.supervisorLevel ?? 'off') !== run.supervisorLevel ? SUPERVISOR_LEVEL_LABEL[runSettings.supervisorLevel ?? 'off'] : null;
  return (
    <>
      <span className={`plan-dock-summary plan-supervisor${actual === 'unsupervised' ? ' plan-supervisor-stopped' : ''}`}>
        Supervisor: {level}{actual && ` → ${actual}`}
      </span>
      {run.mergeAtGatesAutomatically && <span className="plan-dock-summary">Merge automatically</span>}
      {run.autorun && <span className="plan-dock-summary">Autorun</span>}
      {delegationOffered && delegation && <span className="plan-dock-summary">{delegationPending ? `${delegation}: ${SUBPLANNER_PENDING}` : delegation}</span>}
    </>
  );
}

/** The chat's planner picker, as the desktop app and VS Code both spell it. */
const CHAT_PICK_PLANNER = '/planner';
/** A coding-agent planner's model while none is picked: its own default, a working state. */
const AGENT_DEFAULT_LABEL = AGENT_DEFAULT_MODEL[0].toUpperCase() + AGENT_DEFAULT_MODEL.slice(1);

/**
 * "Detecting coding agents…" while the host's detection is under way, or why
 * it failed with a Retry, so the first screen never waits on an answer that
 * is not coming.
 */
function Detecting({ error, onRetry }: { error: string | null; onRetry: () => void }) {
  if (error === null) return <>{DETECTING_AGENTS}</>;
  return (
    <span className="detection-failed">
      Couldn't detect coding agents: {error}{' '}
      <button type="button" className="btn-secondary" onClick={onRetry}>Retry</button>
    </span>
  );
}

/**
 * Which part of the chat a surface draws. `chat` is the one-column webview;
 * a surface with room for both (the desktop app) mounts two instances over one
 * bridge, `conversation` without the plan dock and `plan` as the dock's body
 * alone.
 */
export type ChatLayout = 'chat' | 'conversation' | 'plan';

/** A host that keeps the open card elsewhere (the desktop's Graph shares it with this list). */
export interface TaskSelection {
  taskId: string | null;
  onChange(taskId: string | null): void;
  /**
   * Open the task's chat in its own tab: a preview the next one replaces,
   * unless the user asked to keep it. Without it a chat opens as the host's
   * log tab.
   */
  onOpen?(taskId: string, view: 'chat', options?: { preview?: boolean }): void;
}

export default function App({ layout = 'chat', selection, readBack }: {
  layout?: ChatLayout;
  selection?: TaskSelection;
  /** The messages before the oldest one here, where the session is read from its end. */
  readBack?: ReadBack;
} = {}) {
  const bridge = useChatBridge();
  const touch = useTouch();
  const [host, dispatch] = useReducer(reduceHost, INITIAL_HOST_STATE);
  const [childTree, setChildTree] = useState<{ rootId: string; children: ChildPlanEntry[] }>({ rootId: '', children: [] });
  const [childView, setChildView] = useState<ChildPlanView | null>(null);
  const childViewRef = useRef<ChildPlanView | null>(null);
  childViewRef.current = childView;
  const [childConversation, setChildConversation] = useState(EMPTY_PATCHED_VIEW);
  const [childChoice, setChildChoice] = useState<string | null>(null);
  const [childNotice, setChildNotice] = useState<ChildNotice>(NO_CHILD_NOTICE);
  const childComposer = useChildDrafts(bridge, setChildNotice);
  const childAnswers = useChildAnswers(bridge, setChildNotice);
  // A childView on its way when the person left, of any child, is one the host
  // has since closed, so none is drawn until they open one again.
  const childLeft = useRef(false);
  const childOpener = useRef<HTMLElement | null>(null);
  /** The claims of the note on subplanners the host has still to answer. */
  const noteClaims = useRef(new Map<string, (show: boolean) => void>());
  /** What to land on in the child being opened. */
  const [land, setLand] = useState<PanelLanding & { childId: string }>();
  /** The row whose child plans are listed. */
  const choiceOpener = useRef<HTMLElement | null>(null);
  const inChild = childView !== null;
  /** What this surface shows once a child is asked for, here or in the plan list beside it. */
  const expectChild = () => {
    childLeft.current = false;
    childOpener.current ??= document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setChildChoice(null);
    setChildConversation(EMPTY_PATCHED_VIEW);
    setChildNotice(NO_CHILD_NOTICE);
  };
  useEffect(() => {
    if (inChild || !childOpener.current) return;
    // What opened it may have gone with its tab: the focus then stays in the chat, not on <body>.
    if (childOpener.current.isConnected) childOpener.current.focus();
    else chatContainerRef.current?.focus();
    childOpener.current = null;
  }, [inChild]);
  // The webview's own switch is false in any build; the host says (ADR-0055 D21).
  const told = host.runSettings?.delegationOffered === true;
  const delegationOffered = useDelegationOffered() || told;
  const {
    conversation, plan, isExecuting, isResearchActive, error, models, modelsByRunner,
    runnerList, enabledRunnerIds, pendingRunners, pendingPlanner, modelAllowlist, held, queue, planRevision, unsent, modesByRunner, runnerNotice, modelConfig,
    modelOptions, configuredProviders, providersKnown, planner, plannerKnown, plannerDetecting, runnersKnown, hostPlatform, detectionError, isReady, modelDiscoveryErrors, modelDiscoveryStale,
    runnerDiscoveryErrors, plannerDiscoveryErrors, modelDiscovery,
    skills, taskSkills, checkpoint, taskOutput, run, activity, starting, dockExpanded, dockHeight, settingsRequest, accountLimits, plannerTurnStartedAt,
  } = host;
  const setPlan = useCallback((v: Updatable<HostState['plan']>) => dispatch({ type: 'patchPlan', plan: v }), []);
  const setError = useCallback((v: string) => dispatch({ type: 'patchError', error: v }), []);
  const setIsReady = useCallback((v: boolean) => dispatch({ type: 'patchReady', ready: v }), []);
  const setDockHeight = useCallback((v: number | undefined) => dispatch({ type: 'patchDockHeight', height: v }), []);
  const setDockExpanded = useCallback((v: Updatable<boolean>) => dispatch({ type: 'patchDockExpanded', expanded: v }), []);
  const blocks = useMemo(() => patchedBlocks(conversation), [conversation]);
  const shownBlocks = useMemo(() => (error ? withoutRepeatOf(blocks, error) : blocks), [blocks, error]);
  useEffect(() => {
    if (delegationOffered && plan?.tasks.some((task) => task.type === 'delegated')) bridge.post({ type: 'refreshChildren' });
  }, [delegationOffered, plan]);
  const runners = useMemo(
    () => runnersOn({ runnerList, enabledRunnerIds, pendingRunners }),
    [runnerList, enabledRunnerIds, pendingRunners],
  );
  // The planner compacting holds the conversation as a turn does: Stop stops
  // it, a message waits for it, and the draft stays. Read from the blocks, so
  // a webview that reconnects mid-compaction knows it from what it is sent.
  const compaction = useMemo(() => [...blocks].reverse().find((b): b is CompactionBlock => b.type === 'compaction' && b.origin !== undefined), [blocks]);
  const compacting = compaction?.status === 'running';
  const plannerBusy = isResearchActive || compacting;
  // An API key is one of two ways in (ADR-0009): an installed coding agent
  // plans on its own subscription, so key-less is a working setup, not a
  // first-run wall.
  const canPlan = configuredProviders.length > 0 || planner.backends.some((b) => b.usable);
  // The /key-set tip says a key runs tasks on the built-in runner, so it is
  // noise to someone with a provider runner, and news to someone whose only
  // key serves the planner alone (Perplexity's). The terminal UI's rule too.
  const { providerKeySet } = keyTipContext(
    { ids: configuredProviders, known: providersKnown },
    { ids: runnerList.map((r) => r.id), known: runnersKnown },
  );
  const tipContext = useMemo<ComposerTipContext>(() => (providerKeySet === undefined ? {} : { providerKeySet }), [providerKeySet]);
  const hasContent = blocks.length > 0 || isResearchActive || isExecuting || !!error;
  /** The first screen is on show, with every signed-out agent's own row. */
  const emptyStateShown = !hasContent && isReady && canPlan;
  /** Nothing installed, or nothing that is signed in: the next step ends in a terminal, which tells this view nothing. */
  const noAgentReady = plannerKnown && configuredProviders.length === 0 && !planner.backends.some((b) => b.usable && b.auth?.state !== 'signed-out');
  useLookForAgents(!hasContent && isReady && noAgentReady, () => bridge.post({ type: 'lookForAgents' }));
  // Told as news only for a compaction this view saw run: one restored with
  // the transcript is history, already drawn where it happened.
  const seenRunning = useRef(new Set<string>());
  if (compaction && compacting) seenRunning.current.add(compaction.id);
  const compactionNews = compaction && seenRunning.current.has(compaction.id) ? compactionText(compaction) : '';
  /** A first Esc during a planner turn: one more within `STOP_ARM_MS` stops it. */
  const [stopArmed, setStopArmed] = useState(false);
  const [ownExpandedTaskId, setOwnExpandedTaskId] = useState<string | null>(null);
  const expandedTaskId = selection ? selection.taskId : ownExpandedTaskId;
  const onSelectionChange = useRef(selection?.onChange);
  onSelectionChange.current = selection?.onChange;
  const setExpandedTaskId = useCallback((taskId: string | null): void => {
    if (onSelectionChange.current) onSelectionChange.current(taskId);
    else setOwnExpandedTaskId(taskId);
  }, []);
  const [slashOutput, setSlashOutput] = useState('');
  const [showNewSessionConfirm, setShowNewSessionConfirm] = useState(false);
  /** The desktop's planner tab, in a window too short for an open setup and the empty conversation both. */
  const shortWindow = useShortWindow() && layout === 'conversation';
  const [setupCollapsed, setSetupCollapsed] = useState(shortWindow);
  /** The person opened or closed the setup themselves, or asked for its settings: theirs from then on. */
  const setupChosen = useRef(false);
  /** The app moved the setup, not the person: it lands at once, since a slide would leave an emptied panel over the conversation. */
  const [setupInstant, setSetupInstant] = useState(false);
  const [composerSession, setComposerSession] = useState(0);
  /** The approval card's Edit, which opens the run settings as the host's request does. */
  const [ownSettingsRequest, setOwnSettingsRequest] = useState(0);
  const [runExpanded, setRunExpanded] = useState(false);
  /** The coding agent whose login is running, by runner id: each action waits on its own. */
  const [pendingLogin, setPendingLogin] = useState<Record<string, true>>({});
  /** Each login that did not finish and why, by runner id: shown inline on the row or pill that asked. */
  const [loginFailure, setLoginFailure] = useState<Record<string, string>>({});
  /** Each login that finished signed in, by runner id, until another starts: the error that asked for it says so. */
  const [loginDone, setLoginDone] = useState<Record<string, true>>({});

  const messageListRef = useRef<HTMLDivElement | null>(null);
  const chatContainerRef = useRef<HTMLDivElement>(null);
  const planListRef = useRef<HTMLDivElement>(null);
  const dockBodyRef = useRef<HTMLDivElement>(null);
  const runSettingsRef = useRef<HTMLElement>(null);
  const processingRef = useRef(false);
  /** A start is with the host; a second click is the same start, not another. */
  const startPendingRef = useRef(false);
  const nextStartRequest = useRef(0);
  // Prefixed per page: a reload starts the count again, and an answer still
  // on its way to the old page must not match a click on the new one.
  const choiceRequestPrefix = useRef(Math.random().toString(36).slice(2));
  const nextChoiceRequest = useRef(0);
  const lastActivityRef = useRef(Date.now());
  const planRef = useRef(plan);
  planRef.current = plan;
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;

  useEffect(() => {
    processingRef.current = isResearchActive || isExecuting;
  }, [isResearchActive, isExecuting]);

  // What the plan's start control shows: a click's own request, or the run's
  // authoritative admission, until the first attempt makes it a run.
  const isStarting = !isExecuting && (starting || activity.starting);
  useEffect(() => {
    startPendingRef.current = isStarting;
  }, [isStarting]);

  // The pinned working line and the stack of queued prompts above the
  // composer take height from the list: each must be followed too, or the
  // newest output ends up past the fold.
  // An error is drawn at the end too.
  const [sent, setSent] = useState(0);
  const { shown: drawnBlocks, sign: readBackSign, list: readBackRef } = useReadBack<HTMLDivElement>(shownBlocks, readBack);
  const followRef = useFollowOutput<HTMLDivElement>([blocks, held, queue, plannerBusy, error], { follow: hasContent, sent });
  // On a phone the keyboard leaves no room to read it: it closes, and the words typed stay.
  useEffect(() => {
    const field = document.activeElement;
    if (touch && error && field instanceof HTMLElement && chatContainerRef.current?.contains(field)) field.blur();
  }, [touch, error]);
  const messageListCallbackRef = useCallback((el: HTMLDivElement | null) => {
    messageListRef.current = el;
    followRef(el);
    readBackRef(el);
  }, [followRef, readBackRef]);

  useEffect(() => {
    const handler = (msg: HostToWebview) => {
      lastActivityRef.current = Date.now();
      if (msg.type === 'restoreChat' && childViewRef.current) bridge.post({ type: 'refreshChildren' });
      // Another session's conversation: a half-typed message was written to the last one.
      if (msg.type === 'restoreChat') { setComposerSession((n) => n + 1); setChildChoice(null); }
      if (msg.type === 'children') { setChildTree({ rootId: msg.rootId, children: msg.children }); return; }
      if (msg.type === 'childClosed') { setChildView(null); setChildChoice(null); setChildConversation(EMPTY_PATCHED_VIEW); return; }
      // The plan list only asks for a child: the conversation beside it is what draws one.
      if (layout === 'plan' && (msg.type === 'childView' || msg.type === 'childConversation')) return;
      if (msg.type === 'childOpening') {
        setChildChoice(null);
        if (layout === 'plan') return;
        expectChild();
        // This surface's own opening knows where to land; another's says it here.
        const { childId, taskId } = msg;
        setLand((own) => (taskId === undefined ? (own?.childId === childId ? own : undefined) : { childId, task: taskId }));
        return;
      }
      if (msg.type === 'childView') { if (!childLeft.current) setChildView(msg.view); return; }
      if (msg.type === 'childConversation') { setChildConversation((current) => applyConversationPatch(current, msg.message)); return; }
      if (msg.type === 'childNotice') { setChildNotice({ childId: msg.childId, message: msg.message }); return; }
      if (msg.type === 'childMessageResult') return;
      if (msg.type === 'subplannerNoteClaimed') {
        noteClaims.current.get(msg.requestId)?.(msg.show);
        noteClaims.current.delete(msg.requestId);
        return;
      }
      // The login is this surface's own state, not the session's: it ends here
      // rather than in the reducer that mirrors the host.
      if (msg.type === 'plannerLoginEnded') {
        // Each agent's login is its own: one ending neither clears another's
        // pending action nor overwrites its failure.
        setPendingLogin((current) => {
          if (msg.runner === undefined) return {};
          const next = { ...current };
          delete next[msg.runner];
          return next;
        });
        setLoginDone((current) => {
          if (msg.runner === undefined) return current;
          const next = { ...current };
          if (msg.ok) next[msg.runner] = true;
          else delete next[msg.runner];
          return next;
        });
        setLoginFailure((current) => {
          if (msg.ok) {
            const next = { ...current };
            if (msg.runner !== undefined) delete next[msg.runner];
            return next;
          }
          return { ...current, [msg.runner ?? '']: msg.message ?? 'Sign-in did not finish.' };
        });
        return;
      }
      dispatch({ ...msg, now: Date.now() });
    };
    return bridge.subscribe(handler);
  }, [bridge]);

  useEffect(() => {
    bridge.post({ type: 'ready' });
    const fallback = setTimeout(() => setIsReady(true), 4000);
    return () => clearTimeout(fallback);
  }, []);

  const settingsAsked = settingsRequest + ownSettingsRequest;
  /** The last request for the settings that the setup has rendered open for. */
  const [settingsShown, setSettingsShown] = useState(0);
  useEffect(() => {
    if (settingsAsked === 0) return;
    setupChosen.current = true;
    // At once, not by the slide: a hidden, still-growing panel takes no focus and gives the scroll no height.
    setSetupInstant(true);
    setSetupCollapsed(false);
    setRunExpanded(true);
    setSettingsShown(settingsAsked);
  }, [settingsAsked]);

  // Focus after the section has rendered open, so the scroll lands on its full height.
  useEffect(() => {
    if (settingsShown === 0) return;
    runSettingsRef.current?.focus();
    runSettingsRef.current?.scrollIntoView({ block: 'nearest' });
  }, [settingsShown, runExpanded]);

  // The planner tab gives the conversation the room once there is one: the
  // setup is the step before it (docs/desktop/design.md, W2), a click away after.
  // A choice made in one conversation is not one made in the next (a session switch, a reload).
  const conversing = blocks.length > 0;
  const epoch = host.conversationEpoch;
  useEffect(() => {
    setupChosen.current = false;
  }, [epoch]);
  // Until the person chooses, the setup opens only where the window has room for it and the empty conversation's heading.
  useEffect(() => {
    if (setupChosen.current) return;
    setSetupInstant(true);
    setSetupCollapsed(shortWindow);
  }, [epoch, shortWindow]);
  useEffect(() => {
    if (layout !== 'conversation' || !conversing || setupChosen.current) return;
    setupChosen.current = true;
    setSetupInstant(true);
    setSetupCollapsed(true);
  }, [layout, conversing, epoch]);

  const pushSystem = useCallback((text: string) => {
    bridge.post({ type: 'addNote', text });
  }, []);

  // Watchdog: if the planner is "working" but nothing has arrived from the
  // host for a long stretch (a turn's end was lost, the turn died silently),
  // unlock the input instead of leaving the chat bricked. A harness planner
  // quiet on screen still sends liveness, so only real silence trips it; the
  // window is generous — non-streaming providers can legitimately stay quiet
  // for a minute while a model thinks. A turn waiting on the user's approval
  // card is quiet by design, and must never be called a hang.
  const WATCHDOG_MS = 120_000;
  const approvalWaiting = useMemo(
    () => blocks.some((b) => b.type === 'approval' && b.status === 'pending'),
    [blocks],
  );
  useEffect(() => {
    if (!isResearchActive || approvalWaiting) return;
    lastActivityRef.current = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - lastActivityRef.current < WATCHDOG_MS) return;
      dispatch({ type: 'turnLost' });
      pushSystem('The planner stopped responding, so the input was re-enabled. Your last message may not have been processed: try sending it again.');
    }, 5_000);
    return () => clearInterval(timer);
  }, [isResearchActive, approvalWaiting, pushSystem]);

  const handleNewSession = useCallback(() => {
    dispatch({ type: 'resetSession', kind: 'new' });
    // A distinct message from stopResearch: /new resets the whole session,
    // while Stop only aborts the current planner turn.
    bridge.post({ type: 'newSession' });
  }, []);

  const handleEscalationAnswer = useCallback((answer: EscalationAnswer) => {
    bridge.post({ type: 'answerEscalation', ...answer });
  }, []);
  const escalationAnswers = useEscalationAnswers(handleEscalationAnswer);
  const inboxView = useInboxPrefs(bridge);
  const { update: updateInboxView } = inboxView;
  const handleToggleInbox = useCallback(() => updateInboxView({ open: !inboxView.open }), [inboxView.open, updateInboxView]);

  const handleSend = useCallback((text: string, files?: SentFile[]) => {
    setSent((n) => n + 1);
    setSlashOutput('');
    const attachments = files ? { attachments: files } : {};
    // Which of them there are, and what each opens, is the touch surface's host's to say.
    if (touch && isBuiltinSlashCommand(text)) {
      dispatch({ type: 'commandSent' });
      bridge.post({ type: 'sendMessage', text, typed: true });
      return;
    }
    if (text === '/new') {
      const hasContent = blocksRef.current.length > 0 || planRef.current !== null;
      if ((hasContent || processingRef.current) && !showNewSessionConfirm) {
        setShowNewSessionConfirm(true);
        return;
      }
      setShowNewSessionConfirm(false);
      handleNewSession();
      return;
    }
    if (/^\/inbox(\s|$)/i.test(text)) {
      updateInboxView({ enabled: !inboxView.enabled });
      if (inboxView.enabled) bridge.post({ type: 'addNote', text: INBOX_OFF_NOTE });
      return;
    }
    if (text === '/help') {
      setSlashOutput(slashHelp());
      return;
    }

    if (text.startsWith('/')) {
      dispatch({ type: 'commandSent' });
      // A built-in's files stay in the composer (ChatInput's takeFiles); a skill's go with it.
      bridge.post({ type: 'sendMessage', text, runners, typed: true, ...attachments });
      return;
    }

    if (plannerBusy) {
      bridge.post({ type: 'holdPrompt', text, ...attachments });
      return;
    }

    setShowNewSessionConfirm(false);
    // Locked at once rather than when the turn opens: the host may take a
    // moment to start it, and a second send in between would race the first.
    dispatch({ type: 'turnRequested' });
    bridge.post({ type: 'sendMessage', text, runners, typed: true, ...attachments });
  }, [runners, handleNewSession, showNewSessionConfirm, plannerBusy, inboxView.enabled, updateInboxView, touch]);

  // The pills are the open session's saved list, which its planner turns read
  // (ADR-0086), so a click asks the host to save it for that session. The
  // request names the state wanted, which keeps a quick second click or a
  // repeat from flipping it back; the pill shows the click until the host
  // answers this request.
  const handleRunnerPill = useCallback((runnerId: RunnerId, enabled: boolean) => {
    nextChoiceRequest.current += 1;
    const requestId = `${choiceRequestPrefix.current}-${nextChoiceRequest.current}`;
    dispatch({ type: 'runnerChoiceRequested', runnerId, enabled, requestId });
    bridge.post({ type: 'setRunnerEnabled', runnerId, enabled, requestId });
  }, []);

  const handleConfigureApiKey = useCallback(() => {
    bridge.post({ type: 'sendMessage', text: '/key-set', runners });
  }, [runners]);

  // Asked whenever the empty screen comes up, and let go with it: the next one's last session is another.
  const lastGoalShown = emptyStateShown && !touch;
  useEffect(() => {
    if (!lastGoalShown) return;
    bridge.post({ type: 'readLastGoal' });
    return () => dispatch({ type: 'lastGoal', last: null, now: Date.now() });
  }, [lastGoalShown]);

  const handleOpenSession = useCallback((sessionId: string) => bridge.post({ type: 'openSession', sessionId }), []);

  const handleLoadSession = useCallback(() => {
    bridge.post({ type: 'sendMessage', text: '/sessions', runners });
  }, [runners]);

  // A task card's own edit shows at once; the host's next plan settles it.
  const echoTask = useCallback((taskId: string, patch: Partial<Task>) => {
    const patchIn = (tasks: SurfaceTask[]): SurfaceTask[] => tasks.map((t) => {
      if (t.id === taskId) return { ...t, ...patch };
      return t.subtasks.length > 0 ? { ...t, subtasks: patchIn(t.subtasks) } : t;
    });
    setPlan((current) => (current ? { ...current, tasks: patchIn(current.tasks) } : current));
  }, []);

  // The plan an edit is made on, for a host that refuses one made on an old plan.
  const revisionRef = useRef(planRevision);
  revisionRef.current = planRevision;
  const madeOn = useCallback((revision = revisionRef.current) => (revision === undefined ? {} : { revision }), []);

  const handlePromptChange = useCallback((taskId: string, prompt: string, revision?: string) => {
    bridge.post({ type: 'editTask', taskId, edit: { kind: 'prompt', prompt }, ...madeOn(revision) });
    echoTask(taskId, { prompt, description: prompt });
  }, [echoTask, madeOn]);

  // No optimistic removal: the host asks for confirmation, so the card must
  // survive a "Cancel" and only disappear when the host echoes the new plan.
  const handleRemoveTask = useCallback((taskId: string) => {
    bridge.post({ type: 'removeTask', taskId, ...madeOn() });
  }, [madeOn]);

  // Not echoed either: the host validates the edit against the whole graph and
  // refuses some lists, so the checkboxes must show what was accepted.
  const handleDependenciesChange = useCallback((taskId: string, dependencies: string[]) => {
    bridge.post({ type: 'editTask', taskId, edit: { kind: 'dependencies', dependencies }, ...madeOn() });
  }, [madeOn]);

  const handleAddTask = useCallback((draft: TaskDraft) => {
    bridge.post({ type: 'addTask', draft, ...madeOn() });
  }, [madeOn]);

  // Activation-time discovery can cache a degraded (empty) catalog for a runner
  // that was cold or unconfigured at that moment (see ModelDiscovery's
  // warnDegradedDiscovery). Unlike the TUI's task-model picker, which
  // re-fetches on every open, this webview only refreshes on activation, a
  // config change, or reconnect — so a stale empty list for an already-
  // assigned task's runner never self-heals on its own. Re-discover whenever a
  // task's model dropdown opens, same as the TUI does.
  const handleModelsRefreshNeeded = useCallback(() => {
    bridge.post({ type: 'refreshModels' });
  }, []);

  /** A Retry or Refresh the user clicked: a host that holds a list asks the runner again. */
  const handleModelsRefresh = useCallback(() => {
    bridge.post({ type: 'refreshModels', rediscover: true });
  }, []);

  // The host's refresh re-probes every agent and re-reads the login shell's
  // PATH, so an agent installed while the window was open is found; the next
  // planner list or failure is its answer.
  const [redetect, setRedetect] = useState<RedetectState>('idle');
  const handleDetectAgain = useCallback(() => {
    setRedetect('running');
    bridge.post({ type: 'refreshModels', rediscover: true });
  }, []);
  useEffect(() => {
    setRedetect((current) => (current === 'running' ? 'none-found' : current));
  }, [planner, detectionError]);

  // No planner was ready: its way out (an install, a sign-in) happens outside
  // the window, so trying again means looking again, not only closing the box.
  // A turn that failed is tried again by sending its message again, which
  // the conversation shows already.
  const handleTryAgain = useCallback(() => {
    if (host.errorCode === 'planner_not_ready') bridge.post({ type: 'refreshModels', rediscover: true });
    setError('');
    if (host.errorResend === undefined) return;
    dispatch({ type: 'turnRequested' });
    bridge.post({ type: 'sendMessage', text: host.errorResend, runners, typed: true, again: true });
  }, [host.errorCode, host.errorResend, setError, runners]);

  // A sign-in that finished answered the error it was asked from; the next one asks again.
  useEffect(() => setLoginDone({}), [error]);

  const handleOpenLink = useCallback((url: string) => {
    bridge.post({ type: 'openLink', url });
  }, []);

  const handleModelChange = useCallback((taskId: string, assignment: TaskModelAssignment) => {
    bridge.post({ type: 'editTask', taskId, edit: { kind: 'model', assignment }, ...madeOn() });
    echoTask(taskId, { assignedModel: assignment });
  }, [echoTask, madeOn]);

  // Only the runner is echoed optimistically. The model, effort and mode that
  // follow from it come from the new runner's catalog, which only the host can
  // read — guessing them here would display an unspawnable assignment until the
  // retargeted plan arrives.
  const handleRunnerChange = useCallback((taskId: string, runner: string) => {
    bridge.post({ type: 'editTask', taskId, edit: { kind: 'runner', runner }, ...madeOn() });
    echoTask(taskId, { assignedRunner: runner });
  }, [echoTask, madeOn]);

  const handleModeChange = useCallback((taskId: string, mode: string) => {
    bridge.post({ type: 'editTask', taskId, edit: { kind: 'mode', mode }, ...madeOn() });
    echoTask(taskId, { taskMode: mode });
  }, [echoTask, madeOn]);

  const handleSkillsChange = useCallback((taskId: string, skills: string[]) => {
    bridge.post({ type: 'editTask', taskId, edit: { kind: 'skills', skills }, ...madeOn() });
    echoTask(taskId, { skills: skills.length > 0 ? skills : undefined });
  }, [echoTask, madeOn]);

  const handleOpsChange = useCallback((taskId: string, ops: boolean) => {
    bridge.post({ type: 'editTask', taskId, edit: { kind: 'ops', ops }, ...madeOn() });
    echoTask(taskId, { ops });
  }, [echoTask, madeOn]);

  const handleRetry = useCallback((taskId: string) => {
    bridge.post({ type: 'sendSystemCommand', command: 'retry', taskId });
  }, []);

  // The controls below go through the command seam, which keeps each one in
  // the timeline, a refusal too: a note written here first could only
  // contradict that line.
  const handleSkip = useCallback((taskId: string) => {
    bridge.post({ type: 'sendSystemCommand', command: 'skip', taskId });
  }, []);

  const handleCancel = useCallback((taskId: string) => {
    bridge.post({ type: 'sendSystemCommand', command: 'cancel', taskId });
  }, []);

  const handleCancelResend = useCallback(() => {
    bridge.post({ type: 'sendSystemCommand', command: 'cancelPlannerResend' });
    pushSystem('Resend cancelled: what waits goes with your next message.');
  }, [pushSystem]);

  const handleRetryCompaction = useCallback(() => {
    bridge.post({ type: 'sendSystemCommand', command: 'retryPlannerCompaction' });
  }, []);

  const handleCancelResume = useCallback((taskId: string) => {
    bridge.post({ type: 'sendSystemCommand', command: 'cancelResume', taskId });
  }, []);

  const handleResumeNow = useCallback((taskId: string) => {
    bridge.post({ type: 'sendSystemCommand', command: 'resumeNow', taskId });
  }, []);

  const handleForceStart = useCallback((taskId: string) => {
    bridge.post({ type: 'sendSystemCommand', command: 'forceStart', taskId });
  }, []);

  const requestStart = useCallback(() => {
    // Shown before the host is even asked, and only once: two clicks while
    // the first is still with the host are one start.
    if (startPendingRef.current) return;
    const requestId = nextStartRequest.current + 1;
    nextStartRequest.current = requestId;
    startPendingRef.current = true;
    dispatch({ type: 'startRequested', requestId });
    bridge.post({ type: 'sendSystemCommand', command: 'executePlan', requestId });
  }, []);

  const handleExecutePlan = requestStart;

  const handleApproveAll = requestStart;

  const handleStopExecution = useCallback(() => {
    bridge.post({ type: 'sendSystemCommand', command: 'stopExecution' });
  }, []);

  const handleRunTask = useCallback((taskId: string) => {
    bridge.post({ type: 'sendSystemCommand', command: 'runTask', taskId });
  }, []);

  // The log tab is the host's webview panel (ADR-0018, V1); the chat only asks
  // for it. Opening is idempotent host-side — an open tab is focused.
  const onOpenTask = useRef(selection?.onOpen);
  onOpenTask.current = selection?.onOpen;
  const handleOpenTaskLog = useCallback((taskId: string) => {
    if (onOpenTask.current) onOpenTask.current(taskId, 'chat');
    else bridge.post({ type: 'openTaskLog', taskId });
  }, []);

  // The card is where a task's evidence is, so opening the task is opening its
  // card in the dock, whatever the user had collapsed.
  const handleOpenEscalatedTask = useCallback((taskId: string) => {
    setDockExpanded((v) => nextDock(v, 'user-expanded'));
    setExpandedTaskId(taskId);
  }, []);

  // A handoff's saved patch is a workspace file beside the attempt's log
  // (ADR-0050): the host opens it in an editor tab, as it opens a run's diff.
  const handleOpenPatch = useCallback((path: string) => {
    bridge.post({ type: 'openFile', path });
  }, []);

  // A card's message box (ADR-0018, M1; ADR-0023, F1) uses the same routes the
  // task log does: a plain message through the command seam, Send now through
  // the Session's force send.
  const handleTaskMessage = useCallback((taskId: string, text: string) => {
    bridge.post({ type: 'sendTaskMessage', taskId, text });
  }, []);

  const handleTaskMessageNow = useCallback((taskId: string, text: string) => {
    bridge.post({ type: 'sendTaskMessageNow', taskId, text });
  }, []);

  const handleMarkComplete = useCallback((taskId: string) => {
    bridge.post({ type: 'sendSystemCommand', command: 'markComplete', taskId });
  }, []);

  const handleMarkIncomplete = useCallback((taskId: string) => {
    bridge.post({ type: 'sendSystemCommand', command: 'markIncomplete', taskId });
  }, []);

  // The host asks core what goes with the task and confirms in a real modal.
  const handleRevert = useCallback((taskId: string) => {
    bridge.post({ type: 'sendSystemCommand', command: 'revertTask', taskId });
  }, []);

  // The card answers into the same resolution every surface uses; the outcome
  // comes back as `approval_settled` and redraws the card.
  const handleResolveApproval = useCallback((id: string, granted: boolean) => {
    bridge.post({ type: 'resolveApproval', id, granted });
  }, []);

  // Whether the composer is empty, as it last said: the newest row's × must
  // do what Esc does, and Esc is told this by the composer itself.
  const composerEmptyRef = useRef(true);
  const [composerEmpty, setComposerEmpty] = useState(true);
  const handleComposerEmpty = useCallback((empty: boolean) => { composerEmptyRef.current = empty; setComposerEmpty(empty); }, []);
  const [chosenGoal, setChosenGoal] = useState<{ text: string; seq: number } | null>(null);
  const chooseGoal = useCallback((text: string) => setChosenGoal((last) => ({ text, seq: (last?.seq ?? 0) + 1 })), []);

  // Takes back the newest held prompt. It refills an empty composer; over a
  // draft it is discarded, so taking it back never buries what is being typed.
  const handleUnsend = useCallback((toComposer: boolean) => {
    bridge.post({ type: 'unsendPrompt', toComposer });
  }, []);

  // Send now (ADR-0023, F5): stop the planner turn and send everything held,
  // glued in the order typed with `text` last, as one message ahead of
  // anything else. `text` is empty when only what is held goes. With no turn
  // running it is a plain send. A built-in slash command is the host's either
  // way — the hold never applies to commands — but a skill invocation
  // (`/name …`) is a planner prompt, so Send now stops the turn.
  const handleSendNow = useCallback((text: string, files?: SentFile[]) => {
    if (isBuiltinSlashCommand(text) || (!plannerBusy && (text || files))) {
      handleSend(text, files);
      return;
    }
    if (!plannerBusy) return;
    setSent((n) => n + 1);
    setSlashOutput('');
    setStopArmed(false);
    bridge.post({ type: 'sendMessageNow', text, ...(files ? { attachments: files } : {}) });
  }, [plannerBusy, handleSend]);

  // The host asks before anything is deleted.
  const removeAttachments = useCallback(() => bridge.post({ type: 'removeAttachments' }), []);

  // A touch surface reads and opens them itself, or not at all.
  const hostFiles = useHostFiles(bridge);
  const sentFiles = touch ? touch.sentFiles ?? null : hostFiles;

  // The held group's own Send all now sends only what is held; the composer's
  // draft stays where it is.
  const handleSendHeldNow = useCallback(() => {
    setSlashOutput('');
    setStopArmed(false);
    bridge.post({ type: 'sendMessageNow', text: '' });
  }, []);

  // Prompts waiting for the next planner turn: the queue every client of the
  // session shares, any of which can be removed by name, then what this chat
  // still holds itself. Only the newest held carries the ×: unsend takes it, as
  // Esc does, so it never promises another.
  const pending = useMemo((): PendingMessage[] => [
    ...queue.map(({ id, text, own, attachments }): PendingMessage => ({
      key: id,
      text,
      attachments,
      state: 'queued',
      onRemove: () => bridge.post({ type: 'unqueuePrompt', id, toComposer: composerEmptyRef.current }),
      removeTitle: own ? 'Take back' : 'Remove this message',
    })),
    ...held.map(({ text, attachments }, index): PendingMessage => ({
      key: String(index),
      text,
      attachments: attachments && attachedNames(attachments),
      state: 'queued',
      onRemove: index === held.length - 1 ? () => handleUnsend(composerEmptyRef.current) : undefined,
      removeTitle: 'Take back (Esc)',
    })),
  ], [queue, held, handleUnsend]);

  const stopTurn = useCallback(() => {
    dispatch({ type: 'turnStopped' });
    bridge.post({ type: 'stopResearch' });
  }, []);

  // Esc during a planner turn, in order of intent: take back the newest queued
  // prompt, else arm a stop, else commit it. Outside a turn it is the input's.
  // The stop is the turn's even mid-run: Esc Esc never halts the tasks.
  const handleEscape = useCallback((composerEmpty: boolean): boolean => {
    if (expandedTaskId !== null) {
      setExpandedTaskId(null);
      return true;
    }
    if (!plannerBusy) return false;
    // Esc takes back only what this client typed; another's goes by its ×.
    if (held.length > 0 || queue.some((p) => p.own)) {
      setStopArmed(false);
      handleUnsend(composerEmpty);
    } else if (stopArmed) {
      setStopArmed(false);
      stopTurn();
    } else {
      setStopArmed(true);
    }
    return true;
  }, [expandedTaskId, plannerBusy, held, queue, stopArmed, handleUnsend, stopTurn]);

  // Esc closes an open card first, wherever in this app focus is. Inner
  // handlers (card editors, pickers, the input) mark theirs with
  // preventDefault, so one Esc does one thing. A host that draws other layers
  // beside the app (the desktop's drawers and dialogs) keeps their Esc theirs,
  // and an app the host keeps mounted but hidden takes no Esc at all.
  useEffect(() => {
    if (expandedTaskId === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const root = (chatContainerRef.current ?? planListRef.current)?.parentElement;
      // Not checkVisibility(): the root may be display: contents.
      if (root?.closest('[hidden]')) return;
      const target = e.target instanceof Node ? e.target : null;
      if (root && target && target !== document.body && !root.contains(target)) return;
      e.preventDefault();
      setExpandedTaskId(null);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [expandedTaskId]);

  // The pairing is what keeps a stray tap from cancelling a turn, so an arm
  // lapses on its own, and never outlives the turn it was aimed at.
  useEffect(() => {
    if (!stopArmed) return;
    if (!plannerBusy) {
      setStopArmed(false);
      return;
    }
    const timer = setTimeout(() => setStopArmed(false), STOP_ARM_MS);
    return () => clearTimeout(timer);
  }, [stopArmed, plannerBusy]);

  /** The questions the plan's rows have a form for. */
  const offeredHere = useMemo(() => offeredQuestions(plan, run.tasks), [plan, run.tasks]);

  // Kept with the children's answers, not in the row: a refusal can come when
  // the row has moved on, or its question has.
  const rootAnswersFor = (taskId: string) => childAnswers.of({ sessionId: ROOT_ANSWERS, title: findTask(run.tasks, taskId)?.title ?? '' });
  const rootAnswers = rootAnswersFor('');

  /** The questions answered here, until the run no longer carries them: what the host took is still in the last view it sent. */
  const [answeredHere, setAnsweredHere] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => setAnsweredHere((now) => { const left = [...now].filter((key) => offeredHere.has(key)); return left.length === now.size ? now : new Set(left); }), [offeredHere]);

  const rowAnswers: RowAnswers = {
    given: (taskId, question) => answeredHere.has(JSON.stringify([taskId, question])) && rootAnswers.refusal(taskId, question) === undefined,
    refusal: rootAnswers.refusal,
    delegated: (taskId) => delegationOffered && findTask(run.tasks, taskId)?.type === 'delegated',
    draft: rootAnswers.draft,
    edit: (taskId, question, draft) => rootAnswersFor(taskId).edit(taskId, question, draft),
    // Reject resumes the paused agent with the reason, rather than cancelling the task.
    give: (taskId, given) => {
      const answerId = rootAnswersFor(taskId).give(taskId, given);
      setAnsweredHere((now) => new Set(now).add(JSON.stringify([taskId, given.question])));
      if (checkpoint?.taskId === taskId) dispatch({ type: 'checkpointAnswered', answerId });
    },
    // Only a checkpoint a runner still hears offers Approve: a reloaded one's guide is written for a fresh start, not for this form's buttons.
    guide: (taskId) => (run.escalations ?? []).find((e) => e.kind === 'checkpoint' && !e.plan && e.task?.id === taskId && e.options.some((o) => o.id === 'approve'))?.guide,
  };

  // The host owns every isolation action: opening the diff, and the merge,
  // discard and cleanup that touch the user's real branches.
  const handleIsolationAction = useCallback((action: 'reviewDiff' | 'merge' | 'discard' | 'cleanup' | 'resolveConflict', taskId?: string) => {
    bridge.post({ type: 'isolationAction', action, taskId });
  }, []);

  const handleDockResize = useCallback((height: number) => {
    setDockHeight(height);
    bridge.post({ type: 'setPlanDockHeight', height });
  }, []);
  const handleShowPlan = useCallback(() => setDockExpanded((v) => nextDock(v, 'user-expanded')), []);

  const handleResolveConflict = useCallback((taskId: string) => {
    handleIsolationAction('resolveConflict', taskId);
  }, [handleIsolationAction]);

  // Only what is happening now; an idle composer shows a command tip instead (#137).
  const getPlaceholder = (): string | undefined => {
    // One line on a phone; a message sent early is listed as waiting.
    if (touch) return undefined;
    if (compacting) return 'Queue a message for when the context is compacted...';
    if (isResearchActive) return 'Queue a message for when the planner is done...';
    if (isExecuting) return 'AI is working...';
    if (isStarting) return 'Starting the plan...';
    return undefined;
  };

  // With no plan yet, the last word the planner had is what a reply answers.
  // The tip has taken the placeholder, so this cue sits under the input instead
  // of replacing it (#137).
  const replyCue = (): string | undefined => {
    if (getPlaceholder() !== undefined) return undefined;
    if (plan && plan.tasks.length > 0) return undefined;
    // The usage line always sits last (core keeps it there), so look for the
    // last thing said rather than the last block. A later user message answers
    // the planner, and streaming text is not a settled reply yet.
    const last = [...blocks].reverse().find((b) => b.type === 'message');
    return last?.type === 'message' && last.role === 'planner' && !last.streaming
      ? 'Reply to the planner'
      : undefined;
  };

  const plannerModels = useMemo(
    () => plannerModelsOf({ planner, modelsByRunner, modelOptions, modelConfig }),
    [planner, modelsByRunner, modelOptions, modelConfig],
  );
  const typedPlannerModel = useCallback((typed: string) => typedPlannerModelId(planner.provider, typed), [planner.provider]);

  // Unknown (a runner's own catalog, or one that lists no inputs) keeps the composer's note up.
  const plannerReadsImages = plannerModels.listed.find((m) => m.modelId === modelConfig?.orchestrator)?.readsImages;

  // The planner the list was drawn for goes with the pick, so a host never pairs one vendor with another's model.
  const handleOrchestratorModelChange = useCallback((assignment: TaskModelAssignment) => {
    bridge.post({ type: 'setPlannerModel', provider: planner.provider, modelId: assignment.modelId, effort: assignment.thinkingEffort });
  }, [planner.provider]);

  const billedRunners = useMemo(() => runnerList.map((r) => ({ id: r.id, name: r.displayName, enabled: runners.includes(r.id), perToken: r.perToken })), [runnerList, runners]);
  const note = useSubplannerNote({
    // The plan beside a conversation draws none: the conversation does.
    about: layout === 'plan' || !host.runSettings || !runnersKnown ? null : subplannerNoteAbout(host.runSettings.run, delegationOffered, billedRunners),
    session: host.conversationEpoch,
    // The plan as loaded can still read approved in a run: the run's own word tells.
    running: isExecuting || activity.starting || activity.running || activity.scheduled || host.sessionLoading,
    claim: (ids) => new Promise((resolve) => {
      const requestId = `${choiceRequestPrefix.current}-note-${nextChoiceRequest.current++}`;
      noteClaims.current.set(requestId, resolve);
      bridge.post({ type: 'claimSubplannerNote', runners: ids, requestId });
    }),
  });
  const handleSettingsChange = useCallback((change: SettingsChange) => {
    bridge.post({ type: 'changeSettings', change });
  }, []);

  // The host resolves the target backend's model catalog before it answers,
  // and that discovery can spawn a cold CLI (ADR-0009), so the pill would sit
  // unchanged for the whole wait. Light the pick at once and hold it until the
  // host answers this request: the host, not this, decides, so a switch it
  // declined or failed settles on the planner it reports, and a planner state
  // sent for an earlier pick or an unrelated detection leaves a later pick lit.
  const activePlanner = pendingPlanner?.provider ?? planner.provider;
  /** The backend behind that choice, whose own auth verdict the Settings row carries. */
  const activeBackend = planner.backends.find((b) => b.id === activePlanner);
  /**
   * While a switch is with the host, the model, effort and catalog on hand are
   * the previous planner's: offering them would save a model for a runner that
   * is no longer the planner, so the picker waits for the answer.
   */
  const switchingTo = pendingPlanner
    ? planner.backends.find((b) => b.id === pendingPlanner.provider)?.label ?? pendingPlanner.provider
    : undefined;

  const handlePlannerChange = useCallback((provider: string) => {
    // Already the planner, or already asked for: a repeat would run the switch twice.
    if (provider === (pendingPlanner?.provider ?? planner.provider)) return;
    nextChoiceRequest.current += 1;
    const requestId = `${choiceRequestPrefix.current}-${nextChoiceRequest.current}`;
    dispatch({ type: 'plannerChoiceRequested', provider, requestId });
    bridge.post({ type: 'setPlanner', provider, requestId });
  }, [planner.provider, pendingPlanner]);

  // Before the host sends the runner list every task would read as on a runner that is off.
  const runnerScope = useMemo(
    () => (runnersKnown ? { enabledRunners: enabledRunnerIds, allowlist: modelAllowlist, models: modelsByRunner } : undefined),
    [runnersKnown, enabledRunnerIds, modelAllowlist, modelsByRunner],
  );

  // The coding agents the host lists as planners are listed whether or not they
  // are installed, which `runnerList` (installed runners only) cannot say. That
  // full list is kept only to name what to install; the pills offer the usable
  // subset alone, so an unavailable agent is left off rather than struck through
  // (ADR-0009).
  const agentNames = planner.backends.filter((b) => b.kind === 'harness').map((b) => b.label);
  const offeredBackends = planner.backends.filter((b) => b.usable);

  /** What each installed coding agent's own status probe said, keyed by runner id. */
  const runnerAuth = useMemo<Record<string, RunnerAuth | undefined>>(() => {
    const byRunner: Record<string, RunnerAuth | undefined> = {};
    for (const backend of planner.backends) byRunner[backend.runner ?? backend.id] = backend.auth;
    return byRunner;
  }, [planner.backends]);

  /** A pill's own action: that agent's login, without switching the planner to it. */
  const handleRunnerLogin = useCallback((runner: string) => {
    setLoginFailure((current) => {
      const next = { ...current };
      delete next[runner];
      return next;
    });
    setLoginDone((current) => {
      const next = { ...current };
      delete next[runner];
      return next;
    });
    setPendingLogin((current) => ({ ...current, [runner]: true }));
    bridge.post({ type: 'loginPlanner', runner });
  }, []);

  /**
   * What each signed-out agent's surfaces say and what their Log in does, keyed
   * by runner id. The words are the terminal UI's, since this chat takes the
   * same `/login <runner>` and `/key-set` (ADR-0052).
   */
  const signInByRunner = useMemo<Record<string, RunnerSignInView>>(() => {
    const byRunner: Record<string, RunnerSignInView> = {};
    for (const backend of planner.backends) {
      const runner = backend.runner ?? backend.id;
      if (backend.auth?.state !== 'signed-out') continue;
      const signIn: RunnerSignIn | undefined = signInOfVerdict(runner, backend.label, backend.auth);
      const hint = describeRunnerSignIn({ state: 'signed-out', ...(signIn ? { signIn } : {}) }, TERMINAL_UI_SIGN_IN)
        ?? `${backend.label} is not signed in.`;
      const action = signInAction(signIn);
      const provider = signIn?.key?.provider;
      byRunner[runner] = {
        label: backend.label,
        hint,
        ...(setsUpKey(signIn) ? { setsUp: true } : {}),
        // An account's folder reaches the agent only through Ordewell: its bare command would sign in the default one (ADR-0082).
        ...(signIn?.login && !setsUpKey(signIn) && !isAccountRunnerId(runner) ? { command: signIn.login.join(' ') } : {}),
        ...(provider ? { keyProvider: provider } : {}),
        ...(action === 'login' ? { logIn: () => handleRunnerLogin(runner) } : {}),
        // A key needs no runner process, so nothing waits on it: the key entry is the whole action.
        ...(action === 'key' && provider ? { logIn: () => bridge.post({ type: 'sendMessage', text: `/key-set ${provider}`, runners }) } : {}),
      };
    }
    return byRunner;
  }, [planner.backends, handleRunnerLogin, runners]);

  /** Every error's sign-in, the banner's and a signed-out turn's, shares the pills' login. */
  const errorSignIn = useMemo<ErrorSignInActions>(() => ({
    pending: pendingLogin,
    done: loginDone,
    failure: loginFailure,
    onLogIn: handleRunnerLogin,
    onKey: (provider) => bridge.post({ type: 'sendMessage', text: `/key-set ${provider}`, runners }),
  }), [pendingLogin, loginDone, loginFailure, handleRunnerLogin, runners]);


  /**
   * Every signed-out coding agent, not only the one planning: the login is each
   * one's own fix, and the active planner leads because its refusal is the one
   * about to bite. The rows keep the host's list order after that.
   */
  const signedOutPlanners = useMemo<SignedOutPlannerRow[]>(() => {
    const rows = planner.backends
      .filter((b) => b.kind === 'harness' && b.auth?.state === 'signed-out')
      .map((b) => {
        const runner = b.runner ?? b.id;
        return {
          id: b.id,
          runner,
          label: b.label,
          pending: Boolean(pendingLogin[runner]),
          failure: loginFailure[runner],
          hint: signInByRunner[runner]?.hint,
          ...(signInByRunner[runner]?.setsUp ? { setsUp: true } : {}),
          ...(signInByRunner[runner]?.command ? { command: signInByRunner[runner].command } : {}),
          ...(signInByRunner[runner]?.logIn ? { onLogIn: signInByRunner[runner].logIn } : {}),
        };
      });
    // Stable sort: the active planner first, everything else as the host listed it.
    return rows.sort((a, b) => Number(b.id === activePlanner) - Number(a.id === activePlanner));
  }, [planner.backends, activePlanner, pendingLogin, loginFailure, signInByRunner]);

  const choiceByRunner = useMemo(() => runnerChoicesOf({ runnerList, planner }), [runnerList, planner]);

  /** A planner row's choice: a vendor has no sign-in of its own, so it is always choosable. */
  const plannerChoice = useCallback(
    (b: PlannerBackend): RunnerChoice => (b.kind === 'harness' ? choiceByRunner[b.runner ?? b.id] : undefined) ?? READY_CHOICE,
    [choiceByRunner],
  );

  /**
   * A row's one way back, through the paths the hosts already answer: the
   * agent's own login or key entry, or the refresh that asks every agent and
   * catalog again. None re-picks or sends anything once it is done.
   */
  const recoveryFor = useCallback((runner: string, choice: RunnerChoice | undefined): RunnerRecoveryView | undefined => {
    switch (choice?.recovery?.kind) {
      // Set up runs the same login as Sign in: for an agent whose own setup is its only way to a key.
      case 'sign-in':
      case 'set-up': {
        const logIn = signInByRunner[runner]?.logIn;
        return logIn ? { run: logIn, pending: Boolean(pendingLogin[runner]) } : undefined;
      }
      case 'add-key': {
        // Only ever the key entry, on the agent's own vendor where it has one: never its login.
        const provider = signInByRunner[runner]?.keyProvider;
        return { run: () => bridge.post({ type: 'sendMessage', text: provider ? `/key-set ${provider}` : '/key-set', runners }) };
      }
      case 'refresh-models':
      case 'retry':
        return { run: handleModelsRefresh };
      default:
        return undefined;
    }
  }, [signInByRunner, pendingLogin, runners, handleModelsRefresh]);

  /**
   * The longer words behind a row's status: for an agent set up by its own
   * login, the key it needs and that setup; else a credential hook's own words
   * before the generic sign-in hint.
   */
  const choiceDetail = useCallback((runner: string, choice: RunnerChoice | undefined): string | undefined => {
    if (choice?.recovery?.kind === 'set-up') return signInByRunner[runner]?.hint ?? runnerDiscoveryErrors[runner];
    if (choice?.status === 'no-credential') return runnerDiscoveryErrors[runner] ?? signInByRunner[runner]?.hint;
    if (choice?.status === 'signed-out') return signInByRunner[runner]?.hint;
    if (choice?.status === 'no-usable-model' || choice?.status === 'discovery-failed') return runnerDiscoveryErrors[runner];
    return undefined;
  }, [runnerDiscoveryErrors, signInByRunner]);

  /**
   * Why the planner's model list is empty, by its agent's readiness (ADR-0052):
   * still being asked and an agent on its own default are no failure, and a
   * load that failed is told apart from a catalog that listed nothing. Null
   * says nothing is wrong.
   */
  const emptyModelsSay = useMemo<React.ReactNode>(() => {
    if (!planner.runner) {
      // A saved key whose list failed is never told to add one: the vendor's own warning says why, with a Retry.
      if (modelDiscoveryErrors[planner.provider]) return null;
      if (configuredProviders.length === 0 && !planner.backends.some((b) => b.usable)) {
        return <>No models available. Add an API key with <code>/key-set</code>, or pick a coding agent above.</>;
      }
      const vendor = API_PROVIDER_LABELS[planner.provider as keyof typeof API_PROVIDER_LABELS] ?? activeBackend?.label ?? planner.provider;
      // A provider whose API has no list is not failing to list: it has none, and no Retry would fill it (ADR-0089).
      if (vendorHasNoModelList(planner.provider)) return noModelListMessage(vendor);
      return <>No models listed for {vendor} yet.{' '}<button type="button" className="btn-secondary" onClick={handleModelsRefresh}>Retry</button></>;
    }
    const runner = planner.runner;
    const label = activeBackend?.label ?? runner;
    // A key the planner lacks is said whatever its tasks' sign-in reads as: signing in would not fill this list.
    if (plannerDiscoveryErrors[runner] && choiceByRunner[runner]?.status !== 'pending') return plannerDiscoveryErrors[runner];
    switch (choiceByRunner[runner]?.status) {
      case 'pending':
      case 'agent-default':
        return null;
      case 'discovery-failed':
        return <>Couldn't load models for {label}.{' '}<button type="button" className="btn-secondary" onClick={handleModelsRefresh}>Retry</button></>;
      case 'no-usable-model':
        // A provider whose API has no list is not failing to list: it has none.
        if (runnerHasNoModelList(runner)) return noModelListMessage(label);
        return <>{label} lists no usable model.{' '}<button type="button" className="btn-secondary" onClick={handleModelsRefresh}>Refresh models</button></>;
      default:
        return runnerDiscoveryErrors[runner] ?? <>No models discovered for this agent yet: run <code>/refresh</code>.</>;
    }
  }, [planner.runner, planner.provider, planner.backends, configuredProviders, modelDiscoveryErrors, activeBackend, choiceByRunner, runnerDiscoveryErrors, plannerDiscoveryErrors, handleModelsRefresh]);

  const taskRunnerOptions = useMemo(() => taskRunnerOptionsOf(runnerList, choiceByRunner), [runnerList, choiceByRunner]);

  const runnerLabelMap = useMemo<Record<string, string>>(() => {
    const m: Record<string, string> = {};
    for (const r of runnerList) m[r.id] = r.displayName;
    return m;
  }, [runnerList]);

  /** The plans below whose waits the list of what needs the person already holds. */
  const listedPlans = useMemo(() => new Set((run.escalations ?? []).flatMap(({ plan: below }) => (below ? [below.sessionId] : []))), [run.escalations]);

  // An older daemon sends no list: then it is what the plan's own heading counts.
  const listed = useMemo(() => (plan ? planList<SurfaceTask>({ tasks: plan.tasks, run, plans: delegationOffered ? childTree.children : undefined }).counts : undefined), [plan, run, delegationOffered, childTree.children]);
  const waiting = run.escalations || !listed ? needsYou(run.escalations)?.count ?? 0 : listed['needs-you'];
  // The desktop and the phone have a place for it; here it is the list over the composer.
  const hostOpensNeedsYou = useContext(OpenNeedsYouContext);
  const openInbox = useCallback(() => updateInboxView({ open: true }), [updateInboxView]);
  const liveTasks = useMemo(() => (plan ? withRunStatus(plan.tasks, run.tasks) : []), [plan, run.tasks]);

  const counts = useMemo(() => ({ ...planProgressCount(liveTasks), running: listed?.running ?? 0 }), [liveTasks, listed]);

  const overtaken = useMemo(() => overtakenByMerge(blocks, plan?.mergedRun), [blocks, plan?.mergedRun]);

  /** The one usage block, drawn pinned below the conversation rather than scrolling in it. */
  const usageBlock = useMemo(() => blocks.find((b) => b.type === 'usage'), [blocks]);

  /** The plan's cards and run controls: the dock's body, or a surface's whole plan view. */
  const renderPlanBody = () => {
    if (!plan) return null;
    return (
      <>
      {run.runMerge && !run.runMerge.waitingAtGate && isExecuting && (
        <div className="plan-merge-actions">
          <span>{run.runMerge.landed.length} landed task{run.runMerge.landed.length === 1 ? '' : 's'} not merged</span>
          <button className="task-action-btn run" onClick={() => handleIsolationAction('merge')}>Merge all</button>
        </div>
      )}
      {runnerNotice && (
        <div className="runner-notice" role="note">
          {runnerNotice.line}: <a href={runnerNotice.docs}>how to fix it</a>
        </div>
      )}
      <RowAnswersContext.Provider value={rowAnswers}>
      <OpenNeedsYouContext.Provider value={hostOpensNeedsYou ?? (layout === 'chat' && inboxView.enabled ? openInbox : null)}>
      <PlanCardGroup
        expandedTaskId={expandedTaskId}
        onExpandedTaskChange={setExpandedTaskId}
        // A surface task carries its skills as notices, without bodies. No
        // card reads them, but the cards and core's row helpers still type
        // their argument as a whole Task.
        tasks={plan.tasks as Task[]}
        run={run}
        models={models}
        modelsByRunner={modelsByRunner}
        modesByRunner={modesByRunner}
        isExecuting={isExecuting}
        isStarting={isStarting}
        runActive={isExecuting || starting || activity.advancesOnItsOwn}
        taskOutput={taskOutput}
        runnerLabels={runnerLabelMap}
        runners={taskRunnerOptions}
        runnerScope={runnerScope}
        onRunnerChange={handleRunnerChange}
        onDependenciesChange={handleDependenciesChange}
        onAddTask={touch ? undefined : handleAddTask}
        onModelChange={handleModelChange}
        onModelsRefreshNeeded={handleModelsRefreshNeeded}
        onModeChange={handleModeChange}
        onOpsChange={handleOpsChange}
        taskSkills={taskSkills}
        onSkillsChange={handleSkillsChange}
        onRemoveTask={handleRemoveTask}
        onPromptChange={handlePromptChange}
        onRetry={handleRetry}
        runnerSignIn={signInByRunner}
        onSkip={handleSkip}
        onCancel={handleCancel}
        onCancelResume={handleCancelResume}
        onResumeNow={handleResumeNow}
        onForceStart={handleForceStart}
        onMarkComplete={handleMarkComplete}
        onMarkIncomplete={handleMarkIncomplete}
        onRevert={handleRevert}
        onExecutePlan={handleExecutePlan}
        onStopExecution={handleStopExecution}
        onApproveAll={handleApproveAll}
        onRunTask={handleRunTask}
        onSendMessage={handleTaskMessage}
        onSendMessageNow={handleTaskMessageNow}
        onResolveConflict={handleResolveConflict}
        onOpenLog={handleOpenTaskLog}
        onOpenChild={chooseChild}
        // The tall panel beside the conversation: the title bar holds Run and Stop, and the header its progress.
        rows={layout === 'plan'}
        runControls={layout !== 'plan'}
        tree={delegationOffered ? childTree.children : undefined}
        onOpenPlan={(childId, task) => openChild(childId, task === undefined ? {} : { task })}
      />
      </OpenNeedsYouContext.Provider>
      </RowAnswersContext.Provider>
      {run.handoff && !isExecuting && !run.runMerge?.waitingAtGate && (
        <HandoffCard
          repos={run.handoff.repos}
          landed={run.handoff.landed}
          deferredTo={run.handoff.deferredTo}
          mergeResult={run.mergeResult}
          failed={liveTasks.filter((t) => t.status === 'failed').length}
          onAction={(action) => handleIsolationAction(action)}
        />
      )}
      {run.runMerge?.waitingAtGate && (
        <HandoffCard
          repos={run.runMerge.repos}
          landed={run.runMerge.landed}
          mergeResult={run.mergeResult}
          midRun={{ paused: run.runMerge.paused }}
          onAction={(action) => handleIsolationAction(action)}
        />
      )}
      {isExecuting && layout !== 'plan' && (
        <div className="executing-footer">
          <div className="queue-badge done-counter">
            <span className="done-counter-check">✓</span> {counts.done}/{counts.total} done
          </div>
          {counts.running > 0 && (
            <div className="queue-badge executing">
              <span className="queue-dot running" /> {counts.running} running
            </div>
          )}
          <div className="executing-status">Tasks active: messages reach the planner now; new tasks wait while it replies</div>
        </div>
      )}
      </>
    );
  };

  /**
   * The plan, mounted once. Not a timeline entry: it is the live control surface
   * (status, streaming output, checkpoint approval, Execute/Stop), and a control
   * surface pinned at a historical scroll position is one the user cannot find
   * when it changes. The chat carries a chip per revision instead.
   *
   * The inner markup is deliberately unchanged from when this lived in a chat
   * bubble — `.plan-dock-body` is added to the bubble's own CSS rules rather than
   * restyled, so the task-card arrangement is pixel-identical.
   */
  const renderPlanDock = () => {
    if (!plan || plan.tasks.length === 0) return null;
    return (
      <div className={`plan-dock ${dockExpanded ? 'expanded' : 'collapsed'}`}>
        {dockExpanded && <DockResizeHandle bodyRef={dockBodyRef} listRef={messageListRef} onCommit={handleDockResize} />}
        <button
          type="button"
          className="plan-dock-bar"
          onClick={() => setDockExpanded((v) => nextDock(v, v ? 'user-collapsed' : 'user-expanded'))}
          title={dockExpanded ? 'Collapse the plan' : 'Expand the plan'}
        >
          <span className={`plan-dock-chevron${dockExpanded ? '' : ' collapsed'}`}>
            <svg width="11" height="11" viewBox="0 0 11 11" fill="none">
              <path d="M2 4L5.5 7.5L9 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          <span className="plan-dock-title">Plan</span>
          <span className="plan-dock-summary">{planSummaryLabel(liveTasks, counts.running)}</span>
          {runSettingsSummary(host.runSettings, plan.runSettings, isExecuting, delegationOffered)}
          {/* A collapse is always honoured, including mid-run — so the bar has to
              say when a task is blocked on the user, or the approval would sit
              unseen behind it. */}
          {waiting > 0 && <span className="plan-dock-approval">{waiting} need{waiting === 1 ? 's' : ''} you</span>}
          {run.runMerge && <span className="plan-dock-summary">{run.runMerge.landed.length} unmerged</span>}
        </button>
        <div
          className="plan-dock-body"
          hidden={!dockExpanded}
          ref={dockBodyRef}
          style={dockHeight === undefined ? undefined : { maxHeight: dockHeight }}
        >
          {renderPlanBody()}
        </div>
      </div>
    );
  };

  const openChild = (childId: string, on: PanelLanding = {}) => {
    expectChild();
    setLand({ childId, ...on });
    bridge.post({ type: 'openChild', childId, ...(on.task === undefined ? {} : { taskId: on.task }) });
  };
  const leaveChild = () => {
    childLeft.current = true;
    bridge.post({ type: 'closeChild' });
    setChildView(null);
    setChildChoice(null);
    setChildConversation(EMPTY_PATCHED_VIEW);
    setChildNotice(NO_CHILD_NOTICE);
  };

  const childrenOf = (taskId: string) => childTree.children.filter((entry) => entry.parent === childTree.rootId && entry.taskId === taskId);
  const chooseChild = (taskId: string) => {
    choiceOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const found = childrenOf(taskId);
    // Beside the conversation the plan stays in view, so one child opens at once; a retried task's several are picked from.
    if (layout === 'plan' && found.length === 1) { openChild(found[0]!.sessionId); return; }
    // The tree may have moved since it was last told: ask, and the list fills in.
    if (layout === 'plan' && found.length === 0) bridge.post({ type: 'refreshChildren' });
    setChildChoice(taskId);
  };
  const childChoiceList = childChoice && <ChildChoice
    key={childChoice}
    entries={childrenOf(childChoice)}
    owner={findTask(liveTasks, childChoice)}
    // What opens next notes where the focus is, to give it back on return: the row, since this list goes.
    onOpen={(childId) => { choiceOpener.current?.focus(); openChild(childId); }}
    onClose={() => { choiceOpener.current?.focus(); setChildChoice(null); }}
  />;

  const undelivered = <UndeliveredAnswers
    items={childAnswers.stranded({
      inTree: (childId) => childTree.children.some((entry) => entry.sessionId === childId),
      offered: (taskId, question) => offeredHere.has(JSON.stringify([taskId, question])),
    })}
    named
    onDismiss={childAnswers.dismiss}
  />;

  const subplannerNote = note.open && host.runSettings
    ? <SubplannerNote note={note} run={host.runSettings.run} onChange={(change) => handleSettingsChange({ run: change })} />
    : null;

  if (layout === 'plan') {
    return (
      <RunnerNamesContext.Provider value={runnerLabelMap}>
      <PlanRevisionContext.Provider value={planRevision}>
      <ModelDiscoveryContext.Provider value={modelDiscovery}>
      <RunnerModelNotesContext.Provider value={runnerDiscoveryErrors}>
      <DelegationOfferedContext.Provider value={delegationOffered}>
      <OpenPatchContext.Provider value={touch ? null : handleOpenPatch}>
      <div className="plan-list" ref={planListRef}>
        {undelivered}
        {childChoiceList}
        {plan && plan.tasks.length > 0
          ? renderPlanBody()
          : <p className="plan-list-empty">{plannerBusy ? 'The planner is drafting the plan.' : 'No plan yet. Describe a goal to the planner.'}</p>}
      </div>
      </OpenPatchContext.Provider>
      </DelegationOfferedContext.Provider>
      </RunnerModelNotesContext.Provider>
      </ModelDiscoveryContext.Provider>
      </PlanRevisionContext.Provider>
      </RunnerNamesContext.Provider>
    );
  }

  return (
    <RunnerNamesContext.Provider value={runnerLabelMap}>
    <PlanRevisionContext.Provider value={planRevision}>
    <ModelDiscoveryContext.Provider value={modelDiscovery}>
    <RunnerModelNotesContext.Provider value={runnerDiscoveryErrors}>
    <DelegationOfferedContext.Provider value={delegationOffered}>
    <OpenPatchContext.Provider value={touch ? null : handleOpenPatch}>
    {/* Focus targets for a mouse selection, never tab stops. VS Code 1.143+
        answers a Cmd/Ctrl+C in a webview by refocusing the last-focused
        element before it copies whenever focus sits on <body>, and here that
        is the composer, whose focus wipes the selection. A drag in the
        conversation, a child plan or the footer now focuses one of these
        instead, so focus never rests on <body>. The list is its own target so
        arrow keys and Page Down still scroll it after a click. */}
    {childView && <ChildPlanPanel
      key={childView.child.sessionId}
      view={childView}
      tree={childTree.children}
      conversation={childConversation}
      notice={childNotice}
      composer={childComposer(childView.child)}
      answers={childAnswers.of(childView.child)}
      // Beside a list of what needs the person, the strip would only say it again.
      rootQuestion={layout === 'conversation' && (run.escalations ?? []).some((e) => !e.plan && e.task?.id === checkpoint?.taskId) ? undefined : checkpoint?.taskTitle}
      post={bridge.post}
      rootGoal={blocks.find((block): block is MessageBlock => block.type === 'message' && block.role === 'user')?.text}
      {...(land ? { land } : {})}
      {...(layout === 'conversation' ? { listed: listedPlans } : {})}
      onOpen={(childId, from) => openChild(childId, from === undefined ? {} : { opens: from })}
      onAnswer={(childId, task) => openChild(childId, { task })}
      onRoot={leaveChild}
      // The depth, not the root id: the tree may not have been told yet.
      onBack={() => { if (childView.child.depth <= 1) leaveChild(); else openChild(childView.child.parent, { opens: childView.child.sessionId }); }}
      onRootQuestion={() => { leaveChild(); setDockExpanded(true); if (checkpoint) setExpandedTaskId(checkpoint.taskId); }}
    />}
    {/* Hidden, not unmounted: the composer's draft and the scroll position are the root's own. */}
    <SpeakerLabelsContext.Provider value={layout === 'conversation'}>
    <RemoveAttachmentsContext.Provider value={removeAttachments}>
    <SentFilesContext.Provider value={sentFiles}>
    <ErrorSignInContext.Provider value={errorSignIn}>
    <div className={`chat-container chat-layout-${layout}`} tabIndex={-1} hidden={inChild} ref={chatContainerRef}>
      {/* A phone says it on the subplanner's own screen. */}
      {!inChild && !touch && childNotice.message && <p role="status">{childNotice.message}</p>}
      <ChildQuestions tree={childTree.children} {...(touch || inboxView.enabled || layout === 'conversation' ? { listed: listedPlans } : {})} onOpen={(childId) => openChild(childId)} />
      {/* A refusal can come after the child plan has closed, with no panel left to read the words in. */}
      {!inChild && undelivered}
      {childChoiceList}
      {!touch && <div className="setup-panel">
        <button
          type="button"
          className={`setup-panel-toggle${setupCollapsed ? '' : ' open'}`}
          aria-expanded={!setupCollapsed}
          onClick={() => { setupChosen.current = true; setSetupInstant(false); setSetupCollapsed((v) => !v); }}
          title={
            activeBackend?.auth?.state === 'signed-out'
              ? signInByRunner[activeBackend.runner ?? activeBackend.id]?.hint
              : setupCollapsed
                ? 'Expand settings'
                : 'Collapse settings'
          }
        >
          <span className="setup-panel-toggle-row">
            <span className="setup-panel-toggle-label">Settings</span>
            {activeBackend?.auth?.state === 'signed-out' && (
              <>
                <span className="planner-auth-dot" aria-hidden="true" />
                <span className="visually-hidden">not logged in: {activeBackend.label}</span>
              </>
            )}
            <span className={`setup-panel-chevron${setupCollapsed ? ' collapsed' : ''}`}>
              <svg width="11" height="11" viewBox="0 0 11 11" fill="none">
                <path d="M2 4L5.5 7.5L9 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
          </span>
        </button>
        <div className={`setup-panel-body${setupCollapsed ? ' collapsed' : ''}${setupInstant ? ' instant' : ''}`}><div className="setup-panel-content">
        <section className="setup-block">
          <div className="setup-block-title">Planner</div>
          <div className="setup-block-hint">
            {PLANNER_HINT}
          </div>
          {offeredBackends.length > 0 ? (
            <>
              <div className="planner-backends">
                {orderByChoice(offeredBackends, plannerChoice).map((b) => {
                  const runnerId = b.runner ?? b.id;
                  const signingIn = Boolean(pendingLogin[runnerId]);
                  const signedOut = b.auth?.state === 'signed-out';
                  const active = b.id === activePlanner;
                  const choice = b.kind === 'harness' ? choiceByRunner[runnerId] : undefined;
                  // The planner in effect stays choosable and only flagged: it is
                  // the user's choice already, and staying on it is no new pick.
                  // Only a confirmed blocker refuses; an unusable agent is refused at its start, as before.
                  const refused = !active && choice?.group === 'blocked';
                  // The login is this agent's own and never selects the planner
                  // (ADR-0009); it stays offered here even while the empty state
                  // carries the same action, as long as there is a command to run.
                  const way = signedOut ? signInByRunner[runnerId] : undefined;
                  const recovery = recoveryFor(runnerId, choice);
                  // A login's failure is said under the capsule that asked for it.
                  const canLogIn = recovery !== undefined && (choice?.recovery?.kind === 'sign-in' || choice?.recovery?.kind === 'set-up' || choice?.recovery?.kind === 'add-key');
                  const statusId = `planner-choice-${runnerId}`;
                  return (
                    <span className={`planner-pill-item${canLogIn ? ' has-login' : ''}`} key={b.id} data-runner={runnerId}>
                      <span className={`planner-pill-group${signedOut ? ' signed-out' : ''}${active ? ' active' : ''}`}>
                        <button
                          type="button"
                          className={`planner-pill${active ? ' active' : ''}${signedOut ? ' signed-out' : ''}${pendingPlanner?.provider === b.id ? ' pending' : ''}`}
                          title={choiceDetail(runnerId, choice) ?? way?.hint ?? b.reason}
                          aria-disabled={refused ? true : undefined}
                          aria-describedby={choice?.text ? statusId : undefined}
                          onClick={() => { if (!refused) handlePlannerChange(b.id); }}
                        >
                          {signedOut && <span className="planner-auth-dot" aria-hidden="true" />}
                          {b.label}
                        </button>
                        {choice && <RunnerChoiceNote id={statusId} choice={choice} label={b.label} title={choiceDetail(runnerId, choice)} {...(recovery ? { recovery } : {})} />}
                      </span>
                      {canLogIn && (
                        <span className="planner-pill-failure-slot">
                          {!signingIn && loginFailure[runnerId] !== undefined && (
                            <span className="planner-pill-login-failure" role="status" title={loginFailure[runnerId]}>{loginFailure[runnerId]}</span>
                          )}
                        </span>
                      )}
                    </span>
                  );
                })}
              </div>
              {/* The list is the planner pill's own models alone, so there is no vendor left to filter by. */}
              <ModelSelector
                models={plannerModels.choices}
                currentModel={plannerModels.current}
                onChange={handleOrchestratorModelChange}
                typedModelId={typedPlannerModel}
                label={planner.runner ? 'Model & thinking effort' : 'Model'}
                unavailable={switchingTo ? `Switching to ${switchingTo}…` : undefined}
                savedOnlyIds={plannerModels.savedUnlisted}
                unassigned={planner.runner ? (plannerDiscoveryErrors[planner.runner] ? NO_PLANNER_MODEL : AGENT_DEFAULT_LABEL) : undefined}
              />
              {!switchingTo && modelDiscovery?.state === 'failed' && (
                <div className="model-discovery-error" role="alert">
                  Couldn't load models: {modelDiscovery.error}{' '}
                  <button type="button" className="btn-secondary" onClick={handleModelsRefresh}>Retry</button>
                </div>
              )}
              {!switchingTo && plannerModels.refused && (
                <div className="model-discovery-error" role="alert">{plannerModels.refused}</div>
              )}
              {!switchingTo && !plannerModels.refused && modelDiscovery?.state !== 'loading' && modelDiscovery?.state !== 'failed' && plannerModels.offered.length === 0 && emptyModelsSay !== null && (
                <div className="model-discovery-error" role="alert">{emptyModelsSay}</div>
              )}
              {!switchingTo && modelDiscovery?.state !== 'loading' && !planner.runner && vendorListingFailures(modelDiscoveryErrors, planner.provider).map(([p, msg]) => (
                <div key={p} className="model-discovery-error" role="alert" data-provider={p}>
                  {vendorListingWarning(API_PROVIDER_LABELS[p as keyof typeof API_PROVIDER_LABELS] ?? p, msg, modelDiscoveryStale[p])}{' '}
                  <button type="button" className="btn-secondary" onClick={handleModelsRefresh}>Retry</button>
                </div>
              ))}
            </>
          ) : (
            <span className="setup-block-empty">
              {plannerKnown
                ? <>No planner available — install {orNames(agentNames, 'a coding agent')}, or add a key with <code>/key-set</code>.</>
                : <Detecting error={detectionError} onRetry={handleModelsRefresh} />}
            </span>
          )}
        </section>

        <section className="setup-block">
          <div className="setup-block-title">Runners</div>
          <div className="setup-block-hint">
            {RUNNERS_HINT}
          </div>
          <div className="runner-pills" data-runners={runnersKnown ? 'known' : 'checking'}>
            {orderByChoice(runnerList, (r) => choiceByRunner[r.id] ?? READY_CHOICE).map((r) => {
              const on = runners.includes(r.id);
              // Never emptied from here: with no runner on, no surface could assign a task.
              const last = on && runners.length === 1;
              const auth = runnerAuth[r.id];
              const signedOut = auth?.state === 'signed-out';
              const signingIn = Boolean(pendingLogin[r.id]);
              const choice = choiceByRunner[r.id];
              // Switching on is a new pick, refused while it is blocked; one
              // already on stays on, flagged, and can always be switched off.
              const refused = !on && choice?.group === 'blocked';
              // A login never switches the runner on or off: it only signs that
              // agent in, exactly as the planner pill beside it does.
              const way = signedOut ? signInByRunner[r.id] : undefined;
              const recovery = recoveryFor(r.id, choice);
              const canLogIn = recovery !== undefined && (choice?.recovery?.kind === 'sign-in' || choice?.recovery?.kind === 'set-up' || choice?.recovery?.kind === 'add-key');
              const statusId = `runner-choice-${r.id}`;
              const title = choiceDetail(r.id, choice) ?? (way
                ? way.hint
                : last
                  ? `${r.displayName} is the only runner on: switch another on first`
                  : on
                    ? `Stop assigning this session's tasks to ${r.displayName}`
                    : `Click to enable ${r.displayName} as a runner in this session`);
              return (
                <span className={`runner-pill-item${canLogIn ? ' has-login' : ''}`} key={r.id} data-runner={r.id}>
                  <span className={`runner-pill-group${on ? ' on' : ' disabled'}${r.id in pendingRunners ? ' pending' : ''}${signedOut ? ' signed-out' : ''}`}>
                    <button className={`runner-pill ${on ? 'on' : 'disabled'}${r.id in pendingRunners ? ' pending' : ''}${signedOut ? ' signed-out' : ''}`}
                      onClick={() => { if (last || refused) return; handleRunnerPill(r.id, !on); if (!on) note.picked(r.id); }}
                      aria-pressed={on}
                      aria-disabled={refused ? true : undefined}
                      aria-describedby={choice?.text ? statusId : undefined}
                      title={title}>
                      <span className={`runner-dot${signedOut ? ' planner-auth-dot' : ''}`} aria-hidden={signedOut ? true : undefined} /> {r.displayName}
                    </button>
                    {choice && <RunnerChoiceNote id={statusId} className="runner-pill-login" choice={choice} label={r.displayName} title={choiceDetail(r.id, choice)} {...(recovery ? { recovery } : {})} />}
                  </span>
                  {canLogIn && (
                    <span className="planner-pill-failure-slot runner-pill-failure-slot">
                      {!signingIn && loginFailure[r.id] !== undefined && (
                        <span className="planner-pill-login-failure runner-pill-login-failure" role="status" title={loginFailure[r.id]}>{loginFailure[r.id]}</span>
                      )}
                    </span>
                  )}
                </span>
              );
            })}
            {runnerList.length === 0 && !runnersKnown && (
              <span className="setup-block-empty"><Detecting error={detectionError} onRetry={handleModelsRefresh} /></span>
            )}
            {runnerList.length === 0 && runnersKnown && (
              <span className="setup-block-empty">
                No coding agent detected: install {orNames(agentNames, 'a coding agent')}, then run <code>/refresh</code>.
                {' '}Or add an API key with <code>/key-set</code> to run tasks on the built-in runner.
              </span>
            )}
          </div>
          {note.beside !== undefined && subplannerNote}
        </section>

        {host.runSettings && <RunSettingsBlock ref={runSettingsRef} value={host.runSettings} perToken={perTokenRunners(billedRunners).map((r) => r.name)} supervisorStopped={plan?.runSettings?.unsupervised} supervisorPausedUntil={plan?.runSettings?.pausedUntil} expanded={runExpanded} onToggle={() => setRunExpanded((v) => !v)} onChange={handleSettingsChange} />}
        </div></div>
      </div>}

      <div ref={note.place} className="subplanner-note-strip">{note.beside === undefined && subplannerNote}</div>

      {slashOutput && (
        <div className="slash-output">
          <div>{slashOutput}</div>
          <button type="button" className="btn-reject" onClick={() => setSlashOutput('')}>Close</button>
        </div>
      )}

      {showNewSessionConfirm && (
        <div className="new-session-confirm">
          <div className="new-session-confirm-text">
            Start a new session? The current plan and its progress are cleared: planning and any running tasks are stopped.
          </div>
          <div className="new-session-confirm-actions">
            <button className="btn-accept" onClick={() => {
              setShowNewSessionConfirm(false);
              handleNewSession();
            }}>New Session</button>
            <button className="btn-reject" onClick={() => setShowNewSessionConfirm(false)}>Cancel</button>
          </div>
        </div>
      )}

      <div className="message-list" tabIndex={-1} ref={messageListCallbackRef}>
        {/* Before the host's first answer it is probing for coding agents, which a
            cold machine takes a while over: the wait is named, not "Loading…". */}
        {!hasContent && !isReady && !touch && (
          <div className="loading-state">
            <div className="loading-pulse" />
            <p>{DETECTING_AGENTS}</p>
            <p className="loading-detail">{DETECTING_AGENTS_DETAIL}</p>
          </div>
        )}

        {/* Who can plan comes from the probe for coding agents, which can answer after the catalog. */}
        {!hasContent && isReady && !canPlan && !plannerKnown && (!touch || detectionError !== null) && (
          <div className="loading-state">
            {detectionError === null && <div className="loading-pulse" />}
            <p><Detecting error={detectionError} onRetry={handleModelsRefresh} /></p>
            {detectionError === null && <p className="loading-detail">{DETECTING_AGENTS_DETAIL}</p>}
          </div>
        )}

        {touch && !hasContent && isReady && plannerKnown && (
          <p className="touch-empty">{canPlan ? 'No messages yet.' : 'Nothing on the computer can plan yet. Set up a coding agent or an API key there first.'}</p>
        )}

        {!touch && !hasContent && isReady && !canPlan && plannerKnown && (
          <GetStarted
            runnerNames={agentNames}
            hostPlatform={hostPlatform}
            onConfigure={handleConfigureApiKey}
            onDetectAgain={handleDetectAgain}
            redetect={redetect}
            onOpenLink={handleOpenLink}
            runSettings={host.runSettings}
            isolationPreview={host.isolationPreview}
          />
        )}

        {emptyStateShown && !touch && (
          <EmptyState
            last={{ goal: host.lastGoal, onOpen: handleOpenSession }}
            onLoadSession={handleLoadSession}
            runSettings={host.runSettings}
            signedOut={signedOutPlanners}
            signInFirst={noAgentReady}
            examples={noAgentReady ? undefined : { goals: exampleGoalsFor(host.isolationPreview), onChoose: chooseGoal, hidden: !composerEmpty }}
            isolationPreview={host.isolationPreview}
            plannerNote={planner.unusedPlanningKey && planner.runner ? describeUnusedPlanningKey(planner.provider, planner.unusedPlanningKey, CHAT_PICK_PLANNER) : undefined}
          />
        )}

        <ReadBackSign back={readBackSign} of="messages" />
        <OvertakenContext.Provider value={overtaken}>
          <ConversationBlocks
            key={host.conversationEpoch}
            blocks={drawnBlocks}
            onShowPlan={handleShowPlan}
            onResolveApproval={handleResolveApproval}
          />
        </OvertakenContext.Provider>

        {/* After the message it belongs to, which is what the user reads first. */}
        {error && (
          <div className="error-state">
            <div className="error-icon">!</div>
            <p className="error-message">{error}</p>
            {host.errorSignIn && <ErrorSignIn signIn={host.errorSignIn} />}
            <button onClick={handleTryAgain}>{host.errorCode === 'connection_lost' ? 'OK' : 'Try Again'}</button>
          </div>
        )}

        {/* The desktop's planner tab answers a draft where it is read (W3); VS
            Code's sidebar answers it in the plan dock below. */}
        {layout === 'conversation' && plan && plan.tasks.length > 0 && (plan.status === 'draft' || plan.status === 'rejected')
          && !isExecuting && !isStarting && !plannerBusy && (
          <PlanApprovalCard
            tasks={plan.tasks}
            isolationPreview={host.isolationPreview}
            runSettings={host.runSettings}
            settings={runSettingsSummary(host.runSettings, plan.runSettings, isExecuting, delegationOffered)}
            onApprove={requestStart}
            onAskForChanges={() => chatContainerRef.current?.querySelector<HTMLTextAreaElement>('.chat-input-wrapper textarea')?.focus()}
            onEditSettings={touch ? undefined : () => setOwnSettingsRequest((n) => n + 1)}
          />
        )}
      </div>

      {layout === 'chat' && renderPlanDock()}

      {/* Past the 'plan' layout's early return, so every layout that reaches here shows it: the desktop's plan panel is rows only (docs/desktop/design.md), and the record sits with the planner conversation. */}
      <DecisionRecordPanel record={plan?.decisionRecord} />

      <UsageLine
        block={usageBlock}
        limits={accountLimitsOf(accountLimits, planner.runner, modelConfig?.orchestrator)}
        tasks={plan?.tasks}
        inbox={!touch && inboxView.enabled && ((run.escalations ?? []).length > 0 || escalationAnswers.refusals.length > 0)
          ? <EscalationInbox escalations={run.escalations ?? []} answers={escalationAnswers} open={inboxView.open} onToggle={handleToggleInbox} onOpenTask={handleOpenEscalatedTask} onOpenPlan={(childId, task) => openChild(childId, { task })} />
          : undefined}
      />

      {/* Pinned rather than the list's last row, and drawn for the whole turn:
          a turn can go minutes with nothing new to show, its thinking block
          still marked streaming while the model writes a tool call's input,
          and a reader scrolled back up would not see a row in the list. */}
      {isResearchActive && !compacting && (
        <div className="chat-msg-working" role="status">
          <span className="chat-msg-spinner" aria-hidden="true" /> {plannerDetecting ? DETECTING_AGENTS : <>Working&hellip;</>}
          <ElapsedTime since={plannerTurnStartedAt} className="chat-msg-working-time" />
        </div>
      )}

      {/* Pinned for the same reason while the planner compacts, and kept as
          the one live region that tells its start and its end. */}
      {compaction && (
        <div className={compacting ? 'chat-msg-working' : 'visually-hidden'} role="status">
          {compacting && <span className="chat-msg-spinner" aria-hidden="true" />}
          {compactionNews}
        </div>
      )}

      {stopArmed && <div className="stop-hint" role="status">Press Esc again to stop</div>}

      <PlannerResendBar resend={plan?.plannerResend} onCancel={handleCancelResend} />

      <PlannerPauseBar pause={plan?.plannerContextPause} busy={plannerBusy} onRetry={handleRetryCompaction} onStop={stopTurn} />

      <PendingMessages messages={pending} onSendAllNow={plannerBusy || queue.length > 0 ? handleSendHeldNow : undefined} />

      <ChatInput
        key={composerSession}
        onSend={handleSend}
        onSendNow={handleSendNow}
        heldCount={held.length + queue.length}
        onEmptyChange={handleComposerEmpty}
        onStop={stopTurn}
        onEscape={handleEscape}
        disabled={false}
        placeholder={getPlaceholder()}
        hint={replyCue()}
        nextGoal={plannerBusy || isExecuting || isStarting || held.length + queue.length > 0 ? undefined : run.nextGoal}
        tipContext={tipContext}
        isTurnRunning={plannerBusy}
        unsent={unsent}
        chosen={chosenGoal}
        skills={skills}
        readsImages={plannerReadsImages}
      />
    </div>
    </ErrorSignInContext.Provider>
    </SentFilesContext.Provider>
    </RemoveAttachmentsContext.Provider>
    </SpeakerLabelsContext.Provider>
    </OpenPatchContext.Provider>
    </DelegationOfferedContext.Provider>
    </RunnerModelNotesContext.Provider>
    </ModelDiscoveryContext.Provider>
    </PlanRevisionContext.Provider>
    </RunnerNamesContext.Provider>
  );
}
