import { GROK_ACP_ARGS, GROK_BUILD_MANIFEST } from '../../plugins/builtin/grok-build.manifest';
import { VENDORS } from '../apiProviders';
import { ORDEWELL_MCP_SERVER_NAME } from '../mcp/clientConfig';
import type { AcpAskedCall, AcpKeyEndpoint, AcpKeyRoute, AcpProfile } from './acpProfiles';
import type { AcpToolCall } from './acpSchema';
import { GROK_REPO_CONFIG } from './grokRepoConfig';

/** Grok names an MCP tool `<server>__<tool>`, and the model calls it through its own `use_tool`. */
const SERVER_PREFIX = `${ORDEWELL_MCP_SERVER_NAME}__`;

/** The variable that moves Grok's whole home: its config, sign-in, sessions, logs and trusted folders. */
const GROK_HOME = 'GROK_HOME';
/** Grok's settings file in the home a start moves it to. */
const CONFIG = `${GROK_HOME}/config.toml`;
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

/**
 * The variables that load the user's Claude Code and Cursor settings into
 * Grok whatever home it has: the probe saw a `~/.claude` hook run, a
 * `~/.claude.json` MCP server start and `~/.claude/CLAUDE.md` reach the
 * prompt until these were off. A restricted start turns every one off.
 */
