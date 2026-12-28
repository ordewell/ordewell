import { describe, expect, it, vi } from 'vitest';
import type { ConversationCompactionHost } from '../budgetedChat';
import { restateOnAnswer } from '../restateOnAnswer';
import type { PlannerToolHandler } from '../mcp/tools';
import { AUTORUN_OFF, AUTORUN_ON } from '../PlanPrompts';
import type { ConversationTurn, IAiService } from '../AiService';
import { pinChanges, type BoardEntry } from '../../models/Board';
import type { DecisionRecordEntry, LegacyPlanState, SkillLoad, Task } from '../../models/Task';
import { BoundFromAbove } from '../BoundFromAbove';
import { PlannerConversation, type PlannerConversationHost, type PlannerConversationOptions } from '../PlannerConversation';
import type { RecordChange } from '../decisionRecord';
import { fakePlanChanges } from './planChangesTestKit';
import type { TurnFailure } from '../runnerExit';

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
  const state = { plan, autorun: false, live: false };
  const tools: { host?: Pick<ConversationCompactionHost, 'restate'> } = {};
  const ai = {
    startConversation: vi.fn(async (req: { initialMessage: string; compaction: typeof tools.host }): Promise<ConversationTurn> => {
      tools.host = req.compaction;
      state.live = true;
      sent.push(req.initialMessage);
      const ended = await during.shift()?.();
      return ended ?? { kind: 'message', text: 'ok', researchLog: [] };
    }),
    continueConversation: vi.fn(async (message: string): Promise<ConversationTurn> => {
      sent.push(message);
      const ended = await during.shift()?.();
      if (ended) return ended;
      return /asked to condense this planning conversation/.test(message)
        ? { kind: 'message', text: '<conversation_summary>\nThe parser plan is half drafted; the planner waits on the user\'s pick of a streaming API.\n</conversation_summary>', researchLog: [] }
        : { kind: 'message', text: 'ok', researchLog: [] };
    }),
    hasActiveConversation: () => state.live,
    conversationMatchesConfig: () => true,
    reset: vi.fn(() => { state.live = false; }),
    plannerToolsAttached: () => true,
    compactions: () => compactions,
  } as unknown as IAiService;
  const checks = fakePlanChanges({ tasks: () => state.plan.tasks, runners: () => ['claude-code'], catalog: () => ({ modelsByRunner: {} }) });
  const host: PlannerConversationHost = {
    plan: () => state.plan,
    goal: () => 'build me a parser',
    aiService: () => ai,
    onProgress: vi.fn(),
    opening: vi.fn().mockResolvedValue({ runners: ['claude-code'], modelsByRunner: {}, fs: {} }),
    catalog: () => ({ runners: ['claude-code'], models: {}, modes: {}, autonomousDefault: true }),
    assignmentScope: () => ({ enabledRunners: ['claude-code'], allowlist: {} }),
    autorun: () => state.autorun,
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
  return { conversation, host, state, sent, during, ai, checks, recordsDuring, tools, compact: () => { compactions++; } };
}

function task(id: string, order: number, title: string): Task {
  return {
    id, order, title, description: '', prompt: '', type: 'ai', status: 'pending', dependencies: [], assignedModel: null, assignedRunner: 'claude-code', subtasks: [], createdAt: '2026-01-01T00:00:00Z',
  } as unknown as Task;
}

const saved = [entry('C1', 'constraint', 'Never add a runtime dependency.', 2)];

/** A planner on a plan of two tasks and a constraint, whose agent compacts its own context. */
function withPlan() {
  const plan = longPlan(saved);
  plan.tasks = [task('t1', 1, 'Write the lexer'), task('t2', 2, 'Write the parser')];
  const kit = planner(plan);
  const ran: string[] = [];
  const long = { text: '' };
  /** Moved on by hand: calls made at one instant are one round's. */
  const clock = { now: 1_000 };
  let handler: PlannerToolHandler | undefined;
  /** Ordewell's tools as the agent is served them, once a conversation is open. */
  const call = async (name: keyof PlannerToolHandler, caller?: { subagent: true }) => {
    // One for the conversation, as its token serves it.
    handler ??= restateOnAnswer({
      editPlan: async () => { ran.push('editPlan'); return { text: 'edited' }; },
      taskQuery: async () => { ran.push('taskQuery'); return { text: 'read' }; },
      taskOutput: async () => ({ text: long.text }),
      stopTask: async () => { ran.push('stopTask'); return { text: 'stopped' }; },
    }, kit.tools.host, () => clock.now);
    const run = handler[name] as (args: unknown, context: unknown) => Promise<{ text: string; isError?: boolean }>;
    return run({}, { signal: new AbortController().signal, ...(caller ? { caller } : {}) });
  };
  return { ...kit, ran, long, clock, call };
}

