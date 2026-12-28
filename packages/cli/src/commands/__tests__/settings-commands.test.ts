import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { rmSync } from 'fs';
import http from 'http';
import { PassThrough, Readable } from 'stream';
import { ApiClient } from '../../apiClient';
import { findEnvFile, loadEnvFile, writeEnvVar } from '../../utils/env';
import { loadedWhen } from '../../vendorListing';

interface RecordedBody {
  env?: Record<string, string>;
  [key: string]: unknown;
}
interface Recorded { method: string; url: string; body: RecordedBody }

/**
 * A stand-in daemon. Routes are matched the way the real one does; every
 * mutating request is recorded so a test can assert on what actually went on
 * the wire rather than on the message the command printed.
 */
async function fakeDaemon(state: {
  settings?: Record<string, unknown>;
  models?: unknown;
  runners?: unknown;
  refuseLoad?: boolean;
} = {}): Promise<{ port: number; close: () => void; sent: Recorded[]; asked: string[] }> {
  const sent: Recorded[] = [];
  const asked: string[] = [];
  const settings = {
    orchestratorModel: '',
    aiProvider: 'openrouter',
    plannerThinkingEffort: '',
    modelAllowlist: {},
    ...state.settings,
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      if (req.method !== 'GET') sent.push({ method: req.method!, url: req.url!, body });
      asked.push(`${req.method} ${req.url}`);
      if (state.refuseLoad && req.url?.includes('/load')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Session not found' }));
        return;
      }
      const json = (data: unknown) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };

      if (req.url?.startsWith('/api/settings')) {
        if (req.method === 'PATCH') {
          Object.assign(settings, body ?? {});
          if (body?.env?.ORDEWELL_OTLP !== undefined) Object.assign(settings, { otlp: body.env.ORDEWELL_OTLP });
        }
        return json(settings);
      }
      if (req.url?.startsWith('/api/models')) {
        return json(state.models ?? { models: [], modelsByRunner: {}, providers: [], orchestratorModels: [] });
      }
      if (req.url?.startsWith('/api/runners')) {
        return json(state.runners ?? { runners: [], headless: false, orchestratorModel: '' });
      }
      if (req.url?.includes('/api/sessions/')) {
        return json({
          meta: { id: 'session-1', goal: 'g', runners: [], taskCount: 0, status: 'planned', createdAt: '', updatedAt: '' },
          plan: state.settings?.__plan ?? { tasks: [] },
        });
      }
      return json({ ok: true });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return { port: typeof addr === 'object' && addr ? addr.port : 0, close: () => server.close(), sent, asked };
}

async function capture(fn: () => Promise<void> | void) {
  const logs: string[] = [];
  const errs: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((m: string) => { logs.push(String(m)); });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((m: string) => { errs.push(String(m)); });
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
  let exitCode: number | null = null;
  try {
    await fn();
  } catch (e) {
    const match = ((e as Error).message || '').match(/^exit:(\d+)$/);
    if (match) exitCode = Number(match[1]);
    else throw e;
  }
  logSpy.mockRestore();
  errSpy.mockRestore();
  exitSpy.mockRestore();
  return { stdout: logs.join('\n'), stderr: errs.join('\n'), exitCode };
}

// Every settings command persists to `.env`; point that at a scratch file so a
// test run cannot rewrite the developer's real one.
let envDir: string;
beforeEach(async () => {
  const { mkdtempSync } = await import('fs');
  const { tmpdir } = await import('os');
  const { join } = await import('path');
  envDir = mkdtempSync(join(tmpdir(), 'ordewell-cli-test-'));
  vi.stubEnv('HOME', envDir);
  vi.stubEnv('USERPROFILE', envDir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(envDir, { recursive: true, force: true });
});

const CATALOG = {
  models: [
    { modelId: 'sonnet', modelLabel: 'Sonnet', variants: [{ id: 'high', label: 'High' }] },
    { modelId: 'gpt-5-codex', modelLabel: 'GPT-5 Codex' },
  ],
  modelsByRunner: {
    'claude-code': [{ modelId: 'sonnet' }],
    codex: [{ modelId: 'gpt-5-codex' }],
  },
  providers: ['openrouter'],
  orchestratorModels: [{ id: 'deepseek/deepseek-v4-flash', label: 'DeepSeek V4 Flash' }],
  modesByRunner: { 'claude-code': [{ id: 'build', label: 'Build' }, { id: 'plan', label: 'Plan' }] },
};

/** The daemon's runner list with every coding agent installed. */
const INSTALLED = {
  runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }, { id: 'codex', name: 'Codex', enabled: true }, { id: 'opencode', name: 'OpenCode', enabled: true }],
  headless: false,
  orchestratorModel: '',
};

