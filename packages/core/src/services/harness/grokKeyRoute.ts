import { VENDORS } from '../apiProviders';
import type { AcpKeyEndpoint, AcpKeyRoute } from './acpProfiles';

/** The variable that moves Grok's whole home: its config, sign-in, sessions, logs and trusted folders. */
export const GROK_HOME = 'GROK_HOME';
/** Grok's settings file in the home a start moves it to. */
export const GROK_CONFIG = `${GROK_HOME}/config.toml`;
/** The variable a start's `config.toml` names as the one the key is in (`env_key`); Grok reads nothing else from it. */
export const GROK_KEY_VARIABLE = 'ORDEWELL_GROK_API_KEY';
/** The one endpoint Grok is handed Ordewell's key for: OpenRouter's, where Ordewell reaches it. */
const OPENROUTER = VENDORS.openrouter.defaultBaseUrl;

/**
 * The variables that keep Grok 1.0.98's telemetry, crash reports, updater and
 * experiments off (its `05-configuration.md`), beside the same switches in
 * every `config.toml` a start writes, on every start Ordewell hands it a key.
 */
const TELEMETRY_OFF_ENV: Readonly<Record<string, string>> = {
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  GROK_DISABLE_AUTOUPDATER: '1',
  GROK_DISABLE_EXPERIMENTS: '1',
};

/** A TOML basic string: JSON's escapes are TOML's, and it escapes every control character. */
const tomlString = (value: string): string => JSON.stringify(value);

/**
 * A start's `config.toml`: the plan's model as an OpenRouter id, the only
 * model Grok may pick, reached at OpenRouter with the key in
 * {@link GROK_KEY_VARIABLE}, so Grok's own `grok-4.x`, which carry no
 * credential there, are not offered; and its telemetry, trace upload, crash
 * reports, updater and experiments off. Grok sends a model's own `env_key` to
 * that model's `base_url` alone, and never its session token or
 * `XAI_API_KEY` to a `base_url` a model with its own key names. A restricted
 * start adds its permission rules. Nothing of the key is in it.
 */
export function grokSettings(endpoint: AcpKeyEndpoint | undefined, restricted: boolean): string {
  const lines: string[] = [];
  if (endpoint) {
    const model = endpoint.model;
    if (!model) throw new Error('Grok Build runs on Ordewell\'s OpenRouter key only on a model the plan names as an OpenRouter id, and this start names none.');
    lines.push(
      '[models]',
      `default = ${tomlString(model)}`,
      `allowed_models = [${tomlString(model)}]`,
      '',
      `[model.${tomlString(model)}]`,
      `model = ${tomlString(model)}`,
      `name = ${tomlString(model)}`,
      `base_url = ${tomlString(endpoint.baseUrl)}`,
      `env_key = ${tomlString(GROK_KEY_VARIABLE)}`,
      '',
    );
  }
  lines.push(
    '[features]',
    'telemetry = false',
    '',
    '[telemetry]',
    'trace_upload = false',
    '',
    '[diagnostics]',
    'error_reporting = false',
    '',
    '[cli]',
    'auto_update = false',
    '',
    '[experiments]',
    'enabled = false',
    '',
  );
  if (restricted) {
    // Reads and searches ask, so each goes to the planner's envelope; an edit
    // or a command is refused by Grok itself, beneath the adapter's refusal by kind.
    lines.push('[permission]', 'ask = ["Read", "Grep"]', 'deny = ["Edit", "Bash"]', '');
  }
  return lines.join('\n');
}

/**
 * Ordewell's key for Grok: a `[model.*]` in a home of the start's own,
 * pinned to OpenRouter, which every start that hands it moves Grok to, so
 * neither the user's own config, sign-in nor trusted folders come along. A
 * user whose own variables point Grok at a provider or a sign-in keeps them,
 * and a planner, whose restricted home has no sign-in, needs the key.
 */
export const GROK_KEY_ROUTE: AcpKeyRoute = {
  // A sign-in or an endpoint the user named for Grok itself: their own route, which Ordewell's key does not replace.
  userVariables: ['GROK_MODELS_BASE_URL', 'GROK_AUTH', 'GROK_AUTH_PATH'],
  reaches: (vendor, baseUrl) => vendor === 'openrouter' && baseUrl.replace(/\/+$/, '') === OPENROUTER,
  env: (key) => ({ [GROK_KEY_VARIABLE]: key }),
  files: [{ fileName: GROK_CONFIG, render: (_dir, endpoint) => grokSettings(endpoint, false) }],
  configDirs: [GROK_HOME],
  // Grok keeps its sessions under its home (`$GROK_HOME/sessions`), and this one goes with the process.
  homeHoldsSessions: true,
  telemetryOff: { env: TELEMETRY_OFF_ENV, files: [GROK_CONFIG] },
  withoutKey: (kind) => (kind === 'planner'
    ? 'Grok Build plans only on an OpenRouter key saved in Ordewell: its planner starts in a home of its own, where its grok.com sign-in is not. Run /key-set and choose OpenRouter.'
    : undefined),
};

