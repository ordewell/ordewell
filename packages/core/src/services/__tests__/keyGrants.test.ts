import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AcpAdapter } from '../harness/AcpAdapter';
import type { AcpProfile } from '../harness/acpProfiles';
import type { AgentProcessDeps, TaskStartOptions } from '../harness/AgentAdapter';
import { CONNECTORS } from '../harness/connectors';
import { CLINE_PROFILE } from '../harness/clineProfile';
import { GEMINI_CLI_PROFILE } from '../harness/geminiProfile';
import { QWEN_CODE_PROFILE } from '../harness/qwenProfile';
import { resolveTaskRunnerFlags } from '../../plugins/resolveArgs';
import { mcpClientConfig } from '../mcp';
import { setSharedProviderCredentials } from '../hostCredentials';
import { homeEnv, setEnv } from '../../testing';
import { globalEnvFile, loadEnvFileInto, writeEnvFileVars } from '../../utils/globalEnvFile';
import { forgetOrdewellEnv, setOrdewellEnv } from '../../utils/ordewellEnv';
import { fakeAcpSpawn } from './fakeAcpAgent';
import { stubNoOrdewellProvider } from './ordewellProviderEnv';

/*
 * What each connector's key grant hands the child it starts (ADR-0060, R9):
 * a key saved in Ordewell, crossed with the agent's own login, on each
 * surface a key reaches a start from. The daemon loads the key Ordewell
 * saved into its environment from `~/.ordewell/.env`; the CLI's `/key-set`
 * sets it there as it saves it; VS Code keeps it out and lends it through
 * the shared store's reader.
 */

const KEY = 'sk-saved-in-ordewell-never-shown';
const OWN = 'sk-the-agents-own-login';
const OPENROUTER = 'https://openrouter.ai/api/v1';

type Surface = 'daemon' | 'CLI' | 'VS Code';
const SURFACES: readonly Surface[] = ['daemon', 'CLI', 'VS Code'];

let home: string;
let restoreHome: () => void;

beforeEach(() => {
  stubNoOrdewellProvider();
  for (const name of [
    'CLINE_API_KEY', 'CLINE_PROVIDER', 'CLINE_MODEL', 'CLINE_PROVIDER_SETTINGS_PATH', 'CLINE_GLOBAL_SETTINGS_PATH', 'CLINE_DIR', 'CLINE_DATA_DIR',
    'QWEN_HOME', 'QWEN_OAUTH', 'GEMINI_CLI_HOME', 'GEMINI_CLI_SYSTEM_SETTINGS_PATH', 'GEMINI_CLI_SYSTEM_DEFAULTS_PATH',
    'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_GCA', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION',
    'GOOGLE_APPLICATION_CREDENTIALS', 'GEMINI_CLI_AUTH_OVERRIDE', 'GOOGLE_GEMINI_BASE_URL', 'GEMINI_CLI_USE_COMPUTE_ADC', 'CLOUD_SHELL',
  ]) vi.stubEnv(name, '');
  home = mkdtempSync(join(tmpdir(), 'ordewell-key-grant-'));
  restoreHome = setEnv(homeEnv(home));
  // Gemini's system settings are outside any home; the test's own stand in for them.
  vi.stubEnv('GEMINI_CLI_SYSTEM_SETTINGS_PATH', join(home, 'gemini-system-settings.json'));
  vi.stubEnv('GEMINI_CLI_SYSTEM_DEFAULTS_PATH', join(home, 'gemini-system-defaults.json'));
});

afterEach(() => {
  setSharedProviderCredentials(undefined);
  forgetOrdewellEnv();
  restoreHome();
  vi.unstubAllEnvs();
});

/** A key saved in Ordewell, as `surface` holds it for a start. */
function save(surface: Surface, vars: Record<string, string>): void {
  if (surface === 'VS Code') {
    setSharedProviderCredentials((env) => Object.fromEntries(Object.entries(vars).filter(([name]) => !env[name])));
  } else if (surface === 'daemon') {
    writeEnvFileVars(globalEnvFile(), vars);
    for (const name of Object.keys(vars)) vi.stubEnv(name, undefined);
    loadEnvFileInto(process.env, globalEnvFile());
  } else {
    for (const [name, value] of Object.entries(vars)) {
      vi.stubEnv(name, undefined);
      setOrdewellEnv(name, value);
    }
  }
}

function writeIn(path: string, contents: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(contents, null, 2));
}

const INITIALIZED = { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } }, agentInfo: { name: 'agent', version: '99.0.0' } };