describe('ordewell planner', () => {
  it('sends only the provider — the daemon resolves the model, not the client', async () => {
    const d = await fakeDaemon({
      settings: { orchestratorModel: 'deepseek/deepseek-v4-flash', aiProvider: 'openrouter' },
      models: CATALOG,
      runners: INSTALLED,
    });
    const { handlePlanner } = await import('../planner');
    const { stdout } = await capture(() => handlePlanner(['claude-code'], new ApiClient(d.port)));

    const patch = d.sent.find((r) => r.method === 'PATCH')!;
    expect(patch.body.env).toEqual({ AI_PROVIDER: 'claude-code' });
    expect(stdout).toContain('no API key needed');
    d.close();
  });

  it('says a switch to Grok Build plans on an OpenRouter key, not that it needs none', async () => {
    const d = await fakeDaemon({
      settings: { orchestratorModel: 'deepseek/deepseek-v4-flash', aiProvider: 'openrouter' },
      models: CATALOG,
      runners: { ...INSTALLED, runners: [...INSTALLED.runners, { id: 'grok-build', name: 'Grok Build', enabled: true }] },
    });
    const { handlePlanner } = await import('../planner');
    const { stdout } = await capture(() => handlePlanner(['grok-build'], new ApiClient(d.port)));

    expect(stdout).toContain('Planning with Grok Build: it plans on an OpenRouter key saved in Ordewell.');
    expect(stdout).not.toContain('no API key needed');
    d.close();
  });

  it('names the key beside each agent in the list that plans only on one, and no key beside the rest', async () => {
    const d = await fakeDaemon({ models: CATALOG, runners: INSTALLED });
    const { handlePlanner } = await import('../planner');
    const { stdout } = await capture(() => handlePlanner([], new ApiClient(d.port)));

    const row = (id: string) => stdout.split('\n').find((line) => line.includes(` ${id} `))!;
    expect(stdout).not.toContain('Coding agents (no API key');
    expect(row('kimi-code')).toContain('needs an OpenAI-compatible provider key');
    expect(row('deepseek-harness')).toContain('needs a DeepSeek or OpenRouter key');
    expect(row('claude-code')).not.toContain('needs');
    d.close();
  });

  it('writes the daemon-returned model to .env, not an empty string', async () => {
    // The fake daemon's PATCH handler just merges the request body into its
    // settings and echoes them back, so presetting orchestratorModel here
    // stands in for "the daemon already resolved the switch to this model" —
    // the resolution itself is task 2's daemon-side memory, tested there.
    const d = await fakeDaemon({
      settings: {
        orchestratorModel: 'sonnet',
        plannerThinkingEffort: 'high',
        aiProvider: 'openrouter',
        switchRecall: { model: 'sonnet', effort: 'high', source: 'remembered' },
      },
      models: CATALOG,
      runners: INSTALLED,
    });
    const { handlePlanner } = await import('../planner');
    const { stdout } = await capture(() => handlePlanner(['claude-code'], new ApiClient(d.port)));

    const { readFileSync } = await import('fs');
    const { findEnvFile } = await import('../../utils/env');
    const env = readFileSync(findEnvFile(), 'utf8');
    expect(env).toContain('ORCHESTRATOR_MODEL=sonnet');
    expect(env).toContain('ORDEWELL_PLANNER_EFFORT=high');
    expect(stdout).toContain('Restored its planner model: sonnet.');
    d.close();
  });

  it('says so and points at `ordewell model set` when the daemon fell back to a catalog default', async () => {
    const d = await fakeDaemon({
      settings: { orchestratorModel: 'sonnet', aiProvider: 'openrouter', switchRecall: { model: 'sonnet', effort: '', source: 'catalog-default' } },
      models: CATALOG,
      runners: INSTALLED,
    });
    const { handlePlanner } = await import('../planner');
    const { stdout } = await capture(() => handlePlanner(['claude-code'], new ApiClient(d.port)));

    expect(stdout).toContain('Using sonnet, its default model');
    expect(stdout).toContain('ordewell model set');
    d.close();
  });

  it('keeps the "pick a model" guidance when the daemon resolved nothing', async () => {
    const d = await fakeDaemon({
      settings: { orchestratorModel: '', aiProvider: 'openrouter' },
      models: CATALOG,
      runners: INSTALLED,
    });
    const { handlePlanner } = await import('../planner');
    const { stdout } = await capture(() => handlePlanner(['claude-code'], new ApiClient(d.port)));

    expect(stdout).toContain('Pick a model with `ordewell model set <id>`');
    d.close();
  });

  it('refuses a coding agent that is not installed, naming the ones that are, without touching the daemon', async () => {
    const d = await fakeDaemon({ models: CATALOG, runners: { runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }], headless: false, orchestratorModel: '' } });
    const { handlePlanner } = await import('../planner');
    const { stderr, exitCode } = await capture(() => handlePlanner(['codex'], new ApiClient(d.port)));
    expect(stderr).toContain('Codex is not installed');
    expect(stderr).toContain('claude-code');
    expect(exitCode).toBe(1);
    expect(d.sent).toEqual([]);
    d.close();
  });

  it('refuses a runner that runs tasks but cannot plan by its name, not as an unknown planner', async () => {
    const d = await fakeDaemon({ models: CATALOG, runners: { runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }, { id: 'acme', name: 'Acme Agent', enabled: true }], headless: false, orchestratorModel: '' } });
    const { handlePlanner } = await import('../planner');
    const { stderr, exitCode } = await capture(() => handlePlanner(['acme'], new ApiClient(d.port)));
    expect(stderr).toContain('Acme Agent runs tasks but cannot plan in Ordewell yet.');
    expect(stderr).toContain('claude-code, codex, opencode, pi, copilot-cli, qwen-code, cline, gemini-cli, cursor-agent');
    expect(stderr).not.toContain('Unknown planner');
    expect(exitCode).toBe(1);
    expect(d.sent).toEqual([]);
    d.close();
  });

  it('refuses an unknown planner without touching the daemon', async () => {
    const d = await fakeDaemon();
    const { handlePlanner } = await import('../planner');
    const { stderr, exitCode } = await capture(() => handlePlanner(['gpt-9'], new ApiClient(d.port)));
    expect(stderr).toContain('Unknown planner: gpt-9');
    expect(exitCode).toBe(1);
    expect(d.sent).toEqual([]);
    d.close();
  });

  it('says when a shell AI_PROVIDER keeps planning with another provider', async () => {
    vi.stubEnv('AI_PROVIDER', 'claude-code');
    loadEnvFile();
    const d = await fakeDaemon({ models: CATALOG, runners: INSTALLED });
    const { handlePlanner } = await import('../planner');
    const { stdout } = await capture(() => handlePlanner(['opencode'], new ApiClient(d.port)));

    expect(stdout).toContain('Saved OpenCode as your planner, but AI_PROVIDER=claude-code in this environment takes precedence: unset it to plan with OpenCode.');
    // The switch itself still went through: the sentence qualifies it, not refuses it.
    expect(d.sent.find((r) => r.method === 'PATCH')!.body.env).toEqual({ AI_PROVIDER: 'opencode' });
    d.close();
  });

  it('keeps the plain confirmation when AI_PROVIDER names the planner just chosen', async () => {
    vi.stubEnv('AI_PROVIDER', 'opencode');
    loadEnvFile();
    const d = await fakeDaemon({ models: CATALOG, runners: INSTALLED });
    const { handlePlanner } = await import('../planner');
    const { stdout } = await capture(() => handlePlanner(['opencode'], new ApiClient(d.port)));

    expect(stdout).toContain('Planning with OpenCode');
    expect(stdout).not.toContain('takes precedence');
    d.close();
  });

  it('does not blame AI_PROVIDER when only .env supplied it, since the switch rewrites that line', async () => {
    delete process.env.AI_PROVIDER;
    writeEnvVar(findEnvFile(), 'AI_PROVIDER', 'claude-code');
    loadEnvFile();

    const d = await fakeDaemon({ models: CATALOG, runners: INSTALLED });
    const { handlePlanner } = await import('../planner');
    const { stdout } = await capture(() => handlePlanner(['opencode'], new ApiClient(d.port)));

    expect(stdout).toContain('Planning with OpenCode');
    expect(stdout).not.toContain('takes precedence');
    d.close();
  });
});

