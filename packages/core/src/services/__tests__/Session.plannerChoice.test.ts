import { afterEach, describe, expect, it } from 'vitest';
import type { LegacyPlanState } from '../../models/Task';
import { surfacePlan } from '../SessionMessage';
import { closeSessions, makeSession, saves, testWorkspace } from './sessionTestKit';

// The session holds its own planner choice and saves it with its plan
// (ADR-0085); its host seeds it and reads it.

function plan(extra: Partial<LegacyPlanState> = {}): LegacyPlanState {
  return { status: 'draft', runners: ['claude-code'], generatedAt: '2026-12-01T10:00:00.000Z', lastUpdated: '2026-12-01T10:00:00.000Z', tasks: [], ...extra };
}

const lastSaved = (session: ReturnType<typeof makeSession>): LegacyPlanState | undefined => saves(session).mock.calls.at(-1)?.[0];

afterEach(() => closeSessions());

describe('a session\'s own planner choice', () => {
  it('is saved with the plan, and kept out of what a surface is sent', () => {
    const session = makeSession({ sessionId: 's1' });
    session.loadPlan(plan(), 'build it', testWorkspace, { sessionId: 's1' });

    session.choosePlanner({ provider: 'google', model: 'gemini-2.5-pro', effort: 'low' });

    expect(lastSaved(session)?.planner).toEqual({ provider: 'google', model: 'gemini-2.5-pro', effort: 'low' });
    expect(session.plannerChoice()).toEqual({ provider: 'google', model: 'gemini-2.5-pro', effort: 'low' });
    expect(surfacePlan(session.planState!)).not.toHaveProperty('planner');
  });

  it('is restored from a saved plan, and one saved without it keeps what the host seeded', () => {
    const restored = makeSession({ sessionId: 's1' });
    restored.choosePlanner({ provider: 'openrouter', model: 'openrouter/auto' });
    restored.loadPlan(plan({ planner: { provider: 'codex', model: 'gpt-5-codex' } }), 'build it', testWorkspace, { sessionId: 's1' });
    expect(restored.plannerChoice()).toEqual({ provider: 'codex', model: 'gpt-5-codex' });

    const older = makeSession({ sessionId: 's2' });
    older.choosePlanner({ provider: 'openrouter', model: 'openrouter/auto' });
    older.loadPlan(plan(), 'build it', testWorkspace, { sessionId: 's2' });
    expect(older.plannerChoice()).toEqual({ provider: 'openrouter', model: 'openrouter/auto' });
  });

  it('reads past a saved choice that names no planner', () => {
    const session = makeSession({ sessionId: 's1' });
    session.loadPlan(plan({ planner: { provider: 'no-such-planner', model: 'x' } as unknown as LegacyPlanState['planner'] }), 'build it', testWorkspace, { sessionId: 's1' });

    expect(session.plannerChoice()).toBeUndefined();
  });

  it('never goes with this session into another session\'s plan loaded in its place', () => {
    const session = makeSession();
    session.loadPlan(plan({ planner: { provider: 'google', model: 'gemini-2.5-pro' } }), 'build it', testWorkspace, { sessionId: 'first' });

    session.loadPlan(plan(), 'build that', testWorkspace, { sessionId: 'second' });

    expect(session.plannerChoice()).toBeUndefined();
  });

  it('goes with the conversation into a fork and a rewind, which plan with it rather than the default', () => {
    const session = makeSession({ sessionId: 's1' });
    session.loadPlan(plan({ conversationHistory: [
      { role: 'user', content: 'build it', timestamp: '2026-12-01T10:00:01.000Z' },
      { role: 'assistant', content: 'Planned.', timestamp: '2026-12-01T10:00:02.000Z' },
      { role: 'user', content: 'add tests', timestamp: '2026-12-01T10:00:03.000Z' },
      { role: 'assistant', content: 'Added.', timestamp: '2026-12-01T10:00:04.000Z' },
    ] }), 'build it', testWorkspace, { sessionId: 's1' });
    session.choosePlanner({ provider: 'google', model: 'gemini-2.5-pro', effort: 'low' });

    const fork = session.forkConversation();
    const forked = saves(session).mock.calls.find(([, , , id]) => id === fork.sessionId)?.[0];
    expect(forked?.planner).toEqual({ provider: 'google', model: 'gemini-2.5-pro', effort: 'low' });

    const rewound = session.rewindConversation(session.rewindTargets().at(-1)!.index);
    expect(saves(session).mock.calls.find(([, , , id]) => id === rewound.sessionId)?.[0].planner).toEqual({ provider: 'google', model: 'gemini-2.5-pro', effort: 'low' });
  });
});
