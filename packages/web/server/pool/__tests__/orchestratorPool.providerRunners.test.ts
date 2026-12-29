import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { PROVIDER_PRIORITY, RunnerInstallation, getProviderMeta, globalEnvFile, isProviderRunner, resetInstalledPlanner } from '@ordewell/core';
import { forgetOrdewellEnv, setEnv } from '@ordewell/core/testing';
import { run } from '../../adapters/run';
import { OrchestratorPool } from '../orchestratorPool';
import { loadSavedCredentials, loadSavedPlannerChoice, saveCredentials } from '../../utils/savedCredentials';

/*
 * The built-in runner is one runner per provider (ADR-0070), listed only while
 * its provider is configured: a provider with no key has no row, so no surface
 * shows it signed out or offers a Log in for it.
 */

const CREDENTIALS = PROVIDER_PRIORITY.flatMap((p) => {
  const meta = getProviderMeta(p);
  return [meta.apiKeyEnvVar, ...meta.detectEnvVars, ...(meta.baseUrlEnvVar ? [meta.baseUrlEnvVar] : [])];
});
const realIsInstalled = RunnerInstallation.prototype.isInstalled;

let dir: string;
let restoreEnv: () => void;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordewell-provider-runners-'));
  restoreEnv = setEnv({
    ...Object.fromEntries(CREDENTIALS.map((name) => [name, undefined])),
    AI_PROVIDER: undefined, ORCHESTRATOR_MODEL: undefined, ORDEWELL_PLANNER_EFFORT: undefined, ORDEWELL_ENABLED_RUNNERS: undefined, ORDEWELL_MAX_PARALLEL: undefined,
    ORDEWELL_CLAUDE_CODE_ENABLED: undefined, ORDEWELL_CODEX_ENABLED: undefined, ORDEWELL_OPENCODE_ENABLED: undefined,
    ORDEWELL_SETTINGS_PATH: join(dir, 'settings.json'),
  });
  // The file's home is this test file's own; each case starts without the file,
  // in a directory that is there, whatever case ran first.
  rmSync(globalEnvFile(), { recursive: true, force: true });
  mkdirSync(dirname(globalEnvFile()), { recursive: true });
  // The coding agents this machine happens to have are not what this is about:
  // only the provider runners answer, by the real rule.
  vi.spyOn(RunnerInstallation.prototype, 'isInstalled').mockImplementation(function (this: RunnerInstallation, runner: string) {
    return isProviderRunner(runner) ? realIsInstalled.call(this, runner) : Promise.resolve(false);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  resetInstalledPlanner();
  restoreEnv();
  rmSync(dir, { recursive: true, force: true });
});

const pool = () => new OrchestratorPool({ codexSandbox: { ensure: async () => undefined, refresh: async () => undefined } });

/**
 * Claude Code installed with its sign-in unread, which never refuses a pick
 * (ADR-0052): a switch to a planner this host cannot run is refused, and these
 * cases judge what a pick saves, not this host's agents.
 */
function claudeCodeInstalled(): void {
  vi.mocked(RunnerInstallation.prototype.isInstalled).mockImplementation(function (this: RunnerInstallation, runner: string) {
    return runner === 'claude-code' ? Promise.resolve(true) : isProviderRunner(runner) ? realIsInstalled.call(this, runner) : Promise.resolve(false);
  });
  vi.spyOn(RunnerInstallation.prototype, 'runnerUsability').mockResolvedValue({ usable: true, auth: { state: 'unknown' } });
}

