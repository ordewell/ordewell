import { getEventListeners } from 'events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTask, type LegacyPlanState } from '../../models/Task';
import type { ConversationTurn } from '../AiService';
import type { IConfig } from '../../interfaces/IConfig';
import { detectInstalledPlanner, recordInstalledPlanner, recordedInstalledPlanner, resetInstalledPlanner } from '../InstalledPlanner';
import { PlannerTurnDiscardedError, PlannerTurnStoppedError } from '../PlannerConversation';
import { PlannerNotReadyError } from '../plannerReadiness';
import { recordedRunnerAuth, recordRunnerAuth, resetRunnerAuth, signedOutFromFailure } from '../runnerAuth';
import { CLAUDE_CODE_MANIFEST } from '../../plugins/builtin/claude-code.manifest';
import { CURSOR_AGENT_MANIFEST } from '../../plugins/builtin/cursor-agent.manifest';
import { ModelResolver } from '../ModelResolver';
import type { AcpClientImpl } from '../ModelDiscovery';
import type { RunnerRegistry } from '../../plugins/RunnerRegistry';
import type { SessionDeps, SessionSignIn } from '../createSession';
import { childSessionDeps, type ChildSpec } from '../NodePosition';
import { RunnerInstallation } from '../RunnerInstallation';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';
import type { SessionMessage } from '../SessionMessage';
import { fakeConfig, makeSession, testWorkspace } from './sessionTestKit';
import { recordingRunner } from './supervisorTestKit';

/**
 * The one gate every planner turn passes before it opens (ADR-0009): it waits
 * for the installed-planner probe, then judges the planner in use at that
 * moment, and a refusal never costs the user the message it held up.
 */

/** No AI_PROVIDER and no vendor key: the planner is whatever the probe records, openrouter until it answers. */
function keylessConfig(): IConfig {
  const config = fakeConfig({ getProviderApiKey: () => '', orchestratorModel: '', planningModel: '' });
  Object.defineProperty(config, 'aiProvider', { get: () => recordedInstalledPlanner() ?? 'openrouter' });
  return config;
}

/** A probe whose answer the test gives: Claude Code is usable or not, every other agent never is. */
function heldProbe() {
  let answer!: (usable: boolean) => void;
  const claude = new Promise<{ usable: boolean }>((resolve) => { answer = (usable) => resolve({ usable }); });
  void detectInstalledPlanner({ plannerUsability: async (runner) => (runner === 'claude-code' ? claude : { usable: false }) });
  return { answer };
}

const prose = (text: string): ConversationTurn => ({ kind: 'message', text, researchLog: [] });

/**
 * A planner that records which provider each turn was taken on. Like the real
 * openrouter transport, it throws when asked to plan with no key.
 */
function recordingPlanner(config: IConfig) {
  const providers: string[] = [];
  const aiService = {
    startConversation: vi.fn(),
    hasActiveConversation: () => true,
    continueConversation: vi.fn(async (message: string) => {
      if (config.aiProvider === 'openrouter' && !config.getProviderApiKey('openrouter')) throw new Error('OpenRouter API key not configured');
      providers.push(config.aiProvider);
      return prose(message.includes('<conversation_summary>') ? '<conversation_summary>Built it.</conversation_summary>' : 'Done.');
    }),
    reset: vi.fn(),
  };
  return { aiService, providers };
}

function savedPlan(pending: string[] = []): LegacyPlanState {
  const now = new Date().toISOString();
  return {
    tasks: [
      createTask({ id: 't1', order: 1, title: 'First', prompt: 'do first', assignedRunner: 'claude-code' }),
      createTask({ id: 't2', order: 2, title: 'Second', prompt: 'do second', assignedRunner: 'claude-code' }),
    ],
    generatedAt: now,
    status: 'approved',
    runners: ['claude-code'],
    lastUpdated: now,
    conversationHistory: [
      { role: 'user', content: 'build it', timestamp: '2026-10-11T00:00:00Z' },
      { role: 'assistant', content: 'Plan generated with 2 tasks.', timestamp: '2026-10-11T00:00:01Z', kind: 'plan_generated' },
      { role: 'user', content: 'keep it small', timestamp: '2026-10-11T00:00:02Z' },
      { role: 'assistant', content: 'Noted.', timestamp: '2026-10-11T00:00:03Z' },
      { role: 'user', content: 'and typed', timestamp: '2026-10-11T00:00:04Z' },
      { role: 'assistant', content: 'Noted.', timestamp: '2026-10-11T00:00:05Z' },
    ],
    pendingTurns: pending.map((text, i) => ({ id: `turn-${i + 1}`, source: 'user', text, timestamp: '2026-10-11T00:00:02Z' })),
  };
}

const pendingTexts = (plan: LegacyPlanState | null) => (plan?.pendingTurns ?? []).map((t) => t.text);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  resetInstalledPlanner();
  resetRunnerAuth();
});

