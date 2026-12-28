import React, { useContext, useEffect, useId, useRef, useState } from 'react';
import type { Escalation, EscalationOption } from '@ordewell/core';
import { onPerson, waitWords } from '@ordewell/core/plan-utils';
import { AnswerNotes, escalationOrigin, escalationPlanTitle, taskLabel, useRefusalTold, useWaitAnswers, type EscalationAnswers, type Refusal, type RefusalPlace, type RefusalsTold } from './escalationAnswers';
import { caretAtEnd } from '../caret';
import { MergeHeldContext, MergeRunningContext } from '../mergeHeld';
import type { KeptDraft } from '../touch';
import { Advice, GuideDetails, WITH_PLANNER, isRecommended } from './EscalationGuideParts';

interface EscalationInboxProps {
  escalations: readonly Escalation[];
  /** The answers in flight and the refusals: held above, so a refusal outlives its entry. */
  answers: EscalationAnswers;
  /** The list is open rather than its control alone. Held above, remembered across reloads. */
  open: boolean;
  onToggle: () => void;
  onOpenTask: (taskId: string) => void;
  /** A wait below the root opens in the plan that holds it, at its task. */
  onOpenPlan: (childId: string, taskId: string) => void;
  /** Where the notes being written outlive this page. */
  kept?: KeptDraft;
}

interface RefusedProps {
  refusal: Refusal;
  place: RefusalPlace;
  /** Where each was first drawn, by key. */
  told: RefusalsTold;
  onDismiss: () => void;
}

function Refused({ refusal, place, told, onDismiss }: RefusedProps) {
  const { ref, first } = useRefusalTold(refusal.key, place, told);
  const mergeHeld = useContext(MergeHeldContext);
  return (
    <div ref={ref} className="escalation-refusal" role={first ? 'alert' : undefined}>
      <span className="escalation-refusal-text"><strong>Not done — {place === 'card' ? refusal.option.label : refusal.title}.</strong> {refusal.message}</span>
      <button type="button" className="task-log-open-btn" aria-label={`Dismiss: ${refusal.title}`} onClick={onDismiss}>
        Dismiss
      </button>
      {refusal.heldBy && mergeHeld?.({ heldBy: refusal.heldBy, listFiles: true, onDone: onDismiss })}
    </div>
  );
}

/**
 * What waits on the user (ADR-0053): a small control at the right end of the
 * usage line, and the list as a dropdown upward from it, over the conversation,
 * so it takes no room from the composer. The list is closed with `hidden`, never
 * unmounted, so an answer being written survives a collapse. Nothing is kept
 * here but those answers: the list itself is the host's, replaced whole on every
 * update, so an entry leaves the moment its wait does.
 */
