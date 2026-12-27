import { uiText } from '@ordewell/core/plan-utils';
import { useState } from 'react';
import { Button } from '@ordewell/ui/design';
import type { GlobalRunSettings } from '@ordewell/core';
import { MAX_SESSION_DELETION_DAYS, MIN_SESSION_DELETION_DAYS, SUGGESTED_SESSION_DELETION_DAYS } from '@ordewell/core/plan-utils';
import NumberField from './NumberField';

/**
 * Deleting unused sessions (ADR-0030), off until the user says so: a session
 * goes for good, so turning it on asks first and nothing is saved until Turn on.
 */
export function SessionDeletion({ days, busy, onChange }: {
  /** The days in force; 0 is off. */
  days: number;
  busy: boolean;
  onChange(change: Partial<GlobalRunSettings>): Promise<void>;
}): JSX.Element {
  const [asking, setAsking] = useState(false);
  const on = days > 0;
  return (
    <>
      <label className="settings-toggle">
        <input
          type="checkbox"
          checked={on || asking}
          disabled={busy}
          onChange={(event) => {
            if (event.target.checked) setAsking(true);
            else if (asking) setAsking(false);
            else void onChange({ sessionDeletionDays: 0 });
          }}
        />
        <span>{uiText('Delete unused sessions')}</span>
        <span className="settings-hint">{uiText('Deletes the whole session: its conversation, reports and saved patches go too. This cannot be undone. Pinned sessions are never deleted.')}</span>
      </label>
      {asking && !on && (
        <div className="settings-confirm settings-asks-first" role="group" aria-label={uiText('Turn on deleting unused sessions')}>
          <span className="settings-confirm-text">{uiText('Delete sessions unused for {days} days?', { days: SUGGESTED_SESSION_DELETION_DAYS })}</span>
          <p className="settings-hint">
            {uiText('Their conversation, reports and saved patches are deleted too, and this cannot be undone. Pinned sessions are never deleted.')}
            {' '}{uiText('The days count from today at the earliest, so nothing is deleted for the first {days} days.', { days: SUGGESTED_SESSION_DELETION_DAYS })}
          </p>
          <div className="settings-confirm-actions">
            <Button size="sm" variant="primary" disabled={busy} onClick={() => { void onChange({ sessionDeletionDays: SUGGESTED_SESSION_DELETION_DAYS }).finally(() => setAsking(false)); }}>{uiText('Turn on')}</Button>
            <Button size="sm" variant="ghost" onClick={() => setAsking(false)}>{uiText('Cancel')}</Button>
          </div>
        </div>
      )}
      {on && (
        <NumberField
          label={uiText("Delete after")}
          value={days}
          min={MIN_SESSION_DELETION_DAYS}
          max={MAX_SESSION_DELETION_DAYS}
          emptyKeeps
          busy={busy}
          hint={(n) => uiText('Sessions are deleted after {days} days without use. A new number starts the days again, from today.', { days: n })}
          onCommit={(sessionDeletionDays) => { void onChange({ sessionDeletionDays }); }}
        />
      )}
    </>
  );
}