describe('what a turn at the gate tells the surfaces', () => {
  function session() {
    const config = keylessConfig();
    const { aiService } = recordingPlanner(config);
    const heard: SessionMessage[] = [];
    const held = makeSession({ aiService, config, broadcast: (m) => heard.push(m) });
    held.loadPlan(savedPlan(), 'build it', testWorkspace, { persist: false });
    const told = () => heard.flatMap((m) => (m.type === 'planner_detection' ? [m.waiting ? 'waiting' : 'answered'] : m.type === 'planner_turn_started' ? ['turn'] : []));
    return { held, aiService, told };
  }

  it('says it waits on the probe, and has asked no planner, until the probe answers', async () => {
    const env = session();
    const probe = heldProbe();

    const turn = env.held.continueConversation('next step');
    await settle();

    expect(env.told()).toEqual(['waiting']);
    expect(env.held.plannerDetection()).toEqual({ type: 'planner_detection', waiting: true });
    expect(env.aiService.continueConversation).not.toHaveBeenCalled();

    probe.answer(true);
    await turn;

    expect(env.told()).toEqual(['waiting', 'answered', 'turn']);
    expect(env.held.plannerDetection()).toEqual({ type: 'planner_detection', waiting: false });
  });

  it('says so once for all that wait, and ends with the probe, not with a Stop', async () => {
    const env = session();
    const probe = heldProbe();

    const stop = new AbortController();
    const compacted = env.held.compactConversation(stop.signal).catch((err: unknown) => err);
    await settle();
    stop.abort();
    expect(await compacted).toBeInstanceOf(PlannerTurnStoppedError);
    const reply = env.held.continueConversation('next step');
    await settle();

    expect(env.told()).toEqual(['waiting']);

    probe.answer(true);
    await reply;

    expect(env.told()).toEqual(['waiting', 'answered', 'turn']);
  });

  it('lets a turn on choices the user made through while an agent never answers the probe, and holds one on a guess', async () => {
    heldProbe();
    let made = false;
    const config = keylessConfig();
    Object.defineProperty(config, 'aiProvider', { get: () => (made ? 'codex' : 'openrouter') });
    const { aiService, providers } = recordingPlanner(config);
    const held = makeSession({ aiService, config, choicesMade: () => made });
    held.loadPlan(savedPlan(), 'build it', testWorkspace, { persist: false });

    const stop = new AbortController();
    const waiting = held.compactConversation(stop.signal).catch((err: unknown) => err);
    await settle();
    expect(providers).toEqual([]);
    stop.abort();
    await waiting;

    made = true;
    await held.continueConversation('next step');
    expect(providers).toEqual(['codex']);
  });

  it('says nothing of a turn the gate lets through at once', async () => {
    recordInstalledPlanner('claude-code');
    const env = session();

    await env.held.continueConversation('next step');

    expect(env.told()).toEqual(['turn']);
  });
});

describe('a restored message', () => {
  it('stays idle when the probe answers, then goes with the next user message', async () => {
    const config = keylessConfig();
    const { aiService, providers } = recordingPlanner(config);
    const probe = heldProbe();
    const session = makeSession({ config, aiService });

    session.loadPlan(savedPlan(['rename task 1']), 'build it', testWorkspace);
    await settle();
    expect(aiService.continueConversation).not.toHaveBeenCalled();
    expect(pendingTexts(session.planState)).toEqual(['rename task 1']);

    probe.answer(true);
    await settle();
    expect(providers).toEqual([]);
    await session.continueConversation('go on');
    await vi.waitFor(() => expect(providers).toEqual(['claude-code']));
    await vi.waitFor(() => expect(pendingTexts(session.planState)).toEqual([]));
  });
});

describe('a restored message', () => {
  it('stays queued silently on load, and reports a missing planner only when the user sends', async () => {
    const config = keylessConfig();
    const { aiService } = recordingPlanner(config);
    const probe = heldProbe();
    const notices: string[] = [];
    const session = makeSession({ config, aiService, onNotice: (n) => notices.push(n.message) });

    session.loadPlan(savedPlan(['rename task 1']), 'build it', testWorkspace);
    probe.answer(false);
    await settle();
    expect(notices).toEqual([]);
    await expect(session.continueConversation('try now')).rejects.toBeInstanceOf(PlannerNotReadyError);
    await vi.waitFor(() => expect(notices.some((n) => n.includes('/planner'))).toBe(true));

    expect(aiService.continueConversation).not.toHaveBeenCalled();
    expect(pendingTexts(session.planState)).toEqual(['rename task 1']);
    expect(notices.join('\n')).toContain('rename task 1');

    recordInstalledPlanner('claude-code');
    await session.continueConversation('and add tests');
    expect(aiService.continueConversation).toHaveBeenCalledTimes(1);
    expect(aiService.continueConversation.mock.calls[0][0]).toMatch(/rename task 1[\s\S]*and add tests/);
    expect(pendingTexts(session.planState)).toEqual([]);
  });

  it('is never answered by a session closed while the probe was out', async () => {
    const config = keylessConfig();
    const { aiService } = recordingPlanner(config);
    const probe = heldProbe();
    const session = makeSession({ config, aiService });

    session.loadPlan(savedPlan(['rename task 1']), 'build it', testWorkspace);
    session.destroy();
    probe.answer(true);
    await settle();
    await settle();

    expect(aiService.continueConversation).not.toHaveBeenCalled();
  });
});

describe('a message sent while the probe is out', () => {
  const sends: [string, (session: ReturnType<typeof makeSession>) => Promise<LegacyPlanState>][] = [
    ['a reply', (s) => s.continueConversation('rename task 1')],
    ['a force send', (s) => s.forceSendPrompt('rename task 1')],
  ];
  for (const [kind, send] of sends) {
    it(`waits for it, then is answered by the agent it finds: ${kind}`, async () => {
      const config = keylessConfig();
      const { aiService, providers } = recordingPlanner(config);
      const probe = heldProbe();
      const session = makeSession({ config, aiService });
      session.loadPlan(savedPlan(), 'build it', testWorkspace);

      const answered = send(session);
      await settle();
      expect(aiService.continueConversation).not.toHaveBeenCalled();
      expect(session.planState!.pendingTurns).toHaveLength(1);

      probe.answer(true);
      await answered;
      expect(providers).toEqual(['claude-code']);
    });
  }

  it('is dropped, unanswered, when its caller stops it before the probe answers', async () => {
    const config = keylessConfig();
    const { aiService } = recordingPlanner(config);
    const probe = heldProbe();
    const session = makeSession({ config, aiService });
    session.loadPlan(savedPlan(), 'build it', testWorkspace);
    const stop = new AbortController();

    const answered = session.continueConversation('rename task 1', { signal: stop.signal });
    stop.abort();
    probe.answer(true);

    await expect(answered).rejects.toBeInstanceOf(PlannerTurnStoppedError);
    expect(aiService.continueConversation).not.toHaveBeenCalled();
    expect(pendingTexts(session.planState)).toEqual([]);
  });

  it('a compaction waits for it, then summarises on the agent it finds', async () => {
    const config = keylessConfig();
    const { aiService, providers } = recordingPlanner(config);
    const probe = heldProbe();
    const session = makeSession({ config, aiService });
    session.loadPlan(savedPlan(), 'build it', testWorkspace);

    const compaction = session.compactConversation();
    await settle();
    expect(aiService.continueConversation).not.toHaveBeenCalled();

    probe.answer(true);
    await compaction;
    expect(providers).toEqual(['claude-code']);
  });
});