export default function EscalationInbox({ escalations, answers, open, onToggle, onOpenTask, onOpenPlan, kept }: EscalationInboxProps) {
  const [notes] = useState(() => new AnswerNotes(kept, answers.refusals.at(-1)?.key));
  const { sending, refusals, form, told, choose, write, submit, cancel, dismiss } = useWaitAnswers(escalations, answers, notes);
  const barRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const mergeHeld = useContext(MergeHeldContext);
  // While the host's own merge runs (Desktop's Stash and merge), a Merge all here would merge it again: it waits.
  const merging = useContext(MergeRunningContext);
  const waits = (option: EscalationOption): boolean => merging && option.id === 'merge-all';

  // Esc closes an open question first (the form marks its own), then the list.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      onToggle();
      barRef.current?.focus();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onToggle]);

  if (escalations.length === 0 && refusals.length === 0) return null;

  const drawRefusal = (refusal: Refusal, place: RefusalPlace) => (
    <Refused key={refusal.key} refusal={refusal} place={place} told={told} onDismiss={() => dismiss(refusal.key)} />
  );

  const waiting = onPerson(escalations).length;
  // Only failures the planner is on: there to look at, with nothing asked.
  const count = waiting > 0 ? `${waiting} waiting` : refusals.length > 0 ? `${refusals.length} not done` : 'With the planner';

  return (
    <section className="escalation-inbox" aria-label="Waiting on you">
      <button
        ref={barRef}
        type="button"
        className="escalation-inbox-bar"
        // The visible words lead the name, so a voice command for the label still finds it.
        aria-label={waiting > 0 ? `${count} on you` : count}
        aria-expanded={open}
        aria-controls={listId}
        onClick={onToggle}
      >
        <span className="escalation-inbox-count">{count}</span>
        <span className={`escalation-inbox-chevron${open ? '' : ' collapsed'}`} aria-hidden="true">
          <svg width="9" height="9" viewBox="0 0 11 11" fill="none">
            <path d="M2 4L5.5 7.5L9 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
      </button>
      <div id={listId} className="escalation-inbox-body" hidden={!open}>
        {refusals.filter((r) => !escalations.some((e) => e.id === r.escalationId)).map((refusal) => drawRefusal(refusal, 'list'))}
        <ul className="escalation-list">
          {escalations.map((escalation) => {
            const busy = sending.get(escalation.id);
            const writing = form?.escalationId === escalation.id ? form.option : null;
            const note = writing && form ? form.note : '';
            const who = taskLabel(escalation);
            const refused = refusals.filter((r) => r.escalationId === escalation.id);
            const guide = escalation.guide;
            const { line: words, more } = waitWords(escalation);
            const line = escalation.question ? <span className="escalation-question" dir="auto">{words}</span> : words;
            const adviceId = `${listId}-advice-${escalation.id}`;
            const buttons = (
              <span className="escalation-entry-actions">
                {escalation.options.map((option) => {
                  const recommended = isRecommended(guide, option.id);
                  return (
                    <button
                      key={option.id}
                      type="button"
                      className={`task-log-open-btn${recommended ? ' escalation-option-recommended' : ''}`}
                      aria-label={`${option.label}: ${who}`}
                      aria-describedby={recommended ? adviceId : undefined}
                      title={guide?.effects[option.id]}
                      disabled={waits(option)}
                      onClick={() => choose(escalation, option)}
                    >
                      {option.label}
                    </button>
                  );
                })}
                <Advice guide={guide} id={adviceId} />
              </span>
            );
            return (
              <li key={escalation.id} className="escalation-entry" aria-busy={busy !== undefined} data-waiting-task={escalation.plan ? undefined : escalation.task?.id}>
                <div className="escalation-entry-head">
                  <span className="escalation-entry-task">{who}</span>
                  {escalation.plan && escalation.task && (
                    <button type="button" className="task-log-open-btn" aria-label={`Open subplanner ${escalationPlanTitle(escalation.plan)} at ${who}`}
                      onClick={() => onOpenPlan(escalation.plan!.sessionId, escalation.task!.id)}>
                      Open subplanner
                    </button>
                  )}
                  {escalation.task && !escalation.plan && (
                    <button
                      type="button"
                      className="task-log-open-btn"
                      aria-label={`Open task ${who}`}
                      onClick={() => onOpenTask(escalation.task!.id)}
                    >
                      Open task
                    </button>
                  )}
                </div>
                {escalation.plan && <div className="escalation-entry-origin">{escalationOrigin(escalation)}</div>}
                <div className="escalation-entry-reason">{line}</div>
                {escalation.script && <pre className="approval-card-body" aria-label="What it runs">{escalation.script}</pre>}
                {refused.map((refusal) => drawRefusal(refusal, 'card'))}
                {/* A refusal held by the same checkout brings the offer itself. */}
                {escalation.heldBy && busy === undefined && !refused.some((r) => r.heldBy) && mergeHeld?.({ heldBy: escalation.heldBy, label: who })}
                {busy !== undefined ? (
                  <div className="escalation-entry-sending" role="status">Sending: {busy}&hellip;</div>
                ) : writing ? (
                  <form
                    className="escalation-entry-form"
                    // Esc closes an open question first (the same rule the task cards keep), so it does not also reach the app's Esc handlers.
                    onKeyDown={(e) => {
                      if (e.key !== 'Escape') return;
                      e.preventDefault();
                      cancel();
                    }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      submit(true);
                    }}
                  >
                    {writing.confirm && <p className="escalation-entry-confirm">{writing.confirm}</p>}
                    {writing.note && (
                      <label className="escalation-entry-note">
                        <span>{writing.note === 'required' ? 'Note (required)' : 'Note (optional)'}</span>
                        <textarea value={note} rows={2} autoFocus={form?.asked} onFocus={caretAtEnd} onChange={(e) => write(e.target.value)} />
                      </label>
                    )}
                    <span className="escalation-entry-actions">
                      <button type="submit" className="task-action-btn run" autoFocus={!writing.note && form?.asked} disabled={waits(writing) || (writing.note === 'required' && !note.trim())}>
                        {writing.confirm ? `Yes, ${writing.label}` : writing.label}
                      </button>
                      <button type="button" className="task-log-open-btn" onClick={cancel}>Cancel</button>
                    </span>
                  </form>
                ) : escalation.withPlanner ? <p className="escalation-with-planner" role="status">{WITH_PLANNER}</p> : buttons}
                {/* Beside an open form too where a question has more to it: it is read while its answer is written. */}
                {busy === undefined && (!writing || (escalation.question && more)) && (
                  <GuideDetails guide={guide} options={escalation.options} more={more}>
                    {escalation.withPlanner && !writing && buttons}
                  </GuideDetails>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
