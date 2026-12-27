import { uiText } from '@ordewell/core/plan-utils';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Escalation, EscalationOption, IsolationMergeBlock } from '@ordewell/core';
import { onPerson, waitWords } from '@ordewell/core/plan-utils';
import { Advice, escalationOrigin, GuideDetails, isRecommended, taskLabel, WITH_PLANNER } from '@ordewell/ui';
import type { HostToWebview } from '@ordewell/ui/protocol';
import type { FrameApi, Unregister } from '../../frame/api';
import { PLANNER_TAB } from '../../frame/layout';
import { useFrameState, useFrameStore } from '../../frame/store';
import { daemonHost, type DaemonHost } from '../../session/DaemonHost';
import { useSession } from '../../session/useSession';
import { StashAndMerge } from '../changes/StashAndMerge';
import { useStashMerging } from '../changes/mergeAll';
import { all } from '../Stub';
import { startAttention } from './attention';
import { showEscalation } from './escalationView';
import './needsYou.css';

const KIND_WORDS: Readonly<Record<Escalation['kind'], string>> = {
  approval: 'approval',
  checkpoint: 'checkpoint',
  input: 'input',
  conflict: 'conflict',
  'landing-failed': uiText('landing failed'),
  'files-changed': uiText('files changed'),
  'usage-limit': uiText('usage limit'),
  failed: 'failed',
  'out-of-rounds': uiText('out of rounds'),
  'merge-gate': uiText('merge gate'),
  unapproved: uiText('not started'),
  'on-hold': uiText('on hold'),
  'no-prompt': uiText('no prompt'),
  'by-hand': uiText('yours to do'),
  'merge-all': uiText('merge all'),
  'blocked-run': uiText('dirty checkout'),
  planner: uiText('your reply'),
};

export type KindTone = 'attention' | 'failed' | 'blocked' | 'merge';

/**
 * The status colour a kind's word is drawn in. Every item here is a wait on
 * the user, but a failure or a merge is a different wait from an approval, and
 * the word says it only once the colour agrees with the rest of the app.
 */
