import React, { useMemo, type ReactNode } from 'react';
import { contextMeterText, contextMeterTitle, hasAccountLimits, modelCostTitle, plannerCostText, subagentCostTitle, tasksTotalText } from '@ordewell/core/plan-utils';
import type { AccountLimitSnapshot, UsageBlock } from '@ordewell/core';
import { useTouch } from '../touch';
import AccountLimitRows from './AccountLimitRows';
import TouchUsage from './TouchUsage';

/*
 * The planner's usage line (#53): the main model's context and its cost,
 * pinned below the conversation. "Planner" is this footer's
 * own word — a task's footer draws the same meter without it — so it is added
 * here rather than to core's meter. Core words both, so the
 * surfaces agree; token counts stay in the ledger and are not drawn. The hovers
 * are the second question: exact counts, and which model cost what.
 *
 * It is also where the escalation inbox's control sits (ADR-0053), pinned to
 * the right end: the line is the one strip already between the conversation and
 * the composer, so a list of waits costs the panel no height. The measures
 * shrink and ellipsise before the control does, and with nothing else to show
 * the line is the control alone.
 */

export default function UsageLine({ block, limits, tasks, inbox }: {
  block?: UsageBlock;
  limits: readonly AccountLimitSnapshot[];
  /** The plan's, whose total cost is said here where the plan itself has no room for it. */
  tasks?: Parameters<typeof tasksTotalText>[0];
  inbox?: ReactNode;
}) {
  const touch = useTouch();
  const total = useMemo(() => (touch && tasks ? tasksTotalText(tasks) : null), [touch, tasks]);
  const meter = contextMeterText(block?.contextFill);
  const cost = block && plannerCostText(block.totals);
  const agents = Object.entries(block?.bySubagent ?? {});
  const shownLimits = limits.filter(hasAccountLimits);
  if (!meter && !cost && agents.length === 0 && shownLimits.length === 0 && !total && !inbox) return null;

  if (touch) {
    return <TouchUsage context={block?.contextFill} limits={shownLimits} cost={cost} details={[
      { heading: 'Planner', text: meter, more: block?.contextFill && contextMeterTitle(block.contextFill) },
      { heading: 'Planner cost', text: cost, more: block?.byModel && modelCostTitle(block.byModel) },
      { heading: 'Cost', text: total },
      { heading: 'Subagents', more: agents.length > 0 ? subagentCostTitle(block?.bySubagent ?? {}) : undefined },
    ]} />;
  }

  // Context, live limits, then cost, as the TUI draws them. The limits are not
  // a live region, so each measure either side of them is its own.
  return (
    <div className="usage-line">
      {meter && block?.contextFill && (
        <span className="usage-line-measures" role="status">
          <span className="usage-line-context" title={contextMeterTitle(block.contextFill)}>Planner {meter}</span>
        </span>
      )}
      {meter && shownLimits.length > 0 && ' · '}
      <AccountLimitRows limits={shownLimits} />
      {(meter || shownLimits.length > 0) && cost && ' · '}
      {cost && (
        <span className="usage-line-measures" role="status">
          <span className="usage-line-cost" title={block?.byModel && modelCostTitle(block.byModel)}>{cost}</span>
        </span>
      )}
      {(meter || cost || shownLimits.length > 0) && agents.length > 0 && ' · '}
      {agents.length > 0 && (
        <span className="usage-line-subagents" title={subagentCostTitle(block?.bySubagent ?? {})}>
          {agents.length} subagent{agents.length === 1 ? '' : 's'}
        </span>
      )}
      {inbox}
    </div>
  );
}
