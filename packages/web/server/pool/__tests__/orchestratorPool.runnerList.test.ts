import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Hono } from 'hono';
import {
  clearAugmentedPathCache, getProviderMeta, installedPlannerAnswered, PROVIDER_DETECT_PRIORITY, resetInstalledPlanner, RunnerInstallation, type PlannerUsability,
} from '@ordewell/core';
import { OrchestratorPool } from '../orchestratorPool';
import { runnersRoute } from '../../routes/runners';

/**
 * What a runner list costs on a host whose agents are slow to answer: every
 * CLI's `--version` takes a while, as gemini's and kimi's do on a real one,
 * and each spawn is counted. The list is what Settings opens on and what a
 * toggle used to wait for.
 */
describe('the runner list on a slow host', () => {
  const saved = { ...process.env };
  let dir: string;
  let workspace: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ordewell-runner-list-'));
    workspace = join(dir, 'ws');
    mkdirSync(join(workspace, '.git'), { recursive: true });
    process.env.ORDEWELL_SETTINGS_PATH = join(dir, 'settings.json');
    delete process.env.AI_PROVIDER;
    delete process.env.ORCHESTRATOR_MODEL;
    delete process.env.ORDEWELL_ENABLED_RUNNERS;
    for (const provider of PROVIDER_DETECT_PRIORITY) {
      const meta = getProviderMeta(provider);
      for (const key of [...meta.detectEnvVars, meta.baseUrlEnvVar]) if (key) delete process.env[key];
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetInstalledPlanner();
    process.env = { ...saved };
    clearAugmentedPathCache();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A pool whose daemon probe asks a fake host: every command answers after `ms`, and is recorded. */
  function slowHost(ms = 50) {
    const commands: string[] = [];
    const exec = async (command: string) => {
      commands.push(command);
      await new Promise((resolve) => setTimeout(resolve, ms));
      return { stdout: '9.9.9', stderr: '' };
    };
    const authExec = async (command: string) => {
      commands.push(command);
      await new Promise((resolve) => setTimeout(resolve, ms));
      return { code: 0, stdout: '{"loggedIn":true}', stderr: '' };
    };
    const pool = new OrchestratorPool({ codexSandbox: { ensure: async () => undefined, refresh: async () => undefined } });
    const internals = pool as unknown as { registry: ConstructorParameters<typeof RunnerInstallation>[0]; runnerInstallation: RunnerInstallation };
    // Judged as on POSIX: the fake host installs no file a Windows direct spawn could find.
    internals.runnerInstallation = new RunnerInstallation(internals.registry, exec, Date.now, { authExec, launch: { platform: 'linux' } });
    const versions = (): string[] => commands.filter((command) => command.endsWith(' --version'));
    return { pool, commands, versions };
  }

  it('asks each CLI for its version once per list, for the daemon and the workspace together', async () => {
    const { pool, versions } = slowHost();

    const runners = await pool.getInstalledRunners(workspace);

    // Every row is the one host's answer, asked once: no second probe of its own.
    expect(runners.length).toBeGreaterThan(1);
    expect(runners.map((runner) => runner.version)).toEqual(runners.map(() => '9.9.9'));
    expect(versions()).toHaveLength(runners.length);
    expect(versions()).toEqual([...new Set(versions())]);
    pool.destroyAll();
  });

  it('answers a cached list from what the last list found, spawning nothing', async () => {
    const { pool, commands } = slowHost();
    const fresh = await pool.getInstalledRunners(workspace);
    const spawned = commands.length;

    const cached = await pool.getInstalledRunners(workspace, { cached: true });

    expect(commands).toHaveLength(spawned);
    expect(cached).toEqual(fresh);
    pool.destroyAll();
  });

  // The settings read waits on any detection out, so a cached list that
  // started one would hold the Settings page for as long as a sweep takes.
  it('starts no detection for a cached list', async () => {
    const { pool } = slowHost();
    await pool.getInstalledRunners(workspace);
    const detect = vi.spyOn(pool, 'detectInstalledPlanner');

    await pool.getInstalledRunners(workspace, { cached: true });

    expect(detect).not.toHaveBeenCalled();
    expect(installedPlannerAnswered()).toBe(true);
    pool.destroyAll();
  });

  it('still asks the host again for a list that is not cached', async () => {
    const { pool, versions } = slowHost();
    await pool.getInstalledRunners(workspace);
    const asked = versions().length;

    await pool.getInstalledRunners(workspace);

    expect(versions()).toHaveLength(asked * 2);
    pool.destroyAll();
  });

  it('takes cached=1 from the route to the list', async () => {
    const getInstalledRunners = vi.fn(async () => []);
    const route = runnersRoute({
      getInstalledRunners,
      getRunnerState: () => ({ enabledRunners: [], orchestratorModel: '' }),
      discoverPlannerCatalogs: async () => undefined,
    } as unknown as OrchestratorPool);

    await new Hono().route('/api/runners', route).request('/api/runners?workspace=%2Fw&cached=1');
    await new Hono().route('/api/runners', route).request('/api/runners?workspace=%2Fw');

    expect(getInstalledRunners.mock.calls).toEqual([['/w', { cached: true }], ['/w']]);
  });

  /** A probe whose every agent answers only when the test says, so a detection stays out. */
  function hungProbe() {
    const never = new Promise<PlannerUsability>(() => undefined);
    return { plannerUsability: vi.fn(() => never), runnerUsability: vi.fn(() => never), filterInstalled: vi.fn(async () => []), refresh: vi.fn() };
  }

  async function toggle(pool: OrchestratorPool, id: string, enabled: boolean): Promise<Response | 'still waiting'> {
    const answer = new Hono().route('/api/runners', runnersRoute(pool)).request(`/api/runners/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    return Promise.race([answer, new Promise<'still waiting'>((resolve) => setTimeout(() => resolve('still waiting'), 1_000))]);
  }

  it('saves a toggle at once while a detection is out, when an enabled set is saved', async () => {
    writeFileSync(process.env.ORDEWELL_SETTINGS_PATH as string, JSON.stringify({ enabledRunners: ['claude-code', 'codex'] }));
    const pool = new OrchestratorPool({ runnerInstallation: hungProbe(), codexSandbox: { ensure: async () => undefined, refresh: async () => undefined } });
    void pool.detectInstalledPlanner();

    const answer = await toggle(pool, 'codex', false);

    expect(answer).not.toBe('still waiting');
    expect((answer as Response).status).toBe(200);
    expect(JSON.parse(readFileSync(process.env.ORDEWELL_SETTINGS_PATH as string, 'utf8')).enabledRunners).toEqual(['claude-code']);
    pool.destroyAll();
  });

  it('waits for the detection when no enabled set is saved, since the default it changes is the detected one', async () => {
    const pool = new OrchestratorPool({ runnerInstallation: hungProbe(), codexSandbox: { ensure: async () => undefined, refresh: async () => undefined } });
    void pool.detectInstalledPlanner();

    expect(await toggle(pool, 'codex', false)).toBe('still waiting');
    pool.destroyAll();
  });
});
