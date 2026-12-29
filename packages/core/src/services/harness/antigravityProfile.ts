import { join } from 'path';
import { isDeepStrictEqual } from 'util';
import { ANTIGRAVITY_ACP_ARGS, ANTIGRAVITY_CLI_MANIFEST } from '../../plugins/builtin/antigravity-cli.manifest';
import { MCP_SURFACE_SERVER_NAME, ORDEWELL_MCP_SERVER_NAME } from '../mcp/clientConfig';
import type { AcpAskedCall, AcpProfile } from './acpProfiles';
import type { AcpToolCall } from './acpSchema';
import { levelFilesRepoConfig } from './repoConfig';
import { resetAfter, type LimitMessages } from './limitMessages';

/** agy names an MCP tool `mcp_<server>_<tool>`, in what it shows the model and in its reports. */
const SERVER_PREFIX = `mcp_${ORDEWELL_MCP_SERVER_NAME}_`;

/** The tool agy calls an MCP server through when it has not loaded the server's tools eagerly. */
const LAZY_TOOL = 'call_mcp_tool';

/** The tool a call names, from agy's eager name or its lazy call input. */
type CalledTarget =
  | { kind: 'eager'; tool: string }
  | { kind: 'lazy'; server: string; tool: string };

/** The tool name agy puts on a call, in a top-level `name` field ACP does not define. */
function calledName(call: AcpToolCall | undefined): string | null {
  const name = (call as Record<string, unknown> | undefined)?.name;
  return typeof name === 'string' ? name : null;
}

/** A lazy call's input as an object, parsing the JSON string form agy may send. */
function lazyInputObject(value: unknown): Record<string, unknown> | null {
  let input = value;
  if (typeof input === 'string') {
    try {
      input = JSON.parse(input) as unknown;
    } catch {
      return null;
    }
  }
  return typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
}

/** The target a lazy call's input names, when it names both fields as strings. */
function lazyInputTarget(value: unknown): CalledTarget | null {
  const input = lazyInputObject(value);
  if (input === null) return null;
  const server = input.ServerName;
  const tool = input.ToolName;
  return typeof server === 'string' && typeof tool === 'string' ? { kind: 'lazy', server, tool } : null;
}

/** Whether two targets name the same call, comparing fields rather than a joined name. */
function sameTarget(a: CalledTarget, b: CalledTarget): boolean {
  if (a.kind === 'eager' && b.kind === 'eager') return a.tool === b.tool;
  if (a.kind === 'lazy' && b.kind === 'lazy') return a.server === b.server && a.tool === b.tool;
  return false;
}

/**
 * What a lazy call names: its `rawInput`, else its top-level `args`, or both
 * when both are carried and they must agree. A malformed or missing copy
 * matches nothing.
 */
function lazyCalled(call: AcpToolCall): CalledTarget | null {
  const rawInput = call.rawInput;
  const args = (call as Record<string, unknown>).args;
  const fromRaw = rawInput === undefined ? undefined : lazyInputTarget(rawInput);
  const fromArgs = args === undefined ? undefined : lazyInputTarget(args);
  if (fromRaw === undefined) return fromArgs ?? null;
  if (fromArgs === undefined) return fromRaw;
  return fromRaw !== null && fromArgs !== null && sameTarget(fromRaw, fromArgs) ? fromRaw : null;
}

/** The target one of agy's calls names, or null for a native tool or an unreadable name. */
function calledTarget(call: AcpToolCall): CalledTarget | null {
  const name = (call as Record<string, unknown>).name;
  if (typeof name !== 'string') return null;
  if (name === LAZY_TOOL) return lazyCalled(call);
  return name.startsWith(SERVER_PREFIX) ? { kind: 'eager', tool: name.slice(SERVER_PREFIX.length) } : null;
}

/** The target a request names, when the turn's report of the call, if any, names the same one. */
function askedTarget({ request, report }: AcpAskedCall): CalledTarget | null {
  const target = calledTarget(request);
  if (target === null || report === undefined) return target;
  const reported = calledTarget(report);
  return reported !== null && sameTarget(target, reported) ? target : null;
}

/**
 * Whether a lazy call names the user's own `ordewell mcp`, however it is
 * spelled: the name is the model's text, and no recording shows how loosely
 * agy matches it to a server.
 */
function namesSurface(server: string): boolean {
  const letters = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return letters(server).includes(letters(MCP_SURFACE_SERVER_NAME));
}

/**
 * Whether the card shows what a lazy call would run: it reads the request's
 * `rawInput` as an object, and nothing says which copy agy runs, so every
 * other copy the request and the report carry must hold the same input.
 */
