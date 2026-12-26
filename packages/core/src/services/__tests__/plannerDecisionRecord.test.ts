import { describe, expect, it, vi } from 'vitest';
import type { ConversationTurn, IAiService } from '../AiService';
import type { DecisionRecordEntry, LegacyPlanState } from '../../models/Task';
import { PlannerConversation, type PlannerConversationHost, type PlannerConversationOptions } from '../PlannerConversation';
import { live as standingRecord, type RecordChange } from '../decisionRecord';
import { CLEANUP_LIMITS } from '../recordCleanup';
import { fakePlanChanges, passed } from './planChangesTestKit';
import { fakeSecret } from './fakeSecret';
import { PERSON_SPOKE } from '../PlanTurns';
import type { TurnFailure } from '../runnerExit';
import { PlannerContextExhaustedError } from '../plannerContextBudget';

/** A plan three exchanges long, so a compaction has something to condense. */
function longPlan(record?: DecisionRecordEntry[]): LegacyPlanState {
  return {
    tasks: [],
    generatedAt: '2026-01-01T00:00:00Z',
    status: 'draft',
    runners: ['claude-code'],
    lastUpdated: '2026-01-01T00:00:00Z',
    conversationHistory: [
      { role: 'user', content: 'build me a parser', timestamp: '2026-01-01T00:00:00Z' },
      { role: 'assistant', content: 'Which file formats?', timestamp: '2026-01-01T00:00:01Z' },
      { role: 'user', content: 'JSON only. Never add a runtime dependency.', timestamp: '2026-01-01T00:00:02Z' },
      { role: 'assistant', content: 'Streaming or not?', timestamp: '2026-01-01T00:00:03Z' },
      { role: 'user', content: 'Streaming', timestamp: '2026-01-01T00:00:04Z' },
      { role: 'assistant', content: 'Noted.', timestamp: '2026-01-01T00:00:05Z' },
    ],
    researchLog: [],
    ...(record ? { decisionRecord: record } : {}),
  };
}

const entry = (id: string, kind: DecisionRecordEntry['kind'], text: string, at: number, why?: string): DecisionRecordEntry => ({ id, kind, text, at, timestamp: '2026-01-01T00:00:06Z', ...(why ? { why } : {}) });

/** A planner whose every message is kept, and whose turns can call the record tool while they run. */
function planner(plan: LegacyPlanState, options?: PlannerConversationOptions) {
  const sent: string[] = [];
  /** What each turn does while it runs, and how it ends where not with a plain answer. */
  const during: Array<(() => Promise<ConversationTurn | void>) | undefined> = [];
  let compactions = 0;
  const ai = {
    startConversation: vi.fn(),
    continueConversation: vi.fn(async (message: string): Promise<ConversationTurn> => {
      sent.push(message);
      const ended = await during.shift()?.();
      if (ended) return ended;
      return /asked to condense this planning conversation/.test(message)
        ? { kind: 'message', text: '<conversation_summary>\nThe parser plan is half drafted; the planner waits on the user\'s pick of a streaming API.\n</conversation_summary>', researchLog: [] }
        : { kind: 'message', text: 'ok', researchLog: [] };
    }),
    hasActiveConversation: () => true,
    reset: vi.fn(),
    compactions: () => compactions,
  } as unknown as IAiService;
  const state = { plan };
  const checks = fakePlanChanges({ tasks: () => state.plan.tasks, runners: () => ['claude-code'], catalog: () => ({ modelsByRunner: {} }) });
  const host: PlannerConversationHost = {
    plan: () => state.plan,
    goal: () => 'build me a parser',
    aiService: () => ai,
    onProgress: vi.fn(),
    opening: vi.fn().mockResolvedValue({ runners: ['claude-code'], modelsByRunner: {}, fs: {} }),
    catalog: () => ({ runners: ['claude-code'], models: {}, modes: {}, autonomousDefault: true }),
    assignmentScope: () => ({ enabledRunners: ['claude-code'], allowlist: {} }),
    autorun: () => false,
    tasks: () => state.plan.tasks,
    startWaits: () => [],
    liveOutput: () => null,
    isExecuting: () => false,
    mutate: (op, notify) => {
      if (!op()) return null;
      notify?.();
      return state.plan;
    },
    broadcast: vi.fn(),
    broadcastPlan: vi.fn(),
    planChanges: checks.planChanges,
    notice: vi.fn(),
    usageLimit: vi.fn((said: TurnFailure) => ({ text: said.message, resendAt: null })),
    contextPaused: vi.fn((details) => ({ ...details, at: new Date().toISOString(), inputs: [] })),
    adoptTasks: vi.fn((tasks) => tasks.length),
    capturePrd: vi.fn(),
    turnAborted: vi.fn(),
  };
  const conversation = new PlannerConversation(host, options);
  /** The next turn records `inputs` while it runs, keeping what the call answered. */
  const recordsDuring = (inputs: RecordChange['entries']) => {
    const answer: { value?: Awaited<ReturnType<PlannerConversation['recordFromTool']>> } = {};
    during.push(async () => { answer.value = conversation.recordFromTool({ entries: inputs }, conversation.currentTurnId); });
    return answer;
  };
  return { conversation, host, state, sent, during, ai, checks, recordsDuring, compact: () => { compactions++; } };
}

