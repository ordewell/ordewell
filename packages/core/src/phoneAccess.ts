import { DAEMON_ROUTES, type PhoneAccess, type RouteSpec } from './daemonRoutes';
import { ORDEWELL_SETTABLE_ENV } from './services/settingsEnvAllowlist';
import { RETIRED_RUN_SETTINGS, type GlobalRunSettings } from './services/runSettingsDefaults';
import { WEB_SEARCH_SETTINGS_ENV } from './services/webSearchEnv';

/**
 * What a paired phone may call (ADR-0084). The rows of `DAEMON_ROUTES` carry
 * the mark; this reads it for a request and judges the one route that mixes
 * credentials with run settings. Pure: the daemon enforces it, packages/web.
 */

/** The strictest first: a request two rows could name takes the mark that refuses most. */
const STRICTNESS: readonly PhoneAccess[] = ['computer-only', 'new-session', 'project-files', 'by-key', 'in-project', 'no-folder'];

function segmentsOf(path: string): string[] {
  const trimmed = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  return trimmed.split('/');
}

/** One `:name` fills one non-empty segment, as the router fills it. */
function named(pattern: readonly string[], segments: readonly string[]): boolean {
  return pattern.length === segments.length
    && pattern.every((part, i) => (part.startsWith(':') ? segments[i] !== '' : part === segments[i]));
}

/**
 * The mark of the route a request names, or undefined when no row does: the
 * daemon refuses that to a phone like a `computer-only` one, so a route added
 * later starts closed. A HEAD is answered by its GET, as the router does.
 */
export function phoneAccessFor(method: string, path: string, routes: Iterable<Pick<RouteSpec, 'method' | 'path' | 'phone'>> = Object.values(DAEMON_ROUTES)): PhoneAccess | undefined {
  const verb = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
  const segments = segmentsOf(path);
  const marks = new Set<PhoneAccess>();
  for (const row of routes) {
    if (row.method === verb && named(segmentsOf(row.path), segments)) marks.add(row.phone);
  }
  return STRICTNESS.find((mark) => marks.has(mark));
}

/** The settings keys a phone may write beside the run settings: who plans, with which model and effort, and how many tasks run at once. No key, no endpoint. */
const PHONE_SETTINGS_ENV: ReadonlySet<string> = new Set(ORDEWELL_SETTABLE_ENV.filter((key) => !WEB_SEARCH_SETTINGS_ENV.includes(key)));

/**
 * The run settings a phone may write; a setting added later is not one until
 * its line here says so. The connectors are the user's claude.ai account's.
 */
const PHONE_RUN_SETTINGS: Readonly<Record<keyof GlobalRunSettings, boolean>> = {
  supervisorLevel: true,
  mergeAtGatesAutomatically: true,
  autorun: true,
  supervisorRetryLimit: true,
  wakeUpReadBudget: true,
  plannedWithTrailer: true,
  logCleanupDays: true,
  // It deletes work for good, and a phone does not ask first as the desktop does.
  sessionDeletionDays: false,
  delegationTokens: true,
  delegationUnlimited: true,
  delegationBudget: true,
  delegationDepth: true,
  tasksUseClaudeAiConnectors: false,
};

/**
 * The fields of a settings update (`SettingsUpdateRequest`) a phone may send:
 * the run settings under `run`, Full/Guarded, the planner picks, and where
 * the change is made. `env` is judged key by key, and nothing else is taken.
 */
const PHONE_SETTINGS_FIELDS: ReadonlySet<string> = new Set([
  'run', 'sessionId', 'workspace', 'env', 'autonomousMode', 'orchestratorModel', 'plannerThinkingEffort', 'persist', 'inherited',
]);

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Why a phone's settings update is refused, or undefined when it may go
 * through. Run settings pass but the account's connectors; a provider key or endpoint, a web-search
 * setting, any variable the daemon would not take from anyone, and any field
 * not listed above refuse the whole update, never only the key, so a refused
 * write is not half applied. An allowlist, not a denylist: a credential field
 * added later is refused until someone decides it is not one.
 */
export function phoneSettingsRefusal(body: Record<string, unknown>): string | undefined {
  const fields = Object.keys(body).filter((key) => !PHONE_SETTINGS_FIELDS.has(key));
  const { env, run } = body;
  if (run !== undefined && !isObject(run)) return 'Refused: a phone\'s settings update must name its run settings as an object.';
  if (env !== undefined && !isObject(env)) return 'Refused: a phone\'s settings update must name its environment settings as an object.';
  const keys = isObject(env) ? Object.keys(env).filter((key) => !PHONE_SETTINGS_ENV.has(key)) : [];
  const runKeys = isObject(run) ? Object.keys(run).filter((key) => !RETIRED_RUN_SETTINGS.includes(key) && (!Object.hasOwn(PHONE_RUN_SETTINGS, key) || !PHONE_RUN_SETTINGS[key as keyof GlobalRunSettings])) : [];
  const refused = [...fields, ...keys, ...runKeys];
  if (refused.length === 0) return undefined;
  return `Refused: ${refused.join(', ')} can be changed only from the computer, not from a phone. Run settings and the planner, model and effort picks can.`;
}
