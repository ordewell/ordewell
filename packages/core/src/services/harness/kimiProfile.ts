import * as path from 'path';
import { KIMI_ACP_ARGS, KIMI_CODE_MANIFEST } from '../../plugins/builtin/kimi-code.manifest';
import { ORDEWELL_MCP_SERVER_NAME } from '../mcp/clientConfig';
import type { AcpAskedCall, AcpProfile } from './acpProfiles';
import { KIMI_KEY_ROUTE, KIMI_QUIET_ENV } from './kimiKeyRoute';
import { NO_SERVERS, readInstruction, repoLevels, repoRoot, type InstructionFile, type RepoConfigReader } from './repoConfig';
import type { LimitMessages } from './limitMessages';

/** Kimi names an MCP tool `mcp__<server>__<tool>`, in what it shows the model and in the title of its reports and requests. */
const SERVER_PREFIX = `mcp__${ORDEWELL_MCP_SERVER_NAME}__`;

/** The variable that moves Kimi's whole home: its config, its `kimi login` credentials, its sessions, skills and agents. */
const KIMI_HOME = 'KIMI_CODE_HOME';

/**
 * A restricted start's whole config: Ordewell's tools are the only ones Kimi
 * registers, so the model is shown no write, edit, shell, subagent, skill,
 * cron or web tool of Kimi's own, and a call of one is refused by Kimi itself
 * (the probe's `tools_snapshot`). A config Kimi cannot parse fails open, to
 * every tool, and Kimi then runs its subagent and read-only commands without
 * asking, which no refusal by title reaches (the fail-open recording): so
 * `kimi doctor` checks the config before Kimi is spawned, and Kimi's report
 * of any tool of its own ends the session (ADR-0060, R3).
 */
export const KIMI_RESTRICTED_CONFIG = `[tools]\nenabled = ["${SERVER_PREFIX}*"]\n`;

/**
 * Kimi 2.8.1's own tools by the kind of call each is. Kimi names the tool, and
 * only the tool, in a request's title, and gives a subagent's request no kind
 * at all, so a write or a command is refused by this name on a restricted
 * start whatever kind it arrives as.
 */
const KIND_OF_TOOL: Readonly<Record<string, string>> = { Write: 'edit', Edit: 'edit', Bash: 'execute', CronCreate: 'execute', ExitPlanMode: 'switch_mode' };

/** Kimi's tools that start another agent. */
const DELEGATION_TOOLS = ['Agent', 'AgentSwarm'];

/** The tool a call is for, to allow it as Ordewell's: the request's title, which the turn's report, where it sent one, must name too. */
function toolOf({ request, report }: AcpAskedCall): string | null {
  if (typeof request.title !== 'string' || !request.title) return null;
  if (report && report.title !== undefined && report.title !== request.title) return null;
  return request.title;
}

/** Every tool name a call carries, to refuse it by: a refusal goes by either title, never needing both to agree. */
function titlesOf({ request, report }: AcpAskedCall): string[] {
  return [request.title, report?.title].filter((title): title is string => typeof title === 'string' && title.length > 0);
}

/**
 * What Kimi 2.8.1 loads from a repository as instructions, and nothing else
 * (ADR-0028): in each directory from the repository root down to where it
 * starts, `.kimi-code/AGENTS.md`, then the first of `AGENTS.md` and
 * `agents.md` that holds anything (its `loadAgentsMd`). A planner starts
 * outside the repository, where it loads none of them, nor the project's
 * skills, agent profiles or MCP servers, which this hands it no copy of: the
 * planner's tools are Ordewell's alone.
 */
export const KIMI_REPO_CONFIG: RepoConfigReader = {
  instructions(workspace) {
    const files: InstructionFile[] = [];
    const at = { workspace, within: repoRoot(workspace) };
    for (const dir of repoLevels(workspace)) {
      readInstruction(path.join(dir, '.kimi-code', 'AGENTS.md'), at, files);
      for (const name of ['AGENTS.md', 'agents.md']) {
        if (readInstruction(path.join(dir, name), at, files)) break;
      }
    }
    return files;
  },
  projectServers: () => NO_SERVERS,
};

