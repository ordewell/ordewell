import { useEffect, useId, useRef, useState } from 'react';
import type { GlobalRunSettings } from '@ordewell/core';
import { CHANGE_LIMIT, LIMIT_LABEL, LIMIT_UNIT, limitField, limitHint, limitLine, limitWarning, NO_LIMIT, readLimit, subplannerLimit } from '@ordewell/core/plan-utils';
import { Button } from './Button';

/**
 * The limit of each subplanner while Subplanners is on (ADR-0056 M5), the same
 * row on every React surface: what it is, Change and No limit, and one line on
 * what that means. A number is typed only after Change and sent only by Save or
 * Enter, so no box can send one by being left.
 */
export function SubplannerLimit({ run, disabled, onChange }: { run: GlobalRunSettings; disabled?: boolean; onChange(change: Partial<GlobalRunSettings>): void }): JSX.Element {
  const [typed, setTyped] = useState<string | null>(null);
  const change = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const id = useId();
  const editing = typed !== null;
  // Whoever closes the box by keyboard goes on from the button that opened it.
  useEffect(() => {
    if (!editing && wasOpen.current) change.current?.focus();
    wasOpen.current = editing;
  }, [editing]);
  const limit = subplannerLimit(run);

  if (typed === null) {
    return (
      <div className="ow-limit" role="group" aria-label={LIMIT_LABEL}>
        <span className="ow-limit-line">{limitLine(limit)}</span>
        <span className="ow-limit-actions">
          {/* With no limit this is still a number: the last one chosen, or the one offered first. */}
          <Button ref={change} size="sm" disabled={disabled} onClick={() => setTyped(limitField(run.delegationTokens))}>{CHANGE_LIMIT}</Button>
          {/* Absent from a daemon older than the choice, which would save nothing of it. */}
          {limit !== null && run.delegationUnlimited !== undefined && <Button size="sm" disabled={disabled} onClick={() => onChange({ delegationUnlimited: true })}>{NO_LIMIT}</Button>}
        </span>
        <p className="ow-limit-hint">{limitHint(limit)}</p>
      </div>
    );
  }

  const read = readLimit(typed);
  const save = (): void => {
    if (read.tokens === null || disabled) return;
    if (read.tokens !== limit) onChange({ delegationTokens: read.tokens });
    setTyped(null);
  };
  const said = typed.trim() === '' ? null : read.error ?? limitWarning(read.tokens);
  return (
    <div className="ow-limit" role="group" aria-label={LIMIT_LABEL}>
      <label className="ow-limit-line" htmlFor={id}>{LIMIT_LABEL}</label>
      <span className="ow-limit-number">
        <input
          id={id} type="text" inputMode="decimal" autoComplete="off" spellCheck={false} autoFocus
          value={typed} aria-invalid={typed.trim() !== '' && read.error !== null} aria-describedby={`${id}-said`}
          onFocus={(event) => event.target.select()}
          onChange={(event) => setTyped(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') save();
            else if (event.key === 'Escape') { event.stopPropagation(); setTyped(null); }
          }}
        />
        <span aria-hidden="true">{LIMIT_UNIT}</span>
      </span>
      <span className="ow-limit-actions">
        <Button size="sm" variant="primary" disabled={disabled || read.tokens === null} onClick={save}>Save</Button>
        <Button size="sm" variant="ghost" onClick={() => setTyped(null)}>Cancel</Button>
      </span>
      {/* Read out when it can be: it changes with each key, and an alert would cut the typing off. */}
      <p className={`ow-limit-hint${read.error !== null ? ' ow-limit-error' : ''}`} id={`${id}-said`} aria-live="polite">{said}</p>
    </div>
  );
}
