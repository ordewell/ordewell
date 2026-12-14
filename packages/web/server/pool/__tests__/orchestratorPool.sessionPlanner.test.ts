import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ModelResolver, OpenAiService, GeminiService, loadSession, resetInstalledPlanner, saveSession, surfacePlan, type IConfig, type IRunner, type ConversationTurn, type LegacyPlanState, type RunnerSpawnOptions } from '@ordewell/core';
import { FakeRunnerSession } from '@ordewell/core/testing';
import type { WebSocket } from 'ws';
import { Hono } from 'hono';
import { OrchestratorPool } from '../orchestratorPool';
import { plansRoute } from '../../routes/plans';
import { settingsRoute } from '../../routes/settings';
import { modelsRoute } from '../../routes/models';

// The planner choice belongs to the session (ADR-0085): a pick made in one
// session never changes another, a new session starts from the choice of
// the session used last, and a reopened session comes back with its own.

function inertResolver(): ModelResolver {
  const registry = { getManifest: () => undefined } as unknown as ConstructorParameters<typeof ModelResolver>[0];
  return new ModelResolver(registry, {} as IConfig);
}

const turn: ConversationTurn = { kind: 'message', text: 'hi', researchLog: [] };
const ENV = ['ORDEWELL_SETTINGS_PATH', 'ORDEWELL_ENABLED_RUNNERS', 'AI_PROVIDER', 'ORCHESTRATOR_MODEL', 'ORDEWELL_PLANNER_EFFORT', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY'];

describe('OrchestratorPool planner choice per session', () => {
  let dir: string;
  let workspace: string;
  let pool: OrchestratorPool;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    vi.spyOn(OpenAiService.prototype, 'startConversation').mockResolvedValue(turn);
    vi.spyOn(GeminiService.prototype, 'startConversation').mockResolvedValue(turn);
    dir = mkdtempSync(join(tmpdir(), 'ordewell-pool-session-planner-'));
    workspace = join(dir, 'ws');
    mkdirSync(workspace);
    mkdirSync(join(workspace, '.git'));
    for (const key of ENV) savedEnv[key] = process.env[key];
    process.env.ORDEWELL_SETTINGS_PATH = join(dir, 'settings.json');
    process.env.ORDEWELL_ENABLED_RUNNERS = 'claude-code';
    process.env.OPENROUTER_API_KEY = 'sk-or-test';
    process.env.GEMINI_API_KEY = 'gemini-test';
    process.env.AI_PROVIDER = 'openrouter';
    process.env.ORCHESTRATOR_MODEL = 'openrouter/auto';
    delete process.env.ORDEWELL_PLANNER_EFFORT;
    pool = new OrchestratorPool({ modelResolver: inertResolver() });
  });

  afterEach(() => {
    pool.destroyAll();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('a pick made with one session\'s id leaves another session\'s settings as they were', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.startPlanning('session-b', 'Add a cache', ['claude-code'], workspace);

    const answer = await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } }, 'session-a');

    expect(answer).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro' });
    expect(pool.getSettings('session-a')).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro' });
    expect(pool.getSettings('session-b')).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });
  });

  it('a pick in one session leaves another\'s next turn and model catalog answer as they were', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.startPlanning('session-b', 'Add a cache', ['claude-code'], workspace);
    expect(OpenAiService.prototype.startConversation).toHaveBeenCalledTimes(2);

    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } }, 'session-a');

    expect((await pool.getProviderModels(workspace, { cached: true, sessionId: 'session-b' })).orchestratorModel).toBe('openrouter/auto');
    expect((await pool.getProviderModels(workspace, { cached: true, sessionId: 'session-a' })).orchestratorModel).toBe('gemini-2.5-pro');
    await pool.continuePlanning('session-b', 'Use an LRU', undefined);
    expect(OpenAiService.prototype.startConversation).toHaveBeenCalledTimes(3);
    expect(GeminiService.prototype.startConversation).not.toHaveBeenCalled();
    await pool.continuePlanning('session-a', 'Use a token bucket', undefined);
    expect(GeminiService.prototype.startConversation).toHaveBeenCalledTimes(1);
  });

  it('a new session starts with the choice of the session picked in last', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } }, 'session-a');

    expect(pool.getSettings()).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro' });
    await pool.startPlanning('session-c', 'Add a queue', ['claude-code'], workspace);

    expect(pool.getSettings('session-c')).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro' });
    expect(GeminiService.prototype.startConversation).toHaveBeenCalledTimes(1);
  });

  it('the default follows a message sent in a session planning with another choice', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.startPlanning('session-b', 'Add a cache', ['claude-code'], workspace);
    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } }, 'session-a');
    expect(pool.getSettings()).toMatchObject({ aiProvider: 'google' });

    await pool.forceSendPrompt('session-b', 'Use an LRU', undefined);
    expect(pool.getSettings()).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });

    await pool.continuePlanning('session-a', 'Use a token bucket', undefined);
    expect(pool.getSettings()).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro' });
  });

  // A wake-up or report turn runs inside the session, never through the
  // daemon's message routes: only those move the default.
  it('the default ignores a turn the user did not send', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } }, 'session-a');
    await pool.writeSettings({ env: { AI_PROVIDER: 'openrouter', ORCHESTRATOR_MODEL: 'openrouter/auto' } });

    await pool.session('session-a', undefined).continueConversation('Run update: task #1 passed');

    expect(GeminiService.prototype.startConversation).toHaveBeenCalledTimes(1);
    expect(pool.getSettings()).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });
  });

  it('a session started with a planner plans with it from its first turn, and it is a pick', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);

    await pool.startPlanning('session-c', 'Add a queue', ['claude-code'], workspace, undefined, {
      planner: { provider: 'google', model: 'gemini-2.5-flash', effort: '' },
    });

    expect(GeminiService.prototype.startConversation).toHaveBeenCalledTimes(1);
    expect(pool.getSettings('session-c')).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-flash' });
    expect(pool.getSettings('session-a')).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });
    expect(pool.getSettings()).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-flash' });
  });

  it('takes the planner a session starts with, and answers per session, over the daemon\'s routes', async () => {
    const app = new Hono()
      .route('/api/plans', plansRoute(pool))
      .route('/api/settings', settingsRoute(pool))
      .route('/api/models', modelsRoute(pool));
    const post = (path: string, body: unknown) => app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const start = (id: string, planner?: unknown) => post(`/api/plans/${id}/converse/start`, { goal: 'Add a limiter', runners: ['claude-code'], workspace, ...(planner === undefined ? {} : { planner }) });

    expect((await start('session-a')).status).toBe(200);
    expect((await start('session-c', { provider: 'google', model: 'gemini-2.5-flash' })).status).toBe(200);
    expect((await start('session-d', { provider: 'no-such-planner' })).status).toBe(400);

    const read = async (query: string) => (await (await app.request(`/api/settings?${query}`)).json()) as { aiProvider: string; orchestratorModel: string };
    expect(await read('sessionId=session-a')).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });
    expect(await read('sessionId=session-c')).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-flash' });
    expect(await read('')).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-flash' });
    const models = async (query: string) => ((await (await app.request(`/api/models?cached=1&${query}`)).json()) as { orchestratorModel: string }).orchestratorModel;
    expect(await models('sessionId=session-a')).toBe('openrouter/auto');
    expect(await models('sessionId=session-c')).toBe('gemini-2.5-flash');

    const pick = await app.request('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'session-a', plannerThinkingEffort: 'high', env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } }),
    });
    expect(await pick.json()).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro' });
    expect(await read('sessionId=session-c')).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-flash' });
  });

  describe('saved with the session', () => {
    function savedPlan(planner?: unknown): LegacyPlanState {
      return {
        status: 'draft',
        runners: ['claude-code'],
        generatedAt: '2026-12-01T10:00:00.000Z',
        lastUpdated: '2026-12-01T10:00:00.000Z',
        tasks: [],
        ...(planner === undefined ? {} : { planner }),
      } as LegacyPlanState;
    }

    it('comes back with its own choice in a daemon started afresh, whatever the default became', async () => {
      await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
      await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' }, plannerThinkingEffort: 'low' }, 'session-a');
      expect(loadSession('session-a', workspace)?.plan.planner).toEqual({ provider: 'google', model: 'gemini-2.5-pro', effort: 'low' });
      // Never part of what a surface is sent: it reads the session's planner from its settings.
      expect(surfacePlan(pool.session('session-a', undefined).planState!)).not.toHaveProperty('planner');
      pool.destroyAll();
      // The daemon restarts with the environment it was started with.
      process.env.AI_PROVIDER = 'openrouter';
      process.env.ORCHESTRATOR_MODEL = 'openrouter/auto';
      delete process.env.ORDEWELL_PLANNER_EFFORT;
      pool = new OrchestratorPool({ modelResolver: inertResolver() });

      pool.adoptSavedSession('session-a', workspace);

      expect(pool.getSettings('session-a')).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro', plannerThinkingEffort: 'low' });
      expect(pool.getSettings()).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });
      await pool.continuePlanning('session-a', 'Use a token bucket', undefined);
      expect(GeminiService.prototype.startConversation).toHaveBeenCalledTimes(1);
    });

    it('opens one saved before it had a choice with the default', () => {
      saveSession(savedPlan(), 'Add a limiter', workspace, 'session-old');

      pool.adoptSavedSession('session-old', workspace);

      expect(pool.getSettings('session-old')).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });
    });

    it('opens with the default when its own choice can no longer plan, and with its own again once it can', () => {
      saveSession(savedPlan({ provider: 'google', model: 'gemini-2.5-pro' }), 'Add a limiter', workspace, 'session-keyless');
      delete process.env.GEMINI_API_KEY;

      pool.adoptSavedSession('session-keyless', workspace);

      expect(pool.getSettings('session-keyless')).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });
      process.env.GEMINI_API_KEY = 'gemini-test';
      expect(pool.getSettings('session-keyless')).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro' });
    });

    it('opens with the default when the agent it chose is no longer installed', async () => {
      saveSession(savedPlan({ provider: 'codex', model: 'gpt-5-codex' }), 'Add a limiter', workspace, 'session-codex');
      const nothingInstalled = { usable: false as const, reason: 'not installed' };
      pool.destroyAll();
      pool = new OrchestratorPool({
        modelResolver: inertResolver(),
        runnerInstallation: { plannerUsability: vi.fn(async () => nothingInstalled), runnerUsability: vi.fn(async () => nothingInstalled), filterInstalled: vi.fn(async () => []) },
      });
      try {
        await pool.detectInstalledPlanner();

        pool.adoptSavedSession('session-codex', workspace);

        expect(pool.getSettings('session-codex')).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });
      } finally {
        resetInstalledPlanner();
      }
    });

    it('opens with the default when its saved choice names no planner', () => {
      saveSession(savedPlan({ provider: 'no-such-planner', model: 'x' }), 'Add a limiter', workspace, 'session-odd');

      pool.adoptSavedSession('session-odd', workspace);

      expect(pool.getSettings('session-odd')).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });
    });
  });

  it('a forked session plans with the choice of the session it was forked from', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } }, 'session-a');
    await pool.startPlanning('session-b', 'Add a cache', ['claude-code'], workspace);
    await pool.writeSettings({ env: { AI_PROVIDER: 'openrouter', ORCHESTRATOR_MODEL: 'openrouter/auto' } }, 'session-b');

    const fork = pool.forkConversation('session-a', workspace);

    expect(pool.getSettings(fork.sessionId)).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro' });
  });

  it('a rewound session plans with the choice of the session it was rewound from', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } }, 'session-a');
    await pool.continuePlanning('session-a', 'Use a token bucket', undefined);
    await pool.startPlanning('session-b', 'Add a cache', ['claude-code'], workspace);
    await pool.writeSettings({ env: { AI_PROVIDER: 'openrouter', ORCHESTRATOR_MODEL: 'openrouter/auto' } }, 'session-b');
    const [target] = pool.session('session-a', undefined).rewindTargets().slice(-1);

    const rewound = pool.rewindConversation('session-a', target!.index, workspace);

    expect(pool.getSettings(rewound.sessionId)).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro' });
  });

  // What a runner of a session is spawned with names that session's planner
  // (the vendor whose key a coding agent's key route hands, and its model),
  // never the one another session's pick made the default.
  it('a runner of session A is not handed the vendor and model a pick in session B named', async () => {
    const spawned: RunnerSpawnOptions[] = [];
    const runner: IRunner = {
      spawn: vi.fn(async (opts: RunnerSpawnOptions) => {
        spawned.push(opts);
        return new FakeRunnerSession(`s${spawned.length}`, opts.taskId);
      }),
      stop: vi.fn(),
      stopAll: vi.fn(),
      activeCount: 0,
    };
    pool.destroyAll();
    pool = new OrchestratorPool({ modelResolver: inertResolver(), runner });
    process.env.OPENAI_API_KEY = 'sk-openai-test';
    try {
      const plan = {
        status: 'approved',
        runners: ['claude-code'],
        generatedAt: '2026-12-01T10:00:00.000Z',
        tasks: [{ id: 't1', order: 1, title: 'Add the limiter', type: 'ai', status: 'pending', description: 'd', dependencies: [], assignedRunner: 'claude-code', subtasks: [], prompt: 'do it' }],
      } as unknown as LegacyPlanState;
      saveSession(plan, 'Add a limiter', workspace, 'session-a');
      pool.adoptSavedSession('session-a', workspace);
      await pool.startPlanning('session-b', 'Add a cache', ['claude-code'], workspace);
      await pool.writeSettings({ env: { AI_PROVIDER: 'openai', ORCHESTRATOR_MODEL: 'gpt-4o' } }, 'session-b');

      await pool.session('session-a', undefined).execute({ command: 'run_task', task: 't1' }, { kind: 'user' });
      await vi.waitFor(() => expect(spawned).toHaveLength(1));

      // What a coding agent's key route reads to choose the vendor whose key it
      // hands, and the model (ordewellProvider): the host's variables under the spawn's own.
      const read = { ...process.env, ...spawned[0]!.env };
      expect({ AI_PROVIDER: read.AI_PROVIDER, ORCHESTRATOR_MODEL: read.ORCHESTRATOR_MODEL }).toEqual({ AI_PROVIDER: 'openrouter', ORCHESTRATOR_MODEL: 'openrouter/auto' });
    } finally {
      delete process.env.OPENAI_API_KEY;
    }
  });

  it('a session whose own choice cannot plan is not moved by a pick in another session', async () => {
    saveSession({ status: 'draft', runners: ['claude-code'], generatedAt: '2026-12-01T10:00:00.000Z', lastUpdated: '2026-12-01T10:00:00.000Z', tasks: [], planner: { provider: 'google', model: 'gemini-2.5-pro' } } as LegacyPlanState, 'Add a limiter', workspace, 'session-k');
    delete process.env.GEMINI_API_KEY;
    pool.adoptSavedSession('session-k', workspace);
    const notices: string[] = [];
    const send = (raw: string) => {
      const msg = JSON.parse(raw) as { type: string; message?: string };
      if (msg.type === 'notice') notices.push(msg.message ?? '');
    };
    pool.subscribe('session-k', { OPEN: 1, readyState: 1, send } as unknown as WebSocket, workspace);
    await pool.startPlanning('session-b', 'Add a cache', ['claude-code'], workspace);

    await pool.writeSettings({ env: { ORCHESTRATOR_MODEL: 'openai/gpt-4o' } }, 'session-b');

    expect(pool.getSettings('session-k')).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });
    expect(notices.join('\n')).toMatch(/Gemini.*cannot plan/);
    process.env.GEMINI_API_KEY = 'gemini-test';
    expect(pool.getSettings('session-k')).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro' });
    expect(notices.at(-1)).toMatch(/Gemini.*again/);
  });

  // While the installed-planner probe is out, a session waits for its seed;
  // a message in another session must not move it meanwhile.
  it('an unseeded session is not moved by a message in another session while the probe is out', async () => {
    let answer: (value: { usable: false; reason: string }) => void = () => undefined;
    const pending = new Promise<{ usable: false; reason: string }>((resolve) => { answer = resolve; });
    pool.destroyAll();
    pool = new OrchestratorPool({
      modelResolver: inertResolver(),
      runnerInstallation: { plannerUsability: vi.fn(() => pending), runnerUsability: vi.fn(async () => ({ usable: false as const, reason: 'x' })), filterInstalled: vi.fn(async () => []) },
    });
    try {
      const detecting = pool.detectInstalledPlanner();
      const saved = (planner?: unknown) => ({ status: 'draft', runners: ['claude-code'], generatedAt: '2026-12-01T10:00:00.000Z', lastUpdated: '2026-12-01T10:00:00.000Z', tasks: [], ...(planner ? { planner } : {}) }) as LegacyPlanState;
      saveSession(saved({ provider: 'google', model: 'gemini-2.5-pro' }), 'Add a limiter', workspace, 'session-g');
      saveSession(saved(), 'Add a cache', workspace, 'session-old');
      pool.adoptSavedSession('session-g', workspace);
      pool.adoptSavedSession('session-old', workspace);

      pool.userSpokeIn('session-g', workspace);

      expect(pool.getSettings('session-old')).toMatchObject({ aiProvider: 'openrouter' });
      answer({ usable: false, reason: 'not installed' });
      await detecting;
      await vi.waitFor(() => expect(pool.getSettings()).toMatchObject({ aiProvider: 'google' }));
      expect(pool.getSettings('session-old')).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });
    } finally {
      resetInstalledPlanner();
    }
  });

  it('a pick made in no session changes the default and no open session', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);

    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } });
    expect(pool.getSettings()).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro' });
    // An id the daemon does not hold is no session either.
    await pool.writeSettings({ plannerThinkingEffort: 'high' }, 'session-gone');

    expect(pool.getSettings('session-a')).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto', plannerThinkingEffort: '' });
    await pool.continuePlanning('session-a', 'Use a token bucket', undefined);
    expect(GeminiService.prototype.startConversation).not.toHaveBeenCalled();
    expect(OpenAiService.prototype.startConversation).toHaveBeenCalledTimes(2);
  });
});
