import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LegacyPlanState } from '../../models/Task';
import type { ConversationTurn } from '../AiService';
import { live, type RecordChange } from '../decisionRecord';
import type { PlannerToolHandler } from '../mcp';
import { PlannerContextExhaustedError } from '../plannerContextBudget';
import { serializePlan, surfacePlan } from '../SessionMessage';
import { closeSessions, makeSession, scriptedPlanner, testWorkspace, type PlannerTurn } from './sessionTestKit';

/**
 * A constraint and the message it came from (ADR-0067), through the session:
 * the queue that sends a message again after a usage limit or a context pause
 * is the real one.
 */
beforeEach(() => { vi.useFakeTimers({ now: new Date('2026-10-25T10:00:00Z'), toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(async () => {
  await closeSessions();
  vi.useRealTimers();
});

const HOUR = 60 * 60_000;
const limited = (): ConversationTurn => ({ kind: 'message', text: "You've hit your usage limit", researchLog: [], failed: true, usageLimit: { resetsAt: new Date(Date.now() + HOUR).toISOString() } });
const said = (text: string): ConversationTurn => ({ kind: 'message', text, researchLog: [] });

const constraint = (text: string, supersedes?: string): RecordChange => ({ entries: [{ kind: 'constraint', text, ...(supersedes ? { supersedes } : {}) }] });
const replaced = (quote: string): RecordChange => ({ retire: [{ id: 'C1', cause: 'replaced', reason: `they said "${quote}"` }] });

/** A session two exchanges in, whose further turns are `turns`; `closing` keeps whether each later change was accepted. */
async function planning(turns: PlannerTurn[]) {
  const planner = scriptedPlanner([async () => said('Which formats?'), async () => said('Noted.'), ...turns]);
  const session = makeSession({ aiService: planner.service });
  await session.startPlanning('build me a parser', ['claude-code']);
  await session.continueConversation('JSON');
  const standing = () => live(session.planState!.decisionRecord ?? []).map(({ text }) => text);
  return { session, planner, standing };
}

const accepted: boolean[] = [];
beforeEach(() => { accepted.length = 0; });
const record = async (tools: PlannerToolHandler, change: RecordChange) => {
  const reply = await tools.record!(change as Parameters<NonNullable<PlannerToolHandler['record']>>[0], { signal: new AbortController().signal });
  accepted.push(!reply.isError);
};
const recordsThen = (text: string, end: () => ConversationTurn): PlannerTurn => async (tools) => { await record(tools, constraint(text)); return end(); };
const closes = (...changes: RecordChange[]): PlannerTurn => async (tools) => { for (const change of changes) await record(tools, change); };
const paused = (): never => { throw new PlannerContextExhaustedError('vendor/model', true); };

describe('a message Ordewell sends again closes no constraint it states', () => {
  it('after a usage limit, in its own turn or in the cleanup before a /compact', async () => {
    const attempts = [constraint('Log nothing.', 'C1'), replaced('Log nothing.')];
    const { session, planner, standing } = await planning([recordsThen('Keep it small.', limited), closes(...attempts), closes(...attempts)]);

    await session.continueConversation('Keep it small. Log nothing.');
    expect(session.planState!.conversationHistory!.at(-1)).toMatchObject({ kind: 'error' });
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    await vi.waitFor(() => expect(session.planState!.pendingTurns).toEqual([]));
    expect(session.planState!.conversationHistory!.filter((m) => m.content === 'Keep it small. Log nothing.')).toHaveLength(1);
    // The fake summarises nothing: only the cleanup before it is of interest.
    await session.compactConversation().catch(() => undefined);

    expect(planner.asked.some((text) => /clean up the decision record/.test(text))).toBe(true);
    expect(accepted).toEqual([true, false, false, false, false]);
    expect(standing()).toEqual(['Keep it small.']);
  });

  it('after the user retries a planner paused on its context', async () => {
    const { session, standing } = await planning([recordsThen('Keep it small.', paused), closes(constraint('Log nothing.', 'C1'), replaced('Log nothing.'))]);

    await session.continueConversation('Keep it small. Log nothing.');
    expect(session.planState!.plannerContextPause).toBeDefined();
    await session.retryPlannerCompaction();

    expect(accepted).toEqual([true, false, false]);
    expect(standing()).toEqual(['Keep it small.']);
  });

  it('with what the user sent meanwhile, whose words alone do', async () => {
    const { session, standing } = await planning([recordsThen('Keep it small.', limited), closes(constraint('Log nothing.', 'C1'), constraint('It may grow.', 'C1'))]);

    await session.continueConversation('Keep it small. Log nothing.');
    await session.continueConversation('Changed my mind. It may grow.');
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    await vi.waitFor(() => expect(session.planState!.pendingTurns).toEqual([]));

    expect(session.planState!.conversationHistory!.at(-2)!.content).toBe('Keep it small. Log nothing.\n\nChanged my mind. It may grow.');
    expect(accepted).toEqual([true, false, true]);
    expect(standing()).toEqual(['It may grow.']);
  });

  it('after a restart, the message still waiting', async () => {
    const { session } = await planning([recordsThen('Keep it small.', limited)]);
    await session.continueConversation('Keep it small. Log nothing.');
    const saved = JSON.parse(JSON.stringify(session.planState)) as LegacyPlanState;

    const planner = scriptedPlanner([closes(constraint('Log nothing.', 'C1'), constraint('It may grow.', 'C1'))]);
    const reopened = makeSession({ aiService: planner.service });
    reopened.loadPlan(saved, 'build me a parser', testWorkspace, { persist: false });
    await reopened.continueConversation('It may grow.');
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    await vi.waitFor(() => expect(reopened.planState!.pendingTurns).toEqual([]));

    expect(accepted).toEqual([true, false, true]);
    expect(live(reopened.planState!.decisionRecord!).map(({ text }) => text)).toEqual(['It may grow.']);
  });

  it('of several queued together, whichever of them is sent again, and by whom', async () => {
    let answering = (): void => undefined;
    const { session, standing } = await planning([
      () => new Promise<void>((resolve) => { answering = resolve; }),
      recordsThen('Keep it small.', limited),
      async (tools) => { await record(tools, constraint('Log nothing.', 'C1')); throw new Error('socket hang up'); },
      closes(constraint('Log nothing.', 'C1')),
    ]);

    const busy = session.continueConversation('Think it over.');
    await vi.waitFor(() => expect(session.isPlannerBusy).toBe(true));
    session.queuePrompt('Log nothing.');
    session.queuePrompt('Keep it small.');
    answering();
    await busy;
    await vi.waitFor(() => expect(session.planState!.plannerResend).toBeDefined());
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    await vi.waitFor(() => expect(session.planState!.pendingTurns).toEqual([]));
    // Told its turn failed, the user sends one of the two again by hand.
    await session.continueConversation('Log nothing.');

    expect(accepted).toEqual([true, false, false]);
    expect(standing()).toEqual(['Keep it small.']);
  });
});

describe('a correction closes the constraint of a turn that threw', () => {
  it('though it repeats the constraint\'s own words', async () => {
    for (const change of [constraint('write YAML as well.', 'C1'), replaced('write YAML as well.')]) {
      accepted.length = 0;
      const { session } = await planning([recordsThen('Write no YAML.', () => { throw new Error('401 no'); }), closes(change)]);

      await expect(session.continueConversation('Write no YAML.')).rejects.toThrow('401 no');
      await session.continueConversation('I said "Write no YAML." Changed my mind. write YAML as well.');

      expect(accepted).toEqual([true, true]);
    }
  });
});

describe('the mark of the message a constraint came from', () => {
  it('stays on the saved plan, and reaches neither the planner nor a surface', async () => {
    const { session, planner } = await planning([recordsThen('Keep it small.', () => said('Noted.'))]);
    await session.continueConversation('Keep it small. Log nothing.');
    const saved = session.planState!.decisionRecord![0];
    expect(saved.source).toEqual({ at: 4, messages: [{ chars: 27, hash: expect.stringMatching(/^[0-9a-f]{16}$/) }] });

    await session.compactConversation().catch(() => undefined);

    const { hash } = saved.source!.messages[0];
    expect(planner.asked.at(-1)).toContain('- C1: "Keep it small."');
    expect(planner.asked.join('\n')).not.toContain(hash);
    for (const { decisionRecord } of [surfacePlan(session.planState!), serializePlan(session.planState!)]) {
      expect(decisionRecord).toMatchObject([{ id: 'C1', text: 'Keep it small.' }]);
      expect(decisionRecord![0]).not.toHaveProperty('source');
    }
  });
});
