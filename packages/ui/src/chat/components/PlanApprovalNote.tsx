import React from 'react';
import type { GlobalRunSettings } from '@ordewell/core';
import { unaskedNotice } from '@ordewell/core/plan-utils';

/** The user's autonomy level and run settings (ADR-0030), as the host sends them. */
export interface HostRunSettings {
  autonomous: boolean;
  run: GlobalRunSettings;
}

/** Said where a plan is about to be handed over, since the next step then runs unasked. */
function AutorunWarning() {
  return (
    <div className="plan-approval-note warn" data-autorun="on">
      <p className="plan-approval-text">
        Autorun is on. A plan starts as soon as the planner submits it. Change it in{' '}
        <code className="command-token">/settings</code>.
      </p>
    </div>
  );
}

/** Said before a goal is typed: what then goes ahead without asking, both settings in one sentence. */
export function UnaskedWarning({ autorun, autonomous }: { autorun?: boolean; autonomous?: boolean }) {
  const said = unaskedNotice({ autorun, autonomous });
  if (said === null) return null;
  return (
    <div className="plan-approval-note warn" data-note="unasked">
      <p className="plan-approval-text">{said} Change in <code className="command-token">/settings</code>.</p>
    </div>
  );
}

/**
 * What a plan's card promises about starting it. Autorun is the user's
 * setting, not a constant, so the note says nothing until the host has sent it:
 * a promise made before then could be false.
 *
 * The two states are one row in two colours, not two different blocks: the
 * marker on the left is the warning colour only while autorun really does start
 * a plan unasked, and neutral otherwise.
 */
export default function PlanApprovalNote({ runSettings, startsWith }: {
  runSettings?: HostRunSettings | null;
  /** The button beside the note that starts the plan. */
  startsWith: string;
}) {
  if (!runSettings) return null;
  if (runSettings.run.autorun) return <AutorunWarning />;
  return (
    <div className="plan-approval-note" data-autorun="off">
      <p className="plan-approval-text">Nothing runs until {startsWith}.</p>
    </div>
  );
}
