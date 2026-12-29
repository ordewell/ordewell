import { isDeepStrictEqual } from 'util';
import { COPILOT_ACP_ARGS, COPILOT_CLI_MANIFEST, copilotModelArgs } from '../../plugins/builtin/copilot-cli.manifest';
import { MCP_SURFACE_SERVER_NAME, ORDEWELL_MCP_SERVER_NAME } from '../mcp/clientConfig';
import { MCP_REFUSED } from './acpMcpCall';
import type { AcpAskedCall, AcpMcpReading, AcpProfile } from './acpProfiles';
import { COPILOT_REPO_CONFIG } from './copilotRepoConfig';
import { hour24, lastMatch, month, placeWallTime } from '../../utils/wallTime';
import { resetAfter, type LimitMessages } from './limitMessages';

/** Copilot names an MCP tool `<server>-<tool>`, in its tool-call reports and in what it shows the model. */
const SERVER_PREFIX = `${ORDEWELL_MCP_SERVER_NAME}-`;

/**
 * Copilot's tools that start, list or steer another agent or session. The
 * first four are what GitHub's CLI reference lists as its "agent and task
 * delegation tools" for `--excluded-tools`; the rest are names the 1.0.108
 * binary carries for tools behind feature flags or settings (an execution and
 * a code-search subagent, `sessionManagementTools.create`), which no reference
 * lists. Nothing in that binary was seen refusing a name it does not offer, and
 * the live probe (`bench/live/acp-subagent-probe.mjs`) checks Copilot starts
 * with them all (ADR-0026).
 */
const DELEGATION_TOOLS = ['task', 'read_agent', 'write_agent', 'list_agents', 'execution_subagent', 'search_code_subagent', 'create_session', 'send_session_message'];

/** Where Copilot cuts the `<server>-<tool>` name its report shows, as 1.0.129 was recorded doing. */
const NAME_CUT = 64;

/** That name where it splits in one place: Copilot writes a character it does not take as `-`, so one `-` alone is the one between server and tool. */
const REPORTED_NAME = /^([A-Za-z0-9_]+)-([A-Za-z0-9_]+)$/;

/**
 * The server and tool of a call to one of the user's servers, from the turn's
 * report of it alone. The request's title is the tool's display title, which
 * the server words as it likes, so it settles nothing. A call with a
 * `description` among its arguments is not read: its report may not hold the
 * name. Copilot asks about an MCP call as `other`, with the report's own
 * arguments, and about its own commands, writes and reads as those kinds.
 */
function mcpTool({ request, report }: AcpAskedCall): AcpMcpReading | null {
  const reported = report?.title;
  if (!reported || request.kind !== 'other' || !isDeepStrictEqual(request.rawInput, report.rawInput)) return null;
  const name = REPORTED_NAME.exec(reported);
  if (!name || reported.length >= NAME_CUT || 'description' in inputOf(request.rawInput)) return { refused: MCP_REFUSED.unclear };
  return { server: name[1], tool: name[2] };
}

