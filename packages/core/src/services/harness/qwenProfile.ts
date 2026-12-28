import { QWEN_ACP_ARGS, QWEN_CODE_MANIFEST } from '../../plugins/builtin/qwen.manifest';
import { MCP_SURFACE_SERVER_NAME, ORDEWELL_MCP_SERVER_NAME } from '../mcp/clientConfig';
import type { AcpProfile } from './acpProfiles';
import { QWEN_KEY_ROUTE, qwenVendorModel } from './qwenKeyRoute';
import { lastMatch } from '../../utils/wallTime';
import type { LimitMessages } from './limitMessages';

/**
 * Qwen 0.27.1's tools that start or steer another agent (its `ToolNames`).
 * `--exclude-tools` is merged with `permissions.deny` in the ACP path as well,
 * and a whole-tool deny is never registered, so the model is not shown them;
 * the bundled settings docs say the same of `permissions.deny`. Removing them
 * matters beyond refusing their requests: Qwen runs a subagent at auto-edit in
 * a trusted folder whatever the parent's mode (ADR-0026).
 */
const AGENT_TOOLS = ['agent', 'create_sub_session', 'list_agents', 'send_message', 'team_create', 'team_delete', 'team_plan_approval', 'request_shutdown', 'workflow'];

/** Qwen names an MCP tool `mcp__<server>__<tool>`, in what it shows the model and in `_meta.toolName` of its requests. */
const SERVER_PREFIX = `mcp__${ORDEWELL_MCP_SERVER_NAME}__`;

const QWEN_CODE_LIMITS: LimitMessages = {
  messages: [
    {
      means: 'usage-limit',
      example: 'Quota exhausted: Your token-plan 1-week quota has been exhausted. The quota will reset at 07-27 09:25:00 UTC.\nPlease retry after the reset time, or switch to another API key / auth method.',
      says: /\bQuota exhausted: /,
      source: 'Qwen Code 0.26.6 (formatQuotaExhaustedMessage) and its quotaErrorDetection.test.ts',
    },
    {
      means: 'usage-limit',
      example: 'hour allocated quota exceeded',
      says: /\b(?:hour|week|month) allocated quota exceeded\b/i,
      source: 'https://www.alibabacloud.com/help/en/model-studio/coding-plan-faq',
    },
    {
      means: 'throttle',
      example: 'concurrency allocated quota exceeded',
      says: /\bconcurrency allocated quota exceeded\b/i,
      source: 'https://www.alibabacloud.com/help/en/model-studio/coding-plan-faq',
    },
    {
      means: 'plan',
      example: 'Qwen OAuth free tier has been discontinued as of 2026-04-15.',
      says: /\bQwen OAuth free tier (?:has been|was) discontinued\b/,
      source: 'Qwen Code 0.26.6, retryWithBackoff',
    },
  ],
};

const HALF_YEAR_MS = 183 * 24 * 60 * 60_000;
const QWEN_RESET_RE = /\b[Rr]eset at (?:(\d{4})-)?(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::\d{2})? UTC/g;

/** "The quota will reset at 07-27 09:25:00 UTC": the year only when the provider names it. */
function qwenUsageLimitReset(text: string, now: Date): Date | null {
  const m = lastMatch(QWEN_RESET_RE, text);
  if (!m) return null;
  const [, year, mon, day, hour, minute] = m;
  const at = (y: number) => new Date(Date.UTC(y, Number(mon) - 1, Number(day), Number(hour), Number(minute)));
  if (year) return at(Number(year));
  const thisYear = at(now.getUTCFullYear());
  // A date months behind, with no year, is the coming January's.
  return now.getTime() - thisYear.getTime() > HALF_YEAR_MS ? at(now.getUTCFullYear() + 1) : thisYear;
}

/**
 * Qwen Code over ACP (`qwen --acp`), the second ACP runner after Copilot
 * (ADR-0060), checked against the recordings in
 * `__tests__/fixtures/acp/qwen-code/`.
 */
