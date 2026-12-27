import { uiText } from '@ordewell/core/plan-utils';
import React, { useState } from 'react';
import { recordSuccessors, standingRecord } from '@ordewell/core/plan-utils';
import type { DecisionRecordEntry, DecisionRecordKind } from '@ordewell/core';

const SECTIONS: ReadonlyArray<[DecisionRecordKind, string]> = [
  ['decision', 'Decisions'],
  ['constraint', uiText('Constraints, in your words')],
  ['rejected', 'Rejected'],
  ['question', uiText('Open questions')],
];

/**
 * The planner's decision record (ADR-0067), read-only: what it decided and why,
 * your constraints in your words, what it rejected, and what is still open.
 * Collapsed, since the planner keeps it for itself first; what was superseded
 * or retired no longer stands, so it is listed only when asked for.
 */
export default function DecisionRecordPanel({ record }: { record?: readonly DecisionRecordEntry[] }) {
  const [all, setAll] = useState(false);
  if (!record || record.length === 0) return null;
  const standing = new Set(standingRecord(record).map((entry) => entry.id));
  const closed = record.length - standing.size;
  const supersededBy = recordSuccessors(record);
  const shown = all ? record : record.filter((entry) => standing.has(entry.id));
  return (
    <details className="decision-record">
      <summary className="decision-record-summary">
        {uiText("Decision record")} <span className="decision-record-count">{standing.size} {uiText("standing")}</span>
      </summary>
      <div className="decision-record-body">
        {SECTIONS.map(([kind, heading]) => {
          const entries = shown.filter((entry) => entry.kind === kind);
          if (entries.length === 0) return null;
          return (
            <section key={kind} className="decision-record-section" data-kind={kind}>
              <h4 className="decision-record-heading">{heading}</h4>
              <ul className="decision-record-list">
                {entries.map((entry) => (
                  <li key={entry.id} className={`decision-record-entry${standing.has(entry.id) ? '' : ' superseded'}`}>
                    <span className="decision-record-id">{entry.id}</span>{' '}
                    <span className="decision-record-text">{entry.kind === 'constraint' ? `“${entry.text}”` : entry.text}</span>
                    {supersededBy.has(entry.id) && <span className="decision-record-note"> {uiText("(superseded by")} {supersededBy.get(entry.id)})</span>}
                    {entry.retired && <span className="decision-record-note"> {uiText("(retired)")}</span>}
                    {entry.why && <span className="decision-record-why"> {uiText("Why:")} {entry.why}</span>}
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
        {closed > 0 && (
          <label className="decision-record-toggle">
            <input type="checkbox" checked={all} onChange={(event) => setAll(event.target.checked)} /> {uiText("Show")} {closed} {uiText("closed")}
          </label>
        )}
      </div>
    </details>
  );
}
