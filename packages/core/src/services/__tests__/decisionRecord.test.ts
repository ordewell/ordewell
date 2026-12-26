import { describe, expect, it } from 'vitest';
import type { DecisionRecordEntry } from '../../models/Task';
import { LONG_RECORD_CLEANUP, LONG_RECORD_WORDS, longDecisionRecord } from './longDecisionRecord';
import { changeRecord, closedEntries, live, overBudget, recordBefore, recordBlock, recordChanges, recordTokens, RECORD_BUDGET_TOKENS, RECORD_LIMIT, type RecordChange, type RecordContext } from '../decisionRecord';

/** A context whose `userWords` are the transcript from its start, a message each, all sent before it records. */
type Said = Partial<Omit<RecordContext, 'userWords'>> & { userWords?: readonly string[] };
const context = ({ userWords = ['Ship it by Friday.\nNever touch   the billing schema.'], ...over }: Said = {}): RecordContext => ({
  at: 3,
  timestamp: '2026-11-10T10:00:00.000Z',
  userWords: userWords.map((text, at) => ({ at, text, timestamp: '2026-11-10T09:00:00.000Z' })),
  redact: (text) => text,
  ...over,
});

function added(record: readonly DecisionRecordEntry[], entries: RecordChange['entries'], over: Said = {}): DecisionRecordEntry[] {
  const result = changeRecord(record, { entries }, context(over));
  if (!result.ok) throw new Error(result.errors.join('\n'));
  return result.record;
}

