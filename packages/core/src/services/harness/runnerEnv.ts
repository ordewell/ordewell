import { withPath } from '../../utils/shellPath';
import { OPENCODE_CONFIG_VARIABLE, withoutParentOrdewell } from './openCodeOrdewell';
import { WEB_SEARCH_CREDENTIAL_ENV } from '../webSearchEnv';
import { PROVIDER_KEY_VARIABLES } from '../apiProviders';
import { envFileValue, globalEnvFile, readEnvFile } from '../../utils/globalEnvFile';

/**
 * What a coding agent's shell tool sets for the commands it runs, naming the
 * session that ran them, its process, how it was started, or a channel back
 * into it. Ordewell started from such a shell (a plugin, a skill, a user's
 * `ordewell run` in a Claude Code Bash call) carries them, and a runner that
 * inherits them is one more child of that session: Claude Code links its
 * transcript to the parent and writes into the parent's notes, and the
 * parent's messaging token reaches every runner. A daemon outlives the session
 * that started it, so the parent they name is not even the one asking.
 * Read from each agent's build: what Claude Code 2.1.330 sets for its shell
 * and drops itself before starting a detached session, what Codex 0.170.0 sets
 * for its shell commands, what OpenCode's bash tool sets, and what Antigravity
 * CLI 1.5.22 was seen setting for its shell commands. None of them configures
 * an agent: base URLs, models, accounts, proxies and agy's own data directory
 * (`ANTIGRAVITY_APP_DATA_DIR`) stay.
 *
 * An MCP client that starts `ordewell mcp` can start the daemon too, which
 * every later surface then shares (ADR-0083 S6), so what each client hands
 * the stdio servers it starts is here as well, read from their source:
 * Claude Code passes its own environment and adds `CLAUDE_PROJECT_DIR`;
 * VS Code (and Copilot's agent mode, which it hosts) passes its extension
 * host's whole environment, and Zed its own, adding none of its own; Cline,
 * Claude Desktop and Cursor since 1.0 pass the MCP SDK's short default list
 * and the user's `env`; Windsurf documents none. `ELECTRON_RUN_AS_NODE`
 * stays: it decides how the binary a daemon may be started with runs.
 */
export const PARENT_SESSION_VARIABLES: readonly string[] = [
  // Claude Code: `claude` reads it as being nested in that session.
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS',
  'CLAUDE_CODE_BRIDGE_SESSION_ID',
  'CLAUDE_CODE_STARTER_MAY_HOLD_CONNECTOR_FILE',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  // The parent's surface, which a child `claude` would take for its own (`claude-desktop`, `local-agent`).
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  // Codex's shell commands.
  'CODEX_THREAD_ID',
  'CODEX_TOOL_CALL_ID',
  // OpenCode's bash tool.
  'OPENCODE_SESSION_ID',
  // Antigravity CLI's shell commands: the conversation and step that ran them,
  // the parent's language server and the token that reaches it, its agent
  // process, its project, and the call itself.
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_TRAJECTORY_ID',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_LS_VERSION',
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_AGENTAPI_EXE',
  'ANTIGRAVITY_PROJECT_ID',
  'ANTIGRAVITY_SOURCE_METADATA',
  // VS Code's extension host, which starts its MCP servers with its own environment
  // (src/vs/workbench/api/node/extHostMcpNode.ts): the IPC channels back into the
  // window and the CLI, the main process's and its parent's ids, and how the
  // extension host itself was started.
  'VSCODE_IPC_HOOK',
  'VSCODE_IPC_HOOK_CLI',
  'VSCODE_PID',
  'VSCODE_PARENT_PID',
  'VSCODE_CRASH_REPORTER_PROCESS_TYPE',
  'VSCODE_ESM_ENTRYPOINT',
  'VSCODE_HANDLES_UNCAUGHT_ERRORS',
  'VSCODE_CODE_CACHE_PATH',
  // Claude Code as an MCP client: the project root it sets for each stdio server it starts.
  'CLAUDE_PROJECT_DIR',
];
const PARENT_SESSION = new Set(PARENT_SESSION_VARIABLES);

