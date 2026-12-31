import { readFileSync, promises as fs } from 'fs';
import { homedir as osHomedir } from 'os';
import { isAbsolute, join } from 'path';
import type { AiProvider } from '../../interfaces/IConfig';
import type { AcpKeyRoute, AcpOwnStore } from './acpProfiles';
import { isRecord } from './repoConfig';
import { withoutBom } from '../../utils/byteOrderMark';

/*
 * The provider key Cline's ACP process starts under, which does not read
 * Cline's own store and answers every session "Authentication required"
 * without a key in its environment (ADR-0060, R9). It is the one Cline's own
 * login stored, read from where Cline keeps it and nowhere else, as ADR-0051
 * reads OpenCode's: only for the spawn that asks, afresh each time, and what
 * it answers reaches that spawn's environment alone. Nothing here logs it,
 * keeps it, writes it or puts it in an error. Only where Cline's login holds
 * none is it the key saved in Ordewell, for a provider Cline reaches.
 */

export interface ClineKeyRouteDeps {
  homedir?: () => string;
}

/** A store is a few providers' settings; anything this big is not one. */
const MAX_STORE_BYTES = 64 * 1024;

/** A provider id as Cline writes one; anything else is not repeated in an error, in case it is a key. */
const PROVIDER_ID = /^[A-Za-z0-9._:-]{1,64}$/;

/**
 * Ordewell's vendors Cline 3.0.74 has a provider for, by Cline's id, with the
 * endpoint Cline reaches it at. Cline takes no endpoint from its environment,
 * so a vendor Ordewell reaches elsewhere is not handed over: its key would be
 * sent to Cline's default instead.
 */