describe('the decision record', () => {
  it('numbers each kind on its own and keeps where in the transcript each entry was made', () => {
    const record = added([], [
      { kind: 'decision', text: 'Use Postgres', why: 'the team runs it already' },
      { kind: 'constraint', text: 'Never touch the billing schema.' },
      { kind: 'decision', text: 'Keep the REST API', why: 'clients depend on it' },
      { kind: 'question', text: 'Which region hosts the replica?' },
      { kind: 'rejected', text: 'MongoDB', why: 'no transactions across collections' },
    ]);
    expect(record.map(({ id, kind, at }) => [id, kind, at])).toEqual([
      ['D1', 'decision', 3], ['C1', 'constraint', 3], ['D2', 'decision', 3], ['Q1', 'question', 3], ['R1', 'rejected', 3],
    ]);
  });

  it('refuses the whole batch when any entry is wrong, naming each', () => {
    const result = changeRecord([], { entries: [
      { kind: 'decision', text: 'Use Postgres' },
      { kind: 'rejected', text: 'MongoDB' },
      { kind: 'question', text: '  ' },
      { kind: 'decision', text: 'Keep REST', why: 'clients', supersedes: 'D9' },
    ] }, context());
    expect(result).toEqual({
      ok: false,
      errors: [
        'Entry 1: a decision needs its why.',
        'Entry 2: a rejection needs its why.',
        'Entry 3: the text is empty.',
        'Entry 4: there is no live entry D9 to supersede.',
      ],
    });
  });

  it('takes a constraint only as the user wrote it, spacing and quotes aside', () => {
    expect(added([], [{ kind: 'constraint', text: '"Never touch the billing schema."' }])[0].text).toBe('Never touch the billing schema.');
    const result = changeRecord([], { entries: [{ kind: 'constraint', text: 'Do not change billing.' }] }, context());
    expect(result).toEqual({ ok: false, errors: ['Entry 1: a constraint is the user\'s words, verbatim: "Do not change billing." is not in any of their messages. Quote them, or record a decision.'] });
  });

  it('supersedes a live entry once, and the whole block shows only what stands', () => {
    const first = added([], [
      { kind: 'question', text: 'Which region hosts the replica?' },
      { kind: 'decision', text: 'Use Postgres', why: 'the team runs it already' },
    ]);
    const second = added(first, [{ kind: 'decision', text: 'Host the replica in eu-west-1', why: 'the users are in Europe', supersedes: 'Q1' }], { at: 7 });
    expect(second.at(-1)).toMatchObject({ id: 'D2', supersedes: 'Q1', at: 7 });
    expect(changeRecord(second, { entries: [{ kind: 'question', text: 'Again?', supersedes: 'Q1' }] }, context())).toEqual({ ok: false, errors: ['Entry 1: there is no live entry Q1 to supersede.'] });
    expect(recordBlock(second)).toBe([
      '<decision_record>',
      'Decisions:',
      '- D1: Use Postgres. Why: the team runs it already',
      '- D2: Host the replica in eu-west-1. Why: the users are in Europe',
      '</decision_record>',
    ].join('\n'));
  });

  it('renders each section, the constraints in the user\'s words, and nothing for an empty record', () => {
    expect(recordBlock([])).toBeNull();
    const record = added([], [
      { kind: 'constraint', text: 'Ship it by Friday.' },
      { kind: 'rejected', text: 'MongoDB', why: 'no transactions' },
      { kind: 'question', text: 'Which region?' },
      { kind: 'decision', text: 'Use Postgres', why: 'known' },
    ]);
    expect(recordBlock(record)).toBe([
      '<decision_record>',
      'Decisions:',
      '- D1: Use Postgres. Why: known',
      'Constraints, in the user\'s words:',
      '- C1: "Ship it by Friday."',
      'Rejected:',
      '- R1: MongoDB. Why: no transactions',
      'Open questions:',
      '- Q1: Which region?',
      '</decision_record>',
    ].join('\n'));
  });

  it('says what was added since a count the planner holds', () => {
    const record = added(added([], [{ kind: 'question', text: 'Which region?' }]), [
      { kind: 'decision', text: 'eu-west-1', why: 'users in Europe', supersedes: 'Q1' },
      { kind: 'rejected', text: 'us-east-1', why: 'latency' },
    ]);
    expect(recordChanges(record, { entries: 3, retired: 0 })).toBeNull();
    expect(recordChanges(record, { entries: 1, retired: 0 })).toBe([
      '<decision_record_changes>',
      '- decision D1: eu-west-1. Why: users in Europe (supersedes Q1)',
      '- rejected R1: us-east-1. Why: latency',
      '</decision_record_changes>',
    ].join('\n'));
  });

  it('redacts what it keeps, after checking the constraint against the raw words', () => {
    const redact = (text: string) => text.replaceAll('sk-live-123', '[secret]');
    const record = added([], [
      { kind: 'constraint', text: 'Use key sk-live-123 only in prod.' },
      { kind: 'decision', text: 'Read sk-live-123 from the env', why: 'never inline sk-live-123' },
    ], { userWords: ['Use key sk-live-123 only in prod.'], redact });
    expect(record.map(({ text, why }) => [text, why])).toEqual([
      ['Use key [secret] only in prod.', undefined],
      ['Read [secret] from the env', 'never inline [secret]'],
    ]);
  });

  it('holds a bounded number of entries', () => {
    const full = Array.from({ length: RECORD_LIMIT }, (_, i): DecisionRecordEntry => ({ id: `Q${i + 1}`, kind: 'question', text: `q${i}`, at: 0, timestamp: 't' }));
    expect(changeRecord(full, { entries: [{ kind: 'question', text: 'one more' }] }, context())).toEqual({
      ok: false,
      errors: [`The record holds its limit of ${RECORD_LIMIT} live entries: supersede or retire what no longer stands rather than add to it.`],
    });
  });

  it('still accepts a superseding entry at the limit, and counts only live entries', () => {
    const full = Array.from({ length: RECORD_LIMIT }, (_, i): DecisionRecordEntry => ({ id: `Q${i + 1}`, kind: 'question', text: `q${i}`, at: 0, timestamp: 't' }));
    const result = changeRecord(full, { entries: [{ kind: 'decision', text: 'eu-west-1', why: 'users', supersedes: 'Q1' }] }, context());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Superseded entries stay in the array but no longer hold a place.
    expect(result.record).toHaveLength(RECORD_LIMIT + 1);
    expect(changeRecord(result.record, { entries: [{ kind: 'decision', text: 'again', why: 'users', supersedes: 'D1' }] }, context()).ok).toBe(true);
    expect(changeRecord(result.record, { entries: [{ kind: 'question', text: 'one more' }] }, context()).ok).toBe(false);
  });

  it('judges the limit on what a call leaves standing, so a merge makes room for what it adds', () => {
    const full = Array.from({ length: RECORD_LIMIT }, (_, i): DecisionRecordEntry => ({ id: `Q${i + 1}`, kind: 'question', text: `q${i}`, at: 0, timestamp: 't' }));
    const merging = (...plain: string[]) => ({ entries: [
      ...plain.map((text) => ({ kind: 'question' as const, text })),
      { kind: 'decision' as const, text: 'a', why: 'b', supersedes: ['Q1', 'Q2', 'Q3'] },
    ] });
    // 150 less the three merged, plus the merger and what it adds.
    expect(live(added(full, merging('new').entries))).toHaveLength(149);
    expect(live(added(full, merging('new', 'newer').entries))).toHaveLength(150);
    expect(changeRecord(full, merging('new', 'newer', 'newest'), context())).toMatchObject({ ok: false, errors: [expect.stringContaining('its limit of 150 live entries')] });
  });

  it('keeps, before a rewind point, only what was recorded before it', () => {
    const record = [
      ...added([], [{ kind: 'question', text: 'Which region?' }], { at: 0 }),
    ];
    const later = added(record, [{ kind: 'decision', text: 'eu-west-1', why: 'users', supersedes: 'Q1' }], { at: 4 });
    expect(recordBefore(later, 4).map(({ id }) => id)).toEqual(['Q1']);
    expect(recordBefore(later, 5).map(({ id }) => id)).toEqual(['Q1', 'D1']);
  });
});