export const QWEN_CODE_PROFILE: AcpProfile = {
  manifest: QWEN_CODE_MANIFEST,
  limits: QWEN_CODE_LIMITS,
  usageLimitReset: qwenUsageLimitReset,
  // Qwen loads the user's servers on every start, a planner's too, and runs
  // the tools of one set `trust: true` without asking, so nothing would reach
  // the envelope: the user's `ordewell mcp` is switched off (ADR-0083 S4.3).
  // Checked live on 0.26.6, which accepts the name of a server it lacks.
  args: [...QWEN_ACP_ARGS, '--disable-mcp-server', MCP_SURFACE_SERVER_NAME],
  // The version the recordings were made on; an older Qwen has no
  // `session/set_config_option` for its mode and model.
  minVersion: '0.26.6',
  // Qwen has no instruction file or `_meta` slot to carry the contract
  // privately, so it rides in the first prompt, as the task's own words.
  instructions: { kind: 'prompt' },
  // Qwen offers its mode as a config option, which the adapter sets by that
  // id and checks the answer of; the plan's mode is Qwen's own mode id.
  mode: { kind: 'session-mode' },
  // The request's title is the call's arguments as JSON, which the model
  // writes, so it is never read. `_meta.toolName` is the name Qwen gave the
  // tool: a native tool is bare (`write_file`) and an MCP tool carries its
  // server's name, so only a call to the server named `ordewell` matches. The
  // kind is not read either: Qwen guesses it for an MCP tool.
  ordewellTool: ({ request }) => {
    const name = request._meta?.toolName;
    return typeof name === 'string' && name.startsWith(SERVER_PREFIX) ? name.slice(SERVER_PREFIX.length) : null;
  },
  toolName: (tool) => `${SERVER_PREFIX}${tool}`,
  // `--model` takes the id as `session/new` lists it, provider suffix or not,
  // except the runtime form, which Qwen would wrap again: that takes the
  // vendor's own id inside it. One token, as for Gemini, whose parser Qwen's is.
  modelArgs: (model) => [`--model=${qwenVendorModel(model) ?? model}`],
  // A provider key configured in Ordewell signs Qwen in through its `openai`
  // auth, so it needs no sign-in of its own (ADR-0060, R9).
  keyRoute: QWEN_KEY_ROUTE,
  // Any OpenAI-compatible vendor of Ordewell's qualifies; OpenRouter is the
  // one the key entry is pointed at.
  signInRoute: { provider: 'openrouter', others: 'any OpenAI-compatible provider' },
  // Qwen has no flag that takes its write or shell tools away, and its plan
  // mode is left by a request to switch modes. In `default` it asks before
  // every write, edit and command, and the adapter refuses each by its kind,
  // switch_mode included, with no person asked; the restricted-write,
  // restricted-shell, planner and read-only recordings show that holding
  // with nothing left behind. Qwen ends its turn on a refused request, so a
  // read-only task that asks to write stops there and is reminded to call
  // task_complete (ADR-0018 W1). Started in its worktree, Qwen loads the
  // repository's `.qwen/settings.json`, whose hooks run the repository's
  // code (ADR-0028): in a private directory of its own, also its temp
  // directory, a planted hook was recorded not running, and Qwen reaches the
  // workspace only by asking, which puts every read to the envelope.
  restricted: { args: ['--approval-mode', 'default', '--exclude-tools', AGENT_TOOLS.join(',')], privateCwd: true, toolSearch: 'tool_search' },
  // A call of one that got through anyway is refused by the name in its
  // `_meta.toolName`: Qwen sends `agent` as kind `other`.
  delegation: {
    tools: AGENT_TOOLS,
    toolOf: ({ request }) => (typeof request._meta?.toolName === 'string' ? request._meta.toolName : null),
  },
  roles: { plans: true, readOnly: true },
};
