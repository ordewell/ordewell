import { describe, it, expect } from 'vitest';
import { ClaudeCodeAdapter } from '../harness/ClaudeCodeAdapter';
import type { AgentEvent, AgentProcessDeps, TaskStartOptions } from '../harness/AgentAdapter';
import { fakeSpawn, type ScriptedReply } from './harnessTestKit';

/**
 * A `claude` that sends the host a control request Ordewell has no use for
 * waits for its `control_response`, and the turn waits with it. The subtypes
 * and the words of the answers are the CLI's own, as read from `claude`
 * 2.1.332's bundle: `elicitation` is declined and `request_user_dialog`
 * cancelled the way it answers them itself when nothing handles them, and a
 * subtype it cannot serve gets the error it gives one it does not know.
 */

function deps(replies: ScriptedReply[]) {
  const spawned = fakeSpawn(replies);
  const processDeps: AgentProcessDeps = {
    spawn: spawned.spawn,
    fetch: (async () => { throw new Error('no HTTP in this test'); }) as unknown as typeof fetch,
    resolvePath: async () => '/usr/bin',
    platform: 'linux',
    isDirectory: () => true,
    exists: () => true,
    workspaceEnv: async () => ({}),
  };
  return { spawned, processDeps };
}

const taskStart: TaskStartOptions = { kind: 'task', cwd: '/repo', mode: 'default', flags: { permissionMode: 'default', modeSettings: {} } };

/** What the adapter wrote to the CLI after the `initialize` every start opens with. */
const controlResponses = (written: string[]) => written.filter((w) => w.includes('"type":"control_response"')).map((w) => JSON.parse(w) as unknown);

interface Case {
  subtype: string;
  request: Record<string, unknown>;
  /** `control_response.response`, as the CLI reads it. */
  answer: { subtype: 'success'; response: unknown } | { subtype: 'error'; error: string };
}

const CASES: Case[] = [
  {
    subtype: 'hook_callback',
    request: { subtype: 'hook_callback', callback_id: 'hook_0', input: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }, tool_use_id: 'tu-1' },
    answer: { subtype: 'success', response: {} },
  },
  {
    subtype: 'mcp_message',
    request: { subtype: 'mcp_message', server_name: 'sdk-server', message: { jsonrpc: '2.0', id: 1, method: 'tools/list' } },
    answer: { subtype: 'error', error: 'Unsupported control request subtype: mcp_message. Ordewell serves no in-process MCP server (sdk-server).' },
  },
  {
    subtype: 'elicitation',
    request: { subtype: 'elicitation', mcp_server_name: 'docs', message: 'Pick a workspace', mode: 'form', requested_schema: { type: 'object', properties: { ws: { type: 'string' } } } },
    answer: { subtype: 'success', response: { action: 'decline' } },
  },
  {
    subtype: 'request_user_dialog',
    request: { subtype: 'request_user_dialog', dialog_kind: 'survey', payload: {}, tool_use_id: 'tu-2' },
    answer: { subtype: 'success', response: { behavior: 'cancelled' } },
  },
  {
    subtype: 'a subtype no CLI has shipped',
    request: { subtype: 'brand_new_request', anything: 1 },
    answer: { subtype: 'error', error: 'Unsupported control request subtype: brand_new_request' },
  },
];

describe('ClaudeCodeAdapter control requests it does not serve', () => {
  it.each(CASES)('answers $subtype in the tick it arrives, and says so in the task log', async ({ request, answer }) => {
    let answeredInTick: unknown[] | null = null;
    const reply: ScriptedReply = (_written, proc) => {
      const before = controlResponses(spawned.processes[0].written).length;
      proc.emitStdout(`${JSON.stringify({ type: 'control_request', request_id: 'req-x', request })}\n`);
      answeredInTick = controlResponses(spawned.processes[0].written).slice(before);
    };
    const { spawned, processDeps } = deps([reply]);
    const adapter = new ClaudeCodeAdapter(processDeps);
    await adapter.start(taskStart);
    const events: AgentEvent[] = [];
    void adapter.send('Do it', (e) => events.push(e));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(answeredInTick).toEqual([{ type: 'control_response', response: { request_id: 'req-x', ...answer } }]);
    const notice = events.find((e): e is Extract<AgentEvent, { type: 'command_output' }> => e.type === 'command_output');
    expect(notice?.text).toContain(request.subtype as string);
    // Never an answer that grants anything, and never a request raised for a person.
    expect(JSON.stringify(answeredInTick)).not.toContain('allow');
    expect(events.some((e) => e.type === 'permission_request')).toBe(false);
    adapter.dispose();
  });

  it('answers a planner the same way', async () => {
    let answered: unknown[] = [];
    const reply: ScriptedReply = (_written, proc) => {
      proc.emitStdout(`${JSON.stringify({ type: 'control_request', request_id: 'req-p', request: { subtype: 'brand_new_request' } })}\n`);
      answered = controlResponses(spawned.processes[0].written);
    };
    const { spawned, processDeps } = deps([reply]);
    const adapter = new ClaudeCodeAdapter(processDeps);
    await adapter.start({ kind: 'planner', cwd: '/repo', systemPrompt: 'PLAN' });
    void adapter.send('Plan it', () => {});
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(answered).toEqual([{ type: 'control_response', response: { subtype: 'error', request_id: 'req-p', error: 'Unsupported control request subtype: brand_new_request' } }]);
    adapter.dispose();
  });

  it('writes nothing for a request that carries no id to answer, but still says so', async () => {
    const reply: ScriptedReply = (_written, proc) => {
      proc.emitStdout(`${JSON.stringify({ type: 'control_request', request: { subtype: 'brand_new_request' } })}\n`);
    };
    const { spawned, processDeps } = deps([reply]);
    const adapter = new ClaudeCodeAdapter(processDeps);
    await adapter.start(taskStart);
    const events: AgentEvent[] = [];
    void adapter.send('Do it', (e) => events.push(e));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(controlResponses(spawned.processes[0].written)).toEqual([]);
    expect(events.some((e) => e.type === 'command_output')).toBe(true);
    adapter.dispose();
  });
});