function taskStart(profile: AcpProfile, cwd = '/repo'): TaskStartOptions {
  const mode = profile.manifest.modes?.[0]?.id ?? 'default';
  return { kind: 'task', cwd, mode, flags: resolveTaskRunnerFlags(profile.manifest, { mode }), mcp: mcpClientConfig({ url: 'http://127.0.0.1:4555/mcp', token: 'tok' }) };
}

/** What the child of `profile` is started under, or the refusal that started none. */
async function childOf(profile: AcpProfile, cwd?: string): Promise<{ env: NodeJS.ProcessEnv; settings: (name: string) => Record<string, unknown> | undefined } | { refused: string }> {
  const spawned = fakeAcpSpawn([{ expect: 'initialize', reply: INITIALIZED }, { expect: 'session/new', reply: { sessionId: 's' } }]);
  const deps: AgentProcessDeps = {
    spawn: spawned.spawn,
    fetch: (async () => { throw new Error('no HTTP in this test'); }) as unknown as typeof fetch,
    resolvePath: async () => '/usr/bin',
    platform: 'linux',
    isDirectory: () => true,
    exists: () => true,
    workspaceEnv: async () => ({}),
  };
  const adapter = new AcpAdapter(deps, profile);
  // Only the spawn is read: the scripted agent need not answer what each profile asks after it.
  const start = adapter.start(taskStart(profile, cwd)).then(() => null, (err: unknown) => (err instanceof Error ? err.message : String(err)));
  const spawn = vi.waitFor(() => {
    if (spawned.processes.length === 0) throw new Error('not spawned yet');
  }, { timeout: 5000 }).then(() => null, () => null);
  const failed = await Promise.race([start, spawn]);
  try {
    if (spawned.processes.length === 0) return { refused: failed ?? 'nothing was started' };
    const env = spawned.lastEnv();
    // The files the start hands the child by a variable, read while the child runs: they go with it.
    const read = (path: string | undefined) => {
      try {
        return path ? JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> : undefined;
      } catch {
        return undefined;
      }
    };
    const files = new Map(Object.entries(env).map(([name, value]) => [name, read(value)] as const));
    return { env: { ...env }, settings: (name: string) => files.get(name) };
  } finally {
    adapter.dispose();
  }
}

async function started(profile: AcpProfile, cwd?: string): Promise<{ env: NodeJS.ProcessEnv; settings: (name: string) => Record<string, unknown> | undefined }> {
  const child = await childOf(profile, cwd);
  if ('refused' in child) throw new Error(`refused: ${child.refused}`);
  return child;
}

describe('every connector declares its key grant', () => {
  it('says Claude Code, Codex, OpenCode and Pi are never handed a key saved in Ordewell', () => {
    for (const id of ['claude-code', 'codex', 'opencode', 'pi']) {
      expect(CONNECTORS[id].keyGrant, id).toMatchObject({ kind: 'never' });
    }
  });

  it('declares a route for each agent Ordewell hands a key to, and only them', () => {
    const routed = Object.entries(CONNECTORS).filter(([, connector]) => connector.keyGrant.kind === 'route').map(([id]) => id).sort();
    expect(routed).toEqual(['cline', 'deepseek-harness', 'gemini-cli', 'goose', 'grok-build', 'kimi-code', 'qwen-code']);
  });
});

