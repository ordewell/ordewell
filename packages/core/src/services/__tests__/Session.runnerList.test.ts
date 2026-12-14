import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DiscoveredModel, LegacyPlanState } from '../../models/Task';
import type { SessionRuntimeSettings } from '../createSession';
import { surfacePlan } from '../SessionMessage';
import { sameRunnerList, sessionRunnerListOf } from '../sessionRunnerList';
import { closeSessions, makeSession, saves, testWorkspace } from './sessionTestKit';
import { CALL, SUBMIT, childTask, removeRepos, taskOf, tree } from './delegationTestKit';

// The session holds its own enabled-runner list and saves it with its plan
// (ADR-0086); its host seeds it, and with none it follows the host's default.

function plan(extra: Partial<LegacyPlanState> = {}): LegacyPlanState {
  return { status: 'draft', runners: ['claude-code'], generatedAt: '2026-12-01T10:00:00.000Z', lastUpdated: '2026-12-01T10:00:00.000Z', tasks: [], ...extra };
}

const lastSaved = (session: ReturnType<typeof makeSession>): LegacyPlanState | undefined => saves(session).mock.calls.at(-1)?.[0];

function models(...ids: string[]): DiscoveredModel[] {
  return ids.map((modelId) => ({ modelId, modelLabel: modelId, variants: [] }));
}

/** A session whose host default enables both runners, as the settings file would. */
function onDefault(defaults: SessionRuntimeSettings = { enabledRunners: ['claude-code', 'codex'] }, sessionId = 's1') {
  return makeSession({
    sessionId,
    aiService: {
      startConversation: vi.fn().mockResolvedValue({ kind: 'message', text: 'What should it do?', researchLog: [] }),
      continueConversation: vi.fn().mockResolvedValue({ kind: 'message', text: 'ok', researchLog: [] }),
      hasActiveConversation: () => true,
    },
    modelResolver: {
      modelsForRunners: vi.fn(async (runners: string[]) => Object.fromEntries(runners.map((r) => [r, models(`${r}-model`)]))),
    },
    settings: () => defaults,
  });
}

afterEach(() => closeSessions());
afterEach(removeRepos);

describe('sessionRunnerListOf', () => {
  it('reads a saved list of runner ids, once each, in order', () => {
    expect(sessionRunnerListOf(['codex', 'claude-code', 'codex'])).toEqual(['codex', 'claude-code']);
    expect(sessionRunnerListOf([])).toEqual([]);
  });

  it('reads past a value that is not a list of ids, which then opens on the default', () => {
    expect(sessionRunnerListOf(undefined)).toBeUndefined();
    expect(sessionRunnerListOf('codex')).toBeUndefined();
    expect(sessionRunnerListOf({ codex: true })).toBeUndefined();
    expect(sessionRunnerListOf(['codex', 7])).toBeUndefined();
  });

  it('compares two lists as sets', () => {
    expect(sameRunnerList(['codex', 'claude-code'], ['claude-code', 'codex'])).toBe(true);
    expect(sameRunnerList(['codex'], ['codex', 'claude-code'])).toBe(false);
    expect(sameRunnerList([], [])).toBe(true);
  });
});

