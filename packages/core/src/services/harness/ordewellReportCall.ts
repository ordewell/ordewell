import { ORDEWELL_MCP_SERVER_NAME as SERVER } from '../mcp/clientConfig';
import { TASK_COMPLETE_TOOL as TOOL } from '../mcp/tools';

/** A runner's tool call as its task log keeps it: `args` is JSON. */
export interface LoggedToolCall {
  name: string;
  id: string;
  args: string;
}

/**
 * Ordewell's report tool under the names runners log its calls by: Claude
 * Code's, Codex's and Pi's `mcp__<server>__<tool>`, OpenCode's
 * `<server>_<tool>`, Copilot's `<server>-<tool>`, Cline's `<server>__<tool>`
 * and Cursor's `<server>: <tool>`. The bare name is none of them: Codex shows
 * another server's tool by it.
 */
const NAMES: ReadonlySet<string> = new Set([`mcp__${SERVER}__${TOOL}`, `${SERVER}_${TOOL}`, `${SERVER}-${TOOL}`, `${SERVER}__${TOOL}`, `${SERVER}: ${TOOL}`]);

/** What Cursor titles every MCP call, whatever its server and tool. */
const CURSOR_MCP_CALL = 'MCP: tool';

/** Gemini's call id begins with the name it looked the tool up by, then `__`. */
const GEMINI_ID_PREFIX = `mcp_${SERVER}_${TOOL}__`;

/**
 * Whether a logged call is of Ordewell's own report tool: its server and its
 * tool together, exactly, in the form the runner logs, never a name that
 * merely ends the same way (ADR-0081). Any other call after a report voids it.
 *
 * Qwen logs every call `ToolCall`, with the model's arguments alone, so its
 * report call is never told apart; it logs that call before running it.
 */
export function isOrdewellReportCall({ name, id, args }: LoggedToolCall): boolean {
  if (NAMES.has(name)) return true;
  // Cline titles a call with its arguments after the name: `<server>__<tool>: {...}`.
  const titled = name.indexOf(': ');
  if (titled >= 0 && name.slice(0, titled) === `${SERVER}__${TOOL}`) return true;
  // Gemini titles it with the model's own words, and Cursor's first title names no tool.
  if (id.startsWith(GEMINI_ID_PREFIX)) return true;
  return name === CURSOR_MCP_CALL && cursorCallsReport(args);
}

/** Cursor's own wrapper of the arguments names the server and the tool; the model's sit under `args`. */
function cursorCallsReport(args: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null) return false;
  const { providerIdentifier, toolName } = parsed as Record<string, unknown>;
  return providerIdentifier === SERVER && toolName === TOOL;
}
