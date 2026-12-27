import { uiText } from '@ordewell/core/plan-utils';
import React, { useContext, useEffect, useId, useRef, useState } from 'react';
import type { Escalation, EscalationOption } from '@ordewell/core';
import { onPerson, waitWords } from '@ordewell/core/plan-utils';
import { escalationOrigin, escalationPlanTitle, taskLabel, type EscalationAnswers, type Refusal } from './escalationAnswers';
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

/** An answer in the making: an option that asks a question or takes a note waits for them before it is sent. */
interface Drafting {
  escalationId: string;
  option: EscalationOption;
}

/** The form that is open, and every note written and not delivered, by the wait and the answer it is for. */
interface Notes {
  drafting: Drafting | null;
  texts: Readonly<Record<string, string>>;
}

const NO_NOTES: Notes = { drafting: null, texts: {} };

const noteKey = (escalationId: string, option: EscalationOption): string => `${escalationId} ${option.id}`;

function readNotes(kept: KeptDraft | undefined): Notes {
  const text = kept?.read();
  // Only this file writes it.
  return text ? JSON.parse(text) as Notes : NO_NOTES;
}

/** Where a refusal is drawn: on the card it is about, or above the list once that has gone. */
type Place = 'card' | 'list';

interface RefusedProps {
  refusal: Refusal;
  place: Place;
  /** Where each was first drawn, by key. */
  told: Map<number, Place>;
  onDismiss: () => void;
}