describe('ordewell model', () => {
  it('says a saved sign-in model cannot plan though the list no longer names it, in the shell\'s own command', async () => {
    const d = await fakeDaemon({ settings: { aiProvider: 'kimi-code', orchestratorModel: 'sign-in:kimi-code/gone' }, models: CATALOG });
    const { handleModel } = await import('../model');
    const { stdout } = await capture(() => handleModel(['show'], new ApiClient(d.port)));
    expect(stdout).toContain('The saved planner model sign-in:kimi-code/gone cannot plan.');
    expect(stdout).toContain('save one with `ordewell key set openrouter`');
    d.close();
  });

  // ADR-0089: Perplexity's key is set and its API has no list; it is never told to configure a key.
  it('says a vendor planner with no model list has none, and that an id can be typed', async () => {
    const d = await fakeDaemon({ settings: { aiProvider: 'perplexity', orchestratorModel: '' }, models: {
      models: [], modelsByRunner: {}, providers: ['perplexity'], orchestratorModels: [],
    } });
    const { handleModel } = await import('../model');
    const { stdout } = await capture(() => handleModel(['show'], new ApiClient(d.port)));
    expect(stdout).not.toContain('No models discovered');
    expect(stdout).toContain('Perplexity has no model list: type a model id to use one.');
    d.close();
  });

  it('says a vendor list it shows is stale, since when, and how to retry (#310 F5)', async () => {
    const loadedAt = new Date(2026, 11, 19, 14, 5).getTime();
    const d = await fakeDaemon({ settings: { aiProvider: 'openrouter', orchestratorModel: 'deepseek/v4' }, models: {
      models: [], modelsByRunner: {}, providers: ['openrouter'],
      orchestratorModels: [{ id: 'deepseek/v4', label: 'DeepSeek V4', provider: 'deepseek', apiProvider: 'openrouter' }],
      providerErrors: { openrouter: 'could not reach openrouter.ai (ENOTFOUND: the name did not resolve: offline, or DNS not ready)' },
      providerStale: { openrouter: loadedAt },
    } });
    const { handleModel } = await import('../model');
    const { stdout, stderr } = await capture(() => handleModel(['show'], new ApiClient(d.port)));
    expect(stdout).toContain('deepseek/v4');
    expect(stderr.split('\n')).toContain(`⚠ openrouter: showing its model list from ${loadedWhen(loadedAt)}: reloading it failed: could not reach openrouter.ai (ENOTFOUND: the name did not resolve: offline, or DNS not ready). Run the command again to retry.`);
    d.close();
  });

  // #483: the user's own pick is never refused for a list; the agent validates last (ADR-0043).
  it('takes a model the harness planner runner does not list, as typed', async () => {
    const d = await fakeDaemon({ settings: { aiProvider: 'claude-code' }, models: CATALOG });
    const { handleModel } = await import('../model');
    const { stdout, exitCode } = await capture(() => handleModel(['set', 'gpt-5-codex'], new ApiClient(d.port)));
    expect(exitCode).toBeNull();
    expect(stdout).toContain('Planner model set to gpt-5-codex.');
    expect(d.sent.find((r) => r.method === 'PATCH')!.body).toMatchObject({ orchestratorModel: 'gpt-5-codex' });
    d.close();
  });

  it('sends a typed id for a vendor planner under that vendor\'s prefix, a Doubao endpoint id included', async () => {
    const d = await fakeDaemon({ settings: { aiProvider: 'doubao' }, models: CATALOG });
    const { handleModel } = await import('../model');
    const { stdout } = await capture(() => handleModel(['set', 'ep-20260101-abcde'], new ApiClient(d.port)));
    expect(stdout).toContain('Planner model set to doubao:ep-20260101-abcde.');
    expect(d.sent.find((r) => r.method === 'PATCH')!.body).toMatchObject({ orchestratorModel: 'doubao:ep-20260101-abcde' });
    d.close();
  });

  it('pushes an accepted model to the daemon', async () => {
    const d = await fakeDaemon({ settings: { aiProvider: 'claude-code' }, models: CATALOG });
    const { handleModel } = await import('../model');
    await capture(() => handleModel(['set', 'sonnet'], new ApiClient(d.port)));
    expect(d.sent.find((r) => r.method === 'PATCH')!.body).toEqual({ ...{ orchestratorModel: 'sonnet' }, workspace: process.cwd() });
    d.close();
  });

  it('clears the effort in .env when the daemon did not report one, rather than writing "undefined"', async () => {
    const d = await fakeDaemon({ settings: { aiProvider: 'claude-code', plannerThinkingEffort: undefined }, models: CATALOG });
    const { handleModel } = await import('../model');
    await capture(() => handleModel(['set', 'sonnet'], new ApiClient(d.port)));

    const { readFileSync } = await import('fs');
    const { findEnvFile } = await import('../../utils/env');
    const env = readFileSync(findEnvFile(), 'utf8');
    expect(env).toContain('ORCHESTRATOR_MODEL=sonnet');
    expect(env).not.toContain('undefined');
    expect(process.env.ORDEWELL_PLANNER_EFFORT).toBe('');
    d.close();
  });

  it('refuses a vendor model for a coding-agent planner whose catalog is cold, pointing at the planner switch', async () => {
    const d = await fakeDaemon({ settings: { aiProvider: 'claude-code' } });
    const { handleModel } = await import('../model');
    const { stderr, exitCode } = await capture(() => handleModel(['set', 'openai/gpt-4o'], new ApiClient(d.port)));
    expect(stderr).toContain('openai/gpt-4o');
    expect(stderr).toContain('ordewell planner <id>');
    expect(exitCode).toBe(1);
    expect(d.sent).toEqual([]);
    d.close();
  });

  it('takes an OpenCode provider/model id while its catalog is cold, as OpenCode names its own models that way', async () => {
    const d = await fakeDaemon({ settings: { aiProvider: 'opencode' } });
    const { handleModel } = await import('../model');
    await capture(() => handleModel(['set', 'anthropic/claude-sonnet-4-5'], new ApiClient(d.port)));
    expect(d.sent.find((r) => r.method === 'PATCH')!.body).toEqual({ ...{ orchestratorModel: 'anthropic/claude-sonnet-4-5' }, workspace: process.cwd() });
    d.close();
  });

  it('says why a coding-agent planner lists no models, in the shell\'s own commands, instead of offering a refresh', async () => {
    // As the daemon words it, for the terminal UI.
    const reason = 'Qwen Code is not signed in. Run /key-set and choose OpenRouter (or any OpenAI-compatible provider) to hand it a key, or run qwen and sign in there.';
    const d = await fakeDaemon({
      settings: { aiProvider: 'qwen-code' },
      models: { models: [], modelsByRunner: { 'qwen-code': [] }, providers: [], orchestratorModels: [], runnerErrors: { 'qwen-code': reason } },
    });
    const { handleModel } = await import('../model');
    const { stdout } = await capture(() => handleModel(['show'], new ApiClient(d.port)));
    expect(stdout).toContain('  No qwen-code models discovered: Qwen Code is not signed in. Run ordewell key set openrouter (or any OpenAI-compatible provider) to hand it a key, or run qwen and sign in there.');
    expect(stdout).not.toContain('/key');
    expect(stdout).not.toContain('ordewell refresh');
    d.close();
  });

  it('does not scope a vendor planner to a runner catalog', async () => {
    const d = await fakeDaemon({ settings: { aiProvider: 'openrouter' }, models: CATALOG });
    const { handleModel } = await import('../model');
    await capture(() => handleModel(['set', 'anything/at-all'], new ApiClient(d.port)));
    expect(d.sent.find((r) => r.method === 'PATCH')!.body).toEqual({ ...{ orchestratorModel: 'anything/at-all' }, workspace: process.cwd() });
    d.close();
  });
});

describe('a coding-agent planner that plans only on a key', () => {
  const refusal = 'Kimi Code plans in Ordewell only on a provider key Ordewell holds. Save an OpenAI-compatible provider key with /key-set (OpenRouter, for one) to plan with it.';
  const signIn = { modelId: 'sign-in:kimi-code/k2', modelLabel: 'kimi k2', variants: [], plannerRefusal: refusal };
  const onKey = { modelId: 'moonshotai/kimi-k3', modelLabel: 'Kimi K3', variants: [] };
  const catalog = (models: unknown[], extra: Record<string, unknown> = {}) => ({
    models, modelsByRunner: { 'kimi-code': models }, providers: [], orchestratorModels: [], runnerErrors: {}, ...extra,
  });
  const installed = { runners: [{ id: 'kimi-code', name: 'Kimi Code', enabled: true }], headless: false, orchestratorModel: '' };

  it('shows only the models its planner can start, and says the saved one cannot plan and what to do', async () => {
    const d = await fakeDaemon({ settings: { aiProvider: 'kimi-code', orchestratorModel: signIn.modelId }, models: catalog([signIn, onKey]) });
    const { handleModel } = await import('../model');
    const { stdout } = await capture(() => handleModel(['show'], new ApiClient(d.port)));

    expect(stdout).toContain('    moonshotai/kimi-k3');
    expect(stdout).not.toContain('  * sign-in:kimi-code/k2');
    expect(stdout).toContain('The saved planner model sign-in:kimi-code/k2 cannot plan. Kimi Code plans');
    expect(stdout).toContain('ordewell key set openrouter');
    expect(stdout).not.toContain('/key-set');
    d.close();
  });

  it('says why it has none to choose, and how to get one, where only its sign-in lists models', async () => {
    const d = await fakeDaemon({
      settings: { aiProvider: 'kimi-code' },
      models: catalog([signIn], { plannerErrors: { 'kimi-code': refusal } }),
    });
    const { handleModel } = await import('../model');
    const { stdout } = await capture(() => handleModel(['show'], new ApiClient(d.port)));

    expect(stdout).toContain('No kimi-code planner model to choose: Kimi Code plans in Ordewell only on a provider key Ordewell holds.');
    expect(stdout).not.toContain('    sign-in:kimi-code/k2');
    expect(stdout).not.toContain('ordewell refresh');
    d.close();
  });

  it('refuses to save a model its planner cannot start, writing nothing', async () => {
    const d = await fakeDaemon({ settings: { aiProvider: 'kimi-code' }, models: catalog([signIn, onKey]) });
    const { handleModel } = await import('../model');
    const { stderr, exitCode } = await capture(() => handleModel(['set', signIn.modelId], new ApiClient(d.port)));

    expect(exitCode).toBe(1);
    expect(stderr).toContain('Kimi Code plans in Ordewell only on a provider key');
    expect(d.sent).toEqual([]);
    d.close();
  });

  it('says a restored pick cannot plan when a switch lands back on it', async () => {
    const d = await fakeDaemon({
      settings: {
        aiProvider: 'openrouter',
        switchRecall: { model: signIn.modelId, effort: '', source: 'remembered', refused: refusal },
      },
      models: catalog([signIn, onKey]),
      runners: installed,
    });
    const { handlePlanner } = await import('../planner');
    const { stdout } = await capture(() => handlePlanner(['kimi-code'], new ApiClient(d.port)));

    expect(stdout).toContain('The saved planner model sign-in:kimi-code/k2 cannot plan.');
    d.close();
  });

  it('says why a switch landed on no model where the planner has none to choose', async () => {
    const d = await fakeDaemon({
      settings: { aiProvider: 'openrouter', switchRecall: { model: '', effort: '', source: 'none' } },
      models: catalog([signIn], { plannerErrors: { 'kimi-code': refusal } }),
      runners: installed,
    });
    const { handlePlanner } = await import('../planner');
    const { stdout } = await capture(() => handlePlanner(['kimi-code'], new ApiClient(d.port)));

    expect(stdout).toContain('No kimi-code planner model to choose: Kimi Code plans');
    expect(stdout).not.toContain('leave it on the default');
    d.close();
  });
});

