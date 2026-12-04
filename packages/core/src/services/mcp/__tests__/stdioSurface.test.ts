import { PassThrough } from 'stream';
import { describe, expect, it } from 'vitest';
import { serveStdioMcp } from '../surface';
import type { McpTool } from '../tools';

interface Handler { greet(name: string): string }

const TOOLS: McpTool<Handler>[] = [
  {
    name: 'greet',
    description: 'Says hello.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
    annotations: { readOnlyHint: true },
    call: async (h, args) => ({ text: h.greet(String((args as { name?: unknown }).name)) }),
  },
  {
    name: 'explode',
    description: 'Throws.',
    inputSchema: { type: 'object' },
    call: async () => { throw new Error('the daemon went away'); },
  },
];

/** A client on the other end of the pipes: one JSON-RPC message per line each way. */
function connect() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const lines: string[] = [];
  let buffered = '';
  stdout.on('data', (chunk: Buffer) => {
    buffered += chunk.toString();
    const parts = buffered.split('\n');
    buffered = parts.pop()!;
    lines.push(...parts);
  });
  const served = serveStdioMcp({ version: '9.9.9', tools: TOOLS, handler: { greet: (name) => `hello ${name}` }, stdin, stdout });
  let id = 0;
  const request = async (method: string, params: unknown = {}) => {
    const at = ++id;
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: at, method, params })}\n`);
    for (let i = 0; i < 200; i++) {
      const found = lines.map((l) => JSON.parse(l)).find((m) => m.id === at);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`no reply to ${method}`);
  };
  return { stdin, lines, served, request };
}

describe('serveStdioMcp (ADR-0083)', () => {
  it('names itself ordewell-plans, lists its tools, and answers a call', async () => {
    const client = connect();
    const init = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    expect(init.result.serverInfo).toEqual({ name: 'ordewell-plans', version: '9.9.9' });

    const list = await client.request('tools/list');
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(['greet', 'explode']);
    expect(list.result.tools[0].annotations).toEqual({ readOnlyHint: true });

    const call = await client.request('tools/call', { name: 'greet', arguments: { name: 'Ada' } });
    expect(call.result).toEqual({ content: [{ type: 'text', text: 'hello Ada' }], isError: false });
    client.stdin.end();
    await client.served;
  });

  it('answers an unknown tool and a throwing one with an error reply, never a broken stream', async () => {
    const client = connect();
    const unknown = await client.request('tools/call', { name: 'run_plan', arguments: {} });
    expect(unknown.result.isError).toBe(true);
    expect(unknown.result.content[0].text).toBe('Unknown tool: run_plan. This server has greet, explode.');

    const thrown = await client.request('tools/call', { name: 'explode', arguments: {} });
    expect(thrown.result).toEqual({ content: [{ type: 'text', text: 'the daemon went away' }], isError: true });
    // Every line it wrote is a JSON-RPC message.
    for (const line of client.lines) expect(JSON.parse(line).jsonrpc).toBe('2.0');
    client.stdin.end();
    await client.served;
  });
});
