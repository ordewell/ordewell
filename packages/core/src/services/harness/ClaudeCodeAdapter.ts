import { randomUUID } from 'crypto';
import { realpathSync } from 'fs';
import * as path from 'path';
import type { SubagentOutcome } from '../../models/Task';
import { partedPromptUsage, type RunnerSessionCost } from '../../models/Usage';
import type { ApprovalDecision } from '../../interfaces/IApproval';
import { findRunnerCommand, type RunnerCommand, type RunnerMcpServer, type RunnerModelRef } from '../../models/RunnerCommand';
import { claudeThinkingArgs } from '../../plugins/resolveArgs';
import { claudeConfigDir } from '../../plugins/builtin/claudeModels';
import { CLAUDE_CODE_MANIFEST } from '../../plugins/builtin/claude-code.manifest';
import type { RunnerEnv } from '../../plugins/types';
import { expandRunnerHome } from '../../utils/runnerHome';
import { privateTempDir } from '../../utils/privateTempDir';
import type { AgentEvent, AgentStartOptions, PlannerAsk, PlannerStartOptions, TaskModeAgentAdapter, TaskStartOptions } from './AgentAdapter';
import { StdioAgentAdapter, type SpawnSpec } from './StdioAgentAdapter';
import { markedLines, structuredPatchText } from './fileDiff';
import { MCP_SURFACE_SERVER_NAME, ORDEWELL_MCP_SERVER_NAME, taskCompletionContract, type McpClientConfig } from '../mcp';
import { assertNoClaudeTaskCollision, CLAUDE_ORDEWELL } from './claudeOrdewell';
import { mcpToolNames } from '../mcpToolName';
import { PermissionLedger } from './permissionLedger';
import { ReplyRuns } from './replyRuns';
import { settleWithin } from './settleWithin';
import { awaitAttach, MCP_ATTACH_TIMEOUT_MS, type AttachState, type OrdewellToolRole } from './ordewellBinding';
import { claudeLocalServers } from './claudeRepoConfig';
import { readOnlyTaskPolicy, readOnlyTask } from './plannerPermissions';
import { isCredentialVariable } from './credentialEnv';
import { claudeCompactWindowOf } from '../taskCompactWindow';
import { SettingsService } from '../SettingsService';
import { commandLineSessionId, commandLineValue } from '../runnerArgValue';
import { SubagentTracker, subagentBrief } from './subagentTracker';
import { TurnOutcome } from './turnOutcome';
import { fileBase64, placeFiles, type TurnFile } from './turnFiles';
import { UsageRecordBuilder, withCacheWrites, type CallUsage } from './usageBuilder';
import { modeRefusedMessage } from '../modeRefusal';
import type { NativeShellLauncher } from '../sandbox/nativeShellLauncher';

/**
 * Native plan mode permits Bash writes to its plan file, and saved allow rules
 * run shell commands without asking. Withhold shell tools and native plan-mode
 * transitions as well as direct edits so neither can reopen that write path;
 * a planner's commands go through Ordewell's `run_command` (ADR-0026). `Monitor`
 * is a shell too and is withheld for the same reason, unless the user's
 * native-shell opt-in puts both under Ordewell's sandbox (ADR-0036 N6).
 */
const DISALLOWED_TOOLS = [
  'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'KillShell',
  'Bash', 'Monitor', 'PowerShell', 'EnterPlanMode', 'ExitPlanMode',
];

/** Claude Code's own shell tools: what the opt-in lets through (ADR-0036 N2, N6). */
const NATIVE_SHELL_TOOLS = new Set(['Bash', 'Monitor']);

/**
 * `default`, so what the mode cannot decide — an MCP tool the user configured,
 * a fetch, a read outside the workspace — reaches the planner's envelope over
 * `--permission-prompt-tool stdio` (ADR-0026). `dontAsk` denied it unseen.
 */
const PLANNER_PERMISSION_MODE = 'default';

/**
 * Claude Code sends `can_use_tool` only when its own rules say ask, so an
 * allow rule — the user's own, a saved `additionalDirectories` — would run a
 * web read, an MCP tool or a read outside the workspace past the planner's
 * policy, record and budget. An ask rule beats an allow rule from any source,
 * `--allowedTools` included (checked live on 2.1.296), so these always reach
 * the envelope; Ordewell's own tools and in-workspace reads are then allowed
 * at once. A user's own hook runs on the planner's tool calls and can write,
 * which no planner may (ADR-0028).
 */
const PLANNER_ASK_RULES = ['WebFetch', 'WebFetch(domain:*)', 'WebSearch', 'mcp__*', 'Read', 'Grep', 'Glob', 'LS', 'LSP'];
const PLANNER_SETTINGS = JSON.stringify({
  disableAllHooks: true,
  permissions: { ask: PLANNER_ASK_RULES },
});

/**
 * The planner's settings with the native shell on (ADR-0036 N2, N3): the
 * launcher and its short temporary directory go in the `env` block, because a
 * settings `env` from another layer takes precedence over the process
 * environment, and set here it wins over that. Claude Code's own sandbox is
 * off: it takes extra writable paths from user settings `--settings` cannot
 * remove, so it could not hold N2.1, and Ordewell's profile is around every
 * command instead. `Bash` and `Monitor` are asked so a user's own allow rule
 * cannot skip Ordewell's decision.
 */
function nativeShellSettings(launcher: NativeShellLauncher): string {
  return JSON.stringify({
    disableAllHooks: true,
    permissions: { ask: [...PLANNER_ASK_RULES, 'Bash', 'Monitor'] },
    sandbox: { enabled: false },
    env: launcher.env,
  });
}

/**
 * Claude Code's own memory is off for planners and tasks alike (ADR-0032): a
 * plan or a task depends on the repository, not on notes outside it that no
 * reviewer sees. The variable wins over a setting that turns it on (checked
 * live on 2.1.296), and with it off the CLI leaves the memory instructions
 * and index out of the system prompt.
 */
const NO_AUTO_MEMORY = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };

/**
 * Which settings a task's runner reads. A read-only one reads the user's alone
 * with the planner's hooks-off settings on top (ADR-0046), as ever; `minimal`
 * drops the user's source from it, or for a task that writes keeps the
 * repository's alone. The empty value is the form the account query uses.
 */
function settingSources(readOnly: boolean, minimal: boolean, handed: LaunchFiles, attachments?: string): string[] {
  if (readOnly) return [...(minimal ? ['--setting-sources='] : ['--setting-sources', 'user']), '--settings', handed.write(SETTINGS_FILE, PLANNER_SETTINGS)];
  return [...(minimal ? ['--setting-sources', 'project,local'] : []), ...(attachments ? ['--settings', handed.write(SETTINGS_FILE, attachmentSettings(attachments))] : [])];
}

/**
 * A writing task reads the files its brief names where the session keeps
 * them, outside its working directory, where each read would otherwise wait
 * for an answer, and Act denies one that is no command. A Read rule and not
 * an additional directory, which a mode that accepts edits would also let it
 * write. A read-only task's reads stay with its envelope, which asks of every
 * one.
 */
function attachmentSettings(folder: string): string {
  return JSON.stringify({ permissions: { allow: [`Read(${absoluteRulePath(folder)}/**)`] } });
}

/**
 * An absolute folder as a permission rule writes it: `//` starts an absolute
 * path, where a single `/` is relative to the settings file's folder, and the
 * path is in POSIX form, a Windows drive as `/c/...` (`C:\Users` is
 * `//c/Users`).
 */
export function absoluteRulePath(folder: string, sep: string = path.sep): string {
  const posix = folder.split(sep).join('/');
  const drive = /^([A-Za-z]):(?=\/|$)/.exec(posix);
  return drive ? `//${drive[1].toLowerCase()}${posix.slice(2)}` : `/${posix}`;
}

/**
 * What one launch hands the CLI as files, which its arguments name by path
 * (ADR-0010 §1). A system prompt on the command line went past Windows'
 * 32767-character ceiling, and a line break or a `"` in an argument shut out
 * a `claude.cmd` npm did not write, which only cmd.exe starts. The CLI reads
 * each file as it starts, so a resume or a respawn writes its own.
 */
interface LaunchFiles {
  /** `contents` as `fileName`, readable by its owner alone; its path. */
  write(fileName: string, contents: string): string;
  /** A file written elsewhere that an argument names. */
  name(file: string): void;
  /** Every path the arguments name, for a placement to copy (ADR-0059 L5). */
  readonly paths: string[];
}

/**
 * The names the files go by. A placement copies them into one folder by
 * name, so none is the `mcp.json` the Ordewell server's file is.
 */
const SETTINGS_FILE = 'settings.json';
const SYSTEM_PROMPT_FILE = 'system-prompt.md';
const NO_MCP_SERVERS_FILE = 'no-mcp-servers.json';

/** Connectors come from the account and no setting source governs them, hence the variable; a CLI that ignores it costs tokens and breaks nothing. */
const NO_CONNECTORS = { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' };

/**
 * Whether a process nobody talks to, a task's or a subplanner's, goes without
 * the account's connectors: they are not the repository's toolchain, they ride
 * in every call, and their tools act on the user's accounts, within reach of a
 * prompt injection (ADR-0028). Read as each one starts, so a change reaches
 * the next attempt. A `minimal` one goes without whatever the user set.
 */
function withoutConnectors(minimal: boolean): boolean {
  return minimal || !new SettingsService().getRunSettings().tasksUseClaudeAiConnectors;
}

/**
 * A task's environment. Its context compacts at `window`
 * ({@link claudeCompactWindowOf}); the completion contract rides in the system
 * prompt, where a summary cannot drop it. The variable, which an older CLI
 * ignores, is read by 2.1.314 (`--autocompact` is the same setting as a flag);
 * a plain integer, because a `k` suffix is only read by newer ones. It goes
 * without connectors as {@link withoutConnectors} says; a `minimal` runner's
 * setting sources ({@link settingSources}) also leave out the user's servers,
 * skills, commands, settings and instructions and keep the repository's, which
 * is the toolchain a task was started to use (ADR-0028), so a task must not
 * lose them to save tokens.
 */
/**
 * The CLI's compaction variable, which a task never inherits: under `auto` or
 * `off` the host's own (a parent Ordewell's, say) would otherwise decide where
 * the task compacts, and under a number the launch sets it in any case
 * (ADR-0018 C4). This is the launch's environment, not the user's settings.
 */
function isCompactWindowVariable(name: string): boolean {
  return name.toUpperCase() === 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
}

function taskEnv(window: number | undefined, minimal: boolean): Record<string, string> {
  return {
    ...NO_AUTO_MEMORY,
    ...(window === undefined ? {} : { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(window) }),
    ...(withoutConnectors(minimal) ? NO_CONNECTORS : {}),
  };
}

/**
 * A read-only task loads nothing of the repository's in any case (ADR-0046),
 * so `minimal` can leave it Ordewell's server alone, the explicit
 * `--mcp-config` the strict flag admits. Its skills are written into its
 * prompt, not loaded from here.
 */
const MINIMAL_READ_ONLY_ARGS = ['--strict-mcp-config', '--disable-slash-commands'];

/**
 * What a subplanner reads and looks up with (ADR-0057 R11): every other native
 * tool, the skills they list and the connectors would ride in each of its
 * calls, and nobody is there for them. `ToolSearch` stays, for all it finds: a
 * model handed a list without it was found to read Ordewell's tools as missing,
 * and end a Continue saying it had no `task_complete`. The strict flag and
 * {@link NO_CONNECTORS} go with this list and never apart from it: a connector's
 * tools cost more than it saves.
 */
const SUBPLANNER_NATIVE_TOOLS = ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'ToolSearch'];

