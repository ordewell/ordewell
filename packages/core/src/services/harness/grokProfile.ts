import { GROK_ACP_ARGS, GROK_BUILD_MANIFEST } from '../../plugins/builtin/grok-build.manifest';
import { GROK_CONFIG, GROK_HOME, GROK_KEY_ROUTE, grokSettings } from './grokKeyRoute';
import { ORDEWELL_MCP_SERVER_NAME } from '../mcp/clientConfig';
import type { AcpAskedCall, AcpProfile } from './acpProfiles';
import type { AcpToolCall } from './acpSchema';
import { GROK_REPO_CONFIG } from './grokRepoConfig';
import { grokAgentVersion, isEarlierGrokVersion, isUnifiedGrokFile, isUnifiedGrokVersion, unifiedGrokRefusal } from './unifiedGrokBuild';
import type { LimitMessages } from './limitMessages';

/** Grok names an MCP tool `<server>__<tool>`, and the model calls it through its own `use_tool`. */
const SERVER_PREFIX = `${ORDEWELL_MCP_SERVER_NAME}__`;

/**
 * The variables that load the user's Claude Code and Cursor settings into
 * Grok whatever home it has: the probe saw a `~/.claude` hook run, a
 * `~/.claude.json` MCP server start and `~/.claude/CLAUDE.md` reach the
 * prompt until these were off. A restricted start turns every one off.
 */
const COMPAT_OFF: Readonly<Record<string, string>> = Object.fromEntries(
  ['CLAUDE', 'CURSOR'].flatMap((vendor) => ['HOOKS', 'MCPS', 'AGENTS', 'RULES', 'SKILLS'].map((part) => [`GROK_${vendor}_${part}_ENABLED`, '0'])),
);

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

/**
 * The Ordewell tool a call is for. The model calls an MCP tool through Grok's
 * own `use_tool`, which asks as `other` with the tool's `<server>__<tool>` in
 * `rawInput.tool_name`, so only a call to the server named `ordewell`
 * matches; where the request and the turn's report both name it, they must
 * agree, and a report of any other tool of Grok's is no such call.
 */
export function grokOrdewellTool(call: AcpAskedCall): string | null {
  if (agreed(call, grokTool) !== 'use_tool') return null;
  const name = agreed(call, usedTool);
  return name?.startsWith(SERVER_PREFIX) ? name.slice(SERVER_PREFIX.length) : null;
}

/** The answer's `_meta` in which Grok is handed a refusal's note. */
export const grokRefusalMeta = (note: string): Record<string, unknown> => ({ followup_message: note });

/** The paths Grok's `read_file` (`target_file`) and `grep` (`path`) name, which it never puts in `locations`. */
function askedPaths(call: AcpToolCall): readonly string[] {
  const input = record(call.rawInput);
  const tool = grokTool(call);
  const named = tool === 'read_file' ? input?.target_file : tool === 'grep' ? input?.path : undefined;
  return typeof named === 'string' && named ? [named] : [];
}

const GROK_BUILD_LIMITS: LimitMessages = {
  messages: [
    {
      means: 'usage-limit',
      example: "Rate limited: API error (status 429 Too Many Requests): subscription:free-usage-exhausted: You've used all the included free usage for a rolling 24-hour window.",
      says: /\bsubscription:free-usage-exhausted\b/,
      source: 'xai-org/grok-build, xai-grok-shell/src/sampling/error.rs, and https://github.com/vercel-labs/fx/pull/6847',
    },
    {
      means: 'usage-limit',
      example: 'Internal error: API error (status 402 Payment Required): Grok Build usage balance exhausted',
      says: /\busage balance exhausted\b/i,
      source: "https://github.com/paperclipai/paperclip/issues/23604; the subscription's weekly or monthly allowance",
    },
    {
      means: 'throttle',
      example: 'Rate limited: API error (status 429 Too Many Requests): The service is temporarily at capacity. Please retry your request shortly.',
      says: /\b(?:The service is temporarily at capacity|You are sending requests too quickly|Too many requests for team)\b/,
      source: 'xai-org/grok-build, xai-grok-shell/src/sampling/error.rs',
    },
  ],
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
  limits: GROK_BUILD_LIMITS,
  args: GROK_ACP_ARGS,
  // The version the recordings were made on, which Grok says in `initialize`'s
  // `_meta`: it sends no `agentInfo`.
  minVersion: '1.0.98',
  version: { from: 'meta', key: 'agentVersion' },
  // `session/new`'s `_meta.rules` reaches Grok's system prompt (the probe
  // found it in the session's `system_prompt.txt`), outside the worktree.
  instructions: { kind: 'meta', key: 'rules' },
  keyRoute: GROK_KEY_ROUTE,
  signInRoute: { provider: 'openrouter' },
  // A turn's tokens are in the prompt answer's `_meta.usage`, the turn's total
  // across its model calls; Grok sends no `usage` and no `usage_update`.
  usage: { from: 'meta', key: 'usage' },
  // Grok ends its whole turn as `cancelled` on a bare refusal, and goes on
  // with the note it is handed in the answer's `_meta.followup_message`.
  refusalMeta: grokRefusalMeta,
  ordewellTool: grokOrdewellTool,
  mcpTool: { none: 'A planner starts in a Grok home of its own, with the Claude Code and Cursor loaders off, so it has none of the servers the user set up.' },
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
    // `minVersion` sets no upper bound, and the unified build takes `grok` over.
    // It does not apply the agent profile below, and switched its mode with nobody asked.
    untestedBuild: {
      file: isUnifiedGrokFile,
      versionLine: isUnifiedGrokVersion,
      testedLine: isEarlierGrokVersion,
      testedAnswer: (meta) => { const version = grokAgentVersion(meta); return typeof version === 'string' && isEarlierGrokVersion(`grok ${version}`); },
      refusal: (platform, found) => unifiedGrokRefusal(
        'grok-build',
        'grok',
        'the Grok CLI 1.0',
        platform === 'win32'
          ? '`irm https://x.ai/cli/install.ps1 | iex` and then `grok update --legacy-stable`'
          : '`curl -fsSL https://x.ai/cli/install.sh | bash && grok update --legacy-stable`',
        found,
      ),
    },
    env: { GROK_SUBAGENTS: '0', GROK_WORKFLOWS: '0', GROK_FOLDER_TRUST: '1', ...COMPAT_OFF },
    privateCwd: true,
    configDirs: [GROK_HOME],
    files: [
      { fileName: GROK_CONFIG, render: (_dir, endpoint) => grokSettings(endpoint, true) },
      { fileName: 'ordewell-planner.md', render: () => PLANNER_AGENT, pass: { env: 'GROK_AGENT' } },
    ],
    telemetryOff: [GROK_CONFIG],
  },
  delegation: {
    // Grok's subagent, workflow, background monitor and scheduler tools, each of which runs work of its own.
    tools: ['spawn_subagent', 'workflow', 'monitor', 'scheduler_create'],
    toolOf: (call) => agreed(call, grokTool),
  },
  roles: { plans: true, readOnly: false },
};