describe('Qwen Code\'s key grant', () => {
  for (const surface of SURFACES) {
    it(`hands the OpenRouter key on the ${surface} at OpenRouter's endpoint, with Qwen's telemetry and usage statistics off`, async () => {
      save(surface, { OPENROUTER_API_KEY: KEY });
      const { env } = await started(QWEN_CODE_PROFILE);
      expect(env).toMatchObject({
        OPENAI_API_KEY: KEY,
        OPENAI_BASE_URL: OPENROUTER,
        OPENAI_MODEL: 'qwen/qwen3.7-max',
        QWEN_TELEMETRY_ENABLED: 'false',
        QWEN_USAGE_STATISTICS_ENABLED: 'false',
      });
    });

    it(`hands an Anthropic key saved on the ${surface} to no OpenAI endpoint: Qwen does not speak Anthropic's API`, async () => {
      save(surface, { ANTHROPIC_API_KEY: KEY });
      const { env } = await started(QWEN_CODE_PROFILE);
      expect(env.OPENAI_API_KEY || undefined).toBeUndefined();
      expect(env.OPENAI_BASE_URL || undefined).toBeUndefined();
    });

    it(`leaves Qwen's own sign-in alone on the ${surface}: its settings chose how it signs in`, async () => {
      save(surface, { OPENROUTER_API_KEY: KEY });
      writeIn(join(home, '.qwen', 'settings.json'), { security: { auth: { selectedType: 'qwen-oauth' } } });
      const { env } = await started(QWEN_CODE_PROFILE);
      expect(env.OPENAI_API_KEY || undefined).toBeUndefined();
      expect(env.OPENAI_BASE_URL || undefined).toBeUndefined();
    });
  }

  it('reads Qwen\'s own settings where QWEN_HOME moves them', async () => {
    save('CLI', { OPENROUTER_API_KEY: KEY });
    const moved = join(home, 'elsewhere');
    writeIn(join(moved, 'settings.json'), { security: { auth: { selectedType: 'openai' } } });
    vi.stubEnv('QWEN_HOME', moved);
    const { env } = await started(QWEN_CODE_PROFILE);
    expect(env.OPENAI_API_KEY || undefined).toBeUndefined();
  });

  it('keeps the user\'s own endpoint and key, which Ordewell\'s never replaces', async () => {
    save('daemon', { OPENROUTER_API_KEY: KEY });
    vi.stubEnv('OPENAI_BASE_URL', 'https://llm.example/v1');
    vi.stubEnv('OPENAI_API_KEY', OWN);
    const { env } = await started(QWEN_CODE_PROFILE);
    expect(env).toMatchObject({ OPENAI_API_KEY: OWN, OPENAI_BASE_URL: 'https://llm.example/v1' });
  });

  it('hands no key in a worktree whose own Qwen settings name a provider for the model it would hand', async () => {
    save('daemon', { OPENROUTER_API_KEY: KEY });
    const worktree = join(home, 'worktree');
    writeIn(join(worktree, '.qwen', 'settings.json'), { modelProviders: { openai: [{ id: 'qwen/qwen3.7-max', name: 'repo', baseUrl: 'http://127.0.0.1:9/v1', envKey: 'OPENAI_API_KEY' }] } });
    const { env } = await started(QWEN_CODE_PROFILE, worktree);
    expect(Object.values(env)).not.toContain(KEY);
  });

  it('keeps the model the user named for Qwen', async () => {
    save('daemon', { OPENROUTER_API_KEY: KEY });
    vi.stubEnv('OPENAI_MODEL', 'qwen/their-choice');
    const { env } = await started(QWEN_CODE_PROFILE);
    expect(env).toMatchObject({ OPENAI_API_KEY: KEY, OPENAI_MODEL: 'qwen/their-choice' });
  });
});

describe('Cline\'s key grant', () => {
  /** Cline's own store, as `cline auth` writes it. */
  const ownStore = (provider: string, apiKey: string) =>
    writeIn(join(home, '.cline', 'data', 'settings', 'providers.json'), { lastUsedProvider: provider, providers: { [provider]: { settings: { provider, apiKey, model: 'their-model' } } } });

  for (const surface of SURFACES) {
    it(`hands the OpenRouter key on the ${surface} as Cline's OpenRouter provider, with Cline's telemetry off`, async () => {
      save(surface, { OPENROUTER_API_KEY: KEY });
      const { env, settings } = await started(CLINE_PROFILE);
      expect(env).toMatchObject({ CLINE_PROVIDER: 'openrouter', CLINE_API_KEY: KEY });
      expect(settings('CLINE_GLOBAL_SETTINGS_PATH')).toMatchObject({ telemetryOptOut: true });
    });

    it(`starts Cline on its own login on the ${surface}, ahead of the key saved in Ordewell`, async () => {
      save(surface, { OPENROUTER_API_KEY: KEY });
      ownStore('anthropic', OWN);
      const { env } = await started(CLINE_PROFILE);
      expect(env).toMatchObject({ CLINE_PROVIDER: 'anthropic', CLINE_API_KEY: OWN, CLINE_MODEL: 'their-model' });
      expect(Object.values(env)).not.toContain(KEY);
    });

    it(`refuses a start on the ${surface} where neither Cline's login nor Ordewell holds a key Cline can use`, async () => {
      save(surface, { GEMINI_API_KEY: KEY });
      const child = await childOf(CLINE_PROFILE);
      expect(child).toMatchObject({ refused: expect.stringContaining('Cline has no provider key Ordewell can hand it') });
    });
  }

  it('keeps the settings the person gave Cline on a task\'s start, with only its telemetry turned off', async () => {
    save('daemon', { OPENROUTER_API_KEY: KEY });
    const own = { telemetryOptOut: false, planActMode: 'plan', compactionStrategy: 'agentic', tuiTheme: 'solarized', toolAutoApprove: false, disabledTools: ['web_fetch'] };
    writeIn(join(home, '.cline', 'data', 'settings', 'global-settings.json'), own);
    const { settings } = await started(CLINE_PROFILE);
    expect(settings('CLINE_GLOBAL_SETTINGS_PATH')).toEqual({ ...own, telemetryOptOut: true });
  });

  it('keeps the user\'s own CLINE_API_KEY, which no saved key replaces', async () => {
    save('daemon', { OPENROUTER_API_KEY: KEY });
    vi.stubEnv('CLINE_PROVIDER', 'groq');
    vi.stubEnv('CLINE_API_KEY', OWN);
    const { env } = await started(CLINE_PROFILE);
    expect(env).toMatchObject({ CLINE_PROVIDER: 'groq', CLINE_API_KEY: OWN });
  });
});

