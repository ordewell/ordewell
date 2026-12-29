import { join } from 'path';
import { GOOSE_ACP_ARGS, GOOSE_MANIFEST } from '../../plugins/builtin/goose.manifest';
import { ORDEWELL_MCP_SERVER_NAME } from '../mcp/clientConfig';
import type { AcpProfile } from './acpProfiles';
import type { AcpToolCall } from './acpSchema';
import { GOOSE_HOME, GOOSE_KEY_ROUTE, gooseUserConfigFile } from './gooseKeyRoute';
import { GOOSE_REPO_CONFIG } from './gooseRepoConfig';
import { readText } from './repoConfig';
import type { LimitMessages } from './limitMessages';

/** goose names an MCP tool `<extension>__<tool>` in what it shows the model; the extension is the server's name. */
const SERVER_PREFIX = `${ORDEWELL_MCP_SERVER_NAME}__`;

/** The tool and the extension goose's report of a call names in `_meta.goose.toolCall`. */
function gooseTool(call: AcpToolCall | undefined): { toolName: string; extensionName: string } | null {
  const goose = record(call?._meta)?.goose;
  const toolCall = record(record(goose)?.toolCall);
  const { toolName, extensionName } = toolCall ?? {};
  return typeof toolName === 'string' && typeof extensionName === 'string' ? { toolName, extensionName } : null;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export { gooseUserConfigFile };

/**
 * goose 1.57.0's bundled extensions (`fixtures/acp/goose/bundled-extensions.txt`),
 * each turned off in a restricted start's config: `developer` holds its write,
 * edit and shell, `summon` its subagents, `extensionmanager` turns on any
 * other, and `scheduler` and `apps` run work of their own. Ordewell's server
 * reaches goose in `session/new` and is not among them. An extension a later
 * goose bundles and this list does not name still asks in approve, and is
 * refused as `other`.
 */
const BUNDLED_EXTENSIONS = ['analyze', 'apps', 'chatrecall', 'code_execution', 'developer', 'extensionmanager', 'scheduler', 'skills', 'summarize', 'summon', 'todo', 'tom'];

/**
 * A restricted start's own config: the user's provider and model, which are
 * what sign goose in and are no secret (its keys stay in the keychain or the
 * environment), copied line for line; approve; and every bundled extension
 * off. Nothing else of the user's config is read, so neither their
 * extensions nor their mode come along, and their `permission.yaml`, which
 * may allow a write or a command for good, is not in this home at all.
 */
function restrictedConfig(): string {
  const own = readText(gooseUserConfigFile(), 64 * 1024) ?? '';
  const signIn = own.split(/\r?\n/).filter((line) => /^GOOSE_(?:PROVIDER|MODEL):[ \t]*\S/.test(line));
  const extensions = BUNDLED_EXTENSIONS.map((name) => `  ${name}:\n    enabled: false\n    type: platform\n    name: ${name}\n    bundled: true\n`);
  return [...signIn, 'GOOSE_MODE: approve', 'extensions:', extensions.join('')].join('\n');
}

/**
 * goose's own tools by the kind of call each is, read from the turn's report:
 * goose asks about every call as `other`, so a write or a command is refused
 * by this kind on a restricted start, whatever the envelope says of `other`.
 */
const KIND_OF_TOOL: Readonly<Record<string, string>> = { write: 'edit', edit: 'edit', shell: 'execute' };

/** summon's subagent and knowledge tools, and the extension manager's switch, which would turn another on. */
const DELEGATION_TOOLS = ['delegate', 'load', 'extensionmanager__manage_extensions'];

const GOOSE_LIMITS: LimitMessages = {
  messages: [
    {
      means: 'funds',
      example: 'Credits exhausted: {details}',
      says: /\bCredits exhausted\b/,
      source: 'goose 1.57.0, goose-provider-types/src/errors.rs',
    },
  ],
  none: 'goose words every 429 "Rate limit exceeded: …" with its provider\'s own details, quota and throttle alike, so only the shared words read it.',
};

/**
 * goose over ACP (`goose acp`), checked against the recordings in
 * `__tests__/fixtures/acp/goose/` (ADR-0060). It plans, under the restricted
 * start the planner recordings show holding (R3); it has no read-only mode,
 * so it runs no read-only task.
 */
export const GOOSE_PROFILE: AcpProfile = {
  manifest: GOOSE_MANIFEST,
  limits: GOOSE_LIMITS,
  args: GOOSE_ACP_ARGS,
  // The version the recordings were made on.
  minVersion: '1.57.0',
  // Ordewell's OpenRouter key, only for a goose with no provider of its own (R9).
  keyRoute: GOOSE_KEY_ROUTE,
  signInRoute: { provider: 'openrouter' },
  usage: { from: 'last-call' },
  // goose has no instruction file it can be pointed at outside the
  // directory it starts in, nor a `_meta` slot for one, so the contract
  // rides in the first prompt, as the task's own words.
  instructions: { kind: 'prompt' },
  // goose offers its mode as a config option, which the adapter sets by that
  // id and checks the answer of; the plan's mode is goose's own mode id.
  mode: { kind: 'session-mode' },
  // The request names neither the tool nor its extension: its title is
  // goose's own words for the call (`ordewell: task complete`, `write ·
  // hello.txt`) and its kind is `other` for every call. The turn's report of
  // the same call names both in `_meta.goose.toolCall`, an MCP tool as
  // `<extension>__<tool>` on the extension named after its server, so only
  // a call goose puts on the extension `ordewell` is Ordewell's.
  ordewellTool: ({ report }) => {
    const tool = gooseTool(report);
    return tool?.extensionName === ORDEWELL_MCP_SERVER_NAME && tool.toolName.startsWith(SERVER_PREFIX) ? tool.toolName.slice(SERVER_PREFIX.length) : null;
  },
  mcpTool: { none: 'A planner starts in a goose home of its own, where none of the extensions the user set up are.' },
  toolName: (tool) => `${SERVER_PREFIX}${tool}`,
  kindOf: ({ report }) => {
    const tool = gooseTool(report);
    return tool?.extensionName === 'developer' ? KIND_OF_TOOL[tool.toolName] : undefined;
  },
  // A planner is started outside the repository, so goose loads none of its
  // hints, skills or recipes; the hints reach the planner as text instead (ADR-0028).
  repoConfig: GOOSE_REPO_CONFIG,
  // goose has no flag that takes a tool away, and approve alone is not enough:
  // a tool its `permission.yaml` allows for good runs unasked, as the probe
  // saw a write and a command do. So a restricted start gets a home of its
  // own, whose config turns every bundled extension off and holds approve;
  // GOOSE_MODE puts approve on from the first instant, and the adapter holds
  // the session there. Whatever goose still asks about is `other`, which the
  // envelope refuses, and a write or command is refused by its kind too. The
  // home goes with the process, sessions included, so a later process cannot
  // load a planner's session and the planner picks up from its transcript.
  restricted: {
    args: [],
    env: { GOOSE_MODE: 'approve' },
    mode: 'approve',
    privateCwd: true,
    configDirs: [GOOSE_HOME],
    files: [{ fileName: join(GOOSE_HOME, 'config', 'config.yaml'), render: restrictedConfig }],
  },
  delegation: {
    tools: DELEGATION_TOOLS,
    toolOf: ({ report }) => gooseTool(report)?.toolName ?? null,
  },
  roles: { plans: true, readOnly: false },
};
