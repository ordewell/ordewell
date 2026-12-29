import * as path from 'path';
import { DEEPSEEK_HARNESS_ACP_ARGS, DEEPSEEK_HARNESS_MANIFEST, DEEPSEEK_HARNESS_TELEMETRY_OFF } from '../../plugins/builtin/deepseek-harness.manifest';
import { DSH_KEY_ROUTE, disabled } from './deepseekKeyRoute';
import { ORDEWELL_MCP_SERVER_NAME } from '../mcp/clientConfig';
import type { AcpAskedCall, AcpProfile } from './acpProfiles';
import { NO_SERVERS, readInstruction, repoLevels, repoRoot, type InstructionFile, type RepoConfigReader } from './repoConfig';
import type { LimitMessages } from './limitMessages';

/** dsh names an MCP tool `mcp__<server>__<tool>` in its reports and to the model. */
const ORDEWELL_PREFIX = `mcp__${ORDEWELL_MCP_SERVER_NAME}__`;

/** The patch a planner's start is given after it, taking dsh's own tools away. */
export const DSH_RESTRICT_PATCH = 'dsh-restrict.patch.yml';

/**
 * dsh 0.2.2-rc.5's rows that give the model a tool of its own: shell, jobs,
 * files, search, the working directory, skills, the repository's and the
 * user's instruction files, subagents, workflows, agent teams, goals, todos,
 * the web and MCP resources. A planner's start turns each off, and the
 * recordings show the model left with Ordewell's tools alone. A tool a later
 * dsh adds in a row this list does not name would run unasked under
 * `read-only` where it stays in the sandbox, so the profile's `minVersion`
 * names the version this list was read from.
 */
const TOOL_ROWS = [
  'tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-fs', 'tool-fs-search', 'tool-working-directory', 'tool-skill', 'skill-filesystem', 'agent-instructions',
  'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'tool-workflow', 'tool-agent-team', 'tool-goal', 'goal-round-driver', 'tool-todo', 'tool-web', 'mcp-resources',
];

/**
 * The instruction files dsh 0.2.2-rc.5 loads by default (its
 * `agent-instructions` row), in each directory from the repository's root
 * down to where it starts: the base files, then the local overlays.
 */
const LEVEL_FILES = ['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md'];

/**
 * dsh's instruction files, handed to a planner started outside the
 * repository (ADR-0028). dsh takes its MCP servers from its own config, never
 * a project's; its project skills (`.dsh/skills`, `.agents/skills`) and a
 * project `.env` are configuration a start outside the repository does not
 * reach.
 */
export const DEEPSEEK_HARNESS_REPO_CONFIG: RepoConfigReader = {
  instructions(workspace) {
    const files: InstructionFile[] = [];
    const at = { workspace, within: repoRoot(workspace) };
    for (const dir of repoLevels(workspace)) {
      for (const name of LEVEL_FILES) readInstruction(path.join(dir, name), at, files);
    }
    return files;
  },
  projectServers: () => NO_SERVERS,
};

/** dsh's own name for the tool a call is for: the title of the turn's report, which the request leaves out. */
const titleOf = ({ request, report }: AcpAskedCall): string | undefined => report?.title ?? request.title ?? undefined;

/**
 * dsh's own tools by the kind of call each is: dsh reports every call as
 * `other`, so a write or a command is refused by this kind on a restricted
 * start, whatever the envelope says of `other`.
 */
const KIND_OF_TOOL: Readonly<Record<string, string>> = { write: 'edit', edit: 'edit', bash: 'execute', pwsh: 'execute', job_kill: 'execute' };

/** dsh's tools that start another agent, hand one work or read what it did. */
const DELEGATION_TOOLS = ['subagent', 'subagent_fork', 'workflow', 'send_message', 'wait_agent', 'list_agents'];

/** The plan's mode as dsh's own permission preset; anything else is its default. */
const MODES = new Set(['workspace-write', 'danger-full-access']);