function showsItsInput({ request, report }: AcpAskedCall): boolean {
  const shown = request.rawInput;
  if (typeof shown !== 'object' || shown === null) return false;
  return [request, report].every((call) => call === undefined || [call.rawInput, (call as Record<string, unknown>).args]
    .every((copy) => copy === undefined || isDeepStrictEqual(lazyInputObject(copy), shown)));
}

/**
 * agy's own tools a planner never calls, by the name agy's hooks and its ACP
 * requests give them: its writes, its shell, its subagents (the browser agent
 * is one, `invoke_subagent` with `TypeName: browser`), its browser's own
 * tools and its web. Each is denied before it runs, by the first hook below.
 */
const DENIED_TOOLS = [
  'write_file', 'edit_file', 'run_command', 'send_command_input', 'manage_task', 'schedule',
  'invoke_subagent', 'define_subagent', 'send_message', 'manage_subagents',
  'browser_.*', 'open_browser_url', 'read_browser_page', 'read_url_content', 'search_web', 'generate_image',
];

/** agy's subagent tools, refused by name should a hook ever let one ask (ADR-0026). */
const DELEGATION_TOOLS = ['invoke_subagent', 'define_subagent', 'send_message', 'manage_subagents'];

/** Said to the model with each denied call; no `'`, which the POSIX command quotes in. */
const DENIED_REASON = 'Refused by Ordewell: a planner only reads the workspace and works through the Ordewell tools.';

/**
 * A hook command that prints `answer`, as the shell agy runs hooks with reads
 * it: `sh -c` takes it single-quoted, and `cmd /c` echoes the rest of its
 * line as it stands, quotes included.
 */
function printing(answer: Record<string, string>, platform: NodeJS.Platform): string {
  const json = JSON.stringify(answer);
  return platform === 'win32' ? `echo ${json}` : `echo '${json}'`;
}

/**
 * The `.agents/hooks.json` a restricted start hands agy in the directory it
 * starts in, where agy loads a workspace's hooks from with no trust asked,
 * and runs them before the user's own global hooks, as the probe saw. Its
 * PreToolUse denies every tool of {@link DENIED_TOOLS} and answers every
 * other `force_ask`, which agy puts to Ordewell as a request whatever the
 * user's permission rules, `toolPermission` or own hooks allow: a read is
 * then put to the envelope, Ordewell's own tools are allowed by name, and
 * anything else is refused. A hook that fails fails its call closed. The
 * answers are fixed text, so no script of Ordewell's runs inside agy.
 */
export function antigravityRestrictedHooks(platform: NodeJS.Platform = process.platform): string {
  return JSON.stringify({
    'ordewell-restricted': {
      PreToolUse: [
        { matcher: `^(${DENIED_TOOLS.join('|')})$`, hooks: [{ type: 'command', command: printing({ decision: 'deny', reason: DENIED_REASON }, platform) }] },
        { matcher: '*', hooks: [{ type: 'command', command: printing({ decision: 'force_ask' }, platform) }] },
      ],
    },
  }, null, 2);
}

