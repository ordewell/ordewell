import { envValue, withPath } from '../../utils/shellPath';
import { OPENCODE_CONFIG_VARIABLE, withoutParentOrdewell } from './openCodeOrdewell';
import { WEB_SEARCH_CREDENTIAL_ENV } from '../webSearchEnv';
import { PROVIDER_KEY_VARIABLES } from '../apiProviders';
import { ordewellSetting } from '../../utils/ordewellEnv';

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
 * refuses to plan. Only {@link childEnv} sets it, last, so neither the host's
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
 * What a child process is for, which decides what of Ordewell's environment
 * it gets. A coding agent run as a task or a planner carries the run's marker;
 * a probe of an agent (its version, model list or sandbox), the check of its
 * sign-in, a command a planner's research tool runs and a terminal a sign-in
 * is typed into are the same binary or the user's shell, and carry none. The
 * daemon is Ordewell itself: it leaves a parent session behind, so the
 * processes it runs beside its runners (git, a worktree's setup command) are
 * no part of that session either, and keeps the rest, its own search key and
 * Node flags included. It loads the keys it saved for itself (ADR-0087).
 */
export type ChildPurpose = 'task runner' | 'planner' | 'discovery probe' | 'sign-out check' | 'research shell' | 'login terminal' | 'daemon';

export interface ChildEnvLayers {
  /** The environment the child would otherwise inherit: Ordewell's own, or that merged with what a caller holds as one. */
  host: Readonly<Record<string, string | undefined>>;
  /** The workspace's own variables (ADR-0016), which win over the host's and may set a host-only one on purpose. */
  workspace?: Readonly<Record<string, string>>;
  /** What the adapter hands this launch on purpose, such as a credential hook's key (ADR-0060, R9): the only source of an MCP token. */
  launch?: Readonly<Record<string, string>>;
  /** Names neither inherited layer may pass on, such as the credentials a native-shell planner must not hold (ADR-0036 N2.2). */
  drop?: (name: string) => boolean;
  /** The PATH the child starts with; the inherited one when absent. */
  path?: string;
  /** The platform the child starts on, which decides whether two spellings of a name are one variable. */
  platform?: NodeJS.Platform;
}

/** Whether a host variable is one an agent, its probe or a shell Ordewell starts never inherits. */
const notForAgents = (key: string) => isHostOnly(key) || isMcpToken(key) || isRunnerMarker(key);
const notForDaemon = (key: string) => PARENT_SESSION.has(key.toUpperCase());

const RULES: Record<ChildPurpose, { notInherited: (key: string) => boolean; marked: boolean }> = {
  'task runner': { notInherited: notForAgents, marked: true },
  planner: { notInherited: notForAgents, marked: true },
  'discovery probe': { notInherited: notForAgents, marked: false },
  'sign-out check': { notInherited: notForAgents, marked: false },
  'research shell': { notInherited: notForAgents, marked: false },
  'login terminal': { notInherited: notForAgents, marked: false },
  daemon: { notInherited: notForDaemon, marked: false },
};

/**
 * A host variable as a child may inherit it. A provider key Ordewell set
 * itself, from `~/.ordewell/.env` or a key save, is for its own API planner
 * and built-in runner (#511): an agent handed it would sign in with it over
 * the account the user chose for that agent (Claude Code prefers
 * `ANTHROPIC_API_KEY` to its subscription, Codex `OPENAI_API_KEY`). The child
 * gets what Ordewell was launched with in its place, which is the user's to
 * hand on, or nothing. Decided by where the value came from, never by what it
 * is: the user may export the very key they also saved.
 */
function inheritedValue(key: string, value: string): string | undefined {
  if (!PROVIDER_KEYS.has(key.toUpperCase())) return value;
  const set = ordewellSetting(key, value);
  return set === null ? value : set.launched;
}

/**
 * `source` minus what `drop` names, and with an OpenCode configuration
 * stripped of any parent Ordewell's server: the same credential as a token,
 * carried in a variable every harness hands on to what it runs.
 */
function inherited(source: Readonly<Record<string, string | undefined>>, drop: (key: string) => boolean, judge: (key: string, value: string) => string | undefined = (_key, value) => value): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [key, raw] of Object.entries(source)) {
    const value = raw === undefined || drop(key) ? undefined : judge(key, raw);
    if (value === undefined) continue;
    kept[key] = isOpenCodeConfig(key) ? withoutParentOrdewell(value) : value;
  }
  return kept;
}

/**
 * The environment every process Ordewell starts is spawned under, by
 * `purpose`: the host's, minus what the purpose never inherits and with a
 * provider key Ordewell set itself taken back ({@link inheritedValue}); then
 * the workspace's own variables, which never supply an MCP token, the
 * web-search key or URL (ADR-0027) or the marker; then the launch's, the only
 * source of a token; then, for a runner or a planner,
 * {@link RUNNER_MARKER_VARIABLE}, which nothing else sets. Neither inherited
 * layer keeps a parent Ordewell's OpenCode server entry.
 */
export function childEnv(purpose: ChildPurpose, layers: ChildEnvLayers): NodeJS.ProcessEnv {
  const { notInherited, marked } = RULES[purpose];
  const drop = layers.drop ?? (() => false);
  const platform = layers.platform ?? process.platform;
  const host = inherited(layers.host, (key) => notInherited(key) || drop(key), inheritedValue);
  const workspace = inherited(layers.workspace ?? {}, (key) => isMcpToken(key) || isSearchCredential(key) || isRunnerMarker(key) || drop(key));
  const launch = Object.fromEntries(Object.entries(layers.launch ?? {}).filter(([key]) => !isRunnerMarker(key)));
  const overrides = { ...workspace, ...launch, ...(marked ? { [RUNNER_MARKER_VARIABLE]: String(process.pid) } : {}) };
  const path = layers.path ?? envValue(host, 'PATH', platform);
  const env = withPath(host, path ?? '', overrides, platform);
  if (path === undefined) delete env[platform === 'win32' ? 'Path' : 'PATH'];
  return env;
}
