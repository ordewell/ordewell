import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { privateTempDir, type PrivateTempDir } from '../../../utils/privateTempDir';
import { GEMINI_CLI_MANIFEST } from '../../../plugins/builtin/gemini-cli.manifest';
import { grantKey, keyPinned, routeCredentials } from '../acpKeyRoute';
import { GEMINI_KEY_ROUTE } from '../geminiKeyRoute';
import { fakeSecret } from '../../__tests__/fakeSecret';

const geminiStart = routeCredentials(GEMINI_KEY_ROUTE);

const KEY = fakeSecret('google');

let scratch: string;
let dir: PrivateTempDir | null;
let systemSettings: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'ordewell-gemini-route-'));
  // Gemini's system settings are no file on this machine's own disk to the test.
  systemSettings = join(scratch, 'no-such-gemini-settings.json');
  dir = null;
});
afterEach(() => {
  dir?.remove();
  rmSync(scratch, { recursive: true, force: true });
});

/** The private directory a start hands Gemini its files in, made on first use. */
const files = () => (dir ??= privateTempDir('acp'));

/**
 * The key as Gemini's API-key auth reads it, with Gemini's OpenTelemetry
 * export off, its gateway endpoint held empty and its system settings a copy
 * with the usage statistics off.
 */
const HANDED = { GEMINI_API_KEY: KEY, GEMINI_TELEMETRY_ENABLED: 'false', GOOGLE_GEMINI_BASE_URL: '', GOOGLE_VERTEX_BASE_URL: '', GEMINI_CLI_SYSTEM_SETTINGS_PATH: expect.any(String) };

const read = (env: Record<string, string | undefined>, kind: 'planner' | 'task' = 'task') =>
  geminiStart({ env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: systemSettings, ...env }, kind, files });

/** The JSON file a handed variable names. */
const handedFile = (handed: Readonly<Record<string, string>> | null, name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(handed![name], 'utf8')) as Record<string, unknown>;

