import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Hono } from 'hono';
import { ModelResolver, RunnerRegistry, resetInstalledPlanner } from '@ordewell/core';
import { WebConfig } from '../../adapters/WebConfig';
import { OrchestratorPool } from '../../pool/orchestratorPool';
import { settingsRoute } from '../settings';

/*
 * A picker never offers a model its planner cannot start (ADR-0060), but an
 * API client can name one in a settings write: the daemon refuses it rather
 * than save a planner that fails at its first turn.
 */
describe('PATCH /api/settings naming a model the planner cannot start', () => {
  const saved = { ...process.env };
  let dir: string;
  let pool: OrchestratorPool;
  let app: Hono;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ordewell-refused-model-'));
    process.env.ORDEWELL_SETTINGS_PATH = join(dir, 'settings.json');
    process.env.AI_PROVIDER = 'kimi-code';
    process.env.ORCHESTRATOR_MODEL = 'moonshotai/kimi-k3';
    // Signed in with `kimi login` and holding no key, asked through a stand-in for the agent.
    const modelResolver = new ModelResolver(new RunnerRegistry(), new WebConfig(), {
      env: async () => ({}),
      acpClient: async () => [{ modelId: 'kimi-code/k2', modelLabel: 'k2', variants: [] }],
      execImpl: async () => ({ stdout: '' }),
    });
    pool = new OrchestratorPool({ modelResolver });
    app = new Hono();
    app.route('/api/settings', settingsRoute(pool));
  });

  afterEach(() => {
    pool.destroyAll();
    vi.restoreAllMocks();
    resetInstalledPlanner();
    process.env = { ...saved };
    rmSync(dir, { recursive: true, force: true });
  });

  const patch = (body: unknown) => app.request('/api/settings', { method: 'PATCH', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });

  it.each([
    ['as a model pick', { orchestratorModel: 'sign-in:kimi-code/k2' }],
    ['as environment variables', { env: { ORCHESTRATOR_MODEL: 'sign-in:kimi-code/k2' } }],
  ])('refuses it %s, with the reason, and keeps the planner as it was', async (_how, body) => {
    const res = await patch(body);

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/^sign-in:kimi-code\/k2 cannot plan\. Kimi Code plans in Ordewell only on a provider key/);
    expect(process.env.ORCHESTRATOR_MODEL).toBe('moonshotai/kimi-k3');
  });
});
