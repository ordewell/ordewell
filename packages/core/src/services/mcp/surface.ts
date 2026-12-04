import type { Readable, Writable } from 'stream';
import { Server as McpProtocolServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema, ErrorCode, GetPromptRequestSchema, ListPromptsRequestSchema, ListToolsRequestSchema, McpError,
} from '@modelcontextprotocol/sdk/types.js';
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

/**
 * Well inside the 60 seconds after which Claude Desktop and TypeScript-SDK
 * clients drop a call, for those that reset that clock on progress.
 */
const SURFACE_HEARTBEAT_MS = 10_000;

export type McpSurfaceToolName = (typeof MCP_SURFACE_TOOL_NAMES)[number];

/**
 * A prompt a client shows as a command the user types (ADR-0083 S2): its text
 * is the user's own message, so it is where the user, not the model, asks for
 * a step.
 */
export interface McpPrompt {
  name: string;
  description: string;
  arguments: { name: string; description: string; required?: boolean }[];
  /** The user messages it becomes, from the arguments the user gave. */
  messages(args: Record<string, string>): string[];
}

export interface StdioSurfaceOptions<H> {
  version: string;
  tools: readonly McpTool<H>[];
  handler: H;
  prompts?: readonly McpPrompt[];
  /** How often a call that asked for progress and is still running says so. */
  heartbeatMs?: number;
  /** The process's own streams unless a test hands its own. */
  stdin?: Readable;
  stdout?: Writable;
}

/**
 * Serve `tools` over stdio until the client closes stdin. stdout carries the
 * JSON-RPC alone (ADR-0083 S5): a handler that throws answers with an
 * `isError` reply, never with text of its own on the stream.
 */
export async function serveStdioMcp<H>({ version, tools, handler, prompts = [], heartbeatMs = SURFACE_HEARTBEAT_MS, stdin, stdout }: StdioSurfaceOptions<H>): Promise<void> {
  const mcp = new McpProtocolServer({ name: MCP_SURFACE_KEY, version }, { capabilities: { tools: {}, ...(prompts.length > 0 ? { prompts: {} } : {}) } });
  mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: toolListing(tools) }));
  if (prompts.length > 0) {
    mcp.setRequestHandler(ListPromptsRequestSchema, () => ({ prompts: prompts.map(({ name, description, arguments: args }) => ({ name, description, arguments: args })) }));
    mcp.setRequestHandler(GetPromptRequestSchema, (request) => {
      const prompt = prompts.find((p) => p.name === request.params.name);
      if (!prompt) throw new McpError(ErrorCode.InvalidParams, `Unknown prompt: ${request.params.name}. This server has ${prompts.map((p) => p.name).join(', ')}.`);
      const given = request.params.arguments ?? {};
      return {
        description: prompt.description,
        messages: prompt.messages(given).map((text) => ({ role: 'user' as const, content: { type: 'text' as const, text } })),
      };
    });
  }
  mcp.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const reply = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], isError });
    const tool = tools.find((t) => t.name === request.params.name);
    if (!tool) return reply(`Unknown tool: ${request.params.name}. This server has ${tools.map((t) => t.name).join(', ')}.`, true);
    // As serveTools does for runners: a client that resets its deadline on progress keeps a long-poll alive. The SDK aborts `extra.signal` on the client's cancel.
    const progressToken = request.params._meta?.progressToken;
    let beats = 0;
    const heartbeat = progressToken === undefined ? undefined : setInterval(() => {
      beats += 1;
      extra.sendNotification({ method: 'notifications/progress', params: { progressToken, progress: beats } }).catch(() => undefined);
    }, heartbeatMs);
    try {
      const result = await tool.call(handler, request.params.arguments ?? {}, { signal: extra.signal });
      return reply(result.text, result.isError ?? false);
    } catch (err) {
      return reply(err instanceof Error ? err.message : String(err), true);
    } finally {
      clearInterval(heartbeat);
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