describe('the daemon\'s runner list', () => {
  it('has no provider runner while no provider has a key, and no runner called Ordewell', async () => {
    const p = pool();
    const runners = await p.getInstalledRunners();
    expect(runners).toEqual([]);
    p.destroyAll();
  });

  it('lists a keyed provider under its own id and name, signed in, unable to plan, with nothing to sign in to', async () => {
    setEnv({ OPENROUTER_API_KEY: 'sk-or-test' });
    const p = pool();
    expect(await p.getInstalledRunners()).toEqual([
      { id: 'openrouter', name: 'OpenRouter', enabled: true, auth: { state: 'signed-in' }, readiness: { kind: 'ready' }, plans: false, provider: 'openrouter', perToken: true },
    ]);
    p.destroyAll();
  });

  it('lists two keyed providers as two runners, both enabled while the user has saved no choice', async () => {
    setEnv({ OPENROUTER_API_KEY: 'sk-or-test', ANTHROPIC_API_KEY: 'sk-ant-test' });
    const p = pool();
    const runners = await p.getInstalledRunners();
    expect(runners.map((r) => [r.id, r.name, r.enabled, r.provider])).toEqual([
      ['openrouter', 'OpenRouter', true, 'openrouter'],
      ['anthropic', 'Anthropic', true, 'anthropic'],
    ]);
    expect(p.getRunnerState().enabledRunners).toEqual(['openrouter', 'anthropic']);
    p.destroyAll();
  });

  it('lists a key set through the settings route at the next look, and never rewrites a saved choice to enable it', async () => {
    const p = pool();
    p.setRunnerEnabled('claude-code', true);
    expect(await p.getInstalledRunners()).toEqual([]);

    await p.writeSettings({ env: { GEMINI_API_KEY: 'g-test' } });

    expect(await p.getInstalledRunners()).toEqual([expect.objectContaining({ id: 'google', name: 'Google Gemini', enabled: false, provider: 'google' })]);
    expect(p.getRunnerState().enabledRunners).toEqual(['claude-code']);
    p.destroyAll();
  });

  it('marks a coding agent that plans as able to, and carries no provider on it', async () => {
    vi.mocked(RunnerInstallation.prototype.isInstalled).mockImplementation(async (runner: string) => runner === 'claude-code');
    vi.spyOn(RunnerInstallation.prototype, 'runnerUsability').mockResolvedValue({ usable: true, auth: { state: 'unknown' } });
    const p = pool();
    const [claude] = await p.getInstalledRunners();
    expect(claude).toMatchObject({ id: 'claude-code', plans: true });
    expect(claude).not.toHaveProperty('provider');
    p.destroyAll();
  });
});

