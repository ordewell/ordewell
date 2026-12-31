import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setSharedProviderCredentials } from '../../hostCredentials';
import { routeCredentials } from '../acpKeyRoute';
import { clineGlobalSettings, clineKeyRoute } from '../clineKeyRoute';
import { privateTempDir, type PrivateTempDir } from '../../../utils/privateTempDir';

/** Cline's route as a start reads it: its own login's variables, else the key's. */
const clineStart = (deps: Parameters<typeof clineKeyRoute>[0]) => {
  const credentials = routeCredentials(clineKeyRoute(deps));
  return (context: Parameters<typeof credentials>[0]) => credentials({ files, ...context });
};

/** The private directory a start hands Cline its global settings in, made on first use. */
let dir: PrivateTempDir | null = null;
const files = () => (dir ??= privateTempDir('acp'));

/** The copy of Cline's global settings, with its telemetry off, that comes with every key saved in Ordewell. */
const SETTINGS = { CLINE_GLOBAL_SETTINGS_PATH: expect.any(String) };

const KEY = 'sk-or-v1-cline-key-never-shown';
const OTHER_KEY = 'sk-ant-other-provider-key';
const ORDEWELL_KEY = 'sk-or-v1-ordewell-own-key-never-shown';

const ROUTES = 'Run `cline auth` and choose a provider with its API key (a Cline or ClinePass account sign-in leaves no key Ordewell can read), or save the key of a provider Cline offers, such as OpenRouter, with `/key-set` in the terminal or the Desktop app, or set CLINE_PROVIDER and CLINE_API_KEY in Ordewell\'s environment.';
const NONE = 'Cline has no provider key Ordewell can hand it: Ordewell holds none for a provider Cline offers, and ';

let home: string;
let storePath: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ordewell-cline-'));
  storePath = join(home, '.cline', 'data', 'settings', 'providers.json');
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  dir?.remove();
  dir = null;
});

function store(contents: unknown, path = storePath): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, typeof contents === 'string' ? contents : JSON.stringify(contents), { mode: 0o600 });
}

/** Cline 3.0.74's store after `cline auth` with an OpenRouter key, then an Anthropic one, then OpenRouter chosen again. */
function signedIn(lastUsedProvider = 'openrouter') {
  return {
    version: 1,
    lastUsedProvider,
    modes: {},
    providers: {
      openrouter: { settings: { provider: 'openrouter', apiKey: KEY, model: 'openai/gpt-4.1-mini' }, updatedAt: '2026-11-01T10:00:00.000Z', tokenSource: 'manual' },
      anthropic: { settings: { provider: 'anthropic', apiKey: OTHER_KEY, model: 'claude-sonnet-5-5' }, updatedAt: '2026-10-01T10:00:00.000Z', tokenSource: 'manual' },
    },
  };
}

const read = (env: Record<string, string | undefined> = {}, kind: 'planner' | 'task' = 'task') =>
  clineStart({ homedir: () => home })({ env, kind });

async function refusal(env: Record<string, string | undefined> = {}): Promise<string> {
  const error = await read(env).then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  const message = (error as Error).message;
  expect(message).toContain(ROUTES);
  expect(`${message}\n${(error as Error).stack}`).not.toContain(KEY);
  expect(`${message}\n${(error as Error).stack}`).not.toContain(OTHER_KEY);
  expect(`${message}\n${(error as Error).stack}`).not.toContain(ORDEWELL_KEY);
  return message;
}