const DEEPSEEK_HARNESS_LIMITS: LimitMessages = {
  messages: [
    {
      means: 'funds',
      example: 'Insufficient Balance',
      says: /\bInsufficient Balance\b/i,
      source: 'https://api-docs.deepseek.com/quick_start/error_codes, 402',
    },
  ],
  none: 'DeepSeek\'s API sells a prepaid balance and names no quota that comes back; dsh passes any other provider\'s words through.',
};

/**
 * DeepSeek Harness over ACP (`dsh --profile acp`), checked against the
 * recordings in `__tests__/fixtures/acp/deepseek-harness/` (ADR-0060). It
 * runs writable tasks and plans, under the restricted start the planner
 * recordings show holding (R3); its `read-only` preset still runs reads and
 * commands unasked, so it runs no read-only task.
 */
export const DEEPSEEK_HARNESS_PROFILE: AcpProfile = {
  manifest: DEEPSEEK_HARNESS_MANIFEST,
  limits: DEEPSEEK_HARNESS_LIMITS,
  args: DEEPSEEK_HARNESS_ACP_ARGS,
  // On every start, a planner's and a task's alike, whatever the key route hands.
  env: DEEPSEEK_HARNESS_TELEMETRY_OFF,
  // The version the recordings were made on. dsh's `agentInfo` names its ACP
  // package (0.0.1), not dsh, so only discovery's `--version` holds the floor.
  minVersion: '0.2.2-rc.5',
  version: { from: 'cli' },
  // No `_meta` slot and no file route for instructions outside the start
  // directory, so the contract rides in the first prompt.
  instructions: { kind: 'prompt' },
  // No ACP modes and no mode flag: the preset is a variable.
  mode: {
    kind: 'env',
    env: (flags) => ({ DSH_PERMISSION_MODE: MODES.has(flags.permissionMode) ? flags.permissionMode : 'workspace-write' }),
  },
  keyRoute: DSH_KEY_ROUTE,
  // The model option's values are dsh's JSON pairs, and the route the key is
  // for exists only through the patch, so the model goes in the patch and the
  // option is neither set nor held.
  modelAtSpawn: true,
  // A permission request carries the call's id alone; the turn's report of
  // the same call names the tool in its title, `mcp__ordewell__<tool>` for
  // Ordewell's, and every call's kind is `other`.
  ordewellTool: (call) => {
    const title = titleOf(call);
    return title?.startsWith(ORDEWELL_PREFIX) ? title.slice(ORDEWELL_PREFIX.length) : null;
  },
  mcpTool: { none: 'A planner starts in a dsh home of its own, and dsh takes its servers only from there.' },
  toolName: (tool) => `${ORDEWELL_PREFIX}${tool}`,
  kindOf: (call) => KIND_OF_TOOL[titleOf(call) ?? ''],
  repoConfig: DEEPSEEK_HARNESS_REPO_CONFIG,
  // dsh has no flag that takes a tool away, and `read-only` alone does not
  // hold: its reads and shell run unasked inside the sandbox, and nothing
  // asks before a subagent. So a restricted start turns every tool row off by
  // patch, holds the `read-only` preset, starts in a private directory (dsh
  // loads the instruction files from the repository's root down to there, its
  // skills and a `.env`), and moves dsh's home and the shared agents home,
  // so neither the user's patches and plugins nor their skills load. Its
  // sessions go with the home, so a respawned planner picks up from its
  // transcript.
  restricted: {
    args: [],
    env: { DSH_PERMISSION_MODE: 'read-only' },
    privateCwd: true,
    configDirs: ['DSH_HOME', 'DSH_AGENTS_HOME'],
    files: [{ fileName: DSH_RESTRICT_PATCH, render: () => `# Written by Ordewell for a planner's start of DeepSeek Harness (ADR-0060, R3).\n${disabled(TOOL_ROWS)}`, pass: { flag: '--patch' } }],
  },
  delegation: { tools: DELEGATION_TOOLS, toolOf: (call) => titleOf(call) ?? null },
  roles: { plans: true, readOnly: false },
};
