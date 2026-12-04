import { PassThrough } from 'stream';
import { describe, expect, it, vi } from 'vitest';
import { serveStdioMcp, type McpPrompt } from '../surface';
import type { McpTool } from '../tools';

interface Handler { greet(name: string): string; aborted?: boolean }

const TOOLS: McpTool<Handler>[] = [
  {
    name: 'greet',
    description: 'Says hello.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
    annotations: { readOnlyHint: true },
    call: async (h, args) => ({ text: h.greet(String((args as { name?: unknown }).name)) }),
  },
  {
    name: 'wait',
    description: 'Waits until cancelled.',
    inputSchema: { type: 'object' },
    call: (h, _args, { signal }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => { h.aborted = true; resolve({ text: 'stopped' }); });
    }),
  },
  {
    name: 'explode',
    description: 'Throws.',
    inputSchema: { type: 'object' },
    call: async () => { throw new Error('the daemon went away'); },
  },
];

const PROMPTS: McpPrompt[] = [
  {
    name: 'plan',
    description: 'Plan a goal.',
    arguments: [{ name: 'goal', description: 'What to do.', required: true }],
    messages: (args) => [`Plan this: ${args.goal}`],
  },
];

/** A client on the other end of the pipes: one JSON-RPC message per line each way. */
function connect(options: { heartbeatMs?: number } = {}, handler: Handler = { greet: (name) => `hello ${name}` }) {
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
  const served = serveStdioMcp({ version: '9.9.9', tools: TOOLS, handler, prompts: PROMPTS, stdin, stdout, ...options });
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
  const notify = (method: string, params: unknown) => stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  const send = (method: string, params: unknown) => {
    const at = ++id;
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: at, method, params })}\n`);
    return at;
  };
  return { stdin, lines, served, request, notify, send };
}

describe('serveStdioMcp (ADR-0083)', () => {
  it('names itself ordewell-plans, lists its tools, and answers a call', async () => {
    const client = connect();
    const init = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    expect(init.result.serverInfo).toEqual({ name: 'ordewell-plans', version: '9.9.9' });

    const list = await client.request('tools/list');
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(['greet', 'wait', 'explode']);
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
    expect(unknown.result.content[0].text).toBe('Unknown tool: run_plan. This server has greet, wait, explode.');

    const thrown = await client.request('tools/call', { name: 'explode', arguments: {} });
    expect(thrown.result).toEqual({ content: [{ type: 'text', text: 'the daemon went away' }], isError: true });
    // Every line it wrote is a JSON-RPC message.
    for (const line of client.lines) expect(JSON.parse(line).jsonrpc).toBe('2.0');
    client.stdin.end();
    await client.served;
  });

  it('lists its prompts and fills one in as a user message', async () => {
    const client = connect();
    const init = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    expect(init.result.capabilities.prompts).toEqual({});
    const list = await client.request('prompts/list');
    expect(list.result.prompts).toEqual([{ name: 'plan', description: 'Plan a goal.', arguments: [{ name: 'goal', description: 'What to do.', required: true }] }]);
    const got = await client.request('prompts/get', { name: 'plan', arguments: { goal: 'add a CSV export' } });
    expect(got.result.messages).toEqual([{ role: 'user', content: { type: 'text', text: 'Plan this: add a CSV export' } }]);
    const unknown = await client.request('prompts/get', { name: 'run', arguments: {} });
    expect(unknown.error.message).toContain('Unknown prompt: run');
    client.stdin.end();
    await client.served;
  });

  it('heartbeats a call that asked for progress, and aborts it when the client cancels', async () => {
    const handler: Handler = { greet: () => '' };
    const client = connect({ heartbeatMs: 10 }, handler);
    const at = client.send('tools/call', { name: 'wait', arguments: {}, _meta: { progressToken: 'p-1' } });
    const beats = () => client.lines.map((l) => JSON.parse(l)).filter((m) => m.method === 'notifications/progress');
    await vi.waitFor(() => expect(beats().length).toBeGreaterThanOrEqual(2));
    expect(beats()[0].params).toEqual({ progressToken: 'p-1', progress: 1 });
    expect(beats()[1].params.progress).toBe(2);
    client.notify('notifications/cancelled', { requestId: at, reason: 'the user stopped it' });
    await vi.waitFor(() => expect(handler.aborted).toBe(true));
    const after = beats().length;
    await new Promise((r) => setTimeout(r, 50));
    expect(beats().length).toBe(after);
    client.stdin.end();
    await client.served;
  });
});