describe('ordewell planner-effort', () => {
  it('refuses when the planner is a vendor, which has no effort knob', async () => {
    const d = await fakeDaemon({ settings: { aiProvider: 'openrouter' }, models: CATALOG });
    const { handlePlannerEffort } = await import('../planner');
    const { stderr, exitCode } = await capture(() => handlePlannerEffort(['high'], new ApiClient(d.port)));
    expect(stderr).toContain('coding-agent planner');
    expect(exitCode).toBe(1);
    d.close();
  });

  it('accepts a level the selected model actually exposes', async () => {
    const d = await fakeDaemon({ settings: { aiProvider: 'claude-code', orchestratorModel: 'sonnet' }, models: CATALOG });
    const { handlePlannerEffort } = await import('../planner');
    await capture(() => handlePlannerEffort(['high'], new ApiClient(d.port)));
    expect(d.sent.find((r) => r.method === 'PATCH')!.body.env).toEqual({ ORDEWELL_PLANNER_EFFORT: 'high' });
    d.close();
  });

  it('rejects a level that model does not expose', async () => {
    const d = await fakeDaemon({ settings: { aiProvider: 'claude-code', orchestratorModel: 'sonnet' }, models: CATALOG });
    const { handlePlannerEffort } = await import('../planner');
    const { stderr, exitCode } = await capture(() => handlePlannerEffort(['ultra'], new ApiClient(d.port)));
    expect(stderr).toContain('Unknown effort: ultra');
    expect(exitCode).toBe(1);
    d.close();
  });
});

describe('ordewell parallel', () => {
  it('shows the limit the daemon runs with', async () => {
    const d = await fakeDaemon({ settings: { maxParallel: 3, delegationOffered: true } });
    const { handleParallel } = await import('../parallel');
    const { stdout } = await capture(() => handleParallel([], new ApiClient(d.port)));
    expect(stdout).toContain("Up to 3 tasks at once in each run. Its subplanners' tasks count too; their planning and scripts that only wait outside the checkout don't. Change with: ordewell parallel <n>");
    d.close();
  });

  it('sets it on the live daemon, with no ceiling', async () => {
    const d = await fakeDaemon();
    const { handleParallel } = await import('../parallel');
    const { stdout } = await capture(() => handleParallel(['12'], new ApiClient(d.port)));
    expect(d.sent.find((r) => r.method === 'PATCH')!.body.env).toEqual({ ORDEWELL_MAX_PARALLEL: '12' });
    expect(stdout).toContain("Saved, for a live run too. Up to 12 tasks at once in each run. Scripts that only wait outside the checkout don't count.");
    d.close();
  });

  it('refuses anything but a whole number of at least 1, sending nothing', async () => {
    const d = await fakeDaemon();
    const { handleParallel } = await import('../parallel');
    const { stderr, exitCode } = await capture(() => handleParallel(['0'], new ApiClient(d.port)));
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Usage: ordewell parallel');
    expect(d.sent).toEqual([]);
    d.close();
  });
});

describe('ordewell traces', () => {
  it('enables a named target and saves it', async () => {
    const d = await fakeDaemon();
    try {
      const { handleTraces } = await import('../traces');
      const result = await capture(() => handleTraces(['otlp'], new ApiClient(d.port)));
      expect(result.stdout).toContain('http://127.0.0.1:4318/v1/traces');
      expect(d.sent[0]?.body.env).toEqual({ ORDEWELL_OTLP: 'otlp' });
      const { readEnvFile } = await import('@ordewell/core');
      expect(readEnvFile(findEnvFile()).ORDEWELL_OTLP).toBe('otlp');
    } finally {
      d.close();
    }
  });

  it('round-trips custom JSON, refuses invalid input and turns export off', async () => {
    const d = await fakeDaemon();
    try {
      const { handleTraces } = await import('../traces');
      const { readEnvFile } = await import('@ordewell/core');
      const api = new ApiClient(d.port);
      const custom = '{"traces":{"port":14318,"path":"/collector"}}';
      await capture(() => handleTraces([custom], api));
      expect((await capture(() => handleTraces([], api))).stdout).toBe('Trace export: Custom (http://127.0.0.1:14318/collector)');
      expect(readEnvFile(findEnvFile()).ORDEWELL_OTLP).toBe(custom);

      const invalid = await capture(() => handleTraces(['{"traces":{"port":0}}'], api));
      expect(invalid.exitCode).toBe(1);
      expect(invalid.stderr).toContain('Use a whole port number');
      expect(d.sent).toHaveLength(1);

      expect((await capture(() => handleTraces(['off'], api))).stdout).toBe('Trace export: Off');
      expect((await capture(() => handleTraces([], api))).stdout).toBe('Trace export: Off');
      expect(readEnvFile(findEnvFile()).ORDEWELL_OTLP).toBe('');
    } finally {
      d.close();
    }
  });
});

describe('ordewell auto (ADR-0030)', () => {
  it('saves the level in the user\'s settings, not in .env', async () => {
    const { join } = await import('path');
    const { existsSync, readFileSync } = await import('fs');
    vi.stubEnv('ORDEWELL_SETTINGS_PATH', join(envDir, 'settings.json'));
    vi.stubEnv('ORDEWELL_AUTONOMOUS_MODE', '');
    const { handleAuto } = await import('../runners');
    const { SettingsService } = await import('@ordewell/core');

    const { stdout } = await capture(() => handleAuto(['guarded']));

    expect(new SettingsService().autonomousMode()).toBe(false);
    expect(stdout).toContain('Autonomy level: Guarded for new plans.');
    const env = join(envDir, '.ordewell', '.env');
    expect(existsSync(env) ? readFileSync(env, 'utf8') : '').not.toContain('ORDEWELL_AUTONOMOUS_MODE');
  });
});

