import * as path from 'path';
import type { AiProvider } from '../../interfaces/IConfig';
import { DEEPSEEK_HARNESS_ACP_ARGS, DEEPSEEK_HARNESS_MANIFEST, DEEPSEEK_HARNESS_TELEMETRY_OFF } from '../../plugins/builtin/deepseek-harness.manifest';
import { VENDORS } from '../apiProviders';
import { ORDEWELL_MCP_SERVER_NAME } from '../mcp/clientConfig';
import type { AcpAskedCall, AcpKeyEndpoint, AcpKeyRoute, AcpProfile } from './acpProfiles';
import { NO_SERVERS, readInstruction, repoLevels, repoRoot, type InstructionFile, type RepoConfigReader } from './repoConfig';

/** dsh names an MCP tool `mcp__<server>__<tool>` in its reports and to the model. */
const ORDEWELL_PREFIX = `mcp__${ORDEWELL_MCP_SERVER_NAME}__`;

/**
 * The route each of Ordewell's vendors is mounted as, in dsh's pi-ai adapter:
 * the route's name, the variable its key is read from, the model a start
 * runs when nobody named one, the routes of dsh's own whose model ids are
 * this route's too (its `deepseek-official` serves the same DeepSeek models),
 * and the routes whose model ids this route serves under a prefix of its own.
 */
interface DshRoute {
  provider: string;
  keyEnv: string;
  defaultModel: string;
  sameModels: readonly string[];
  prefixedModels?: Readonly<Record<string, string>>;
}

const ROUTES: Partial<Record<AiProvider, DshRoute>> = {
  deepseek: { provider: 'deepseek', keyEnv: VENDORS.deepseek.apiKeyEnvVar, defaultModel: 'deepseek-flash', sameModels: ['deepseek', 'deepseek-official'] },
  openrouter: { provider: 'openrouter', keyEnv: VENDORS.openrouter.apiKeyEnvVar, defaultModel: 'deepseek/deepseek-v4-flash', sameModels: ['openrouter'],
    // Discovery asks dsh with no key, on its own routes, so it lists DeepSeek's
    // models as `deepseek-official` pairs; OpenRouter serves them as `deepseek/<id>`.
    prefixedModels: { 'deepseek-official': 'deepseek/', deepseek: 'deepseek/' } },
};

/** The patch a start that hands a key is given, by `--patch`, applied after every profile and home patch of dsh's. */
export const DSH_ROUTE_PATCH = 'dsh-route.patch.yml';
/** The patch a planner's start is given after it, taking dsh's own tools away. */
export const DSH_RESTRICT_PATCH = 'dsh-restrict.patch.yml';

/**
 * dsh 0.2.2-rc.5's rows that send what a session holds anywhere but the
 * route Ordewell pins: its OpenTelemetry export (feedback by default), the
 * session-log upload that rides on DeepSeek's own API requests, and every
 * route and tool of DeepSeek's that reads `DEEPSEEK_API_KEY` itself (the
 * official route and its web search, which speak to DeepSeek's Anthropic
 * root, not the endpoint Ordewell reaches DeepSeek at) or a DeepSeek account.
 * A live run with all five off, through a proxy logging each host, reached
 * `openrouter.ai` alone.
 */
const ROWS_OFF = ['session-telemetry-otel', 'session-log-deepseek', 'llm-deepseek', 'llm-deepseek-account', 'web-search-deepseek'];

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

const disabled = (rows: readonly string[]): string => rows.map((id) => `- id: ${id}\n  disabled: true\n`).join('');

/**
 * The model a start runs on: the plan's, as discovery lists it (dsh's JSON
 * pair of route and model) or as a bare id, else the route's default. A pair
 * of a route of dsh's own that the key's route serves is named as that route
 * names it (DeepSeek's on OpenRouter); one of any other route is refused: dsh would send its
 * request where Ordewell holds no key.
 */
export function dshModel(route: DshRoute, named: string | undefined): string {
  if (!named) return route.defaultModel;
  let pair: unknown;
  try { pair = JSON.parse(named); } catch { return named; }
  if (!Array.isArray(pair) || pair.length !== 2 || !pair.every((part) => typeof part === 'string')) return named;
  const [provider, model] = pair as [string, string];
  if (route.sameModels.includes(provider)) return model;
  const prefix = route.prefixedModels?.[provider];
  if (prefix !== undefined) return `${prefix}${model}`;
  throw new Error(`DeepSeek Harness's model ${model} is on its ${provider} route, and the key Ordewell holds is for ${route.provider}: pick a ${route.provider} model, or none for ${route.defaultModel}.`);
}

/**
 * The patch that mounts the one route the key is for at the endpoint Ordewell
 * reaches that vendor at, runs the session on it, and turns off every row
 * that would carry the session elsewhere. It names the variable the key is
 * in, never the key.
 */
function routePatch(_dir: string, endpoint?: AcpKeyEndpoint): string {
  const route = endpoint && ROUTES[endpoint.vendor];
  if (!endpoint || !route) throw new Error('DeepSeek Harness is started on a route only with a key Ordewell hands it.');
  const model = JSON.stringify(dshModel(route, endpoint.model));
  const session = `  config:\n    provider: ${route.provider}\n    model: ${model}\n`;
  return '# Written by Ordewell for one start of DeepSeek Harness (ADR-0060, R9).\n'
    + `- id: llm-pi-ai\n  config:\n    providers:\n      ${route.provider}:\n        apiKeyEnv: ${route.keyEnv}\n        baseURL: ${JSON.stringify(endpoint.baseUrl)}\n`
    + `- id: acp\n${session}`
    + `- id: agent-default-model\n${session}`
    + disabled(ROWS_OFF);
}

/**
 * The key saved in Ordewell, handed to dsh's pi-ai adapter on the one route it
 * is for (ADR-0060, R9). dsh reads no variable that chooses its route, so the
 * route always hands one; without one Ordewell does not start dsh at all,
 * since only the patch turns the session-log upload off and pins the route.
 */
const KEY_ROUTE: AcpKeyRoute = {
  userVariables: [],
  reaches: (vendor) => ROUTES[vendor] !== undefined,
  env: (key, endpoint) => ({ [ROUTES[endpoint.vendor]!.keyEnv]: key }),
  files: [{ fileName: DSH_ROUTE_PATCH, render: routePatch, pass: { flag: '--patch' } }],
  telemetryOff: { env: DEEPSEEK_HARNESS_TELEMETRY_OFF, files: [DSH_ROUTE_PATCH] },
  withoutKey: () => 'DeepSeek Harness runs in Ordewell only on a DeepSeek or OpenRouter key saved in Ordewell (/key-set): Ordewell hands it that key on a route it pins, with dsh\'s telemetry and session-log upload off, which its own sign-in would leave on.',
};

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

/**
 * DeepSeek Harness over ACP (`dsh --profile acp`), checked against the
 * recordings in `__tests__/fixtures/acp/deepseek-harness/` (ADR-0060). It
 * runs writable tasks and plans, under the restricted start the planner
 * recordings show holding (R3); its `read-only` preset still runs reads and
 * commands unasked, so it runs no read-only task.
 */
export const DEEPSEEK_HARNESS_PROFILE: AcpProfile = {
  manifest: DEEPSEEK_HARNESS_MANIFEST,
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
  keyRoute: KEY_ROUTE,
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
