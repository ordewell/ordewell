import { useCallback, useEffect, useRef, useState } from 'react';
import type { GlobalRunSettings } from '@ordewell/core';
import { CHANGE_LIMIT, SUBPLANNER_NOTE_KEEP, SUBPLANNER_NOTE_OFF, SUBPLANNER_NOTE_TITLE, subplannerLimit, subplannerNoteText, type BilledRunner } from '@ordewell/core/plan-utils';
import { Button } from './Button';
import { SubplannerLimit } from './SubplannerLimit';

/**
 * The note to who may pay per token that subplanners are on (ADR-0055 D22), on
 * every React surface. It takes no focus and nothing waits for it: unanswered,
 * subplanners work as set.
 */
export function SubplannerNote({ runners, run, disabled, onChange, onClose }: {
  /** The runners it is about, as they are now. */
  runners: readonly BilledRunner[];
  run: GlobalRunSettings;
  disabled?: boolean;
  onChange(change: Partial<GlobalRunSettings>): void;
  onClose(): void;
}): JSX.Element {
  const [limit, setLimit] = useState(false);
  return (
    <section className="ow-subplanner-note" role="status" aria-label={SUBPLANNER_NOTE_TITLE}>
      <p className="ow-subplanner-note-title">{SUBPLANNER_NOTE_TITLE}</p>
      <p className="ow-subplanner-note-text">{subplannerNoteText(runners.map((r) => r.name), subplannerLimit(run))}</p>
      {limit && <SubplannerLimit run={run} disabled={disabled} onChange={onChange} />}
      <div className="ow-subplanner-note-actions">
        <Button size="sm" onClick={onClose}>{SUBPLANNER_NOTE_KEEP}</Button>
        <Button size="sm" disabled={disabled} onClick={() => { onChange({ delegationTokens: 0 }); onClose(); }}>{SUBPLANNER_NOTE_OFF}</Button>
        {!limit && <Button size="sm" variant="ghost" onClick={() => setLimit(true)}>{`${CHANGE_LIMIT} limit`}</Button>}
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

export interface SubplannerNoteState {
  /** The runners to show it for; none where there is nothing to show. */
  shown: readonly BilledRunner[];
  /** The runner whose switch it belongs beside; absent where a session was opened. */
  beside?: string;
  /** The person switched this runner on, here and now. */
  picked(runner: string): void;
  close(): void;
}

/**
 * When a surface shows the note: as the person switches on a runner it is
 * about, or, on a surface that draws a session, as one is opened. Never later
 * in a run: whoever started it may have left. `claim` asks this computer's
 * record, so no surface shows it twice.
 */
export function useSubplannerNote({ about, claim, session, running = false }: {
  /** The runners it would be about (`subplannerNoteAbout`); null until the settings and the runners are known. */
  about: readonly BilledRunner[] | null;
  claim(runners: string[]): Promise<boolean>;
  /** What stands for the session on screen, on the surface that draws it. */
  session?: string | number;
  running?: boolean;
}): SubplannerNoteState {
  const visible = useVisible();
  const [note, setNote] = useState<{ ids: readonly string[]; beside?: string } | null>(null);
  const [pick, setPick] = useState<string>();
  /** The session judged as it opened: from then on a run in it keeps the note away. */
  const judged = useRef<string | number>();
  const asked = useRef(new Set<string>());
  const claimed = useRef(claim);
  claimed.current = claim;
  const ids = about?.map((r) => r.id).join('\n');

  useEffect(() => {
    if (ids === undefined || !visible) return;
    const opens = session !== undefined && (judged.current !== session || !running);
    if (session !== undefined) judged.current = session;
    const billed = ids === '' ? [] : ids.split('\n');
    const beside = pick !== undefined && billed.includes(pick) ? pick : undefined;
    if (!(opens || beside) || billed.every((id) => asked.current.has(id))) return;
    for (const id of billed) asked.current.add(id);
    void claimed.current(billed).then((show) => { if (show) setNote({ ids: billed, ...(beside ? { beside } : {}) }); }, () => undefined);
  }, [ids, visible, session, running, pick]);

  const close = useCallback(() => setNote(null), []);
  const shown = note === null || about === null ? [] : about.filter((r) => note.ids.includes(r.id));
  return { shown, ...(note?.beside === undefined ? {} : { beside: note.beside }), picked: setPick, close };
}