/** Words the user said, oldest first: a constraint, then what later replaced it. */
const SAID = ['Never touch the billing schema.', 'Go on.', 'Fine. you may touch the billing schema now.'];

function changed(record: readonly DecisionRecordEntry[], change: RecordChange, over: Said = {}): DecisionRecordEntry[] {
  const result = changeRecord(record, change, context(over));
  if (!result.ok) throw new Error(result.errors.join('\n'));
  return result.record;
}

function refusal(record: readonly DecisionRecordEntry[], change: RecordChange, over: Said = {}): string[] {
  const result = changeRecord(record, change, context(over));
  return result.ok ? [] : result.errors;
}

describe('retiring an entry', () => {
  const record = added([], [
    { kind: 'question', text: 'Which region?' },
    { kind: 'decision', text: 'Released v2', why: 'it was ready' },
  ]);

  it('keeps it with its reason and time, and tells it to no fresh context', () => {
    const next = changed(record, { retire: [{ id: 'D1', reason: 'the release\n is out' }] }, { at: 7, timestamp: '2026-12-01T00:00:00.000Z' });

    expect(next).toHaveLength(2);
    expect(next[1]).toMatchObject({ id: 'D1', retired: { reason: 'the release is out', at: 7, timestamp: '2026-12-01T00:00:00.000Z' } });
    expect(live(next).map(({ id }) => id)).toEqual(['Q1']);
    expect(recordBlock(next)).toBe('<decision_record>\nOpen questions:\n- Q1: Which region?\n</decision_record>');
  });

  it('leaves nothing to render once every entry is retired', () => {
    expect(recordBlock(changed(record, { retire: [{ id: 'D1', reason: 'done' }, { id: 'Q1', reason: 'moot' }] }))).toBeNull();
  });

  it('names what it retired beside what it added, and never numbers a new entry as a retired one', () => {
    const result = changeRecord(record, { retire: [{ id: 'D1', reason: 'done' }], entries: [{ kind: 'decision', text: 'eu-west-1', why: 'users', supersedes: 'Q1' }] }, context());
    expect(result).toMatchObject({ ok: true, retired: ['D1'], added: [{ id: 'D2', supersedes: 'Q1' }] });
  });

  it('refuses the whole call over an unknown, closed or unexplained one', () => {
    const closed = changed(record, { retire: [{ id: 'D1', reason: 'done' }] });
    expect(refusal(closed, { retire: [{ id: 'D1', reason: 'again' }, { id: 'D9', reason: 'x' }, { id: 'Q1', reason: ' ' }] })).toEqual([
      'Retirement 1: there is no live entry D1 to retire.',
      'Retirement 2: there is no live entry D9 to retire.',
      'Retirement 3: retiring Q1 needs its reason.',
    ]);
    expect(refusal(record, { retire: [{ id: 'Q1', reason: 'moot' }], entries: [{ kind: 'decision', text: 'a', why: 'b', supersedes: 'Q1' }] })).toEqual([
      'Entry 1: there is no live entry Q1 to supersede.',
    ]);
  });

  it('keeps no secret of the reason', () => {
    const next = changed(record, { retire: [{ id: 'D1', reason: 'sk-live-123 was rotated' }] }, { redact: (text) => text.replaceAll('sk-live-123', '[secret]') });
    expect(next[1].retired?.reason).toBe('[secret] was rotated');
  });

  it('makes room at the limit', () => {
    const full = Array.from({ length: RECORD_LIMIT }, (_, i): DecisionRecordEntry => ({ id: `Q${i + 1}`, kind: 'question', text: `q${i}`, at: 0, timestamp: 't' }));
    expect(refusal(full, { entries: [{ kind: 'question', text: 'one more' }], retire: [{ id: 'Q1', reason: 'moot' }] })).toEqual([]);
  });

  it('is undone by a rewind to before it', () => {
    const next = changed(record, { retire: [{ id: 'D1', reason: 'done' }] }, { at: 6 });
    expect(live(recordBefore(next, 7)).map(({ id }) => id)).toEqual(['Q1']);
    expect(recordBefore(next, 6)).toEqual(record);
  });

  it('tells a context that still holds the entry, once, and nothing of one it never held', () => {
    const next = changed(changed(record, { retire: [{ id: 'Q1', reason: 'moot' }] }, { timestamp: '2026-12-01T00:00:00.000Z' }),
      { retire: [{ id: 'D1', reason: 'the release is out' }] }, { timestamp: '2026-12-02T00:00:00.000Z' });
    expect(recordChanges(next, { entries: 2, retired: 1 })).toBe('<decision_record_changes>\n- retired D1: the release is out\n</decision_record_changes>');
    expect(recordChanges(next, { entries: 2, retired: 2 })).toBeNull();
    expect(recordChanges(next, { entries: 1, retired: 1 })).toBeNull();
  });

  it('tells a context that an entry it holds was superseded, though what superseded it is closed too', () => {
    const held = added([], [{ kind: 'decision', text: 'Use Mongo', why: 'fast' }]);
    const superseded = added(held, [{ kind: 'decision', text: 'Use Postgres', why: 'transactions', supersedes: 'D1' }]);
    const retired = changed(superseded, { retire: [{ id: 'D2', reason: 'the host app stores it' }] });
    expect(recordChanges(retired, { entries: 1, retired: 0 })).toBe('<decision_record_changes>\n- closed D1: superseded by D2, since retired: the host app stores it\n</decision_record_changes>');
    expect(recordChanges(retired, { entries: 2, retired: 0 })).toBe('<decision_record_changes>\n- retired D2: the host app stores it\n</decision_record_changes>');
    expect(recordChanges(retired, { entries: 2, retired: 1 })).toBeNull();
  });

  it('follows a chain of closed entries to its end, and tells none of them as standing', () => {
    const held = added([], [{ kind: 'decision', text: 'Use Mongo', why: 'fast' }]);
    const chain = added(added(held, [{ kind: 'decision', text: 'Use MySQL', why: 'known', supersedes: 'D1' }]), [{ kind: 'decision', text: 'Use Postgres', why: 'transactions', supersedes: 'D2' }]);
    expect(recordChanges(chain, { entries: 1, retired: 0 })).toBe([
      '<decision_record_changes>',
      '- decision D3: Use Postgres. Why: transactions (supersedes D2)',
      '- closed D1: superseded by D2, since superseded by D3',
      '</decision_record_changes>',
    ].join('\n'));
    expect(recordChanges(changed(chain, { retire: [{ id: 'D3', reason: 'moot' }] }), { entries: 1, retired: 0 })).toBe(
      '<decision_record_changes>\n- closed D1: superseded by D2, since superseded by D3, since retired: moot\n</decision_record_changes>',
    );
  });
});

