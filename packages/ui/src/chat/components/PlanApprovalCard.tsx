import { uiText } from '@ordewell/core/plan-utils';
import React from 'react';
import type { IsolationPreview } from '@ordewell/core';
import IsolationNotice from './IsolationNotice';
import PlanApprovalNote, { type HostRunSettings } from './PlanApprovalNote';
import { Button } from '../../design/Button';
import { useTouch } from '../touch';


interface PlanApprovalCardProps {
  tasks: readonly { assignedRunner?: string | null; subtasks?: readonly unknown[] }[];
  isolationPreview?: IsolationPreview | null;
  runSettings?: HostRunSettings | null;
  /** The run settings in words, as the plan's own bar says them. */
  settings?: React.ReactNode;
  onApprove(): void;
  onAskForChanges(): void;
  onEditSettings?(): void;
}

/**
 * The draft plan's answer, at the foot of the conversation where the person
 * is already reading (docs/desktop/design.md, W3): what running it commits to,
 * then the two answers. Running a plan is what approves it (ADR-0035), so the
 * answer is Run, the title bar's own action, and the view still has one
 * primary (checklist A2).
 */
export default function PlanApprovalCard({ tasks, isolationPreview, runSettings, settings, onApprove, onAskForChanges, onEditSettings }: PlanApprovalCardProps) {
  const touch = useTouch();
  const runners = new Set(tasks.map((task) => task.assignedRunner).filter(Boolean)).size;
  const size = [
    `${tasks.length} task${tasks.length === 1 ? '' : 's'}`,
    ...(runners > 0 ? [`${runners} runner${runners === 1 ? '' : 's'}`] : []),
  ].join(' · ');
  return (
    <section className="plan-approval-card" aria-label={uiText("Plan ready to run")}>
      <h3 className="plan-approval-title">{uiText("Plan ready to run")} <span className="plan-approval-size">· {size}</span></h3>
      {touch
        ? isolationPreview && (
          // Open where the run would not go as usual: uncommitted changes, or no copy of its own.
          <details className="plan-approval-where" open={isolationPreview.status !== 'ready'}>
            <summary>{uiText("Where it runs")}</summary>
            <IsolationNotice preview={isolationPreview} />
          </details>
        )
        : <IsolationNotice preview={isolationPreview} />}
      {settings && !touch && (
        <div className="plan-approval-settings">
          <span className="plan-approval-label">{uiText("Run")}</span>
          <span className="plan-approval-settings-words">{settings}</span>
          {onEditSettings && <Button variant="ghost" size="sm" onClick={onEditSettings}>{uiText("Edit")}</Button>}
        </div>
      )}
      {(!touch || runSettings?.run.autorun) && <PlanApprovalNote runSettings={runSettings} startsWith={uiText('Run plan')} />}
      <div className="plan-approval-actions">
        <Button onClick={onAskForChanges}>{uiText("Ask for changes")}</Button>
        <Button variant="primary" onClick={onApprove}>{uiText('Run plan')}</Button>
      </div>
    </section>
  );
}
