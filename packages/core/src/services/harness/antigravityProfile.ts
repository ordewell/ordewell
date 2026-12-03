import { ANTIGRAVITY_ACP_ARGS, ANTIGRAVITY_CLI_MANIFEST } from '../../plugins/builtin/antigravity-cli.manifest';
import { ORDEWELL_MCP_SERVER_NAME } from '../mcp/clientConfig';
import type { AcpProfile } from './acpProfiles';
import type { AcpToolCall } from './acpSchema';

/** agy names an MCP tool `mcp_<server>_<tool>`, in what it shows the model and in its reports. */
const SERVER_PREFIX = `mcp_${ORDEWELL_MCP_SERVER_NAME}_`;

/** The tool name agy puts on a call, in a top-level `name` field ACP does not define. */
function calledName(call: AcpToolCall | undefined): string | null {
  const name = (call as Record<string, unknown> | undefined)?.name;
  return typeof name === 'string' ? name : null;
}

/**
 * Antigravity CLI over ACP (`agy acp`), checked against the recordings in
 * `__tests__/fixtures/acp/antigravity-cli/` (ADR-0060). It runs writable
 * tasks only: no recording shows its own write and shell tools taken away,
 * its subagents withheld or its user's permission rules set aside under ACP,
 * so it claims no role (R3).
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
};
