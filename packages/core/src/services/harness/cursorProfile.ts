import { CURSOR_ACP_ARGS, CURSOR_AGENT_MANIFEST } from '../../plugins/builtin/cursor-agent.manifest';
import { ORDEWELL_MCP_SERVER_NAME } from '../mcp/clientConfig';
import { MCP_REFUSED } from './acpMcpCall';
import type { AcpProfile } from './acpProfiles';
import { CURSOR_EXTENSION_REQUESTS } from './cursorRequests';
import { grokOrdewellTool, grokRefusalMeta } from './grokProfile';
import { GROK_FIRST_USE_ID, UNIFIED_CURSOR_NOTICE } from '../../plugins/builtin/grok-build.manifest';
import { grokAgentVersion, isCursorCliVersion, isUnifiedGrokFile, isUnifiedGrokVersion, unifiedGrokRefusal } from './unifiedGrokBuild';
import { lastMatch } from '../../utils/wallTime';
import { resetAfter, type LimitMessages } from './limitMessages';

/** Cursor titles its request to call an MCP tool `<server>-<tool>: <tool>`. */
const SERVER_PREFIX = `${ORDEWELL_MCP_SERVER_NAME}-`;

/** What Cursor's first report of every MCP call is titled, whatever the server and tool. */
const MCP_REPORT_TITLE = 'MCP: tool';

/** The variable Cursor reads its home of configuration from, `~/.cursor` when unset. */
const CURSOR_CONFIG_HOME = 'CURSOR_CONFIG_DIR';

/**
 * Cursor's settings for a restricted start: every read, write and command of
 * its own denied, and nothing allowed, so no list of the user's can let one
 * through. Its own web fetch and search are not in these terms; they ask.
 */
const RESTRICTED_CLI_CONFIG = JSON.stringify({
  version: 1,
  permissions: { allow: [], deny: ['Read(**)', 'Write(**)', 'Shell(*)'] },
  approvalMode: 'allowlist',
  sandbox: { mode: 'disabled' },
});

/**
 * Cursor's hooks for a restricted start: every subagent's start and every
 * call of its Task tool, which starts one, blocked (ADR-0026). Cursor's
 * settings have no permission for Task, and a subagent is given every tool
 * its parent has. Cursor's hooks reference names both events, and documents
 * that exit status 2 blocks the action and `failClosed` blocks it when the
 * hook itself fails. `exit 2` means the same to sh, cmd and PowerShell, so
 * the hook does the same wherever Cursor runs it. The matcher is anchored, so
 * a matcher read without regard to case cannot catch `task_complete`.
 * Unconfirmed: the CLI reference does not mention hooks, nor whether
 * `CURSOR_CONFIG_DIR` is where it finds the user's `hooks.json`, and no
 * recording started a subagent. `cursor/task` is the backstop, and the live
 * probe (`bench/live/acp-subagent-probe.mjs`) checks the hooks.
 */
const RESTRICTED_HOOKS = JSON.stringify({
  version: 1,
  hooks: {
    subagentStart: [{ command: 'exit 2', failClosed: true }],
    preToolUse: [{ command: 'exit 2', matcher: '^Task$', failClosed: true }],
  },
});