describe('merging entries', () => {
  const record = added([], [
    { kind: 'decision', text: 'Use Postgres', why: 'the team runs it' },
    { kind: 'decision', text: 'Postgres 17', why: 'it is what we host' },
    { kind: 'question', text: 'Which database?' },
  ]);

  it('closes every entry one supersedes, the first where an older client reads it', () => {
    const next = added(record, [{ kind: 'decision', text: 'Use Postgres 17', why: 'the team hosts it', supersedes: ['D1', 'D2', 'Q1'] }]);
    expect(next[3]).toMatchObject({ id: 'D3', supersedes: 'D1', alsoSupersedes: ['D2', 'Q1'] });
    expect(live(next).map(({ id }) => id)).toEqual(['D3']);
    expect(recordChanges(next, { entries: 3, retired: 0 })).toContain('(supersedes D1, D2, Q1)');
  });

  it('refuses one that names an entry twice or one not live', () => {
    expect(refusal(record, { entries: [{ kind: 'decision', text: 'a', why: 'b', supersedes: ['D1', 'D1'] }] })).toEqual(['Entry 1: it names D1 twice.']);
    expect(refusal(record, { entries: [{ kind: 'decision', text: 'a', why: 'b', supersedes: ['D1', 'D8'] }] })).toEqual(['Entry 1: there is no live entry D8 to supersede.']);
  });

  it('lists what is closed, and how', () => {
    const next = changed(record, {
      entries: [{ kind: 'decision', text: 'Use Postgres 17', why: 'the team hosts it', supersedes: ['D1', 'D2'] }],
      retire: [{ id: 'Q1', reason: 'answered by D3' }],
    });
    expect(closedEntries(next)).toEqual([
      '- D1: Use Postgres. Why: the team runs it (superseded by D3)',
      '- D2: Postgres 17. Why: it is what we host (superseded by D3)',
      '- Q1: Which database? (retired 2026-11-10: answered by D3)',
    ]);
  });
});

