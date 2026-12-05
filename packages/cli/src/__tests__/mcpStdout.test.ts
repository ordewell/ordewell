import { spawn } from 'child_process';
import { createRequire } from 'module';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { RUNNER_PLAN_REFUSAL } from '@ordewell/core';
import { patient } from '@ordewell/core/testing';

/**
 * `ordewell mcp` as a client starts it: a real process on real pipes, through
 * main.ts and the command registry. Its stdout is the JSON-RPC stream, so any
 * other byte there breaks the client (ADR-0083 S5).
 */

const viteNode = path.join(path.dirname(createRequire(__filename).resolve('vite-node/package.json')), 'vite-node.mjs');
const MAIN = path.resolve(__dirname, '..', 'main.ts');

const MESSAGES = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  // Refused before the daemon is reached, so the test starts none.
  { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_sessions', arguments: { workspace: 'relative/path' } } },
];

describe('ordewell mcp over stdio', () => {
  it('writes only JSON-RPC to stdout, and ends when the client closes stdin', async () => {
    const child = spawn(process.execPath, [viteNode, MAIN, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' } });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.resume();
    const exited = new Promise<number | null>((resolve) => child.on('close', resolve));

    child.stdin.write(`${MESSAGES.slice(0, 3).map((m) => JSON.stringify(m)).join('\n')}\n`);
    await waitFor(() => stdout.includes('"id":2'));
    child.stdin.write(`${JSON.stringify(MESSAGES[3])}\n`);
    await waitFor(() => stdout.includes('"id":3'));
    child.stdin.end();
    expect(await exited).toBe(0);

    const lines = stdout.split('\n').filter((line) => line.length > 0);
    const replies = lines.map((line) => JSON.parse(line) as { jsonrpc: string; id?: number; result?: Record<string, unknown> });
    for (const reply of replies) expect(reply.jsonrpc).toBe('2.0');
    expect(replies.map((r) => r.id)).toEqual([1, 2, 3]);
    expect((replies[0].result!.serverInfo as { name: string }).name).toBe('ordewell-plans');
    expect((replies[1].result!.tools as { name: string }[]).map((t) => t.name)).toContain('list_sessions');
    expect(replies[2].result).toEqual({ content: [{ type: 'text', text: 'workspace must be an absolute path; got "relative/path".' }], isError: true });
  }, patient(60_000));

  it('lists its prompts, and under a runner refuses start_plan before any daemon is asked (ADR-0083 S4)', async () => {
    const workspace = path.resolve(__dirname);
    const child = spawn(process.execPath, [viteNode, MAIN, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1', ORDEWELL_RUNNER: '4242' } });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.resume();
    const exited = new Promise<number | null>((resolve) => child.on('close', resolve));

    child.stdin.write(`${[
      MESSAGES[0],
      MESSAGES[1],
      { jsonrpc: '2.0', id: 2, method: 'prompts/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'start_plan', arguments: { workspace, goal: 'Plan inside a run' } } },
    ].map((m) => JSON.stringify(m)).join('\n')}\n`);
    await waitFor(() => stdout.includes('"id":3'));
    child.stdin.end();
    expect(await exited).toBe(0);

    const replies = stdout.split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line) as { id?: number; result?: Record<string, unknown> });
    expect((replies.find((r) => r.id === 2)!.result!.prompts as { name: string }[]).map((p) => p.name)).toEqual(['plan', 'status']);
    const refused = replies.find((r) => r.id === 3)!.result as { content: { text: string }[]; isError: boolean };
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toBe(`Workspace: ${workspace}\n${RUNNER_PLAN_REFUSAL}`);
  }, patient(60_000));
});

async function waitFor(done: () => boolean): Promise<void> {
  const until = Date.now() + patient(45_000);
  while (!done()) {
    if (Date.now() > until) throw new Error('no reply in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