describe('ordewell supervisor, automerge, trailer and autorun (ADR-0030)', () => {
  const RUN = { supervisorLevel: 'watch', mergeAtGatesAutomatically: false, plannedWithTrailer: true, autorun: false, supervisorRetryLimit: 2, wakeUpReadBudget: 12 };

  it('shows the user\'s run settings', async () => {
    const d = await fakeDaemon({ settings: { run: { ...RUN, supervisorLevel: 'act', supervisorRetryLimit: 1 } } });
    const { handleSupervisor, handleAutomerge, handleAutorun, handleTrailer } = await import('../runSettings');
    const supervisor = await capture(() => handleSupervisor([], new ApiClient(d.port)));
    const automerge = await capture(() => handleAutomerge([], new ApiClient(d.port)));
    const autorun = await capture(() => handleAutorun([], new ApiClient(d.port)));
    expect(supervisor.stdout).toContain('Supervisor: Act, 1 retry per task, 12 reads per wake-up');
    expect(automerge.stdout).toContain('Merge automatically (gates, end of run): off');
    expect(autorun.stdout).toContain('Autorun: off');
    expect((await capture(() => handleTrailer([], new ApiClient(d.port)))).stdout).toContain('Planned-with line in commits Ordewell writes: on');
    expect(d.sent).toEqual([]);
    d.close();
  });

  it.each([
    [['act'], 'handleSupervisor', { supervisorLevel: 'act' }],
    [['retries', '3'], 'handleSupervisor', { supervisorRetryLimit: 3 }],
    [['reads', '20'], 'handleSupervisor', { wakeUpReadBudget: 20 }],
    [['on'], 'handleAutomerge', { mergeAtGatesAutomatically: true }],
    [['on'], 'handleAutorun', { autorun: true }],
    [['off'], 'handleTrailer', { plannedWithTrailer: false }],
    [['on'], 'handleTrailer', { plannedWithTrailer: true }],
  ] as const)('saves %j through %s', async (args, handler, run) => {
    const d = await fakeDaemon({ settings: { run: RUN } });
    const commands = await import('../runSettings');
    await capture(() => commands[handler]([...args], new ApiClient(d.port)));
    expect(d.sent.find((r) => r.method === 'PATCH')!.body).toEqual({ run, workspace: process.cwd() });
    d.close();
  });

  it('says a run setting change is the default for new sessions, not every open one', async () => {
    const d = await fakeDaemon({ settings: { run: RUN } });
    const { handleSupervisor, handleAutomerge } = await import('../runSettings');
    const supervisor = await capture(() => handleSupervisor(['act'], new ApiClient(d.port)));
    const automerge = await capture(() => handleAutomerge(['on'], new ApiClient(d.port)));

    expect(supervisor.stdout).toContain('for new sessions');
    expect(automerge.stdout).toContain('for new sessions');
    expect(supervisor.stdout).not.toContain("each session's next run");
    expect(automerge.stdout).not.toContain("each session's next run");
    d.close();
  });

  const HINT = "Covers it and everything it starts. When it's reached, work pauses and Ordewell asks you.";
  const LOW = 'Under 30M tokens, a subplanner may stop to ask you before it gets much done.';

  it('turns Subplanners on with a limit, and off again, saying what it accepts', async () => {
    const d = await fakeDaemon({ settings: { run: { ...RUN, delegationTokens: 0, delegationDepth: 3 }, delegationOffered: true } });
    const { handleDelegation } = await import('../runSettings');

    const shown = await capture(() => handleDelegation([], new ApiClient(d.port)));
    expect(shown.stdout).toContain('Subplanners: off\nDepth: up to 3 levels below your plan');
    expect(shown.stdout).toContain('[on|off|no-limit|<tokens>]');
    expect(d.sent).toEqual([]);

    const on = await capture(() => handleDelegation(['5000000'], new ApiClient(d.port)));
    expect(d.sent.at(-1)?.body).toMatchObject({ run: { delegationTokens: 5000000 } });
    expect(on.stdout).toContain('Subplanners: on, for new sessions.');
    expect(on.stdout).toContain(`Limit for each subplanner: 5M tokens\n  ${HINT} ${LOW}`);
    expect(on.stdout).toContain('Sessions already open keep their own setting: change it in each, with /settings or its Settings.');
    expect(on.stdout).toMatch(/no person reads it/);

    const off = await capture(() => handleDelegation(['off'], new ApiClient(d.port)));
    expect(d.sent.at(-1)?.body).toMatchObject({ run: { delegationTokens: 0 } });
    expect(off.stdout).toContain('Subplanners: off');
    expect(off.stdout).not.toMatch(/no person reads it|Limit for each/);

    const enough = await capture(() => handleDelegation(['30M'], new ApiClient(d.port)));
    expect(d.sent.at(-1)?.body).toMatchObject({ run: { delegationTokens: 30_000_000 } });
    expect(enough.stdout).toContain('Limit for each subplanner: 30M tokens');
    expect(enough.stdout).not.toContain(LOW);
    d.close();
  });

  it('turns on with `on` at the number kept, and at 200 million where none was', async () => {
    const { handleDelegation } = await import('../runSettings');
    for (const [delegationBudget, delegationTokens] of [[750000, 750000], [0, 200_000_000]]) {
      const d = await fakeDaemon({ settings: { run: { ...RUN, delegationTokens: 0, delegationBudget, delegationUnlimited: false }, delegationOffered: true } });
      const on = await capture(() => handleDelegation(['on'], new ApiClient(d.port)));
      expect(on.exitCode ?? 0).toBe(0);
      expect(d.sent.at(-1)?.body).toMatchObject({ run: { delegationTokens } });
      expect(on.stdout).toMatch(/no person reads it/);
      d.close();
    }
  });

  it('takes the limit away with `no-limit`, says what that can cost, and says the word in --json', async () => {
    const d = await fakeDaemon({ settings: { run: { ...RUN, delegationTokens: 200_000_000, delegationUnlimited: false, delegationDepth: 2 }, delegationOffered: true } });
    const { handleDelegation } = await import('../runSettings');
    const before = await capture(() => handleDelegation(['--json'], new ApiClient(d.port)));
    expect(JSON.parse(before.stdout)).toEqual({ subplanners: 'on', limit: 200_000_000, depth: 2 });

    await capture(() => handleDelegation(['no-limit'], new ApiClient(d.port)));
    expect((d.sent.at(-1)?.body as { run: unknown }).run).toEqual({ delegationUnlimited: true });
    d.close();

    // The daemon's own answer: a number beside it that only says Subplanners is on.
    const taken = await fakeDaemon({ settings: { run: { ...RUN, delegationTokens: 200_000_000, delegationUnlimited: true, delegationDepth: 2 }, delegationOffered: true } });
    const shown = await capture(() => handleDelegation([], new ApiClient(taken.port)));
    expect(shown.stdout).toContain('Limit for each subplanner: none\n  With a paid API key, this can get expensive.');
    expect(shown.stdout).not.toMatch(/200M tokens\n/);
    const after = await capture(() => handleDelegation(['--json'], new ApiClient(taken.port)));
    expect(JSON.parse(after.stdout)).toEqual({ subplanners: 'on', limit: 'no-limit', depth: 2 });
    taken.close();

    const flat = await fakeDaemon({ settings: { run: { ...RUN, delegationTokens: 0, delegationUnlimited: true, delegationDepth: 2 }, delegationOffered: true } });
    const off = await capture(() => handleDelegation(['--json'], new ApiClient(flat.port)));
    expect(JSON.parse(off.stdout)).toEqual({ subplanners: 'off', depth: 2 });
    flat.close();
  });

  it('refuses a limit no subplanner could plan with, and no limit from a daemon that does not know it, sending nothing', async () => {
    const old = await fakeDaemon({ settings: { run: { ...RUN, delegationTokens: 5_000_000, delegationUnlimited: undefined }, delegationOffered: true } });
    const { handleDelegation } = await import('../runSettings');
    const low = await capture(() => handleDelegation(['2.9M'], new ApiClient(old.port)));
    expect(low.exitCode).toBe(1);
    expect(low.stderr).toContain('At least 3M tokens: with less, a subplanner cannot plan.');
    const none = await capture(() => handleDelegation(['no-limit'], new ApiClient(old.port)));
    expect(none.exitCode).toBe(1);
    expect(none.stderr).toContain('older than no limit');
    expect(old.sent).toEqual([]);
    old.close();
  });

  it('sets the depth, for new sessions, kept while delegation is off', async () => {
    const d = await fakeDaemon({ settings: { run: { ...RUN, delegationTokens: 0, delegationDepth: 2 }, delegationOffered: true } });
    const { handleDelegation } = await import('../runSettings');

    const shown = await capture(() => handleDelegation([], new ApiClient(d.port)));
    expect(shown.stdout).toContain('depth <n> (1 to 4)');
    expect(shown.stdout).not.toContain('tasks <n>');

    const depth = await capture(() => handleDelegation(['depth', '3'], new ApiClient(d.port)));
    expect(d.sent.at(-1)?.body).toMatchObject({ run: { delegationDepth: 3 } });
    expect(depth.stdout).toContain('Depth: up to 3 levels below your plan');
    expect(depth.stdout).toContain('for new sessions');

    d.close();
  });

  it.each([['tasks', '12'], ['child-tasks', '50'], ['tasks']])('answers %s in one line that the limit no longer exists, sending nothing', async (...args) => {
    const d = await fakeDaemon({ settings: { run: RUN } });
    const { handleDelegation } = await import('../runSettings');
    const { exitCode, stdout, stderr } = await capture(() => handleDelegation(args, new ApiClient(d.port)));
    expect(exitCode ?? 0).toBe(0);
    expect(stdout.trim()).toMatch(/^This limit no longer exists: .*[^\n]$/);
    expect(stderr).toBe('');
    expect(d.sent).toEqual([]);
    d.close();
  });

  it.each([
    [['depth', '5']], [['depth', '0']], [['depth']], [['depth', '1.5']],
  ] as const)('refuses the depth %j, sending nothing and naming the cap', async (args) => {
    const d = await fakeDaemon({ settings: { run: RUN } });
    const { handleDelegation } = await import('../runSettings');
    const { exitCode, stderr } = await capture(() => handleDelegation([...args], new ApiClient(d.port)));
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Usage: ordewell delegation');
    expect(d.sent).toEqual([]);
    d.close();
  });

  it('says it is switched off where the daemon does not offer delegation, and sends nothing', async () => {
    const d = await fakeDaemon({ settings: { run: RUN, delegationOffered: false } });
    const { handleDelegation } = await import('../runSettings');
    for (const args of [[], ['5000000'], ['depth', '3']]) {
      const { exitCode, stderr } = await capture(() => handleDelegation(args, new ApiClient(d.port)));
      expect(exitCode).toBe(1);
      expect(stderr).toContain('ORDEWELL_DELEGATION=0');
    }
    expect(d.sent).toEqual([]);
    d.close();
  });

  it('reads a daemon that does not say it offers delegation as not offering it, and sends nothing', async () => {
    const d = await fakeDaemon({ settings: { run: RUN } });
    const { handleDelegation } = await import('../runSettings');
    for (const args of [[], ['5000000'], ['on'], ['depth', '3']]) {
      const { exitCode, stdout, stderr } = await capture(() => handleDelegation(args, new ApiClient(d.port)));
      expect(exitCode).toBe(1);
      expect(stderr).toMatch(/does not offer subplanners/);
      expect(stdout).not.toContain('Subplanners: on');
    }
    expect(d.sent).toEqual([]);
    d.close();
  });

  it('says what Act and autorun allow when it turns them on', async () => {
    const d = await fakeDaemon({ settings: { run: RUN } });
    const { handleSupervisor, handleAutorun } = await import('../runSettings');
    expect((await capture(() => handleSupervisor(['act'], new ApiClient(d.port)))).stdout).toMatch(/ops tasks included/);
    expect((await capture(() => handleAutorun(['on'], new ApiClient(d.port)))).stdout).toMatch(/without review, ops tasks included/);
    d.close();
  });

  it.each([
    ['handleSupervisor', ['boss']], ['handleSupervisor', ['reads', '0']], ['handleSupervisor', ['retries', 'many']],
    ['handleAutomerge', ['maybe']], ['handleAutorun', ['yes']], ['handleTrailer', ['sometimes']],
    ['handleDelegation', ['0']], ['handleDelegation', ['1.5']],
  ] as const)('%s refuses %j, sending nothing', async (handler, args) => {
    const d = await fakeDaemon({ settings: { run: RUN } });
    const commands = await import('../runSettings');
    const { exitCode } = await capture(() => commands[handler]([...args], new ApiClient(d.port)));
    expect(exitCode).toBe(1);
    expect(d.sent).toEqual([]);
    d.close();
  });
});