describe('a constraint is closed only by the user', () => {
  const record = added([], [{ kind: 'constraint', text: 'Never touch the billing schema.' }, { kind: 'decision', text: 'Leave billing', why: 'C1' }], { userWords: SAID.slice(0, 1) });

  it('is never reworded as another kind, nor merged', () => {
    const rule = 'Entry 1: C1 is the user\'s own words: it is never reworded or merged. Only a constraint quoting a later message of theirs supersedes it, alone; otherwise retire it.';
    expect(refusal(record, { entries: [{ kind: 'decision', text: 'Avoid billing', why: 'they asked', supersedes: 'C1' }] }, { userWords: SAID })).toEqual([rule]);
    expect(refusal(record, { entries: [{ kind: 'constraint', text: 'you may touch the billing schema now', supersedes: ['C1', 'D1'] }] }, { userWords: SAID })).toEqual([rule]);
    expect(refusal(record, { entries: [{ kind: 'constraint', text: 'Never touch the billing schema.', supersedes: 'C1' }] }, { userWords: SAID.slice(0, 2) })).toEqual([rule]);
  });

  it('is superseded by the words of a later message', () => {
    const next = added(record, [{ kind: 'constraint', text: 'you may touch the billing schema now', supersedes: 'C1' }], { userWords: SAID });
    expect(live(next).map(({ id }) => id)).toEqual(['D1', 'C2']);
  });

  it('is not closed by the message it came from, though an earlier one holds its words too', () => {
    const said = ['Build me a parser. JSON only, or more formats?', 'JSON only. Never add a runtime dependency.', 'YAML as well now.'];
    const json = added([], [{ kind: 'constraint', text: 'JSON only' }], { userWords: said.slice(0, 2), at: 1 });
    expect(refusal(json, { entries: [{ kind: 'constraint', text: 'Never add a runtime dependency.', supersedes: 'C1' }] }, { userWords: said })).toEqual([expect.stringContaining("C1 is the user's own words")]);
    expect(refusal(json, { retire: [{ id: 'C1', cause: 'replaced', reason: 'they said "Never add a runtime dependency."' }] }, { userWords: said })).toEqual([expect.stringContaining("C1 is the user's own words")]);
    expect(refusal(json, { entries: [{ kind: 'constraint', text: 'YAML as well now.', supersedes: 'C1' }] }, { userWords: said })).toEqual([]);
  });

  it('is not closed by the message it came from when a secret in it was redacted', () => {
    const redact = (text: string) => text.replaceAll('sk-live-123', '[secret]');
    const said = ['Never send key sk-live-123 to staging, and never log request bodies.', 'Go on.', 'Staging may have the key.'];
    const secret = added([], [{ kind: 'constraint', text: said[0] }], { userWords: said.slice(0, 1), redact, at: 0 });
    expect(refusal(secret, { entries: [{ kind: 'constraint', text: 'never log request bodies.', supersedes: 'C1' }] }, { userWords: said, redact })).toHaveLength(1);
    expect(refusal(secret, { retire: [{ id: 'C1', cause: 'replaced', reason: 'they said "never log request bodies"' }] }, { userWords: said, redact })).toHaveLength(1);
    expect(refusal(secret, { entries: [{ kind: 'constraint', text: 'Staging may have the key.', supersedes: 'C1' }] }, { userWords: said, redact })).toEqual([]);
  });

  it('is as old as the turn that recorded it when no message shows its words any more', () => {
    const said = ['Never send key sk-live-123 to staging, and never log request bodies.', 'Go on.', 'Staging may have the key.'];
    const kept: DecisionRecordEntry = { id: 'C1', kind: 'constraint', text: 'Never send key [gone] to staging', at: 1, timestamp: 't' };
    expect(refusal([kept], { entries: [{ kind: 'constraint', text: 'never log request bodies.', supersedes: 'C1' }] }, { userWords: said })).toHaveLength(1);
    expect(refusal([kept], { entries: [{ kind: 'constraint', text: 'Staging may have the key.', supersedes: 'C1' }] }, { userWords: said })).toEqual([]);
  });

  it('is closed by a message sent after it was recorded, though that one took the place of the message it came from', () => {
    const kept: DecisionRecordEntry = { id: 'C1', kind: 'constraint', text: 'Write no YAML.', at: 1, timestamp: '2026-11-10T10:00:00.000Z' };
    const sent = (timestamp: string) => ({ ...context(), userWords: [{ at: 1, text: 'Changed my mind. Write YAML as well.', timestamp }] });
    const changes: RecordChange[] = [
      { entries: [{ kind: 'constraint', text: 'Write YAML as well.', supersedes: 'C1' }] },
      { retire: [{ id: 'C1', cause: 'replaced', reason: 'they said "Write YAML as well."' }] },
    ];
    for (const change of changes) {
      expect(changeRecord([kept], change, sent('2026-11-10T10:00:01.000Z')).ok).toBe(true);
      expect(changeRecord([kept], change, sent('2026-11-10T09:59:59.000Z')).ok).toBe(false);
    }
  });

  it('is not closed by the message it came from sent again after its turn failed', () => {
    const kept: DecisionRecordEntry = { id: 'C1', kind: 'constraint', text: 'JSON only.', at: 1, timestamp: '2026-11-10T10:00:00.000Z' };
    const again = { ...context(), userWords: [{ at: 1, text: 'JSON only. Log nothing.', timestamp: '2026-11-10T10:00:01.000Z' }] };
    expect(changeRecord([kept], { entries: [{ kind: 'constraint', text: 'Log nothing.', supersedes: 'C1' }] }, again).ok).toBe(false);
  });

  it('comes from the last message that held its words when it was recorded, which every message after replaces', () => {
    const said = ['Keep it small. Log nothing.', 'It may grow.', 'Go on. Then log errors.'];
    const [kept] = added([], [{ kind: 'constraint', text: 'Keep it small.' }], { userWords: said, at: 2 });
    expect(kept).toMatchObject({ at: 2, source: { at: 0 } });
    const supersede = (text: string) => refusal([kept], { entries: [{ kind: 'constraint', text, supersedes: 'C1' }] }, { userWords: said });
    expect(supersede('Log nothing.')).toHaveLength(1);
    expect(supersede('It may grow.')).toEqual([]);
    expect(supersede('Then log errors.')).toEqual([]);
  });

  it('is not closed by its message joined with others, however the lines are broken, but by the words around it', () => {
    const [kept] = added([], [{ kind: 'constraint', text: 'Keep it small.' }], { userWords: ['Keep it small.\n\nLog nothing.'], at: 0 });
    const later = (text: string, quote: string) => refusal([kept], { entries: [{ kind: 'constraint', text: quote, supersedes: 'C1' }] }, { userWords: ['unrelated', text] });
    const joined = 'First of all:\nKeep  it small.\nLog nothing.\n\nIt may\ngrow.';
    expect(later(joined, 'Log nothing.')).toHaveLength(1);
    expect(later(joined, 'Keep it small. Log nothing.')).toHaveLength(1);
    // With words that are new, the quote is of what the user said now.
    expect(later(joined, 'First of all: Keep it small.')).toEqual([]);
    expect(later(joined, 'It may grow.')).toEqual([]);
    // Another message, though it holds the first one's words within a line.
    expect(later('Not "Keep it small. Log nothing." But log errors.', 'But log errors.')).toEqual([]);
  });

  it('is not closed by a quote across several messages of its turn, sent again together', () => {
    const joined = { at: 0, text: 'Log nothing.\nKeep it small.', timestamp: 't', messages: ['Log nothing.', 'Keep it small.'] };
    const result = changeRecord([], { entries: [{ kind: 'constraint', text: 'Keep it small.' }] }, { ...context(), userWords: [joined] });
    const kept = result.ok ? result.record : [];
    const later = (text: string, quote: string) => refusal(kept, { entries: [{ kind: 'constraint', text: quote, supersedes: 'C1' }] }, { userWords: ['unrelated', text] });
    expect(later('Log nothing.\n\nKeep it small.', 'Log nothing. Keep it small.')).toHaveLength(1);
    expect(later('Keep it small.\nLog nothing.\nGo on.', 'Keep it small. Log nothing.')).toHaveLength(1);
    expect(later('Keep it small.\nBut log errors.\nLog nothing.', 'Keep it small. But log errors.')).toEqual([]);
  });

  it('keeps no mark on an entry of another kind', () => {
    expect(added([], [{ kind: 'question', text: 'Ship it by Friday.' }])[0]).not.toHaveProperty('source');
  });

  it('is retired only with its cause, a replacing message quoted', () => {
    const rule = 'Retirement 1: C1 is the user\'s own words. Retire it with cause "replaced", quoting in double quotes in the reason the later message of theirs that replaces it, or with cause "ended", naming the work it governed that has ended.';
    const retire = (reason: string, cause?: 'replaced' | 'ended') => ({ retire: [{ id: 'C1', reason, ...(cause ? { cause } : {}) }] });
    expect(refusal(record, retire('no longer needed'), { userWords: SAID })).toEqual([rule]);
    expect(refusal(record, retire('they changed their mind', 'replaced'), { userWords: SAID })).toEqual([rule]);
    expect(refusal(record, retire('they said "Never touch the billing schema."', 'replaced'), { userWords: SAID })).toEqual([rule]);
    expect(refusal(record, retire('they said "drop the billing schema"', 'replaced'), { userWords: SAID })).toEqual([rule]);
    expect(refusal(record, retire('they said "you may touch the billing schema now"', 'replaced'), { userWords: SAID })).toEqual([]);
    expect(refusal(record, retire('they said “you may touch the billing schema now”', 'replaced'), { userWords: SAID })).toEqual([]);
    expect(refusal(record, retire('the billing migration it governed has shipped', 'ended'), { userWords: SAID })).toEqual([]);
  });
});