const COPILOT_CLI_LIMITS: LimitMessages = {
  messages: [
    {
      means: 'throttle',
      example: 'Copilot received too many requests from your account in a short time, across all of your sessions.',
      says: /\bCopilot received too many requests from your account in a short time\b/,
      source: 'Copilot CLI 1.0.129, runtime.node; its help says to wait a few seconds',
    },
    {
      means: 'usage-limit',
      example: "You've reached your weekly rate limit. Please wait for your limit to reset on April 20, 2026 at 2:00 AM or switch to auto model to continue. Learn More (https://docs.github.com/en/copilot/concepts/rate-limits).",
      says: /\bYou['’]ve (?:reached|hit) your (?:weekly |session )?rate limit\b/,
      source: 'https://github.com/github/copilot-cli/issues/2828 and Copilot CLI 1.0.129, runtime.node',
    },
    {
      means: 'usage-limit',
      example: "You've hit the rate limit for this model. Please switch models or wait for your limit to reset.",
      says: /\bYou['’]ve hit the rate limit for this model\b/,
      source: 'Copilot CLI 1.0.129, runtime.node',
    },
    {
      means: 'usage-limit',
      example: "Sorry, you've exceeded your weekly rate limit. Please review our Terms of Service.",
      says: /\byou['’]ve exceeded your weekly rate limit\b/,
      source: 'https://github.com/github/copilot-cli/issues/2769',
    },
    {
      means: 'usage-limit',
      example: "Sorry, you've hit a rate limit that restricts the number of Copilot model requests you can make within a specific time period. Please try again in 2 hours.",
      says: /\bhit a rate limit that restricts the number of Copilot model requests\b/,
      source: 'https://github.com/github/copilot-cli/issues/2336',
    },
    {
      means: 'usage-limit',
      example: "You've run out of your included AI credits for the month. Manage budget: https://github.com/settings/copilot/features",
      says: /\bYou['’]ve run out of your included AI credits for the month\b/,
      source: 'Copilot CLI 1.0.129, runtime.node',
    },
    {
      means: 'usage-limit',
      example: '402 {"error":{"message":"You have no quota","code":"quota_exceeded"}}',
      says: /\bYou have no quota\b/,
      source: 'https://github.com/github/copilot-cli/issues/3431',
    },
    {
      means: 'funds',
      example: "You've reached your additional usage limit for your plan. Go to https://github.com/settings/copilot/features for more details.",
      says: /\bYou['’]ve reached your additional usage limit for your plan\b/,
      source: 'Copilot CLI 1.0.129, runtime.node',
    },
  ],
  // Whether Copilot answers a limited prompt with an error or ends the reply on it was never recorded, so both are read.
  inReply: {
    before: /^(?:✗ |Error: )?/,
    after: /^(?:, across all of your sessions)?\.?(?: (?:Please wait for your limit to reset|Please switch models or wait for your limit to reset|Manage budget: https:|Go to https:)[^\n]*)?$/,
  },
};

const COPILOT_RESET_AT_RE = /limit to reset on ([A-Z][a-z]+) (\d{1,2}), (\d{4}) at (\d{1,2}):(\d{2}) ([AP]M)/g;
const copilotResetIn = resetAfter(/(?:limit to reset|try again) in ([^.\n]+)/g);

/** "… to reset in 3 hours 49 minutes", or "… on April 20, 2026 at 2:00 AM" in the local time of the process. */
function copilotUsageLimitReset(text: string, now: Date): Date | null {
  const m = lastMatch(COPILOT_RESET_AT_RE, text);
  if (!m) return copilotResetIn(text, now);
  const [, mon, day, year, hour, minute, meridiem] = m;
  const at = month(mon.slice(0, 3));
  return at === undefined ? null : placeWallTime({ year: Number(year), month: at, day: Number(day), hour: hour24(hour, meridiem), minute: Number(minute) }, undefined, now);
}

/**
 * GitHub Copilot CLI over ACP (`copilot --acp --stdio`), the reference ACP
 * runner (ADR-0060, R2), checked against the recordings in
 * `__tests__/fixtures/acp/copilot-cli/`.
 */
export const COPILOT_CLI_PROFILE: AcpProfile = {
  manifest: COPILOT_CLI_MANIFEST,
  limits: COPILOT_CLI_LIMITS,
  usageLimitReset: copilotUsageLimitReset,
  // Copilot hands the stdio servers it starts only PATH and a few platform
  // variables, so the runner marker never reaches the user's `ordewell mcp`:
  // its key is switched off on every start instead (ADR-0083 S4.3). The flag
  // names a server Copilot may not have, which it accepts.
  args: [...COPILOT_ACP_ARGS, '--disable-mcp-server', MCP_SURFACE_SERVER_NAME],
  minVersion: '1.0.105',
  // Copilot finds AGENTS.md in each directory this variable lists, so the
  // contract reaches it from a private directory and never the worktree. It
  // replaces whatever directories the user's own environment names there. A
  // restricted start loads it as its start directory's own instead.
  instructions: { kind: 'file', fileName: 'AGENTS.md', pass: { envDir: 'COPILOT_CUSTOM_INSTRUCTIONS_DIRS' } },
  // Copilot's ACP session modes include autopilot, which also changes how it
  // works, not only whether it asks: the flag is the permission switch alone.
  mode: { kind: 'args', args: (flags) => (flags.permissionMode === 'allowAll' ? ['--allow-all'] : []) },
  // Copilot's request names an MCP tool bare (`run_plan`) and its report names
  // it on its server (`ordewell-run_plan`). A native call's two titles are
  // Copilot's own fixed words ("Create file", "Creating <path>") or the one
  // description the model wrote, on both, so only a call to the server named
  // `ordewell` carries the pair. The kind is not read: Copilot guesses it
  // from the tool's name, and reports run_plan as `execute` and list_runners
  // as `read`, which a restricted start's refusal by kind would turn away.
  ordewellTool: ({ request, report }) =>
    request.title !== undefined && report?.title === `${SERVER_PREFIX}${request.title}` ? request.title : null,
  mcpTool,
  toolName: (tool) => `${SERVER_PREFIX}${tool}`,
  modelArgs: copilotModelArgs,
  // A denied tool is refused by Copilot itself, ahead of any allow and with
  // no request, which the planner and read-only-in-worktree recordings show
  // holding under ACP. The variable is cleared because an inherited "true"
  // would also trust the worktree and load its hooks.
  // Copilot runs the shell hooks in `.github/hooks/` of the directory it
  // starts in, from the first prompt, trusted or not and with
  // `disableAllHooks` set, and no flag turns them off; under ACP `--add-dir`
  // grants no access and `--disallow-temp-dir` takes none away. Started in a
  // directory of its own, which is its temp directory too, it runs none, and
  // reaches the worktree only by asking, which puts every read to the
  // envelope (ADR-0028). Copilot ends its turn on a refused request, so a
  // read-only task that asks to write stops there and is reminded to call
  // task_complete (ADR-0018 W1). A subagent would work outside the adapter's
  // sight, so `--excluded-tools` takes every agent-starting tool out of what
  // the model is shown (ADR-0026). The reference documents the flag for the
  // CLI, not for ACP: no recording shows it holding there yet.
  restricted: {
    args: ['--deny-tool=write', '--deny-tool=shell', '--deny-tool=url', '--disable-builtin-mcps', '--excluded-tools', DELEGATION_TOOLS.join(',')],
    env: { COPILOT_ALLOW_ALL: 'false' },
    privateCwd: true,
  },
  // A restricted start begins outside the worktree, so Copilot loads none of
  // the repository's instruction files itself: they reach it as text in its
  // private directory's AGENTS.md, after Ordewell's own (ADR-0060, R3).
  repoConfig: COPILOT_REPO_CONFIG,
  // Copilot's report of a native call carries no tool name, only its own words
  // or the model's description, so a subagent is known by the `agent_type`
  // its input names, as the binary's own prompts call `task` with. No
  // recording shows the call over ACP: this is unconfirmed, and holds only
  // should a version ask before starting one the flag left in.
  delegation: { tools: ['task'], toolOf: ({ request }) => (typeof inputOf(request.rawInput).agent_type === 'string' ? 'task' : null) },
  roles: { plans: true, readOnly: true },
};

function inputOf(raw: unknown): Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}
