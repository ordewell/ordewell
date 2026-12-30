import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { ModelResolver, OpenAiService, Session, type ConversationTurn, type IConfig, type LegacyPlanState, type RunnersResponse } from '@ordewell/core';
import { homeEnv, setEnv } from '@ordewell/core/testing';
import { OrchestratorPool } from '../../pool/orchestratorPool';
import { runnersRoute } from '../runners';
import { plansRoute } from '../plans';

/*
 * The runner rows name a session (ADR-0086): the list answers with that
 * session's own, and a toggle changes it, the default following; with no
 * session, the default alone. The creating request carries a new session's.
 */

const turn: ConversationTurn = { kind: 'message', text: 'hi', researchLog: [] };
const ENV = ['ORDEWELL_SETTINGS_PATH', 'ORDEWELL_ENABLED_RUNNERS', 'AI_PROVIDER', 'ORCHESTRATOR_MODEL', 'OPENROUTER_API_KEY'];

let dir: string;
let workspace: string;
let restoreHome: () => void;
const savedEnv: Record<string, string | undefined> = {};
let pool: OrchestratorPool;

beforeEach(() => {
  vi.spyOn(OpenAiService.prototype, 'startConversation').mockResolvedValue(turn);
  dir = mkdtempSync(join(tmpdir(), 'ordewell-runners-session-route-'));
  restoreHome = setEnv(homeEnv(join(dir, 'home')));
  workspace = join(dir, 'ws');
  mkdirSync(join(workspace, '.git'), { recursive: true });
  for (const key of ENV) savedEnv[key] = process.env[key];
  process.env.ORDEWELL_SETTINGS_PATH = join(dir, 'settings.json');
  process.env.ORDEWELL_ENABLED_RUNNERS = 'claude-code,codex';
  process.env.OPENROUTER_API_KEY = 'sk-or-test';
  process.env.AI_PROVIDER = 'openrouter';
  process.env.ORCHESTRATOR_MODEL = 'openrouter/auto';
  const registry = { getManifest: () => undefined } as unknown as ConstructorParameters<typeof ModelResolver>[0];
  pool = new OrchestratorPool({
    modelResolver: new ModelResolver(registry, {} as IConfig),
    // Every runner installed and ready, so no agent's CLI is asked.
    runnerInstallation: { filterInstalled: async (ids: string[]) => ids, plannerUsability: async () => ({ usable: true }), runnerUsability: async () => ({ usable: true }) },
    codexSandbox: { ensure: async () => undefined, refresh: async () => undefined },
  });
});