/**
 * Whether `abs` is in the folder Claude Code saves this session's long tool
 * results to, `<config>/projects/<project>/<session>/tool-results/`, before
 * telling the model to read them back (checked live on 2.1.296). The project
 * segment is the CLI's own name for the working directory, so any is taken:
 * the session id alone ties the folder to this planner. `abs` is resolved on
 * disk, so a link planted in the folder is judged where it points (ADR-0032).
 */
function inSavedOutput(abs: string, configDir: string, sessionId: string): boolean {
  let projects: string;
  try { projects = realpathSync.native(path.join(configDir, 'projects')); } catch { return false; }
  const rel = path.relative(projects, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const [project, session, folder] = rel.split(path.sep);
  return Boolean(project) && session === sessionId && folder === 'tool-results';
}

/**
 * Claude Code's read tools, by the input field that names their path. Each is
 * asked, so the planner read limit counts it (ADR-0068); `LSP` is confined,
 * since its server answers from the whole project, so outside the workspace it
 * stays refused rather than becoming approvable.
 */
const PATH_TOOLS: Record<string, { field: string; directory: boolean; confined?: true }> = {
  Read: { field: 'file_path', directory: false },
  Grep: { field: 'path', directory: true },
  Glob: { field: 'path', directory: true },
  LS: { field: 'path', directory: true },
  LSP: { field: 'filePath', directory: false, confined: true },
};

/**
 * A server's name as Claude Code writes it into its tools' names (checked live
 * on 2.1.358): a connector of the account also has its runs of `_` closed up.
 */
function namedServer(server: string): string {
  const written = server.replace(/[^a-zA-Z0-9_-]/g, '_');
  return server.startsWith('claude.ai ') ? written.replace(/_+/g, '_').replace(/^_|_$/g, '') : written;
}

/**
 * An MCP tool's request. The name alone cannot say where a server's name that
 * holds `__` ends, so the `mcp_server` beside it does, and with none that fits
 * a tool rule must cover every reading: `delete_index` of `team__search` is no
 * `search*`. What follows the first `__` counts even then, so an `!mcp:`
 * exclusion that names the rest of such a server's name goes on holding.
 */
function mcpAsk(name: string, server: string | undefined): PlannerAsk {
  const readings = mcpToolNames(name);
  const own = server === undefined ? undefined : readings.find((reading) => reading.server === namedServer(server));
  const afterFirst = name.split('__').slice(2).join('__');
  const tools = [...new Set([...(own ? [own] : readings).map((reading) => reading.tool), afterFirst].filter(Boolean))];
  const tool = own?.tool ?? (tools.length > 1 ? name.slice('mcp__'.length) : tools[0] ?? name);
  return { kind: 'mcp', scope: name, tool, ...(server ? { server } : {}), ...(tools.length > 1 ? { toolReadings: tools } : {}) };
}

/** What a planner's `can_use_tool` request is for (ADR-0026). Claude names an MCP tool `mcp__<server>__<tool>`. */
function plannerAsk(name: string, input: Record<string, unknown>, server: string | undefined, nativeShell: boolean): PlannerAsk {
  if (name.startsWith('mcp__')) return mcpAsk(name, server);
  // Only when the opt-in wired the launcher: otherwise these are withheld, and
  // one that reaches here anyway is an unknown tool, not a sandboxed command.
  if (nativeShell && NATIVE_SHELL_TOOLS.has(name)) {
    return { kind: 'native-shell', tool: name, ...(typeof input.command === 'string' ? { command: input.command } : {}) };
  }
  if (name === 'WebFetch' && typeof input.url === 'string') return { kind: 'fetch', url: input.url };
  if (name === 'WebSearch' && typeof input.query === 'string') return { kind: 'search', query: input.query, provider: 'anthropic' };
  const pathTool = PATH_TOOLS[name];
  // A search with no path runs in the working directory, which is the workspace.
  const target = pathTool ? input[pathTool.field] ?? (pathTool.directory ? '.' : undefined) : undefined;
  if (pathTool && typeof target === 'string') return { kind: 'path', path: target, directory: pathTool.directory, ...(pathTool.confined ? { confined: true } : {}) };
  return { kind: 'other' };
}

/**
 * `AskUserQuestion` reaches us as a tool request whose allow must carry the
 * user's `answers`, which no surface collects yet. Left on, the agent gets an
 * empty answer and carries on guessing; off, it asks in plain text and ends its
 * turn, which a task reads as "waiting for input" (ADR-0018, W1) and a planner
 * as its reply, the user's next message being the answer. A planner's envelope
 * refuses the tool anyway, so left on it only spent a call on a refusal.
 */
const QUESTION_TOOLS = ['AskUserQuestion'];

/**
 * Tools that ask the CLI to act later: `ScheduleWakeup` resumes the session
 * after a delay, `CronCreate` and `RemoteTrigger` start one on a schedule or an
 * event. Nothing in a task or planner run delivers any of them: the turn ends,
 * the process idles, and the task sits quiet until a person or the planner
 * messages it (six or more times on 2026-12-19, recorded as
 * `task-background-no-wake.jsonl`). Denied in every mode, so the model polls in
 * the foreground; `CronList` only reads and stays. Background shells and
 * `Monitor` return their output into the turn, so they stay as the mode has
 * them (ADR-0018).
 */
const SELF_SCHEDULING_TOOLS = ['ScheduleWakeup', 'CronCreate', 'CronDelete', 'RemoteTrigger'];

/**
 * The user's own `ordewell mcp` (ADR-0083 S4.3): a rule naming the server
 * alone denies every tool it serves, so neither a planner, which loads the
 * user's servers, nor a task can plan from inside a run through it.
 */
const SURFACE_DENIED = [`mcp__${MCP_SURFACE_SERVER_NAME}`];

/**
 * The flags that make Claude Code speak its bidirectional protocol, the same
 * for a planner and a task. `--verbose` because stream-json output is rejected
 * without it.
 */
const PROTOCOL_ARGS = [
  '-p',
  '--input-format', 'stream-json',
  '--output-format', 'stream-json',
  '--verbose',
  '--include-partial-messages',
];

/**
 * A task's stdin messages come back as `isReplay` echoes, and a steered one's
 * echo is the only sign the model has it (ADR-0023): the CLI echoes it once
 * it attaches the message to a tool result, or once it opens a turn for it.
 */
const TASK_PROTOCOL_ARGS = [...PROTOCOL_ARGS, '--replay-user-messages'];

/**
 * How Claude Code reports an `Agent` call it decided to run in the background.
 * The tool *input* carries no flag — backgrounding is the CLI's own choice,
 * announced only in the result — so this string is the sole signal. If a future
 * release rewords it the planner is no more lossy than it was before, which is
 * why nothing downstream treats its absence as "no agents are running".
 */
const ASYNC_LAUNCH_MARKER = 'Async agent launched successfully';

/**
 * After the last background task finishes behind a held `result`, how long the
 * CLI has to start the follow-on turn it normally opens itself. Past it, the
 * agent is taken to have nothing more to say.
 */
const FOLLOW_ON_TURN_GRACE_MS = 5000;

/**
 * An account query's launch ({@link ClaudeCodeAdapter.openAccountQuery}): the
 * protocol and nothing else. `--safe-mode` keeps the login — `--bare` would
 * never read OAuth, whose plan the limits belong to — while it, the empty
 * setting sources and the hooks switch stop any user, repository or plugin
 * setup from running; no tools, no MCP server, and no session written to disk.
 * The settings and the empty server list go in files, as every launch's do
 * ({@link LaunchFiles}): JSON on the command line holds a `"`.
 */
function accountQueryArgs(handed: LaunchFiles): string[] {
  return [
    '-p',
    '--input-format=stream-json',
    '--output-format=stream-json',
    '--verbose',
    '--safe-mode',
    '--setting-sources=',
    '--settings', handed.write(SETTINGS_FILE, JSON.stringify({ disableAllHooks: true })),
    '--strict-mcp-config',
    // The flag takes several values; the flag after it ends them.
    '--mcp-config', handed.write(NO_MCP_SERVERS_FILE, JSON.stringify({ mcpServers: {} })),
    '--tools=',
    '--permission-mode=default',
    '--no-session-persistence',
  ];
}

const INITIALIZE_TIMEOUT_MS = 10_000;
const MCP_STATUS_POLL_MS = 100;

/** A denial's `message` is required by the CLI; this stands in when nobody wrote a note. */
const DEFAULT_DENIAL = 'Denied in Ordewell. Continue without it, or say what you need.';

/** What a `can_use_tool` answer echoes back. */
interface ClaudeAskHandle {
  id: string;
  input: Record<string, unknown>;
  suggestions: unknown[];
}

/**
 * How Ordewell answers a control request that is not a permission request. It
 * hosts no hook callback, in-process MCP server, MCP elicitation form or
 * dialog, so each gets the refusal the CLI's own SDK gives one nobody handles
 * (`elicitation` declined, a dialog cancelled); a hook gets the empty output
 * that decides nothing. None of them can grant a tool: only `can_use_tool` can.
 * Left unanswered, the CLI waits on the reply and the turn waits with it.
 */
/** Names Ordewell's `SessionStart` hook in the CLI's `hook_callback` requests. */
const COMPACT_HOOK_ID = 'ordewell-compact';

/** The longest `additionalContext` the CLI hands the model whole (its hooks reference; checked on 2.1.358). */
const HOOK_CONTEXT_MAX_CHARS = 10_000;

function unservedControlAnswer(request: NonNullable<ClaudeLine['request']> | undefined): { success: Record<string, unknown> } | { error: string } {
  const subtype = request?.subtype ?? 'unknown';
  switch (subtype) {
    case 'hook_callback': return { success: {} };
    case 'elicitation': return { success: { action: 'decline' } };
    case 'request_user_dialog': return { success: { behavior: 'cancelled' } };
    case 'mcp_message': return { error: `Unsupported control request subtype: ${subtype}. Ordewell serves no in-process MCP server (${request?.server_name ?? 'unnamed'}).` };
    default: return { error: `Unsupported control request subtype: ${subtype}` };
  }
}

/**
 * The answer in the shape the CLI validates: an allow echoes the call's own
 * input (an absent one is warned about and replaced), and "for this task"
 * hands back Claude's own suggestions — never a grant of Ordewell's making.
 */
function canUseToolAnswer({ input, suggestions }: ClaudeAskHandle, decision: ApprovalDecision): Record<string, unknown> {
  if (decision.decision === 'deny') return { behavior: 'deny', message: decision.note?.trim() || DEFAULT_DENIAL };
  return {
    behavior: 'allow',
    updatedInput: input,
    ...(decision.decision === 'allowForTask' && suggestions.length > 0 ? { updatedPermissions: suggestions } : {}),
  };
}

interface ClaudeBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

interface ClaudeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  /** What was written, by how long it is kept; the account decides which it gets. A `message_delta` leaves it to its `message_start`. */
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
}