const ANTIGRAVITY_CLI_LIMITS: LimitMessages = {
  messages: [
    {
      means: 'usage-limit',
      example: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h6m59s.',
      says: /\bIndividual quota reached\b/,
      source: 'https://github.com/get-bb/bb/issues/8383, a log of `agy acp` 1.5.18',
    },
    {
      means: 'usage-limit',
      example: 'You have exhausted your quota on this model.',
      says: /\bYou have exhausted your (?:quota|capacity) on this model\b/,
      source: 'the agy binary, 1.5.22, and https://github.com/leo91000/cairn/pull/1173',
    },
    {
      means: 'usage-limit',
      example: '5-hour (third-party) usage limit reached',
      says: /\b(?:5-hour|Weekly) (?:\(?third-party\)? )?usage limit reached\b/,
      source: 'https://github.com/openbot-hub/openbot/pull/42050',
    },
    {
      means: 'funds',
      example: 'Your AI credits balance is too low to continue.',
      says: /\bYour AI credits balance is too low to continue\b/,
      source: 'the agy binary, 1.5.22',
    },
    {
      means: 'funds',
      example: "Your organization's prepaid balance is insufficient. Contact your administrator to add funds.",
      says: /\bYour organization['’]s prepaid balance is insufficient\b/,
      source: 'the changelog in the agy binary, 1.5.22',
    },
  ],
  // agy answers a turn its quota refused with this line and `end_turn`, no error.
  inReply: {
    before: /^⚠\uFE0F? /,
    after: /^\.?(?: Please upgrade your subscription to increase your limits\.)?(?: Contact your administrator to add funds\.)?(?: (?:Resets in|Your quota will reset after) [\ddhms]+\.?)?$/,
  },
};

const antigravityUsageLimitReset = resetAfter(/\b(?:Resets in|reset after) ([\ddhms]+)/g);

/**
 * Antigravity CLI over ACP (`agy acp`), checked against the recordings in
 * `__tests__/fixtures/acp/antigravity-cli/` (ADR-0060). It plans, under the
 * restricted start its planner recordings show holding (R3); it has no
 * read-only mode, so it runs no read-only task.
 */
export const ANTIGRAVITY_CLI_PROFILE: AcpProfile = {
  manifest: ANTIGRAVITY_CLI_MANIFEST,
  limits: ANTIGRAVITY_CLI_LIMITS,
  usageLimitReset: antigravityUsageLimitReset,
  args: ANTIGRAVITY_ACP_ARGS,
  // The version the recordings were made on.
  minVersion: '1.5.22',
  // agy advertises a `_meta.antigravity.systemPrompt` capability, but no
  // documentation names the field `session/new` would carry it in, so the
  // contract rides in the first prompt, as the task's own words.
  instructions: { kind: 'prompt' },
  // agy loads an MCP server's tools lazily through `call_mcp_tool` unless the session names it eager here (eager-mcp.jsonl).
  sessionMeta: (mcp) => ({ antigravity: { eagerMcpServers: [mcp.name] } }),
  // `agy acp` has no model flag; its model and thinking level are config
  // options the adapter sets after `session/new`. Its permission switch is a
  // flag: agy's session modes other than `default` still ask about some
  // commands, so the plan's allow-all is the flag, and `default` is agy's own.
  mode: { kind: 'args', args: (flags) => (flags.permissionMode === 'allowAll' ? ['--dangerously-skip-permissions'] : []) },
  // agy names an eager MCP tool `mcp_<server>_<tool>` (eager-mcp.jsonl), and
  // reaches a server it has not loaded through `call_mcp_tool` with
  // `ServerName` and `ToolName` in its `rawInput` or `args` (lazy-mcp.jsonl:
  // both copies are objects and must agree). A request and its report must
  // name the same target, and only the server named `ordewell` exactly
  // matches its tools. The title and kind are agy's words for the call, not
  // read: MCP calls are `other` eagerly and `execute` lazily.
  ordewellTool: (call) => {
    const target = askedTarget(call);
    if (target === null) return null;
    return target.kind === 'eager' || target.server === ORDEWELL_MCP_SERVER_NAME ? target.tool : null;
  },
  // A lazy call is the only way agy reaches a server other than Ordewell's,
  // which alone is eager, so only a lazy one is read as another server's tool.
  mcpTool: (call) => {
    const target = askedTarget(call);
    // The user's own `ordewell mcp` stays off in a planner (ADR-0083 S4.3).
    if (target?.kind !== 'lazy' || namesSurface(target.server)) return null;
    // A call the card cannot show is not put to the person.
    if (!showsItsInput(call)) return null;
    return { server: target.server, tool: target.tool };
  },
  toolName: (tool) => `${SERVER_PREFIX}${tool}`,
  // Started in its worktree, agy loads the repository's AGENTS.md, GEMINI.md
  // and `.agents/` rules and runs its `.agents/` hooks and MCP servers, as the
  // probe saw (ADR-0028); a planner starts outside it, and is handed the two
  // rule files as text.
  repoConfig: levelFilesRepoConfig(['AGENTS.md', 'GEMINI.md']),
  // agy's `default` mode asks only where the user's permission rules say to,
  // and those may allow a write or a command unasked: the probe saw both run
  // with no request sent under rules allowing them and `toolPermission:
  // always-proceed`. Its config home is also where its sign-in is found, so it
  // is not moved. Instead the start's own directory holds a workspace hook
  // that denies agy's own writes, shell, subagents, browser and web before
  // they run, and makes everything else ask, which held against those rules
  // and a global hook of the user's allowing every call. The session is held
  // in `default` too, so it cannot be switched to `auto` mid-plan.
  restricted: {
    args: [],
    mode: 'default',
    privateCwd: true,
    files: [{ fileName: join('.agents', 'hooks.json'), render: () => antigravityRestrictedHooks() }],
  },
  delegation: {
    tools: DELEGATION_TOOLS,
    toolOf: ({ request, report }) => calledName(request) ?? calledName(report),
  },
  roles: { plans: true, readOnly: false },
};
