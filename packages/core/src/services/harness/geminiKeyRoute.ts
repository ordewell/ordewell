import { homedir } from 'os';
import { dirname, join } from 'path';
import type { AcpKeyRoute } from './acpProfiles';
import { readText } from './repoConfig';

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

/**
 * The settings files Gemini 0.66 merges for every folder, but a workspace's
 * own: its system defaults, the user's (under `GEMINI_CLI_HOME` where one is
 * set), and the system's.
 */
function geminiSettingsFiles(env: Env): string[] {
  const system = systemSettings(env);
  const defaults = env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH?.trim() || join(dirname(system), 'system-defaults.json');
  const home = env.GEMINI_CLI_HOME?.trim() || homedir();
  return [defaults, join(home, '.gemini', 'settings.json'), system];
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
 * would replace the person's own. Their variables choose too.
 */
function ownChoice(env: Env): boolean {
  if (env.GOOGLE_CLOUD_PROJECT?.trim() && env.GOOGLE_CLOUD_LOCATION?.trim()) return true;
  if (ON.some((name) => env[name]?.trim().toLowerCase() === 'true')) return true;
  return geminiSettingsFiles(env).some((file) => SELECTED_TYPE.test(readText(file, 256 * 1024) ?? ''));
}

/**
 * The Google key saved in Ordewell (`/key-set google`), handed to Gemini CLI
 * as the `GEMINI_API_KEY` its API-key auth reads, with its OpenTelemetry
 * export off (ADR-0060, R9), only where the person has not chosen how Gemini
 * signs in. Gemini sends the key to Google's own Gemini API alone, which no
 * variable the route hands moves, so a key Ordewell reaches Google with at an
 * endpoint of its own is not handed.
 */
export const GEMINI_KEY_ROUTE: AcpKeyRoute = {
  userVariables: USER_VARIABLES,
  ownSettings: ownChoice,
  api: 'gemini',
  reaches: (vendor, baseUrl) => vendor === 'google' && baseUrl === '',
  agentPinsEndpoint: true,
  env: (key) => ({ GEMINI_API_KEY: key }),
  telemetryOff: { env: { GEMINI_TELEMETRY_ENABLED: 'false' } },
};
