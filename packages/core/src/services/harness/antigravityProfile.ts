import { join } from 'path';
import { ANTIGRAVITY_ACP_ARGS, ANTIGRAVITY_CLI_MANIFEST } from '../../plugins/builtin/antigravity-cli.manifest';
import { ORDEWELL_MCP_SERVER_NAME } from '../mcp/clientConfig';
import type { AcpProfile } from './acpProfiles';
import type { AcpToolCall } from './acpSchema';
import { levelFilesRepoConfig } from './repoConfig';

/** agy names an MCP tool `mcp_<server>_<tool>`, in what it shows the model and in its reports. */
const SERVER_PREFIX = `mcp_${ORDEWELL_MCP_SERVER_NAME}_`;

/** The tool name agy puts on a call, in a top-level `name` field ACP does not define. */
function calledName(call: AcpToolCall | undefined): string | null {
  const name = (call as Record<string, unknown> | undefined)?.name;
  return typeof name === 'string' ? name : null;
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

/**
 * Antigravity CLI over ACP (`agy acp`), checked against the recordings in
 * `__tests__/fixtures/acp/antigravity-cli/` (ADR-0060). It plans, under the
 * restricted start its planner recordings show holding (R3); it has no
 * read-only mode, so it runs no read-only task.
 */
export const ANTIGRAVITY_CLI_PROFILE: AcpProfile = {
  manifest: ANTIGRAVITY_CLI_MANIFEST,
  args: ANTIGRAVITY_ACP_ARGS,
  // The version the recordings were made on.
  minVersion: '1.5.22',
  // agy advertises a `_meta.antigravity.systemPrompt` capability, but no
  // documentation names the field `session/new` would carry it in, so the
  // contract rides in the first prompt, as the task's own words.
  instructions: { kind: 'prompt' },
  // `agy acp` has no model flag; its model and thinking level are config
  // options the adapter sets after `session/new`. Its permission switch is a
  // flag: agy's session modes other than `default` still ask about some
  // commands, so the plan's allow-all is the flag, and `default` is agy's own.
  mode: { kind: 'args', args: (flags) => (flags.permissionMode === 'allowAll' ? ['--dangerously-skip-permissions'] : []) },
  // The request and the report both carry agy's own `name` for the call: a
  // native tool bare (`write_file`, `run_command`), an MCP tool as
  // `mcp_<server>_<tool>`, so only a call to the server named `ordewell`
  // matches. The title is agy's words (`Run mcp_ordewell_task_complete`), and
  // the kind is `other` for every MCP call, so neither is read.
  // Where both name the call, they must agree.
  ordewellTool: ({ request, report }) => {
    const names = [calledName(request), calledName(report)].filter((name) => name !== null);
    const [name] = names;
    if (name === undefined || names.some((other) => other !== name)) return null;
    return name.startsWith(SERVER_PREFIX) ? name.slice(SERVER_PREFIX.length) : null;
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