describe('after the selected vendor\'s key is taken away', () => {
  function keyedSession() {
    let key = 'sk-or';
    const config = fakeConfig({ aiProvider: 'openrouter', getProviderApiKey: () => key });
    const { aiService } = recordingPlanner(config);
    const notices: string[] = [];
    const session = makeSession({ config, aiService, onNotice: (n) => notices.push(n.message) });
    session.loadPlan(savedPlan(), 'build it', testWorkspace);
    key = '';
    return { session, aiService, notices };
  }

  const sends: [string, (session: ReturnType<typeof makeSession>) => Promise<unknown>][] = [
    ['a reply', (s) => s.continueConversation('rename task 1')],
    ['a force send', (s) => s.forceSendPrompt('rename task 1')],
    ['a compaction', (s) => s.compactConversation()],
  ];
  for (const [kind, send] of sends) {
    it(`refuses ${kind} with the /planner reason before the vendor is called`, async () => {
      const { session, aiService } = keyedSession();

      const refusal = send(session);
      await expect(refusal).rejects.toBeInstanceOf(PlannerNotReadyError);
      await expect(refusal).rejects.toThrow(/\/planner/);

      expect(aiService.continueConversation).not.toHaveBeenCalled();
      // The caller holds its message; nothing of it is left to replay unasked.
      expect(pendingTexts(session.planState)).toEqual([]);
      expect(session.isPlannerBusy).toBe(false);
    });
  }
});

describe('a planner whose agent is signed out', () => {
  const signedOut = { state: 'signed-out' as const, loginCommand: ['claude', 'auth', 'login'], detail: 'not logged in' };

  function signedOutSession() {
    const config = keylessConfig();
    recordInstalledPlanner('claude-code');
    const { aiService } = recordingPlanner(config);
    const notices: string[] = [];
    const session = makeSession({ config, aiService, onNotice: (n) => notices.push(n.message) });
    session.loadPlan(savedPlan(['rename task 1']), 'build it', testWorkspace);
    return { session, aiService, notices };
  }

  it('refuses the turn with the login reason, and keeps the message the user held', async () => {
    const { session, aiService, notices } = signedOutSession();
    recordRunnerAuth('claude-code', signedOut, testWorkspace);

    const refusal = session.continueConversation('try now');
    await expect(refusal).rejects.toBeInstanceOf(PlannerNotReadyError);
    await expect(refusal).rejects.toThrow('Claude Code is not signed in. Sign in with /login claude-code, or run claude auth login. Then try again.');

    expect(aiService.continueConversation).not.toHaveBeenCalled();
    expect(pendingTexts(session.planState)).toEqual(['rename task 1']);
    await vi.waitFor(() => expect(notices.join('\n')).toContain('Claude Code is not signed in'));
    expect(notices.join('\n')).toContain('rename task 1');
  });

  it('lets a signed-in agent plan as before', async () => {
    const { session, aiService } = signedOutSession();
    recordRunnerAuth('claude-code', { state: 'signed-in', loginCommand: ['claude', 'auth', 'login'] }, testWorkspace);

    await session.continueConversation('try now');

    expect(aiService.continueConversation).toHaveBeenCalledTimes(1);
    expect(pendingTexts(session.planState)).toEqual([]);
  });
});