describe('a provider key set through the daemon', () => {
  it('is saved to the global .env, so a daemon started again loads it', async () => {
    const p = pool();
    const answered = await p.writeSettings({ env: { OPENROUTER_API_KEY: 'sk-or-saved', OPENROUTER_BASE_URL: 'http://127.0.0.1:1/v1', ORDEWELL_MAX_PARALLEL: '2' } });
    p.destroyAll();
    expect(answered).not.toHaveProperty('unsavedEnvKeys');

    const saved = readFileSync(globalEnvFile(), 'utf8');
    expect(saved).toContain('OPENROUTER_API_KEY=sk-or-saved\n');
    expect(saved).toContain('OPENROUTER_BASE_URL=http://127.0.0.1:1/v1\n');
    // Parallel tasks is saved beside them, so a daemon started again keeps it.
    expect(saved).toContain('ORDEWELL_MAX_PARALLEL=2\n');
    if (process.platform !== 'win32') expect(statSync(globalEnvFile()).mode & 0o777).toBe(0o600);

    const restarted: NodeJS.ProcessEnv = {};
    loadSavedCredentials(restarted);
    expect(restarted).toMatchObject({ OPENROUTER_API_KEY: 'sk-or-saved', OPENROUTER_BASE_URL: 'http://127.0.0.1:1/v1' });
  });

  // Bug: the desktop's planner and Parallel tasks picks lived in the daemon's
  // environment only, so every daemon restart went back to the defaults.
  it('saves the planner and Parallel tasks it was given, replacing an older pick, and loads them on the next start', async () => {
    claudeCodeInstalled();
    writeFileSync(globalEnvFile(), 'AI_PROVIDER=codex\nORCHESTRATOR_MODEL=old\nORDEWELL_MAX_PARALLEL=9\n');
    const p = pool();
    await p.writeSettings({ env: { AI_PROVIDER: 'claude-code', ORCHESTRATOR_MODEL: 'opus', ORDEWELL_PLANNER_EFFORT: 'high', ORDEWELL_MAX_PARALLEL: '3' } });
    p.destroyAll();

    const restarted: NodeJS.ProcessEnv = {};
    loadSavedPlannerChoice(restarted);
    expect(restarted).toEqual({ AI_PROVIDER: 'claude-code', ORCHESTRATOR_MODEL: 'opus', ORDEWELL_PLANNER_EFFORT: 'high', ORDEWELL_MAX_PARALLEL: '3' });
  });

  it('does not save an inherited planner or Parallel tasks value', async () => {
    const p = pool();
    await p.writeSettings({ env: { AI_PROVIDER: 'claude-code', ORDEWELL_MAX_PARALLEL: '3' }, inherited: true });
    p.destroyAll();
    expect(() => readFileSync(globalEnvFile(), 'utf8')).toThrow();
  });

  // Bug: `AI_PROVIDER=claude-code ordewell plan ...` is a one-off in the shell, but was saved as the user's pick.
  it('does not save a planner switch sent with persist: false, and the file stays as it was', async () => {
    claudeCodeInstalled();
    const saved = 'AI_PROVIDER=codex\nORCHESTRATOR_MODEL=gpt-saved\n';
    writeFileSync(globalEnvFile(), saved);
    loadSavedPlannerChoice();
    const p = pool();
    await p.writeSettings({ env: { AI_PROVIDER: 'claude-code' }, persist: false });
    await p.writeSettings({ env: { ORCHESTRATOR_MODEL: 'opus' }, inherited: true });
    p.destroyAll();
    expect(readFileSync(globalEnvFile(), 'utf8')).toBe(saved);
  });

  it('names Parallel tasks among the unsaved keys when its write fails', async () => {
    mkdirSync(globalEnvFile());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const p = pool();
    const answered = await p.writeSettings({ env: { ORDEWELL_MAX_PARALLEL: '2' } });
    p.destroyAll();
    expect(answered.unsavedEnvKeys).toEqual(['ORDEWELL_MAX_PARALLEL']);
  });

  // Bug: a key held only in the daemon after a failed save matched no line of
  // the file, so every agent and command it started inherited it.
  it('keeps a provider key whose save failed out of the commands it runs', async () => {
    mkdirSync(globalEnvFile());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const p = pool();
    const answered = await p.writeSettings({ env: { ANTHROPIC_API_KEY: 'sk-ant-unsaved-synthetic' } });
    p.destroyAll();
    expect(answered.unsavedEnvKeys).toEqual(['ANTHROPIC_API_KEY']);
    expect(process.env.ANTHROPIC_API_KEY).toBe('sk-ant-unsaved-synthetic');
    try {
      const shown = await run('node', ['-e', 'process.stdout.write(process.env.ANTHROPIC_API_KEY ?? "none")'], { timeout: 10_000 });
      expect(shown.stdout).toBe('none');
    } finally {
      forgetOrdewellEnv();
    }
  });

  it('keeps a launch-time Parallel tasks over the saved one', () => {
    writeFileSync(globalEnvFile(), 'ORDEWELL_MAX_PARALLEL=9\n');
    const env: NodeJS.ProcessEnv = { ORDEWELL_MAX_PARALLEL: '2' };
    loadSavedPlannerChoice(env);
    expect(env.ORDEWELL_MAX_PARALLEL).toBe('2');
  });

  it('saves the web-search backend and key the user set as it saves a provider key, and loads them on the next start (ADR-0027)', async () => {
    const restore = setEnv({ ORDEWELL_WEB_SEARCH: undefined, ORDEWELL_WEB_SEARCH_KEY: undefined, ORDEWELL_WEB_SEARCH_URL: undefined });
    try {
      const p = pool();
      const answered = await p.writeSettings({ env: { ORDEWELL_WEB_SEARCH: 'brave', ORDEWELL_WEB_SEARCH_KEY: 'BSA-saved' } });
      p.destroyAll();
      expect(answered).not.toHaveProperty('unsavedEnvKeys');
      expect(process.env.ORDEWELL_WEB_SEARCH_KEY).toBe('BSA-saved');
      expect(readFileSync(globalEnvFile(), 'utf8')).toBe('ORDEWELL_WEB_SEARCH=brave\nORDEWELL_WEB_SEARCH_KEY=BSA-saved\n');

      const restarted: NodeJS.ProcessEnv = {};
      loadSavedCredentials(restarted);
      expect(restarted).toEqual({ ORDEWELL_WEB_SEARCH: 'brave', ORDEWELL_WEB_SEARCH_KEY: 'BSA-saved' });
    } finally {
      restore();
    }
  });

  it('replaces the key it saved before, and keeps the file\'s other lines', async () => {
    writeFileSync(globalEnvFile(), '# mine\nAI_PROVIDER=claude-code\nOPENROUTER_API_KEY=old\n');
    const p = pool();
    await p.writeSettings({ env: { OPENROUTER_API_KEY: 'new' } });
    p.destroyAll();
    expect(readFileSync(globalEnvFile(), 'utf8')).toBe('# mine\nAI_PROVIDER=claude-code\nOPENROUTER_API_KEY=new\n');
  });

  // Bug: Custom saved with no key kept the key set before, which was then sent to the new endpoint.
  it('takes an emptied key away, from this daemon and from the file, and keeps the endpoint set with it', async () => {
    writeFileSync(globalEnvFile(), '# mine\nOPENAI_COMPATIBLE_API_KEY=sk-old\nOPENAI_COMPATIBLE_BASE_URL=http://old.example/v1\n');
    setEnv({ OPENAI_COMPATIBLE_API_KEY: 'sk-old', OPENAI_COMPATIBLE_BASE_URL: 'http://old.example/v1' });
    const p = pool();
    const answered = await p.writeSettings({ env: { OPENAI_COMPATIBLE_BASE_URL: 'http://localhost:11434/v1', OPENAI_COMPATIBLE_API_KEY: '' } });
    p.destroyAll();
    expect(answered).not.toHaveProperty('unsavedEnvKeys');
    expect(process.env).not.toHaveProperty('OPENAI_COMPATIBLE_API_KEY');
    expect(process.env.OPENAI_COMPATIBLE_BASE_URL).toBe('http://localhost:11434/v1');
    expect(readFileSync(globalEnvFile(), 'utf8')).toBe('# mine\nOPENAI_COMPATIBLE_BASE_URL=http://localhost:11434/v1\n');

    const restarted: NodeJS.ProcessEnv = {};
    loadSavedCredentials(restarted);
    expect(restarted).toEqual({ OPENAI_COMPATIBLE_BASE_URL: 'http://localhost:11434/v1' });
  });

  // Bug: a failed write went to the daemon's log alone, and the response read as saved.
  it('names the keys it could not save, and still uses them for this daemon\'s life', async () => {
    // A directory where the file should be: no write can land there.
    mkdirSync(globalEnvFile());
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const p = pool();
    const answered = await p.writeSettings({ env: { OPENROUTER_API_KEY: 'sk-or-unsaved', ORDEWELL_MAX_PARALLEL: '2' } });
    p.destroyAll();
    expect(answered.unsavedEnvKeys).toEqual(['OPENROUTER_API_KEY', 'ORDEWELL_MAX_PARALLEL']);
    expect(process.env.OPENROUTER_API_KEY).toBe('sk-or-unsaved');
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('could not save the provider key'));
  });

  it('is not saved from an inherited write: a key the client\'s shell exported stays that shell\'s', async () => {
    const p = pool();
    await p.writeSettings({ env: { OPENROUTER_API_KEY: 'sk-or-shell' }, inherited: true });
    p.destroyAll();
    expect(() => readFileSync(globalEnvFile(), 'utf8')).toThrow();
  });

  it('loads only credentials, and never over a variable the daemon was started with', () => {
    writeFileSync(globalEnvFile(), 'OPENROUTER_API_KEY=from-file\nANTHROPIC_API_KEY="quoted"\nAI_PROVIDER=claude-code\nPATH=/evil\n');
    const env: NodeJS.ProcessEnv = { OPENROUTER_API_KEY: 'from-shell' };
    loadSavedCredentials(env);
    expect(env).toEqual({ OPENROUTER_API_KEY: 'from-shell', ANTHROPIC_API_KEY: 'quoted' });
  });

  // Bug: a desktop daemon never read a planner saved with `ordewell planner`,
  // so Settings waited out the startup sweep as though none were named.
  it('loads the saved planner choice, as the CLI does for a daemon it starts, never over the started one', () => {
    writeFileSync(globalEnvFile(), 'AI_PROVIDER=claude-code\nORCHESTRATOR_MODEL=opus\nORDEWELL_PLANNER_EFFORT=high\nOPENROUTER_API_KEY=sk\nPATH=/evil\n');
    const env: NodeJS.ProcessEnv = {};
    loadSavedPlannerChoice(env);
    expect(env).toEqual({ AI_PROVIDER: 'claude-code', ORCHESTRATOR_MODEL: 'opus', ORDEWELL_PLANNER_EFFORT: 'high' });

    const started: NodeJS.ProcessEnv = { AI_PROVIDER: 'codex' };
    loadSavedPlannerChoice(started);
    expect(started).toEqual({ AI_PROVIDER: 'codex', ORCHESTRATOR_MODEL: 'opus', ORDEWELL_PLANNER_EFFORT: 'high' });
  });

  it('refuses a value that would write a second line, saving nothing', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(saveCredentials({ OPENROUTER_API_KEY: 'sk-or\nAI_PROVIDER=evil' })).toEqual(['OPENROUTER_API_KEY']);
    expect(() => readFileSync(globalEnvFile(), 'utf8')).toThrow();
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('line break'));
  });
});
