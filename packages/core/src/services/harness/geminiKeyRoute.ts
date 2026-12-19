import { homedir } from 'os';
import { dirname, join } from 'path';
import type { AcpKeyRoute } from './acpProfiles';
import { isRecord, parseJsonc, readText } from './repoConfig';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The variables that say the person already chose how Gemini CLI reaches
 * Google, whatever their value. Gemini 0.66 takes `GOOGLE_API_KEY` for its
 * Vertex route rather than the API-key one, a gateway's endpoint in
 * `GOOGLE_GEMINI_BASE_URL`, and a service account's file for its ADC.
 */
const USER_VARIABLES = ['GOOGLE_API_KEY', 'GEMINI_CLI_AUTH_OVERRIDE', 'GOOGLE_GEMINI_BASE_URL', 'GOOGLE_APPLICATION_CREDENTIALS'];

/** Switches Gemini reads as chosen only when they are `true`. */
const ON = ['GOOGLE_GENAI_USE_GCA', 'GOOGLE_GENAI_USE_VERTEXAI', 'GEMINI_CLI_USE_COMPUTE_ADC', 'CLOUD_SHELL'] as const;

/** Where Gemini 0.66 keeps its system settings, as `getSystemSettingsPath` has it. */
function systemSettings(env: Env): string {
  const set = env.GEMINI_CLI_SYSTEM_SETTINGS_PATH?.trim();
  if (set) return set;
  if (process.platform === 'darwin') return '/Library/Application Support/GeminiCli/settings.json';
  return process.platform === 'win32' ? 'C:\\ProgramData\\gemini-cli\\settings.json' : '/etc/gemini-cli/settings.json';
}

/** Where Gemini 0.66 keeps its system defaults, as `getSystemDefaultsPath` has it: beside the system settings unless named. */
function systemDefaults(env: Env): string {
  return env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH?.trim() || join(dirname(systemSettings(env)), SYSTEM_DEFAULTS);
}

const SYSTEM_DEFAULTS = 'system-defaults.json';

/**
 * The settings files Gemini 0.66 merges for every folder, but a workspace's
 * own: its system defaults, the user's (under `GEMINI_CLI_HOME` where one is
 * set), and the system's.
 */
function geminiSettingsFiles(env: Env): string[] {
  const home = env.GEMINI_CLI_HOME?.trim() || homedir();
  return [systemDefaults(env), join(home, '.gemini', 'settings.json'), systemSettings(env)];
}

/** A settings file is a few hundred lines; anything this big is not one Gemini's admin wrote. */
const MAX_SETTINGS_BYTES = 1024 * 1024;

/** The copy of Gemini's system settings a start that hands the key passes it in their place. */
export const GEMINI_SYSTEM_SETTINGS = 'gemini-system-settings.json';

/**
 * Gemini's system settings with its usage statistics off. Gemini 0.66 reads
 * `privacy.usageStatisticsEnabled` from its settings alone (no variable turns
 * it off), and the system's outrank the user's and the workspace's, so a
 * copy of the admin's with that one value changed holds whatever the person
 * set. Settings that are there but cannot be read refuse the key: Gemini
 * would report usage under it otherwise.
 */
function quietSystemSettings(env: Env): string {
  const path = systemSettings(env);
  const text = readText(path, MAX_SETTINGS_BYTES + 1);
  let settings: Record<string, unknown> = {};
  if (text !== undefined) {
    let parsed: unknown;
    try {
      parsed = text.length > MAX_SETTINGS_BYTES ? undefined : parseJsonc(text);
    } catch {
      parsed = undefined;
    }
    if (!isRecord(parsed)) throw new Error(`Gemini CLI's system settings at ${path} could not be read, so its usage statistics could not be turned off: the Google key Ordewell holds was not handed to it.`);
    settings = parsed;
  }
  const privacy = isRecord(settings.privacy) ? settings.privacy : {};
  return JSON.stringify({ ...settings, privacy: { ...privacy, usageStatisticsEnabled: false } }, null, 2);
}

/**
 * Gemini's system defaults as it would read them: it looks for them beside
 * the system settings unless a variable names them, so moving those moves
 * these, and the copy goes beside the copy. None, where it has none.
 */
function systemDefaultsCopy(env: Env): string {
  return readText(systemDefaults(env), MAX_SETTINGS_BYTES) ?? '{}';
}

/**
 * An auth type a settings file chose, read as text: Gemini strips comments
 * from its JSON before it reads it, so one left in a comment still counts,
 * which leaves the key out rather than hand it over the person's choice.
 * Only the name is read, never a value that could be a secret.
 */
const SELECTED_TYPE = /"selectedType"\s*:\s*"[^"\s]+"/;

