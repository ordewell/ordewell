import type { GlobalRunSettings } from '@ordewell/core';
import { DEPTH_LIMIT, perTokenLine, SUBPLANNER_APPLIES, SUBPLANNER_PENDING_HINT, turnSubplannersOn } from '@ordewell/core/plan-utils';
import type { HostState } from '../chat/hostState';
import { depthHint, SUBPLANNERS_HINT } from '../design/runSettings';
import { SubplannerLimit } from '../design/SubplannerLimit';
import { StepField, SwitchField } from './fields';
import type { PhoneSessionHost } from './phoneSessionHost';
import { useSaving } from './useSession';

/** Subplanners in Desktop's words and rules (ADR-0055 D19): one switch, a limit of 0 being off. */
export function Subplanners({ host, settings, perToken, off }: {
  host: PhoneSessionHost;
  settings: NonNullable<HostState['runSettings']>;
  /** The names of the runners switched on that may be billed per token. */
  perToken: readonly string[];
  off: boolean;
}): JSX.Element {
  const [saving, save] = useSaving(host);
  const { run, delegationPending } = settings;
  const on = run.delegationTokens > 0;
  const disabled = off || saving;
  // The computer's question comes before a change that turns them on (WebviewHandler), and says what that accepts.
  const change = (next: Partial<GlobalRunSettings>): void => save(() => host.handle({ type: 'changeSettings', change: { run: next } }));
  return (
    <section className="phone-subplanners" aria-label="Subplanners" aria-busy={saving}>
      <SwitchField
        label="Subplanners" checked={on} disabled={disabled} hint={`${SUBPLANNERS_HINT} ${SUBPLANNER_APPLIES}`}
        onChange={(checked) => change(checked ? turnSubplannersOn(run) : { delegationTokens: 0 })}
      />
      {perToken.length > 0 && <p className="phone-hint">{perTokenLine(perToken)}</p>}
      {delegationPending && <p className="phone-hint" role="status">{SUBPLANNER_PENDING_HINT}</p>}
      {on && (
        <>
          <div className="phone-field"><SubplannerLimit run={run} disabled={disabled} onChange={change} /></div>
          <StepField
            label="Maximum depth" value={run.delegationDepth} min={1} max={DEPTH_LIMIT.hard} disabled={disabled}
            hint={depthHint(run.delegationDepth, DEPTH_LIMIT.hard)} onChange={(delegationDepth) => change({ delegationDepth })}
          />
        </>
      )}
    </section>
  );
}
