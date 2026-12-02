import { GOOSE_ACP_ARGS, GOOSE_MANIFEST } from '../../plugins/builtin/goose.manifest';
import { ORDEWELL_MCP_SERVER_NAME } from '../mcp/clientConfig';
import type { AcpProfile } from './acpProfiles';
import type { AcpToolCall } from './acpSchema';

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

/**
 * goose over ACP (`goose acp`), checked against the recordings in
 * `__tests__/fixtures/acp/goose/` (ADR-0060). It runs writable tasks only:
 * no recording yet shows its own write and shell tools taken away under
 * ACP, so it claims no role (R3).
 */
export const GOOSE_PROFILE: AcpProfile = {
  manifest: GOOSE_MANIFEST,
  args: GOOSE_ACP_ARGS,
  // The version the recordings were made on.
  minVersion: '1.57.0',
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
  toolName: (tool) => `${SERVER_PREFIX}${tool}`,
};
