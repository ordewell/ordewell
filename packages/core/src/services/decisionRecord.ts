import type { DecisionRecordEntry, DecisionRecordKind } from '../models/Task';
import { estimateTokens } from '../utils/tokenEstimate';

/**
 * The planner's decision record (ADR-0067): what it decided and why, the
 * user's constraints in their own words, the options it rejected, and what is
 * still open. It is the part of a long conversation a checkpoint must not
 * paraphrase, so it is kept as entries the planner writes as it goes rather
 * than recovered from a summary afterwards.
 */

/** Past this many live entries the planner closes one rather than adds: the whole record rides every fresh context. */
export const RECORD_LIMIT = 150;

/**
 * About how large the record may grow before it is worth tidying, as it is
 * told. Soft: passing it refuses nothing, and the next checkpoint's cleanup
 * aims under it.
 */
export const RECORD_BUDGET_TOKENS = 4_000;

export interface DecisionRecordInput {
  kind: DecisionRecordKind;
  text: string;
  why?: string;
  /** The entries this one replaces: several merge into it. */
  supersedes?: string | readonly string[];
}

/** An entry closed with nothing in its place. */
export interface DecisionRetirement {
  id: string;
  reason: string;
  /** Why a constraint may go: the user's later words replace it, or the work it governed ended. */
  cause?: 'replaced' | 'ended';
}

export interface RecordChange {
  entries?: readonly DecisionRecordInput[];
  retire?: readonly DecisionRetirement[];
}

/** One of the user's messages. */
export interface UserWords {
  /** Where its turn starts in the transcript, as an entry recorded in that turn carries it. */
  at: number;
  text: string;
  /** When it was sent. */
  timestamp: string;
}

export interface RecordContext {
  /** The transcript index of the recording turn's user message. */
  at: number;
  timestamp: string;
  /** Every user message so far, oldest first, the open turn's included: a constraint must quote one. */
  userWords: readonly UserWords[];
  /** Applied to what is kept, after the constraint check has read the raw words (ADR-0061 P1). */
  redact: (text: string) => string;
  /** A checkpoint's cleanup, which only retires and merges. */
  cleanup?: boolean;
}

export type RecordResult =
  | { ok: true; record: DecisionRecordEntry[]; added: DecisionRecordEntry[]; retired: string[] }
  | { ok: false; errors: string[] };

const LETTER: Record<DecisionRecordKind, string> = { decision: 'D', constraint: 'C', rejected: 'R', question: 'Q' };
const NEEDS_WHY: Partial<Record<DecisionRecordKind, string>> = { decision: 'a decision', rejected: 'a rejection' };

