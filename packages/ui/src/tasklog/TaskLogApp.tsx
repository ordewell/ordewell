import React, { useState, useCallback, useEffect, useMemo, useReducer, useRef } from 'react';
import { createPortal } from 'react-dom';
import { ConversationBlocks } from '../chat/components/ChatMessage';
import { OpenPatchContext } from '../chat/openPatch';
import { MESSAGE_OR_COMMANDS, useFittingPlaceholder } from '../chat/fittingPlaceholder';
import { fromKeyboard, plainArguments } from '../chat/slashSuggestions';
import { useDraftText, useTouch, type KeptDraft } from '../chat/touch';
import { AddFiles, DraftFiles, useFileDraft } from '../chat/components/FileDraftParts';
import { withoutSent } from '../chat/fileDraft';
import { useFollowOutput } from '../chat/followOutput';
import { ReadBackSign, useReadBack } from '../chat/readBack';
import { aheadOfDraft, ATTACHED_FILES_HEADING, contextMeterText, contextMeterTitle, hasAccountLimits, taskActivity } from '@ordewell/core/plan-utils';
import { RemoveAttachmentsContext } from '../chat/removeAttachments';
import { applyConversationPatch, EMPTY_PATCHED_VIEW, patchedBlocks, type PatchedView } from '../shared/conversationPatch';
import type { HostToTaskLog, TaskLogStatus } from '../shared/taskLogProtocol';
import { useTaskLogBridge } from '../bridge';
import { useRunnerName } from '../design/runners';
import { LoadingState } from '../design/LoadingState';
import { taskCommand, useRunnerCommands } from '../chat/components/RunnerCommands';
import ElapsedTime from '../chat/components/ElapsedTime';
import AccountLimitRows from '../chat/components/AccountLimitRows';
import TouchUsage from '../chat/components/TouchUsage';
import PendingMessages, { QUEUE_TITLE, SendKeyHint, isSendNowKey, type PendingMessage } from '../chat/components/PendingMessages';
import type { AccountLimitSnapshot, TaskActivity, TaskLogHeaderUsage, TaskLogHeaderView } from '@ordewell/core';

/**
 * One row of the log header's usage: its context, the runner's live limits,
 * then its cost, as the TUI draws them. Only the last row — the task total
 * under a past attempt's own numbers — takes the limits, so a past attempt
 * keeps its row as it was. The row is cut where core's meter ends, and each
 * side is its own live region since the limits between them are not one.
 */
function UsageRow({ row, total, limits }: { row: TaskLogHeaderUsage; total: boolean; limits: readonly AccountLimitSnapshot[] }) {
  const meter = contextMeterText(row.contextFill);
  const at = meter ? row.text.indexOf(meter) : -1;
  const context = meter && at >= 0 ? row.text.slice(0, at + meter.length) : '';
  const rest = row.text.slice(context.length).replace(/^ · /, '');
  return (
    <div className={total ? 'usage-line usage-line-total' : 'usage-line'}>
      {context && <span className="usage-line-measures" role="status" title={row.contextFill && contextMeterTitle(row.contextFill)}>{context}</span>}
      {context && limits.length > 0 && ' · '}
      <AccountLimitRows limits={limits} />
      {(context || limits.length > 0) && rest && ' · '}
      {rest && <span className="usage-line-measures" role="status">{rest}</span>}
    </div>
  );
}

function noop(): void {}

const STOP_ARM_MS = 2_000;

/** How a header state is painted: the CSS class each kind shares, decided beside the markup that uses it. */
const STATE_CLASS: Record<TaskLogHeaderView['state']['kind'], string> = {
  done: 'done',
  failed: 'failed',
  skipped: 'idle',
  blocked: 'waiting',
  awaiting: 'waiting',
  interrupted: 'waiting',
  checkpoint: 'checkpoint',
  approval: 'approval',
  running: 'working',
  quiet: 'waiting',
  todo: 'idle',
};

/** Why words were not sent the first time: another question than they were written under is on screen now, or none. */
const HELD_BACK = [
  'Not sent: the task asks this only since you began to write. Read it, then send your words again to answer it.',
  'Not sent: the task no longer asks what you were answering. Send your words again to send them as a message.',
];

/**
 * One structured task's log (ADR-0018, V1), in its own editor tab. It draws
 * the same display blocks as the planner chat through the same components and
 * stylesheet, and adds what only a task has: a live-state header, a message
 * box that also stops the turn, the pending messages, and an attempt switcher. The host
 * reduces the log and patches blocks in; nothing here knows the event format.
 */