describe('a planner recorded signed out, signed in since in another terminal (ADR-0052)', () => {
  const signedOut = { state: 'signed-out' as const, loginCommand: ['claude', 'auth', 'login'], detail: 'not logged in' };
  const signedIn = { state: 'signed-in' as const, loginCommand: ['claude', 'auth', 'login'] };

  /** The host's installation, whose status probe answers `answer` and records it, as the real one does. */
  function askedSession(answer: typeof signedOut | typeof signedIn) {
    const config = keylessConfig();
    recordInstalledPlanner('claude-code');
    const { aiService } = recordingPlanner(config);
    const installation = {
      refresh: vi.fn(),
      runnerUsability: vi.fn(async (runner: string) => {
        recordRunnerAuth(runner, answer, testWorkspace);
        return { usable: true, auth: answer };
      }),
    };
    const answered = vi.fn();
    const session = makeSession({ config, aiService, signIn: { installation, signedIn: answered } });
    session.loadPlan(savedPlan(), 'build it', testWorkspace);
    recordRunnerAuth('claude-code', signedOut, testWorkspace);
    return { session, aiService, installation, answered };
  }

  it('asks the agent again before a reply, plans once it answers signed in, and tells the host', async () => {
    const { session, aiService, installation, answered } = askedSession(signedIn);

    await session.continueConversation('try now');

    expect(installation.refresh).toHaveBeenCalledTimes(1);
    expect(installation.runnerUsability).toHaveBeenCalledWith('claude-code');
    expect(aiService.continueConversation).toHaveBeenCalledTimes(1);
    expect(answered).toHaveBeenCalledWith('claude-code');
  });

  it('refuses a reply with the login reason when the agent still answers signed out, having asked once', async () => {
    const { session, aiService, installation, answered } = askedSession(signedOut);

    await expect(session.continueConversation('try now')).rejects.toBeInstanceOf(PlannerNotReadyError);

    expect(installation.runnerUsability).toHaveBeenCalledTimes(1);
    expect(aiService.continueConversation).not.toHaveBeenCalled();
    expect(answered).not.toHaveBeenCalled();
  });

  it('asks before a compaction and a force send too: every planner turn passes the one gate', async () => {
    const { session, aiService, installation } = askedSession(signedIn);
    await session.continueConversation('first');
    recordRunnerAuth('claude-code', signedOut, testWorkspace);
    await session.compactConversation();
    recordRunnerAuth('claude-code', signedOut, testWorkspace);
    await session.forceSendPrompt('and now');

    expect(installation.runnerUsability).toHaveBeenCalledTimes(3);
    expect(aiService.continueConversation).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['signed in', () => recordRunnerAuth('claude-code', signedIn, testWorkspace)],
    ['unknown', () => {
      resetRunnerAuth();
      recordRunnerAuth('claude-code', { state: 'unknown' }, testWorkspace);
    }],
    ['signed out only in another workspace', () => {
      resetRunnerAuth();
      recordRunnerAuth('claude-code', signedOut, `${testWorkspace}-elsewhere`);
    }],
  ])('asks nothing of an agent this workspace\'s record calls %s', async (_what, record) => {
    const { session, installation } = askedSession(signedIn);
    record();
    await session.continueConversation('try now');
    expect(installation.runnerUsability).not.toHaveBeenCalled();
  });
});

