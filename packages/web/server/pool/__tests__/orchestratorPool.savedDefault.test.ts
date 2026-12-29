import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { CliAgentAiService, ModelResolver, OpenAiService, GeminiService, SettingsService, globalEnvFile, readEnvFile, type IConfig, type ConversationTurn } from '@ordewell/core';
import { homeEnv, setEnv } from '@ordewell/core/testing';
import { OrchestratorPool } from '../orchestratorPool';
import { loadSavedPlannerChoice, saveChoices } from '../../utils/savedCredentials';

// The daemon's planner choice is the default a new session starts from
// (ADR-0085), and it is saved to `~/.ordewell/.env` whenever it moves, so a
// daemon started again seeds new sessions from the last one. A session's own
// choice stays in its plan. A restart here is a fresh load of the file into a
// fresh environment, and a fresh pool.

function inertResolver(): ModelResolver {
  const registry = { getManifest: () => undefined } as unknown as ConstructorParameters<typeof ModelResolver>[0];
  return new ModelResolver(registry, {} as IConfig);
}

const turn: ConversationTurn = { kind: 'message', text: 'hi', researchLog: [] };
const PLANNER_ENV = ['AI_PROVIDER', 'ORCHESTRATOR_MODEL', 'ORDEWELL_PLANNER_EFFORT', 'ORDEWELL_MAX_PARALLEL', 'ORDEWELL_TRACES', 'ORDEWELL_TRACES_PORT', 'ORDEWELL_TRACES_PATH'] as const;

