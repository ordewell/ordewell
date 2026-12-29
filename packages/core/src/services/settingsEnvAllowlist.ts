/**
 * Which environment variables a settings update may write.
 *
 * The daemon's settings update sets `process.env` on the daemon itself, and
 * every runner it spawns inherits that environment. The admission rule used to
 * be "any upper-case key", which admitted the variables that make the runtime
 * load arbitrary modules, preload libraries into every child, redirect the
 * executable search path, move where settings are persisted, and turn approval
 * prompting off — so a single settings write was arbitrary code execution.
 *
 * The rule is now an allowlist: the provider credential and base-URL families,
 * derived from the provider registry so a new provider needs no second edit,
 * plus a small set of Ordewell's own configuration variables. Everything else
 * is refused and named back to the caller.
 */

import { LENT_BASE_URL_PREFIX, PROVIDER_PRIORITY, VENDORS } from './apiProviders';
import { WEB_SEARCH_SETTINGS_ENV } from './webSearchEnv';

/**
 * Ordewell's own settable configuration. Deliberately short: a variable earns a
 * place here only when a surface has a reason to change it on a live daemon.
 *
 * `ORDEWELL_AUTONOMOUS_MODE` is conspicuously absent and is in
 * `SETTINGS_ENV_REFUSED` instead — see that list.
 */
export const ORDEWELL_SETTABLE_ENV: readonly string[] = [
  'AI_PROVIDER',
  'ORCHESTRATOR_MODEL',
  'ORDEWELL_SUBAGENT_MODEL',
  'ORDEWELL_PLANNER_EFFORT',
  'ORDEWELL_RESEARCH_ENABLED',
  'ORDEWELL_MAX_PARALLEL',
  'ORDEWELL_TRACES', 'ORDEWELL_TRACES_PORT', 'ORDEWELL_TRACES_PATH',
  'ORDEWELL_CONFLICT_REPAIR_ATTEMPTS',
  // Where `web_search` sends queries, and a keyed backend's key and URL: the
  // user's, set with `/key-set`, and refused from a workspace (`WORKSPACE_ENV_REFUSED`).
  ...WEB_SEARCH_SETTINGS_ENV,
];

/**
 * Refused by name, not merely left out of the allowlist.
 *
 * Omission alone would already refuse these, so this list buys no admission
 * behaviour — it buys a place where the reason is written down, and a failing
 * test the moment someone widens the allowlist over one of them. Each entry is
 * a known escalation from "can change a setting" to "can run code as the user":
 *
 * - The approval-mode and pre-approved-scope variables switch the consent gate
 *   off, so every later command runs unprompted; the web-read budget bounds
 *   how much a planner may send out unasked in Full; the effect allowlist
 *   pre-approves script tasks that change real systems (ADR-0035).
 * - The notify command is a program Ordewell starts as the user, with no
 *   approval, on every new escalation (ADR-0053).
 * - The settings-path override is honoured by the settings service, which
 *   creates directories recursively when persisting — admitting it turns the
 *   same write into an arbitrary-path file write.
 * - The runtime-option and dynamic-loader variables load attacker-chosen
 *   modules or shared objects into the daemon and into every process it spawns.
 * - The executable-path variables redirect which binary a runner's command name
 *   resolves to.
 */
export const SETTINGS_ENV_REFUSED: readonly string[] = [
  // Approval posture and pre-approved scope.
  'ORDEWELL_AUTONOMOUS_MODE',
  'ORDEWELL_APPROVAL_MODE',
  'ORDEWELL_APPROVAL_ALLOW',
  'ORDEWELL_APPROVAL_DEFAULTS',
  'ORDEWELL_WEB_READ_BUDGET',
  'ORDEWELL_EFFECT_ALLOW',
  // A command run as the user: never a workspace's or a daemon update's.
  'ORDEWELL_NOTIFY_COMMAND',
  // The native-shell opt-in (ADR-0036 N1): the user's alone, never a workspace's or a daemon update's.
  'ORDEWELL_PLANNER_NATIVE_SHELL',
  // Holds a run to the plan that was approved (ADR-0093): the launching environment's alone, so that no workspace lifts it.
  'ORDEWELL_APPROVED_PLAN_ONLY',
  // Where settings are persisted.
  'ORDEWELL_SETTINGS_PATH',
  // Runtime options and dynamic loaders.
  'NODE_OPTIONS',
  'NODE_REPL_EXTERNAL_MODULE',
  'NODE_PATH',
  'ELECTRON_RUN_AS_NODE',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  // Executable resolution.
  'PATH',
  'PATHEXT',
  'NODE',
];

const REFUSED = new Set(SETTINGS_ENV_REFUSED);

