import { uiText } from '@ordewell/core/plan-utils';
import React from 'react';
import type { HandoffDigest, StoredHandoff } from '@ordewell/core';
import { changeText, handoffFindingsText, handoffReferenceText, heldWords, onOneLine, savedPatchViews, severityLabel, subtreeView, worstSeverity } from '@ordewell/core/plan-utils';
import type { SubtreeItemView } from '@ordewell/core/plan-utils';
import { useOpenPatch } from '../openPatch';
import { useDelegationOffered } from '../delegationOffered';
import ReportBody from './ReportBody';

/** An author's words under this panel's own lines: `pre-wrap` honours every break, so each line is indented as core and the TUI indent it, and none passes for Ordewell's (ADR-0057 R3). */
const held = (text: string): string => heldWords(text).join('\n');

function SubtreeItems({ title, items }: { title: string; items: SubtreeItemView[] }) {
  if (items.length === 0) return null;
  return (
    <div className="task-handoff-subtree-items">
      <div className="task-handoff-heading">{title}</div>
      {items.map((item, i) => (
        <div key={i} className="task-handoff-finding">
          <div className="task-handoff-finding-heading">{item.heading}</div>
          {item.detail && <div className="task-handoff-detail">{held(item.detail)}</div>}
          {item.reference && <div className="task-handoff-evidence">{item.reference}</div>}
        </div>
      ))}
    </div>
  );
}

/** The same handoff in expanded task details and an attempt log (ADR-0047); only the log carries the report. */
export default function TaskHandoff({ handoff, taskName, onReadFull }: {
  handoff: HandoffDigest | StoredHandoff;
  taskName?: (id: string) => string | undefined;
  onReadFull?: () => void;
}) {
  const severity = worstSeverity(handoff.findings);
  const change = changeText(handoff);
  const report = 'report' in handoff ? handoff.report : undefined;
  const more = handoff.findingCount - handoff.findings.length;
  // A patch gets its own block below (ADR-0050); the artifacts list keeps the
  // author's references, which stay one line each.
  const artifacts = handoff.artifacts?.filter((a) => a.kind !== 'patch') ?? [];
  const patches = savedPatchViews(handoff);
  const openPatch = useOpenPatch();
  const delegationOffered = useDelegationOffered();
  return (
    <section className="task-handoff" aria-label="Handoff">
      {/* Ordewell's count from git first: the words below are the runner's own account. */}
      <div className="task-handoff-heading">{uiText('Handoff ·')} {change ? `${change} · ` : ''}{handoffFindingsText(handoff.findingCount)}{severity ? ` · ${severityLabel(severity)}` : ''}</div>
      {handoff.commit && (
        <div className="task-handoff-commit">
          <div className="task-handoff-commit-subject">{uiText('Commit: {onOneLine}', { onOneLine: onOneLine(handoff.commit.subject) })}</div>
          {handoff.commit.body && <div className="task-handoff-commit-body">{held(handoff.commit.body)}</div>}
        </div>
      )}
      {handoff.summary && <div className="task-handoff-summary">{held(handoff.summary)}</div>}
      {handoff.findings.map((finding) => (
        <div key={finding.id} className="task-handoff-finding" data-severity={finding.severity}>
          <div className="task-handoff-finding-heading">{finding.id} · {severityLabel(finding.severity)} · {onOneLine(finding.title)}</div>
          {finding.detail && <div className="task-handoff-detail">{held(finding.detail)}</div>}
          {finding.evidence?.length ? (
            <div className="task-handoff-evidence">{uiText("Evidence:")} {finding.evidence.map((ref) => handoffReferenceText(ref, taskName)).join('; ')}</div>
          ) : null}
        </div>
      ))}
      {handoff.subtree && delegationOffered && (() => {
        const view = subtreeView(handoff.subtree);
        return (
          <div className="task-handoff-subtree">
            <div className="task-handoff-heading">{uiText("Subtree")}</div>
            <div className="task-handoff-summary">{view.summary}</div>
            {view.elsewhere && <div className="task-handoff-patch-flag">{view.elsewhere}</div>}
            {view.outsideScope && <div className="task-handoff-patch-flag">{view.outsideScope}</div>}
            <SubtreeItems title={uiText("Open, for you to decide")} items={view.open} />
            <SubtreeItems title={uiText("Passed up by its subplanner")} items={view.promoted} />
          </div>
        );
      })()}
      {more > 0 && <div className="task-handoff-more">+{more} {uiText("more finding")}{more === 1 ? '' : 's'}{uiText(", in the attempt's log")}</div>}
      {artifacts.length ? (
        <div className="task-handoff-artifacts">
          <div className="task-handoff-heading">{uiText("Artifacts")}</div>
          {artifacts.map((ref, i) => <div key={i}>{handoffReferenceText(ref, taskName)}</div>)}
        </div>
      ) : null}
      {patches.map((patch) => (
        <div key={patch.path} className="task-handoff-patch">
          <div className="task-handoff-heading">{uiText('Patch · {changes}', { changes: patch.changes })}</div>
          <div className="task-handoff-patch-saved">{patch.saved}</div>
          <div className="task-handoff-patch-base">{patch.base}</div>
          {patch.flags.map((flag) => <div key={flag} className="task-handoff-patch-flag">{flag}</div>)}
          {openPatch && <button type="button" className="task-log-open-btn" onClick={() => openPatch(patch.path)}>{uiText("Open patch")}</button>}
        </div>
      ))}
      {report && (
        <div className="chat-report">
          <div className="chat-report-head">{uiText("Report")}</div>
          <ReportBody lines={heldWords(report.replace(/\n+$/, ''))} className="chat-report-body task-handoff-report" />
        </div>
      )}
      {onReadFull && <button type="button" className="task-log-open-btn" onClick={onReadFull}>{uiText("Read full handoff")}</button>}
    </section>
  );
}