const CURSOR_AGENT_LIMITS: LimitMessages = {
  messages: [
    {
      means: 'throttle',
      example: 'Error: RetriableError: [resource_exhausted] Error',
      says: /\bRetriableError: \[resource_exhausted\]/,
      source: 'https://github.com/xtimor/openclaw-all-cli/issues/99 and cursor-agent 2026.10.22',
    },
    {
      means: 'usage-limit',
      example: 'Weekly usage limit reached. It resets in 3 days. Buy credits to keep going now.',
      says: /\b(?:Daily|Weekly|Monthly) usage limit reached\b/,
      source: 'https://github.com/pingdotgg/t3code/pull/45740',
    },
    {
      means: 'usage-limit',
      example: 'Your team has reached its usage limit Please reach out to an admin to enable on-demand usage, or return on 11/15/2026 when your limit resets.',
      says: /\bYour team has reached its usage limit\b/,
      source: 'https://github.com/ketvietlab/faifocode/pull/583',
    },
    {
      means: 'usage-limit',
      example: "You've hit your usage limit for Opus",
      says: /\bYou['’]ve hit your usage limit\b/,
      source: 'https://github.com/markmhendrickson/ateles/issues/792',
    },
    {
      means: 'plan',
      example: 'Upgrade your plan to continue',
      says: /\bUpgrade your plan to continue$/m,
      source: 'cursor-agent 2026.10.22, 7096.index.js: over ACP these words stand for a used-up plan and for a model outside it alike',
    },
    {
      means: 'funds',
      example: 'Add a payment method to continue',
      says: /\bAdd a payment method to continue$/m,
      source: 'cursor-agent 2026.10.22, 7096.index.js',
    },
  ],
  // cursor-agent ends a refused turn as completed, with the refusal as its last words.
  inReply: {
    before: /^(?:Error: )?/,
    after: /^(?: Error)?(?: for [A-Z][\w.-]*(?: [\d.]+)?)?\.?(?: It resets in [^.]+\.)?(?: Buy credits to keep going now\.)?$|^\.? Please reach out to an admin [^\n]* when your limit resets\.$/,
  },
};

const CURSOR_RETURN_RE = /\breturn on (\d{1,2})\/(\d{1,2})\/(\d{4}) when your limit resets/g;
const cursorResetIn = resetAfter(/\bIt resets in ([^.\n]+)/g);

/** "It resets in 3 days", or a team's "return on 11/15/2026", whose day begins at local midnight. */
function cursorUsageLimitReset(text: string, now: Date): Date | null {
  const m = lastMatch(CURSOR_RETURN_RE, text);
  return m ? new Date(Number(m[3]), Number(m[1]) - 1, Number(m[2])) : cursorResetIn(text, now);
}

/**
 * Cursor's CLI over ACP (`cursor-agent acp`), checked against the recordings
 * in `__tests__/fixtures/acp/cursor-agent/` (ADR-0060).
 *
 * It plans and runs read-only tasks in its agent mode, its own tools denied
 * by a settings file of the start's own (ADR-0046; ADR-0060, R3). Its `plan`
 * and `ask` modes are never used: Cursor ended the plan-mode turn recorded on
 * an account with no paid plan with "Upgrade your plan to continue".
 */
export const CURSOR_AGENT_PROFILE: AcpProfile = {
  manifest: CURSOR_AGENT_MANIFEST,
  limits: CURSOR_AGENT_LIMITS,
  usageLimitReset: cursorUsageLimitReset,
  args: CURSOR_ACP_ARGS,
  // No `minVersion`: Cursor's `initialize` carries no `agentInfo`, so a
  // version check would refuse every start.
  // Cursor has no instruction file or `_meta` slot to carry the contract
  // privately, so it rides in the first prompt, as the task's own words.
  instructions: { kind: 'prompt' },
  // `--force` is the permission switch alone; Cursor's session modes (agent,
  // plan, ask) change what it does, not only whether it asks.
  mode: { kind: 'args', args: (flags) => (flags.permissionMode === 'force' ? ['--force'] : []) },
  // The request names the call `<server>-<tool>: <tool>`; a native call's is
  // the command in backticks or Cursor's own words. The turn's first report of
  // an MCP call is always titled "MCP: tool", and a native call's never is,
  // so the pair is required. The kind is not read: Cursor reports every MCP
  // call as `other`, whatever it does. The vendor's unified CLI, which answers
  // to `cursor-agent` too, names the call as Grok does, in fields no Cursor
  // request has (ADR-0060, The unified Grok CLI).
  ordewellTool: ({ request, report }) => {
    const unified = grokOrdewellTool({ request, report });
    if (unified) return unified;
    const { title } = request;
    if (report?.title !== MCP_REPORT_TITLE || !title) return null;
    const at = title.indexOf(': ');
    if (at < 0) return null;
    const tool = title.slice(at + 2);
    return title.slice(0, at) === `${SERVER_PREFIX}${tool}` ? tool : null;
  },
  // Cursor reads the user's servers from `~/.cursor/mcp.json` by the home
  // directory, which CURSOR_CONFIG_DIR does not move (the 2026.10.22 bundle), so
  // a planner has them. Its request puts the call's arguments in its text alone,
  // where the approval card cannot show them, so the person is not asked.
  mcpTool: ({ report }) => (report?.title === MCP_REPORT_TITLE ? { refused: MCP_REFUSED.unshown } : null),
  // The unified CLI ends its whole turn on a bare refusal, as Grok does. The
  // Cursor CLI is recorded going on after one, and ACP keeps `_meta` for what
  // the other side may not know.
  refusalMeta: grokRefusalMeta,
  // The unified CLI signs in at grok.com under this name too, so xAI's terms
  // are said here as on Grok Build, once between the two. `xai.api_key` is
  // what it says on a key or a model of the user's own, which is no such sign-in.
  firstUse: (meta) => (grokAgentVersion(meta) !== undefined && meta?.defaultAuthMethodId !== 'xai.api_key' ? { id: GROK_FIRST_USE_ID, notice: UNIFIED_CURSOR_NOTICE } : null),
  // Where the unified CLI puts a turn's tokens. The Cursor CLI states none.
  usage: { from: 'meta', key: 'usage' },
  // No `toolName`: Cursor shows the model a tool by the server's own name,
  // as its report of the call carries it (`toolName: "task_complete"`).
  // No `modelArgs`: `acp --model <id>` was recorded opening on the default
  // model, so the adapter sets the plan's model with
  // `session/set_config_option`. Cursor keeps that as the user's default for
  // its next process, as recorded, so a task with no model opens on whatever
  // the last one set.
  // A model set in a restricted start is kept in that start's own home of
  // configuration, and goes with it.
  extensionRequests: CURSOR_EXTENSION_REQUESTS,
  // Cursor's ACP docs name `cursor/task` its notice "about subagent task
  // completion". It is a notification, so there is nothing to refuse, and no
  // recording shows how a Task call is reported, so none is refused by name.
  delegation: { tools: [], toolOf: () => null, notices: ['cursor/task'] },
  // Cursor's default mode writes an edit without asking, as recorded, so
  // asking cannot be what stops a write. It refuses a tool its settings deny
  // without asking either, and reports the call completed with no content:
  // the restricted-write, restricted-shell and restricted-delete recordings
  // show each refused, the refusal only in the model's words, and nothing left
  // behind. Reads are denied too, since Cursor's own were seen reaching past
  // the directory it starts in unasked; a read-only task reads through
  // Ordewell's run_command. Its web fetch and search ask, and the restricted
  // start refuses them as any read-only task's (the restricted-fetch and
  // restricted-search recordings). The settings sit in a home of
  // configuration of this start's own, so the user's own `cli-config.json`,
  // which may allow commands or accept web searches unasked, is not read; the
  // sign-in survived the move on macOS, and a start signed out fails as not
  // signed in. `--sandbox disabled` matches the settings, so the deny list
  // alone decides: a shell command was refused with the sandbox on or off.
  // Started in its worktree, Cursor loads the repository's `.cursor/` rules,
  // hooks, MCP servers and permissions, and its AGENTS.md (ADR-0028): in a
  // directory of its own, the planted-hook recording shows none loading. No
  // `toolSearch`: Cursor calls Ordewell's tools without loading them first.
  restricted: {
    args: ['--sandbox', 'disabled'],
    // The unified build takes the name `cursor-agent` where nothing has it.
    // It reads none of the settings below: its own reads, and commands it
    // judges safe, `touch` among them, ran with nobody asked.
    untestedBuild: {
      file: isUnifiedGrokFile,
      versionLine: isUnifiedGrokVersion,
      testedLine: isCursorCliVersion,
      testedAnswer: (meta) => grokAgentVersion(meta) === undefined,
      refusal: (platform, found) => unifiedGrokRefusal(
        'cursor-agent',
        'cursor-agent',
        'the Cursor CLI (2026.10.22)',
        platform === 'win32' ? "`irm 'https://cursor.com/install?win32=true' | iex`" : '`curl https://cursor.com/install -fsS | bash`',
        found,
      ),
    },
    privateCwd: true,
    configDirs: [CURSOR_CONFIG_HOME],
    files: [
      { fileName: `${CURSOR_CONFIG_HOME}/cli-config.json`, render: () => RESTRICTED_CLI_CONFIG },
      { fileName: `${CURSOR_CONFIG_HOME}/hooks.json`, render: () => RESTRICTED_HOOKS },
    ],
  },
  roles: { plans: true, readOnly: true },
};