/* The line on another session's run is in no transcript, so a context that lost it is owed it again (ADR-0057 R7). */
describe('a planner told of another session\'s run', () => {
  const overlapping = () => {
    const kit = planner(longPlan());
    const fresh: boolean[] = [];
    kit.host.overlapLine = async (asFresh) => {
      fresh.push(asFresh);
      return asFresh ? { text: 'another session', told: () => undefined } : undefined;
    };
    return { ...kit, fresh };
  };

  it('is owed it again once its own chat condensed the history that held it, and not for pruned tool results', async () => {
    const { conversation, during, tools, ai, fresh, compact } = overlapping();
    ai.condenseContext = vi.fn();
    await conversation.reply('One.');
    // A tool result pruned: every message is still there.
    compact();
    await conversation.reply('Two.');
    // A size estimate asks for the note and sends none of it.
    during.push(async () => { tools.host!.restate({ landed: true, rounds: false }); });
    await conversation.reply('Three.');
    during.push(async () => { tools.host!.restate({ landed: true, rounds: false })!.sent(); });
    await conversation.reply('Four.');
    await conversation.reply('Five.');
    await conversation.reply('Six.');
    expect(fresh).toEqual([true, false, false, false, true, false]);
  });

  it('is owed it again where the turn that carried it failed', async () => {
    const { conversation, during, fresh } = overlapping();
    during.push(async () => ({ kind: 'message', text: 'No answer.', failed: true, researchLog: [] }));
    await conversation.reply('One.');
    await conversation.reply('Two.');
    await conversation.reply('Three.');
    expect(fresh).toEqual([true, true, false]);
  });
});

