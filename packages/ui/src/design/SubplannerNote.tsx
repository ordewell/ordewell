import { useCallback, useEffect, useRef, useState } from 'react';
import type { GlobalRunSettings } from '@ordewell/core';
import { CHANGE_LIMIT, SUBPLANNER_NOTE_KEEP, SUBPLANNER_NOTE_OFF, SUBPLANNER_NOTE_TITLE, SUBPLANNER_OFF_TEXT, SUBPLANNER_OFF_TITLE, subplannerLimit, subplannerNoteText, type BilledRunner } from '@ordewell/core/plan-utils';
import { Button } from './Button';
import { SubplannerLimit } from './SubplannerLimit';

/**
 * The note to who may pay per token that subplanners are on (ADR-0055 D22), on
 * every React surface. It takes no focus and nothing waits for it: unanswered,
 * subplanners work as set. Turned off here, it says what that does once the
 * change is saved; until then, or where it is refused, they are on.
 */
export function SubplannerNote({ note, run, disabled, onChange }: {
  note: SubplannerNoteState;
  run: GlobalRunSettings;
  disabled?: boolean;
  onChange(change: Partial<GlobalRunSettings>): void;
}): JSX.Element {
  const [limit, setLimit] = useState(false);
  const off = note.turnedOff && run.delegationTokens === 0;
  const title = off ? SUBPLANNER_OFF_TITLE : SUBPLANNER_NOTE_TITLE;
  return (
    <section className="ow-subplanner-note" role="status" aria-label={title}>
      <p className="ow-subplanner-note-title">{title}</p>
      <p className="ow-subplanner-note-text">{off ? SUBPLANNER_OFF_TEXT : subplannerNoteText(note.runners.map((r) => r.name), subplannerLimit(run))}</p>
      {limit && !off && <SubplannerLimit run={run} disabled={disabled} onChange={onChange} />}
      <div className="ow-subplanner-note-actions">
        <Button size="sm" onClick={note.close}>{SUBPLANNER_NOTE_KEEP}</Button>
        {!off && <Button size="sm" disabled={disabled} onClick={() => { note.turnOff(); onChange({ delegationTokens: 0 }); }}>{SUBPLANNER_NOTE_OFF}</Button>}
        {!off && !limit && <Button size="sm" variant="ghost" onClick={() => setLimit(true)}>{`${CHANGE_LIMIT} limit`}</Button>}
      </div>
    </section>
  );
}

/** Whether somebody can see this page: a hidden window has shown nobody anything. */
function useVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => {
    const read = (): void => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', read);
    return () => document.removeEventListener('visibilitychange', read);
  }, []);
  return visible;
}

/** Whether `place` is on screen: a chat kept drawn behind another tab is not. */
function useOnScreen(place: HTMLElement | null): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!place) return;
    if (typeof IntersectionObserver === 'undefined') { setShown(true); return; }
    const observer = new IntersectionObserver((entries) => setShown(entries.at(-1)?.isIntersecting === true));
    observer.observe(place);
    return () => observer.disconnect();
  }, [place]);
  return shown;
}

/** A session's plan and its run reach the page one after the other: opened, it is left this long to say that a run is under way. */
const SETTLES_MS = 1_000;

export interface SubplannerNoteState {
  /** Whether there is a note to draw. */
  open: boolean;
  /** The runners it is about, as they are now. */
  runners: readonly BilledRunner[];
  /** The person turned subplanners off in it. */
  turnedOff: boolean;
  /** The runner whose switch it belongs beside; absent where a session was opened. */
  beside?: string;
  /** Goes on the element that holds the note of an opened session, there before it. */
  place(element: HTMLElement | null): void;
  /** The person switched this runner on, here and now. */
  picked(runner: string): void;
  turnOff(): void;
  close(): void;
}

/**
 * When a surface shows the note: as the person switches on a runner it is
 * about, or, on a surface that draws a session, as one is opened. Never by
 * itself in a run: whoever started it may have left. `claim` asks this
 * computer's record, so no surface shows it twice.
 */
export function useSubplannerNote({ about, claim, session, running = false }: {
  /** The runners it would be about (`subplannerNoteAbout`); null until the settings and the runners are known. */
  about: readonly BilledRunner[] | null;
  claim(runners: string[]): Promise<boolean>;
  /** What stands for the session on screen, on the surface that draws it. */
  session?: string | number;
  /** A run is under way, or nobody knows yet. */
  running?: boolean;
}): SubplannerNoteState {
  const [place, setPlace] = useState<HTMLElement | null>(null);
  const placed = useOnScreen(place);
  const visible = useVisible() && (session === undefined || placed);
  const [note, setNote] = useState<{ runners: readonly BilledRunner[]; beside?: string; turnedOff?: true } | null>(null);
  const [pick, setPick] = useState<string>();
  const asked = useRef(new Set<string>());
  const latest = useRef({ about, claim });
  latest.current = { about, claim };
  const ids = about?.map((r) => r.id).join('\n');

  useEffect(() => {
    if (ids === undefined || !visible) return;
    const billed = ids === '' ? [] : ids.split('\n');
    const beside = pick !== undefined && billed.includes(pick) ? pick : undefined;
    const opens = session !== undefined && !running;
    if (!(opens || beside) || billed.every((id) => asked.current.has(id))) return;
    const ask = (): void => {
      for (const id of billed) asked.current.add(id);
      const runners = latest.current.about ?? [];
      void latest.current.claim(billed).then((show) => { if (show) setNote({ runners, ...(beside ? { beside } : {}) }); }, () => undefined);
    };
    if (beside) { ask(); return; }
    const settled = setTimeout(ask, SETTLES_MS);
    return () => clearTimeout(settled);
  }, [ids, visible, session, running, pick]);

  const close = useCallback(() => setNote(null), []);
  const turnOff = useCallback(() => setNote((held) => held && { ...held, turnedOff: true }), []);
  // While the runners are read again it stands as it was.
  const runners = note === null ? [] : about === null ? note.runners : about.filter((r) => note.runners.some((n) => n.id === r.id));
  const turnedOff = note?.turnedOff === true;
  return { open: runners.length > 0 || turnedOff, runners, turnedOff, ...(note?.beside === undefined ? {} : { beside: note.beside }), place: setPlace, picked: setPick, turnOff, close };
}