describe('the planner records as it goes', () => {
  it('binds the plans below a child with a person\'s whole sentences, an ellipsis between them included', async () => {
    const { conversation, host, during } = planner(longPlan());
    host.subplanner = () => true;
    during.push(async () => {
      expect(conversation.recordFromTool({ entries: [{ kind: 'constraint', text: 'Keep it small. ... Log nothing.' }] }, conversation.currentTurnId)).toMatchObject({ ok: true });
    });
    await conversation.reply('Keep it small. It may be slow. Log nothing.', { wakeUps: [PERSON_SPOKE] });

    expect(conversation.bindingRecord().map(({ text }) => text)).toEqual(['Keep it small. ... Log nothing.']);
  });

  it('keeps each entry on the plan, where the turn that made it was asked, and shows the plan again', async () => {
    const { conversation, state, host, recordsDuring } = planner(longPlan());
    const answer = recordsDuring([
      { kind: 'decision', text: 'Use a SAX-style streaming parser', why: 'the user wants streaming' },
      { kind: 'constraint', text: 'Never add a runtime dependency.' },
    ]);

    await conversation.reply('Go with streaming then.');

    expect(answer.value).toMatchObject({ ok: true, added: [{ id: 'D1' }, { id: 'C1' }] });
    expect(state.plan.decisionRecord).toEqual([
      expect.objectContaining({ id: 'D1', kind: 'decision', at: 6, why: 'the user wants streaming' }),
      expect.objectContaining({ id: 'C1', kind: 'constraint', at: 6, text: 'Never add a runtime dependency.' }),
    ]);
    expect(state.plan.conversationHistory![6].content).toBe('Go with streaming then.');
    expect(host.broadcastPlan).toHaveBeenCalled();
  });

  it('takes a constraint the open turn\'s own message states, before that message lands', async () => {
    const { conversation, state, recordsDuring } = planner(longPlan());
    const answer = recordsDuring([{ kind: 'constraint', text: 'Keep it under 500 lines.' }]);

    await conversation.reply('Keep it under 500 lines.');

    expect(answer.value).toMatchObject({ ok: true });
    expect(state.plan.decisionRecord?.[0].text).toBe('Keep it under 500 lines.');
  });

  it('records nothing for a turn that is not open', () => {
    const { conversation, state } = planner(longPlan());

    expect(conversation.recordFromTool({ entries: [{ kind: 'question', text: 'Which API?' }] }, 'turn-gone')).toEqual({ ok: false, errors: [expect.stringMatching(/turn/i)] });
    expect(state.plan.decisionRecord).toBeUndefined();
  });

  it('refuses a batch whole, saving none of it', async () => {
    const { conversation, state, recordsDuring } = planner(longPlan());
    const answer = recordsDuring([{ kind: 'question', text: 'Which API?' }, { kind: 'decision', text: 'SAX' }]);

    await conversation.reply('carry on');

    expect(answer.value).toEqual({ ok: false, errors: ['Entry 2: a decision needs its why.'] });
    expect(state.plan.decisionRecord).toBeUndefined();
  });

  it('keeps no secret\'s value in the record (ADR-0061 P1)', async () => {
    const key = fakeSecret('openrouter');
    const { conversation, state, recordsDuring } = planner(longPlan(), { heldSecrets: () => [{ name: 'OPENROUTER_API_KEY', value: key }] });
    recordsDuring([{ kind: 'decision', text: `Read ${key} from the environment`, why: 'never inline it' }]);

    await conversation.reply('carry on');

    expect(state.plan.decisionRecord?.[0].text).toBe('Read [secret held as OPENROUTER_API_KEY] from the environment');
  });
});

