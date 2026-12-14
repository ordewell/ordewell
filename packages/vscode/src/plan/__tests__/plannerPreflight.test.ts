import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  handleContinueConversation, handleSendMessageNow, plannerPreflightError, type PlanManagerDeps,
} from '../PlanManager';
import {
  getProviderMeta, PROVIDER_DETECT_PRIORITY, PlannerNotReadyError, recordRunnerAuth, resetRunnerAuth,
  type LegacyPlanState, type PlannerBackendId,
} from '@ordewell/core';
import { VsCodeConfig } from '../../adapters/VsCodeConfig';
import { SecretStore } from '../../adapters/SecretStore';
import { __setConfig, __resetConfig } from '../../test/vscode.mock';

function config(aiProvider: PlannerBackendId, apiKey: string, planningModel: string, openaiCompatibleBaseUrl = ''): VsCodeConfig {
  return { aiProvider, getProviderApiKey: () => apiKey, planningModel, orchestratorModel: '', openaiCompatibleBaseUrl, enabledRunners: ['claude-code'] } as unknown as VsCodeConfig;
}

/**
 * ADR-0009: a harness planner is authenticated by the user's own coding-agent
 * subscription, so the API-key gate must not fire for it. The reported bug was
 * exactly this — Claude Code selected as planner, no key set, and the chat
 * answered "API key not configured" instead of planning.
 */
describe('plannerPreflightError', () => {
  for (const provider of ['claude-code', 'codex', 'opencode', 'pi', 'copilot-cli', 'qwen-code', 'cline', 'gemini-cli', 'cursor-agent', 'goose', 'antigravity-cli', 'deepseek-harness', 'grok-build', 'kimi-code']) {
    it(`lets ${provider} plan with no API key`, () => {
      expect(plannerPreflightError(config(provider, '', 'sonnet'), '/repo')).toBeNull();
    });

    it(`lets ${provider} plan with no model — the agent's default applies`, () => {
      expect(plannerPreflightError(config(provider, '', ''), '/repo')).toBeNull();
    });
  }

  it('sends a vendor planner with no key to /planner first, then offers /key-set', () => {
    expect(plannerPreflightError(config('openrouter', '', 'openai/gpt-5'), '/repo')).toBe(
      'No planner is ready. Pick one with /planner: Claude Code, Codex, OpenCode, Pi, GitHub Copilot CLI, Qwen Code, Cline, Gemini CLI, Cursor, goose and Antigravity CLI plan with no API key, and DeepSeek Harness on a DeepSeek or OpenRouter key, Grok Build on an OpenRouter key and Kimi Code on an OpenAI-compatible provider key. ' +
      'To plan with OpenRouter instead, add OPENROUTER_API_KEY with /key-set.',
    );
  });

  it('asks an openai_compatible planner for its base URL, not a key', () => {
    expect(plannerPreflightError(config('openai_compatible', '', 'llama3'), '/repo')).toContain('OPENAI_COMPATIBLE_BASE_URL');
  });

  it('still demands a model from a keyed vendor planner, in the chat\'s /planner spelling', () => {
    expect(plannerPreflightError(config('openrouter', 'sk-or', ''), '/repo'))
      .toBe('No planner model selected for OpenRouter. Run /planner and pick a model for OpenRouter.');
  });

  it('passes a fully configured vendor planner', () => {
    expect(plannerPreflightError(config('openrouter', 'sk-or', 'openai/gpt-5'), '/repo')).toBeNull();
  });
});

/**
 * The preflight reads the signed-out verdict per workspace (ADR-0016): a
 * future caller handed one workspace's refusal because another surface
 * recorded its verdict unscoped — or another workspace recorded its own —
 * would block a planner that can plan.
 */
describe('plannerPreflightError scopes the signed-out verdict to the workspace', () => {
  const SIGNED_OUT = { state: 'signed-out' as const, loginCommand: ['claude', 'auth', 'login'], detail: 'not logged in' };

  afterEach(() => resetRunnerAuth());

  it('does not read a signed-out verdict recorded without a workspace', () => {
    recordRunnerAuth('claude-code', SIGNED_OUT);

    expect(plannerPreflightError(config('claude-code', '', 'sonnet'), '/repo')).toBeNull();
  });

  it('does not read another workspace\'s signed-out verdict', () => {
    recordRunnerAuth('claude-code', SIGNED_OUT, '/elsewhere');

    expect(plannerPreflightError(config('claude-code', '', 'sonnet'), '/repo')).toBeNull();
  });

  it('refuses on this workspace\'s own signed-out verdict', () => {
    recordRunnerAuth('claude-code', SIGNED_OUT, '/repo');

    expect(plannerPreflightError(config('claude-code', '', 'sonnet'), '/repo')).toContain('Claude Code is not signed in. Sign in with /login claude-code, or run claude auth login. Then try again.');
  });
});

/**
 * The preflight must check the key the selected planner's transport will
 * read. A key held for another vendor passed it, and the turn then failed deep
 * in the transport with "OpenAI API key not configured" instead of the
 * /planner-first refusal.
 */
