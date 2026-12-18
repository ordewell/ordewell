import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ModelResolver } from '@ordewell/core';
import { OrchestratorPool } from '../orchestratorPool';

/**
 * The environment write in `writeSettings` sets `process.env` on the daemon,
 * which every runner it spawns inherits. These assert the admission decision
 * and what reached `process.env` — never how the allowlist is spelled.
 */
describe('OrchestratorPool.writeSettings — environment allowlist', () => {
  let dir: string;
  let pool: OrchestratorPool;
  const watched = [
    'ORDEWELL_SETTINGS_PATH', 'AI_PROVIDER', 'ORCHESTRATOR_MODEL', 'ORDEWELL_PLANNER_EFFORT',
    'OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL',
    'ORDEWELL_AUTONOMOUS_MODE', 'ORDEWELL_APPROVAL_MODE', 'ORDEWELL_APPROVAL_ALLOW',
    'ORDEWELL_PLANNER_NATIVE_SHELL',
    'NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'PATH', 'ORDEWELL_MAX_PARALLEL',
  ];
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ordewell-pool-env-'));
    for (const key of watched) savedEnv[key] = process.env[key];
    process.env.ORDEWELL_SETTINGS_PATH = path.join(dir, 'settings.json');
    pool = new OrchestratorPool();
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('writes an allowlisted provider credential', async () => {
    await pool.writeSettings({ env: { OPENROUTER_API_KEY: 'sk-or-new' } });
    expect(process.env.OPENROUTER_API_KEY).toBe('sk-or-new');
  });

  it('writes neither the provider nor the model of a change naming a planner Ordewell does not know', async () => {
    process.env.AI_PROVIDER = 'openrouter';
    process.env.ORCHESTRATOR_MODEL = 'z-ai/glm-4.6';

    await pool.writeSettings({ env: { AI_PROVIDER: 'not-a-planner', ORCHESTRATOR_MODEL: 'some-model', OPENROUTER_API_KEY: 'sk-or-kept' } });

    expect(process.env.AI_PROVIDER).toBe('openrouter');
    expect(process.env.ORCHESTRATOR_MODEL).toBe('z-ai/glm-4.6');
    // The rest of the write still lands.
    expect(process.env.OPENROUTER_API_KEY).toBe('sk-or-kept');
  });

  it('applies a new parallel limit, reports it, and lets waiting runs use it at once', async () => {
    const reschedule = vi.fn(async () => undefined);
    (pool as unknown as { sessions: Map<string, unknown> }).sessions.set('s1', { reschedule });

    await pool.writeSettings({ env: { ORDEWELL_MAX_PARALLEL: '5' } });

    expect(pool.getSettings().maxParallel).toBe(5);
    expect(reschedule).toHaveBeenCalledTimes(1);
  });

  it('refuses the variables that disable approval prompting', async () => {
    const before = process.env.ORDEWELL_AUTONOMOUS_MODE;
    // A runner's own environment may already carry these; a refusal leaves
    // each exactly as it was, which an `undefined` bet would misread.
    const beforeApprovalMode = process.env.ORDEWELL_APPROVAL_MODE;
    const beforeApprovalAllow = process.env.ORDEWELL_APPROVAL_ALLOW;
    const result = await pool.writeSettings({
      env: { ORDEWELL_AUTONOMOUS_MODE: 'true', ORDEWELL_APPROVAL_MODE: 'yolo', ORDEWELL_APPROVAL_ALLOW: 'rm' },
    });

    expect(process.env.ORDEWELL_AUTONOMOUS_MODE).toBe(before);
    expect(process.env.ORDEWELL_APPROVAL_MODE).toBe(beforeApprovalMode);
    expect(process.env.ORDEWELL_APPROVAL_ALLOW).toBe(beforeApprovalAllow);
    expect(result.rejectedEnvKeys)
      .toEqual(['ORDEWELL_AUTONOMOUS_MODE', 'ORDEWELL_APPROVAL_MODE', 'ORDEWELL_APPROVAL_ALLOW']);
  });

  it('refuses the native-shell opt-in, which a daemon write would turn on for every later planner (ADR-0036 N1)', async () => {
    const result = await pool.writeSettings({ env: { ORDEWELL_PLANNER_NATIVE_SHELL: 'true' } });

    expect(process.env.ORDEWELL_PLANNER_NATIVE_SHELL).toBeUndefined();
    expect(result.rejectedEnvKeys).toEqual(['ORDEWELL_PLANNER_NATIVE_SHELL']);
  });

  it('refuses the settings-path override, which would redirect a recursive mkdir', async () => {
    const settingsPath = process.env.ORDEWELL_SETTINGS_PATH;
    const result = await pool.writeSettings({ env: { ORDEWELL_SETTINGS_PATH: path.join(dir, 'evil', 'settings.json') } });

    expect(process.env.ORDEWELL_SETTINGS_PATH).toBe(settingsPath);
    expect(result.rejectedEnvKeys).toEqual(['ORDEWELL_SETTINGS_PATH']);
  });

  it('refuses runtime-option, loader and executable-path variables', async () => {
    const realPath = process.env.PATH;
    const result = await pool.writeSettings({
      env: {
        NODE_OPTIONS: `--require ${path.join(dir, 'pwn.js')}`,
        NODE_PATH: dir,
        LD_PRELOAD: path.join(dir, 'pwn.so'),
        DYLD_INSERT_LIBRARIES: path.join(dir, 'pwn.dylib'),
        PATH: dir,
      },
    });

    expect(process.env.NODE_OPTIONS).toBeUndefined();
    expect(process.env.NODE_PATH).toBeUndefined();
    expect(process.env.LD_PRELOAD).toBeUndefined();
    expect(process.env.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(process.env.PATH).toBe(realPath);
    expect(result.rejectedEnvKeys)
      .toEqual(['NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'PATH']);
  });

  it('applies the admitted keys of a mixed write and names only the refused ones', async () => {
    const result = await pool.writeSettings({
      env: { OPENROUTER_API_KEY: 'sk-or-mixed', NODE_OPTIONS: '--require /tmp/pwn.js' },
    });

    expect(process.env.OPENROUTER_API_KEY).toBe('sk-or-mixed');
    expect(process.env.NODE_OPTIONS).toBeUndefined();
    expect(result.rejectedEnvKeys).toEqual(['NODE_OPTIONS']);
  });

  it('says nothing about rejections when every key was admitted', async () => {
    const result = await pool.writeSettings({ env: { AI_PROVIDER: 'openrouter' } });
    expect(result.rejectedEnvKeys).toBeUndefined();
  });

  it('saves the autonomy level where the next plan reads it, never through the environment', async () => {
    delete process.env.ORDEWELL_AUTONOMOUS_MODE;
    await pool.writeSettings({ autonomousMode: true });

    expect(pool.getSettings().autonomousMode).toBe(true);
    expect(process.env.ORDEWELL_AUTONOMOUS_MODE).toBeUndefined();
  });

  it('invalidates the model catalog of the vendor whose credential or endpoint changed', async () => {
    const resolver = new ModelResolver(
      { getManifest: () => undefined, list: () => [] } as never,
      { getProviderBaseUrl: () => '', getProviderApiKey: () => '', setProviderModelLists: () => {} } as never,
    );
    const invalidate = vi.spyOn(resolver, 'invalidate');
    vi.spyOn(resolver, 'refreshRunnerModels').mockResolvedValue(undefined as never);
    const p = new OrchestratorPool({ modelResolver: resolver });

    await p.writeSettings({ env: { OPENROUTER_API_KEY: 'sk-or-1' } });
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenLastCalledWith({ vendors: ['openrouter'] });

    await p.writeSettings({ env: { OPENROUTER_BASE_URL: 'https://proxy/v1' } });
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenLastCalledWith({ vendors: ['openrouter'] });
    p.destroyAll();
  });

  it('does not invalidate the model catalog on a planner, model or effort switch', async () => {
    const resolver = new ModelResolver(
      { getManifest: () => undefined } as never,
      { getProviderBaseUrl: () => '', getProviderApiKey: () => '', setProviderModelLists: () => {} } as never,
    );
    const invalidate = vi.spyOn(resolver, 'invalidate');
    vi.spyOn(resolver, 'refreshRunnerModels').mockResolvedValue(undefined as never);
    const p = new OrchestratorPool({ modelResolver: resolver, runnerInstallation: { plannerUsability: async () => ({ usable: true as const }), runnerUsability: async () => ({ usable: true as const }), filterInstalled: async () => [] } } as unknown as ConstructorParameters<typeof OrchestratorPool>[0]);

    await p.writeSettings({ env: { AI_PROVIDER: 'codex', ORCHESTRATOR_MODEL: '', ORDEWELL_PLANNER_EFFORT: 'high' } });

    expect(invalidate).not.toHaveBeenCalled();
    p.destroyAll();
  });
});