describe('ordewell connectors (ADR-0028)', () => {
  const run = (tasksUseClaudeAiConnectors: boolean) => ({ run: { supervisorLevel: 'watch', tasksUseClaudeAiConnectors } });

  it('shows whether tasks may use the claude.ai connectors', async () => {
    const d = await fakeDaemon({ settings: run(false) });
    const { handleConnectors } = await import('../runSettings');
    const { stdout } = await capture(() => handleConnectors([], new ApiClient(d.port)));
    expect(stdout).toContain('Let tasks use my claude.ai connectors: off');
    expect(d.sent).toEqual([]);
    d.close();
  });

  it.each([['on', true], ['off', false]] as const)('saves %s', async (word, tasksUseClaudeAiConnectors) => {
    const d = await fakeDaemon({ settings: run(!tasksUseClaudeAiConnectors) });
    const { handleConnectors } = await import('../runSettings');
    const { stdout } = await capture(() => handleConnectors([word], new ApiClient(d.port)));
    expect(d.sent.find((r) => r.method === 'PATCH')!.body).toEqual({ run: { tasksUseClaudeAiConnectors }, workspace: process.cwd() });
    expect(stdout).toContain(`Let tasks use my claude.ai connectors: ${word}`);
    d.close();
  });

  it('refuses another word, sending nothing', async () => {
    const d = await fakeDaemon({ settings: run(false) });
    const { handleConnectors } = await import('../runSettings');
    const { exitCode } = await capture(() => handleConnectors(['sometimes'], new ApiClient(d.port)));
    expect(exitCode).toBe(1);
    expect(d.sent).toEqual([]);
    d.close();
  });

  it('says the running server is older than the setting instead of claiming to save it', async () => {
    const d = await fakeDaemon({ settings: { run: { supervisorLevel: 'watch' } } });
    const { handleConnectors } = await import('../runSettings');
    const { exitCode, stderr } = await capture(() => handleConnectors(['on'], new ApiClient(d.port)));
    expect(exitCode).toBe(1);
    expect(stderr).toContain('ordewell stop --server');
    expect(d.sent).toEqual([]);
    d.close();
  });
});