/** One Anthropic Messages streaming event, as `--include-partial-messages` relays it. */
interface ClaudeStreamEvent {
  type: string;
  /** The content block a `content_block_*` event is about, by its place in the message. */
  index?: number;
  message?: { id?: string; model?: string; usage?: ClaudeUsage };
  usage?: ClaudeUsage;
  delta?: { type?: string; text?: string; thinking?: string };
}

/** One model as `initialize` lists it: the value `--model` and `/model` take, the id it runs as, and its name (2.1.302). */
interface ClaudeModel {
  value?: string;
  resolvedModel?: string;
  displayName?: string;
}

/**
 * The CLI's own command that switches the model. Its turn calls no model; the
 * next turn's `init` and `message_start` name the one it now runs (2.1.302).
 */
const MODEL_COMMAND = 'model';

/** One command as `initialize` and `commands_changed` list it (2.1.299); `builtin` marks the CLI's own. */
interface ClaudeCommand {
  name?: string;
  description?: string;
  argumentHint?: string;
  aliases?: string[];
  builtin?: boolean;
}

interface ControlResponse {
  subtype?: string;
  request_id?: string;
  error?: string;
  /**
   * `mcp_status`: every MCP server the session has, and whether it connected.
   * `initialize`: every model the CLI offers, and the id each value runs as;
   * every command it offers.
   */
  response?: { account?: { subscriptionType?: string; apiKeySource?: string }; mcpServers?: { name?: string; status?: string }[]; models?: ClaudeModel[]; commands?: ClaudeCommand[] };
}

/**
 * What one control request came to: its answer's payload as the CLI sent it,
 * the CLI's refusal in its own words, or no answer in time — with the
 * process's stderr tail when it ended instead.
 */
export type ClaudeControlAnswer =
  | { kind: 'answered'; response: unknown }
  | { kind: 'refused'; error: string }
  | { kind: 'silent'; lastWords?: string };

interface ClaudeLine {
  type: string;
  subtype?: string;
  session_id?: string;
  /** `init`: the mode the CLI actually started in. */
  permissionMode?: string;
  /** `init`: the CLI's own version, named before the first tool call. */
  claude_code_version?: string;
  /** `init`: the model the turn runs on, as the id it resolved to. */
  model?: string;
  result?: string;
  is_error?: boolean;
  /** A failed result's own words when it has no `result` text — a refused `--resume`, say. */
  errors?: string[];
  request_id?: string;
  request?: {
    subtype?: string;
    tool_name?: string;
    input?: Record<string, unknown>;
    permission_suggestions?: unknown[];
    tool_use_id?: string;
    /** Set only when a subagent's call asks (2.1.325): the main thread's carries none. */
    agent_id?: string;
    mcp_server?: { name?: string };
    /** `mcp_message`: the in-process MCP server the message is for. */
    server_name?: string;
    /** On `hook_callback`: the id the hook was registered under. */
    callback_id?: string;
  };
  /** `control_response`: the answer to a request Ordewell sent, such as an interrupt. */
  response?: ControlResponse;
  message?: { id?: string; model?: string; usage?: ClaudeUsage; content?: ClaudeBlock[] | string };
  /** Non-null on every line produced inside a subagent the planner spawned. */
  parent_tool_use_id?: string | null;
  event?: ClaudeStreamEvent;
  /** The tool's structured result beside its text; for an `Agent` call it holds the subagent's last call's usage. */
  tool_use_result?: unknown;
  /** Cumulative over the whole agent session — including turns before a `--resume`. */
  total_cost_usd?: number;
  /** A turn's own token sum, as its `result` reports it; every call that streamed already reported its own. */
  usage?: ClaudeUsage;
  modelUsage?: Record<string, { contextWindow?: number; costUSD?: number; costBasis?: 'list' | 'managed' | 'unknown' }>;
  apiKeySource?: string;
  fast_mode_state?: string;
  /** `background_tasks_changed`: every background task still running, not just the change. */
  tasks?: unknown[];
  /** `task_notification`: which `Agent` call finished, how, and what it reported. */
  tool_use_id?: string;
  status?: string;
  summary?: string;
  /** A `user` line the CLI echoes back from stdin under `--replay-user-messages`, with the `uuid` it was written under. */
  isReplay?: boolean;
  uuid?: string;
  /** `init`: the skills among its commands, by name — a plugin's as `plugin:skill`, which its command lists as an alias. */
  skills?: string[];
  /** `init`: the names of every command it offers, without the descriptions `initialize` has. */
  slash_commands?: string[];
  /** `init`: commands that only work in its own TUI, which `-p` lists all the same. */
  terminal_slash_commands?: string[];
  /** `init`: the session's MCP servers and how far each got. */
  mcp_servers?: { name?: string; status?: string }[];
  /** `commands_changed`: the whole list again, as `initialize` gives it. */
  commands?: ClaudeCommand[];
  /** `compact_boundary`: what asked for the compaction, and the context before and after it. */
  compact_metadata?: { trigger?: string; pre_tokens?: number; post_tokens?: number };
}

/** The tool Claude Code delegates to a subagent with — `Task` before it was renamed `Agent`. */
const SUBAGENT_TOOLS = new Set(['Agent', 'Task']);

/** A model id's variant suffix, as in `claude-sonnet-5[1m]`. */
const VARIANT_SUFFIX = /^(.*?)(\[[^\]]*\])?$/;

/** Whether two ids name one model, one carrying a variant suffix such as `[1m]`. */
function sameModel(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  if (a === b) return true;
  const [, aBase, aVariant] = VARIANT_SUFFIX.exec(a) ?? [];
  const [, bBase, bVariant] = VARIANT_SUFFIX.exec(b) ?? [];
  return aBase === bBase && (aVariant === undefined || bVariant === undefined || aVariant === bVariant);
}

/**
 * Anthropic's `input_tokens` is only the uncached tail of the prompt — see
 * {@link partedPromptUsage}. The main thread's context is the whole prompt
 * and the reply, as Claude Code counts its last message's usage (`input_tokens
 * + cache_creation_input_tokens + cache_read_input_tokens + output_tokens`, read
 * in the 2.1.303 CLI) for its own context warning and auto-compaction.
 */
function callUsage(usage: ClaudeUsage, model: string | undefined, subagentId?: string, fast?: boolean): CallUsage {
  const prompt = partedPromptUsage({ uncached: usage.input_tokens, cacheRead: usage.cache_read_input_tokens, cacheWrite: usage.cache_creation_input_tokens });
  const billable = withCacheWrites({ ...prompt, outputTokens: usage.output_tokens }, usage.cache_creation_input_tokens, { cacheWriteHour: usage.cache_creation?.ephemeral_1h_input_tokens, ...(fast ? { fast } : {}) });
  return {
    ...prompt,
    ...(billable ? { billable } : {}),
    ...(usage.output_tokens !== undefined ? { outputTokens: usage.output_tokens } : {}),
    ...(prompt.inputTokens !== undefined ? { contextTokens: prompt.inputTokens + (usage.output_tokens ?? 0) } : {}),
    ...(model ? { model } : {}),
    ...(subagentId ? { subagentId } : {}),
  };
}

/** How long the shortest-lived part of what a call wrote to the cache is kept; undefined for one that wrote nothing, or does not say. */
function cacheLifeOf(usage: ClaudeUsage | undefined): number | undefined {
  const written = usage?.cache_creation;
  if (written?.ephemeral_5m_input_tokens) return 5 * 60_000;
  return written?.ephemeral_1h_input_tokens ? 60 * 60_000 : undefined;
}

/** The last call's usage an `Agent` result carries, and the model that made it. */
function subagentFinalCall(result: unknown): { usage: ClaudeUsage; model?: string } | null {
  if (typeof result !== 'object' || result === null) return null;
  const { usage, resolvedModel } = result as { usage?: unknown; resolvedModel?: unknown };
  if (typeof usage !== 'object' || usage === null) return null;
  return { usage: usage as ClaudeUsage, model: typeof resolvedModel === 'string' ? resolvedModel : undefined };
}

/** Anything but a clean finish is not reported as one. */
function notificationOutcome(status: string | undefined): SubagentOutcome {
  if (status === 'completed') return 'done';
  if (status === 'killed' || status === 'stopped') return 'stopped';
  return 'failed';
}

/**
 * What a command that runs without the model printed: the CLI echoes it as a
 * user line wrapped in `<local-command-stdout>` (or `-stderr`), as `/compact`'s
 * "Compacted" is (2.1.299).
 */
function localCommandOutput(content: ClaudeBlock[] | string | undefined): string {
  const text = typeof content === 'string' ? content : flattenContent(content);
  const match = /^<local-command-(?:stdout|stderr)>([\s\S]*)<\/local-command-(?:stdout|stderr)>$/.exec(text.trim());
  return match ? match[1].trim() : '';
}

function blocksOf(msg: ClaudeLine): ClaudeBlock[] {
  return Array.isArray(msg.message?.content) ? msg.message.content : [];
}