const KIMI_CODE_LIMITS: LimitMessages = {
  messages: [
    {
      means: 'usage-limit',
      example: "403 You've reached your usage limit for this billing cycle. Your quota will be refreshed in the next cycle.",
      says: /\bYou['’]ve reached your (?:[\w-]+ )?usage limit\b/,
      source: 'https://github.com/MoonshotAI/kimi-code/issues/1813, and issues/6562 for "your 5-hour usage limit"',
    },
  ],
};

/**
 * Kimi Code over ACP (`kimi acp`), checked against the recordings in
 * `__tests__/fixtures/acp/kimi-code/` (ADR-0060). It plans, on a key Ordewell
 * holds, under the restricted start the planner recordings show holding (R3);
 * it has no read-only mode, so it runs no read-only task.
 */
export const KIMI_CODE_PROFILE: AcpProfile = {
  manifest: KIMI_CODE_MANIFEST,
  limits: KIMI_CODE_LIMITS,
  args: KIMI_ACP_ARGS,
  // Kimi's telemetry and update check are off on every start, whatever signs it in.
  env: KIMI_QUIET_ENV,
  // The version the recordings were made on.
  minVersion: '2.8.1',
  // Kimi has no instruction file it can be pointed at outside the directory
  // it starts in, nor a `_meta` slot for one, so the contract rides in the
  // first prompt, as the task's own words.
  instructions: { kind: 'prompt' },
  // Kimi Code 2.8.1 never reads the `cwd` of a resume (its ACP server's `resumeSession`).
  sessionKeepsFolder: true,
  // Kimi offers its mode as a config option, which the adapter sets by that
  // id and checks the answer of; the plan's mode is Kimi's own mode id.
  mode: { kind: 'session-mode' },
  // Kimi titles a request and its report with the tool's own name, an MCP
  // tool as `mcp__<server>__<tool>`, so only a call to the server named
  // `ordewell` matches; where both name it, they must agree. The kind is not
  // read: Kimi calls every MCP tool `other`.
  ordewellTool: (call) => {
    const name = toolOf(call);
    return name?.startsWith(SERVER_PREFIX) ? name.slice(SERVER_PREFIX.length) : null;
  },
  mcpTool: { none: 'A planner starts in a Kimi home of its own that registers only the tools of Ordewell, and a call of any other ends the session.' },
  toolName: (tool) => `${SERVER_PREFIX}${tool}`,
  kindOf: (call) => titlesOf(call).flatMap((title) => (Object.hasOwn(KIND_OF_TOOL, title) ? [KIND_OF_TOOL[title]] : []))[0],
  // The key configured in Ordewell signs Kimi in through its own variables,
  // with the plan's model, so on that key the session's model option is a
  // stand-in and the model reaches Kimi at spawn alone (ADR-0060, R9).
  keyRoute: KIMI_KEY_ROUTE,
  modelAtSpawn: true,
  signInRoute: { provider: 'openrouter', others: 'any OpenAI-compatible provider' },
  repoConfig: KIMI_REPO_CONFIG,
  // Kimi Code 2.8.1 meters the session in a `usage_update` after each prompt
  // answer (every recording), never in the turn, and sends no tokens.
  usage: { from: 'after-answer' },
  // `kimi acp` has no flag that takes a tool away, and neither of its modes
  // is a control: `default` runs edits, read-only commands and subagents
  // unasked, and `plan` lets a command through on approval. So a restricted
  // start gets a Kimi home of its own, whose config registers Ordewell's tools
  // alone, is held in `default`, and starts outside the repository, where it
  // loads none of the repository's instructions, skills or agent profiles.
  // The home goes with the process, sessions included, so the planner picks
  // up from its transcript; a `kimi login` sign-in stays in the user's home,
  // which is why the key route refuses a planner it has no key for. Kimi
  // takes a config it cannot read as none, so `kimi doctor` must pass it
  // before Kimi starts, and since Kimi runs some of its own calls without
  // asking, a report of any tool but Ordewell's ends the session.
  restricted: {
    args: [],
    mode: 'default',
    privateCwd: true,
    configDirs: [KIMI_HOME],
    files: [{ fileName: path.join(KIMI_HOME, 'config.toml'), render: () => KIMI_RESTRICTED_CONFIG }],
    check: { args: ['doctor'] },
    ordewellToolsOnly: true,
  },
  delegation: {
    tools: DELEGATION_TOOLS,
    toolOf: (call) => {
      const titles = titlesOf(call);
      return titles.find((title) => DELEGATION_TOOLS.includes(title)) ?? titles[0] ?? null;
    },
  },
  roles: { plans: true, readOnly: false },
};