/**
 * `env` minus {@link PARENT_SESSION_VARIABLES}, under any spelling: what a
 * daemon starts under, so the processes it runs beside its runners (git, a
 * worktree's setup command) are no part of the session that started it either.
 */
export function withoutParentSession(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !PARENT_SESSION.has(key.toUpperCase())));
}

/**
 * Host variables a runner must not inherit: a parent agent session's
 * ({@link PARENT_SESSION_VARIABLES}), and the Node flags of a host being
 * debugged, which every Node-based runner would pick up as its own.
 */
export const HOST_ONLY_VARIABLES: readonly string[] = [...PARENT_SESSION_VARIABLES, 'NODE_OPTIONS', 'NODE_INSPECT', 'NODE_DEBUG'];
const HOST_ONLY = new Set(HOST_ONLY_VARIABLES);

/**
 * The variables that carry an attempt's MCP server credential to a runner
 * reading its headers from its environment (ADR-0022, A5). A host that is
 * itself an Ordewell runner's child carries its parent's, so only the
 * adapter's own launch environment may set them: inherited, a stale or
 * surplus token would reach a child given no server, or sit beside a fresh one.
 */
export const MCP_TOKEN_VARIABLE_PREFIX = 'ORDEWELL_MCP_TOKEN_';

/**
 * The marker every runner and planner carries (ADR-0083 S4.1): the process id
 * of the host that started it. `ordewell mcp` started inside a run sees it and
 * refuses to plan. Only {@link runnerEnv} sets it, last, so neither the host's
 * own (a host that is itself a runner's child) nor a workspace's or a launch's
 * can name another host.
 */
export const RUNNER_MARKER_VARIABLE = 'ORDEWELL_RUNNER';

/** The web-search key and URL are the user's and Ordewell's alone: no planner or task reads them (ADR-0027). */
const SEARCH_CREDENTIAL = new Set(WEB_SEARCH_CREDENTIAL_ENV);

// Windows variable names are case-insensitive.
const isHostOnly = (key: string) => HOST_ONLY.has(key.toUpperCase()) || SEARCH_CREDENTIAL.has(key.toUpperCase());
const isSearchCredential = (key: string) => SEARCH_CREDENTIAL.has(key.toUpperCase());
const isMcpToken = (key: string) => key.toUpperCase().startsWith(MCP_TOKEN_VARIABLE_PREFIX);
const isOpenCodeConfig = (key: string) => key.toUpperCase() === OPENCODE_CONFIG_VARIABLE;
const isRunnerMarker = (key: string) => key.toUpperCase() === RUNNER_MARKER_VARIABLE;

const PROVIDER_KEYS = new Set(PROVIDER_KEY_VARIABLES.map((name) => name.toUpperCase()));

/**
 * The provider keys Ordewell saved itself, by name, as `~/.ordewell/.env`
 * holds them now. That file is where every surface saves one (`/key-set`, a
 * settings write) and what the CLI and the daemon load into their own
 * environment, so a variable holding the same value is the saved key, and one
 * holding another was exported by the user. Read afresh for each child, so a
 * key saved, replaced or removed since is judged as it stands; a file that
 * cannot be read names none, as it loaded none.
 */
function savedProviderKeys(): ReadonlyMap<string, string> {
  let saved: Record<string, string>;
  try {
    saved = readEnvFile(globalEnvFile());
  } catch {
    return new Map();
  }
  const keys = new Map<string, string>();
  for (const [name, value] of Object.entries(saved)) {
    if (PROVIDER_KEYS.has(name.toUpperCase()) && value.trim()) keys.set(name.toUpperCase(), value.trim());
  }
  return keys;
}