/** Tool results arrive as a string, or as a content-block array. Flatten both. */
function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (typeof block === 'string' ? block : typeof (block as ClaudeBlock)?.text === 'string' ? (block as ClaudeBlock).text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/**
 * Claude Code as a planner, over its bidirectional streaming-JSON transport
 * (ADR-0009).
 *
 * `-p --input-format stream-json --output-format stream-json` keeps one process
 * alive across turns: user messages go in as JSON lines, and the session's
 * assistant blocks, tool uses, tool results and turn boundaries come back the
 * same way. It is the richest of the three streams — partial messages and
 * separate thinking blocks — which is why this agent went first.
 */
/**
 * What a file edit changed, from the structured result the CLI sends beside
 * the text the model reads: an edit's hunks, a created file's lines. The text
 * only says the edit happened.
 */
function editDiff(result: unknown): string {
  if (!result || typeof result !== 'object') return '';
  const { type, content, structuredPatch } = result as Record<string, unknown>;
  if (type === 'create' && typeof content === 'string') return markedLines(content, '+');
  return structuredPatchText(structuredPatch);
}

/**
 * A user message's content as stream-json takes it: each image as a base64
 * block of the Messages API, ahead of the text as Anthropic advises, and a PDF
 * by its path in the text, for the CLI's Read tool, which reads PDFs.
 */
function claudeContent(text: string, files: readonly TurnFile[] | undefined): Array<Record<string, unknown>> {
  const placed = placeFiles(text, files, (file) => {
    const data = file.kind === 'image' ? fileBase64(file) : undefined;
    return data === undefined ? undefined : { type: 'image', source: { type: 'base64', media_type: file.mime, data } };
  });
  // The Messages API refuses an empty text block, as a message of images alone would carry.
  return [...placed.parts, ...(placed.text !== '' || placed.parts.length === 0 ? [{ type: 'text', text: placed.text }] : [])];
}

export class ClaudeCodeAdapter extends StdioAgentAdapter implements TaskModeAgentAdapter {
  readonly holdsRules = true as const;
  readonly tellsCompactions = true as const;
  readonly agentId = 'claude-code';

  private controlCount = 0;
  /** Control requests sent and not yet answered, by request id. */
  private readonly pendingControl = new Map<string, (response: ControlResponse | null) => void>();
  /** Whether an interrupt was asked for in this turn, and so how its `result` ends it (ADR-0018 W1). */
  private readonly outcome = new TurnOutcome();
  private readonly permissions = new PermissionLedger<ClaudeAskHandle>(
    (handle, decision) => this.writeLine({ type: 'control_response', response: { subtype: 'success', request_id: handle.id, response: canUseToolAnswer(handle, decision) } }),
    () => ({ role: this.role, autoApprove: false, decide: readOnlyTaskPolicy(this.readOnlySite) }),
  );
  private readOnlySite: TaskStartOptions | null = null;
  /** The sealed launcher this process's shell goes through, when the opt-in is on (ADR-0036 N2). */
  private nativeShell: NativeShellLauncher | null = null;

  /** This turn's runs of reply text, each a text block named `<message id>:<block index>`. */
  private replyRuns = new ReplyRuns();
  /** The model answering the planner's current message, and the message's id, as its `message_start` named them. */
  private plannerModel: string | undefined;
  /** See {@link promptCacheSeenMs}. */
  private cacheLifeMs: number | undefined;
  /** The CLI's version, from its first `init`; the native-shell check reads it (ADR-0036 N2). */
  private installedVersion: string | null = null;
  /**
   * The id the turn runs as, as `init` names it. A `[1m]` variant is the
   * selected id, while a message names the API's canonical id without it.
   */
  private sessionModel: string | undefined;
  private streamingMessage: string | undefined;
  /** How long what that message wrote to the cache is kept, which its `message_start` alone says. */
  private streamingCacheWrites: ClaudeUsage['cache_creation'];
  /** Fast mode as `init` last said it: its calls have a price of their own. */
  private fastMode = false;
  /** The message the last `assistant` line was part of, and how many of its blocks the lines have carried. */
  private lineMessage: { id: string; blocks: number } | null = null;
  /**
   * What has been counted of the session's running cost: a resume starts from
   * it, and it is undefined without a kept count — the next result then only
   * sets the baseline, since the CLI restores spend from turns before it. It
   * grows by what each result is counted for, never by a total that includes
   * cost the runner marked unknown, so that spend can be counted when its basis
   * is reported; and it never lowers, since counted dollars are not un-spent.
   */
  private reportedCostUsd: number | undefined = 0;
  private reportedModelCostUsd = new Map<string, number>();
  /**
   * Builds every usage record: a subagent message arrives as one line per
   * content block, each repeating its usage, and a turn's result re-sums the
   * calls that streamed, so what is counted once is decided there.
   */
  private readonly usage = new UsageRecordBuilder(this.agentId);

  promptCacheSeenMs(): number | undefined { return this.cacheLifeMs; }

  /** Kept across turns: a backgrounded subagent reports after its turn has ended. */
  private readonly subagents = new SubagentTracker(this.outcome);
  /** The open subagents whose `Agent` call returned at launch: only a completion notice ends them. */
  private readonly backgroundSubagents = new Set<string>();
  /** Background tasks (shells, agents) the CLI reports as still running, as of its last `background_tasks_changed`. */
  private backgroundTaskCount = 0;
  /**
   * A task's turn whose `result` arrived while background work was still open.
   * The CLI reports that result when the model stops talking, then opens a turn
   * of its own when the work finishes; a turn ended at the first result would
   * lose everything done after it, the `task_complete` call included.
   */
  private resultHeld = false;
  private followOnTimer: ReturnType<typeof setTimeout> | null = null;
  /** The mode a task asked for, to hold the CLI to it once its `init` says what it started in. */
  private requestedMode: string | null = null;
  /** The session `--resume` asked for, until the CLI's `init` shows it was taken up. */
  private pendingResume: string | null = null;
  /** Whether this process was given the server, so its tools' requests are Ordewell's own. */
  private givenOrdewell = false;
  /** The `CLAUDE_CONFIG_DIR` a planner runs under, where the CLI saves its long tool results. */
  private configDir: string | null = null;
  /** Messages written into a running task turn, by the `uuid` their echo will carry, until it does (ADR-0023). */
  private readonly steers = new Map<string, string>();
  /** The last turn's `result` ended it, so a steer's echo now opens a turn the CLI started for that message. */
  private turnClosed = false;
  /** The model is working in a turn the CLI opened itself, after the last one closed: a background wake. */
  private runnerTurn = false;
  /**
   * The main thread's tool calls whose results are not all in. The CLI reads a
   * message written meanwhile with the last of them, as it would one written
   * while the model generated (checked on 2.1.335), so Ordewell holds one sent
   * while the model generates until a call starts.
   */
  private readonly mainToolCalls = new Set<string>();
  /** The model stopped at a held `result`: a message written now opens the CLI's next turn. */
  private heldIdle = false;
  /** What binds the task, asked for as the CLI compacts (ADR-0018 C3). */
  private afterCompaction: (() => string | null) | null = null;
  /** The compaction whose boundary is still to come was answered with it. */
  private remindedAtCompaction = false;
  private steerWindowListener: ((open: boolean) => void) | null = null;
  private steerWindowOpen = false;
  /** The task's commands as the CLI last listed them, and what its `init` said of them (#66). */
  private listedCommands: ClaudeCommand[] = [];
  private skillNames = new Set<string>();
  private terminalOnly = new Set<string>();
  /** Whether this process's `runner_loaded` went out: its first `init` sends it. */
  private loadedReported = false;
  /** The models `initialize` listed, which turn the ids the CLI reports back into the ones a plan holds. */
  private listedModels: ClaudeModel[] = [];
  /** The id the task's main thread last reported answering on. */
  private mainModel: string | undefined;
  /** What the plan should say the task runs: its spawn's model, then each switch followed. */
  private followedModel: string | undefined;
  /**
   * Model commands sent through the chat whose switch has not been seen yet,
   * oldest first, each with the turns still to end before its own has. Several
   * can be pending: a command's switch is first reported by the next turn's
   * `init`, which can be another `/model`'s.
   */
  private modelCommands: { args: string; turnsLeft: number }[] = [];
  /** Set for a task only: a planner's conversation is the user's, and its window is left to the CLI. */
  compactWindowTokens?: number;

  /**
   * Prepare the native shell before the process starts, or fail the start
   * rather than run it outside a sandbox. The launcher is a file this process
   * owns: `CLAUDE_CODE_SHELL_PREFIX` can only name a program, and Claude Code
   * hands it the whole command as one argument (ADR-0036 N2).
   */
  override async start(opts: AgentStartOptions): Promise<void> {
    this.compactWindowTokens = opts.kind === 'task' ? claudeCompactWindowOf(opts.model) : undefined;
    this.nativeShell = await this.ownNativeShell(opts);
    await super.start(opts);
  }

  protected spawnSpec(opts: AgentStartOptions, workspace: Record<string, string>): SpawnSpec {
    return this.handing((handed) => (opts.kind === 'task' ? this.taskSpawnSpec(opts, handed) : this.plannerSpawnSpec(opts, workspace, handed)));
  }

  private plannerSpawnSpec(opts: PlannerStartOptions, workspace: Record<string, string>, handed: LaunchFiles): SpawnSpec {
    const nativeShell = this.nativeShell;
    const allowedShell = nativeShell ? DISALLOWED_TOOLS.filter((tool) => !NATIVE_SHELL_TOOLS.has(tool)) : DISALLOWED_TOOLS;
    // Both names: 2.1.314 lists `Task`, and the flag takes it out of the session's tools (ADR-0056 M6).
    const disallowed = [...QUESTION_TOOLS, ...SELF_SCHEDULING_TOOLS, ...SURFACE_DENIED, ...allowedShell, ...(opts.noSubagents ? SUBAGENT_TOOLS : [])];
    const minimal = opts.runnerConfig === 'minimal';
    const nativeTools = [...SUBPLANNER_NATIVE_TOOLS, ...(nativeShell ? NATIVE_SHELL_TOOLS : []), ...(opts.noSubagents ? [] : ['Agent'])];
    const args = [
      ...PROTOCOL_ARGS,
      // The read-only guarantee, enforced at spawn rather than by prompt.
      '--permission-prompt-tool', 'stdio',
      '--permission-mode', PLANNER_PERMISSION_MODE,
      '--disallowedTools', disallowed.join(','),
      // In `-p` a repository's settings apply trusted or not: their hooks,
      // `env` and helper commands run before the first turn (ADR-0028).
      ...(minimal ? ['--setting-sources=', '--strict-mcp-config', '--tools', nativeTools.join(',')] : ['--setting-sources', 'user']),
      '--settings', handed.write(SETTINGS_FILE, nativeShell ? nativeShellSettings(nativeShell) : PLANNER_SETTINGS),
      // Appended to the CLI's own prompt, never in its place (ADR-0009 T5).
      '--append-system-prompt-file', handed.write(SYSTEM_PROMPT_FILE, opts.systemPrompt),
    ];
    if (opts.mcp) args.push(...this.ordewellServerArgs(handed, opts.mcp, 'planner', minimal ? undefined : this.plannerServers(opts, { ...process.env, ...workspace })));
    if (opts.model) args.push('--model', commandLineValue('model', opts.model));
    // `adaptive` is a thinking *type*, not an effort rung: `--effort adaptive`
    // is warned about and ignored, and adaptive is the default for every model
    // that offers it. Passing nothing is the same run without the warning on
    // stderr.
    if (opts.effort && opts.effort !== 'adaptive') args.push('--effort', commandLineValue('thinking effort', opts.effort));
    if (opts.resumeSessionId) {
      // One token: Claude Code's parser takes `--flag=value` (as `--setting-sources=` here), so the id can be no flag of its own.
      args.push(`--resume=${commandLineSessionId(opts.resumeSessionId)}`);
      this.countFrom(opts.resumeSessionId, opts.resumeCost);
      this.pendingResume = opts.resumeSessionId;
    }
    const env = { ...process.env, ...workspace };
    this.configDir = expandRunnerHome(claudeConfigDir(env), env);
    // N2.2: a sandboxed command can read its parent's environment on macOS, so
    // the credentials must not be in this process at all. The harness's own
    // login stays (N3). The launcher's two variables are here as well as in
    // `--settings` env: the settings block is the one that wins, and this
    // covers whatever reads them before settings are parsed.
    // Only a subplanner is started with a runner config. The user's own planner keeps their connectors: they may ask it to use one.
    const subplanner = opts.runnerConfig !== undefined;
    const memoryOff = subplanner && withoutConnectors(minimal) ? { ...NO_AUTO_MEMORY, ...NO_CONNECTORS } : NO_AUTO_MEMORY;
    return {
      command: 'claude',
      args,
      env: nativeShell ? { ...memoryOff, ...nativeShell.env } : memoryOff,
      ...(nativeShell ? { envDrop: isCredentialVariable } : {}),
      files: handed.paths,
    };
  }

  /**
   * The launch `build` describes, with the files it hands the CLI
   * ({@link LaunchFiles}) in one owner-only directory the process owns: it
   * goes when the process ends or its start fails, a start refused for its
   * command line included. Claimed once they are written, whatever `build`
   * did: a claim after a Stop frees at once, and the start then ends as
   * stopped rather than on a file it could not write.
   */
  private handing(build: (handed: LaunchFiles) => SpawnSpec): SpawnSpec {
    const dir = privateTempDir('claude');
    const paths: string[] = [];
    try {
      return build({
        write: (fileName, contents) => {
          const file = dir.write(fileName, contents);
          paths.push(file);
          return file;
        },
        name: (file) => { paths.push(file); },
        paths,
      });
    } finally {
      this.own('launch-files', () => dir.remove());
    }
  }

  sessionCost(): RunnerSessionCost | null {
    const sessionId = this.sessionId ?? this.pendingResume;
    if (!sessionId || this.reportedCostUsd === undefined) return null;
    return { sessionId, usd: this.reportedCostUsd, modelUsd: Object.fromEntries(this.reportedModelCostUsd) };
  }

  version(): string | null { return this.installedVersion; }

  /**
   * A cleared conversation's totals start again from zero, so what follows is
   * all new spend, even for a resume that had no count kept.
   */
  private restartCount(): void {
    this.reportedCostUsd = 0;
    this.usage.costNeverStated = false;
    this.reportedModelCostUsd = new Map();
  }

  /** A count kept for another session says nothing of this one's. */
  private countFrom(sessionId: string, counted: RunnerSessionCost | undefined): void {
    const known = counted?.sessionId === sessionId ? counted : undefined;
    this.reportedCostUsd = known?.usd;
    // Until a total says where to count from, none states what these calls cost.
    this.usage.costNeverStated = known === undefined;
    this.reportedModelCostUsd = new Map(Object.entries(known?.modelUsd ?? {}));
  }

  savedOutput(abs: string): boolean {
    return this.configDir !== null && this.sessionId !== null && inSavedOutput(abs, this.configDir, this.sessionId);
  }

  /**
   * A task's run: the manifest decides what its mode and effort mean
   * (ADR-0001). Read-only tasks withhold native writes and shell tools
   * (ADR-0046); other tasks keep the runner's native tools. The prompt is its
   * first turn, and the contract is where the CLI's own compaction cannot
   * summarise it away. `--permission-prompt-tool stdio` routes the questions the mode
   * leaves open to the control channel, where the adapter must answer them;
   * without it `-p` refuses them silently and nothing can ever surface one.
   */
  private taskSpawnSpec(opts: TaskStartOptions, handed: LaunchFiles): SpawnSpec {
    const readOnly = readOnlyTask(opts);
    const minimal = opts.runnerConfig === 'minimal';
    if (!readOnly) assertNoClaudeTaskCollision(opts.cwd);
    this.readOnlySite = readOnly ? opts : null;
    this.afterCompaction = opts.afterCompaction ?? null;
    this.requestedMode = readOnly ? PLANNER_PERMISSION_MODE : opts.flags.permissionMode;
    this.followedModel = opts.model;
    const args = [
      ...TASK_PROTOCOL_ARGS,
      '--permission-prompt-tool', 'stdio',
      '--permission-mode', this.requestedMode,
      '--disallowedTools', [...QUESTION_TOOLS, ...SELF_SCHEDULING_TOOLS, ...SURFACE_DENIED, ...(readOnly ? DISALLOWED_TOOLS : [])].join(','),
      ...settingSources(readOnly, minimal, handed, opts.attachments),
      ...(minimal && readOnly ? MINIMAL_READ_ONLY_ARGS : []),
      ...(opts.flags.effort ? claudeThinkingArgs(opts.flags.effort) : []),
    ];
    if (opts.model) args.push('--model', commandLineValue('model', opts.model));
    if (opts.resumeSessionId) {
      // One token: Claude Code's parser takes `--flag=value` (as `--setting-sources=` here), so the id can be no flag of its own.
      args.push(`--resume=${commandLineSessionId(opts.resumeSessionId)}`);
      this.countFrom(opts.resumeSessionId, opts.resumeCost);
      this.pendingResume = opts.resumeSessionId;
    }
    if (opts.mcp) {
      args.push(
        '--append-system-prompt-file', handed.write(SYSTEM_PROMPT_FILE, taskCompletionContract(opts)),
        ...this.ordewellServerArgs(handed, opts.mcp, readOnly ? 'readOnlyTask' : 'task'),
      );
    }
    return { command: 'claude', args, env: taskEnv(this.compactWindowTokens, minimal), envDrop: isCompactWindowVariable, files: handed.paths };
  }

  /**
   * What user-only settings stop the CLI loading that is not the
   * repository's to choose (ADR-0028): the user's own local-scope servers,
   * from the account in the environment the planner runs with, and the
   * project servers approved for it.
   */
  private plannerServers(opts: PlannerStartOptions, env: RunnerEnv): Record<string, unknown> {
    return {
      ...claudeLocalServers(env, opts.cwd),
      ...Object.fromEntries((opts.projectServers ?? []).map((server) => [server.name, server.definition])),
    };
  }

  /** The file holding the token lives exactly as long as the process that reads it. */
  private ordewellServerArgs(handed: LaunchFiles, mcp: McpClientConfig, role: OrdewellToolRole, servers?: Record<string, unknown>): string[] {
    const { args, config } = CLAUDE_ORDEWELL.launch(mcp, role, servers);
    this.own('mcp-config', () => config.remove());
    handed.name(config.path);
    this.givenOrdewell = true;
    return args;
  }

  protected override async handshake(): Promise<void> {
    // Before the first turn, `initialize` is the one place the CLI lists its
    // commands with their descriptions and argument hints (checked on
    // 2.1.299); `init` names them only.
    // The same call registers the one hook a task is answered at: what binds
    // it goes into the first request after a compaction, whoever asked for it
    // (checked on 2.1.358, with `disableAllHooks` set too).
    const hooks = this.afterCompaction ? { hooks: { SessionStart: [{ matcher: 'compact', hookCallbackIds: [COMPACT_HOOK_ID] }] } } : {};
    const initialized = (await this.control({ subtype: 'initialize', ...hooks }, INITIALIZE_TIMEOUT_MS))?.response;
    this.listedCommands = initialized?.commands ?? [];
    this.listedModels = initialized?.models ?? [];
  }

  /**
   * What `-p` can run. The CLI lists commands only its TUI runs (`init`'s
   * `terminal_slash_commands`) and internal ones named `__…` all the same.
   */
  commands(): RunnerCommand[] {
    return this.listedCommands.flatMap((c): RunnerCommand[] => {
      if (!c.name || c.name.startsWith('__') || this.terminalOnly.has(c.name)) return [];
      const aliases = c.aliases?.filter(Boolean) ?? [];
      const skill = this.skillNames.has(c.name) || aliases.some((a) => this.skillNames.has(a));
      return [{
        name: c.name,
        description: c.description ?? '',
        ...(c.argumentHint ? { argumentHint: c.argumentHint } : {}),
        kind: c.builtin ? 'builtin' : skill ? 'skill' : 'command',
        ...(aliases.length > 0 ? { aliases } : {}),
      }];
    });
  }

  /**
   * Asks the CLI itself, which reports `pending` until its connection attempt
   * settles. A process that exited ends the wait at once: its report is gone
   * with it, and no answer would ever come.
   */
  async mcpAttached(): Promise<AttachState> {
    if (!this.givenOrdewell || this.isDisposed) return 'failed';
    return awaitAttach(async (left) => {
      if (this.exited) return 'failed';
      const answer = await this.control({ subtype: 'mcp_status' }, left);
      if (this.exited) return 'failed';
      if (!answer) return 'pending';
      const server = answer.response?.mcpServers?.find((s) => s.name === ORDEWELL_MCP_SERVER_NAME);
      return server ? CLAUDE_ORDEWELL.attachState(server.status) : 'pending';
    }, MCP_ATTACH_TIMEOUT_MS, MCP_STATUS_POLL_MS, this.processEnded);
  }

  /**
   * Claude Code's soft interrupt: the turn stops, the process and its session
   * stay. The CLI acknowledges on the control channel, then closes the turn
   * with an `error_during_execution` result, which {@link handleLine} reports
   * as an interrupted `turn_end`.
   */
  async interrupt(timeoutMs: number): Promise<boolean> {
    // Between turns there is nothing to stop, and remembering the request
    // would call the next turn the runner opens by itself interrupted.
    if (!this.process || (this.turnClosed && !this.runnerTurn)) return false;
    // A held turn's model is idle and only background work runs: the CLI has
    // no turn to end, so the turn ends here and that work is left alone.
    if (this.resultHeld) {
      this.resultHeld = false;
      this.clearFollowOnTimer();
      this.closeTurn(this.outcome.settle('interrupted'), (event) => this.announce(event));
      return true;
    }
    this.outcome.request();
    const answer = await this.control({ subtype: 'interrupt' }, timeoutMs);
    if (answer && answer.subtype !== 'success') this.outcome.refused();
    return answer?.subtype === 'success';
  }

  /**
   * On stdin's end the CLI exits by itself once its turn has closed, and only
   * an exit of its own saves the session's running totals for a `--resume` to
   * restore (checked on 2.1.303: about a second later, code 0, or 1 after an
   * interrupted turn).
   */
  endInput(): void {
    this.process?.stdin?.end();
  }

  /**
   * A `user` line written mid-turn is Claude Code's own queue (ADR-0023): the
   * CLI attaches it to the next tool result, or runs it as a turn of its own
   * after `result` — an interrupted one included — so it never lets go of one,
   * and nothing is ever reported dropped. Refused while an interrupt is in
   * flight, and before a `--resume` is taken up: a refused resume closes stdin
   * with the message unread.
   */
  async steer(id: string, text: string, files?: readonly TurnFile[]): Promise<boolean> {
    if (this.role !== 'task' || !this.process || this.outcome.requested || this.pendingResume) return false;
    const uuid = randomUUID();
    this.steers.set(uuid, id);
    // It runs once the turn it was sent into ends, if the CLI runs it as a command at all.
    this.noteModelCommand(text, 2);
    this.writeLine({ type: 'user', uuid, message: { role: 'user', content: claudeContent(text, files) } });
    return true;
  }

  /**
   * The CLI reads a message written mid-turn once a main-thread tool call's
   * results are all in, or as a turn of its own after `result`, and never at a
   * subagent's tool call (ADR-0023, D2; checked on 2.1.335). The window is open
   * from such a call until its results, and while a held `result` waits on
   * background work.
   */
  onSteerWindow(listener: (open: boolean) => void): void {
    this.steerWindowListener = listener;
  }

  /** Said in the line that changed it: a fast tool's result follows its call by tens of milliseconds. */
  private updateSteerWindow(): void {
    const open = this.mainToolCalls.size > 0 || this.heldIdle;
    if (open === this.steerWindowOpen) return;
    this.steerWindowOpen = open;
    this.steerWindowListener?.(open);
  }

  /**
   * Launch the process as an account query rather than a planner or a task,
   * from `cwd`, and ask it who is signed in (`initialize`). Then
   * {@link queryUsage} asks what the plan's limits stand at. Both go on the
   * control channel and no user message is ever written, so no model is
   * called and no turn opens. The caller ends input and disposes.
   */
  async openAccountQuery(cwd: string, timeoutMs: number): Promise<ClaudeControlAnswer> {
    await this.launch(cwd, () => this.handing((handed) => ({ command: 'claude', args: accountQueryArgs(handed), files: handed.paths })), async () => {});
    return this.controlAnswer(await this.control({ subtype: 'initialize' }, timeoutMs));
  }

  /** The plan's limits, on a process {@link openAccountQuery} opened. */
  async queryUsage(timeoutMs: number): Promise<ClaudeControlAnswer> {
    return this.controlAnswer(await this.control({ subtype: 'get_usage', skip_behaviors: true }, timeoutMs));
  }

  private controlAnswer(response: ControlResponse | null): ClaudeControlAnswer {
    if (response?.subtype === 'success') return { kind: 'answered', response: response.response };
    if (response) return { kind: 'refused', error: response.error ?? '' };
    const lastWords = this.exited ? this.runner.withStderrTail('').trim() : '';
    return { kind: 'silent', ...(lastWords ? { lastWords } : {}) };
  }

  /** Send a control request and wait for its answer; null when none came in time or the process ended. */
  private control(request: { subtype: string; [field: string]: unknown }, timeoutMs: number): Promise<ControlResponse | null> {
    if (!this.process) return Promise.resolve(null);
    this.controlCount += 1;
    const requestId = `ordewell-${request.subtype}-${this.controlCount}`;
    const answered = new Promise<ControlResponse | null>((resolve) => { this.pendingControl.set(requestId, resolve); });
    this.writeLine({ type: 'control_request', request_id: requestId, request });
    return settleWithin(answered, { timeoutMs, ended: this.processEnded, onTimeout: () => null, onEnded: () => null })
      .finally(() => { this.pendingControl.delete(requestId); });
  }

  /**
   * A `--resume` the CLI cannot find is answered at once with an error result
   * and no `init`, after which it waits on stdin for input it never reads — a
   * turn sent to it would hang. Closing stdin lets it exit. The id it echoes is
   * not recorded: no session was taken up, and a continue must not offer it again.
   */
  private refuseResume(msg: ClaudeLine, emit: (event: AgentEvent) => void): void {
    const requested = this.pendingResume;
    this.pendingResume = null;
    emit({ type: 'error', message: msg.errors?.join('\n').trim() || msg.result?.trim() || `Claude Code could not resume session ${requested}.` });
    this.process?.stdin?.end();
  }

  answerPermission(id: string, decision: ApprovalDecision): boolean {
    return this.process ? this.permissions.answer(id, decision) : false;
  }

  /**
   * The CLI reads a slash command at the start of a user message, its own
   * and the user's alike, and runs it as that turn (checked on 2.1.299:
   * `/compact` compacts, a project skill runs). There is no control request
   * for it.
   */
  invokeCommand(name: string, args: string, onEvent: (event: AgentEvent) => void, signal?: AbortSignal): Promise<void> {
    return this.send(args ? `/${name} ${args}` : `/${name}`, onEvent, signal);
  }

  override dispose(): void {
    this.clearFollowOnTimer();
    super.dispose();
  }

  private clearFollowOnTimer(): void {
    if (this.followOnTimer) clearTimeout(this.followOnTimer);
    this.followOnTimer = null;
  }

  protected turnPayload(message: string, files?: readonly TurnFile[]): string {
    this.openTurnState();
    this.noteModelCommand(message, 1);
    return `${JSON.stringify({
      type: 'user',
      message: { role: 'user', content: claudeContent(message, files) },
    })}\n`;
  }

  /**
   * The CLI runs a message that starts with a slash command as that command,
   * whether the surface sent it as one or as plain text, so the message
   * itself says a model switch was asked for: every way into the chat counts.
   */
  private noteModelCommand(text: string, turnsLeft: number): void {
    const [, name, args = ''] = /^\/(\S+)\s*([\s\S]*)$/.exec(text) ?? [];
    if (this.role !== 'task' || !name || (findRunnerCommand(this.commands(), name)?.name ?? name) !== MODEL_COMMAND) return;
    this.modelCommands.push({ args: args.trim(), turnsLeft });
  }

  private openTurnState(): void {
    this.replyRuns = new ReplyRuns();
    this.outcome.open();
    this.resultHeld = false;
    this.turnClosed = false;
    this.runnerTurn = false;
    this.clearFollowOnTimer();
    this.mainToolCalls.clear();
    this.heldIdle = false;
    this.updateSteerWindow();
    // A turn names its own model on its first call; a command turn makes none,
    // and reading the last turn's id here would report its window against the
    // model the session has since switched to.
    this.plannerModel = undefined;
  }

  /**
   * The echo of a steered message: the model has it. After a closed turn it
   * opens the CLI's own turn for the message, which then runs like one Ordewell
   * sent. The first prompt is echoed too, and is no steer.
   */
  private steerDelivered(uuid: string | undefined, emit: (event: AgentEvent) => void): void {
    const id = uuid ? this.steers.get(uuid) : undefined;
    if (!uuid || id === undefined) return;
    this.steers.delete(uuid);
    if (this.turnClosed) this.openTurnState();
    else this.clearFollowOnTimer();
    emit({ type: 'message_delivered', id });
  }

  /**
   * The hook runs before the boundary line, so the boundary is what says the
   * runner was reminded. A subagent's compaction is not the task's. Text over
   * the CLI's cap would reach the model as a preview and a file's name, so it
   * is left to go as a message, whole.
   */
  private answerCompactHook(requestId: string, bySubagent: boolean): void {
    const full = bySubagent ? null : this.afterCompaction?.() ?? null;
    const text = full !== null && full.length <= HOOK_CONTEXT_MAX_CHARS ? full : null;
    if (!bySubagent) this.remindedAtCompaction = text !== null;
    this.writeLine({
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response: text === null ? {} : { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } } },
    });
  }

  /** Answers, in the tick it arrived, a control request Ordewell does not serve, and puts a notice in the task log. */
  private answerUnservedRequest(msg: ClaudeLine, emit: (event: AgentEvent) => void): void {
    const subtype = msg.request?.subtype ?? 'unknown';
    const answer = unservedControlAnswer(msg.request);
    if (msg.request_id) {
      this.writeLine({
        type: 'control_response',
        response: { request_id: msg.request_id, ...('error' in answer ? { subtype: 'error', error: answer.error } : { subtype: 'success', response: answer.success }) },
      });
    }
    emit({
      type: 'command_output',
      text: `Claude Code sent a "${subtype}" control request, which Ordewell does not handle. ${msg.request_id ? ('error' in answer ? 'Answered with an error' : 'Answered with a reply that decides nothing') : 'It carried no request id, so nothing could answer it'}; no permission was granted.`,
    });
  }

  protected handleLine(line: string, emit: (event: AgentEvent) => void): void {
    const msg = StdioAgentAdapter.parse<ClaudeLine>(line);
    if (!msg) return;

    if (this.pendingResume) {
      if (msg.type === 'result' && msg.is_error) {
        this.refuseResume(msg, emit);
        return;
      }
      if (msg.type === 'system' && msg.subtype === 'init') this.pendingResume = null;
    }
    if (msg.session_id) this.sessionId = msg.session_id;

    // Subagent traffic, replayed on the same stream with the spawning tool call
    // named. It is not the planner talking: forwarded as the planner's own, a
    // subagent's running commentary lands in the reply, and the user reads an
    // answer addressed to a prompt they never sent. So its steps are tagged
    // with the subagent and its text is never reply text.
    const subagentId = msg.parent_tool_use_id ?? undefined;

    switch (msg.type) {
      // The control channel: Claude asks whether a tool may run when its mode
      // cannot decide alone. The request is left open — a task's for someone
      // to answer (ADR-0018, A1), a planner's for its envelope (ADR-0026) —
      // and must be answered, because an unacknowledged request stalls the turn.
      case 'control_request': {
        if (msg.request?.subtype === 'hook_callback' && msg.request.callback_id === COMPACT_HOOK_ID && msg.request_id) {
          this.answerCompactHook(msg.request_id, typeof msg.request.input?.agent_id === 'string');
          return;
        }
        if (msg.request?.subtype !== 'can_use_tool') {
          this.answerUnservedRequest(msg, emit);
          return;
        }
        const input = msg.request.input ?? {};
        const id = msg.request_id ?? '';
        const name = msg.request.tool_name ?? 'unknown';
        // A planner's grants are the session policy's, never Claude's own.
        const suggestions = this.role === 'task' ? msg.request.permission_suggestions ?? [] : [];
        // A task's `--allowedTools` should have settled an Ordewell tool already; a planner's arrives through its ask rule.
        this.permissions.raise({
          id,
          name,
          detail: JSON.stringify(input),
          input,
          suggestions,
          ...(msg.request.tool_use_id ? { toolUseId: msg.request.tool_use_id } : {}),
          // A subagent's request comes before the line announcing its call, so only this tells it apart then.
          ...(msg.request.agent_id ? { bySubagent: true } : {}),
          ...(this.role === 'planner' || this.readOnlySite ? { ask: plannerAsk(name, input, msg.request.mcp_server?.name, this.nativeShell !== null) } : {}),
          ordewell: this.givenOrdewell && CLAUDE_ORDEWELL.isOrdewellAsk(name),
        }, { id, input, suggestions }, emit);
        return;
      }

      // Claude gave up on a request it asked — an interrupt cancels the call.
      case 'control_cancel_request':
        this.permissions.withdraw(msg.request_id, emit);
        return;

      case 'control_response': {
        const account = msg.response?.response?.account;
        if (account) this.reportBilling(account.apiKeySource, account.subscriptionType, emit);
        const requestId = msg.response?.request_id;
        if (requestId) this.pendingControl.get(requestId)?.(msg.response ?? null);
        return;
      }

      case 'assistant':
        if (!subagentId) {
          this.clearFollowOnTimer();
          this.goesOn(emit);
        }
        if (subagentId) {
          this.handleSubagentMessage(msg, subagentId, emit);
          return;
        }
        for (const block of blocksOf(msg)) {
          // A turn is several whole messages — narration between tool rounds,
          // then the final answer — and each text block in them is a run of its own.
          const runId = this.blockId(msg.message?.id);
          if (block.type === 'text' && block.text) this.replyRuns.complete(runId, block.text, emit);
          else if (block.type === 'thinking' && block.thinking) emit({ type: 'thinking', text: block.thinking });
          else if (block.type === 'tool_use' && block.name) {
            const id = block.id ?? block.name;
            emit({ type: 'tool_call', id, name: block.name, args: block.input ?? {} });
            if (SUBAGENT_TOOLS.has(block.name) && block.id) {
              const input = block.input ?? {};
              this.subagents.start({ id: block.id, brief: subagentBrief(input), model: typeof input.model === 'string' ? input.model : undefined }, emit);
            }
            this.mainToolCalls.add(id);
          }
        }
        this.updateSteerWindow();
        return;

      case 'user':
        if (msg.isReplay) {
          this.steerDelivered(msg.uuid, emit);
          const printed = localCommandOutput(msg.message?.content);
          if (printed) emit({ type: 'command_output', text: printed });
          return;
        }
        // The transport echoes tool results back as a synthetic user message.
        for (const block of blocksOf(msg)) {
          if (block.type !== 'tool_result') continue;
          const id = block.tool_use_id ?? '';
          const output = flattenContent(block.content);
          const diff = block.is_error === true ? '' : editDiff(msg.tool_use_result);
          const subagent = !subagentId && this.subagents.isOpen(id);
          if (!subagentId && output.includes(ASYNC_LAUNCH_MARKER)) {
            emit({ type: 'background_agent', id });
            if (subagent) this.backgroundSubagents.add(id);
          } else if (subagent) {
            this.finishForegroundSubagent(id, msg.tool_use_result, output, block.is_error === true, emit);
          }
          emit({ type: 'tool_result', id, name: '', output: diff || output, success: block.is_error !== true, subagentId });
          if (!subagentId) this.mainToolCalls.delete(id);
        }
        this.updateSteerWindow();
        return;

      // `/clear` (and `/reset`, `/new`) emit this top-level line before their
      // own result, and a task's chat can send them. The CLI's totals restart.
      case 'conversation_reset': {
        // A main-session reset; a subagent's own stream never restarts the
        // task's count. `/clear` also discards the context, so the meter must
        // not keep the size of the conversation it replaced.
        if (subagentId) return;
        emit({ type: 'context_cleared' });
        this.restartCount();
        const resetModel = this.sessionModel ?? (this.plannerModel !== '<synthetic>' ? this.plannerModel : undefined);
        emit({ type: 'usage', record: this.usage.compacted({ model: resetModel }) });
        return;
      }

      case 'system':
        // A subagent's own init and compaction are replayed on the same stream
        // with its spawning call. Neither names the main model or measures its
        // context, so neither may move the task's meter or model.
        if (subagentId && (msg.subtype === 'init' || msg.subtype === 'compact_boundary')) return;
        if (msg.subtype === 'init') {
          this.fastMode = msg.fast_mode_state === 'on';
          this.clearFollowOnTimer();
          if (msg.claude_code_version) this.installedVersion = msg.claude_code_version;
          if (this.refuseOtherMode(msg, emit)) return;
          if (msg.model && msg.model !== '<synthetic>') this.sessionModel = msg.model;
          this.readLoaded(msg, emit);
          this.followModel(msg.model, emit);
          this.reportBilling(msg.apiKeySource, undefined, emit);
        }
        if (msg.subtype === 'commands_changed' && Array.isArray(msg.commands)) this.listedCommands = msg.commands;
        if (msg.subtype === 'compact_boundary') {
          const meta = msg.compact_metadata;
          emit({
            type: 'compaction',
            trigger: meta?.trigger === 'manual' ? 'manual' : 'auto',
            ...(typeof meta?.pre_tokens === 'number' ? { preTokens: meta.pre_tokens } : {}),
            ...(typeof meta?.post_tokens === 'number' ? { postTokens: meta.post_tokens } : {}),
            ...(this.remindedAtCompaction ? { reminded: true } : {}),
          });
          this.remindedAtCompaction = false;
          const model = this.sessionModel ?? (this.plannerModel !== '<synthetic>' ? this.plannerModel : undefined);
          emit({ type: 'usage', record: this.usage.compacted({ model, ...(typeof meta?.post_tokens === 'number' ? { contextTokens: meta.post_tokens } : {}) }) });
        }
        if (msg.subtype === 'background_tasks_changed' && Array.isArray(msg.tasks)) {
          this.backgroundTaskCount = msg.tasks.length;
          if (this.resultHeld && this.backgroundTaskCount === 0) this.awaitFollowOnTurn(emit);
        }
        // A backgrounded subagent's only completion signal: its `Agent` call
        // returned at launch, long before the work ended.
        if (msg.subtype === 'task_notification' && msg.tool_use_id && this.backgroundSubagents.delete(msg.tool_use_id)) {
          this.subagents.finish(msg.tool_use_id, { status: notificationOutcome(msg.status) }, msg.summary ?? '', emit);
        }
        return;

      case 'result':
        // `result` closes every turn — success or failure. A subagent's own
        // result is not the task's turn, and its spend is the session's, already
        // counted by the main result.
        if (subagentId) return;
        // The final assistant text (which carries the plan JSON) already arrived as assistant
        // blocks, so this only settles the turn.
        this.reportSessionCost(msg, emit);
        for (const command of this.modelCommands) command.turnsLeft = Math.max(0, command.turnsLeft - 1);
        {
          // The CLI reports the interrupt it was asked for as a failed result,
          // with nothing that tells it from a failure of the turn's own.
          const failed = msg.is_error || (msg.subtype !== undefined && msg.subtype !== 'success');
          const ending = failed && !this.outcome.requested
            ? this.outcome.settle('completed', { message: msg.result?.trim() || msg.errors?.join('\n').trim() || `Claude Code ended the turn: ${msg.subtype ?? 'error'}` })
            : this.outcome.settle(failed ? 'interrupted' : 'completed');
          if (ending.type === 'turn_end' && !ending.interrupted && this.role === 'task' && this.backgroundTaskCount > 0) {
            this.resultHeld = true;
            this.heldIdle = true;
            emit({ type: 'background_wait', waiting: true });
            this.mainToolCalls.clear();
            this.updateSteerWindow();
          } else {
            this.resultHeld = false;
            this.closeTurn(ending, emit);
          }
        }
        return;

      case 'stream_event':
        // Only the planner's own messages stream; a subagent's arrive whole.
        if (msg.event && !subagentId) {
          this.goesOn(emit);
          // A model call starts only once every result of the last round is in.
          if (msg.event.type === 'message_start') this.mainToolCalls.clear();
          this.updateSteerWindow();
          this.handleStreamEvent(msg.event, emit);
        }
        return;

      default:
        return;
    }
  }

  /**
   * A task's main thread reported the model it answers on. A change is the
   * user's own switch when a model command went out before it: Ordewell never
   * passes `--fallback-model`, so nothing else should move it. A change with
   * no command before it is reported as drift, and the plan does not follow
   * it. A command whose turn ended with the model unchanged switched nothing,
   * and is let go.
   *
   * Effort is never reported (recorded on 2.1.302, `task-effort-command`):
   * `init` names the model alone, its `per_turn_effort_active` says effort is
   * on, not which; `/effort low` only prints that it set it; and `/model`
   * takes no effort (`/model haiku high` is "not found"). So a switch carries
   * no effort and the plan's stays as planned.
   */
  private followModel(reported: string | undefined, emit: (event: AgentEvent) => void): void {
    if (this.role !== 'task' || !reported || reported === '<synthetic>') return;
    const previous = this.mainModel;
    this.mainModel = reported;
    if (previous === undefined || previous === reported) {
      this.modelCommands = this.modelCommands.filter((c) => c.turnsLeft > 0);
      return;
    }
    // The command that asked for this model, else the oldest: an id the CLI
    // takes but `initialize` does not list cannot be matched.
    const matched = this.modelCommands.findIndex((c) => this.runsAs(c.args, reported));
    const command = this.modelCommands[Math.max(matched, 0)];
    this.modelCommands = this.modelCommands.slice(Math.max(matched, 0) + 1);
    const from = this.listedModel(previous, this.followedModel);
    if (!command) {
      emit({ type: 'model_drifted', from, to: this.listedModel(reported, undefined) });
      return;
    }
    const to = this.listedModel(reported, command.args);
    this.followedModel = to.model;
    emit({ type: 'model_switched', from, to });
  }

  /** Whether the model value `asked` runs as the id `resolved`, by what `initialize` lists. */
  private runsAs(asked: string, resolved: string): boolean {
    return asked === resolved || this.listedModels.some((m) => m.value === asked && m.resolvedModel === resolved);
  }

  /**
   * The value `initialize` lists for the id a model runs as. Several can share
   * one (`sonnet`, `default`); the one asked for wins, and `default` only as a
   * last resort, since it names whatever the CLI's default becomes.
   */
  private listedModel(resolved: string, asked: string | undefined): RunnerModelRef {
    const listed = this.listedModels.filter((m) => m.value && (m.resolvedModel === resolved || m.value === resolved));
    const pick = listed.find((m) => m.value === asked && asked !== 'default') ?? listed.find((m) => m.value !== 'default') ?? listed[0];
    if (!pick?.value) return { model: resolved };
    return { model: pick.value, ...(pick.displayName ? { label: pick.displayName } : {}) };
  }

  /**
   * `--permission-mode auto` on a model or account without auto mode is not
   * refused: the CLI says nothing and starts in `default`, then asks about every
   * write — a request nobody is there to answer. The plan, not the CLI, decides
   * the mode (ADR-0001), so a different one fails the turn rather than running,
   * naming both modes so the user can be offered the one it did start in.
   */
  private refuseOtherMode(msg: ClaudeLine, emit: (event: AgentEvent) => void): boolean {
    const asked = this.requestedMode;
    if (this.role !== 'task' || !asked || !msg.permissionMode || msg.permissionMode === asked) return false;
    const refused = { asked, started: msg.permissionMode };
    emit({ type: 'error', message: modeRefusedMessage(CLAUDE_CODE_MANIFEST.displayName, CLAUDE_CODE_MANIFEST.modes ?? [], refused), modeRefused: refused });
    this.dispose();
    return true;
  }

  /**
   * `init` comes with every turn (2.1.299); the first says what the process
   * loaded. A task's own Ordewell server is Ordewell's, not the user's setup.
   */
  private readLoaded(msg: ClaudeLine, emit: (event: AgentEvent) => void): void {
    if (this.role !== 'task') return;
    this.skillNames = new Set(msg.skills ?? []);
    this.terminalOnly = new Set(msg.terminal_slash_commands ?? []);
    if (this.listedCommands.length === 0) this.listedCommands = (msg.slash_commands ?? []).map((name) => ({ name }));
    if (this.loadedReported) return;
    this.loadedReported = true;
    const mcpServers = (msg.mcp_servers ?? []).flatMap((server): RunnerMcpServer[] => (server.name && server.name !== ORDEWELL_MCP_SERVER_NAME
      ? [{ name: server.name, ...(server.status ? { status: server.status } : {}) }]
      : []));
    emit({ type: 'runner_loaded', commands: this.commands(), mcpServers });
  }

  private awaitFollowOnTurn(emit: (event: AgentEvent) => void): void {
    this.clearFollowOnTimer();
    this.followOnTimer = setTimeout(() => {
      this.followOnTimer = null;
      this.resultHeld = false;
      this.closeTurn(this.outcome.settle('completed'), emit);
    }, FOLLOW_ON_TURN_GRACE_MS);
    this.followOnTimer.unref?.();
  }

  /** The model speaks: a wait for background work is over. */
  private goesOn(emit: (event: AgentEvent) => void): void {
    this.runnerTurn = this.turnClosed;
    if (this.heldIdle) emit({ type: 'background_wait', waiting: false });
    this.heldIdle = false;
  }

  /** A subagent left running in the background outlives the turn, and a request it raised still waits on its answer. */
  private closeTurn(end: AgentEvent, emit: (event: AgentEvent) => void): void {
    this.turnClosed = true;
    this.runnerTurn = false;
    this.mainToolCalls.clear();
    this.heldIdle = false;
    this.updateSteerWindow();
    if (this.backgroundTaskCount === 0) this.permissions.endTurn(emit);
    emit(end);
  }

  /**
   * A subagent's messages do not stream, so each line's usage is the snapshot
   * taken before generation: the prompt is real, the output a placeholder.
   * Only the prompt side is reported — an absent output count reads as "not
   * reported", a placeholder would read as a measurement.
   */
  private handleSubagentMessage(msg: ClaudeLine, subagentId: string, emit: (event: AgentEvent) => void): void {
    const messageId = msg.message?.id;
    const usage = msg.message?.usage;
    const record = messageId ? this.usage.call(usage && callUsage({ ...usage, output_tokens: undefined }, msg.message?.model, subagentId), messageId) : null;
    if (record) emit({ type: 'usage', record });
    for (const block of blocksOf(msg)) {
      if (block.type === 'thinking' && block.thinking) emit({ type: 'thinking', text: block.thinking, subagentId });
      else if (block.type === 'tool_use' && block.name) {
        emit({ type: 'tool_call', id: block.id ?? block.name, name: block.name, args: block.input ?? {}, subagentId });
      }
    }
  }

  /**
   * The `Agent` call returned, so the subagent is done. Its last call — the
   * report — never appears as a line of its own; the result carries its
   * complete usage instead.
   */
  private finishForegroundSubagent(id: string, result: unknown, output: string, failed: boolean, emit: (event: AgentEvent) => void): void {
    const finalCall = subagentFinalCall(result);
    const record = this.usage.call(finalCall ? callUsage(finalCall.usage, finalCall.model, id) : undefined, `result:${id}`);
    if (record) emit({ type: 'usage', record });
    this.subagents.finish(id, { success: !failed }, output, emit);
  }

  /**
   * The id of the next block an `assistant` line carries, `<message>:<index>`.
   * The CLI sends a message as one line per content block, in order, so a
   * block's place among its message's lines is the `index` its stream events
   * carry (checked against every recorded transcript).
   */
  private blockId(messageId = ''): string {
    if (this.lineMessage?.id !== messageId) this.lineMessage = { id: messageId, blocks: 0 };
    return `${messageId}:${this.lineMessage.blocks++}`;
  }

  /**
   * Partial output of the planner's own message. The complete `assistant` line
   * for each block follows its deltas and is authoritative for that block (see
   * {@link AgentEvent}), so nothing here has to reconcile with it.
   */
  private handleStreamEvent(event: ClaudeStreamEvent, emit: (event: AgentEvent) => void): void {
    // Token counts come from `message_delta` alone. The `assistant` lines carry
    // a usage snapshot taken at `message_start`, before any output — its
    // `output_tokens` is a placeholder — and the result's `usage` re-sums these
    // same calls, so either would count them twice.
    if (event.type === 'message_start') {
      this.plannerModel = this.modelId(event.message?.model);
      this.streamingMessage = event.message?.id;
      this.cacheLifeMs = cacheLifeOf(event.message?.usage) ?? this.cacheLifeMs;
      this.streamingCacheWrites = event.message?.usage?.cache_creation;
      this.followModel(this.plannerModel, emit);
    } else if (event.type === 'message_delta' && event.usage) {
      const record = this.usage.call(callUsage({ cache_creation: this.streamingCacheWrites, ...event.usage }, this.plannerModel, undefined, this.fastMode), this.streamingMessage);
      if (record) emit({ type: 'usage', record });
    } else if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' && event.delta.text) {
      this.replyRuns.delta(`${this.streamingMessage ?? ''}:${event.index ?? 0}`, event.delta.text, emit);
    } else if (event.type === 'content_block_delta' && event.delta?.type === 'thinking_delta' && event.delta.thinking) {
      emit({ type: 'thinking_delta', text: event.delta.thinking });
    }
  }

  /**
   * The id a reported model runs as. `init` names the selected value — a
   * `[1m]` variant included — while a message names the API's canonical id
   * without it. Keeping the variant is what lets the meter find the window
   * `modelUsage` keys it by, and keeps that window off the base model.
   */
  private modelId(reported: string | undefined): string | undefined {
    if (!reported) return undefined;
    if (!sameModel(this.sessionModel, reported)) return reported;
    // Both name the same model: keep whichever carries the variant suffix, so
    // the modelUsage key and the window are the exact id that ran.
    return this.sessionModel?.includes('[') ? this.sessionModel : reported;
  }

  private reportBilling(apiKeySource: string | undefined, plan: string | undefined, emit: (event: AgentEvent) => void): void {
    const type = apiKeySource ? (apiKeySource === 'none' ? 'subscription' : 'api-key') : plan ? 'subscription' : undefined;
    if (!type) return;
    emit({ type: 'usage', record: this.usage.billing({ type, ...(plan ? { plan } : {}) }) });
  }

  /**
   * A turn's `result` states its own token sum. Every call that streamed its
   * `message_delta` usage has already reported, so only the remainder is added:
   * all of it when nothing streamed (a recording without partial messages), or
   * a lost call's share. It is a sum across calls, marked `aggregate` so it
   * never moves the meter — only a call says what the context was left at.
   */
  private reportUnstreamedUsage(msg: ClaudeLine, emit: (event: AgentEvent) => void): void {
    const models = Object.keys(msg.modelUsage ?? {});
    const model = this.plannerModel ?? this.mainModel ?? (models.length === 1 ? models[0] : undefined);
    const record = this.usage.turnTotal(msg.usage && callUsage(msg.usage, model));
    if (record) emit({ type: 'usage', record });
  }

  /**
   * What only the result line knows: the cost, which covers every call the
   * session made — subagents included, since none of their lines carries one —
   * and the planner model's window. `total_cost_usd` is a running total, so a
   * turn reports its growth. After a resume it grows from what was counted of
   * the session before; with no count kept, the first turn only sets the
   * baseline: its total includes turns counted before, and a turn's own share
   * cannot be told apart from them.
   *
   * The running total never lowers: money already reported and counted is not
   * un-spent because a later or resumed process remembers less of it, and
   * counting its return would count the same dollars twice. A zero is not a
   * measurement at all — a crash can end with one — and only `/clear` restarts
   * the count, through {@link restartCount}. Per-model baselines never lower
   * either, for the same reason.
   *
   * A report without a model breakdown is counted as a session total; one with
   * a breakdown is counted per model. A breakdown that would count more than
   * the session total's own growth (the count before it had no model split, or
   * a lossy report) is counted as that growth alone, so the two shapes
   * together still add each dollar once.
   */
  private reportSessionCost(msg: ClaudeLine, emit: (event: AgentEvent) => void): void {
    this.reportUnstreamedUsage(msg, emit);
    const total = msg.total_cost_usd;
    const canReport = this.reportedCostUsd !== undefined;
    const modelCosts = Object.entries(msg.modelUsage ?? {}).filter((entry): entry is [string, { contextWindow?: number; costUSD: number; costBasis?: 'list' | 'managed' }] => typeof entry[1].costUSD === 'number' && entry[1].costUSD > 0 && entry[1].costBasis !== 'unknown');
    const growth = canReport && typeof total === 'number' && total > 0 ? total - this.reportedCostUsd! : undefined;
    let emitted = 0;
    const leavesOut = Object.entries(msg.modelUsage ?? {}).flatMap(([model, usage]) => (usage.costBasis === 'unknown' ? [model] : []));
    const emitCost = (spend: { model?: string; amount: number; basis?: 'list' | 'managed' }): void => {
      const record = this.usage.cost({ ...spend, kind: 'estimate', leavesOut });
      if (!record) return;
      emitted += spend.amount;
      emit({ type: 'usage', record });
    };
    if (modelCosts.length > 0) {
      // What the breakdown says grew, per model. A model the runner marked
      // unknown is left out entirely — its dollars were not reported.
      const modelGrowth = modelCosts.reduce((sum, [model, usage]) => sum + Math.max(0, usage.costUSD - (this.reportedModelCostUsd.get(model) ?? 0)), 0);
      if (canReport) {
        if (growth !== undefined && modelGrowth > growth + 1e-9) {
          // The breakdown is cumulative further back than the total we already
          // counted (a kept count with no model split, or a report that gained
          // one): only the growth over that total is new.
          emitCost({ amount: growth });
        } else {
          for (const [model, usage] of modelCosts) emitCost({ model, amount: usage.costUSD - (this.reportedModelCostUsd.get(model) ?? 0), ...(usage.costBasis ? { basis: usage.costBasis } : {}) });
        }
      }
      for (const [model, usage] of modelCosts) this.reportedModelCostUsd.set(model, Math.max(this.reportedModelCostUsd.get(model) ?? 0, usage.costUSD));
    } else if (!Object.values(msg.modelUsage ?? {}).some((usage) => usage.costBasis === 'unknown') && typeof total === 'number' && total > 0 && canReport && total >= this.reportedCostUsd!) {
      // Without the model breakdown, a session total cannot be attributed to
      // the last model: it also includes earlier models and subagents.
      emitCost({ amount: total - this.reportedCostUsd! });
    }
    // A resume with no kept count takes this result as its baseline and counts
    // none of it; the rest count what they report. A total that includes cost
    // the runner marks unknown is not counted, so its later reporting can be.
    if (!canReport) {
      if (typeof total === 'number' && total > 0) this.reportedCostUsd = total;
      else if (modelCosts.length > 0) this.reportedCostUsd = modelCosts.reduce((sum, [, usage]) => sum + usage.costUSD, 0);
      this.usage.costNeverStated = this.reportedCostUsd === undefined;
    } else {
      this.reportedCostUsd = (this.reportedCostUsd ?? 0) + emitted;
    }
    // A command turn (`/compact`, a model switch) can end with a result and no
    // call whose `message_start` named the model; the turn's `init` still did.
    // A synthetic message names no model at all.
    const model = this.plannerModel && this.plannerModel !== '<synthetic>' ? this.plannerModel : this.sessionModel;
    const contextWindow = model ? msg.modelUsage?.[model]?.contextWindow : undefined;
    const record = model && typeof contextWindow === 'number' ? this.usage.meter({ model, contextWindow }) : null;
    if (record) emit({ type: 'usage', record });
  }
}