const CLINE_PROVIDERS: Partial<Record<AiProvider, { id: string; baseUrl: string }>> = {
  openrouter: { id: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1' },
  openai: { id: 'openai-native', baseUrl: 'https://api.openai.com/v1' },
  anthropic: { id: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' },
  xai: { id: 'xai', baseUrl: 'https://api.x.ai/v1' },
  groq: { id: 'groq', baseUrl: 'https://api.groq.com/openai/v1' },
  together: { id: 'together', baseUrl: 'https://api.together.xyz/v1' },
  fireworks: { id: 'fireworks', baseUrl: 'https://api.fireworks.ai/inference/v1' },
  cerebras: { id: 'cerebras', baseUrl: 'https://api.cerebras.ai/v1' },
  zhipu: { id: 'zhipuai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
  stepfun: { id: 'stepfun', baseUrl: 'https://api.stepfun.com/v1' },
};

// An account sign-in keeps an OAuth token, not a key this route reads (Cline 3.0.74's
// `settings.auth`), and VS Code's key entry keeps its keys from Cline, so neither is offered as a route.
const ROUTES = 'Run `cline auth` and choose a provider with its API key (a Cline or ClinePass account sign-in leaves no key Ordewell can read), or save the key of a provider Cline offers, such as OpenRouter, with `/key-set` in the terminal or the Desktop app, or set CLINE_PROVIDER and CLINE_API_KEY in Ordewell\'s environment.';

/** The settings file Cline reads its telemetry choice, disabled tools and plugins from, which a start hands it a copy of. */
export const CLINE_GLOBAL_SETTINGS = 'global-settings.json';

/**
 * Cline's own login: `CLINE_PROVIDER`, `CLINE_API_KEY` and, unless the user
 * chose one, `CLINE_MODEL`, from the entry its store last used.
 */
function clineOwnStore(homedir: () => string): AcpOwnStore {
  return {
    read: async (env) => {
      const path = env.CLINE_PROVIDER_SETTINGS_PATH || join(homedir(), '.cline', 'data', 'settings', 'providers.json');
      const text = isAbsolute(path) ? await readSmall(path) : null;
      if (text === undefined) return { none: `\`${path}\` is missing` };
      const parsed = text === null ? undefined : parseJson(text);
      if (!isRecord(parsed)) return { none: `\`${path}\` could not be read` };

      const last = parsed.lastUsedProvider;
      if (typeof last !== 'string' || !PROVIDER_ID.test(last)) return { none: `\`${path}\` names no provider it last used` };
      const providers = isRecord(parsed.providers) ? parsed.providers : {};
      const entry = Object.prototype.hasOwnProperty.call(providers, last) ? providers[last] : undefined;
      const settings = isRecord(entry) && isRecord(entry.settings) ? entry.settings : {};
      const apiKey = nonEmpty(settings.apiKey);
      if (!apiKey) return { none: `the provider it last used (${last}) has no key in \`${path}\`` };

      const model = env.CLINE_MODEL ? undefined : nonEmpty(settings.model);
      return { env: { CLINE_PROVIDER: nonEmpty(settings.provider) ?? last, CLINE_API_KEY: apiKey, ...(model ? { CLINE_MODEL: model } : {}) } };
    },
    refusal: (none) => `Cline has no provider key Ordewell can hand it: Ordewell holds none for a provider Cline offers, and ${none}. ${ROUTES}`,
  };
}

/**
 * Cline's key grant (ADR-0060, R9): its own login from its store first, as
 * its own choice; else the key saved in Ordewell for a provider Cline reaches
 * at the endpoint Ordewell reaches it at, as `CLINE_PROVIDER` and
 * `CLINE_API_KEY`, with Cline's telemetry off in the copy of its global
 * settings it is handed. A `CLINE_API_KEY` of the user's own is theirs, and
 * Cline then starts under their variables alone.
 */
export function clineKeyRoute(deps: ClineKeyRouteDeps = {}): AcpKeyRoute {
  return {
    userVariables: ['CLINE_API_KEY'],
    ownStore: clineOwnStore(deps.homedir ?? osHomedir),
    reaches: (vendor, baseUrl) => CLINE_PROVIDERS[vendor]?.baseUrl === baseUrl,
    // No variable moves Cline's endpoint, so none is held.
    agentPinsEndpoint: { held: [] },
    // Cline's model is set in its session; only Ordewell's planner model, where it is this vendor's, names one at the start.
    vendorModel: () => undefined,
    userModelVariable: 'CLINE_MODEL',
    env: (key, { vendor, model }) => ({ CLINE_PROVIDER: CLINE_PROVIDERS[vendor]!.id, CLINE_API_KEY: key, ...(model ? { CLINE_MODEL: model } : {}) }),
    files: [{ fileName: CLINE_GLOBAL_SETTINGS, render: (_dir, endpoint) => clineGlobalSettings({ keyHanded: endpoint !== undefined }), pass: { env: 'CLINE_GLOBAL_SETTINGS_PATH' } }],
    telemetryOff: { files: [CLINE_GLOBAL_SETTINGS] },
  };
}

/** The user's own global settings, where Cline 3.0.74 looks for them, or nothing when they cannot be read. */
function readOwnSettings(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const home = env.CLINE_DIR?.trim() || join(osHomedir(), '.cline');
  const path = env.CLINE_GLOBAL_SETTINGS_PATH?.trim() || join(env.CLINE_DATA_DIR?.trim() || join(home, 'data'), 'settings', CLINE_GLOBAL_SETTINGS);
  try {
    const parsed: unknown = JSON.parse(withoutBom(readFileSync(path, 'utf8')));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);

/**
 * Settings of Cline 3.0.74's GlobalSettingsSchema it reads leniently, a value
 * it refuses read as unset, so the person's are carried as they wrote them.
 */
const LENIENT = ['compactionStrategy', 'compactionEnabled', 'planActMode', 'toolAutoApprove', 'tuiTheme'];

/**
 * The global settings a start hands Cline in place of the user's: the
 * telemetry, update and plugin choices they made and the tools they disabled,
 * plus `withoutTools`; with the telemetry off wherever a key saved in
 * Ordewell is handed. Cline drops the whole file for one value its schema
 * refuses, which would put its telemetry back on, so each setting it reads
 * strictly is carried only in a form it accepts. An unrestricted start (no
 * `withoutTools`) is handed every other setting it reads too, as its own
 * file would give it; a restricted one only what it reads leniently, so
 * none of the person's choices weighs against the tools it takes away.
 * The file holds no credential: Cline keeps those in `providers.json`.
 */
export function clineGlobalSettings({ keyHanded, withoutTools }: { keyHanded: boolean; withoutTools?: readonly string[] }): string {
  const own = readOwnSettings();
  const kept: Record<string, unknown> = {};
  for (const key of ['telemetryOptOut', 'autoUpdateEnabled']) if (typeof own[key] === 'boolean') kept[key] = own[key];
  if (!withoutTools) {
    for (const key of LENIENT) if (own[key] !== undefined) kept[key] = own[key];
    const webSearch = isRecord(own.tools) && isRecord(own.tools.web_search) ? own.tools.web_search.enabled : undefined;
    if (typeof webSearch === 'boolean') kept.tools = { web_search: { enabled: webSearch } };
  }
  for (const key of ['disabledPlugins', 'disabledAgentPlugins']) if (strings(own[key]).length) kept[key] = strings(own[key]);
  const disabled = [...new Set([...strings(own.disabledTools), ...withoutTools ?? []])];
  if (disabled.length) kept.disabledTools = disabled;
  if (keyHanded) kept.telemetryOptOut = true;
  return JSON.stringify(kept, null, 2);
}

/** The file's text; undefined when it is not there, null when it cannot be read or is too big to be a store. */
async function readSmall(path: string): Promise<string | undefined | null> {
  try {
    const stat = await fs.stat(path);
    if (!stat.isFile() || stat.size > MAX_STORE_BYTES) return null;
    return await fs.readFile(path, 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}