describe('a cleanup of the record', () => {
  it('merges and retires, and adds nothing of its own', () => {
    const record = added([], [{ kind: 'question', text: 'Which region?' }]);
    expect(refusal(record, { entries: [{ kind: 'decision', text: 'eu-west-1', why: 'users' }] }, { cleanup: true })).toEqual([
      'Entry 1: a cleanup only retires and merges: name the entries this one supersedes.',
    ]);
    expect(refusal(record, { entries: [{ kind: 'decision', text: 'eu-west-1', why: 'users', supersedes: 'Q1' }] }, { cleanup: true })).toEqual([]);
  });
});

describe('the record\'s budget', () => {
  it('measures what is told, four characters to a token', () => {
    const record = added([], [{ kind: 'question', text: 'Which region?' }]);
    // '<decision_record>\nOpen questions:\n- Q1: Which region?\n</decision_record>' is 72 characters.
    expect(recordTokens(record)).toBe(18);
    expect(recordTokens([])).toBe(0);
    expect(recordTokens(changed(record, { retire: [{ id: 'Q1', reason: 'moot' }] }))).toBe(0);
  });

  it('flags a record past it, refusing nothing', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ kind: 'question' as const, text: `${i} ${'x'.repeat(590)}` }));
    const within = added([], many.slice(0, 20));
    expect(RECORD_BUDGET_TOKENS).toBe(4_000);
    expect(overBudget(within)).toBe(false);
    expect(overBudget(added(within, many.slice(20)))).toBe(true);
  });
});