/**
 * Whether `name=value` is a provider key Ordewell saved for its own API
 * planner and built-in runner (#511). A coding agent handed it would sign in
 * with it over the account the user chose for that agent (Claude Code prefers
 * `ANTHROPIC_API_KEY` to its subscription, Codex `OPENAI_API_KEY`), so no
 * child inherits one; an adapter that hands an agent a key on purpose does it
 * in its launch variables (ADR-0060, R9), which this never judges.
 */
function savedKeyRule(): (key: string, value: string) => boolean {
  const saved = savedProviderKeys();
  if (saved.size === 0) return () => false;
  // The value as the file would read it back: a settings write leaves the
  // daemon holding a key as typed, quotes included, until it restarts.
  return (key, value) => saved.get(key.toUpperCase()) === envFileValue(value).trim();
}

/**
 * `source` minus what `drop` names, and with an OpenCode configuration
 * stripped of any parent Ordewell's server: the same credential as a token,
 * carried in a variable every harness hands on to what it runs.
 */
function inherited(source: Record<string, string | undefined>, drop: (key: string, value: string) => boolean): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || drop(key, value)) continue;
    kept[key] = isOpenCodeConfig(key) ? withoutParentOrdewell(value) : value;
  }
  return kept;
}

/**
 * The environment a runner process is spawned under: the host's, minus
 * {@link HOST_ONLY}, any MCP token and the web-search key and URL; then the workspace's own variables
 * (ADR-0016), which still win if they set a host-only one on purpose but never
 * supply a token or the web-search key or URL; then the adapter's `launch` variables, the only source of one;
 * then {@link RUNNER_MARKER_VARIABLE}, which nothing else sets.
 * Neither inherited source keeps a parent Ordewell's OpenCode server entry, nor
 * a provider key Ordewell saved ({@link savedKeyRule}): `launch` is how an
 * adapter hands one on purpose.
 * `drop` removes what a launch must not carry from either inherited source,
 * such as the credentials a native-shell planner must not hold (ADR-0036 N2.2).
 * `platform` is the one the runner starts on, which decides whether two
 * spellings of a name are one variable or two.
 */
export function runnerEnv(
  resolvedPath: string,
  workspace: Record<string, string> = {},
  launch: Record<string, string> = {},
  drop?: (name: string) => boolean,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const isSavedKey = savedKeyRule();
  const host = inherited(process.env, (key, value) => isHostOnly(key) || isMcpToken(key) || isRunnerMarker(key) || isSavedKey(key, value) || drop?.(key) === true);
  const workspaceKept = inherited(workspace, (key, value) => isMcpToken(key) || isSearchCredential(key) || isRunnerMarker(key) || isSavedKey(key, value) || drop?.(key) === true);
  const launchKept = Object.fromEntries(Object.entries(launch).filter(([key]) => !isRunnerMarker(key)));
  return withPath(host, resolvedPath, { ...workspaceKept, ...launchKept, [RUNNER_MARKER_VARIABLE]: String(process.pid) }, platform);
}

/**
 * The environment an agent is probed under for its model list, or signed in
 * under by hand: `env`, the host's already merged with the workspace's and
 * the account's, minus what no spawn of the same binary inherits
 * ({@link runnerEnv}).
 */
export function probeEnv(resolvedPath: string, env: Record<string, string | undefined> = process.env): NodeJS.ProcessEnv {
  const isSavedKey = savedKeyRule();
  return withPath(inherited(env, (key, value) => isHostOnly(key) || isMcpToken(key) || isSavedKey(key, value)), resolvedPath);
}

/**
 * `env` minus the provider keys Ordewell saved ({@link savedKeyRule}), the
 * rest as it is: for a command a planner's research tool runs, which starts
 * with the host's environment, so a coding agent it runs would sign in with
 * the saved key as one Ordewell started would.
 */
export function withoutSavedProviderKeys(env: Record<string, string | undefined> = process.env): NodeJS.ProcessEnv {
  const isSavedKey = savedKeyRule();
  return Object.fromEntries(Object.entries(env).filter(([key, value]) => value !== undefined && !isSavedKey(key, value)));
}
