import { useCallback, useId, type ReactNode } from 'react';
import type { Escalation, EscalationOption } from '@ordewell/core';
import { EMPTY_RUN, isInterruptedWait, onPerson, waitWords } from '@ordewell/core/plan-utils';
import { Advice, escalationOrigin, GuideDetails, isRecommended, noteLabel, taskLabel, useAnswersInFlight, useRefusalTold, useWaitAnswers, WITH_PLANNER, type Refusal, type RefusalPlace, type RefusalsTold } from '@ordewell/ui';
import type { EscalationAnswer } from '@ordewell/ui/protocol';
import type { FrameApi, Unregister } from '../../frame/api';
import { PLANNER_TAB } from '../../frame/layout';
import { useFrameState, useFrameStore } from '../../frame/store';
import { daemonHost, type DaemonHost } from '../../session/DaemonHost';
import { useSession } from '../../session/useSession';
import { waitingToMerge, type SessionRow } from '../../sessions';
import { StashAndMerge } from '../changes/StashAndMerge';
import { mergeAll, useStashMerging } from '../changes/mergeAll';
import { useSessionList } from '../plan/useSessionList';
import { all } from '../Stub';
import { startAttention } from './attention';
import { showEscalation } from './escalationView';
import { heldAnswers } from './heldAnswers';
import './needsYou.css';

/** What a card names: the wait's kind, with a failure a restart caused apart, since that one did not fail (ADR-0081). */
type CardKind = Escalation['kind'] | 'interrupted';
const cardKind = (escalation: Escalation): CardKind => (isInterruptedWait(escalation) ? 'interrupted' : escalation.kind);

const KIND_WORDS: Readonly<Record<CardKind, string>> = {
  interrupted: 'interrupted',
  approval: 'approval',
  checkpoint: 'checkpoint',
  input: 'input',
  conflict: 'conflict',
  'landing-failed': 'landing failed',
  'files-changed': 'files changed',
  'usage-limit': 'usage limit',
  failed: 'failed',
  'out-of-rounds': 'out of rounds',
  'merge-gate': 'merge gate',
  unapproved: 'not started',
  'on-hold': 'on hold',
  'no-prompt': 'no prompt',
  'by-hand': 'yours to do',
  'merge-all': 'merge all',
  'blocked-run': 'dirty checkout',
  planner: 'your reply',
};

export type KindTone = 'attention' | 'failed' | 'blocked' | 'merge';

/**
 * The status colour a kind's word is drawn in. Every item here is a wait on
 * the user, but a failure or a merge is a different wait from an approval, and
 * the word says it only once the colour agrees with the rest of the app.
 */
export function kindTone(kind: CardKind): KindTone {
  switch (kind) {
    case 'failed':
    case 'out-of-rounds':
    case 'conflict':
    case 'landing-failed':
      return 'failed';
    case 'blocked-run':
      return 'blocked';
    case 'merge-gate':
    case 'merge-all':
      return 'merge';
    default:
      return 'attention';
  }
}

/** How long an opened session's run may take to arrive before nothing more is asked: its own Merge all is on screen by then. */
const RUN_SHOWN_MS = 10_000;

/** Whether the session opened and its run is drawn, which follows on the socket: the merge's question names the branch from it. */
function runShown(host: DaemonHost, id: string): Promise<boolean> {
  return new Promise((resolve) => {
    let off: () => void = () => undefined;
    const done = (shown: boolean): void => { clearTimeout(timer); off(); resolve(shown); };
    const look = (): boolean => {
      const { sessionId, held, state } = host.getSnapshot();
      if (sessionId !== id || held) done(false);
      else if (state.run !== EMPTY_RUN) done(true);
      else return false;
      return true;
    };
    const timer = setTimeout(() => done(false), RUN_SHOWN_MS);
    if (!look()) off = host.subscribe(look);
  });
}

function Refused({ refusal, place, told, onDismiss, children }: { refusal: Refusal; place: RefusalPlace; told: RefusalsTold; onDismiss: () => void; children?: ReactNode }): JSX.Element {
  const { ref, first } = useRefusalTold(refusal.key, place, told);
  return (
    <div ref={ref} className="needs-refusal" role={first ? 'alert' : undefined}>
      <span><strong>Not done — {place === 'card' ? refusal.option.label : refusal.title}.</strong> {refusal.message}</span>
      <button type="button" onClick={onDismiss}>Dismiss</button>
      {children}
    </div>
  );
}

