import { recordSuccessors, standingRecord, type DecisionRecordEntry, type DecisionRecordKind } from '@ordewell/core';

export const RECORD_EMPTY = 'Nothing recorded yet. The planner notes decisions, your constraints, what it rejected and what is still open as the conversation goes.';

const RECORD_SECTIONS: ReadonlyArray<[DecisionRecordKind, string]> = [
  ['decision', 'Decisions'],
  ['constraint', 'Constraints, in your words'],
  ['rejected', 'Rejected'],
  ['question', 'Open questions'],
];

export interface RecordViewEntry {
  id: string;
  /** A constraint is the user's words, so it is shown quoted. */
  text: string;
  why?: string;
  supersededBy?: string;
  /** Closed with nothing in its place. */
  retired?: true;
}

export interface RecordView {
  standing: number;
  hidden: number;
  sections: Array<{ heading: string; entries: RecordViewEntry[] }>;
}

/**
 * The decision record grouped by kind, for the TUI's sheet and `ordewell
 * decisions` alike, so the two cannot disagree about what stands. What was
 * superseded or retired is left out unless `all`: it no longer stands, and the
 * planner is not shown it either. Wrapping and styling stay with each surface.
 */
export function recordView(record: readonly DecisionRecordEntry[], all: boolean): RecordView {
  const standing = new Set(standingRecord(record).map((entry) => entry.id));
  const shown = all ? record : record.filter((entry) => standing.has(entry.id));
  const supersededBy = recordSuccessors(record);
  const sections = RECORD_SECTIONS.flatMap(([kind, heading]) => {
    const entries = shown.filter((entry) => entry.kind === kind).map((entry): RecordViewEntry => ({
      id: entry.id,
      text: entry.kind === 'constraint' ? `"${entry.text}"` : entry.text,
      ...(entry.why ? { why: entry.why } : {}),
      ...(supersededBy.has(entry.id) ? { supersededBy: supersededBy.get(entry.id) } : {}),
      ...(entry.retired ? { retired: true } : {}),
    }));
    return entries.length > 0 ? [{ heading, entries }] : [];
  });
  return { standing: standing.size, hidden: record.length - standing.size, sections };
}

/** What an entry that no longer stands is marked with; empty for one that does. */
export function closedTag({ supersededBy, retired }: RecordViewEntry): string {
  if (retired) return ' (retired)';
  return supersededBy ? ` (superseded by ${supersededBy})` : '';
}
