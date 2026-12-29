import { useState } from 'react';
import { Button, depthHint, SubplannerLimit, SUBPLANNERS_HINT } from '@ordewell/ui/design';
import type { GlobalRunSettings } from '@ordewell/core';
import { DELEGATION_NETWORK_RISK, DEPTH_LIMIT, limitHint, limitLine, perTokenLine, SUBPLANNER_APPLIES, SUBPLANNER_CHILD, SUBPLANNER_PENDING_HINT, subplannerLimit, turnSubplannersOn } from '@ordewell/core/plan-utils';
import NumberField from './NumberField';

/**
 * Subplanners (ADR-0055 D19, ADR-0056 M9): one switch, a limit of 0 being off.
 * Turning off writes only that, so the daemon keeps the limit and the depth for
 * next time. Turning on asks first, at the limit it names, and nothing is saved
 * until Turn on.
 */
export function Subplanners({ run, perToken, pending, busy, onChange }: {
  run: GlobalRunSettings;
  /** The names of the runners switched on that may be billed per token (ADR-0055 D22). */
  perToken: readonly string[];
  /** Whether a change still waits for the user's next message to reach the open session's planner. */
  pending: boolean;
  busy: boolean;
  onChange(change: Partial<GlobalRunSettings>): Promise<void>;
}): JSX.Element {
  const [asking, setAsking] = useState(false);
  const on = run.delegationTokens > 0;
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
            else void onChange({ delegationTokens: 0 });
          }}
        />
        <span className="settings-toggle-label">Subplanners</span>
        <span className="settings-hint">{SUBPLANNERS_HINT}</span>
        <span className="settings-hint">{SUBPLANNER_APPLIES}</span>
        {perToken.length > 0 && <span className="settings-hint">{perTokenLine(perToken)}</span>}
        {pending && <span className="settings-hint" role="status">{SUBPLANNER_PENDING_HINT}</span>}
      </label>
      {asking && !on && (
        <TurnOn
          change={turnSubplannersOn(run)}
          onCancel={() => setAsking(false)}
          onTurnOn={(change) => { void onChange(change).finally(() => setAsking(false)); }}
        />
      )}
      {on && (
        <div className="settings-subplanners">
          <SubplannerLimit run={run} disabled={busy} onChange={(change) => { void onChange(change); }} />
          <NumberField
            label="Maximum depth"
            value={run.delegationDepth}
            min={1}
            max={DEPTH_LIMIT.hard}
            busy={busy}
            hint={(n) => depthHint(n, DEPTH_LIMIT.hard)}
            onCommit={(delegationDepth) => { void onChange({ delegationDepth }); }}
          />
        </div>
      )}
    </>
  );
}

/** The confirmation CONTEXT.md's Delegation entry asks for: what a subplanner may do unread, and the limit it starts with. */
function TurnOn({ change, onCancel, onTurnOn }: { change: Partial<GlobalRunSettings>; onCancel(): void; onTurnOn(change: Partial<GlobalRunSettings>): void }): JSX.Element {
  const limit = subplannerLimit({ delegationTokens: 0, delegationUnlimited: false, ...change });
  return (
    <div className="settings-confirm settings-asks-first" role="group" aria-label="Turn Subplanners on">
      <span className="settings-confirm-text">Turn Subplanners on?</span>
      <p className="settings-hint">{SUBPLANNER_CHILD} {DELEGATION_NETWORK_RISK}</p>
      <p className="settings-hint">{limitLine(limit)}. {limitHint(limit)}</p>
      <div className="settings-confirm-actions">
        <Button size="sm" variant="primary" onClick={() => onTurnOn(change)}>Turn on</Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}
