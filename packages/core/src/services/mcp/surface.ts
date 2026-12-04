import type { Readable, Writable } from 'stream';
import { Server as McpProtocolServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { toolListing, type McpTool } from './tools';

/**
 * `ordewell mcp`, the MCP surface any MCP client adds (ADR-0083): a client of
 * the daemon over stdio, never ADR-0022's server, so none of this carries a
 * token or reaches a runner.
 */

/** The key users add it under and the registry lists (ADR-0083 S1): never `ordewell`, nor under `ordewell_` or `ordewell__`. */
export const MCP_SURFACE_KEY = 'ordewell-plans';

/** Every tool the surface may serve (ADR-0083 S2); none is an Ordewell tool's name. */
export const MCP_SURFACE_TOOL_NAMES = ['start_plan', 'plan_status', 'list_sessions', 'plan_result', 'run_status', 'task_result', 'how_to_run'] as const;

export type McpSurfaceToolName = (typeof MCP_SURFACE_TOOL_NAMES)[number];

export interface StdioSurfaceOptions<H> {
  version: string;
  tools: readonly McpTool<H>[];
  handler: H;
  /** The process's own streams unless a test hands its own. */
  stdin?: Readable;
  stdout?: Writable;
}

/**
 * Serve `tools` over stdio until the client closes stdin. stdout carries the
 * JSON-RPC alone (ADR-0083 S5): a handler that throws answers with an
 * `isError` reply, never with text of its own on the stream.
 */
export async function serveStdioMcp<H>({ version, tools, handler, stdin, stdout }: StdioSurfaceOptions<H>): Promise<void> {
  const mcp = new McpProtocolServer({ name: MCP_SURFACE_KEY, version }, { capabilities: { tools: {} } });
  mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: toolListing(tools) }));
  mcp.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const reply = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], isError });
    const tool = tools.find((t) => t.name === request.params.name);
    if (!tool) return reply(`Unknown tool: ${request.params.name}. This server has ${tools.map((t) => t.name).join(', ')}.`, true);
    try {
      const result = await tool.call(handler, request.params.arguments ?? {}, { signal: extra.signal });
      return reply(result.text, result.isError ?? false);
    } catch (err) {
      return reply(err instanceof Error ? err.message : String(err), true);
    }
  });
  const closed = new Promise<void>((resolve) => {
    mcp.onclose = () => resolve();
  });
  const transport = new StdioServerTransport(stdin, stdout);
  // The SDK's transport leaves stdin open at its end; the client closing it is the session's end.
  (stdin ?? process.stdin).once('end', () => void mcp.close());
  await mcp.connect(transport);
  await closed;
}