describe('ordewell key', () => {
  /** Puts `input` where the command reads stdin, for this test only. */
  function stdinFrom(input: NodeJS.ReadableStream): void {
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as typeof process.stdin);
  }

  /** A terminal the person types `keys` into, raw mode and all. */
  function terminal(keys: string) {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
    input.write(keys);
    return input;
  }

  /** Everything written to stderr while `fn` runs; console.error is captured apart. */
  async function stderrOf(fn: () => Promise<unknown>): Promise<string> {
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; });
    try {
      await fn();
    } finally {
      spy.mockRestore();
    }
    return written.join('');
  }

  afterEach(() => { vi.restoreAllMocks(); });

  it('stores the key under the provider env var and never prints it', async () => {
    const d = await fakeDaemon({ models: CATALOG });
    const { handleKey } = await import('../key');
    const { stdout } = await capture(() => handleKey(['set', 'openrouter', 'sk-or-secret'], new ApiClient(d.port)));
    expect(d.sent.find((r) => r.method === 'PATCH')!.body.env).toEqual({ OPENROUTER_API_KEY: 'sk-or-secret' });
    expect(stdout).not.toContain('sk-or-secret');
    expect(stdout).toContain('OPENROUTER_API_KEY');
    d.close();
  });

  // Bug: Custom took a key alone here, and is set up by its endpoint, so `key set openai_compatible <url>` saved the URL as its key.
  it('sets Custom up by its endpoint, its key optional, and clears an earlier key when given none', async () => {
    vi.stubEnv('OPENAI_COMPATIBLE_BASE_URL', undefined);
    vi.stubEnv('OPENAI_COMPATIBLE_API_KEY', 'sk-old');
    const d = await fakeDaemon({ models: CATALOG });
    const { handleKey } = await import('../key');

    const withKey = await capture(() => handleKey(['set', 'openai_compatible', 'http://localhost:8000/v1', 'sk-local'], new ApiClient(d.port)));
    expect(d.sent.at(-1)?.body.env).toEqual({ OPENAI_COMPATIBLE_BASE_URL: 'http://localhost:8000/v1', OPENAI_COMPATIBLE_API_KEY: 'sk-local' });
    expect(withKey.stdout).toBe('Custom endpoint and key saved to OPENAI_COMPATIBLE_BASE_URL and OPENAI_COMPATIBLE_API_KEY.');

    // Bug: it read stdin to its end here, so a script that leaves the pipe open hung.
    stdinFrom(new PassThrough());
    const keyless = await capture(() => handleKey(['set', 'openai_compatible', 'http://localhost:11434/v1'], new ApiClient(d.port)));
    expect(d.sent.at(-1)?.body.env).toEqual({ OPENAI_COMPATIBLE_BASE_URL: 'http://localhost:11434/v1', OPENAI_COMPATIBLE_API_KEY: '' });
    expect(keyless.stdout).toBe("Custom endpoint saved to OPENAI_COMPATIBLE_BASE_URL, with no key: the OPENAI_COMPATIBLE_API_KEY Ordewell saved is cleared (one set in your shell or the workspace's env still applies).");
    expect(process.env).not.toHaveProperty('OPENAI_COMPATIBLE_API_KEY');
    const { readFileSync } = await import('fs');
    expect(readFileSync(findEnvFile(), 'utf8')).toBe('OPENAI_COMPATIBLE_BASE_URL=http://localhost:11434/v1\n');

    // A key where the endpoint goes is refused, and nothing is sent.
    const sent = d.sent.length;
    const refused = await capture(() => handleKey(['set', 'openai_compatible', 'sk-local'], new ApiClient(d.port)));
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain('Usage: ordewell key set openai_compatible <base-url>');
    expect(d.sent).toHaveLength(sent);
    d.close();
  });

  // Bug: the key could only be an argument, so it stayed in the shell's history and showed in the process list.
  it('reads a key piped in on stdin, and never prints it', async () => {
    const d = await fakeDaemon({ models: CATALOG });
    const { handleKey } = await import('../key');
    stdinFrom(Readable.from(['sk-or-piped\n']));
    const { stdout, exitCode } = await capture(() => handleKey(['set', 'openrouter'], new ApiClient(d.port)));
    expect(exitCode).toBeNull();
    expect(d.sent.find((r) => r.method === 'PATCH')!.body.env).toEqual({ OPENROUTER_API_KEY: 'sk-or-piped' });
    expect(stdout).not.toContain('sk-or-piped');
    d.close();
  });

  it('asks for the key on a terminal without echoing it', async () => {
    const d = await fakeDaemon({ models: CATALOG });
    const { handleKey } = await import('../key');
    const input = terminal('sk-or-typed\r');
    stdinFrom(input);
    let result: Awaited<ReturnType<typeof capture>> | undefined;
    const prompted = await stderrOf(async () => { result = await capture(() => handleKey(['set', 'openrouter'], new ApiClient(d.port))); });
    expect(prompted).toContain('OpenRouter key: ');
    expect(prompted).not.toContain('sk-or-typed');
    expect(result?.stdout).not.toContain('sk-or-typed');
    expect(input.setRawMode).toHaveBeenCalledWith(true);
    expect(input.setRawMode).toHaveBeenLastCalledWith(false);
    expect(d.sent.find((r) => r.method === 'PATCH')!.body.env).toEqual({ OPENROUTER_API_KEY: 'sk-or-typed' });
    d.close();
  });

  it('refuses an empty answer with the usage line and saves nothing', async () => {
    const d = await fakeDaemon({ models: CATALOG });
    const { handleKey } = await import('../key');
    stdinFrom(Readable.from(['  \n']));
    const refused = await capture(() => handleKey(['set', 'openrouter'], new ApiClient(d.port)));
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain('Usage: ordewell key set openrouter');
    expect(d.sent).toEqual([]);
    d.close();
  });

  // Bug: Ctrl+D left the prompt unanswered, and the process exited 0 with nothing saved.
  it('fails when Ctrl+D ends the prompt, and saves nothing', async () => {
    const d = await fakeDaemon({ models: CATALOG });
    const { handleKey } = await import('../key');
    for (const [args, said] of [
      [['openrouter'], 'Usage: ordewell key set openrouter'],
      [['openai_compatible', 'http://localhost:11434/v1'], 'Cancelled'],
      [['openai_compatible', 'http://localhost:11434/v1', '-'], 'Usage: ordewell key set openai_compatible'],
    ] as const) {
      const input = terminal('\x04');
      stdinFrom(input);
      let result: Awaited<ReturnType<typeof capture>> | undefined;
      const prompted = await stderrOf(async () => { result = await capture(() => handleKey(['set', ...args], new ApiClient(d.port))); });
      expect(result?.exitCode).toBe(1);
      expect(result?.stderr).toContain(said);
      expect(prompted.endsWith('\n')).toBe(true);
      expect(input.setRawMode).toHaveBeenLastCalledWith(false);
    }
    expect(d.sent).toEqual([]);
    d.close();
  });

  // Bug: the daemon was sent the value before `writeEnv` refused it, and was left holding it.
  it('refuses a key with a line break in it before anything is sent', async () => {
    const d = await fakeDaemon({ models: CATALOG });
    const { handleKey } = await import('../key');
    const refuse = async (args: string[], piped: string) => {
      stdinFrom(Readable.from([piped]));
      const refused = await capture(() => handleKey(['set', ...args], new ApiClient(d.port)));
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain('line break');
      expect(refused.stderr).toContain(`Usage: ordewell key set ${args[0]}`);
      expect(refused.stderr).not.toContain('sk-line');
    };
    await refuse(['openrouter'], 'sk-line1\nsk-line2\n');
    await refuse(['openrouter', 'sk-line1\nsk-line2'], '');
    await refuse(['openai_compatible', 'http://localhost:8000/v1', '-'], 'sk-line1\r\nsk-line2');
    expect(d.sent).toEqual([]);
    d.close();
  });

  it('stops reading a pipe far too long to be a key', async () => {
    const d = await fakeDaemon({ models: CATALOG });
    const { handleKey } = await import('../key');
    // Never ended, so only the cap can finish it.
    const input = new PassThrough();
    input.write('x'.repeat(64 * 1024 + 1));
    stdinFrom(input);
    const refused = await capture(() => handleKey(['set', 'openrouter'], new ApiClient(d.port)));
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain('too long');
    expect(d.sent).toEqual([]);
    d.close();
  });

  it('keeps Custom keyless when Enter is pressed at its prompt, and reads a piped key only when given -', async () => {
    const d = await fakeDaemon({ models: CATALOG });
    const { handleKey } = await import('../key');

    stdinFrom(terminal('\r'));
    await stderrOf(() => capture(() => handleKey(['set', 'openai_compatible', 'http://localhost:11434/v1'], new ApiClient(d.port))));
    expect(d.sent.at(-1)?.body.env).toEqual({ OPENAI_COMPATIBLE_BASE_URL: 'http://localhost:11434/v1', OPENAI_COMPATIBLE_API_KEY: '' });

    stdinFrom(Readable.from(['sk-local\r\n']));
    const piped = await capture(() => handleKey(['set', 'openai_compatible', 'http://localhost:8000/v1', '-'], new ApiClient(d.port)));
    expect(piped.stderr).toBe('Reading key from stdin...');
    expect(d.sent.at(-1)?.body.env).toEqual({ OPENAI_COMPATIBLE_BASE_URL: 'http://localhost:8000/v1', OPENAI_COMPATIBLE_API_KEY: 'sk-local' });

    // An empty pipe after `-` is a mistake, such as an unset variable, and must not clear the saved key.
    const sent = d.sent.length;
    stdinFrom(Readable.from([]));
    const empty = await capture(() => handleKey(['set', 'openai_compatible', 'http://localhost:8000/v1', '-'], new ApiClient(d.port)));
    expect(empty.exitCode).toBe(1);
    expect(d.sent).toHaveLength(sent);
    d.close();
  });
});