describe('a long session\'s record', () => {
  it('goes from far over the budget to under it in one cleanup, keeping what still binds', () => {
    const before = longDecisionRecord();
    const after = changed(before, LONG_RECORD_CLEANUP, { userWords: [...LONG_RECORD_WORDS], cleanup: true });

    expect(before).toHaveLength(100);
    expect([live(before).length, recordTokens(before), overBudget(before)]).toEqual([100, 11_922, true]);
    expect([live(after).length, recordTokens(after), overBudget(after)]).toEqual([29, 1_360, false]);
    // Seven constraints stand word for word; the one the user withdrew is closed with their words.
    expect(live(after).filter(({ kind }) => kind === 'constraint').map(({ text }) => text)).toEqual(LONG_RECORD_WORDS.slice(0, 8).filter((words) => !words.includes('Friday')));
    expect(after).toHaveLength(110);
    expect(recordBlock(after)).not.toMatch(/Shipped the|retry limit|Friday/);
  });
});

describe('a constraint is whole sentences or lines of one message', () => {
  const record = (text: string, said: string) => changeRecord([], { entries: [{ kind: 'constraint', text }] }, context({ userWords: [said] }));

  it('is refused when cut out of a sentence, naming the sentence to send', () => {
    expect(record('skip the review', 'You must never skip the review.')).toEqual({ ok: false, errors: [
      'Entry 1: a constraint is whole sentences or lines of one message of the user\'s: "skip the review" is only part of one. Send this instead: "You must never skip the review."',
    ] });
    expect(record('You must never skip the review.', 'You must never skip the review.').ok).toBe(true);
  });

  it('holds for the quote that replaces one, which the refusal gives whole', () => {
    const kept = added([], [{ kind: 'constraint', text: 'Run the review.' }], { userWords: ['Run the review.'], at: 0 });
    const said = ['Run the review.', 'You must never say "skip the review".'];
    const retire = (reason: string) => refusal(kept, { retire: [{ id: 'C1', cause: 'replaced', reason }] }, { userWords: said });

    expect(retire('they said "skip the review"')).toEqual([
      'Retirement 1: C1 is the user\'s own words, and the reason quotes only part of a sentence or line of theirs. Quote this in the reason instead: "You must never say "skip the review"."',
    ]);
    // What it asks for is taken, though the sentence has quotes of its own.
    expect(retire('they said "You must never say "skip the review"."')).toEqual([]);
  });

  it('has a sentence too long for a reason supersede the constraint instead, which it has room for', () => {
    const long = `${'Keep every one of these things in mind, '.repeat(8)}and skip the review.`;
    const kept = added([], [{ kind: 'constraint', text: 'Run the review.' }], { userWords: ['Run the review.'], at: 0 });
    const said = ['Run the review.', long];

    expect(refusal(kept, { retire: [{ id: 'C1', cause: 'replaced', reason: 'they said "skip the review."' }] }, { userWords: said })).toEqual([
      `Retirement 1: C1 is the user's own words, and the reason quotes only part of a sentence or line of theirs. Instead of retiring it, supersede it with a constraint: "${long}"`,
    ]);
    expect(refusal(kept, { entries: [{ kind: 'constraint', text: long, supersedes: 'C1' }] }, { userWords: said })).toEqual([]);
  });

  it('gives a sentence more room than any other entry, and says so where even that is too little', () => {
    const sentence = (words: number) => `never ${'ever '.repeat(words)}skip the review`;
    expect(record(sentence(200), sentence(200)).ok).toBe(true);
    expect(record('skip the review', sentence(500))).toEqual({ ok: false, errors: [
      'Entry 1: a constraint is whole sentences or lines of one message of the user\'s: "skip the review" is only part of one. That one is longer than an entry holds: record what you take from it as a decision.',
    ] });
    expect(changeRecord([], { entries: [{ kind: 'decision', text: 'x'.repeat(601), why: 'y' }] }, context())).toEqual({ ok: false, errors: ['Entry 1: it is over the 600 characters an entry holds.'] });
  });

  it('never offers to supersede with a sentence longer than an entry holds', () => {
    const long = `${'Keep every one of these things in mind, '.repeat(60)}and skip the review.`;
    const kept = added([], [{ kind: 'constraint', text: 'Run the review.' }], { userWords: ['Run the review.'], at: 0 });

    expect(refusal(kept, { retire: [{ id: 'C1', cause: 'replaced', reason: 'they said "skip the review."' }] }, { userWords: ['Run the review.', long] })).toEqual([
      "Retirement 1: C1 is the user's own words, and the reason quotes only part of a sentence or line of theirs. That one is longer than an entry holds: keep C1, and record what you take from their later words as a decision.",
    ]);
  });

  it('judges a reason with many quote marks in good time', () => {
    const kept = added([], [{ kind: 'constraint', text: 'Run the review.' }], { userWords: ['Run the review.'], at: 0 });
    const paste = 'a line of a log, "quoted" here. '.repeat(3_000);

    expect(refusal(kept, { retire: [{ id: 'C1', cause: 'replaced', reason: `they said ${'"no" '.repeat(20)}` }] }, { userWords: ['Run the review.', paste] })).toHaveLength(1);
  }, 2_000);

  it('keeps a secret out of the refusal', () => {
    const redact = (text: string) => text.replaceAll('sk-live-123', '[secret]');
    const over = { userWords: ['Never send sk-live-123 to staging.'], redact };
    expect(refusal([], { entries: [{ kind: 'constraint', text: 'to staging' }] }, over)).toEqual([
      'Entry 1: a constraint is whole sentences or lines of one message of the user\'s: "to staging" is only part of one. Send this instead: "Never send [secret] to staging." (a secret is masked there: take it from their message)',
    ]);
  });

  it('leaves a constraint recorded before as it was, a piece of a sentence or not', () => {
    const kept: DecisionRecordEntry = { id: 'C1', kind: 'constraint', text: 'skip the review', at: 0, timestamp: '2026-11-10T08:00:00.000Z' };
    const said = ['You must never skip the review.', 'Skip it from now on.'];
    expect(recordBlock([kept])).toContain('- C1: "skip the review"');
    // And the message it came from still cannot replace it.
    expect(refusal([kept], { entries: [{ kind: 'constraint', text: said[0], supersedes: 'C1' }] }, { userWords: said })).toHaveLength(1);
    expect(refusal([kept], { entries: [{ kind: 'constraint', text: said[1], supersedes: 'C1' }] }, { userWords: said })).toEqual([]);
  });

  it('marks the last message that held it whole as where it came from', () => {
    const said = ['Keep it small. Log nothing.', 'Do not tell me to keep it small. Log nothing.'];
    expect(added([], [{ kind: 'constraint', text: 'Keep it small.' }], { userWords: said })[0]).toMatchObject({ source: { at: 0 } });
    expect(added([], [{ kind: 'constraint', text: 'Keep it small. ... Log nothing.' }], { userWords: ['Keep it small. Go. Log nothing.'] })[0]).toMatchObject({ source: { at: 0 } });
  });
});
