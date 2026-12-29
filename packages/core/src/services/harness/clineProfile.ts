import { CLINE_ACP_ARGS, CLINE_ACP_ENV, CLINE_KEY_ROUTE, CLINE_MANIFEST } from '../../plugins/builtin/cline.manifest';
import { ORDEWELL_MCP_SERVER_NAME } from '../mcp/clientConfig';
import type { AcpAskedCall, AcpProfile } from './acpProfiles';
import { CLINE_GLOBAL_SETTINGS, clineGlobalSettings } from './clineKeyRoute';
import { isRecord } from './repoConfig';
import { resetAfter, type LimitMessages } from './limitMessages';

/**
 * Cline 3.0.74's tool that starts an agent with instructions the model writes.
 * Its ACP start turns it on with no switch to turn it off, but the
 * `disabledTools` global setting takes it out of the session's tools by name,
 * as every tool there is filtered by that list (checked in 3.0.74's bundle:
 * `disabledTools` is in its global settings schema, and the session's tools
 * are filtered through it before the model is shown them).
 */
const SPAWN_AGENT = 'spawn_agent';

/**
 * Cline names the tool of each agent it finds configured `subagent_<name>`,
 * the name drawn from the config's own frontmatter, so no list can name them
 * ahead of it: a call of one is refused by the prefix. A restricted start runs
 * in a directory of its own, so it finds none of the workspace's
 * `.cline/agents`, only the user's own under CLINE_DIR (ADR-0026).
 */
const SUBAGENT_PREFIX = 'subagent_';

/** Cline names an MCP tool `<server>__<tool>`, in what it shows the model and in the title of its requests. */
const SERVER_PREFIX = `${ORDEWELL_MCP_SERVER_NAME}__`;

const CLINE_LIMITS: LimitMessages = {
  messages: [
    {
      means: 'usage-limit',
      example: 'You have reached your weekly Clinepass limit. The limit resets in 7d, please try again later.',
      says: /\byou have reached your [\w-]+ clinepass limit\b/i,
      source: 'https://github.com/cline/cline/pull/12179 and the cline binary, 3.0.74',
    },
    {
      means: 'usage-limit',
      example: 'Error 429: Daily free limit reached on model stepfun/step-3.7-flash.',
      says: /\bfree limit reached on model\b/i,
      source: 'https://github.com/cline/cline/issues/11976 and the cline binary, 3.0.74',
    },
    {
      means: 'funds',
      example: 'Insufficient balance. Your Cline Credits balance is $-0.34',
      says: /\bInsufficient balance\. Your Cline Credits balance\b/i,
      source: 'https://github.com/cline/cline/issues/10257',
    },
    {
      means: 'plan',
      example: 'No access to ClinePass subscription models yet. Subscribe to ClinePass, the low cost open weights model coding plan',
      says: /\bNo access to ClinePass subscription models yet\b/i,
      source: 'the cline binary, 3.0.74',
    },
  ],
};

const clineUsageLimitReset = resetAfter(/\b(?:limit resets|try again) in ([^,.\n]+)/gi);

/**
 * Cline's CLI over ACP (`cline --acp`), checked against the recordings in
 * `__tests__/fixtures/acp/cline/` (ADR-0060).
 *
 * It plans and runs read-only tasks, as `planner.jsonl` and `planner-task.jsonl`
 * show of one start: it planned through Ordewell's tools, the task it planned
 * ran read-only, and its own edit and shell were refused (ADR-0060, R3). A
 * planner's goal turn is its attach check (ADR-0060, R5).
 */