export function kindTone(kind: Escalation['kind']): KindTone {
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

interface Draft {
  escalationId: string;
  option: EscalationOption;
  /** Back after a refusal, not asked for just now: it takes no focus. */
  restored?: true;
}

const noteKey = (escalationId: string, option: EscalationOption): string => `${escalationId}\n${option.id}`;

interface Refusal {
  key: number;
  escalationId: string;
  /** The answer that was refused, as its button names it. */
  option: string;
  title: string;
  message: string;
  /** A Merge all it stopped was held by the user's checkout. */
  heldBy?: IsolationMergeBlock[];
}

/** Where a refusal is drawn: on the card it is about, or above the list once that has gone. */
type Place = 'card' | 'list';

/** Said and brought into sight where it is first drawn, as the planner's inbox does; one whose card goes later moves without a word. */
function Refused({ refusal, place, told, onDismiss, children }: { refusal: Refusal; place: Place; told: Map<number, Place>; onDismiss: () => void; children?: ReactNode }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const first = (told.get(refusal.key) ?? place) === place;
  useEffect(() => {
    if (told.has(refusal.key)) return;
    told.set(refusal.key, place);
    ref.current?.scrollIntoView({ block: 'nearest' });
  }, [told, refusal.key, place]);
  return (
    <div ref={ref} className="needs-refusal" role={first ? 'alert' : undefined}>
      <span><strong>{uiText('Not done —')} {place === 'card' ? refusal.option : refusal.title}.</strong> {refusal.message}</span>
      <button type="button" onClick={onDismiss}>{uiText('Dismiss')}</button>
      {children}
    </div>
  );
}

/**
 * What waits on the user (W7), from core's one derived list (ADR-0053). The
 * same component is the title bar's popover and the head of the Plan sidebar;
 * each answers inline with the same options a task's own card offers.
 */
function NeedsYouList({ api, host }: { api: FrameApi; host: DaemonHost }): JSX.Element {
  const { state, held, readOnly: heldElsewhere } = useSession(host);
  // The popover is drawn by the title bar, outside the body that goes inert while the daemon is away (W15), so it stops itself.
  const away = useFrameState().readOnly;
  const frame = useFrameStore();
  const readOnly = heldElsewhere || away;
  // A Merge all beside a running Stash and merge would merge what it is merging: it waits.
  const merging = useStashMerging(host);
  const waits = (option: EscalationOption): boolean => merging && option.id === 'merge-all';
  const escalations = state.run.escalations ?? [];
  const [draft, setDraft] = useState<Draft | null>(null);
  const [note, setNote] = useState('');
  const [restore, setRestore] = useState<Draft | null>(null);
  const [sending, setSending] = useState<ReadonlyMap<string, string>>(new Map());
  const [refusals, setRefusals] = useState<Refusal[]>([]);
  const requests = useRef(new Map<string, { escalation: Escalation; option: EscalationOption }>());
  // A note sent and not yet taken: a refused one is there to be answered again, as on the phone.
  const notes = useRef(new Map<string, string>()).current;
  const prefix = useRef(Math.random().toString(36).slice(2));
  const nextRequest = useRef(0);
  const nextRefusal = useRef(0);
  const told = useRef(new Map<number, Place>()).current;
  const bridge = useMemo(() => host.port('needs-you'), [host]);
  const idBase = useId();

  useEffect(() => {
    const onMessage = (msg: HostToWebview): void => {
      if (msg?.type !== 'escalationAnswered') return;
      const request = requests.current.get(msg.requestId);
      if (!request) return;
      requests.current.delete(msg.requestId);
      setSending((prev) => {
        const next = new Map(prev);
        next.delete(request.escalation.id);
        return next;
      });
      const key = noteKey(request.escalation.id, request.option);
      if (msg.ok) {
        notes.delete(key);
        return;
      }
      if (notes.has(key)) setRestore({ escalationId: request.escalation.id, option: request.option, restored: true });
      setRefusals((prev) => [...prev, {
        key: nextRefusal.current++,
        escalationId: request.escalation.id,
        option: request.option.label,
        title: `${request.option.label}: ${taskLabel(request.escalation)}`,
        message: msg.message,
        ...(msg.heldBy ? { heldBy: msg.heldBy } : {}),
      }]);
    };
    return bridge.subscribe(onMessage);
  }, [bridge]);

  // A draft belongs to a wait that may end under it: nothing is left to answer then.
  useEffect(() => {
    if (draft && !escalations.some((e) => e.id === draft.escalationId)) setDraft(null);
  }, [escalations, draft]);

  // A refused note is back in its form, unless the person has another open by now.
  useEffect(() => {
    if (!restore) return;
    setRestore(null);
    if (draft || !escalations.some((e) => e.id === restore.escalationId)) return;
    setNote(notes.get(noteKey(restore.escalationId, restore.option)) ?? '');
    setDraft(restore);
  }, [restore]);

  /** Left on purpose, so its note goes with it. */
  const cancel = (): void => {
    if (draft) notes.delete(noteKey(draft.escalationId, draft.option));
    setDraft(null);
  };

  const open = (escalation: Escalation): void => {
    // A child's plan takes the focus as it opens, so the popover would stay over it, out of the keyboard's reach.
    if (escalation.plan) frame.setOverlay(undefined);
    if (escalation.task) showEscalation(host, escalation);
    else api.openTab(PLANNER_TAB);
  };

  const send = (escalation: Escalation, option: EscalationOption, text: string): void => {
    const requestId = `${prefix.current}-${nextRequest.current++}`;
    requests.current.set(requestId, { escalation, option });
    if (text.trim()) notes.set(noteKey(escalation.id, option), text);
    else notes.delete(noteKey(escalation.id, option));
    setSending((prev) => new Map(prev).set(escalation.id, option.label));
    setDraft(null);
    setNote('');
    void host.handle({
      type: 'answerEscalation',
      requestId,
      id: escalation.id,
      option: option.id,
      ...(text.trim() ? { note: text.trim() } : {}),
      ...(option.confirm ? { confirmed: true } : {}),
    });
  };

  const choose = (escalation: Escalation, option: EscalationOption): void => {
    if (option.confirm || option.note) {
      setNote(notes.get(noteKey(escalation.id, option)) ?? '');
      setDraft({ escalationId: escalation.id, option });
      return;
    }
    send(escalation, option, '');
  };

  const drawRefusal = (refusal: Refusal, place: Place) => {
    const dismiss = () => setRefusals((prev) => prev.filter((r) => r.key !== refusal.key));
    return (
      <Refused key={refusal.key} refusal={refusal} place={place} told={told} onDismiss={dismiss}>
        {refusal.heldBy && <StashAndMerge api={api} host={host} heldBy={refusal.heldBy} listFiles onDone={dismiss} />}
      </Refused>
    );
  };

  if (escalations.length === 0 && refusals.length === 0) {
    return <p className="frame-empty needs-empty">{heldElsewhere ? uiText('Another host holds this session, so its waits are not shown here.') : held ? uiText('Another host holds this session.') : uiText('Nothing needs you.')}</p>;
  }

  const waiting = onPerson(escalations).length;
  return (
    <div className="needs-list" aria-label={uiText("Waiting on you")}>
      {waiting > 0 && <p className="needs-count" role="status">{waiting} {waiting === 1 ? 'item' : 'items'} {uiText('waiting')}</p>}
      {heldElsewhere && <p className="needs-hint">{uiText('This session is open in another host: answer it there, or take it over from the banner.')}</p>}
      {refusals.filter((r) => !escalations.some((e) => e.id === r.escalationId)).map((refusal) => drawRefusal(refusal, 'list'))}
      <ul className="needs-items">
        {escalations.map((wait) => {
          const refused = refusals.filter((r) => r.escalationId === wait.id);
          // A refusal held by the user's checkout brings the offer to clear it, so the card makes none of its own.
          const escalation = refused.some((r) => r.heldBy) ? { ...wait, heldBy: undefined } : wait;
          const busy = sending.get(escalation.id);
          const writing = draft?.escalationId === escalation.id ? draft.option : null;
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
                <button type="button" className="needs-open" aria-label={`Open ${taskLabel(escalation)}`} onClick={() => open(escalation)}>{uiText('Open')}</button>
              </div>
              {refused.map((refusal) => drawRefusal(refusal, 'card'))}
              {escalation.plan && <p className="needs-origin">{escalationOrigin(escalation)}</p>}
              <p className="needs-reason">
                <span className="needs-kind" data-tone={kindTone(escalation.kind)}>{KIND_WORDS[escalation.kind]}</span>
                {!escalation.question && line}
              </p>
              {escalation.question && <p className="needs-reason escalation-question" dir="auto">{line}</p>}
              {escalation.script && <pre className="approval-card-body" aria-label={uiText('What it runs')}>{escalation.script}</pre>}
              {escalation.heldBy && busy === undefined && (
                <StashAndMerge api={api} host={host} heldBy={escalation.heldBy} label={taskLabel(escalation)} />
              )}
              {busy !== undefined ? (
                <p className="needs-sending" role="status">{uiText('Sending: {busy}…', { busy: busy })}</p>
              ) : writing ? (
                <form
                  className="needs-form"
                  onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); cancel(); } }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (writing.note === 'required' && !note.trim()) return;
                    send(escalation, writing, note);
                  }}
                >
                  {writing.confirm && <p className="needs-confirm">{writing.confirm}</p>}
                  {writing.note && (
                    <label className="needs-note">
                      <span>{writing.note === 'required' ? uiText('Note (required)') : uiText('Note (optional)')}</span>
                      <textarea value={note} rows={2} autoFocus={!draft?.restored} onChange={(e) => setNote(e.target.value)} />
                    </label>
                  )}
                  <span className="needs-actions">
                    <button type="submit" className="needs-primary" autoFocus={!writing.note} disabled={readOnly || waits(writing) || (writing.note === 'required' && !note.trim())}>
                      {writing.confirm ? `Yes, ${writing.label}` : writing.label}
                    </button>
                    <button type="button" onClick={cancel}>{uiText('Cancel')}</button>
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
      </ul>
    </div>
  );
}

export function register(api: FrameApi): Unregister {
  const host = daemonHost(api.workspace);
  return all(
    api.registerSidebar({
      activity: 'sessions',
      id: 'needs-you',
      title: uiText('Needs you'),
      order: 0,
      collapsible: true,
      // No number with only the planner's to show: a 0 would fold the section over it, and over an answer being written.
      count: () => {
        const waits = host.getSnapshot().state.run.escalations ?? [];
        return onPerson(waits).length || (waits.length > 0 ? undefined : 0);
      },
      render: () => <NeedsYouList api={api} host={host} /> }),
    api.registerSlot({ slot: 'popover.needsYou', id: 'needs-you', render: () => <NeedsYouList api={api} host={host} /> }),
    startAttention(api, host),
  );
}