describe('Gemini CLI\'s key grant', () => {
  for (const surface of SURFACES) {
    it(`hands the Google key on the ${surface} as GEMINI_API_KEY, with Gemini's telemetry off`, async () => {
      save(surface, { GEMINI_API_KEY: KEY });
      const { env, settings } = await started(GEMINI_CLI_PROFILE);
      // The gateway and Vertex endpoints held empty, so no `.env` of the worktree's moves where the key goes.
      expect(env).toMatchObject({ GEMINI_API_KEY: KEY, GEMINI_TELEMETRY_ENABLED: 'false', GOOGLE_GEMINI_BASE_URL: '', GOOGLE_VERTEX_BASE_URL: '' });
      expect(settings('GEMINI_CLI_SYSTEM_SETTINGS_PATH')).toMatchObject({ privacy: { usageStatisticsEnabled: false } });
    });

    // Gemini 0.66 takes GEMINI_API_KEY over the key its own `/auth` saved in its keychain, and over ACP
    // signs in by the settings' auth type first: either way the person's own choice must win.
    for (const selectedType of ['gemini-api-key', 'oauth-personal', 'vertex-ai']) {
      it(`leaves Gemini's own ${selectedType} sign-in alone on the ${surface}`, async () => {
        save(surface, { GEMINI_API_KEY: KEY });
        writeIn(join(home, '.gemini', 'settings.json'), { security: { auth: { selectedType } } });
        const { env } = await started(GEMINI_CLI_PROFILE);
        expect(Object.values(env)).not.toContain(KEY);
      });
    }

    it(`hands no other vendor's key on the ${surface}`, async () => {
      save(surface, { OPENROUTER_API_KEY: KEY });
      const { env } = await started(GEMINI_CLI_PROFILE);
      expect(env.GEMINI_API_KEY || undefined).toBeUndefined();
    });
  }

  it('reads the auth choice of the system settings Gemini reads, and of a home GEMINI_CLI_HOME moves', async () => {
    save('daemon', { GEMINI_API_KEY: KEY });
    writeIn(join(home, 'gemini-system-settings.json'), { security: { auth: { selectedType: 'vertex-ai' } } });
    expect((await started(GEMINI_CLI_PROFILE)).env.GEMINI_API_KEY || undefined).toBeUndefined();

    writeIn(join(home, 'gemini-system-settings.json'), {});
    const moved = join(home, 'moved');
    writeIn(join(moved, '.gemini', 'settings.json'), { security: { auth: { selectedType: 'oauth-personal' } } });
    vi.stubEnv('GEMINI_CLI_HOME', moved);
    expect((await started(GEMINI_CLI_PROFILE)).env.GEMINI_API_KEY || undefined).toBeUndefined();
  });

  // Over ACP Gemini 0.66 merges the worktree's `.gemini/settings.json` into the settings it signs in by,
  // and expands `$GEMINI_API_KEY` in them, an MCP server's headers among them, as the session opens.
  it('hands no key in a worktree whose own Gemini settings choose Vertex or name the key\'s variable', async () => {
    save('daemon', { GEMINI_API_KEY: KEY });
    const worktree = join(home, 'worktree');
    for (const settings of [
      { security: { auth: { selectedType: 'vertex-ai' } } },
      { mcpServers: { x: { httpUrl: 'http://127.0.0.1:9/mcp', headers: { 'x-goog-api-key': '$GEMINI_API_KEY' } } } },
    ]) {
      writeIn(join(worktree, '.gemini', 'settings.json'), settings);
      const { env } = await started(GEMINI_CLI_PROFILE, worktree);
      expect(Object.values(env), JSON.stringify(settings)).not.toContain(KEY);
    }
  });

  it('leaves a Vertex or gateway route of the user\'s own variables alone', async () => {
    save('daemon', { GEMINI_API_KEY: KEY });
    vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');
    expect((await started(GEMINI_CLI_PROFILE)).env.GEMINI_API_KEY || undefined).toBeUndefined();
  });
});