describe('the default planner choice saved by the daemon', () => {
  let dir: string;
  let workspace: string;
  let pool: OrchestratorPool;
  let restoreEnv: () => void;

  /** A daemon started again with the environment it was launched with, `launch`, and the saved file loaded under it. */
  function restart(launch: Partial<Record<(typeof PLANNER_ENV)[number], string>> = {}): void {
    pool.destroyAll();
    for (const key of PLANNER_ENV) delete process.env[key];
    Object.assign(process.env, launch);
    loadSavedPlannerChoice();
    pool = new OrchestratorPool({ modelResolver: inertResolver() });
  }

  it('saves trace settings independently and rejects invalid edits before writing', async () => {
    await pool.writeSettings({ env: { ORDEWELL_TRACES: 'true', ORDEWELL_TRACES_PORT: '6006', ORDEWELL_TRACES_PATH: '/x' } });
    restart();
    expect(pool.getSettings().traces).toEqual({ enabled: true, port: 6006, path: '/x' });
    await expect(pool.writeSettings({ env: { ORDEWELL_TRACES_PATH: '//host' } })).rejects.toThrow(/single slash/);
    await expect(pool.writeSettings({ env: { ORDEWELL_TRACES_PORT: '65536' } })).rejects.toThrow(/whole port/);
    await pool.writeSettings({ env: { ORDEWELL_TRACES: 'false' } });
    restart();
    expect(pool.getSettings().traces).toEqual({ enabled: false, port: 6006, path: '/x' });
  });

  beforeEach(() => {
    vi.spyOn(OpenAiService.prototype, 'startConversation').mockResolvedValue(turn);
    vi.spyOn(GeminiService.prototype, 'startConversation').mockResolvedValue(turn);
    dir = mkdtempSync(join(tmpdir(), 'ordewell-pool-saved-default-'));
    workspace = join(dir, 'ws');
    mkdirSync(workspace);
    mkdirSync(join(workspace, '.git'));
    restoreEnv = setEnv({
      ...homeEnv(join(dir, 'home')),
      ORDEWELL_SETTINGS_PATH: join(dir, 'settings.json'),
      ORDEWELL_ENABLED_RUNNERS: 'claude-code',
      OPENROUTER_API_KEY: 'sk-or-test',
      GEMINI_API_KEY: 'gemini-test',
      AI_PROVIDER: 'openrouter',
      ORCHESTRATOR_MODEL: 'openrouter/auto',
      ORDEWELL_PLANNER_EFFORT: undefined,
      ORDEWELL_MAX_PARALLEL: undefined, ORDEWELL_TRACES: undefined, ORDEWELL_TRACES_PORT: undefined, ORDEWELL_TRACES_PATH: undefined,
    });
    mkdirSync(dirname(globalEnvFile()), { recursive: true });
    pool = new OrchestratorPool({ modelResolver: inertResolver() });
  });

  afterEach(() => {
    pool.destroyAll();
    restoreEnv();
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('saves a pick made in a session, and a new session after a restart starts from it', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } }, 'session-a');
    expect(readEnvFile(globalEnvFile())).toMatchObject({ AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' });

    restart();

    expect(pool.getSettings()).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro' });
    await pool.startPlanning('session-c', 'Add a queue', ['claude-code'], workspace);
    expect(pool.getSettings('session-c')).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro' });
    expect(GeminiService.prototype.startConversation).toHaveBeenCalledTimes(1);
  });

  it('saves the default as it follows a message sent in a session planning with another choice', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.startPlanning('session-b', 'Add a cache', ['claude-code'], workspace);
    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } }, 'session-a');
    expect(readEnvFile(globalEnvFile())).toMatchObject({ AI_PROVIDER: 'google' });

    await pool.continuePlanning('session-b', 'Use an LRU', undefined);

    expect(readEnvFile(globalEnvFile())).toMatchObject({ AI_PROVIDER: 'openrouter', ORCHESTRATOR_MODEL: 'openrouter/auto' });
    restart();
    expect(pool.getSettings()).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });
  });

  it('does not save a turn the user did not send', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } }, 'session-a');
    await pool.writeSettings({ env: { AI_PROVIDER: 'openrouter', ORCHESTRATOR_MODEL: 'openrouter/auto' } });
    const saved = readFileSync(globalEnvFile(), 'utf8');

    await pool.session('session-a', undefined).continueConversation('Run update: task #1 passed');

    expect(readFileSync(globalEnvFile(), 'utf8')).toBe(saved);
  });

  // A name set twice reads as its last line; a write would take the first out.
  it('leaves the file as it is when the default moves to the value it already holds', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } }, 'session-a');
    const held = `AI_PROVIDER=stale\n${readFileSync(globalEnvFile(), 'utf8')}`;
    writeFileSync(globalEnvFile(), held);

    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } }, 'session-a');
    expect(saveChoices({ AI_PROVIDER: 'google' })).toEqual([]);

    expect(readFileSync(globalEnvFile(), 'utf8')).toBe(held);
  });

  it('opens a saved session with its own choice, whatever default the file holds after a restart', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' }, plannerThinkingEffort: 'low' }, 'session-a');
    await pool.writeSettings({ env: { AI_PROVIDER: 'openrouter', ORCHESTRATOR_MODEL: 'openrouter/auto' } });
    expect(readEnvFile(globalEnvFile())).toMatchObject({ AI_PROVIDER: 'openrouter', ORCHESTRATOR_MODEL: 'openrouter/auto' });

    restart();
    pool.adoptSavedSession('session-a', workspace);

    expect(pool.getSettings('session-a')).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro', plannerThinkingEffort: 'low' });
    expect(pool.getSettings()).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });
    await pool.continuePlanning('session-a', 'Use a token bucket', undefined);
    expect(GeminiService.prototype.startConversation).toHaveBeenCalledTimes(1);
  });

  it('does not save a pick sent with persist: false, in a session or in none', async () => {
    const saved = 'AI_PROVIDER=openrouter\nORCHESTRATOR_MODEL=openrouter/auto\n';
    writeFileSync(globalEnvFile(), saved);
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);

    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' }, persist: false }, 'session-a');
    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-flash', ORDEWELL_MAX_PARALLEL: '5' }, persist: false });

    expect(pool.getSettings()).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-flash' });
    expect(readFileSync(globalEnvFile(), 'utf8')).toBe(saved);
  });

  it('keeps a planner set in the environment the daemon was launched with over the saved one', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } }, 'session-a');

    restart({ AI_PROVIDER: 'openrouter', ORCHESTRATOR_MODEL: 'openrouter/auto' });

    expect(pool.getSettings()).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });
  });

  it('saves Parallel tasks machine-wide and loads it at start, a launch-time value winning', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.writeSettings({ env: { ORDEWELL_MAX_PARALLEL: '4' } }, 'session-a');
    expect(readEnvFile(globalEnvFile())).toMatchObject({ ORDEWELL_MAX_PARALLEL: '4' });

    restart();
    expect(process.env.ORDEWELL_MAX_PARALLEL).toBe('4');
    restart({ ORDEWELL_MAX_PARALLEL: '2' });
    expect(process.env.ORDEWELL_MAX_PARALLEL).toBe('2');
  });

  it('names the planner keys among the unsaved ones when a pick in a session cannot be saved', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    rmSync(globalEnvFile(), { force: true });
    mkdirSync(globalEnvFile());
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const answered = await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } }, 'session-a');

    expect(answered).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro' });
    expect(answered.unsavedEnvKeys).toEqual(expect.arrayContaining(['AI_PROVIDER', 'ORCHESTRATOR_MODEL']));
    expect(process.env.AI_PROVIDER).toBe('google');
  });

  // Bug: a default moved by a message has no write to answer, so its failed save was only logged.
  it('reports a failed save of a default moved by a message on the next settings read, until a save succeeds', async () => {
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.startPlanning('session-b', 'Add a cache', ['claude-code'], workspace);
    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } }, 'session-a');
    rmSync(globalEnvFile(), { force: true });
    mkdirSync(globalEnvFile());
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await pool.continuePlanning('session-b', 'Use an LRU', undefined);

    expect(pool.getSettings()).toMatchObject({ aiProvider: 'openrouter' });
    expect(pool.getSettings().unsavedEnvKeys).toEqual(expect.arrayContaining(['AI_PROVIDER', 'ORCHESTRATOR_MODEL']));
    // A write that saves nothing of its own still names what is not saved.
    expect((await pool.writeSettings({ modelAllowlist: {} })).unsavedEnvKeys).toEqual(expect.arrayContaining(['AI_PROVIDER']));

    rmSync(globalEnvFile(), { recursive: true, force: true });
    await pool.continuePlanning('session-a', 'Use a token bucket', undefined);
    expect(readEnvFile(globalEnvFile())).toMatchObject({ AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' });
    expect(pool.getSettings()).not.toHaveProperty('unsavedEnvKeys');
  });

  it('reports a failed save of a default moved by a new session that names its planner', async () => {
    rmSync(globalEnvFile(), { force: true });
    mkdirSync(globalEnvFile());
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace, undefined, { planner: { provider: 'google', model: 'gemini-2.5-pro' } });

    expect(pool.getSettings()).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro' });
    expect(pool.getSettings().unsavedEnvKeys).toEqual(expect.arrayContaining(['AI_PROVIDER', 'ORCHESTRATOR_MODEL']));
  });

  // `AI_PROVIDER=google ordewell plan …`: the shell's planner is no pick, so the default every new session starts from stays.
  it('starts a session with the planner its client\'s environment names, and moves no default for it, then or on a reply', async () => {
    new SettingsService().setPlannerModel('google', { model: 'gemini-2.5-pro' });
    const saved = existsSync(globalEnvFile()) ? readFileSync(globalEnvFile(), 'utf8') : undefined;

    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace, undefined, { inheritedPlanner: { provider: 'google' } });
    expect(pool.getSettings('session-a')).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro' });
    expect(GeminiService.prototype.startConversation).toHaveBeenCalledTimes(1);
    await pool.continuePlanning('session-a', 'Use an LRU', undefined);

    expect(pool.getSettings()).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });
    expect(existsSync(globalEnvFile()) ? readFileSync(globalEnvFile(), 'utf8') : undefined).toBe(saved);

    // A pick made in that session is a pick: the default follows it.
    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } }, 'session-a');
    expect(pool.getSettings()).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-pro' });
  });

  // Bug: `AI_PROVIDER=google ORCHESTRATOR_MODEL=gemini-2.5-flash ordewell plan …` sent the model as a write with no session:
  // the session planned with the model remembered for Gemini, and the default took the shell's model beside OpenRouter.
  it('starts a session with the model and effort its client\'s environment names beside the planner, which move no default and are not remembered', async () => {
    new SettingsService().setPlannerModel('google', { model: 'gemini-2.5-pro' });
    const saved = existsSync(globalEnvFile()) ? readFileSync(globalEnvFile(), 'utf8') : undefined;

    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace, undefined, {
      inheritedPlanner: { provider: 'google', model: 'gemini-2.5-flash', effort: 'low' },
    });
    expect(pool.getSettings('session-a')).toMatchObject({ aiProvider: 'google', orchestratorModel: 'gemini-2.5-flash', plannerThinkingEffort: 'low' });
    await pool.continuePlanning('session-a', 'Use an LRU', undefined);

    expect(pool.getSettings()).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });
    expect(process.env.ORCHESTRATOR_MODEL).toBe('openrouter/auto');
    expect(existsSync(globalEnvFile()) ? readFileSync(globalEnvFile(), 'utf8') : undefined).toBe(saved);
    expect(new SettingsService().getPlannerModel('google')).toEqual({ model: 'gemini-2.5-pro' });
    await pool.startPlanning('session-b', 'Add a queue', ['claude-code'], workspace);
    expect(pool.getSettings('session-b')).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });
  });

  it('reads past a vendor\'s slug its client\'s environment names beside a coding agent, and remembers nothing', async () => {
    vi.spyOn(CliAgentAiService.prototype, 'startConversation').mockResolvedValue(turn);
    // Signed in: this is about the model, not the agent's readiness (ADR-0052).
    vi.spyOn(pool, 'refuseBlockedRunner').mockResolvedValue(undefined);

    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace, undefined, {
      inheritedPlanner: { provider: 'claude-code', model: 'openai/gpt-4o', effort: 'high' },
    });

    expect(pool.getSettings('session-a')).toMatchObject({ aiProvider: 'claude-code', orchestratorModel: '', plannerThinkingEffort: '' });
    expect(new SettingsService().getAll().plannerModels).toBeUndefined();
    expect(pool.getSettings()).toMatchObject({ aiProvider: 'openrouter', orchestratorModel: 'openrouter/auto' });
  });

  // Bug: the CLI and the TUI keep an empty effort line, which the daemon read as another value and rewrote.
  it('leaves a file holding an empty effort line as it is when a pick lands on the same default', async () => {
    const held = 'AI_PROVIDER=google\nORCHESTRATOR_MODEL=gemini-2.5-pro\nORDEWELL_PLANNER_EFFORT=\n';
    writeFileSync(globalEnvFile(), held);
    restart();
    await pool.startPlanning('session-a', 'Add a limiter', ['claude-code'], workspace);
    await pool.writeSettings({ env: { AI_PROVIDER: 'google', ORCHESTRATOR_MODEL: 'gemini-2.5-pro' } }, 'session-a');
    expect(readFileSync(globalEnvFile(), 'utf8')).toBe(held);
  });

  it('writes only the choices that changed, keeping an empty line it would not change', () => {
    writeFileSync(globalEnvFile(), 'AI_PROVIDER=google\nORCHESTRATOR_MODEL=gemini-2.5-pro\nORDEWELL_PLANNER_EFFORT=\n');
    expect(saveChoices({ AI_PROVIDER: 'openrouter', ORCHESTRATOR_MODEL: 'gemini-2.5-pro', ORDEWELL_PLANNER_EFFORT: '' })).toEqual([]);
    expect(readFileSync(globalEnvFile(), 'utf8')).toBe('AI_PROVIDER=openrouter\nORCHESTRATOR_MODEL=gemini-2.5-pro\nORDEWELL_PLANNER_EFFORT=\n');
  });
});
