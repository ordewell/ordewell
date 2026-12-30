import React, { useState, useId } from 'react';
import type { EscalationOption } from '@ordewell/core';
import { LIMIT_OPTIONS, truncateCheckpointSummary } from '@ordewell/core/plan-utils';
import { caretAtEnd } from '../caret';
import { useTouch } from '../touch';
import { Advice, type EscalationGuide, GuideDetails, isRecommended } from './EscalationGuideParts';

interface CheckpointPanelProps {
  /** The paused task: a host that sends a person here finds the panel by it. */
  taskId?: string;
  summary: string;
  /** A delegated task's question: its approval can carry the answer's words and a raise of its budget (ADR-0056 M5, M8). */
  delegated?: boolean;
  /** The question at the person's own token limit for a subplanner: its two answers are all there is to give (ADR-0056 M5). */
  atLimit?: boolean;
  /** Off for a person answering inside a child plan: no raise reaches a child's control (ADR-0055 D20). */
  raisable?: boolean;
  /**
   * What the form holds, when the caller keeps it: a form that comes back finds
   * its words, whatever unmounted it. Without one the form keeps its own.
   */
  draft?: CheckpointDraft;
  onDraft?: (draft: CheckpointDraft) => void;
  /** The escalation's plain-words guide (#505), when the daemon sends one. */
  guide?: EscalationGuide;
  onApprove: (words?: string, raiseTokens?: number) => void;
  /** The person's own words, which are neither a yes nor a no; beside a raise of a delegated task's budget they go with its approval. */
  onReply?: (words: string) => void;
  onReject: (reason: string) => void;
}

/** What a person has typed into the form: an answer, a rejection's reason, which of the two is open, and a raise. */
export interface CheckpointDraft {
  words: string;
  reason: string;
  rejecting: boolean;
  /** As typed; a panel that offers no raise has none. */
  raise?: string;
}

const NOT_A_RAISE = 'A raise is a whole number of tokens, 1 or more.';

/** The raise as typed: undefined for none, null for what is no number of tokens. */
function raiseOf(text: string): number | undefined | null {
  const typed = text.trim();
  if (!typed) return undefined;
  const tokens = Number(typed);
  return Number.isSafeInteger(tokens) && tokens >= 1 ? tokens : null;
}

/** The two answers the panel offers, as the escalation's options name them. */
const OPTIONS: readonly EscalationOption[] = [
  { id: 'approve', label: 'Approve & Continue' },
  { id: 'reject', label: 'Reject' },
];

/** What a task asks and the ways to answer it: whose question it is, the row around it says. */
export default function CheckpointPanel({ taskId, summary, delegated = false, atLimit = false, raisable = true, draft, onDraft, guide, onApprove, onReply, onReject }: CheckpointPanelProps) {
  const [own, setOwn] = useState<CheckpointDraft>({ words: '', reason: '', rejecting: false });
  const { words, reason, rejecting, raise = '' } = draft ?? own;
  const showRejectInput = rejecting && !atLimit;
  const options = atLimit ? LIMIT_OPTIONS : OPTIONS;
  const write = (patch: Partial<CheckpointDraft>) => {
    const next = { words, reason, rejecting: showRejectInput, raise, ...patch };
    setOwn(next);
    onDraft?.(next);
  };
  // A rejection found open was not asked for just now, so it takes no focus, and brings no keyboard up.
  const [asked, setAsked] = useState(false);
  // Whole until folded: what Approve would do may be the last thing it says.
  const [showFull, setShowFull] = useState(true);
  const raiseTokens = raiseOf(raise);
  const adviceId = useId();
  const touch = useTouch();
  const answers = onReply !== undefined && !atLimit;
  // A raise is an approval's to give, and takes the words along.
  const answer = answers && !(delegated && raise.trim()) ? words.trim() : '';

  const fullSummary = summary.trim();
  const preview = truncateCheckpointSummary(summary);
  const truncated = preview !== fullSummary;

  return (
    <div className="checkpoint-panel" data-checkpoint-task={taskId}>
      <div className="checkpoint-summary-block">
        <div className="checkpoint-summary" title={summary}>
          {showFull ? fullSummary : preview}
        </div>
        {truncated && (
          <button
            type="button"
            className="checkpoint-summary-toggle"
            aria-expanded={showFull}
            onClick={() => setShowFull((v) => !v)}
          >
            {showFull ? 'Show less' : 'Show full'}
          </button>
        )}
      </div>

      {delegated && !atLimit && !showRejectInput && (
        <div className="checkpoint-delegated">
          <label>
            Your answer
            <textarea value={words} onChange={(e) => write({ words: e.target.value })} placeholder="What it asked, answered (optional)" rows={2} />
          </label>
          {raisable && (
            <label>
              Raise its budget by (tokens)
              <input type="text" inputMode="numeric" value={raise} onChange={(e) => write({ raise: e.target.value })} placeholder="none" />
            </label>
          )}
          {raiseTokens === null && <div className="checkpoint-delegated-error" role="alert">{NOT_A_RAISE}</div>}
        </div>
      )}

      {!showRejectInput ? (
        <>
          {answers && !delegated && (
            <textarea className="checkpoint-answer" rows={1} aria-label="Your answer" placeholder="Or type an answer" value={words}
              onChange={(e) => write({ words: e.target.value })}
              onKeyDown={(e) => {
                // An on-screen keyboard's Return is a new line: the button sends.
                if (touch || e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
                e.preventDefault();
                if (answer) onReply(answer);
              }} />
          )}
          <div className="checkpoint-actions">
            {/* With words there is no yes to press by mistake: they go as they are. */}
            {answer ? <button type="button" className="checkpoint-approve-btn" onClick={() => onReply?.(answer)}>Send answer</button> : <button
              // Filled where it is advised, or where nothing says it is not: a question only the person can judge has no button that looks the safe one.
              className={guide && !isRecommended(guide, 'approve') ? 'checkpoint-reject-btn' : 'checkpoint-approve-btn'}
              aria-describedby={isRecommended(guide, 'approve') ? adviceId : undefined}
              title={guide?.effects.approve}
              disabled={!atLimit && raiseTokens === null}
              onClick={() => (delegated && !atLimit ? onApprove(words.trim() || undefined, raiseTokens ?? undefined) : onApprove())}
            >
              {options[0].label}
            </button>}
            <button
              className="checkpoint-reject-btn"
              aria-describedby={isRecommended(guide, 'reject') ? adviceId : undefined}
              title={guide?.effects.reject}
              onClick={() => { if (atLimit) { onReject(''); return; } setAsked(true); write({ rejecting: true }); }}
            >
              {options[1].label}
            </button>
          </div>
          <Advice guide={guide} id={adviceId} />
          <GuideDetails guide={guide} options={options} />
        </>
      ) : (
        <div className="checkpoint-reject-form">
          <textarea
            value={reason}
            onChange={(e) => write({ reason: e.target.value })}
            placeholder="Why are you rejecting this checkpoint?"
            rows={2}
            autoFocus={asked}
            onFocus={caretAtEnd}
          />
          <div className="checkpoint-reject-actions">
            <button onClick={() => { setAsked(false); onReject(reason); }} disabled={!reason.trim()}>
              Send Rejection
            </button>
            <button className="cancel-btn" onClick={() => write({ rejecting: false })}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
