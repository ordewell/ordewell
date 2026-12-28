import type { LastGoal } from '@ordewell/core';
import { lastGoalFacts, lastGoalState } from '@ordewell/core/plan-utils';
import { StatusIndicator } from '../../design/status';

/** The folder's last session on the empty screen: its goal and where it stands, as one button that opens it. */
export default function LastGoalRow({ last, onOpen }: { last: LastGoal; onOpen: (sessionId: string) => void }) {
  const goal = last.goal || 'untitled';
  const { status, label } = lastGoalState(last);
  return (
    <button type="button" className="empty-state-last" title={`${goal}\n${lastGoalFacts(last)}`} onClick={() => onOpen(last.sessionId)}>
      <span className="empty-state-last-lead">Last:</span>{' '}
      <span className="empty-state-last-goal">{goal}</span>{' '}
      <StatusIndicator status={status} size={14} label={label} showLabel />
    </button>
  );
}