describe('Stop while a turn waits at the gate', () => {
  /** A draft saved mid-conversation, with the user's answer no turn took before the reload. */
  function draftWithPending(text: string): LegacyPlanState {
    return { ...savedPlan([text]), tasks: [], status: 'draft' };
  }

  /** Autorun on, and a planner that submits a plan for whatever it is asked: the run would start on its own. */
  function autorunning() {
    const config = keylessConfig();
    const runner = recordingRunner();
    const asked: string[] = [];
    const submitted = (): ConversationTurn => ({ kind: 'plan', tasks: [createTask({ id: 'p1', order: 1, title: 'Do it', prompt: 'do it', assignedRunner: 'claude-code' })], text: '1. Do it', researchLog: [] });
    const aiService = {
      startConversation: vi.fn(async () => submitted()),
      hasActiveConversation: () => true,
      continueConversation: vi.fn(async (message: string) => {
        asked.push(message);
        return message.includes('<conversation_summary>') ? prose('<conversation_summary>Built it.</conversation_summary>') : submitted();
      }),
      reset: vi.fn(),
    };
    const session = makeSession({ config, aiService, runner: runner.runner, settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off', autorun: true } }) });
    return { session, runner, asked, aiService };
  }

  it('has no live turn to stop after loading, and the probe answering opens no turn or autorun', async () => {
    const env = autorunning();
    const probe = heldProbe();
    env.session.loadPlan(draftWithPending('Postgres'), 'build it', testWorkspace);
    await settle();

    const stopped = env.session.abortPlannerTurn();
    probe.answer(true);
    await settle();
    await settle();

    expect(env.asked).toEqual([]);
    expect(env.runner.spawnedIds()).toEqual([]);
    expect(pendingTexts(env.session.planState)).toEqual(['Postgres']);
    expect(stopped).toBe(false);
  });

  it('tells a caller waiting there that its message was stopped, and a message sent after the Stop goes once the probe answers', async () => {
    const env = autorunning();
    const probe = heldProbe();
    env.session.loadPlan(draftWithPending('Postgres'), 'build it', testWorkspace);
    const before = env.session.continueConversation('and Redis');
    await settle();

    expect(env.session.abortPlannerTurn()).toBe(true);
    await expect(before).rejects.toBeInstanceOf(PlannerTurnStoppedError);
    const after = env.session.continueConversation('use SQLite instead');
    await settle();
    expect(env.asked).toEqual([]);

    probe.answer(true);
    await after;
    expect(env.asked).toHaveLength(1);
    expect(env.asked[0]).toContain('use SQLite instead');
    expect(env.asked[0]).not.toMatch(/Postgres|Redis/);
  });

  it('stops a compaction waiting there at once, and the probe answering later summarises nothing', async () => {
    const env = autorunning();
    const probe = heldProbe();
    env.session.loadPlan(savedPlan(), 'build it', testWorkspace);
    const compaction = env.session.compactConversation();
    await settle();

    expect(env.session.abortPlannerTurn()).toBe(true);
    await expect(compaction).rejects.toBeInstanceOf(PlannerTurnStoppedError);
    probe.answer(true);
    await settle();
    await settle();

    expect(env.asked).toEqual([]);
    expect(env.session.abortPlannerTurn()).toBe(false);
  });

  it('leaves a session destroyed while a compaction waits there to discard it, as before', async () => {
    const env = autorunning();
    const probe = heldProbe();
    env.session.loadPlan(savedPlan(), 'build it', testWorkspace);
    const compaction = env.session.compactConversation();

    env.session.destroy();
    probe.answer(true);

    await expect(compaction).rejects.toBeInstanceOf(PlannerTurnDiscardedError);
    expect(env.asked).toEqual([]);
  });
});


describe('a first goal waiting at the gate', () => {
  /** A planner that records every message it is sent, the opening's goal first. */
  function conversing() {
    const config = keylessConfig();
    const asked: string[] = [];
    const aiService = {
      startConversation: vi.fn(async ({ goal }: { goal: string }) => {
        asked.push(goal);
        return prose('Which database?');
      }),
      hasActiveConversation: () => true,
      continueConversation: vi.fn(async (message: string) => {
        asked.push(message);
        return prose('Noted.');
      }),
      reset: vi.fn(),
    };
    const session = makeSession({ config, aiService });
    const userSaid = () => (session.planState?.conversationHistory ?? []).filter((m) => m.role === 'user').map((m) => m.content);
    return { session, asked, aiService, userSaid };
  }

  it('is busy planner work, and a follow-up sent meanwhile is answered after it, in order, without replacing the goal', async () => {
    const env = conversing();
    const probe = heldProbe();

    const opening = env.session.startPlanning('Build an inventory service', ['claude-code']);
    expect(env.session.isPlannerBusy).toBe(true);
    const followUp = env.session.continueConversation('Use Postgres');
    await settle();
    expect(env.asked).toEqual([]);

    probe.answer(true);
    await opening;
    await followUp;

    expect(env.asked[0]).toBe('Build an inventory service');
    expect(env.asked).toHaveLength(2);
    expect(env.asked[1]).toContain('Use Postgres');
    expect(env.userSaid()).toEqual(['Build an inventory service', 'Use Postgres']);
    expect(env.session.currentGoal).toBe('Build an inventory service');
  });

  it('is discarded by a reset meanwhile: no planner call, and the reset session holds no transcript', async () => {
    const env = conversing();
    const probe = heldProbe();

    const opening = env.session.startPlanning('old goal', ['claude-code']);
    const settled = expect(opening).rejects.toBeInstanceOf(PlannerTurnDiscardedError);
    env.session.reset();
    await settled;
    probe.answer(true);
    await settle();
    await settle();

    expect(env.aiService.startConversation).not.toHaveBeenCalled();
    expect(env.session.planState).toBeNull();
    expect(env.session.currentGoal).toBe('');
    expect(env.session.isPlannerBusy).toBe(false);
  });

  it('is discarded by a session adopted meanwhile, which keeps its own transcript', async () => {
    const env = conversing();
    const probe = heldProbe();

    const opening = env.session.startPlanning('old goal', ['claude-code']);
    const settled = expect(opening).rejects.toBeInstanceOf(PlannerTurnDiscardedError);
    env.session.loadPlan(savedPlan(), 'build it', testWorkspace);
    await settled;
    probe.answer(true);
    await settle();
    await settle();

    expect(env.aiService.startConversation).not.toHaveBeenCalled();
    expect(env.session.currentGoal).toBe('build it');
    expect(env.userSaid()).toEqual(['build it', 'keep it small', 'and typed']);
  });

  it('is discarded by the session closing meanwhile, with what was sent behind it', async () => {
    const env = conversing();
    const probe = heldProbe();

    const opening = env.session.startPlanning('old goal', ['claude-code']);
    const followUp = env.session.continueConversation('Use Postgres');
    env.session.destroy();
    await expect(opening).rejects.toBeInstanceOf(PlannerTurnDiscardedError);
    await expect(followUp).rejects.toBeInstanceOf(PlannerTurnDiscardedError);
    probe.answer(true);
    await settle();

    expect(env.asked).toEqual([]);
  });

  it('rejects at once when its caller aborts, without waiting for the probe', async () => {
    const env = conversing();
    heldProbe();
    const caller = new AbortController();

    const opening = env.session.startPlanning('ship it', ['claude-code'], { signal: caller.signal });
    caller.abort();

    await expect(opening).rejects.toBeInstanceOf(PlannerTurnStoppedError);
    expect(env.session.isPlannerBusy).toBe(false);
    expect(env.aiService.startConversation).not.toHaveBeenCalled();
  });

  it('is stopped by Stop with the follow-up sent behind it: neither is answered, and a goal sent after the Stop is', async () => {
    const env = conversing();
    const probe = heldProbe();

    const opening = env.session.startPlanning('Build an inventory service', ['claude-code']);
    const followUp = env.session.continueConversation('Use Postgres');
    expect(env.session.abortPlannerTurn()).toBe(true);
    await expect(opening).rejects.toBeInstanceOf(PlannerTurnStoppedError);
    await expect(followUp).rejects.toBeInstanceOf(PlannerTurnStoppedError);

    const after = env.session.startPlanning('Build a ledger', ['claude-code']);
    probe.answer(true);
    await after;
    await settle();

    expect(env.asked).toEqual(['Build a ledger']);
    expect(env.userSaid()).toEqual(['Build a ledger']);
  });

  it('is replaced by an explicit new goal sent meanwhile', async () => {
    const env = conversing();
    const probe = heldProbe();

    const first = env.session.startPlanning('first goal', ['claude-code']);
    const firstSettled = expect(first).rejects.toBeInstanceOf(PlannerTurnDiscardedError);
    const second = env.session.startPlanning('second goal', ['claude-code']);
    probe.answer(true);
    await firstSettled;
    await second;

    expect(env.asked).toEqual(['second goal']);
    expect(env.session.currentGoal).toBe('second goal');
  });

  it('a force send meanwhile goes first behind it rather than replacing it', async () => {
    const env = conversing();
    const probe = heldProbe();

    const opening = env.session.startPlanning('Build an inventory service', ['claude-code']);
    const reply = env.session.continueConversation('Use Postgres');
    const forced = env.session.forceSendPrompt('Make it multi-tenant');
    probe.answer(true);
    await Promise.all([opening, reply, forced]);

    expect(env.asked[0]).toBe('Build an inventory service');
    expect(env.asked[1]).toContain('Make it multi-tenant');
    expect(env.asked[1]).not.toContain('Use Postgres');
    expect(env.asked[2]).toContain('Use Postgres');
    expect(env.session.currentGoal).toBe('Build an inventory service');
  });

  it('a follow-up the planner is not ready for is refused with the opening', async () => {
    const env = conversing();
    const probe = heldProbe();

    const opening = env.session.startPlanning('ship it', ['claude-code']);
    const followUp = env.session.continueConversation('Use Postgres');
    probe.answer(false);

    await expect(opening).rejects.toBeInstanceOf(PlannerNotReadyError);
    await expect(followUp).rejects.toBeInstanceOf(PlannerNotReadyError);
    expect(env.asked).toEqual([]);
  });
});

// #136 F1: a delegated subplanner was handed its parent's installation, whose
// probe recorded under the parent's workspace, so the child's own signed-out
// record stood and its gate refused a turn the agent would have taken.
describe('a delegated subplanner recorded signed out, signed in since (#136 F1)', () => {
  const parent = '/workspace';
  const child = '/workspace/.ordewell/worktrees/delegated';
  const signedOut = { state: 'signed-out' as const, loginCommand: ['claude', 'auth', 'login'], detail: 'not logged in' };
  const registry = { getManifest: (id: string) => (id === 'claude-code' ? CLAUDE_CODE_MANIFEST : undefined) } as unknown as RunnerRegistry;

  /** The host's sign-in ask, a real installation per workspace whose Claude status command answers signed in. */
  function hostSignIn(workspace: string): SessionSignIn {
    return {
      installation: new RunnerInstallation(registry, async () => ({ stdout: '2.0.0' }), Date.now, {
        workspace: () => workspace,
        authExec: async () => ({ code: 0, stdout: '{}', stderr: '' }),
        launch: { platform: 'linux' },
      }),
      at: hostSignIn,
    };
  }

  function sessionAt(workspace: string, signIn: SessionSignIn | undefined) {
    const config = keylessConfig();
    recordInstalledPlanner('claude-code');
    const { aiService } = recordingPlanner(config);
    const session = makeSession({ config, aiService, workspaceRoot: () => workspace, ...(signIn ? { signIn } : {}) });
    session.loadPlan(savedPlan(), 'build it', workspace);
    return { session, aiService };
  }

  function childSignIn(): SessionSignIn | undefined {
    const parentDeps = {
      config: { aiProvider: 'claude-code' }, fsAdapter: { rootedAt: () => ({}) }, registry, modelResolver: {},
      runner: {}, workspaceRoot: () => parent, settings: () => ({}), signIn: hostSignIn(parent),
    } as unknown as SessionDeps;
    const spec = {
      task: { title: 'delegated task', assignedRunner: 'claude-code' }, cwd: child,
      placement: {}, authority: {}, brief: {}, link: { changed() {} },
    } as unknown as ChildSpec;
    return childSessionDeps(parentDeps, spec).signIn;
  }

  it('asks the agent again in the child\'s worktree, records it signed in there, and admits the turn', async () => {
    const { session, aiService } = sessionAt(child, childSignIn());
    recordRunnerAuth('claude-code', signedOut, child);

    await session.continueConversation('try now');

    expect(recordedRunnerAuth('claude-code', child)?.state).toBe('signed-in');
    expect(aiService.continueConversation).toHaveBeenCalledTimes(1);
  });

  it('leaves the parent asking in its own workspace, as before', async () => {
    const { session, aiService } = sessionAt(parent, hostSignIn(parent));
    recordRunnerAuth('claude-code', signedOut, parent);
    recordRunnerAuth('claude-code', signedOut, child);

    await session.continueConversation('try now');

    expect(recordedRunnerAuth('claude-code', parent)?.state).toBe('signed-in');
    expect(recordedRunnerAuth('claude-code', child)?.state).toBe('signed-out');
    expect(aiService.continueConversation).toHaveBeenCalledTimes(1);
  });
});

// #289 F1: the VS Code host hands its sessions its own installation and no
// `at`, so a child had no probe: its gate skipped the ask and the child's
// stale record refused a turn the agent would have taken.
describe('a delegated subplanner whose host hands over only its installation (#289 F1)', () => {
  const parent = '/workspace';
  const child = '/workspace/.ordewell/worktrees/delegated';
  const signedOut = { state: 'signed-out' as const, loginCommand: ['claude', 'auth', 'login'], detail: 'not logged in' };
  const registry = { getManifest: (id: string) => (id === 'claude-code' ? CLAUDE_CODE_MANIFEST : undefined) } as unknown as RunnerRegistry;

  /** The VS Code host's ask: one real installation for its folder, whose Claude status command answers signed in. */
  function vscodeSignIn(): SessionSignIn {
    return {
      installation: new RunnerInstallation(registry, async () => ({ stdout: '2.0.0' }), Date.now, {
        env: async () => ({}),
        workspace: () => parent,
        authExec: async () => ({ code: 0, stdout: '{}', stderr: '' }),
        launch: { platform: 'linux' },
      }),
      signedIn: vi.fn(),
    };
  }

  function sessionAt(workspace: string, signIn: SessionSignIn | undefined) {
    const config = keylessConfig();
    recordInstalledPlanner('claude-code');
    const { aiService } = recordingPlanner(config);
    const session = makeSession({ config, aiService, workspaceRoot: () => workspace, ...(signIn ? { signIn } : {}) });
    session.loadPlan(savedPlan(), 'build it', workspace);
    return { session, aiService };
  }

  function childOf(signIn: SessionSignIn): SessionSignIn | undefined {
    const parentDeps = {
      config: { aiProvider: 'claude-code' }, fsAdapter: { rootedAt: () => ({}) }, registry, modelResolver: {},
      runner: {}, workspaceRoot: () => parent, settings: () => ({}), signIn,
    } as unknown as SessionDeps;
    const spec = {
      task: { title: 'delegated task', assignedRunner: 'claude-code' }, cwd: child,
      placement: {}, authority: {}, brief: {}, link: { changed() {} },
    } as unknown as ChildSpec;
    return childSessionDeps(parentDeps, spec).signIn;
  }

  it('asks Claude again in the child\'s worktree, records it signed in there, and admits the turn', async () => {
    const host = vscodeSignIn();
    const { session, aiService } = sessionAt(child, childOf(host));
    recordRunnerAuth('claude-code', signedOut, parent);
    recordRunnerAuth('claude-code', signedOut, child);

    await session.continueConversation('try now');

    expect(recordedRunnerAuth('claude-code', child)?.state).toBe('signed-in');
    expect(aiService.continueConversation).toHaveBeenCalledTimes(1);
    // The parent's own record is its gate's to ask, and the host's redraw is the parent's.
    expect(recordedRunnerAuth('claude-code', parent)?.state).toBe('signed-out');
    expect(host.signedIn).not.toHaveBeenCalled();
  });

  it('leaves the parent asking in its own workspace and telling the host, as before', async () => {
    const host = vscodeSignIn();
    const { session, aiService } = sessionAt(parent, host);
    recordRunnerAuth('claude-code', signedOut, parent);
    recordRunnerAuth('claude-code', signedOut, child);

    await session.continueConversation('try now');

    expect(recordedRunnerAuth('claude-code', parent)?.state).toBe('signed-in');
    expect(recordedRunnerAuth('claude-code', child)?.state).toBe('signed-out');
    expect(aiService.continueConversation).toHaveBeenCalledTimes(1);
    expect(host.signedIn).toHaveBeenCalledWith('claude-code');
  });
});

// #289 F2: a child was handed its parent's resolver, so a status-less agent's
// handshake recorded signed in under the parent's workspace and the child's
// own signed-out record still refused its turn. goose has no status command
// either, but it plans nothing; Cursor is the planner asked this way.
describe('a delegated Cursor subplanner recorded signed out, whose handshake now succeeds (#289 F2)', () => {
  const parent = '/workspace';
  const child = '/workspace/.ordewell/worktrees/delegated';
  const registry = { getManifest: (id: string) => (id === 'cursor-agent' ? CURSOR_AGENT_MANIFEST : undefined) } as unknown as RunnerRegistry;
  const signedOut = signedOutFromFailure(CURSOR_AGENT_MANIFEST, 'Authentication required')!;
  const model = { modelId: 'gpt-5', modelLabel: 'GPT-5', variants: [], runnerProvider: 'openai' };

  /** A host's ask per workspace, as the web pool's: a real installation, Cursor installed, with no status command. */
  function hostSignIn(workspace: string): SessionSignIn {
    return {
      installation: new RunnerInstallation(registry, async () => ({ stdout: '2026.10.22' }), Date.now, {
        env: async () => ({}),
        workspace: () => workspace,
        launch: { platform: 'linux' },
      }),
      at: hostSignIn,
    };
  }

  /** The parent's resolver, whose Cursor answers `session/new` with a model: signed in. */
  function parentResolver(): { resolver: ModelResolver; client: AcpClientImpl } {
    const client: AcpClientImpl = vi.fn(async () => [model]);
    return { client, resolver: new ModelResolver(registry, fakeConfig(), { env: async () => ({}), acpClient: client, workspace: () => parent }) };
  }

  function sessionAt(workspace: string, signIn: SessionSignIn | undefined, resolver: ModelResolver) {
    const config = keylessConfig();
    recordInstalledPlanner('cursor-agent');
    const { aiService } = recordingPlanner(config);
    const modelResolver = Object.assign({ modelsForRunners: vi.fn(async () => ({})) }, { rediscoverRunner: (runner: string) => resolver.rediscoverRunner(runner) });
    const session = makeSession({ config, aiService, modelResolver, workspaceRoot: () => workspace, ...(signIn ? { signIn } : {}) });
    session.loadPlan(savedPlan(), 'build it', workspace);
    return { session, aiService };
  }

  function childOf(resolver: ModelResolver): SessionSignIn | undefined {
    const parentDeps = {
      config: { aiProvider: 'cursor-agent' }, fsAdapter: { rootedAt: () => ({}) }, registry, modelResolver: resolver,
      runner: {}, workspaceRoot: () => parent, settings: () => ({}), signIn: hostSignIn(parent),
    } as unknown as SessionDeps;
    const spec = {
      task: { title: 'delegated task', assignedRunner: 'cursor-agent' }, cwd: child,
      placement: {}, authority: {}, brief: {}, link: { changed() {} },
    } as unknown as ChildSpec;
    return childSessionDeps(parentDeps, spec).signIn;
  }

  it('asks Cursor by its handshake in the child\'s worktree, records it signed in there, and admits the turn', async () => {
    const { resolver, client } = parentResolver();
    const { session, aiService } = sessionAt(child, childOf(resolver), resolver);
    recordRunnerAuth('cursor-agent', signedOut, parent);
    recordRunnerAuth('cursor-agent', signedOut, child);

    await session.continueConversation('try now');

    expect(client).toHaveBeenCalledTimes(1);
    expect(recordedRunnerAuth('cursor-agent', child)?.state).toBe('signed-in');
    expect(aiService.continueConversation).toHaveBeenCalledTimes(1);
    expect(recordedRunnerAuth('cursor-agent', parent)?.state).toBe('signed-out');
  });

  it('leaves the parent asking through its own resolver, recorded under its own workspace', async () => {
    const { resolver, client } = parentResolver();
    const { session, aiService } = sessionAt(parent, hostSignIn(parent), resolver);
    recordRunnerAuth('cursor-agent', signedOut, parent);
    recordRunnerAuth('cursor-agent', signedOut, child);

    await session.continueConversation('try now');

    expect(client).toHaveBeenCalledTimes(1);
    expect(recordedRunnerAuth('cursor-agent', parent)?.state).toBe('signed-in');
    expect(recordedRunnerAuth('cursor-agent', child)?.state).toBe('signed-out');
    expect(aiService.continueConversation).toHaveBeenCalledTimes(1);
  });
});

// #136 (C2 review) F1: each child's sign-in view and resolver view stayed with
// the host until it shut down, so delegated children piled them up.
describe('a child Session\'s sign-in view lives as long as that Session', () => {
  const parent = '/workspace';
  const registry = { getManifest: (id: string) => (id === 'cursor-agent' ? CURSOR_AGENT_MANIFEST : undefined) } as unknown as RunnerRegistry;
  const hostSignal = (installation: RunnerInstallation): AbortSignal => (installation as unknown as { abort: AbortController }).abort.signal;
  const resolverViews = (resolver: ModelResolver): Map<string, ModelResolver> => (resolver as unknown as { shared: { views: Map<string, ModelResolver> } }).shared.views;

  function childOf(host: SessionDeps, cwd: string): SessionSignIn | undefined {
    const spec = {
      task: { title: 'delegated task', assignedRunner: 'claude-code' }, cwd,
      placement: {}, authority: {}, brief: {}, link: { changed() {} },
    } as unknown as ChildSpec;
    return childSessionDeps(host, spec).signIn;
  }

  it('leaves no view or listener behind once each of many children is destroyed', async () => {
    const client: AcpClientImpl = vi.fn(async () => [{ modelId: 'gpt-5', modelLabel: 'GPT-5', variants: [], runnerProvider: 'openai' }]);
    const resolver = new ModelResolver(registry, fakeConfig(), { env: async () => ({}), acpClient: client, workspace: () => parent });
    const installation = new RunnerInstallation(registry, async () => ({ stdout: '2026.10.22' }), Date.now, { workspace: () => parent, launch: { platform: 'linux' } });
    const host = {
      config: { aiProvider: 'claude-code' }, fsAdapter: { rootedAt: () => ({}) }, registry, modelResolver: resolver,
      runner: {}, workspaceRoot: () => parent, settings: () => ({}), signIn: { installation },
    } as unknown as SessionDeps;
    const listeners = getEventListeners(hostSignal(installation), 'abort').length;

    for (let i = 0; i < 10; i++) {
      const cwd = `${parent}/.ordewell/worktrees/child-${i}`;
      const signIn = childOf(host, cwd)!;
      // A status-less agent's ask makes the child's resolver view.
      await signIn.resolver!.rediscoverRunner('cursor-agent');
      expect(resolverViews(resolver).has(cwd)).toBe(true);
      const session = makeSession({ signIn, modelResolver: resolver, workspaceRoot: () => cwd });
      session.destroy();
    }

    expect(getEventListeners(hostSignal(installation), 'abort')).toHaveLength(listeners);
    expect(resolverViews(resolver).size).toBe(0);
    // The host's own ask still answers.
    await expect(installation.runnerUsability('cursor-agent')).resolves.toMatchObject({ usable: true });
  });

  it('lets go of its view once, however often it is destroyed', () => {
    const release = vi.fn();
    const installation = { refresh: vi.fn(), runnerUsability: vi.fn() };
    const session = makeSession({ signIn: { installation, release } });
    session.destroy();
    session.destroy();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('never lets go of a view another live Session of the same worktree holds', async () => {
    const client: AcpClientImpl = vi.fn(async () => []);
    const resolver = new ModelResolver(registry, fakeConfig(), { env: async () => ({}), acpClient: client, workspace: () => parent });
    const cwd = `${parent}/.ordewell/worktrees/shared`;
    const held = resolver.withRunnerEnv(cwd, async () => ({}));
    const installation = new RunnerInstallation(registry, async () => ({ stdout: '2026.10.22' }), Date.now, { workspace: () => parent, launch: { platform: 'linux' } });
    const host = {
      config: { aiProvider: 'claude-code' }, fsAdapter: { rootedAt: () => ({}) }, registry, modelResolver: resolver,
      runner: {}, workspaceRoot: () => parent, settings: () => ({}), signIn: { installation },
    } as unknown as SessionDeps;

    const first = childOf(host, cwd)!;
    const second = childOf(host, cwd)!;
    await first.resolver!.rediscoverRunner('cursor-agent');
    await second.resolver!.rediscoverRunner('cursor-agent');
    makeSession({ signIn: first, modelResolver: resolver }).destroy();
    expect(resolverViews(resolver).get(cwd)).toBe(held);
    makeSession({ signIn: second, modelResolver: resolver }).destroy();
    // Made before either child asked, so it is not theirs to let go.
    expect(resolverViews(resolver).get(cwd)).toBe(held);

    const other = `${parent}/.ordewell/worktrees/other`;
    const third = childOf(host, other)!;
    const fourth = childOf(host, other)!;
    await third.resolver!.rediscoverRunner('cursor-agent');
    await fourth.resolver!.rediscoverRunner('cursor-agent');
    makeSession({ signIn: third, modelResolver: resolver }).destroy();
    expect(resolverViews(resolver).has(other)).toBe(true);
    makeSession({ signIn: fourth, modelResolver: resolver }).destroy();
    expect(resolverViews(resolver).has(other)).toBe(false);
  });
});