describe('the record as the planner is told it', () => {
  const saved = [
    entry('D1', 'decision', 'Use a SAX-style streaming parser', 4, 'the user wants streaming'),
    entry('C1', 'constraint', 'Never add a runtime dependency.', 2),
  ];

  it('goes whole into a fresh context once, then only as what changed', async () => {
    const { conversation, sent, recordsDuring } = planner(longPlan(saved));

    await conversation.reply('first');
    recordsDuring([{ kind: 'rejected', text: 'A DOM parser', why: 'it holds the whole file' }]);
    await conversation.reply('second');
    await conversation.reply('third');

    expect(sent[0]).toContain([
      '<decision_record>',
      'Decisions:',
      '- D1: Use a SAX-style streaming parser. Why: the user wants streaming',
      'Constraints, in the user\'s words:',
      '- C1: "Never add a runtime dependency."',
      '</decision_record>',
    ].join('\n'));
    // What the planner recorded itself it was answered with; nothing is told back.
    for (const later of sent.slice(1)) expect(later).not.toMatch(/<decision_record/);
  });

  it('goes whole again once the backend compacted the context it was told in', async () => {
    const { conversation, sent, compact } = planner(longPlan(saved));

    await conversation.reply('first');
    compact();
    await conversation.reply('second');

    expect(sent[1]).toContain('<decision_record>');
  });
});

describe('a checkpoint seeds the next context with the record', () => {
  const saved = [
    entry('Q1', 'question', 'Which streaming API?', 2),
    entry('C1', 'constraint', 'Never add a runtime dependency.', 2),
    entry('D1', 'decision', 'Stream with a pull parser', 4, 'the user asked for streaming'),
    entry('R1', 'rejected', 'A DOM parser', 4, 'it holds the whole file'),
  ];

  it('restates the record, the constraints verbatim, then where things stand', async () => {
    const { conversation, state, sent } = planner(longPlan(saved));

    await conversation.compact();

    const checkpoint = state.plan.conversationHistory!.at(-1)!;
    expect(checkpoint.checkpoint).toMatchObject({ trigger: 'manual', record: 4 });
    expect(checkpoint.content).toContain([
      '<decision_record>',
      'Decisions:',
      '- D1: Stream with a pull parser. Why: the user asked for streaming',
      'Constraints, in the user\'s words:',
      '- C1: "Never add a runtime dependency."',
      'Rejected:',
      '- R1: A DOM parser. Why: it holds the whole file',
      'Open questions:',
      '- Q1: Which streaming API?',
      '</decision_record>',
      '',
      'Where we are:',
      'The parser plan is half drafted; the planner waits on the user\'s pick of a streaming API.',
    ].join('\n'));
    // The summary is asked for beside the record, so it need not restate it.
    const asked = sent.find((message) => /asked to condense/.test(message));
    expect(asked).toContain('- C1: "Never add a runtime dependency."');
    expect(asked).toMatch(/restated whole beside your summary\. Repeat, reword or list nothing it holds/);
  });

  it('is what the next context holds of the record: only what came after is told', async () => {
    const { conversation, state, sent, recordsDuring } = planner(longPlan(saved));

    await conversation.compact();
    await conversation.reply('next');
    recordsDuring([{ kind: 'decision', text: 'Use the pull parser from the standard library', why: 'no new dependency', supersedes: 'Q1' }]);
    await conversation.reply('and then');
    await conversation.reply('one more');
    await conversation.compact();
    await conversation.reply('after the second');

    // The cleanup and the summary came first.
    expect(sent[2]).not.toMatch(/<decision_record/);
    const second = state.plan.conversationHistory!.at(-3)!;
    expect(second.checkpoint).toMatchObject({ record: 5 });
    expect(second.content).toContain('- D2: Use the pull parser from the standard library. Why: no new dependency');
    expect(second.content).not.toContain('Which streaming API?');
    expect(sent.at(-1)).not.toMatch(/<decision_record/);
  });

  it('keeps today\'s notice when the record is empty', async () => {
    const { conversation, state } = planner(longPlan());

    await conversation.compact();

    const checkpoint = state.plan.conversationHistory!.at(-1)!;
    expect(checkpoint.content).not.toContain('Where we are:');
    expect(checkpoint.checkpoint).not.toHaveProperty('record');
  });
});