describe('plannerPreflightError on the extension\'s own config', () => {
  const vars = PROVIDER_DETECT_PRIORITY.flatMap((p) => {
    const meta = getProviderMeta(p);
    return [meta.apiKeyEnvVar, ...meta.detectEnvVars, ...(meta.baseUrlEnvVar ? [meta.baseUrlEnvVar] : [])];
  });
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { for (const k of vars) { saved[k] = process.env[k]; delete process.env[k]; } });
  afterEach(() => {
    for (const k of vars) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    __resetConfig();
  });

  async function store(initial: Record<string, string>): Promise<SecretStore> {
    const map = new Map(Object.entries(initial));
    const s = new SecretStore({
      async get(k: string) { return map.get(k); },
      async store(k: string, v: string) { map.set(k, v); },
      async delete(k: string) { map.delete(k); },
      onDidChange() { return { dispose() {} }; },
    } as never);
    await s.load();
    return s;
  }

  it('refuses an OpenAI planner with no OpenAI key even when an OpenRouter key is stored', async () => {
    __setConfig({ aiProvider: 'openai', orchestratorModel: 'gpt-4o' });
    const config = new VsCodeConfig(await store({ openrouterKey: 'sk-or-secret' }));

    expect(plannerPreflightError(config, '/repo')).toBe(
      'No planner is ready. Pick one with /planner: Claude Code, Codex, OpenCode, Pi, GitHub Copilot CLI, Qwen Code, Cline, Gemini CLI, Cursor, goose and Antigravity CLI plan with no API key, and DeepSeek Harness on a DeepSeek or OpenRouter key, Grok Build on an OpenRouter key and Kimi Code on an OpenAI-compatible provider key. ' +
      'To plan with OpenAI instead, add OPENAI_API_KEY with /key-set.',
    );
  });

  it('refuses a Gemini planner with no Gemini key even when an OpenRouter key is stored', async () => {
    __setConfig({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro' });
    const config = new VsCodeConfig(await store({ openrouterKey: 'sk-or-secret' }));

    expect(plannerPreflightError(config, '/repo')).toContain('GEMINI_API_KEY');
    expect(config.apiKey).toBe('');
  });

  it('passes a planner whose own key is in the legacy setting', async () => {
    __setConfig({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro', apiKey: 'g-legacy' });
    const config = new VsCodeConfig(await store({}));

    expect(plannerPreflightError(config, '/repo')).toBeNull();
    expect(config.apiKey).toBe('g-legacy');
  });
});

/**
 * The reply and the force send are planner turns, so the session's own gate
 * asks a planner recorded signed out again before it judges (ADR-0052, core's
 * plannerTurnGate tests). What is left to the extension is the refusal's words.
 */
describe('a turn refused because the planner is signed out', () => {
  function emptyPlan(): LegacyPlanState {
    const now = new Date().toISOString();
    return { tasks: [], generatedAt: now, status: 'draft', runners: ['claude-code'], lastUpdated: now };
  }

  function turnHost() {
    const refusal = () => new PlannerNotReadyError({
      code: 'signed_out', provider: 'claude-code', label: 'Claude Code', runner: 'claude-code',
      signIn: { runner: 'claude-code', label: 'Claude Code', login: ['claude', 'auth', 'login'] },
    });
    const session = {
      sessionId: 's1',
      enabledRunnerList: () => undefined,
      chooseRunners: vi.fn(),
      continueConversation: vi.fn(async () => { throw refusal(); }),
      forceSendPrompt: vi.fn(async () => { throw refusal(); }),
    };
    const chatProvider = { showError: vi.fn(), showPlan: vi.fn(), setState: vi.fn() };
    const deps = {
      session,
      chatProvider,
      config: config('claude-code', '', 'sonnet'),
      getCurrentPlan: emptyPlan,
      setCurrentPlan: vi.fn(),
      getCurrentGoal: () => '',
      setCurrentGoal: vi.fn(),
      isGeneratingPlan: () => false,
      persistState: vi.fn(),
      saveCurrentSession: vi.fn(),
      settingsService: { getEnabledRunners: () => undefined, updateEnabledRunners: vi.fn() },
      log: vi.fn(),
    } as unknown as PlanManagerDeps;
    return { session, chatProvider, deps };
  }

  it('says so with the way in, for a reply and a force send alike', async () => {
    const h = turnHost();

    await handleContinueConversation('Use Postgres', h.deps);
    await handleSendMessageNow('Use SQLite instead', h.deps);

    expect(h.session.continueConversation).toHaveBeenCalledWith('Use Postgres', { surface: 'vscode' });
    expect(h.session.forceSendPrompt).toHaveBeenCalledWith('Use SQLite instead', { surface: 'vscode' });
    expect(h.chatProvider.showError).toHaveBeenCalledTimes(2);
    expect(h.chatProvider.showError.mock.calls[0][0]).toContain('Claude Code is not signed in. Sign in with /login claude-code, or run claude auth login. Then try again.');
    expect(h.chatProvider.showError.mock.calls[1][0]).toContain('Claude Code is not signed in. Sign in with /login claude-code, or run claude auth login. Then try again.');
  });
});