describe('a session\'s own enabled-runner list', () => {
  it('is saved with the plan, and kept out of what a surface is sent', () => {
    const session = makeSession({ sessionId: 's1' });
    session.loadPlan(plan(), 'build it', testWorkspace, { sessionId: 's1' });

    session.chooseRunners(['codex', 'claude-code']);

    expect(lastSaved(session)?.enabledRunners).toEqual(['codex', 'claude-code']);
    expect(session.enabledRunnerList()).toEqual(['codex', 'claude-code']);
    expect(surfacePlan(session.planState!)).not.toHaveProperty('enabledRunners');
  });

  it('is undefined until it is chosen, and written at the first save of a session with no plan yet', async () => {
    const session = onDefault();
    expect(session.enabledRunnerList()).toBeUndefined();

    session.chooseRunners(['claude-code']);
    await session.startPlanning('build it');

    expect(lastSaved(session)?.enabledRunners).toEqual(['claude-code']);
  });

  it('is restored from a saved plan, and one saved before it existed keeps what the host seeded', () => {
    const restored = makeSession({ sessionId: 's1' });
    restored.chooseRunners(['claude-code']);
    restored.loadPlan(plan({ enabledRunners: ['codex'] }), 'build it', testWorkspace, { sessionId: 's1' });
    expect(restored.enabledRunnerList()).toEqual(['codex']);

    const older = makeSession({ sessionId: 's2' });
    older.chooseRunners(['claude-code', 'opencode']);
    older.loadPlan(plan(), 'build it', testWorkspace, { sessionId: 's2' });
    expect(older.enabledRunnerList()).toEqual(['claude-code', 'opencode']);

    const unseeded = makeSession({ sessionId: 's3' });
    unseeded.loadPlan(plan(), 'build it', testWorkspace, { sessionId: 's3' });
    expect(unseeded.enabledRunnerList()).toBeUndefined();
  });

  it('never goes with this session into another session\'s plan loaded in its place', () => {
    const session = makeSession();
    session.loadPlan(plan({ enabledRunners: ['codex'] }), 'build it', testWorkspace, { sessionId: 'first' });

    session.loadPlan(plan(), 'build that', testWorkspace, { sessionId: 'second' });

    expect(session.enabledRunnerList()).toBeUndefined();
  });

  it('goes with the conversation into a fork and a rewind', () => {
    const session = makeSession({ sessionId: 's1' });
    session.loadPlan(plan({ conversationHistory: [
      { role: 'user', content: 'build it', timestamp: '2026-12-01T10:00:01.000Z' },
      { role: 'assistant', content: 'Planned.', timestamp: '2026-12-01T10:00:02.000Z' },
      { role: 'user', content: 'add tests', timestamp: '2026-12-01T10:00:03.000Z' },
      { role: 'assistant', content: 'Added.', timestamp: '2026-12-01T10:00:04.000Z' },
    ] }), 'build it', testWorkspace, { sessionId: 's1' });
    session.chooseRunners(['codex']);

    const fork = session.forkConversation();
    expect(saves(session).mock.calls.find(([, , , id]) => id === fork.sessionId)?.[0].enabledRunners).toEqual(['codex']);

    const rewound = session.rewindConversation(session.rewindTargets().at(-1)!.index);
    expect(saves(session).mock.calls.find(([, , , id]) => id === rewound.sessionId)?.[0].enabledRunners).toEqual(['codex']);
  });

  it('is what the session offers, over the host default, and the default again while it holds none', async () => {
    const session = onDefault();
    await session.startPlanning('build it', ['claude-code']);
    expect((await session.liveCatalog()).runners).toEqual(['claude-code', 'codex']);

    session.chooseRunners(['claude-code']);

    expect((await session.liveCatalog()).runners).toEqual(['claude-code']);
  });

  it('can be dropped, so the session follows the host default again and saves no list', async () => {
    const session = onDefault();
    session.loadPlan(plan({ enabledRunners: ['codex'] }), 'build it', testWorkspace, { sessionId: 's1' });
    expect((await session.liveCatalog()).runners).toEqual(['codex']);

    session.chooseRunners(undefined);

    expect(session.enabledRunnerList()).toBeUndefined();
    expect(lastSaved(session)).not.toHaveProperty('enabledRunners');
    expect((await session.liveCatalog()).runners).toEqual(['claude-code', 'codex']);
  });

  it('decides the runners a first turn plans for, and refuses a goal naming one it has off though the default has it on', async () => {
    const session = onDefault();
    session.chooseRunners(['claude-code']);

    await expect(session.startPlanning('build it', ['codex'])).rejects.toThrow('None of the requested runners are enabled');
    const started = await session.startPlanning('build it');

    expect(started.runners).toEqual(['claude-code']);
  });

  it('tells the planner on its next turn of a runner this session switched off, and its task still on it, though the default has it on', async () => {
    const continueConversation = vi.fn().mockResolvedValue({ kind: 'message', text: 'ok', researchLog: [] });
    const session = makeSession({
      sessionId: 's1',
      aiService: { continueConversation, hasActiveConversation: () => true, startConversation: vi.fn() },
      modelResolver: { modelsForRunners: vi.fn().mockResolvedValue({ 'claude-code': models('claude-opus-4'), codex: models('gpt-5') }) },
      settings: () => ({ enabledRunners: ['claude-code', 'codex'] }),
    });
    session.loadPlan(plan({
      runners: ['claude-code', 'codex'],
      tasks: [{ id: 't1', order: 1, title: 'Write the thing', description: 'd', prompt: 'p', type: 'ai', status: 'pending', dependencies: [], assignedRunner: 'codex', assignedModel: { modelId: 'gpt-5', modelLabel: 'gpt-5' }, subtasks: [] }],
    }), 'goal', testWorkspace, { persist: false });
    await session.continueConversation('first');

    session.chooseRunners(['claude-code']);
    await session.continueConversation('go on');

    const told = String(continueConversation.mock.calls[1][0]);
    expect(told).toContain('<runners_changed>');
    expect(told).toMatch(/switched off: codex/i);
    expect(told).toContain('#1 "Write the thing" (Codex is switched off)');
  });
});

describe('a child plan is held to its root session\'s list, not the default (ADR-0056 M3)', () => {
  const DONE = CALL({ status: 'done', summary: 'Done.', commit: { subject: 'Do it' } });
  const submitting = (replies: { text: string; isError?: boolean }[], tasks: unknown[], first?: () => void) => async (tools: Parameters<ReturnType<typeof SUBMIT>>[0]) => {
    first?.();
    replies.push(await tools.submitPlan!({ tasks: tasks as never }, { signal: new AbortController().signal }));
  };
  const on = (assignedRunner: string) => ({ ...childTask('a', 1), assignedRunner });

  it('refuses a runner the root session has off when its task was carved, though the default has it on', async () => {
    const replies: { text: string; isError?: boolean }[] = [];
    const { parent } = tree(
      [submitting(replies, [on('codex')]), submitting(replies, [on('claude-code')]), DONE],
      { settings: { enabledRunners: ['claude-code', 'codex'] } },
    );
    parent.chooseRunners(['claude-code']);
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(replies).toHaveLength(2), { timeout: 30_000 });

    expect(replies[0].isError).toBe(true);
    expect(replies[0].text).toMatch(/codex/);
    expect(replies[1].isError).toBeFalsy();
    await vi.waitFor(() => expect(taskOf(parent, 'd')?.status).toBe('completed'), { timeout: 30_000 });
    parent.destroy();
  });

  it('reads a narrowing of the root session\'s list made while it plans', async () => {
    const replies: { text: string; isError?: boolean }[] = [];
    const { parent } = tree(
      [submitting(replies, [on('codex')], () => parent.chooseRunners(['claude-code'])), submitting(replies, [on('claude-code')]), DONE],
      { settings: { enabledRunners: ['claude-code', 'codex'] } },
    );
    parent.chooseRunners(['claude-code', 'codex']);
    await parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(replies).toHaveLength(2), { timeout: 30_000 });

    expect(replies[0].isError).toBe(true);
    expect(replies[0].text).toMatch(/codex/);
    await vi.waitFor(() => expect(taskOf(parent, 'd')?.status).toBe('completed'), { timeout: 30_000 });
    parent.destroy();
  });
});