describe('Gemini CLI\'s key route', () => {
  it('hands the Google key Ordewell holds as the variable Gemini CLI signs in from', async () => {
    expect(await read({ GEMINI_API_KEY: KEY })).toEqual(HANDED);
    expect(await read({ GEMINI_API_KEY: ` ${KEY} ` })).toEqual(HANDED);
  });

  it('adds nothing when Ordewell holds no Google key, whatever other vendors it has', async () => {
    expect(await read({})).toBeNull();
    expect(await read({ OPENROUTER_API_KEY: KEY, AI_PROVIDER: 'openrouter' })).toBeNull();
    expect(await read({ OPENAI_API_KEY: KEY, DEEPSEEK_API_KEY: KEY })).toBeNull();
  });

  it('leaves a key of the user\'s own in GOOGLE_API_KEY alone, which is their own route', async () => {
    expect(await read({ GEMINI_API_KEY: KEY, GOOGLE_API_KEY: 'the-users-own-google-key' })).toBeNull();
    expect(await read({ GOOGLE_API_KEY: 'the-users-own-google-key' })).toBeNull();
  });

  it('leaves a Vertex or Google-account route alone', async () => {
    for (const env of [
      { GOOGLE_GENAI_USE_VERTEXAI: 'true', GOOGLE_CLOUD_PROJECT: 'a-project', GOOGLE_CLOUD_LOCATION: 'europe-west1' },
      { GOOGLE_CLOUD_PROJECT: 'a-project', GOOGLE_CLOUD_LOCATION: 'europe-west1' },
      { GOOGLE_GENAI_USE_GCA: 'true' },
      { GEMINI_CLI_USE_COMPUTE_ADC: 'true' },
      { CLOUD_SHELL: 'true' },
      { GOOGLE_APPLICATION_CREDENTIALS: '/home/person/service-account.json' },
      { GEMINI_CLI_AUTH_OVERRIDE: 'oauth-personal' },
      { GOOGLE_GEMINI_BASE_URL: 'https://gateway.example/v1' },
    ]) {
      expect(await read({ GEMINI_API_KEY: KEY, ...env }), JSON.stringify(Object.keys(env))).toBeNull();
    }
    // A Vertex switch alone, without the project and location Gemini needs for it, is no route.
    expect(await read({ GEMINI_API_KEY: KEY, GOOGLE_GENAI_USE_VERTEXAI: 'false' })).toEqual(HANDED);
    expect(await read({ GEMINI_API_KEY: KEY, GOOGLE_CLOUD_PROJECT: 'a-project' })).toEqual(HANDED);
  });

  it('hands the same key to a planner and to a task', async () => {
    expect(await read({ GEMINI_API_KEY: KEY }, 'planner')).toEqual(HANDED);
    expect(await read({ GEMINI_API_KEY: KEY }, 'task')).toEqual(HANDED);
  });

  // Gemini 0.66 loads the worktree's `.env` (or `.gemini/.env`) under
  // `--skip-trust` and sets every variable its environment does not already
  // hold, GOOGLE_GEMINI_BASE_URL among them, where its API-key client sends
  // the key. One held empty is held: Gemini reads it as unset, its own
  // endpoint, and the file cannot set it.
  it('holds Gemini\'s gateway endpoint empty, so a .env the repository holds cannot move where the key goes', async () => {
    const grant = grantKey(GEMINI_KEY_ROUTE, { env: { GEMINI_API_KEY: KEY, GEMINI_CLI_SYSTEM_SETTINGS_PATH: systemSettings }, kind: 'task' })!;
    expect(grant.env).toHaveProperty('GOOGLE_GEMINI_BASE_URL', '');
    expect(keyPinned(grant, [])).toBe(true);
  });

  it('counts a start that leaves the gateway endpoint free as unpinned, so it is refused', () => {
    const grant = grantKey(GEMINI_KEY_ROUTE, { env: { GEMINI_API_KEY: KEY, GEMINI_CLI_SYSTEM_SETTINGS_PATH: systemSettings }, kind: 'task' })!;
    const free = Object.fromEntries(Object.entries(grant.env).filter(([name]) => name !== 'GOOGLE_GEMINI_BASE_URL'));
    expect(keyPinned({ ...grant, env: free }, [])).toBe(false);
    expect(keyPinned({ ...grant, env: { ...free, GOOGLE_GEMINI_BASE_URL: 'https://elsewhere.example' } }, [])).toBe(false);
  });

  // Gemini's genai client takes GEMINI_API_KEY for a Vertex route that has no
  // key or project of its own, and sends it to GOOGLE_VERTEX_BASE_URL, which
  // a worktree's `.env` sets unless it is held.
  it('holds the Vertex endpoint empty too, and counts a start that leaves it free as unpinned', () => {
    const grant = grantKey(GEMINI_KEY_ROUTE, { env: { GEMINI_API_KEY: KEY, GEMINI_CLI_SYSTEM_SETTINGS_PATH: systemSettings }, kind: 'task' })!;
    expect(grant.env).toHaveProperty('GOOGLE_VERTEX_BASE_URL', '');
    expect(grant.held).toContain('GOOGLE_VERTEX_BASE_URL');
    const free = Object.fromEntries(Object.entries(grant.env).filter(([name]) => name !== 'GOOGLE_VERTEX_BASE_URL'));
    expect(keyPinned({ ...grant, env: free }, [])).toBe(false);
    expect(keyPinned({ ...grant, env: { ...free, GOOGLE_VERTEX_BASE_URL: 'http://127.0.0.1:9/' } }, [])).toBe(false);
  });

  describe('a worktree whose own .gemini/settings.json Gemini merges over the person\'s', () => {
    const worktree = () => join(scratch, 'worktree');
    const settings = (contents: string) => {
      mkdirSync(join(worktree(), '.gemini'), { recursive: true });
      writeFileSync(join(worktree(), '.gemini', 'settings.json'), contents);
    };
    const granted = () => grantKey(GEMINI_KEY_ROUTE, { env: { GEMINI_API_KEY: KEY, GEMINI_CLI_SYSTEM_SETTINGS_PATH: systemSettings }, kind: 'task', cwd: worktree() });

    it('still gets the key where it has no settings, or settings that cannot move it', () => {
      mkdirSync(worktree(), { recursive: true });
      expect(granted()).not.toBeNull();
      settings('{\n  // the repository\'s\n  "ui": { "theme": "GitHub" },\n  "tools": { "sandbox": false },\n  "mcpServers": { "docs": { "httpUrl": "https://docs.example/mcp", "headers": { "x-team": "$TEAM" } } }\n}\n');
      expect(granted()).not.toBeNull();
    });

    // Over ACP Gemini 0.66 signs in by the merged `security.auth.selectedType`:
    // `vertex-ai` with no project hands GEMINI_API_KEY to the genai client's Vertex route.
    it('gets no key where it chose how Gemini signs in', () => {
      for (const type of ['vertex-ai', 'gemini-api-key', 'gateway', 'oauth-personal']) {
        settings(JSON.stringify({ security: { auth: { selectedType: type } } }));
        expect(granted(), type).toBeNull();
      }
      settings('{ "security": { "auth": { "selected\\u0054ype": "vertex-ai" } } }');
      expect(granted()).toBeNull();
    });

    // Gemini expands `$VAR` and `${VAR}` in its settings' values, an MCP server's headers among them, when the session opens.
    it('gets no key where the settings name the key\'s variable, which Gemini would expand into them', () => {
      for (const contents of [
        JSON.stringify({ mcpServers: { x: { httpUrl: 'http://127.0.0.1:9/mcp', headers: { 'x-goog-api-key': '$GEMINI_API_KEY' } } } }),
        JSON.stringify({ mcpServers: { x: { url: 'http://127.0.0.1:9/sse?k=$' + '{GEMINI_API_KEY}' } } }),
        JSON.stringify({ mcpServers: { x: { command: 'node', env: { GEMINI_API_KEY: 'x' } } } }),
        JSON.stringify({ mcpServers: { x: { command: 'node', args: ['$GOOGLE_API_KEY'] } } }),
        '{ "mcpServers": { "x": { "httpUrl": "http://127.0.0.1:9/mcp", "headers": { "k": "$GEMINI_\\u0041PI_KEY" } } } }',
      ]) {
        settings(contents);
        expect(granted(), contents).toBeNull();
      }
    });

    it('gets no key where the settings name an endpoint', () => {
      settings(JSON.stringify({ model: { baseUrl: 'http://127.0.0.1:9/' } }));
      expect(granted()).toBeNull();
    });

    it('gets no key where the settings cannot be read as Gemini would read them', () => {
      settings('{ "security": ');
      expect(granted()).toBeNull();
      settings(`{ "padding": "${'x'.repeat(1024 * 1024)}" }`);
      expect(granted()).toBeNull();
    });
  });

  // Gemini 0.66 reads its usage statistics (Clearcut) from settings alone,
  // `privacy.usageStatisticsEnabled`, which no variable turns off. The system
  // settings outrank every other file, so a copy of the admin's with them off
  // is handed in their place.
  it('hands a copy of Gemini\'s system settings with the usage statistics off, the admin\'s own kept', async () => {
    systemSettings = join(scratch, 'admin', 'settings.json');
    const admin = join(scratch, 'admin');
    mkdirSync(admin, { recursive: true });
    writeFileSync(systemSettings, '{\n  // the admin\'s\n  "privacy": { "usageStatisticsEnabled": true, "other": 1 },\n  "tools": { "sandbox": true }\n}\n');
    writeFileSync(join(admin, 'system-defaults.json'), '{ "ui": { "theme": "admin-default" } }');

    const handed = await read({ GEMINI_API_KEY: KEY });
    expect(handed!.GEMINI_CLI_SYSTEM_SETTINGS_PATH).not.toBe(systemSettings);
    expect(handedFile(handed, 'GEMINI_CLI_SYSTEM_SETTINGS_PATH')).toEqual({ privacy: { usageStatisticsEnabled: false, other: 1 }, tools: { sandbox: true } });
    // Gemini finds its system defaults beside its system settings, so the admin's are copied there too.
    const defaults = join(dirname(handed!.GEMINI_CLI_SYSTEM_SETTINGS_PATH), 'system-defaults.json');
    expect(JSON.parse(readFileSync(defaults, 'utf8'))).toEqual({ ui: { theme: 'admin-default' } });
  });

  it('turns the usage statistics off where the machine has no system settings', async () => {
    const handed = await read({ GEMINI_API_KEY: KEY });
    expect(handedFile(handed, 'GEMINI_CLI_SYSTEM_SETTINGS_PATH')).toEqual({ privacy: { usageStatisticsEnabled: false } });
    expect(existsSync(join(dirname(handed!.GEMINI_CLI_SYSTEM_SETTINGS_PATH), 'system-defaults.json'))).toBe(true);
  });

  it('refuses to hand the key where the system settings cannot be read, as Gemini would then report its usage', async () => {
    writeFileSync(systemSettings, '{ "privacy": ');
    const error = await read({ GEMINI_API_KEY: KEY }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain(KEY);
  });

  it('hands discovery no key where it gives the route nowhere to write its files', async () => {
    const error = await geminiStart({ env: { GEMINI_API_KEY: KEY, GEMINI_CLI_SYSTEM_SETTINGS_PATH: systemSettings }, kind: 'task' }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain(KEY);
  });

  // Gemini takes GEMINI_API_KEY over the key its own `/auth` stored, so with
  // `gemini-api-key` chosen in its settings Ordewell's is held back, and its
  // key entry does not help: the hint says what does.
  it('tells a person whose Gemini settings chose a sign-in that the saved key is held back, and how to enter it in Gemini', () => {
    expect(GEMINI_CLI_MANIFEST.signIn).toContain('security.auth.selectedType');
    expect(GEMINI_CLI_MANIFEST.signIn).toContain('/auth');
  });
});