describe('a harness planner whose agent compacts its context in the middle of a turn', () => {
  it('is told the plan and the record on the next answer of a tool, once', async () => {
    const { conversation, during, compact, call } = withPlan();
    const replies: string[] = [];
    during.push(async () => {
      replies.push((await call('taskQuery')).text);
      compact();
      replies.push((await call('taskQuery')).text, (await call('taskQuery')).text);
    });

    await conversation.reply('Go on.');

    expect(replies[0]).toBe('read');
    expect(replies[1]).toMatch(/^read\n\n\[Context note from Ordewell\]/);
    expect(replies[1]).toContain('<current_plan>\n#1 id=t1 "Write the lexer"');
    expect(replies[1]).toContain('- C1: "Never add a runtime dependency."');
    expect(replies[1]).toContain('edit_plan');
    expect(replies[2]).toBe('read');
  });

  it('is not sent them again by the next turn, which sends only what changed', async () => {
    const { conversation, during, sent, state, compact, call } = withPlan();
    during.push(async () => { compact(); await call('taskQuery'); });
    await conversation.reply('Go on.');
    state.plan.tasks[0].status = 'completed';

    await conversation.reply('And now?');

    expect(sent[1]).not.toContain('<current_plan>\n');
    expect(sent[1]).not.toContain('<decision_record>');
    expect(sent[1]).toMatch(/<plan_changes>\n#1 id=t1 "Write the lexer" \[completed\]/);
  });

  it('runs no change to the plan made without them: it is asked to make the call again, which then runs once', async () => {
    const { conversation, during, compact, call, ran, clock } = withPlan();
    const replies: Array<{ text: string; isError?: boolean }> = [];
    during.push(async () => {
      compact();
      replies.push(await call('editPlan'), await call('editPlan'));
      expect(ran).toEqual([]);
      clock.now += 2_000;
      replies.push(await call('editPlan'));
    });

    await conversation.reply('Go on.');

    expect(replies[0]).toMatchObject({ isError: true, text: expect.stringMatching(/^Not run, and nothing was changed[\s\S]*Never add a runtime dependency/) });
    // Made beside the first, before the planner could have read its answer.
    expect(replies[1]).toMatchObject({ isError: true, text: expect.stringMatching(/^Not run, and nothing was changed: another call of this round/) });
    expect(replies[2]).toEqual({ text: 'edited' });
    expect(ran).toEqual(['editPlan']);
  });

  it('holds up no stop, and gives the note to no subagent', async () => {
    const { conversation, during, compact, call, ran } = withPlan();
    const replies: string[] = [];
    during.push(async () => {
      compact();
      replies.push((await call('taskQuery', { subagent: true })).text, (await call('stopTask')).text);
    });

    await conversation.reply('Go on.');

    expect(replies[0]).toBe('read');
    expect(replies[1]).toMatch(/^stopped\n\n\[Context note/);
    expect(ran).toEqual(['taskQuery', 'stopTask']);
  });

  it('waits for a shorter answer than one the note would push past what the agent reads', async () => {
    const { conversation, during, compact, call, long } = withPlan();
    const replies: string[] = [];
    during.push(async () => {
      compact();
      long.text = 'x'.repeat(59_500);
      replies.push((await call('taskOutput')).text, (await call('taskQuery')).text);
    });

    await conversation.reply('Go on.');

    expect(replies[0]).toBe('x'.repeat(59_500));
    expect(replies[1]).toContain('<current_plan>');
  });

  it('is shown the plan as it stands when it is said, not as the turn opened', async () => {
    const { conversation, during, state, compact, call } = withPlan();
    let reply = '';
    during.push(async () => {
      compact();
      state.plan.tasks[1].status = 'skipped';
      reply = (await call('taskQuery')).text;
    });

    await conversation.reply('Go on.');

    expect(reply).toContain('"Write the parser" [skipped]');
    expect(reply).not.toContain('"Write the parser" [pending]');
  });

  it('is told again that autorun was switched, which its prompt does not say', async () => {
    const { conversation, during, sent, state, compact, call } = withPlan();
    await conversation.reply('Go on.');
    state.autorun = true;
    let reply = '';
    during.push(async () => { compact(); reply = (await call('taskQuery')).text; });
    await conversation.reply('Next.');
    await conversation.reply('And?');
    compact();
    await conversation.reply('And now?');

    expect(sent[1]).toContain(AUTORUN_ON);
    expect(reply).toContain(AUTORUN_ON);
    // The note told it: the next turn does not.
    expect(sent[2]).not.toContain(AUTORUN_ON);
    expect(sent[3]).toContain(AUTORUN_ON);
  });

  it('is told that a change was undone, though a compaction came between', async () => {
    const { conversation, sent, state, compact } = withPlan();
    await conversation.reply('Go on.');
    state.autorun = true;
    await conversation.reply('Next.');
    compact();
    state.autorun = false;
    await conversation.reply('And now?');

    expect(sent[2]).toContain(AUTORUN_OFF);
  });

  it('counts a note as told only where the turn lands', async () => {
    const { conversation, during, sent, state, compact, call } = withPlan();
    await conversation.reply('Go on.');
    state.autorun = true;
    during.push(async () => {
      compact();
      expect((await call('taskQuery')).text).toContain(AUTORUN_ON);
      throw new Error('the agent went away');
    });
    await expect(conversation.reply('Next.')).rejects.toThrow();

    await conversation.reply('And now?');

    expect(sent[2]).toContain(AUTORUN_ON);
    expect(sent[2]).toContain('<current_plan>\n');
  });

  it('names the skills it loaded, whose text the compaction may have dropped', async () => {
    const { conversation, during, compact, call } = withPlan();
    let reply = '';
    during.push(async () => {
      conversation.recordPlannerSkill({ name: 'tdd', invokedBy: 'planner', source: 'workspace', path: '/skills/tdd/SKILL.md', content: 'Red, then green.' } as SkillLoad);
      expect((await call('taskQuery')).text).toBe('read');
      compact();
      reply = (await call('taskQuery')).text;
    });

    await conversation.reply('Go on.');

    expect(reply).toMatch(/no longer in your context: tdd\. Load one again with load_skill/);
    expect(reply).not.toContain('Red, then green.');
  });

  it("names Ordewell's own rules among them only to a planner that can load them again", async () => {
    const said = async (setUp: (kit: ReturnType<typeof withPlan>) => void) => {
      const kit = withPlan();
      kit.host.rules = () => ['delegation-rules'];
      kit.during.push(async () => {
        kit.conversation.recordPlannerSkill({ name: 'delegation-rules', invokedBy: 'planner', source: 'ordewell', path: 'built into Ordewell', content: 'Protect the contract.' });
      });
      await kit.conversation.reply('Go on.');
      kit.compact();
      setUp(kit);
      await kit.conversation.reply('And now?');
      return kit.sent[1];
    };

    expect(await said(() => {})).toMatch(/no longer in your context: delegation-rules\. Load one again with load_skill/);
    // Subplanners were turned off: load_skill refuses the name, and no user can send the text.
    expect(await said((kit) => { kit.host.rules = () => []; })).not.toContain('delegation-rules');
    // An API planner reads all of it in its instructions, and has no load_skill.
    expect(await said((kit) => { kit.ai.plannerToolsAttached = () => false; })).not.toContain('delegation-rules');
  });
});

describe('a subplanner whose agent compacts in the middle of a turn (ADR-0057 R12)', () => {
  const WORDS = 'Never touch the billing API.';
  /** Beside the plan and the record, the user's words as the board above holds them. */
  function bound() {
    const kit = withPlan();
    const pin: BoardEntry = { type: 'pin', title: WORDS, said: 'C1', node: 'root', id: 1, by: { node: 'root' }, at: '2026-11-01T00:00:00.000Z' };
    const heard = new Set<string>();
    const above = new BoundFromAbove({
      board: () => ({ above: (held) => ({ ...pinChanges([pin], held, heard), endedWithout: [] }), heardPins: (refs) => refs.forEach((ref) => heard.add(ref)) }),
      given: () => undefined, goal: () => '', goalTold: () => undefined, handoffs: () => '', tasks: () => [],
    }, undefined, () => kit.ai.compactions!());
    kit.host.above = () => above;
    return { ...kit, above };
  }
  const times = (text: string) => text.split(WORDS).length - 1;

  it('is told what binds it from above in the same note, once, and by neither its report nor its next turn', async () => {
    const { conversation, during, sent, compact, call, above } = bound();
    const replies: string[] = [];
    during.push(async () => {
      compact();
      replies.push((await call('taskQuery')).text, (await call('taskQuery')).text, above.unread() ?? '');
    });

    await conversation.reply('Go on.');
    await conversation.reply('And now?');

    expect(sent.map(times)).toEqual([1, 0]);
    expect(replies.map(times)).toEqual([1, 0, 0]);
    expect(replies[0]).toMatch(/\[Context note from Ordewell\][\s\S]*<current_plan>/);
  });

  it('is not told in the note what the refusal of its report just said', async () => {
    const { conversation, during, compact, call, above } = bound();
    let refused = '';
    let reply = '';
    during.push(async () => {
      compact();
      refused = above.unread() ?? '';
      reply = (await call('taskQuery')).text;
    });

    await conversation.reply('Go on.');

    expect(times(refused)).toBe(1);
    expect(times(reply)).toBe(0);
    expect(reply).toContain('- C1: "Never add a runtime dependency."');
  });

  it('makes no change to a plan without them, though it holds no task and no record yet', async () => {
    const { conversation, during, state, compact, call, ran } = bound();
    state.plan.tasks = [];
    delete state.plan.decisionRecord;
    let reply: { text: string; isError?: boolean } = { text: '' };
    during.push(async () => {
      compact();
      reply = await call('editPlan');
    });

    await conversation.reply('Go on.');

    expect(reply).toMatchObject({ isError: true, text: expect.stringMatching(/^Not run, and nothing was changed[\s\S]*Never touch the billing API/) });
    expect(ran).toEqual([]);
  });

  it('is told them again where the turn that carried the note failed', async () => {
    const { conversation, during, sent, compact, call } = bound();
    during.push(async () => {
      compact();
      await call('taskQuery');
      throw new Error('the agent went away');
    });
    await expect(conversation.reply('Go on.')).rejects.toThrow();

    await conversation.reply('And now?');

    expect(times(sent[1])).toBe(1);
  });
});

describe('a turn that fails after a compaction', () => {
  it('leaves the next turn to say the older record whole', async () => {
    const { conversation, during, sent, compact } = withPlan();
    await conversation.reply('first');
    compact();
    during.push(async () => { throw new Error('the agent went away'); });
    await expect(conversation.reply('second')).rejects.toThrow();

    await conversation.reply('third');

    expect(sent[2]).toContain('- C1: "Never add a runtime dependency."');
  });
});