/** Said and brought into sight where it is first drawn; one whose card goes later moves without a word. */
function Refused({ refusal, place, told, onDismiss }: RefusedProps) {
  const ref = useRef<HTMLDivElement>(null);
  const mergeHeld = useContext(MergeHeldContext);
  const first = (told.get(refusal.key) ?? place) === place;
  useEffect(() => {
    if (told.has(refusal.key)) return;
    told.set(refusal.key, place);
    ref.current?.scrollIntoView({ block: 'nearest' });
  }, [told, refusal.key, place]);
  return (
    <div ref={ref} className="escalation-refusal" role={first ? 'alert' : undefined}>
      <span className="escalation-refusal-text"><strong>{uiText("Not done —")} {place === 'card' ? refusal.option.label : refusal.title}.</strong> {refusal.message}</span>
      <button type="button" className="task-log-open-btn" aria-label={`Dismiss: ${refusal.title}`} onClick={onDismiss}>
        {uiText("Dismiss")}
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
  const [notes, setNotes] = useState(() => readNotes(kept));
  const { drafting } = notes;
  // A form found open, or back after a refusal, was not asked for just now, so it takes no focus, and brings no keyboard up.
  const [asked, setAsked] = useState<Drafting | null>(null);
  const change = (next: Notes): void => {
    setNotes(next);
    kept?.write(next.drafting || Object.keys(next.texts).length > 0 ? JSON.stringify(next) : '');
  };
  const setDrafting = (next: Drafting | null): void => change({ ...notes, drafting: next });
  const write = (escalationId: string, option: EscalationOption, text: string): void => change({ ...notes, texts: { ...notes.texts, [noteKey(escalationId, option)]: text } });
  /** Left on purpose, so its note goes with it. */
  const cancel = (escalationId: string, option: EscalationOption): void => {
    const left = noteKey(escalationId, option);
    change({ drafting: null, texts: Object.fromEntries(Object.entries(notes.texts).filter(([key]) => key !== left)) });
  };
  const barRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const { sending, refusals } = answers;
  const mergeHeld = useContext(MergeHeldContext);
  // While the host's own merge runs (Desktop's Stash and merge), a Merge all here would merge it again: it waits.
  const merging = useContext(MergeRunningContext);
  const waits = (option: EscalationOption): boolean => merging && option.id === 'merge-all';

  // A draft belongs to an escalation that may end under it: nothing is left to answer then.
  useEffect(() => {
    if (drafting && !escalations.some((e) => e.id === drafting.escalationId)) setDrafting(null);
  }, [escalations, drafting]);

  // A refused note is back in its form, unless the person has another open by now.
  const told = useRef(new Map<number, Place>()).current;
  const latest = refusals.at(-1);
  const seen = useRef(latest?.key);
  useEffect(() => {
    if (!latest || latest.key === seen.current) return;
    seen.current = latest.key;
    const { escalationId, option } = latest;
    if (!drafting && notes.texts[noteKey(escalationId, option)] && escalations.some((e) => e.id === escalationId)) setDrafting({ escalationId, option });
  }, [latest]);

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

  const send = (escalation: Escalation, option: EscalationOption, text: string, confirmed: boolean) => {
    // The note stays: a wait that is answered goes, and a refused one is there to be answered again.
    setDrafting(null);
    answers.answer(escalation, option, text, confirmed);
  };

  const choose = (escalation: Escalation, option: EscalationOption) => {
    if (option.confirm || option.note) {
      const next = { escalationId: escalation.id, option };
      setAsked(next);
      setDrafting(next);
      return;
    }
    send(escalation, option, '', false);
  };

  const drawRefusal = (refusal: Refusal, place: Place) => (
    <Refused key={refusal.key} refusal={refusal} place={place} told={told} onDismiss={() => answers.dismiss(refusal.key)} />
  );

  const waiting = onPerson(escalations).length;
  // Only failures the planner is on: there to look at, with nothing asked.
  const count = waiting > 0 ? `${waiting} waiting` : refusals.length > 0 ? uiText('{length} not done', { length: refusals.length }) : uiText("With the planner");

  return (
    <section className="escalation-inbox" aria-label={uiText("Waiting on you")}>
      <button
        ref={barRef}
        type="button"
        className="escalation-inbox-bar"
        // The visible words lead the name, so a voice command for the label still finds it.
        aria-label={waiting > 0 ? uiText('{count} on you', { count }) : count}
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
            const writing = drafting?.escalationId === escalation.id ? drafting.option : null;
            const note = writing ? notes.texts[noteKey(escalation.id, writing)] ?? '' : '';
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
                      {uiText("Open subplanner")}
                    </button>
                  )}
                  {escalation.task && !escalation.plan && (
                    <button
                      type="button"
                      className="task-log-open-btn"
                      aria-label={`Open task ${who}`}
                      onClick={() => onOpenTask(escalation.task!.id)}
                    >
                      {uiText("Open task")}
                    </button>
                  )}
                </div>
                {escalation.plan && <div className="escalation-entry-origin">{escalationOrigin(escalation)}</div>}
                <div className="escalation-entry-reason">{line}</div>
                {escalation.script && <pre className="approval-card-body" aria-label={uiText("What it runs")}>{escalation.script}</pre>}
                {refused.map((refusal) => drawRefusal(refusal, 'card'))}
                {/* A refusal held by the same checkout brings the offer itself. */}
                {escalation.heldBy && busy === undefined && !refused.some((r) => r.heldBy) && mergeHeld?.({ heldBy: escalation.heldBy, label: who })}
                {busy !== undefined ? (
                  <div className="escalation-entry-sending" role="status">{uiText("Sending:")} {busy}&hellip;</div>
                ) : writing ? (
                  <form
                    className="escalation-entry-form"
                    // Esc closes an open question first (the same rule the task cards keep), so it does not also reach the app's Esc handlers.
                    onKeyDown={(e) => {
                      if (e.key !== 'Escape') return;
                      e.preventDefault();
                      cancel(escalation.id, writing);
                    }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (writing.note === 'required' && !note.trim()) return;
                      send(escalation, writing, note, true);
                    }}
                  >
                    {writing.confirm && <p className="escalation-entry-confirm">{writing.confirm}</p>}
                    {writing.note && (
                      <label className="escalation-entry-note">
                        <span>{writing.note === 'required' ? uiText("Note (required)") : uiText("Note (optional)")}</span>
                        <textarea value={note} rows={2} autoFocus={drafting === asked} onFocus={caretAtEnd} onChange={(e) => write(escalation.id, writing, e.target.value)} />
                      </label>
                    )}
                    <span className="escalation-entry-actions">
                      <button type="submit" className="task-action-btn run" autoFocus={!writing.note && drafting === asked} disabled={waits(writing) || (writing.note === 'required' && !note.trim())}>
                        {writing.confirm ? `Yes, ${writing.label}` : writing.label}
                      </button>
                      <button type="button" className="task-log-open-btn" onClick={() => cancel(escalation.id, writing)}>{uiText("Cancel")}</button>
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
