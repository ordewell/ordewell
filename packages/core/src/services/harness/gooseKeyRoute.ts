import { homedir } from 'os';
import { join } from 'path';
import { VENDORS } from '../apiProviders';
import type { AcpKeyRoute } from './acpProfiles';
import { readText } from './repoConfig';

/**
 * The variable that moves goose's whole home, its config, permissions and
 * sessions, on every system; `XDG_CONFIG_HOME` moves it on Unix alone.
 */
export const GOOSE_HOME = 'GOOSE_PATH_ROOT';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * A variable as goose reads it. Windows names are case-insensitive, and a
 * copied environment is a plain object that keeps the system's spelling
 * (`ProgramData`): the last spelling is the one a later source set.
 */
function variable(env: Env, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env[name];
  const key = Object.keys(env).filter((k) => k.toUpperCase() === name).pop();
  return key === undefined ? undefined : env[key];
}

/** Where goose keeps the user's own config file, as `goose info` names it: under its root where one is set, else the system's config folder. */
export function gooseUserConfigFile(env: Env = process.env, platform: NodeJS.Platform = process.platform): string {
  const root = variable(env, GOOSE_HOME, platform);
  if (root) return join(root, 'config', 'config.yaml');
  if (platform === 'win32') return join(variable(env, 'APPDATA', platform) || join(homedir(), 'AppData', 'Roaming'), 'Block', 'goose', 'config', 'config.yaml');
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'goose', 'config.yaml');
}

/**
 * Every config file goose 1.57.0 merges, in its order (`config/base.rs`): the
 * system's, those `GOOSE_ADDITIONAL_CONFIG_FILES` lists, then the user's.
 */
export function gooseConfigFiles(env: Env = process.env, platform: NodeJS.Platform = process.platform): string[] {
  const system = platform === 'win32' ? join(variable(env, 'PROGRAMDATA', platform) || 'C:\\ProgramData', 'goose', 'config.yaml') : '/etc/goose/config.yaml';
  const additional = (variable(env, 'GOOSE_ADDITIONAL_CONFIG_FILES', platform) ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  return [system, ...additional, gooseUserConfigFile(env, platform)];
}

/** A config line that names goose's provider, as `goose configure` writes it. */
export const GOOSE_PROVIDER_LINE = /^GOOSE_PROVIDER:[ \t]*\S/m;

/** The model goose 1.57.0 sets up OpenRouter with (`OPENROUTER_DEFAULT_MODEL`), which a start that names none runs, as goose would. */
export const GOOSE_OPENROUTER_DEFAULT_MODEL = 'anthropic/claude-sonnet-5.5';

/** The one endpoint goose is handed Ordewell's key for: OpenRouter's, where Ordewell reaches it. */
const OPENROUTER = VENDORS.openrouter.defaultBaseUrl;

/**
 * goose takes OpenRouter's host and adds `api/v1/...` itself, so it is
 * handed the host of the base URL Ordewell reaches OpenRouter at.
 */
const OPENROUTER_HOST = new URL(OPENROUTER).origin;

/**
 * Ordewell's OpenRouter key for a goose with no provider of its own
 * (ADR-0060, R9). goose 1.57.0 reads its provider, model, key and host from
 * its variables before any config file, and sends the key as a bearer token
 * to `OPENROUTER_HOST` alone, refusing a redirect off that origin; its
 * models.dev catalog fetch carries no credential. So the route names the
 * provider, the plan's model and OpenRouter's own host, and keeps goose off
 * the system keychain, where it would otherwise read and write its secrets.
 * The home is not moved, so a task's session is there to resume. A provider
 * the user set up, in a variable or any config file goose reads, is goose's
 * own route, which the key never replaces.
 */
export const GOOSE_KEY_ROUTE: AcpKeyRoute = {
  userVariables: ['GOOSE_PROVIDER'],
  ownSettings: (env) => gooseConfigFiles(env).some((file) => GOOSE_PROVIDER_LINE.test(readText(file, 64 * 1024) ?? '')),
  reaches: (vendor, baseUrl) => vendor === 'openrouter' && baseUrl.replace(/\/+$/, '') === OPENROUTER,
  pinnedAt: () => OPENROUTER_HOST,
  env: (key, endpoint) => ({
    GOOSE_PROVIDER: 'openrouter',
    // goose 1.57.0 refuses session/new without a model to start on.
    GOOSE_MODEL: endpoint.model ?? GOOSE_OPENROUTER_DEFAULT_MODEL,
    OPENROUTER_API_KEY: key,
    OPENROUTER_HOST,
    GOOSE_DISABLE_KEYRING: '1',
  }),
  standsIn: true,
  // goose's telemetry is opt-in; both switches hold it off whatever the user's config says.
  telemetryOff: { env: { GOOSE_TELEMETRY_ENABLED: 'false', GOOSE_TELEMETRY_OFF: '1' } },
};