export default function TaskLogApp({ composerLabel, onShowCheckpoint, headerIn, draft }: {
  /** Who a message goes to, as a surface names it: the composer's accessible name. */
  composerLabel?: string;
  /** Shows the card a checkpoint is answered on, where the surface has one to show. */
  onShowCheckpoint?: () => void;
  /** Where the surface draws the log's header, when that is not above the log; null until that place is there. */
  headerIn?: HTMLElement | null;
  /** Where the box's words outlive this view, on a surface that draws it only while it is looked at. */
  draft?: KeptDraft;
} = {}) {
  const bridge = useTaskLogBridge();
  const nameOf = useRunnerName();
  const touch = useTouch();
  const [view, setView] = useState<PatchedView>(EMPTY_PATCHED_VIEW);
  const [status, setStatus] = useState<TaskLogStatus | null>(null);
  const kept = draft ?? touch?.draft;
  const [text, setText] = useDraftText(kept);
  useEffect(() => { if (kept) bridge.keepIn?.(kept); }, [bridge, kept]);
  const sends = touch?.sends;
  useEffect(() => { if (sends) bridge.keepSent?.(sends); }, [bridge, sends]);
  const { draft: files, view: fileView } = useFileDraft(touch?.files);
  // The person's own messages, counted: each is gone to.
  const [sent, setSent] = useState(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [stopArmed, setStopArmed] = useState(false);
  const [limits, setLimits] = useState<readonly AccountLimitSnapshot[]>([]);

  const blocks = useMemo(() => patchedBlocks(view), [view]);
  // The log keeps naming files that are gone, so Remove attachments stays away until a newer message names some.
  const [removedAt, setRemovedAt] = useState<string>();
  const namedAt = useMemo(() => {
    const named = [...blocks].reverse().find((b) => b.type === 'message' && b.role === 'user' && b.text.includes(`${ATTACHED_FILES_HEADING}\n- `));
    return named?.type === 'message' ? `${named.id} ${named.text}` : undefined;
  }, [blocks]);
  const namedAtRef = useRef(namedAt);
  namedAtRef.current = namedAt;
  const removed = namedAt === removedAt || (namedAt !== undefined && touch?.removedFiles?.has(namedAt) === true);
  const removeAttachments = useCallback(() => bridge.post({ type: 'removeAttachments' }), [bridge]);
  const earlier = status?.earlier;
  const readBack = useMemo(() => earlier && { state: earlier, onLoad: () => bridge.post({ type: 'loadEarlier' }) }, [earlier, bridge]);
  const { shown, sign, list } = useReadBack<HTMLDivElement>(blocks, readBack);
  const followRef = useFollowOutput<HTMLDivElement>([shown], { sent });
  const bodyRef = useCallback((el: HTMLDivElement | null) => { followRef(el); list(el); }, [followRef, list]);
  const header = status?.header;
  const shownLimits = limits.filter(hasAccountLimits);
  const state = header?.state;
  // A child takes a person's words and nothing else (ADR-0056 M8), so nothing here may read as a runner command.
  const child = status?.child;
  // Only the question on screen is answered: behind a tool request the box is as before.
  const asks = state?.kind === 'checkpoint' ? status?.asks : undefined;
  // Words written under one question must not answer the next: another window can answer it, and the task ask again, as this one types.
  const asked = useRef<{ asks: string | undefined } | null>(null);
  const overtaken = useRef(false);
  const known = status !== null;
  useEffect(() => {
    if (!known) return;
    if (asked.current && asked.current.asks !== asks && composer.current.trim()) overtaken.current = true;
    asked.current = { asks };
  }, [known, asks]);
  const wordless = !text.trim();
  useEffect(() => { if (wordless) overtaken.current = false; }, [wordless]);
  // What was said of words held back is over with them, and with the question.
  useEffect(() => setError((said) => (HELD_BACK.includes(said) ? '' : said)), [wordless, asks]);
  /** Whether the words were held back for the person to read them against what is asked now; once. */
  const heldBack = (): boolean => {
    if (!overtaken.current) return false;
    overtaken.current = false;
    setError(HELD_BACK[asks !== undefined ? 0 : 1]);
    return true;
  };
  // An answer is words, whatever it starts with.
  const commands = child || asks !== undefined ? [] : header?.commands ?? [];
  const completion = useRunnerCommands(text, setText, commands);
  const field = useRef<HTMLTextAreaElement>(null);
  const messageHere = useFittingPlaceholder(field, touch && commands.length > 0 ? MESSAGE_OR_COMMANDS : undefined, 'Message');
  const attached = fileView.files.length > 0;
  const sending = fileView.sending !== undefined;
  // Esc takes back one message at a time, and the row only goes when the status
  // says so: an id waiting on that is skipped by the next Esc. The value is the
  // text put in the composer for it, kept to undo the fill if the runner had it first.
  const takingBack = useRef(new Map<string, string | null>());
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const composer = useRef(text);
  composer.current = text;

  useEffect(() => {
    const handler = (msg: HostToTaskLog) => {
      switch (msg.type) {
        case 'init':
          setLoading(false);
          setLoaded(true);
          // A reload restores this tab by task id, so the id has to outlive the
          // webview's own memory; a child's tab by the child's too, proved
          // against the tree when it comes back.
          bridge.setState({ taskId: msg.status.taskId, ...(msg.status.child ? { childId: msg.status.child.id } : {}) });
          setView(applyConversationPatch(EMPTY_PATCHED_VIEW, {
            type: 'conversationPatch',
            order: msg.blocks.map((b) => b.id),
            changed: msg.blocks,
          }));
          takingBack.current.clear();
          setStatus(msg.status);
          setError('');
          break;
        case 'patch':
          setView((prev) => applyConversationPatch(prev, {
            type: 'conversationPatch',
            order: msg.order,
            changed: msg.changed,
          }));
          break;
        case 'status':
          setStatus(msg.status);
          break;
        case 'accountLimits':
          setLimits(msg.limits);
          break;
        case 'attachmentsRemoved':
          if (namedAtRef.current !== undefined) touch?.removedFiles?.add(namedAtRef.current);
          setRemovedAt(namedAtRef.current);
          break;
        case 'giveBack':
          setText((current) => aheadOfDraft(msg.draft, current));
          if (msg.attachments) files?.give(msg.attachments);
          break;
        case 'showError':
          setLoading(false);
          setError(msg.error);
          if (msg.attachments) files?.give(msg.attachments);
          if (msg.draft) { const draft = msg.draft; setText((current) => current.trim() ? current : draft); }
          if (msg.takeBack) {
            const filled = takingBack.current.get(msg.takeBack) ?? msg.filled;
            takingBack.current.delete(msg.takeBack);
            if (filled) setText((current) => current === filled ? '' : current);
          }
          break;
      }
    };
    const unsubscribe = bridge.subscribe(handler);
    bridge.post({ type: 'ready' });
    return unsubscribe;
  }, [bridge]);

  // A finished task has no turn to message: its box continues it instead, and
  // one paused on a usage limit is resumed by it.
  const continues = !child && header?.continuable === true;
  const resumes = !child && header?.resumable === true;
  // A script task runs no model (ADR-0035): its log is output only.
  const script = status?.script === true;
  // Only a turn there is reads one: a finished task is continued with words, as a paused one is resumed.
  const takesFiles = files !== undefined && !child && !script && asks === undefined && !continues && !resumes && !['done', 'failed', 'skipped', 'todo'].includes(state?.kind ?? 'todo');
  const canSend = (files?.ready ?? true) && (text.trim().length > 0 || attached) && (takesFiles || !attached);

  const send = (): void => {
    const value = text.trim();
    if (!canSend || heldBack()) return;
    if (attached) {
      void files?.send((kept) => {
        bridge.post({ type: 'sendTaskMessage', text: value, ...(kept.length > 0 ? { attachments: kept } : {}) });
        setText((now) => withoutSent(now, text));
        setSent((n) => n + 1);
      }, { words: value !== '' });
      return;
    }
    try {
      const command = taskCommand(touch ? fromKeyboard(value) : value, commands);
      if (command && !continues) {
        bridge.post({ type: 'invokeTaskCommand', ...command, ...(touch ? { args: plainArguments(command.args) } : {}) });
        setText('');
        return;
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    bridge.post(continues ? { type: 'continueTask', text: value } : { type: 'sendTaskMessage', text: value, ...(asks !== undefined ? { question: asks } : {}) });
    setText('');
    setSent((n) => n + 1);
  };

  const working = header?.working === true && state?.kind !== 'done' && state?.kind !== 'failed';
  // What a person queued and the runner can still be made to drop; core glues these into one forced message (ADR-0023).
  const removable = useMemo(
    () => child ? [] : (status?.queued ?? []).filter((m) => !m.handedOver && !m.forced && !m.from),
    [status?.queued, child],
  );
  // What an empty send-now names by id (ADR-0023, F1): the oldest one core can glue the queue into, else the
  // oldest the runner already holds, which the interrupt makes it read next.
  const forceTarget = removable[0] ?? (child ? undefined : status?.queued.find((m) => m.handedOver && !m.forced && !m.from));
  // Force send needs a turn to interrupt; a finished task's box continues it instead.
  // An empty box sends the queue, so it needs a message to name.
  const canSendNow = !child && asks === undefined && working && !continues && !attached && (canSend ? !(commands.length > 0 && text.trim().startsWith('/')) : forceTarget !== undefined);

  // The group's own control sends what is queued only: a draft stays where it is, as in the planner chat.
  const sendQueuedNow = (): void => {
    if (forceTarget) bridge.post({ type: 'sendQueuedTaskMessageNow', id: forceTarget.id });
  };

  const sendNow = (): void => {
    const value = text.trim();
    if (value) {
      if (heldBack()) return;
      bridge.post({ type: 'sendTaskMessageNow', text: value });
      setText('');
      setSent((n) => n + 1);
    } else {
      sendQueuedNow();
    }
  };

  // The newest one a person queued that is not already being taken back.
  const newestToTakeBack = () => [...removable].reverse().find((m) => !takingBack.current.has(m.id));
  const newestRemovable = newestToTakeBack();

  const takeBackNewest = (): void => {
    // Read afresh: a second Esc can land before this render has seen the first.
    const target = newestToTakeBack();
    if (!target) return;
    const fills = !composer.current.trim();
    takingBack.current.set(target.id, fills ? target.text : null);
    if (fills) { composer.current = target.text; setText(target.text); }
    redraw();
    bridge.post({ type: 'removeQueuedTaskMessage', id: target.id, ...(kept && fills ? { filled: target.text } : {}) });
  };

  // A message that was handed over before the removal landed stays queued, so
  // what Esc put in the box for it is taken out again, unless it was edited.
  // One that left the queue was taken back or delivered, which the queue does
  // not tell apart: its entry waits for the host's refusal, if one comes.
  useEffect(() => {
    for (const [id, filled] of [...takingBack.current]) {
      const listed = status?.queued.find((m) => m.id === id);
      if (!listed || (!listed.handedOver && !listed.forced)) continue;
      takingBack.current.delete(id);
      if (filled !== null) setText((current) => current === filled ? '' : current);
    }
  }, [status?.queued]);

  const pending = useMemo((): PendingMessage[] => (status?.queued ?? []).map((m) => ({
    key: m.id,
    text: m.text,
    state: m.forced ? 'sending' : m.handedOver ? 'waiting' : 'queued',
    onRemove: m.forced || m.handedOver || child ? undefined : () => bridge.post({ type: 'removeQueuedTaskMessage', id: m.id }),
    ...(m.id === newestRemovable?.id ? { removeTitle: 'Take back (Esc)' } : {}),
  })), [status?.queued, child, newestRemovable?.id, bridge]);

  // The pairing is what keeps a stray tap from interrupting a turn, so an arm
  // lapses on its own, and never outlives the turn it was aimed at.
  useEffect(() => {
    if (!stopArmed) return;
    if (!working) {
      setStopArmed(false);
      return;
    }
    const timer = setTimeout(() => setStopArmed(false), STOP_ARM_MS);
    return () => clearTimeout(timer);
  }, [stopArmed, working]);

  const onComposerKeyDown = (e: React.KeyboardEvent): void => {
    // An on-screen keyboard's Return is a new line: the button sends.
    if (touch && e.key === 'Enter' && !isSendNowKey(e)) return;
    if (e.nativeEvent.isComposing || completion.keyDown(e)) return;
    if (e.key === 'Escape' && newestRemovable) {
      e.preventDefault();
      takeBackNewest();
      return;
    }
    if (e.key === 'Escape' && working && !child) {
      e.preventDefault();
      if (stopArmed) {
        setStopArmed(false);
        bridge.post({ type: 'interruptTask' });
      } else {
        setStopArmed(true);
      }
      return;
    }
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (isSendNowKey(e) && canSendNow) sendNow();
    else send();
  };

  // Spinner only while a turn is open, or a subagent outlives it; a quiet task's line is the static marker.
  const activity = ((): TaskActivity | null => {
    if (!status || !header) return null;
    const archived = status.attempts.length > 0 && status.attempt < Math.max(...status.attempts);
    return taskActivity({ blocks, turnStartedAt: status.turnStartedAt ?? undefined, working: header.working, lastTurnEnd: status.lastTurnEnd ?? undefined, archived }, { status: status.taskStatus, idleSince: status.idleSince, awaitingApproval: state?.kind === 'approval' ? 1 : 0 });
  })();

  // One button, as in the planner's composer: Stop only while a turn is live
  // and nothing is typed, so typing a message always turns it back into Send.
  const stops = !script && !child && working && !canSend;
  const sendLabel = resumes ? 'Resume' : continues ? 'Continue' : 'Send';

  const logHeader = status && (
    <div className="task-log-header">
      {child?.plan && <span className="task-log-plan" title={child.plan}>In {child.plan}</span>}
      {status.runner && <span className="task-log-runner">{nameOf(status.runner, { listed: status.runnerListedName })}</span>}
      {state && <span className={`task-log-state ${STATE_CLASS[state.kind]}`}>{state.label}</span>}
      {header?.resumes && <span className="task-log-runner task-log-resumes">{header.resumes}</span>}
      {resumes && (
        <button type="button" className="task-log-detail" onClick={() => bridge.post({ type: 'resumeNow' })}
          title="The limit has reset: resume it in its saved session now">
          Resume now
        </button>
      )}
      {!child && header?.resumes && (
        <button type="button" className="task-log-detail" onClick={() => bridge.post({ type: 'cancelResume' })}
          title="Keep it from resuming on its own: resume or retry it yourself once the limit resets">
          Don't resume
        </button>
      )}
      <span className="task-log-spacer" />
      {status.attempts.length > 1 && (
        <label className="task-log-attempt">
          Attempt
          <select className="ow-select" value={status.attempt} onChange={(e) => { setLoading(true); bridge.post({ type: 'selectAttempt', attempt: Number(e.target.value) }); }}>
            {status.attempts.map((attempt) => <option key={attempt} value={attempt}>{attempt}</option>)}
          </select>
        </label>
      )}
    </div>
  );

  return (
    <OpenPatchContext.Provider value={touch ? null : (path) => bridge.post({ type: 'openFile', path })}>
    {/* Focus targets for a mouse selection, never tab stops. VS Code 1.143+
        answers a Cmd/Ctrl+C in a webview by refocusing the last-focused
        element before it copies whenever focus sits on <body>, and here that
        is the composer, whose focus wipes the selection. A drag in the header,
        footer or log body now focuses one of these instead, so focus never
        rests on <body>. The body is its own target so arrow keys and Page Down
        still scroll it after a click. */}
    <div className="task-log-container" tabIndex={-1}>
      {headerIn === undefined ? logHeader : headerIn && createPortal(logHeader, headerIn)}

      {/* What the box below answers, whole; a yes or a no is on the plan's checkpoint panel. */}
      {state?.kind === 'checkpoint' && (
        <div className={`task-log-checkpoint${asks !== undefined ? ' asks' : ''}`} role="note">
          <span>{asks ?? (touch ? 'This task has a question for you.' : 'This task waits until you approve or reject it in the plan. Another task\'s checkpoint may come first.')}</span>
          {onShowCheckpoint && <button type="button" className="task-log-checkpoint-action" onClick={onShowCheckpoint}>{touch ? 'Answer' : 'Approve or reject…'}</button>}
        </div>
      )}

      {error && (
        <div className="task-log-error" role="alert">
          <span>{error}</span>
          {!loaded && <button type="button" onClick={() => { setError(''); setLoading(true); bridge.post({ type: 'ready' }); }}>Retry</button>}
          <button type="button" onClick={() => setError('')}>Dismiss</button>
        </div>
      )}

      {/* Keyed by attempt so a switched-to attempt opens at its newest output, with nothing of another attempt's open. */}
      <div className="task-log-body" tabIndex={-1} key={status?.attempt} ref={bodyRef}>
        {loaded && !loading && <ReadBackSign back={sign} of="log" />}
        {loading && <LoadingState label="Loading task log…" />}
        {!loading && !loaded && <div className="task-log-empty">The task log could not be loaded.</div>}
        {blocks.length === 0 && loaded && !loading
          ? <div className="task-log-empty">{working ? 'Working…' : 'No output yet.'}</div>
          : blocks.length > 0 && (
            // Only where a task is sent files, which is where no planner message may be under which to remove them.
            <RemoveAttachmentsContext.Provider value={touch?.files && !child && !removed ? removeAttachments : null}>
              <ConversationBlocks blocks={shown} asRun={script} onShowPlan={noop}
                onAnswerApproval={child ? undefined : (id, decision) => bridge.post({ type: 'answerApproval', id, decision })} />
            </RemoveAttachmentsContext.Provider>
          )}
      </div>

      {activity && (
        <div className={`task-log-activity${activity.busy ? '' : ' quiet'}`} role="status">
          {activity.busy ? <span className="chat-msg-spinner" aria-hidden="true" /> : <span className="task-log-activity-mark" aria-hidden="true">~</span>}
          <span className="task-log-activity-label">{activity.label}</span>
          <ElapsedTime since={activity.since} className="task-log-activity-time" />
        </div>
      )}

      {touch ? (
        <TouchUsage context={header?.usage[0]?.contextFill} limits={shownLimits} cost={header?.usage[0]?.text}
          details={(header?.usage ?? []).map((row, i, rows) => ({ heading: i > 0 ? 'All attempts' : rows.length > 1 ? 'This attempt' : 'This task', text: row.text, more: row.contextFill && contextMeterTitle(row.contextFill) }))} />
      ) : (
        <>
          {header?.usage.map((row, i, rows) => (
            <UsageRow key={i} row={row} total={i > 0} limits={i === rows.length - 1 ? shownLimits : []} />
          ))}

          {!header?.usage.length && shownLimits.length > 0 && <div className="usage-line"><AccountLimitRows limits={shownLimits} /></div>}
        </>
      )}

      {stopArmed && <div className="stop-hint" role="status">Press Esc again to stop</div>}

      {!script && <PendingMessages messages={pending} onSendAllNow={forceTarget ? sendQueuedNow : undefined} />}

      {child?.note ? <div className="task-log-readonly" role="note">{child.note}</div> : script ? (
        <div className="task-log-readonly" role="note">
          This script task runs no model, so it takes no messages. Its output is above.
        </div>
      ) : (
        <div className="task-log-composer">
          {completion.palette}
          {/* The planner composer's box: the button sits inside the field, and the key hint under it. */}
          <div className="chat-input-inner">
            {files && <DraftFiles draft={files} view={fileView} sayTooMany note={takesFiles ? undefined :asks !== undefined ? 'An answer takes no files. Remove them to send your words.' : 'This task is not running, so it takes no files. Remove them to send your words.'} />}
            <div className="chat-input-row">
              {files && takesFiles && <AddFiles draft={files} view={fileView} />}
              <textarea ref={field} className="task-log-input" value={text} rows={touch ? 1 : 2} aria-label={composerLabel}
                placeholder={asks !== undefined ? 'Type an answer' : resumes ? 'Resume the task…' : continues ? 'Continue the task…' : touch ? messageHere : 'Message the task…'}
                readOnly={sending} onPaste={files && takesFiles ? (e) => {
                  const pasted = Array.from(e.clipboardData?.files ?? []);
                  if (pasted.length === 0) return;
                  e.preventDefault();
                  void files.paste(pasted);
                } : undefined}
                onChange={(e) => completion.change(e.target.value)} onKeyDown={onComposerKeyDown} />
              <button type="button" className={`send-btn${stops || sending ? ' processing' : ''}`}
                disabled={!stops && !canSend && !sending}
                title={touch ? undefined : stops ? 'Interrupt (Esc Esc)' : canSendNow ? QUEUE_TITLE : `${sendLabel} (Enter)`} aria-label={sending ? 'Do not send' : stops ? 'Interrupt' : sendLabel}
                onClick={sending ? () => files?.cancel() : stops ? () => bridge.post({ type: 'interruptTask' }) : send}>
                {stops || sending ? (
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                    <rect x="0" y="0" width="12" height="12" rx="2" />
                  </svg>
                ) : (
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M2 8L14 2L8 14L6.5 9.5L2 8Z" fill="currentColor" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
                  </svg>
                )}
              </button>
            </div>
            {canSendNow && (canSend ? <SendKeyHint /> : <SendKeyHint held />)}
          </div>
        </div>
      )}
    </div>
    </OpenPatchContext.Provider>
  );
}