/**
 * Variables that make a shell, git, an interpreter or a TLS client run or
 * trust something it otherwise would not: a shell reads `BASH_ENV`, `ENV` or
 * `ZDOTDIR` before any command, git runs the programs its config, SSH and
 * askpass variables name, an interpreter loads the modules and options
 * these name, and the certificate variables decide which servers are
 * trusted. Settings writes already refuse them by omission; a workspace
 * file must refuse them by name. `GIT_CONFIG*`, `GIT_SSL_*` and `npm_config_*` are
 * refused as families (`WORKSPACE_ENV_REFUSED_PREFIXES`).
 */
const WORKSPACE_RUN_ENV: readonly string[] = [
  // Shell start-up.
  'BASH_ENV', 'ENV', 'ZDOTDIR',
  // Claude Code's shell: the program it runs around every Bash command, the file it sources before one, and the shell itself.
  'CLAUDE_CODE_SHELL_PREFIX', 'CLAUDE_ENV_FILE', 'CLAUDE_CODE_SHELL',
  // What git runs, reads and works on.
  'GIT_EXEC_PATH', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_PROXY_COMMAND',
  'GIT_EXTERNAL_DIFF', 'GIT_TEMPLATE_DIR', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
  'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR',
  // Interpreter start-up.
  'PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'PERL5OPT', 'PERL5LIB', 'PERLLIB', 'RUBYOPT', 'RUBYLIB',
  'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS',
  // Which servers are trusted.
  'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  // The command every new task worktree runs, the user's setting alone.
  'ORDEWELL_WORKTREE_SETUP',
];

/**
 * What a workspace's `.envrc` and `.ordewell/env` may never set: everything a
 * settings write may not, the web-search settings, which a settings write
 * from the user's own surface may (ADR-0027), and the start-up, git,
 * interpreter and certificate variables above. Workspace files are content
 * anyone with the repository can write; none of this may follow from them.
 * Compared without regard to case: Windows reads `Node_Options` as
 * `NODE_OPTIONS`.
 */
export const WORKSPACE_ENV_REFUSED: readonly string[] = [...SETTINGS_ENV_REFUSED, ...WEB_SEARCH_SETTINGS_ENV, ...WORKSPACE_RUN_ENV];

/** Whole families refused from a workspace, compared upper-cased: git's config and TLS variables, npm's settings, and the endpoints a host lends the built-in runner. */
export const WORKSPACE_ENV_REFUSED_PREFIXES: readonly string[] = ['GIT_CONFIG', 'GIT_SSL_', 'NPM_CONFIG_', LENT_BASE_URL_PREFIX];

/** The provider credential and base-URL families, straight from the registry; only vendors have any. */
function providerEnvKeys(): string[] {
  const keys: string[] = [];
  for (const meta of PROVIDER_PRIORITY.map((provider) => VENDORS[provider])) {
    if (meta.apiKeyEnvVar) keys.push(meta.apiKeyEnvVar);
    if (meta.baseUrlEnvVar) keys.push(meta.baseUrlEnvVar);
    for (const detect of meta.detectEnvVars) keys.push(detect);
  }
  return keys;
}

/**
 * The credential and endpoint keys alone. A write to one of these is what
 * invalidates a model catalog — picking a planner, a model or an effort level
 * changes nothing a catalog contains.
 */
export const PROVIDER_CREDENTIAL_ENV: ReadonlySet<string> = new Set(providerEnvKeys());

/**
 * Every key a settings update may write. Built once at module load; the refused
 * names are subtracted last so a provider registration can never smuggle one in.
 */
export const SETTINGS_ENV_ALLOWLIST: ReadonlySet<string> = new Set(
  [...providerEnvKeys(), ...ORDEWELL_SETTABLE_ENV].filter((key) => !REFUSED.has(key)),
);

/**
 * Whether a settings write's `value` takes `key` away rather than setting it:
 * an empty provider key or endpoint, or an empty web-search setting. Custom's key is optional, and one saved
 * for an earlier endpoint would otherwise be sent to the next, which a surface
 * had said takes none; so its absence has to be something a write can say.
 * The daemon, `~/.ordewell/.env` and the CLI's own environment all drop it.
 */
export function removesCredential(key: string, value: string): boolean {
  return value === '' && (PROVIDER_CREDENTIAL_ENV.has(key) || WEB_SEARCH_SETTINGS_ENV.includes(key));
}

export interface EnvAdmission {
  /** Keys that may be written, with their string values; an empty credential is a removal (`removesCredential`). */
  accepted: Record<string, string>;
  /** Keys the caller sent that were refused, in the order they arrived. */
  rejected: string[];
}

/**
 * Splits a settings update's `env` object into what may be written and what was
 * refused. A non-string value for an allowlisted key is refused rather than
 * dropped, so the caller never sees silence for a write that did not happen.
 */
export function admitSettingsEnv(env: Record<string, unknown>): EnvAdmission {
  const accepted: Record<string, string> = {};
  const rejected: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (REFUSED.has(key) || !SETTINGS_ENV_ALLOWLIST.has(key) || typeof value !== 'string') {
      rejected.push(key);
      continue;
    }
    accepted[key] = value;
  }
  return { accepted, rejected };
}