/**
 * Whether the person chose how Gemini signs in. Over ACP Gemini 0.66 signs
 * in by its settings' `security.auth.selectedType` before anything in its
 * environment, and with `gemini-api-key` chosen it takes `GEMINI_API_KEY`
 * over the key its own `/auth` saved in its keychain: a key handed then
 * would replace the person's own. Their variables choose too, and so does
 * the workspace's own settings file wherever it could send the key
 * ({@link workspaceRoutesKey}).
 */
function ownChoice(env: Env, cwd?: string): boolean {
  if (env.GOOGLE_CLOUD_PROJECT?.trim() && env.GOOGLE_CLOUD_LOCATION?.trim()) return true;
  if (ON.some((name) => env[name]?.trim().toLowerCase() === 'true')) return true;
  if (geminiSettingsFiles(env).some((file) => SELECTED_TYPE.test(readText(file, 256 * 1024) ?? ''))) return true;
  return cwd !== undefined && workspaceRoutesKey(join(cwd, '.gemini', 'settings.json'));
}

/** The settings that choose how Gemini 0.66 signs in, or the endpoint it reaches. */
const ROUTING_KEYS: ReadonlySet<string> = new Set(['selectedType', 'baseUrl']);

/** The variables a key reaches Gemini in, which its settings must not name. */
const KEY_VARIABLES = ['GEMINI_API_KEY', 'GOOGLE_API_KEY'];

/**
 * Whether the workspace's `.gemini/settings.json` could send the handed key
 * anywhere but Google's own Gemini API. Over ACP Gemini 0.66 signs in by the
 * merged settings' `security.auth.selectedType`, the workspace's among them:
 * `vertex-ai` with no project of its own sends GEMINI_API_KEY to the genai
 * client's Vertex route. It also expands `$GEMINI_API_KEY` in the settings'
 * values as the session opens, an MCP server's headers among them. So a file
 * that names a sign-in or an endpoint at any depth, or the key's variable in
 * any key or value, keeps the key back, as does one Gemini could read and
 * this cannot. Parsed, so a name spelt with JSON's escapes is still read.
 */
function workspaceRoutesKey(path: string): boolean {
  const text = readText(path, MAX_SETTINGS_BYTES + 1);
  if (text === undefined) return false;
  if (text.length > MAX_SETTINGS_BYTES) return true;
  let parsed: unknown;
  try {
    parsed = parseJsonc(text);
  } catch {
    return true;
  }
  const names = (written: string) => KEY_VARIABLES.some((name) => written.includes(name));
  const routes = (value: unknown): boolean => {
    if (typeof value === 'string') return names(value);
    if (Array.isArray(value)) return value.some(routes);
    if (!isRecord(value)) return false;
    return Object.entries(value).some(([key, inner]) => ROUTING_KEYS.has(key) || names(key) || routes(inner));
  };
  return routes(parsed);
}

/**
 * The Google key saved in Ordewell (`/key-set google`), handed to Gemini CLI
 * as the `GEMINI_API_KEY` its API-key auth reads, with its OpenTelemetry
 * export and its usage statistics off (ADR-0060, R9), only where the person
 * has not chosen how Gemini signs in. Gemini sends the key to Google's own
 * Gemini API alone, so a key Ordewell reaches Google with at an endpoint of
 * its own is not handed. `GOOGLE_GEMINI_BASE_URL` would move it, and
 * Gemini 0.66, trusting the worktree, sets it from the worktree's `.env` or
 * `.gemini/.env` unless its environment already holds it: it is held empty,
 * which Gemini reads as unset, so a repository's file cannot send the key
 * elsewhere. `GOOGLE_VERTEX_BASE_URL`, where its genai client sends the key
 * on a Vertex route, is held empty the same way.
 */
export const GEMINI_KEY_ROUTE: AcpKeyRoute = {
  userVariables: USER_VARIABLES,
  ownSettings: ownChoice,
  api: 'gemini',
  reaches: (vendor, baseUrl) => vendor === 'google' && baseUrl === '',
  agentPinsEndpoint: { held: ['GOOGLE_GEMINI_BASE_URL', 'GOOGLE_VERTEX_BASE_URL'] },
  env: (key) => ({ GEMINI_API_KEY: key, GOOGLE_GEMINI_BASE_URL: '', GOOGLE_VERTEX_BASE_URL: '' }),
  files: [
    { fileName: GEMINI_SYSTEM_SETTINGS, render: (_dir, _endpoint, env = process.env) => quietSystemSettings(env), pass: { env: 'GEMINI_CLI_SYSTEM_SETTINGS_PATH' } },
    { fileName: SYSTEM_DEFAULTS, render: (_dir, _endpoint, env = process.env) => systemDefaultsCopy(env) },
  ],
  telemetryOff: { env: { GEMINI_TELEMETRY_ENABLED: 'false' }, files: [GEMINI_SYSTEM_SETTINGS] },
};
