import type { DecisionRecordEntry } from '../../models/Task';
import type { RecordChange } from '../decisionRecord';

/*
 * A decision record as a long planning session leaves it when nothing expires:
 * 100 synthetic entries of an invented project, most of them status and settled
 * questions, and the change a cleanup of it would make. No session's data.
 */

const AREAS = ['the importer', 'the search index', 'the billing export', 'the mobile sync', 'the audit log', 'the admin console', 'the webhook sender', 'the report builder', 'the login flow', 'the image cache'];

const STATUS = (area: string, n: number) => ({
  text: `Shipped the ${n}th round of work on ${area}: tasks #${n * 3} to #${n * 3 + 6} were added to the plan, five of them landed on the first attempt, one was retried after a timeout, and the release that carries them went out the same evening with its announcement posted. The follow-ups the reviewers named were filed as issues, two more tasks were queued behind them, and the notes of the round are in the report of task #${n * 3 + 6}.`,
  why: `The user wanted ${area} finished before the next round started, and the numbers since the release (downloads, stars, open issues) looked healthy enough to move on without another pass over it. Nothing in the reports asked for a change of direction, so the plan went on as it was.`,
});
const RULE = (area: string, side: string) => ({
  text: `Keep ${area} behind its own interface on the ${side} side: callers pass plain values in, get plain values back, and never reach its storage, so its schema can change without a release of anything else that reads from it. A caller that needs a field the interface lacks asks for it there, with a test, rather than reaching around it.`,
  why: `Two earlier changes to ${area} broke the ${side} because it read the tables directly, and each took a day to trace; the interface is the only place both sides are tested against.`,
});
const CONSTRAINTS = [
  'Never add a runtime dependency without asking me.', 'Do not touch the billing schema.', 'Every change goes through a pull request.', 'Keep the public API backwards compatible.',
  'No telemetry of any kind.', 'Support the two latest major versions.', 'Do not deploy on a Friday.', 'All copy is in plain English.',
];

/** The user's messages the constraints quote, oldest first. */
export const LONG_RECORD_WORDS: readonly string[] = [...CONSTRAINTS, 'The launch is over, so deploying on a Friday is fine again.'];

export function longDecisionRecord(): DecisionRecordEntry[] {
  const entry = (id: string, kind: DecisionRecordEntry['kind'], text: string, why?: string): DecisionRecordEntry => ({ id, kind, text, ...(why ? { why } : {}), at: 0, timestamp: '2026-11-01T00:00:00.000Z' });
  return [
    // D1 to D40: status, four rounds over ten areas.
    ...Array.from({ length: 40 }, (_, i) => { const { text, why } = STATUS(AREAS[i % 10], i + 1); return entry(`D${i + 1}`, 'decision', text, why); }),
    // D41 to D60: what constrains future choices, each said once per side.
    ...Array.from({ length: 20 }, (_, i) => { const { text, why } = RULE(AREAS[i % 10], i < 10 ? 'reading' : 'writing'); return entry(`D${41 + i}`, 'decision', text, why); }),
    ...CONSTRAINTS.map((text, i) => entry(`C${i + 1}`, 'constraint', text)),
    ...AREAS.map((area, i) => entry(`R${i + 1}`, 'rejected', `Rewriting ${area} from scratch in one release, with the old one removed on the same day`, `it leaves no way back, and ${area} has callers nobody has listed yet`)),
    ...Array.from({ length: 22 }, (_, i) => entry(`Q${i + 1}`, 'question', `Should ${AREAS[i % 10]} keep its ${i < 10 ? 'retry limit' : i < 20 ? 'nightly job' : 'old endpoint'} once the next round lands, or is it safe to drop it and tell the users who still depend on it in the release notes? The last report named three callers, and nobody has said which of them matter or by when they could move.`)),
  ];
}

/** What a cleanup turn sends for it: status and settled questions retired, each area's two rules merged. */
export const LONG_RECORD_CLEANUP: RecordChange = {
  retire: [
    ...Array.from({ length: 40 }, (_, i) => ({ id: `D${i + 1}`, reason: 'finished work: the round has shipped' })),
    ...Array.from({ length: 20 }, (_, i) => ({ id: `Q${i + 1}`, reason: 'answered: the round it asks about has landed' })),
    { id: 'C7', reason: 'they said "The launch is over, so deploying on a Friday is fine again."', cause: 'replaced' },
  ],
  entries: AREAS.map((area, i) => ({
    kind: 'decision',
    text: `Keep ${area} behind its own interface for readers and writers alike: plain values in and out, never its storage, so its schema can change alone.`,
    why: 'direct reads of its tables broke both sides before, and the interface is where both are tested',
    supersedes: [`D${41 + i}`, `D${51 + i}`],
  })),
};