export const CLINE_PROFILE: AcpProfile = {
  manifest: CLINE_MANIFEST,
  limits: CLINE_LIMITS,
  usageLimitReset: clineUsageLimitReset,
  args: CLINE_ACP_ARGS,
  // Discovery starts Cline with the same env and key (ADR-0060, R9).
  env: CLINE_ACP_ENV,
  keyRoute: CLINE_KEY_ROUTE,
  // The version the recordings were made on.
  minVersion: '3.0.74',
  // Cline advertises no HTTP MCP capability, so `session/new` cannot carry the
  // server; it reads its MCP servers from a settings file named in its env,
  // written into the attempt's private directory so the token is never on a
  // command line (ADR-0060, R4).
  mcpConfig: {
    kind: 'file',
    fileName: 'cline_mcp_settings.json',
    render: (mcp) =>
      JSON.stringify({ mcpServers: { [mcp.name]: { type: 'streamableHttp', url: mcp.url, headers: mcp.headers } } }, null, 2),
    pass: { env: 'CLINE_MCP_SETTINGS_PATH' },
  },
  // Cline connects to its MCP servers only once the first prompt is running,
  // so the attach is judged on that turn (ADR-0060, R5).
  attach: 'firstTurn',
  // Cline has no instruction file or `_meta` slot that an ACP start reads, so
  // the contract rides in the first prompt, as the task's own words.
  instructions: { kind: 'prompt' },
  // `--auto-approve` is Cline's only permission switch and defaults to true,
  // so it is passed on every start: a person's approval is never left to
  // Cline's default (ADR-0001).
  mode: { kind: 'args', args: (flags) => ['--auto-approve', flags.permissionMode === 'autoApprove' ? 'true' : 'false'] },
  // Only a call whose title names a tool of the server named `ordewell`
  // matches. The kind is not read: Cline gives `other` to its own edits and
  // to MCP calls alike.
  ordewellTool: (call) => {
    const name = titledTool(call);
    return name?.startsWith(SERVER_PREFIX) ? name.slice(SERVER_PREFIX.length) : null;
  },
  mcpTool: { none: 'Every start reads its servers from the settings file Ordewell hands it, which names Ordewell alone.' },
  toolName: (tool) => `${SERVER_PREFIX}${tool}`,
  // Cline's read_files names its files only in the model's arguments
  // (`{ files: [{ path, start_line, end_line }] }`), never as a location, as
  // the read-only recording shows. Cline reads the first shape of its input
  // union that validates and drops the keys that shape does not name, so a
  // shape judged here that Cline would reject (a range that is not a positive
  // integer, say) leaves a later key such as `paths` to be read instead. Only
  // the two shapes Cline's union tries first are judged, exactly; any other
  // input makes the whole call one with no path to judge, which is refused.
  askedPaths: ({ rawInput }) => {
    if (!isRecord(rawInput)) return [];
    if (Object.keys(rawInput).length === 1 && Array.isArray(rawInput.files)) {
      const paths = rawInput.files.map(readRequestPath);
      return paths.every((path): path is string => path !== null) ? paths : [];
    }
    const path = readRequestPath(rawInput);
    return path === null ? [] : [path];
  },
  // Cline has no allow or deny list for its edits and commands, so what keeps
  // a read-only task or a planner from writing is that it asks: with `--auto-approve false`
  // every edit and command is a request, which is refused, as the read-only
  // and planner recordings show, and nothing reaches the worktree. Cline runs
  // the hooks in `.clinerules/hooks/` of the directory it starts in, and
  // CLINE_DIR does not keep them out; started in a directory of its own, it
  // runs none (ADR-0028). Its global settings name the one tool it can be
  // told to leave out, spawn_agent, which no other switch turns off (ADR-0026).
  // They replace the key route's, so they keep its telemetry off.
  restricted: {
    args: ['--auto-approve', 'false'],
    privateCwd: true,
    files: [{
      fileName: CLINE_GLOBAL_SETTINGS,
      render: (_dir, endpoint) => clineGlobalSettings({ keyHanded: endpoint !== undefined, withoutTools: [SPAWN_AGENT] }),
      pass: { env: 'CLINE_GLOBAL_SETTINGS_PATH' },
    }],
    telemetryOff: [CLINE_GLOBAL_SETTINGS],
  },
  // A call of one that got through anyway is refused by the tool its title
  // names: Cline sends spawn_agent as kind `think`, titled
  // `spawn_agent: <task>`.
  delegation: {
    tools: [SPAWN_AGENT, SUBAGENT_PREFIX],
    toolOf: (call) => {
      const name = titledTool(call);
      return name?.startsWith(SUBAGENT_PREFIX) ? SUBAGENT_PREFIX : name;
    },
  },
  roles: { plans: true, readOnly: true },
};

/**
 * The tool a request's title names: `<tool>` or `<tool>: <summary>`, the
 * summary drawn from the model's arguments. A tool's name has no colon, so
 * only the text before the first one is read.
 */
function titledTool({ request }: AcpAskedCall): string | null {
  const title = request.title;
  if (typeof title !== 'string') return null;
  const separator = title.indexOf(':');
  return separator === -1 ? title : title.slice(0, separator);
}

const READ_REQUEST_KEYS = ['path', 'start_line', 'end_line'];

/**
 * The path of one `{ path, start_line?, end_line? }` request, or null when it
 * is anything Cline's own request shape would refuse. Cline coerces a range
 * written as a string; refusing one here only refuses more.
 */
function readRequestPath(entry: unknown): string | null {
  if (!isRecord(entry) || !Object.keys(entry).every((key) => READ_REQUEST_KEYS.includes(key))) return null;
  const { path, start_line, end_line } = entry;
  return typeof path === 'string' && isLineBound(start_line) && isLineBound(end_line) ? path : null;
}

function isLineBound(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
}