afterEach(() => {
  pool.destroyAll();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  restoreHome();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function app() {
  const routes = new Hono().route('/api/runners', runnersRoute(pool)).route('/api/plans', plansRoute(pool));
  const json = (method: string, path: string, body?: unknown) => routes.request(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const enabled = async (query = '') => {
    const list = (await (await routes.request(`/api/runners?cached=1&workspace=${encodeURIComponent(workspace)}${query}`)).json()) as RunnersResponse;
    return list.runners.filter((runner) => runner.enabled).map((runner) => runner.id).sort();
  };
  return { json, enabled };
}

const savedDefault = (): unknown => {
  const file = join(dir, 'settings.json');
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { enabledRunners?: unknown }).enabledRunners : undefined;
};

describe('GET and PUT /api/runners with a session', () => {
  it('answers each held session with its own list, and the default without one', async () => {
    const { json, enabled } = app();
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.startPlanning('session-b', 'Add a cache', ['claude-code'], workspace);

    const put = await json('PUT', `/api/runners/codex?workspace=${encodeURIComponent(workspace)}`, { enabled: false, sessionId: 'session-a' });

    expect(put.status).toBe(200);
    expect(await enabled('&sessionId=session-a')).toEqual(['claude-code']);
    expect(await enabled('&sessionId=session-b')).toEqual(['claude-code', 'codex']);
    // The default followed the toggle.
    expect(await enabled()).toEqual(['claude-code']);
    expect(await enabled('&sessionId=session-elsewhere')).toEqual(['claude-code']);
  });

  it('changes the default alone for a toggle naming no session', async () => {
    const { json, enabled } = app();
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);

    expect((await json('PUT', '/api/runners/codex', { enabled: false })).status).toBe(200);

    expect(savedDefault()).toEqual(['claude-code']);
    expect(await enabled('&sessionId=session-a')).toEqual(['claude-code', 'codex']);
  });

  // A daemon restarted under a surface holds none of its sessions: the toggle is the session's, so it is refused, not made the default's alone.
  it('refuses a toggle naming a saved session this daemon does not hold, and leaves the default as it was', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    pool.destroyAll();
    const before = savedDefault();
    pool = new OrchestratorPool({
      modelResolver: new ModelResolver({ getManifest: () => undefined } as unknown as ConstructorParameters<typeof ModelResolver>[0], {} as IConfig),
      runnerInstallation: { filterInstalled: async (ids: string[]) => ids, plannerUsability: async () => ({ usable: true }), runnerUsability: async () => ({ usable: true }) },
      codexSandbox: { ensure: async () => undefined, refresh: async () => undefined },
    });
    const { json } = app();

    const res = await json('PUT', `/api/runners/codex?workspace=${encodeURIComponent(workspace)}`, { enabled: false, sessionId: 'session-a' });

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'session_not_found' });
    expect(savedDefault()).toEqual(before);
    // A session id never saved is a new session's, which the default stands for.
    expect((await json('PUT', `/api/runners/codex?workspace=${encodeURIComponent(workspace)}`, { enabled: false, sessionId: 'session-new' })).status).toBe(200);
    expect(savedDefault()).toEqual(['claude-code']);
  });

  // With no runner on the planner has nothing to assign (ADR-0043), so no client may switch off the last.
  it.each([['the default', {}], ['a session', { sessionId: 'session-a' }]])('keeps the last runner of %s on, and says why', async (_of, named) => {
    const { json, enabled } = app();
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    const off = (id: string) => json('PUT', `/api/runners/${id}?workspace=${encodeURIComponent(workspace)}`, { enabled: false, ...named });
    expect((await off('codex')).status).toBe(200);

    const res = await off('claude-code');

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'Claude Code is the only runner on, so it stays on: switch another one on first.' });
    expect(await enabled('sessionId' in named ? '&sessionId=session-a' : '')).toEqual(['claude-code']);
    // One already off is switched off again without a word.
    expect((await off('codex')).status).toBe(200);
  });

  it('refuses a sessionId that is not a string', async () => {
    const { json } = app();

    const res = await json('PUT', '/api/runners/codex', { enabled: false, sessionId: 7 });

    expect(res.status).toBe(400);
  });
});

describe('a new session\'s list on the request that starts it', () => {
  it.each([
    ['converse/start', '/api/plans/session-a/converse/start'],
    ['generate', '/api/plans/session-a/generate'],
  ])('%s gives the session the list it carries', async (_name, path) => {
    const { json, enabled } = app();
    // generate's one planner call answers a plan; the list is read before it.
    const planned: LegacyPlanState = { status: 'draft', runners: ['codex'], generatedAt: '2026-12-01T10:00:00.000Z', lastUpdated: '2026-12-01T10:00:00.000Z', tasks: [] };
    vi.spyOn(Session.prototype, 'generatePlan').mockResolvedValue(planned);
    vi.spyOn(pool, 'getProviderModels').mockResolvedValue({ models: [], modelsByRunner: {} } as unknown as Awaited<ReturnType<OrchestratorPool['getProviderModels']>>);

    const res = await json('POST', path, { goal: 'Add a limiter', workspace, enabledRunners: ['codex'] });

    expect(res.status).toBe(200);
    expect(await enabled('&sessionId=session-a')).toEqual(['codex']);
    expect(savedDefault()).toEqual(['codex']);
  });

  it.each([
    ['an id no manifest names', ['codex', 'no-such-runner']],
    ['a value that is not a list of ids', 'codex'],
  ])('refuses %s with a 400, opening no session', async (_name, enabledRunners) => {
    const { json } = app();

    const res = await json('POST', '/api/plans/session-a/converse/start', { goal: 'Add a limiter', workspace, enabledRunners });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/enabledRunners/);
    expect(pool.live('session-a', undefined)).toBeUndefined();
  });
});
