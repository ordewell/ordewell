import { MCP_SURFACE_SERVER_NAME, ORDEWELL_MCP_SERVER_NAME } from '../mcp/clientConfig';
import type { PlannerAsk } from './AgentAdapter';
import type { AcpMcpReading, AcpProfile } from './acpProfiles';
import type { AcpToolCall } from './acpSchema';
import { isRecord } from './repoConfig';

/** The refusals of an MCP call the person is never asked about, each said to the model in place of the refusal its kind would get. */
export const MCP_REFUSED = {
  unclear: 'This MCP call was not put to the person: which server and tool it is for cannot be told for certain from the agent\'s request. Continue without it.',
  unshown: 'This MCP call was not put to the person: the agent\'s request does not show its arguments. Continue without it.',
  ordewells: 'This MCP server carries Ordewell\'s own name, so its tools are off here. Use the Ordewell tools you were given.',
} as const;

const letters = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Whether a server's name reads as Ordewell's: the user's own `ordewell mcp`,
 * which stays off in a planner (ADR-0083 S4.3), or the server of this start,
 * whose calls are allowed by exact name before anything here is asked. Loosely,
 * since an agent may write a name its own way, or leave it to the model.
 */
function namesOrdewell(server: string): boolean {
  const name = letters(server);
  return name === letters(ORDEWELL_MCP_SERVER_NAME) || name.includes(letters(MCP_SURFACE_SERVER_NAME));
}

/**
 * A call to one of the user's own MCP servers as the envelope decides it
 * (ADR-0026), from what the profile reads: scoped as Claude Code and Codex
 * name an MCP tool, so a grant reads the same whichever runner asked.
 * Undefined for a call the profile does not read as one.
 */
export function acpMcpAsk(call: AcpToolCall, reading: AcpMcpReading | null): PlannerAsk | undefined {
  if (!reading) return undefined;
  if ('refused' in reading) return { kind: 'other', note: reading.refused };
  const { server, tool } = reading;
  if (namesOrdewell(server)) return { kind: 'other', note: MCP_REFUSED.ordewells };
  // The card shows the arguments from here, and would show none for a call that has some.
  if (!isRecord(call.rawInput)) return { kind: 'other', note: MCP_REFUSED.unshown };
  return { kind: 'mcp', scope: `mcp__${server}__${tool}`, tool, server };
}

/** What the profile reads of a call, null for a profile that says why it reads none. */
export function readMcpCall(profile: Pick<AcpProfile, 'mcpTool'>, request: AcpToolCall, report?: AcpToolCall): AcpMcpReading | null {
  return typeof profile.mcpTool === 'function' ? profile.mcpTool(report ? { request, report } : { request }) : null;
}