describe('Cline\'s key route', () => {
  it('hands the provider, key and model of the entry the user last used, and no other', async () => {
    store(signedIn());
    expect(await read()).toEqual({ CLINE_PROVIDER: 'openrouter', CLINE_API_KEY: KEY, CLINE_MODEL: 'openai/gpt-4.1-mini' });

    store(signedIn('anthropic'));
    expect(await read()).toEqual({ CLINE_PROVIDER: 'anthropic', CLINE_API_KEY: OTHER_KEY, CLINE_MODEL: 'claude-sonnet-5-5' });
  });

  it('reads the store CLINE_PROVIDER_SETTINGS_PATH names, the workspace\'s own included, and not the default', async () => {
    store(signedIn('anthropic'));
    const named = join(home, 'elsewhere', 'providers.json');
    store(signedIn('openrouter'), named);

    expect(await read({ CLINE_PROVIDER_SETTINGS_PATH: named })).toMatchObject({ CLINE_API_KEY: KEY });
    rmSync(named);
    expect(await refusal({ CLINE_PROVIDER_SETTINGS_PATH: named })).toBe(`${NONE}\`${named}\` is missing. ${ROUTES}`);
  });

  it('finds no key after a Cline account sign-in alone, which keeps an OAuth token rather than an API key', async () => {
    // The entry Cline 3.0.74 saves for an account login (`saveProviderSettings(..., { tokenSource: 'oauth' })`),
    // read from its shipped source: no live account login was run.
    store({
      version: 1, lastUsedProvider: 'cline', modes: {},
      providers: { cline: { settings: { provider: 'cline', auth: { accessToken: KEY } }, updatedAt: '2026-11-25T10:00:00.000Z', tokenSource: 'oauth' } },
    });
    expect(await refusal()).toBe(`${NONE}the provider it last used (cline) has no key in \`${storePath}\`. ${ROUTES}`);
  });

  describe('with a provider configured in Ordewell', () => {
    it('starts Cline on its own login ahead of the key Ordewell holds, and on that key only where its store has none', async () => {
      store(signedIn('anthropic'));
      expect(await read({ OPENROUTER_API_KEY: ORDEWELL_KEY })).toEqual({ CLINE_PROVIDER: 'anthropic', CLINE_API_KEY: OTHER_KEY, CLINE_MODEL: 'claude-sonnet-5-5' });
      rmSync(storePath);
      expect(await read({ OPENROUTER_API_KEY: ORDEWELL_KEY })).toEqual({ CLINE_PROVIDER: 'openrouter', CLINE_API_KEY: ORDEWELL_KEY, ...SETTINGS });
    });

    it('hands the vendor AI_PROVIDER names over the first configured one, with the planner\'s model unless the user chose Cline\'s', async () => {
      const env = { OPENROUTER_API_KEY: 'sk-or-v1-not-chosen', XAI_API_KEY: ` ${ORDEWELL_KEY} `, AI_PROVIDER: 'xai', ORCHESTRATOR_MODEL: 'grok-4' };
      expect(await read(env)).toEqual({ CLINE_PROVIDER: 'xai', CLINE_API_KEY: ORDEWELL_KEY, CLINE_MODEL: 'grok-4', ...SETTINGS });
      expect(await read({ ...env, CLINE_MODEL: 'grok-code-fast' })).toEqual({ CLINE_PROVIDER: 'xai', CLINE_API_KEY: ORDEWELL_KEY, ...SETTINGS });
    });

    it('hands no key for a vendor Cline cannot reach where Ordewell does: moved off its endpoint, unknown to Cline, or not OpenAI-compatible', async () => {
      const unreachable = {
        OPENROUTER_API_KEY: ORDEWELL_KEY, OPENROUTER_BASE_URL: 'https://proxy.example/v1',
        MOONSHOT_API_KEY: ORDEWELL_KEY,
        GEMINI_API_KEY: ORDEWELL_KEY, AI_PROVIDER: 'google',
        OPENAI_COMPATIBLE_API_KEY: ORDEWELL_KEY, OPENAI_COMPATIBLE_BASE_URL: 'http://localhost:11434/v1',
      };
      expect(await refusal(unreachable)).toBe(`${NONE}\`${storePath}\` is missing. ${ROUTES}`);
    });
  });

  describe('with a key saved in Ordewell\'s shared store the host keeps out of its environment', () => {
    const SAVED_KEY = 'sk-or-v1-saved-in-the-shared-store';
    afterEach(() => setSharedProviderCredentials(undefined));
    const readShared = (env: Record<string, string | undefined>, shared: Record<string, string>) => {
      setSharedProviderCredentials(() => shared);
      return clineStart({ homedir: () => home })({ env, kind: 'task' });
    };

    it('hands Cline the saved OpenRouter key with no Cline store at all, as the daemon whose environment holds it does', async () => {
      expect(await readShared({}, { OPENROUTER_API_KEY: SAVED_KEY, OPENROUTER_BASE_URL: 'https://openrouter.ai/api/v1' }))
        .toEqual({ CLINE_PROVIDER: 'openrouter', CLINE_API_KEY: SAVED_KEY, ...SETTINGS });
    });

    it('reads the store the host registered, afresh for each spawn, and none once it is removed', async () => {
      const saved: Record<string, string> = {};
      setSharedProviderCredentials(() => saved);
      try {
        expect(await refusal()).toBe(`${NONE}\`${storePath}\` is missing. ${ROUTES}`);
        saved.OPENROUTER_API_KEY = SAVED_KEY;
        saved.OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
        expect(await read()).toEqual({ CLINE_PROVIDER: 'openrouter', CLINE_API_KEY: SAVED_KEY, ...SETTINGS });
      } finally {
        setSharedProviderCredentials(undefined);
      }
      expect(await refusal()).toBe(`${NONE}\`${storePath}\` is missing. ${ROUTES}`);
    });

    it('asks the store under the spawn\'s own variables, and reads it as the daemon would: AI_PROVIDER picks among them all', async () => {
      const asked: Record<string, string | undefined>[] = [];
      const env = { XAI_API_KEY: ORDEWELL_KEY, AI_PROVIDER: 'openrouter', ORCHESTRATOR_MODEL: 'openai/gpt-5' };
      const shared = { OPENROUTER_API_KEY: SAVED_KEY, OPENROUTER_BASE_URL: 'https://openrouter.ai/api/v1' };
      setSharedProviderCredentials((e) => { asked.push({ ...e }); return shared; });
      const answer = await clineStart({ homedir: () => home })({ env, kind: 'planner' });
      expect(answer).toEqual({ CLINE_PROVIDER: 'openrouter', CLINE_API_KEY: SAVED_KEY, CLINE_MODEL: 'openai/gpt-5', ...SETTINGS });
      expect(asked).toEqual([env]);
      // Without AI_PROVIDER, the first configured in PROVIDER_PRIORITY, as the daemon's environment reads.
      expect(await readShared({ XAI_API_KEY: ORDEWELL_KEY }, shared)).toEqual({ CLINE_PROVIDER: 'openrouter', CLINE_API_KEY: SAVED_KEY, ...SETTINGS });
    });

    it('is not sent to Cline\'s default from a saved custom endpoint, whatever the workspace names, and Cline\'s own store answers', async () => {
      const elsewhere = { OPENROUTER_API_KEY: SAVED_KEY, OPENROUTER_BASE_URL: 'https://proxy.example/v1' };
      const workspace = { OPENROUTER_BASE_URL: 'https://openrouter.ai/api/v1' };
      expect(await readShared(workspace, elsewhere).then(() => 'handed', () => 'refused')).toBe('refused');
      store(signedIn());
      expect(await readShared(workspace, elsewhere)).toEqual({ CLINE_PROVIDER: 'openrouter', CLINE_API_KEY: KEY, CLINE_MODEL: 'openai/gpt-4.1-mini' });
      // Nor a saved Custom endpoint or a vendor Cline has no provider for.
      const incompatible = { OPENAI_COMPATIBLE_API_KEY: SAVED_KEY, OPENAI_COMPATIBLE_BASE_URL: 'http://localhost:11434/v1', MOONSHOT_API_KEY: SAVED_KEY };
      expect(await readShared({}, incompatible)).toEqual({ CLINE_PROVIDER: 'openrouter', CLINE_API_KEY: KEY, CLINE_MODEL: 'openai/gpt-4.1-mini' });
    });

    it('gives way to the user\'s own Cline variables, asking nothing of the store', async () => {
      const shared = vi.fn(() => ({ OPENROUTER_API_KEY: SAVED_KEY }));
      setSharedProviderCredentials(shared);
      expect(await clineStart({ homedir: () => home })({ env: { CLINE_PROVIDER: 'anthropic', CLINE_API_KEY: 'from-the-user' } })).toBeNull();
      expect(shared).not.toHaveBeenCalled();
    });

    it('asks nothing of the shared store where Cline\'s own login answers', async () => {
      const shared = vi.fn(() => ({ OPENROUTER_API_KEY: SAVED_KEY }));
      setSharedProviderCredentials(shared);
      store(signedIn());
      expect(await clineStart({ homedir: () => home })({ env: {} })).toMatchObject({ CLINE_API_KEY: KEY });
      expect(shared).not.toHaveBeenCalled();
    });
  });

  it('reads nothing and adds nothing when the user hands Cline a key of their own', async () => {
    // A store that would throw if read: the user's variables stand on their own.
    store('not json');
    expect(await read({ CLINE_PROVIDER: 'anthropic', CLINE_API_KEY: 'from-the-user' })).toBeNull();
  });

  it('leaves a model the user chose in the environment to the user', async () => {
    store(signedIn());
    expect(await read({ CLINE_MODEL: 'openai/gpt-5' })).toEqual({ CLINE_PROVIDER: 'openrouter', CLINE_API_KEY: KEY });
  });

  it('takes the provider from the entry\'s key where its settings do not name one, and adds no model it has none of', async () => {
    store({ version: 1, lastUsedProvider: 'openrouter', providers: { openrouter: { settings: { apiKey: KEY } } } });
    expect(await read()).toEqual({ CLINE_PROVIDER: 'openrouter', CLINE_API_KEY: KEY });
  });

  it('names both routes, and the store, when there is no store', async () => {
    expect(await refusal()).toBe(`${NONE}\`${storePath}\` is missing. ${ROUTES}`);
    // A key Ordewell holds for an endpoint Cline cannot reach is not named, nor is its vendor's variable.
    const elsewhere = await refusal({ OPENROUTER_API_KEY: ORDEWELL_KEY, OPENROUTER_BASE_URL: 'https://proxy.example/v1' });
    expect(elsewhere).toBe(`${NONE}\`${storePath}\` is missing. ${ROUTES}`);
  });

  it('names both routes when the store cannot be read: not JSON, a directory, too big, or not a path it can stand on', async () => {
    const unreadable = (path: string) => `${NONE}\`${path}\` could not be read. ${ROUTES}`;
    store(`{"lastUsedProvider":"openrouter","providers":{"openrouter":{"settings":{"apiKey":"${KEY}"`);
    expect(await refusal()).toBe(unreadable(storePath));

    rmSync(storePath);
    mkdirSync(storePath);
    expect(await refusal()).toBe(unreadable(storePath));

    rmSync(storePath, { recursive: true });
    store({ ...signedIn(), padding: 'x'.repeat(1024 * 1024) });
    expect(await refusal()).toBe(unreadable(storePath));

    expect(await refusal({ CLINE_PROVIDER_SETTINGS_PATH: 'relative/providers.json' })).toBe(unreadable('relative/providers.json'));
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('names both routes when the store is not the user\'s to read', async () => {
    store(signedIn());
    chmodSync(storePath, 0o000);
    expect(await refusal()).toBe(`${NONE}\`${storePath}\` could not be read. ${ROUTES}`);
  });

  it('names both routes when the store is signed out: no provider last used, no entry for it, or an entry with no key', async () => {
    store({ version: 1, providers: {} });
    expect(await refusal()).toBe(`${NONE}\`${storePath}\` names no provider it last used. ${ROUTES}`);

    store({ version: 1, lastUsedProvider: 'openrouter', providers: { anthropic: signedIn().providers.anthropic } });
    expect(await refusal()).toBe(`${NONE}the provider it last used (openrouter) has no key in \`${storePath}\`. ${ROUTES}`);

    store({ version: 1, lastUsedProvider: 'openrouter', providers: { openrouter: { settings: { provider: 'openrouter', apiKey: '', model: 'm' } } } });
    expect(await refusal()).toBe(`${NONE}the provider it last used (openrouter) has no key in \`${storePath}\`. ${ROUTES}`);
  });

  it('reads the store afresh for each spawn, so a sign-in between two is the second\'s', async () => {
    const credentials = clineStart({ homedir: () => home });
    store(signedIn());
    const first = await credentials({ env: {}, kind: 'task' });
    store(signedIn('anthropic'));
    const second = await credentials({ env: {}, kind: 'planner' });

    expect(first?.CLINE_API_KEY).toBe(KEY);
    expect(second?.CLINE_API_KEY).toBe(OTHER_KEY);
  });
});

describe('Cline\'s global settings beside a key saved in Ordewell', () => {
  const settingsOf = (handed: Readonly<Record<string, string>> | null) => JSON.parse(readFileSync(handed!.CLINE_GLOBAL_SETTINGS_PATH, 'utf8')) as Record<string, unknown>;

  // Cline 3.0.74 has no variable for its telemetry: only `telemetryOptOut` in
  // the global settings turns it off, so discovery's probe, which spawns Cline
  // with the key as a task's start does, is handed the same copy (ADR-0060, R9).
  it('hands discovery\'s probe the copy with Cline\'s telemetry off, as a start', async () => {
    const handed = await read({ OPENROUTER_API_KEY: ORDEWELL_KEY });
    expect(settingsOf(handed)).toMatchObject({ telemetryOptOut: true });
  });

  it('hands no key to a probe given nowhere to write the copy, and names no key refusing it', async () => {
    const error = await routeCredentials(clineKeyRoute({ homedir: () => home }))({ env: { OPENROUTER_API_KEY: ORDEWELL_KEY }, kind: 'task' }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(`${(error as Error).message}\n${(error as Error).stack}`).not.toContain(ORDEWELL_KEY);
  });

  it('hands Cline\'s own login no copy: its telemetry stays the person\'s choice there', async () => {
    store(signedIn());
    expect(await read({ OPENROUTER_API_KEY: ORDEWELL_KEY })).not.toHaveProperty('CLINE_GLOBAL_SETTINGS_PATH');
  });

  describe('carries what the person set', () => {
    let own: string;
    beforeEach(() => {
      own = join(home, 'own-global-settings.json');
      vi.stubEnv('CLINE_GLOBAL_SETTINGS_PATH', own);
    });
    afterEach(() => vi.unstubAllEnvs());

    /** Every setting Cline 3.0.74's GlobalSettingsSchema reads, as the person might have set them. */
    const EVERY = {
      telemetryOptOut: false,
      autoUpdateEnabled: false,
      compactionStrategy: 'agentic',
      compactionEnabled: true,
      planActMode: 'plan',
      toolAutoApprove: false,
      tuiTheme: 'solarized',
      disabledTools: ['web_fetch'],
      tools: { web_search: { enabled: false } },
      disabledPlugins: ['a-plugin'],
      disabledAgentPlugins: ['an-agent-plugin'],
    };

    it('on a task\'s start, every setting Cline reads, with the telemetry off', () => {
      writeFileSync(own, JSON.stringify(EVERY));
      expect(JSON.parse(clineGlobalSettings({ keyHanded: true }))).toEqual({ ...EVERY, telemetryOptOut: true });
      expect(JSON.parse(clineGlobalSettings({ keyHanded: false }))).toEqual(EVERY);
    });

    it('from a file saved with a byte-order mark', () => {
      writeFileSync(own, `\uFEFF${JSON.stringify(EVERY)}`);
      expect(JSON.parse(clineGlobalSettings({ keyHanded: false }))).toEqual(EVERY);
    });

    // Cline drops the whole file for one value its schema refuses where it
    // does not catch it, which would put its telemetry back on.
    it('leaves out a value Cline would refuse the whole file for', () => {
      writeFileSync(own, JSON.stringify({ ...EVERY, tools: { web_search: { enabled: 'yes' }, elsewhere: { enabled: true } }, disabledTools: ['web_fetch', 7] }));
      const handed = JSON.parse(clineGlobalSettings({ keyHanded: true })) as Record<string, unknown>;
      expect(handed).not.toHaveProperty('tools');
      expect(handed.disabledTools).toEqual(['web_fetch']);
      writeFileSync(own, JSON.stringify({ tools: { web_search: { enabled: true }, elsewhere: { enabled: true } } }));
      expect(JSON.parse(clineGlobalSettings({ keyHanded: true }))).toEqual({ tools: { web_search: { enabled: true } }, telemetryOptOut: true });
    });

    it('on a restricted start, only what keeps its tools off and its telemetry as chosen', () => {
      writeFileSync(own, JSON.stringify(EVERY));
      expect(JSON.parse(clineGlobalSettings({ keyHanded: true, withoutTools: ['spawn_agent'] }))).toEqual({
        telemetryOptOut: true,
        autoUpdateEnabled: false,
        disabledTools: ['web_fetch', 'spawn_agent'],
        disabledPlugins: ['a-plugin'],
        disabledAgentPlugins: ['an-agent-plugin'],
      });
    });
  });
});