describe('ordewell runners', () => {
  const runners = { runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }], headless: false, orchestratorModel: '' };

  it("names a signed-out agent's way in under its row, in the shell's own commands", async () => {
    const d = await fakeDaemon({ runners: { ...runners, runners: [
      { id: 'cursor-agent', name: 'Cursor', enabled: true, auth: { state: 'signed-out', loginCommand: ['cursor-agent', 'login'], signIn: { runner: 'cursor-agent', label: 'Cursor', login: ['cursor-agent', 'login'] } } },
      { id: 'qwen-code', name: 'Qwen Code', enabled: true, auth: { state: 'unknown', signIn: { runner: 'qwen-code', label: 'Qwen Code', key: { provider: 'openrouter', label: 'OpenRouter' } } } },
      { id: 'copilot-cli', name: 'GitHub Copilot CLI', enabled: true, auth: { state: 'unknown', loginCommand: ['copilot', 'login'], signIn: { runner: 'copilot-cli', label: 'GitHub Copilot CLI', login: ['copilot', 'login'] } } },
      { id: 'claude-code', name: 'Claude Code', enabled: true, auth: { state: 'signed-in' } },
    ] } });
    const { handleRunners } = await import('../runners');
    const { stdout } = await capture(() => handleRunners([], new ApiClient(d.port)));
    expect(stdout).toContain('cursor-agent   Cursor\n      Cursor is not signed in. Run cursor-agent login to sign in.\n');
    expect(stdout).toContain('claude-code    Claude Code\n');
    expect(stdout).toContain('copilot-cli    GitHub Copilot CLI\n      Run copilot login to sign in.\n');
    expect(stdout).not.toContain('Qwen Code is not signed in');
    d.close();
  });

  it('ordewell refresh says a vendor list it counts is stale, and since when (#310 F5)', async () => {
    const d = await fakeDaemon({ runners, models: {
      models: [], modelsByRunner: {}, providers: ['openrouter'],
      orchestratorModels: [{ id: 'deepseek/v4', label: 'DeepSeek V4', provider: 'deepseek', apiProvider: 'openrouter' }],
      providerErrors: { openrouter: 'could not reach openrouter.ai (ENOTFOUND: the name did not resolve: offline, or DNS not ready)' },
      providerStale: { openrouter: new Date(2026, 11, 19, 14, 5).getTime() },
    } });
    const { handleRefresh } = await import('../runners');
    const { stderr } = await capture(() => handleRefresh([], new ApiClient(d.port)));
    expect(stderr).toContain(`⚠ openrouter: showing its model list from ${loadedWhen(new Date(2026, 11, 19, 14, 5).getTime())}: reloading it failed: could not reach openrouter.ai`);
    d.close();
  });

  it('lists a provider runner by its provider\'s name, as the built-in runner, with no way in under it', async () => {
    const d = await fakeDaemon({ runners: { ...runners, runners: [
      { id: 'claude-code', name: 'Claude Code', enabled: true, auth: { state: 'signed-in' } },
      { id: 'openrouter', name: 'OpenRouter', enabled: true, auth: { state: 'signed-in' }, plans: false, provider: 'openrouter' },
    ] } });
    const { handleRunners } = await import('../runners');
    const { stdout } = await capture(() => handleRunners([], new ApiClient(d.port)));
    expect(stdout).toContain('✓ openrouter     OpenRouter  (built-in runner, on its API key)\n');
    d.close();
  });

  it('toggles a known runner', async () => {
    const d = await fakeDaemon({ runners });
    const { handleRunners } = await import('../runners');
    await capture(() => handleRunners(['claude-code', 'off'], new ApiClient(d.port)));
    expect(d.sent.find((r) => r.method === 'PUT')!.body).toEqual({ enabled: false });
    d.close();
  });

  it('flips the current state when no on/off is given', async () => {
    const d = await fakeDaemon({ runners });
    const { handleRunners } = await import('../runners');
    await capture(() => handleRunners(['claude-code'], new ApiClient(d.port)));
    expect(d.sent.find((r) => r.method === 'PUT')!.body).toEqual({ enabled: false });
    d.close();
  });

  it('without --session-id changes the default alone, and says so', async () => {
    const d = await fakeDaemon({ runners });
    const { handleRunners } = await import('../runners');
    const { stdout } = await capture(() => handleRunners(['claude-code', 'off'], new ApiClient(d.port)));
    expect(d.sent.map((r) => r.method)).toEqual(['PUT']);
    expect(d.sent[0].body).toEqual({ enabled: false });
    expect(stdout).toBe('claude-code disabled for new sessions. An open session keeps its own list: add --session-id <id> to change one.');
    d.close();
  });

  it('with --session-id opens that session on the daemon and changes its list, the default following', async () => {
    const d = await fakeDaemon({ runners });
    const { handleRunners } = await import('../runners');
    const { stdout } = await capture(() => handleRunners(['--session-id', 'session-1', 'claude-code', 'off'], new ApiClient(d.port)));
    expect(d.sent.map((r) => `${r.method} ${r.url.split('?')[0]}`)).toEqual(['POST /api/sessions/session-1/load', 'PUT /api/runners/claude-code']);
    expect(d.sent[1].body).toEqual({ enabled: false, sessionId: 'session-1' });
    expect(d.asked.filter((r) => r.startsWith('GET /api/runners'))).toEqual([expect.stringContaining('sessionId=session-1')]);
    expect(stdout).toBe('claude-code disabled in session-1, and for new sessions.');
    d.close();
  });

  it('says whose list it prints', async () => {
    const d = await fakeDaemon({ runners });
    const { handleRunners } = await import('../runners');
    const plain = await capture(() => handleRunners([], new ApiClient(d.port)));
    expect(plain.stdout).toContain('✓ = what a new session starts with; an open session keeps its own, which --session-id <id> shows and changes.');
    expect(d.sent).toEqual([]);

    const named = await capture(() => handleRunners(['--session-id', 'session-1'], new ApiClient(d.port)));
    expect(named.stdout).toContain('Runners in session-1');
    expect(named.stdout).toContain("✓ = offered to this session's planner.");
    expect(d.asked.filter((r) => r.startsWith('GET /api/runners')).at(-1)).toContain('sessionId=session-1');
    d.close();
  });

  it('changes nothing for a session the daemon cannot open', async () => {
    const d = await fakeDaemon({ runners, refuseLoad: true });
    const { handleRunners } = await import('../runners');
    const { stderr, exitCode } = await capture(() => handleRunners(['claude-code', 'off', '--session-id', 'session-9'], new ApiClient(d.port)));
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Failed to load session');
    expect(d.sent.filter((r) => r.method === 'PUT')).toEqual([]);
    d.close();
  });

  it('refuses --session-id with no id, rather than changing the default', async () => {
    const d = await fakeDaemon({ runners });
    const { handleRunners } = await import('../runners');
    const { stderr, exitCode } = await capture(() => handleRunners(['claude-code', 'off', '--session-id'], new ApiClient(d.port)));
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Usage: ordewell runners');
    expect(d.sent).toEqual([]);
    d.close();
  });

  it('refuses a runner this daemon does not know', async () => {
    const d = await fakeDaemon({ runners });
    const { handleRunners } = await import('../runners');
    const { stderr, exitCode } = await capture(() => handleRunners(['aider', 'on'], new ApiClient(d.port)));
    expect(stderr).toContain('Unknown runner: aider');
    expect(exitCode).toBe(1);
    d.close();
  });
});