/**
 * What waits on the user (W7), from core's one derived list (ADR-0053), and the
 * earlier sessions whose work is still to be merged. The
 * same component is the title bar's popover and the head of the Plan sidebar;
 * each answers inline with the same options a task's own card offers.
 */
function NeedsYouList({ api, host }: { api: FrameApi; host: DaemonHost }): JSX.Element {
  const { sessionId, state, held, readOnly: heldElsewhere, sessionsRevision } = useSession(host);
  // The popover is drawn by the title bar, outside the body that goes inert while the daemon is away (W15), so it stops itself.
  const away = useFrameState().readOnly;
  const frame = useFrameStore();
  const readOnly = heldElsewhere || away;
  const sessions = useSessionList(host.workspace, !away, heldElsewhere ? undefined : sessionId, JSON.stringify([sessionId, sessionsRevision]));
  const unmerged = Array.isArray(sessions) ? waitingToMerge(sessions, sessionId) : [];
  // A Merge all beside a running Stash and merge would merge what it is merging: it waits.
  const merging = useStashMerging(host);
  const waits = (option: EscalationOption): boolean => merging && option.id === 'merge-all';
  const escalations = state.run.escalations ?? [];
  const { flight, notes, told: sharedTold } = heldAnswers(host, sessionId);
  const send = useCallback((answer: EscalationAnswer) => { void host.handle({ type: 'answerEscalation', ...answer }); }, [host]);
  const { sending, refusals, form, told, choose, write, submit, cancel, dismiss: dismissRefusal } = useWaitAnswers(escalations, useAnswersInFlight(flight, send), notes, { sharedTold, reopenNewOnly: true });
  const idBase = useId();

  const open = (escalation: Escalation): void => {
    // A child's plan takes the focus as it opens, so the popover would stay over it, out of the keyboard's reach.
    if (escalation.plan) frame.setOverlay(undefined);
    if (escalation.task) showEscalation(host, escalation);
    else api.openTab(PLANNER_TAB);
  };

  const drawRefusal = (refusal: Refusal, place: RefusalPlace) => {
    const dismiss = () => dismissRefusal(refusal.key);
    return (
      <Refused key={refusal.key} refusal={refusal} place={place} told={told} onDismiss={dismiss}>
        {refusal.heldBy && <StashAndMerge api={api} host={host} heldBy={refusal.heldBy} listFiles onDone={dismiss} />}
      </Refused>
    );
  };

  /** The session first, then the question any Merge all asks (ADR-0062 G8): it is asked over the run it is about. */
  const openEarlier = async (id: string, merge: boolean): Promise<void> => {
    frame.setOverlay(undefined);
    await host.handle({ type: 'openSession', sessionId: id });
    if (merge && await runShown(host, id)) await mergeAll(api, host);
  };

  if (escalations.length === 0 && refusals.length === 0 && unmerged.length === 0) {
    return <p className="frame-empty needs-empty">{heldElsewhere ? 'Another host holds this session, so its waits are not shown here.' : held ? 'Another host holds this session.' : 'Nothing needs you.'}</p>;
  }

  const waiting = onPerson(escalations).length + unmerged.length;
  return (
    <div className="needs-list" aria-label="Waiting on you">
      {waiting > 0 && <p className="needs-count" role="status">{waiting} {waiting === 1 ? 'item' : 'items'} waiting</p>}
      {heldElsewhere && <p className="needs-hint">This session is open in another host: answer it there, or take it over from the banner.</p>}
      {refusals.filter((r) => !escalations.some((e) => e.id === r.escalationId)).map((refusal) => drawRefusal(refusal, 'list'))}
      <ul className="needs-items">
        {escalations.map((wait) => {
          const refused = refusals.filter((r) => r.escalationId === wait.id);
          // A refusal held by the user's checkout brings the offer to clear it, so the card makes none of its own.
          const escalation = refused.some((r) => r.heldBy) ? { ...wait, heldBy: undefined } : wait;
          const busy = sending.get(escalation.id);
          const writing = form?.escalationId === escalation.id ? form.option : null;
          const note = writing && form ? form.note : '';
          const guide = escalation.guide;
          const { line, more } = waitWords(escalation);
          const adviceId = `${idBase}-advice-${escalation.id}`;
          const buttons = (
            <span className="needs-actions">
              {escalation.options.map((option) => {
                const recommended = isRecommended(guide, option.id);
                return (
                  <button
                    key={option.id}
                    type="button"
                    className={recommended ? 'needs-primary' : undefined}
                    aria-label={`${option.label}: ${taskLabel(escalation)}`}
                    aria-describedby={recommended ? adviceId : undefined}
                    title={guide?.effects[option.id]}
                    disabled={readOnly || waits(option)}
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
            <li key={escalation.id} className="needs-item" aria-busy={busy !== undefined}>
              <div className="needs-item-head">
                <span className="needs-item-title" title={taskLabel(escalation)}>{taskLabel(escalation)}</span>
                <button type="button" className="needs-open" aria-label={`Open ${taskLabel(escalation)}`} onClick={() => open(escalation)}>Open</button>
              </div>
              {refused.map((refusal) => drawRefusal(refusal, 'card'))}
              {escalation.plan && <p className="needs-origin">{escalationOrigin(escalation)}</p>}
              <p className="needs-reason">
                <span className="needs-kind" data-tone={kindTone(cardKind(escalation))}>{KIND_WORDS[cardKind(escalation)]}</span>
                {!escalation.question && line}
              </p>
              {escalation.question && <p className="needs-reason escalation-question" dir="auto">{line}</p>}
              {escalation.script && <pre className="approval-card-body" aria-label="What it runs">{escalation.script}</pre>}
              {escalation.heldBy && busy === undefined && (
                <StashAndMerge api={api} host={host} heldBy={escalation.heldBy} label={taskLabel(escalation)} />
              )}
              {busy !== undefined ? (
                <p className="needs-sending" role="status">Sending: {busy}…</p>
              ) : writing ? (
                <form
                  className="needs-form"
                  onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); cancel(); } }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    submit(Boolean(writing.confirm));
                  }}
                >
                  {writing.confirm && <p className="needs-confirm">{writing.confirm}</p>}
                  {writing.note && (
                    <label className="needs-note">
                      <span>{noteLabel(writing)}</span>
                      <textarea value={note} rows={2} autoFocus={form?.asked} onChange={(e) => write(e.target.value)} />
                    </label>
                  )}
                  <span className="needs-actions">
                    <button type="submit" className="needs-primary" autoFocus={!writing.note && form?.asked} disabled={readOnly || waits(writing) || (writing.note === 'required' && !note.trim())}>
                      {writing.confirm ? `Yes, ${writing.label}` : writing.label}
                    </button>
                    <button type="button" onClick={cancel}>Cancel</button>
                  </span>
                </form>
              ) : escalation.withPlanner ? <p className="needs-with-planner" role="status">{WITH_PLANNER}</p> : buttons}
              {/* Beside an open form too where a question has more to it: it is read while its answer is written. */}
              {busy === undefined && (!writing || (escalation.question && more)) && (
                <GuideDetails guide={guide} options={escalation.options} more={more}>
                  {escalation.withPlanner && !writing && buttons}
                </GuideDetails>
              )}
            </li>
          );
        })}
        {unmerged.map((row) => {
          const goal = row.goal || row.id;
          return (
            <li key={`session:${row.id}`} className="needs-item">
              <div className="needs-item-head">
                <span className="needs-item-title" title={goal}>{goal}</span>
                <button type="button" className="needs-open" aria-label={`Open ${goal}`} disabled={away} onClick={() => { void openEarlier(row.id, false); }}>Open</button>
              </div>
              <p className="needs-reason"><span className="needs-kind" data-tone={kindTone('merge-all')}>{KIND_WORDS['merge-all']}</span>{row.interrupted ? `Not finished: ${row.interrupted}. What is done is not in your branch yet.` : 'Its work is not in your branch yet.'}</p>
              <span className="needs-actions">
                <button type="button" className="needs-primary" aria-label={`Merge all: ${goal}`} disabled={away || merging} onClick={() => { void openEarlier(row.id, true); }}>Merge all</button>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function register(api: FrameApi): Unregister {
  const host = daemonHost(api.workspace);
  let listed: SessionRow[] = [];
  return all(
    api.registerSidebar({
      activity: 'sessions',
      id: 'needs-you',
      title: 'Needs you',
      order: 0,
      collapsible: true,
      // No number with only the planner's to show: a 0 would fold the section over it, and over an answer being written.
      count: () => {
        const waits = host.getSnapshot().state.run.escalations ?? [];
        return onPerson(waits).length + waitingToMerge(listed, host.sessionId).length || (waits.length > 0 ? undefined : 0);
      },
      render: () => <NeedsYouList api={api} host={host} /> }),
    api.registerSlot({ slot: 'popover.needsYou', id: 'needs-you', render: () => <NeedsYouList api={api} host={host} /> }),
    startAttention(api, host, { onList: (rows) => { listed = rows; } }),
  );
}