const squeeze = (text: string) => text.replace(/\s+/g, ' ').trim();
const unquoted = (text: string) => text.replace(/^["'“‘](.*)["'”’]$/s, '$1').trim();

/** Every id an entry supersedes. */
function supersededBy(entry: DecisionRecordEntry): string[] {
  return entry.supersedes ? [entry.supersedes, ...(entry.alsoSupersedes ?? [])] : [];
}

/**
 * Retires and adds a batch whole or not at all, so a refusal leaves nothing
 * half-recorded for the planner to reconcile. Retirements come first: an entry
 * of the same batch cannot supersede what the batch retires.
 */
export function changeRecord(record: readonly DecisionRecordEntry[], change: RecordChange, context: RecordContext): RecordResult {
  const inputs = change.entries ?? [];
  const retirements = change.retire ?? [];
  const heard = context.userWords.map(({ text }) => squeeze(text));
  const saidAfter = (constraint: DecisionRecordEntry) => laterWords(constraint, context).map(({ text }) => squeeze(text));
  const next = [...record];
  const errors: string[] = [];

  const retired: string[] = [];
  retirements.forEach(({ id, reason, cause }, index) => {
    const fail = (message: string) => errors.push(`Retirement ${index + 1}: ${message}`);
    const entry = live(next).find((kept) => kept.id === id);
    if (!entry) return fail(`there is no live entry ${id} to retire.`);
    const why = squeeze(reason);
    if (!why) return fail(`retiring ${id} needs its reason.`);
    if (entry.kind === 'constraint' && !(cause === 'ended' || (cause === 'replaced' && quotes(why).some((quote) => saidAfter(entry).some((words) => words.includes(quote)))))) {
      return fail(`${id} is the user's own words. Retire it with cause "replaced", quoting in double quotes in the reason the later message of theirs that replaces it, or with cause "ended", naming the work it governed that has ended.`);
    }
    next[next.indexOf(entry)] = { ...entry, retired: { reason: context.redact(why), at: context.at, timestamp: context.timestamp } };
    retired.push(id);
  });

  const added: DecisionRecordEntry[] = [];
  inputs.forEach((input, index) => {
    const fail = (message: string) => errors.push(`Entry ${index + 1}: ${message}`);
    const text = input.kind === 'constraint' ? unquoted(input.text.trim()) : input.text.trim();
    const why = input.why?.trim() || undefined;
    if (!text) return fail('the text is empty.');
    const needs = NEEDS_WHY[input.kind];
    if (needs && !why) return fail(`${needs} needs its why.`);
    const targets = input.supersedes === undefined ? [] : [input.supersedes].flat();
    if (context.cleanup && targets.length === 0) return fail('a cleanup only retires and merges: name the entries this one supersedes.');
    const standing = live(next);
    const missing = targets.find((id) => !standing.some((entry) => entry.id === id));
    if (missing !== undefined) return fail(`there is no live entry ${missing} to supersede.`);
    const twice = targets.find((id, i) => targets.indexOf(id) !== i);
    if (twice !== undefined) return fail(`it names ${twice} twice.`);
    const quoted = squeeze(text);
    if (input.kind === 'constraint' && !heard.some((words) => words.includes(quoted))) {
      return fail(`a constraint is the user's words, verbatim: "${text}" is not in any of their messages. Quote them, or record a decision.`);
    }
    const constraint = standing.find((entry) => entry.kind === 'constraint' && targets.includes(entry.id));
    if (constraint && !(input.kind === 'constraint' && targets.length === 1 && saidAfter(constraint).some((words) => words.includes(quoted)))) {
      return fail(`${constraint.id} is the user's own words: it is never reworded or merged. Only a constraint quoting a later message of theirs supersedes it, alone; otherwise retire it.`);
    }
    const [supersedes, ...alsoSupersedes] = targets;
    const entry: DecisionRecordEntry = {
      id: `${LETTER[input.kind]}${next.filter((kept) => kept.kind === input.kind).length + 1}`,
      kind: input.kind,
      text: context.redact(text),
      ...(why ? { why: context.redact(why) } : {}),
      ...(supersedes ? { supersedes } : {}),
      ...(alsoSupersedes.length > 0 ? { alsoSupersedes } : {}),
      at: context.at,
      timestamp: context.timestamp,
    };
    next.push(entry);
    added.push(entry);
  });
  if (errors.length > 0) return { ok: false, errors };
  // Judged on what is left standing, a merge's room counted. A batch that only supersedes adds nothing net: refusing it would freeze a full record, where superseding is the way out.
  if (inputs.some((input) => input.supersedes === undefined) && live(next).length > RECORD_LIMIT) {
    return { ok: false, errors: [`The record holds its limit of ${RECORD_LIMIT} live entries: supersede or retire what no longer stands rather than add to it.`] };
  }
  return { ok: true, record: next, added, retired };
}

/**
 * The user's messages after the one a constraint came from, which alone can
 * replace it. It came from the last that holds its words, as said or as
 * redacted, by the turn that recorded it. Where none does any more, a message
 * is later by its place or by its time: a turn that threw keeps what it
 * recorded and drops its message, so the next one lands in that place.
 */
function laterWords(constraint: DecisionRecordEntry, { userWords, redact }: RecordContext): UserWords[] {
  const kept = squeeze(constraint.text);
  const from = userWords.filter(({ at, text }) => at <= constraint.at && (squeeze(text).includes(kept) || squeeze(redact(text)).includes(kept)));
  const source = from.at(-1);
  return userWords.filter(({ at, timestamp }) => (source ? at > source.at : at > constraint.at || timestamp > constraint.timestamp));
}

/** What a reason quotes, in straight or curly double quotes. */
function quotes(reason: string): string[] {
  return [...reason.matchAll(/["“]([^"“”]+)["”]/g)].map((match) => match[1].trim()).filter(Boolean);
}

/** Each superseded entry's id, with the id of the one that superseded it, merged ones included. */
export function successors(record: readonly DecisionRecordEntry[]): ReadonlyMap<string, string> {
  return new Map(record.flatMap((entry) => supersededBy(entry).map((id) => [id, entry.id] as const)));
}

/** The entries that stand: none retired, and none a later entry supersedes. */
export function live(record: readonly DecisionRecordEntry[]): DecisionRecordEntry[] {
  const superseded = new Set(record.flatMap(supersededBy));
  return record.filter((entry) => !entry.retired && !superseded.has(entry.id));
}

/** The record as it stood before transcript entry `index`, for a rewind or a fork cut there: what was retired since stands again. */
export function recordBefore(record: readonly DecisionRecordEntry[], index: number): DecisionRecordEntry[] {
  return record.filter((entry) => entry.at < index).map((entry) => {
    if (!entry.retired || entry.retired.at < index) return entry;
    const standing = { ...entry };
    delete standing.retired;
    return standing;
  });
}

/** About how many tokens a fresh context is told the record in. */
export function recordTokens(record: readonly DecisionRecordEntry[]): number {
  return estimateTokens(recordBlock(record)?.length ?? 0);
}

export function overBudget(record: readonly DecisionRecordEntry[]): boolean {
  return recordTokens(record) > RECORD_BUDGET_TOKENS;
}

const SECTIONS: ReadonlyArray<[DecisionRecordKind, string]> = [
  ['decision', 'Decisions:'],
  ['constraint', "Constraints, in the user's words:"],
  ['rejected', 'Rejected:'],
  ['question', 'Open questions:'],
];

const sentence = (text: string) => (/[.!?:;"]$/.test(text) ? text : `${text}.`);

function body(entry: DecisionRecordEntry): string {
  const text = entry.kind === 'constraint' ? `"${entry.text}"` : entry.text;
  return entry.why ? `${sentence(text)} Why: ${entry.why}` : text;
}

/** What stands, grouped by kind; null for a record with nothing standing. */
export function recordBlock(record: readonly DecisionRecordEntry[]): string | null {
  const standing = live(record);
  if (standing.length === 0) return null;
  const lines = SECTIONS.flatMap(([kind, heading]) => {
    const entries = standing.filter((entry) => entry.kind === kind);
    return entries.length === 0 ? [] : [heading, ...entries.map((entry) => `- ${entry.id}: ${body(entry)}`)];
  });
  return ['<decision_record>', ...lines, '</decision_record>'].join('\n');
}

/** How much of the record a context holds: its first entries, and how many retirements it knows of. */
export interface RecordHeld {
  entries: number;
  retired: number;
}

export function heldOf(record: readonly DecisionRecordEntry[]): RecordHeld {
  return { entries: record.length, retired: record.filter((entry) => entry.retired).length };
}

/**
 * What changed past what the planner already `held`: each entry added that
 * stands, naming what it supersedes, and each it holds as standing that no
 * longer does. Null when nothing did.
 */
export function recordChanges(record: readonly DecisionRecordEntry[], held: RecordHeld): string | null {
  const standing = live(record);
  const added = record.slice(held.entries).filter((entry) => standing.includes(entry));
  // In the order they were retired, the count a context holds is a prefix.
  const retired = record.flatMap((entry) => (entry.retired ? [{ id: entry.id, ...entry.retired }] : []))
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const known = new Set(retired.slice(0, held.retired).map(({ id }) => id));
  const stood = new Set(live(record.slice(0, held.entries).map((entry) => (known.has(entry.id) ? entry : { ...entry, retired: undefined }))).map(({ id }) => id));
  const told = new Set(added.flatMap(supersededBy));
  // Closed by an entry this block does not list, since that one is closed too: only a line of its own tells it.
  const closed = record.filter((entry) => stood.has(entry.id) && !entry.retired && !standing.includes(entry) && !told.has(entry.id));
  const lines = [
    ...added.map((entry) => `- ${entry.kind} ${entry.id}: ${body(entry)}${entry.supersedes ? ` (supersedes ${supersededBy(entry).join(', ')})` : ''}`),
    ...retired.filter(({ id }) => stood.has(id)).map(({ id, reason }) => `- retired ${id}: ${reason}`),
    ...closed.map((entry) => `- closed ${entry.id}: ${howClosed(record, entry)}`),
  ];
  return lines.length === 0 ? null : ['<decision_record_changes>', ...lines, '</decision_record_changes>'].join('\n');
}

/** What closed an entry, followed to the end of the entries that replaced it. */
function howClosed(record: readonly DecisionRecordEntry[], entry: DecisionRecordEntry): string {
  const by = successors(record);
  const steps: string[] = [];
  for (let at: DecisionRecordEntry | undefined = entry; at; at = record.find(({ id }) => id === by.get(at!.id))) {
    if (at.retired) steps.push(`retired: ${at.retired.reason}`);
    else if (by.has(at.id)) steps.push(`superseded by ${by.get(at.id)}`);
  }
  return steps.join(', since ');
}

/** What no longer stands, a line each, oldest first: what it said, and what closed it. */
export function closedEntries(record: readonly DecisionRecordEntry[]): string[] {
  const by = successors(record);
  return record.flatMap((entry) => {
    const how = entry.retired ? `retired ${entry.retired.timestamp.slice(0, 10)}: ${entry.retired.reason}`
      : by.has(entry.id) ? `superseded by ${by.get(entry.id)}` : undefined;
    return how ? [`- ${entry.id}: ${body(entry)} (${how})`] : [];
  });
}
