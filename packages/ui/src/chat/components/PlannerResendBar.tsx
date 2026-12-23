import React from 'react';
import type { PlannerResendState } from '@ordewell/core';
import { limitWords, resumeTime } from '@ordewell/core/plan-utils';
import { useRunnerName } from '../../design/runners';

/**
 * A planner turn that ended on the planner's usage limit is sent again at the
 * reset, with whatever was sent meanwhile. Drawn above the composer while it
 * waits, with the way to keep it for the next message instead.
 */
export default function PlannerResendBar({ resend, onCancel }: { resend?: PlannerResendState; onCancel: () => void }) {
  const nameOf = useRunnerName();
  if (!resend?.at) return null;
  const limit = resend.model
    ? limitWords({ limitedModel: resend.model })
    : `${resend.runner ? `${nameOf(resend.runner)}'s` : 'the planner\'s'} usage limit`;
  return (
    <div className="planner-resend" role="status">
      <span className="planner-resend-text">Resending at {resumeTime(new Date(resend.at))}, once {limit} resets</span>
      <button type="button" className="task-log-open-btn" onClick={onCancel}
        title="Keep it from going on its own: it goes with your next message">
        Don't resend
      </button>
    </div>
  );
}