const COMPAT_OFF: Readonly<Record<string, string>> = Object.fromEntries(
  ['CLAUDE', 'CURSOR'].flatMap((vendor) => ['HOOKS', 'MCPS', 'AGENTS', 'RULES', 'SKILLS'].map((part) => [`GROK_${vendor}_${part}_ENABLED`, '0'])),
);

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
function settings(endpoint: AcpKeyEndpoint | undefined, restricted: boolean): string {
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
 * The agent profile a restricted start names in `GROK_AGENT`: its tools are
 * all the session has (the planner recordings' `tool_definitions.json`), so
 * Grok's write, edit, shell, web, subagent, workflow, monitor and scheduler
 * tools are not offered at all, and `agentsMd: false` loads no project rules.
 * `list_dir` is left out: Grok asks about it as `other`, which a restricted
 * start refuses. Grok gives a session with `use_tool` its `search_tool` too,
 * which asks as `other` and is refused alike; `use_tool` reaches Ordewell's
 * tools by the names the planner's instructions list.
 */
const PLANNER_AGENT = [
  '---',
  'name: ordewell-planner',
  'description: Ordewell\'s planner. Reads the workspace and calls Ordewell\'s tools; writes and runs nothing.',
  'tools: read_file, grep, search_tool, use_tool',
  'agentsMd: false',
  '---',
  'Follow the rules you were given. You read the workspace with read_file and grep, and reach Ordewell only through use_tool.',
  '',
].join('\n');

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Grok's own name for the tool of a call, in `_meta['x.ai/tool'].name` (`write`, `use_tool`, `spawn_subagent`). */
function grokTool(call: AcpToolCall | undefined): string | null {
  const name = record(record(call?._meta)?.['x.ai/tool'])?.name;
  return typeof name === 'string' ? name : null;
}

/** The MCP tool a `use_tool` call names, from its arguments. */
function usedTool(call: AcpToolCall | undefined): string | null {
  if (grokTool(call) !== 'use_tool') return null;
  const name = record(call?.rawInput)?.tool_name;
  return typeof name === 'string' ? name : null;
}

/** The one name the request and the report agree on, read by `read`; null where neither names one or they differ. */
function agreed(call: AcpAskedCall, read: (call: AcpToolCall | undefined) => string | null): string | null {
  const names = [read(call.request), read(call.report)].filter((name) => name !== null);
  const [name] = names;
  return name !== undefined && names.every((other) => other === name) ? name : null;
}

/** The paths Grok's `read_file` (`target_file`) and `grep` (`path`) name, which it never puts in `locations`. */
function askedPaths(call: AcpToolCall): readonly string[] {
  const input = record(call.rawInput);
  const tool = grokTool(call);
  const named = tool === 'read_file' ? input?.target_file : tool === 'grep' ? input?.path : undefined;
  return typeof named === 'string' && named ? [named] : [];
}

/**
 * Ordewell's key for Grok: a `[model.*]` in a home of the start's own,
 * pinned to OpenRouter, which every start that hands it moves Grok to, so
 * neither the user's own config, sign-in nor trusted folders come along. A
 * user whose own variables point Grok at a provider or a sign-in keeps them,
 * and a planner, whose restricted home has no sign-in, needs the key.
 */
const KEY_ROUTE: AcpKeyRoute = {
  // A sign-in or an endpoint the user named for Grok itself: their own route, which Ordewell's key does not replace.
  userVariables: ['GROK_MODELS_BASE_URL', 'GROK_AUTH', 'GROK_AUTH_PATH'],
  reaches: (vendor, baseUrl) => vendor === 'openrouter' && baseUrl.replace(/\/+$/, '') === OPENROUTER,
  env: (key) => ({ [GROK_KEY_VARIABLE]: key }),
  files: [{ fileName: CONFIG, render: (_dir, endpoint) => settings(endpoint, false) }],
  configDirs: [GROK_HOME],
  // Grok keeps its sessions under its home (`$GROK_HOME/sessions`), and this one goes with the process.
  homeHoldsSessions: true,
  telemetryOff: { env: TELEMETRY_OFF_ENV, files: [CONFIG] },
  withoutKey: (kind) => (kind === 'planner'
    ? 'Grok Build plans only on an OpenRouter key saved in Ordewell: its planner starts in a home of its own, where its grok.com sign-in is not. Run /key-set and choose OpenRouter.'
    : undefined),
};

/**
 * xAI's Grok Build over ACP (`grok agent --no-leader stdio`), checked against
 * the recordings in `__tests__/fixtures/acp/grok-build/` (ADR-0060). It runs
 * writable tasks on Ordewell's OpenRouter key or on its own sign-in, and
 * plans on that key, under the restricted start its planner recordings show
 * holding (R3). It runs no read-only task.
 */
export const GROK_BUILD_PROFILE: AcpProfile = {
  manifest: GROK_BUILD_MANIFEST,
  args: GROK_ACP_ARGS,
  // The version the recordings were made on, which Grok says in `initialize`'s
  // `_meta`: it sends no `agentInfo`.
  minVersion: '1.0.98',
  version: { from: 'meta', key: 'agentVersion' },
  // `session/new`'s `_meta.rules` reaches Grok's system prompt (the probe
  // found it in the session's `system_prompt.txt`), outside the worktree.
  instructions: { kind: 'meta', key: 'rules' },
  keyRoute: KEY_ROUTE,
  signInRoute: { provider: 'openrouter' },
  // A turn's tokens are in the prompt answer's `_meta.usage`, the turn's total
  // across its model calls; Grok sends no `usage` and no `usage_update`.
  usage: { from: 'meta', key: 'usage' },
  // Grok ends its whole turn as `cancelled` on a bare refusal, and goes on
  // with the note it is handed in the answer's `_meta.followup_message`.
  refusalMeta: (note) => ({ followup_message: note }),
  // The model calls an MCP tool through Grok's own `use_tool`, which asks as
  // `other` with the tool's `<server>__<tool>` in `rawInput.tool_name`, so
  // only a call to the server named `ordewell` matches; where the request and
  // the turn's report both name it, they must agree.
  ordewellTool: (call) => {
    const name = agreed(call, usedTool);
    return name?.startsWith(SERVER_PREFIX) ? name.slice(SERVER_PREFIX.length) : null;
  },
  toolName: (tool) => `${SERVER_PREFIX}${tool}`,
  // `use_tool` refuses a bare `task_complete` ("not a valid MCP tool name"),
  // and the recordings show a model calling it bare from the contract's words.
  namesTools: true,
  askedPaths,
  repoConfig: GROK_REPO_CONFIG,
  // Grok's `--tools`, `--disallowed-tools` and `--deny` flags are ignored in
  // agent mode (the probe saw writes still offered and made). So a restricted
  // start names an agent profile that keeps four tools, in a home of its own
  // whose config asks before every read and search and denies edits and
  // commands, with subagents, workflows and the Claude Code and Cursor
  // compatibility loaders off, in a private directory, where Grok trusts
  // nothing and loads none of the repository's rules, hooks or servers.
  restricted: {
    args: [],
    env: { GROK_SUBAGENTS: '0', GROK_WORKFLOWS: '0', GROK_FOLDER_TRUST: '1', ...COMPAT_OFF },
    privateCwd: true,
    configDirs: [GROK_HOME],
    files: [
      { fileName: CONFIG, render: (_dir, endpoint) => settings(endpoint, true) },
      { fileName: 'ordewell-planner.md', render: () => PLANNER_AGENT, pass: { env: 'GROK_AGENT' } },
    ],
    telemetryOff: [CONFIG],
  },
  delegation: {
    // Grok's subagent, workflow, background monitor and scheduler tools, each of which runs work of its own.
    tools: ['spawn_subagent', 'workflow', 'monitor', 'scheduler_create'],
    toolOf: (call) => agreed(call, grokTool),
  },
  roles: { plans: true, readOnly: false },
};