describe('a checkpoint opens with a cleanup of the record', () => {
  const saved = [
    entry('Q1', 'question', 'Which streaming API?', 2),
    entry('C1', 'constraint', 'Never add a runtime dependency.', 2),
    entry('D1', 'decision', 'Stream with a pull parser', 4, 'the user asked for streaming'),
    entry('D2', 'decision', 'Pull parser from the standard library', 4, 'no new dependency'),
    entry('D3', 'decision', 'Released v1', 4, 'it was ready'),
  ];
  const cleanupTurn = /This turn has one job, before the summary: clean up the decision record/;
  const NOTICE = [
    '<decision_record>',
    'Decisions:',
    '- D1: Stream with a pull parser. Why: the user asked for streaming',
    '- D2: Pull parser from the standard library. Why: no new dependency',
    '- D3: Released v1. Why: it was ready',
    'Constraints, in the user\'s words:',
    '- C1: "Never add a runtime dependency."',
    'Open questions:',
    '- Q1: Which streaming API?',
    '</decision_record>',
    '',
    'Where we are:',
    'The parser plan is half drafted',
  ].join('\n');
  const checkpointOf = (state: { plan: LegacyPlanState }) => state.plan.conversationHistory!.filter((m) => m.kind === 'compaction').at(-1)!;

  it('shows the live record with its size and budget, then summarises what is left', async () => {
    const { conversation, state, sent, during } = planner(longPlan(saved));
    let answer: unknown;
    during.push(async () => {
      expect(conversation.cleaningRecord).toBe(true);
      answer = conversation.recordFromTool({
        entries: [{ kind: 'decision', text: 'Stream with the standard library\'s pull parser', why: 'streaming, and no new dependency', supersedes: ['D1', 'D2', 'Q1'] }],
        retire: [{ id: 'D3', reason: 'the release is out' }],
      }, undefined);
    });

    await conversation.compact();

    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatch(cleanupTurn);
    expect(sent[0]).toMatch(/holds 5 live entries, about \d+ tokens as told; its budget is 4000/);
    expect(sent[0]).toContain('- D3: Released v1. Why: it was ready');
    expect(answer).toMatchObject({ ok: true, added: [{ id: 'D4' }], retired: ['D3'] });
    expect(conversation.cleaningRecord).toBe(false);
    for (const later of [sent[1], checkpointOf(state).content]) {
      expect(later).toContain('- D4: Stream with the standard library\'s pull parser. Why: streaming, and no new dependency');
      expect(later).toContain('- C1: "Never add a runtime dependency."');
      expect(later).not.toMatch(/Released v1|Which streaming API\?|- D1:|- D2:/);
    }
    expect(checkpointOf(state).checkpoint).toMatchObject({ record: 6, retired: 1 });
  });

  it('writes today\'s notice when the cleanup throws, fails, or changes nothing', async () => {
    const outcomes: Array<() => Promise<ConversationTurn>> = [
      async () => { throw new Error('the agent died'); },
      async () => ({ kind: 'message', text: 'usage limit reached', failed: true, researchLog: [] } as ConversationTurn),
      async () => ({ kind: 'message', text: 'nothing to do', researchLog: [] }),
    ];
    for (const outcome of outcomes) {
      const { conversation, state, sent, ai } = planner(longPlan(structuredClone(saved)));
      vi.mocked(ai.continueConversation).mockImplementationOnce(async (message) => { sent.push(message); return outcome(); });

      await conversation.compact();

      expect(sent[0]).toMatch(cleanupTurn);
      expect(checkpointOf(state).content).toContain(NOTICE);
      expect(state.plan.decisionRecord).toEqual(saved);
      expect(checkpointOf(state).checkpoint).not.toHaveProperty('retired');
    }
  });

  it('gives up on a cleanup past its time, whose late call changes nothing', async () => {
    vi.useFakeTimers();
    try {
      const { conversation, state, ai, sent } = planner(longPlan(structuredClone(saved)));
      vi.mocked(ai.continueConversation).mockImplementationOnce((message) => { sent.push(message); return new Promise(() => undefined); });
      // The live context the hung turn may still hold is dropped, so the summary replays the transcript.
      vi.mocked(ai.startConversation).mockImplementation(async () => { throw new Error('not replayed in this fake'); });

      const compacted = conversation.compact();
      await vi.advanceTimersByTimeAsync(CLEANUP_LIMITS.timeoutMs);
      await compacted;

      expect(ai.reset).toHaveBeenCalled();
      expect(conversation.recordFromTool({ retire: [{ id: 'D3', reason: 'late' }] }, undefined)).toMatchObject({ ok: false });
      expect(checkpointOf(state).content).toContain(NOTICE);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops with the compaction, leaving the conversation as it was', async () => {
    const { conversation, state, during } = planner(longPlan(structuredClone(saved)));
    during.push(async () => { conversation.stopTurn(); });

    await expect(conversation.compact()).rejects.toThrow('The planner turn was stopped.');

    expect(state.plan.conversationHistory).toHaveLength(6);
    expect(state.plan.decisionRecord).toEqual(saved);
  });

  it('closes no constraint by the very message it came from', async () => {
    const plan = longPlan([entry('C1', 'constraint', 'JSON only', 2)]);
    plan.conversationHistory![0].content = 'build me a parser. JSON only, or more formats?';
    const { conversation, state, during } = planner(plan);
    let answer: unknown;
    during.push(async () => { answer = conversation.recordFromTool({ entries: [{ kind: 'constraint', text: 'Never add a runtime dependency.', supersedes: 'C1' }] }, undefined); });

    await conversation.compact();

    expect(answer).toMatchObject({ ok: false });
    expect(checkpointOf(state).content).toContain('- C1: "JSON only"');
  });

  it('counts a message as the turn\'s own when a wake-up landed ahead of it', async () => {
    // Recorded in the turn that opened with the wake-up at 6: its entries carry that index, the user's words the next.
    const plan = longPlan([entry('C1', 'constraint', 'Keep it small', 6)]);
    const at = '2026-01-01T00:00:07Z';
    plan.conversationHistory!.push(
      { role: 'user', content: 'Task 1 finished.', timestamp: at, kind: 'wake_up' },
      { role: 'user', content: 'Keep it small. Log nothing.', timestamp: at },
      { role: 'assistant', content: 'Noted.', timestamp: at },
    );
    const { conversation, during } = planner(plan);
    const answers: unknown[] = [];
    const supersede = (text: string) => async () => { answers.push(conversation.recordFromTool({ entries: [{ kind: 'constraint', text, supersedes: 'C1' }] }, conversation.currentTurnId)); };
    during.push(supersede('Log nothing.'), supersede('It may grow now.'));

    await conversation.reply('go on');
    await conversation.reply('It may grow now.');

    expect(answers).toEqual([expect.objectContaining({ ok: false }), expect.objectContaining({ ok: true })]);
  });

  it('lets the message sent after a turn that threw replace what that turn recorded, though it lands in the same place', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:01:00Z') });
    try {
      const { conversation, state, during } = planner(longPlan());
      const answers: unknown[] = [];
      const record = (change: RecordChange) => { answers.push(conversation.recordFromTool(change, conversation.currentTurnId)); };
      during.push(async () => {
        vi.setSystemTime(new Date('2026-01-01T00:01:05Z'));
        record({ entries: [{ kind: 'constraint', text: 'Write no YAML.' }] });
        // The turn's own message, stamped as it opened, is no later one.
        record({ entries: [{ kind: 'constraint', text: 'Log nothing.', supersedes: 'C1' }] });
        throw new Error('socket hang up');
      });
      await expect(conversation.reply('Write no YAML. Log nothing.')).rejects.toThrow('socket hang up');
      expect(state.plan.conversationHistory).toHaveLength(6);

      vi.setSystemTime(new Date('2026-01-01T00:02:00Z'));
      during.push(async () => { record({ entries: [{ kind: 'constraint', text: 'Write YAML as well.', supersedes: 'C1' }] }); });
      await conversation.reply('Changed my mind. Write YAML as well.');

      expect(answers).toEqual([expect.objectContaining({ ok: true }), expect.objectContaining({ ok: false }), expect.objectContaining({ ok: true })]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not asked for a record in which nothing stands', async () => {
    const { conversation, sent } = planner(longPlan());
    await conversation.compact();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/asked to condense/);
  });

  it('tells a replay from an older checkpoint what was retired since', async () => {
    const { conversation, sent, during } = planner(longPlan(structuredClone(saved)));
    await conversation.compact();
    during.push(async () => { conversation.recordFromTool({ retire: [{ id: 'D3', reason: 'the release is out' }] }, conversation.currentTurnId); });
    await conversation.reply('It shipped.');
    conversation.reset();
    await conversation.reply('Next?');

    expect(sent.at(-1)).toContain('<decision_record_changes>\n- retired D3: the release is out\n</decision_record_changes>');
  });

  it('tells a replay that what its checkpoint restates was superseded, though the superseding entry was retired', async () => {
    const { conversation, state, sent, during } = planner(longPlan([entry('D1', 'decision', 'Use Mongo', 4, 'fast')]));
    await conversation.compact();
    during.push(async () => { conversation.recordFromTool({ entries: [{ kind: 'decision', text: 'Use Postgres', why: 'transactions', supersedes: 'D1' }] }, conversation.currentTurnId); });
    await conversation.reply('Postgres then.');
    during.push(async () => { conversation.recordFromTool({ retire: [{ id: 'D2', reason: 'the host app stores it' }] }, conversation.currentTurnId); });
    await conversation.reply('Store nothing ourselves.');
    conversation.reset();
    await conversation.reply('Next?');

    expect(checkpointOf(state).content).toContain('- D1: Use Mongo');
    expect(sent.at(-1)).toContain('<decision_record_changes>\n- closed D1: superseded by D2, since retired: the host app stores it\n</decision_record_changes>');
  });
});

describe('a record past its budget', () => {
  const big = (from: number) => Array.from({ length: 20 }, (_, i) => ({ kind: 'question' as const, text: `${from + i} ${'x'.repeat(590)}` }));

  it('refuses nothing, says so once, and is due again after the next checkpoint', async () => {
    const { conversation, state, recordsDuring } = planner(longPlan());
    const answers = [big(0), big(20), big(40)].map((entries) => recordsDuring(entries));

    for (let turn = 0; turn < answers.length; turn++) await conversation.reply('go on');

    expect(answers.map(({ value }) => value?.ok && value.overBudget === true)).toEqual([false, true, false]);
    expect(state.plan.decisionRecord).toHaveLength(60);
    expect(state.plan.decisionRecordOverBudget).toBe(true);
    await conversation.compact();
    expect(state.plan).not.toHaveProperty('decisionRecordOverBudget');
  });
});

describe('the record through a fork or a rewind', () => {
  it('carries all of it into a fork, and only what came before the rewound message', () => {
    const record = [entry('Q1', 'question', 'Which streaming API?', 2), entry('D1', 'decision', 'Pull parser', 4, 'streaming')];
    const { conversation } = planner(longPlan(record));

    expect(conversation.clone().decisionRecord).toEqual(record);
    expect(conversation.cloneBefore(4).dialogue.decisionRecord).toEqual([record[0]]);
  });
});

describe('a constraint against the message it came from', () => {
  const SOURCE = 'Keep it small. Log nothing.';
  const says = (text: string, over: Partial<Extract<ConversationTurn, { kind: 'message' }>> = {}): ConversationTurn => ({ kind: 'message', text, researchLog: [], ...over });
  type Planner = ReturnType<typeof planner>;

  /** How the turn that recorded the constraint ended, and whether its message is in the transcript after it. */
  const ENDS: Record<string, { lands: boolean; end: (p: Planner) => ConversationTurn | void }> = {
    completed: { lands: true, end: () => says('Noted.') },
    stopped: { lands: false, end: ({ conversation }) => { conversation.stopTurn(); throw Object.assign(new Error('Request was aborted.'), { name: 'AbortError' }); } },
    'a provider error': { lands: false, end: () => { throw new Error('socket hang up'); } },
    'a usage limit': { lands: false, end: () => says("You've hit your usage limit", { failed: true, usageLimit: {} }) },
    'a context pause': { lands: false, end: () => { throw new PlannerContextExhaustedError('vendor/model', true); } },
    // A harness planner hands back what it had said, which lands.
    'a harness planner stopped': { lands: true, end: ({ conversation }) => { conversation.stopTurn(); return says('Noted, so'); } },
  };

  /** What came next, the words the planner then quotes against the constraint, and whether they close it. */
  const NEXT: Record<string, { send: (p: Planner) => Promise<unknown>; quote: string; accepted: boolean }> = {
    'the same message again': { send: ({ conversation }) => conversation.reply(SOURCE), quote: 'Log nothing.', accepted: false },
    'a correction': { send: ({ conversation }) => conversation.reply('Changed my mind. It may grow.'), quote: 'It may grow.', accepted: true },
    'a correction repeating the constraint': { send: ({ conversation }) => conversation.reply('I said "Keep it small." Changed my mind, it may grow.'), quote: 'Changed my mind, it may grow.', accepted: true },
    'a correction with the constraint\'s message as a line of its own': { send: ({ conversation }) => conversation.reply(`${SOURCE}\nBut tests may be long.`), quote: `${SOURCE} But tests may be long.`, accepted: true },
    'an unrelated message': { send: ({ conversation }) => conversation.reply('Which file holds the parser?'), quote: 'Log nothing.', accepted: false },
    'a wake-up': { send: ({ conversation }) => conversation.reply('', { wakeUps: ['Task 1 finished.'], wakeUp: { readBudget: 1, refused: () => undefined } }), quote: 'Log nothing.', accepted: false },
  };

  const supersede = (quote: string): RecordChange => ({ entries: [{ kind: 'constraint', text: quote, supersedes: 'C1' }] });
  const replace = (quote: string): RecordChange => ({ retire: [{ id: 'C1', cause: 'replaced', reason: `they said "${quote}"` }] });
  const CLOSES: Record<string, { change: (quote: string) => RecordChange; cleanup?: true }> = {
    superseded: { change: supersede },
    'retired as replaced': { change: replace },
    'superseded in a cleanup': { change: supersede, cleanup: true },
    'retired as replaced in a cleanup': { change: replace, cleanup: true },
  };

  const cases = Object.keys(ENDS).flatMap((ended) => Object.keys(NEXT).flatMap((next) => Object.keys(CLOSES).map((closed) => ({ ended, next, closed, outcome: NEXT[next].accepted ? 'accepted' : 'refused' }))));

  it.each(cases)('recorded in a turn that ended: $ended; then $next; $closed: $outcome', async ({ ended, next, closed }) => {
    const p = planner(longPlan());
    const { conversation, state, during } = p;
    during.push(async () => {
      expect(conversation.recordFromTool({ entries: [{ kind: 'constraint', text: 'Keep it small.' }] }, conversation.currentTurnId)).toMatchObject({ ok: true });
      return ENDS[ended].end(p);
    });
    await conversation.reply(SOURCE).catch(() => undefined);
    expect(state.plan.conversationHistory!.some((m) => m.content === SOURCE)).toBe(ENDS[ended].lands);

    const { send, quote, accepted } = NEXT[next];
    const { change, cleanup } = CLOSES[closed];
    let answer: unknown;
    const close = async () => { answer = conversation.recordFromTool(change(quote), conversation.currentTurnId); };
    during.push(cleanup ? undefined : close);
    await send(p);
    if (cleanup) {
      during.push(close);
      await conversation.compact();
    }

    expect(answer).toMatchObject({ ok: accepted });
    expect(standingRecord(state.plan.decisionRecord!).some(({ id }) => id === 'C1')).toBe(!accepted);
  });

  it('knows each of several messages the turn joined, though a change landed them before the turn failed', async () => {
    const { conversation, state, during, checks } = planner(longPlan());
    checks.rules.mockReturnValueOnce(passed());
    const answers: unknown[] = [];
    during.push(async () => {
      expect(await conversation.commitFromTool({ kind: 'task_ops', ops: [{ op: 'remove', taskId: '#9' }] }, conversation.currentTurnId)).toMatchObject({ ok: true });
      answers.push(conversation.recordFromTool({ entries: [{ kind: 'constraint', text: 'Keep it small.' }] }, conversation.currentTurnId));
      throw new Error('socket hang up');
    });
    await expect(conversation.reply({ text: 'Log nothing.\nKeep it small.', skills: [], messages: ['Log nothing.', 'Keep it small.'] })).rejects.toThrow('socket hang up');
    expect(state.plan.conversationHistory!.some((m) => m.content === 'Log nothing.\nKeep it small.')).toBe(true);
    during.push(async () => { answers.push(conversation.recordFromTool(supersede('Log nothing.'), conversation.currentTurnId)); });
    await conversation.reply('Log nothing.');

    expect(answers).toMatchObject([{ ok: true }, { ok: false }]);
  });

  it('stays known in a fork and after a rewind that brings the constraint back', async () => {
    const { conversation, during } = planner(longPlan());
    const does = (change: RecordChange) => async () => { expect(conversation.recordFromTool(change, conversation.currentTurnId)).toMatchObject({ ok: true }); };
    during.push(does({ entries: [{ kind: 'constraint', text: 'Keep it small.' }] }), does(supersede('It may grow.')));
    await conversation.reply(SOURCE);
    await conversation.reply('It may grow.');
    expect(conversation.clone().decisionRecord).toMatchObject([{ id: 'C1', source: { at: 6 } }, { id: 'C2', source: { at: 8 } }]);

    const { dialogue } = conversation.cloneBefore(8);
    const fork = planner({ ...longPlan(), ...dialogue });
    let answer: unknown;
    fork.during.push(async () => { answer = fork.conversation.recordFromTool(supersede('Log nothing.'), fork.conversation.currentTurnId); });
    await fork.conversation.reply(SOURCE);

    expect(answer).toMatchObject({ ok: false });
    expect(standingRecord(fork.state.plan.decisionRecord!)).toMatchObject([{ id: 'C1' }]);
  });

  it.each(Object.keys(CLOSES))('recorded in a failed turn after a rewind to a message a wake-up rode with; then a correction, quoted a turn later; %s: accepted', async (closed) => {
    const original = planner(longPlan());
    await original.conversation.reply('Carry on.', { wakeUps: ['Task 1 finished.'] });
    const { dialogue } = original.conversation.cloneBefore(7);
    expect(dialogue.conversationHistory!.at(-1)).toMatchObject({ kind: 'wake_up' });
    const { conversation, during } = planner({ ...longPlan(), ...dialogue });
    const answers: unknown[] = [];
    const { change, cleanup } = CLOSES[closed];
    const does = (asked: RecordChange) => async () => { answers.push(conversation.recordFromTool(asked, conversation.currentTurnId)); };
    during.push(async () => {
      await does({ entries: [{ kind: 'constraint', text: 'Keep it small.' }] })();
      throw new Error('socket hang up');
    });
    await expect(conversation.reply(SOURCE)).rejects.toThrow('socket hang up');
    // Its own message sent again still closes nothing, in that place or the next.
    during.push(does(change('Log nothing.')));
    await conversation.reply('Changed my mind. It may grow.');
    during.push(does(change('Log nothing.')), does(change('It may grow.')));
    await conversation.reply(SOURCE);
    if (cleanup) await conversation.compact();
    else await conversation.reply('Please update the record.');

    expect(answers).toMatchObject([{ ok: true }, { ok: false }, { ok: false }, { ok: true }]);
  });
});
