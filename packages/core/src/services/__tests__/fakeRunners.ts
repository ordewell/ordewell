import { existsSync, readFileSync } from 'fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { join } from 'path';
import type { AgentProcessDeps, AgentStartOptions, SpawnFn } from '../harness/AgentAdapter';
import { FakeAcpAgent, type FakeAcpStep } from './fakeAcpAgent';
import { fakeSpawn, fixture, isProbe, flagFile, respondingSpawn, silentSpawn, sseResponse, type FakeAgentProcess, type FakeEventStream, type FakeLaunch, type FakeSpawnResult } from './harnessTestKit';

/**
 * One fake per built-in runner, each speaking that runner's own protocol, so a
 * contract can be checked against every connector the same way (ADR-0022).
 * Each fake models what the runner itself does with what it was launched with
 * — which tools it lets run unasked, how it reports a tool call or asks a
 * permission — and records how the adapter answered it.
 */

/** How the adapter answered a request the runner raised; `open` means it was left for a person. */
export type RunnerAnswer = 'allow' | 'deny' | 'open';

export interface FakeRunnerScript {
  /** What the runner reports for the Ordewell server's connection. */
  attach: 'connected' | 'failed';
  /** What the runner says to each message and then ends its turn. Absent: every turn stays open for the scenario to drive. */
  reply?: string;
}

export interface FakeRunner {
  deps: AgentProcessDeps;
  /** Every process launched, oldest first. */
  launches(): number;
  /** The Ordewell server URL launch `n` (default: the latest) was given, read where the runner reads it; null when none. */
  injectedUrl(n?: number): string | null;
  /** The argv of the latest launch, as one string — which every local user can list, so a token must never be in it (ADR-0022, A5). */
  commandLine(): string;
  /** Every launch, oldest first, with the files its arguments named as they were at spawn. */
  launched(): FakeLaunch[];
  /**
   * Every string the adapter handed the runner once it was running, decoded
   * as the runner decodes it: each value of its stdin's JSON lines, or of its
   * HTTP request bodies. Where a prompt arrives when no file carries it.
   */
  received(): string[];
  /**
   * Whether the latest launch lets the tool the runner calls `name` run with
   * nobody asked: read from what it was launched with, or for a runner that
   * asks its client about every call (ACP), from how the adapter answers.
   */
  preAllows(name: string): boolean | Promise<boolean>;
  /** What the latest launch tells the model about its tools besides the tool list, if anything. */
  instructions(): string;
  /** Resolves once the turn the adapter just sent is open on the runner's side. */
  turnOpen(): Promise<void>;
  /** The runner reports calling the Ordewell tool `tool`, in its own words for it. */
  callOrdewellTool(tool: string): void;
  /** The runner asks permission to call the Ordewell tool `tool`. */
  askOrdewellTool(tool: string): Promise<RunnerAnswer>;
  /** The runner asks permission to write a file or run a command. */
  askWrite(): Promise<RunnerAnswer>;
  /** The runner says `text` in the open turn. */
  say(text: string): void;
  /** Whether launch `n` was killed. */
  killed(n: number): boolean;
  /**
   * The start options as the server would hand them out. ACP reports no MCP
   * status, so the attach evidence is the server's own record of the token's
   * first use (ADR-0022, S2), which a fake of such a runner supplies.
   */
  withServer?(start: AgentStartOptions): AgentStartOptions;
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function answered<T>(read: () => T | undefined): Promise<T | undefined> {
  for (let i = 0; i < 100; i++) {
    const value = read();
    if (value !== undefined) return value;
    await tick();
  }
  return undefined;
}

const line = (value: unknown) => `${JSON.stringify(value)}\n`;

/** Every string in a decoded JSON value, however deep. */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(strings);
  return [];
}

/** Every string in the JSON lines written to these processes' stdin. */
function writtenStrings(processes: readonly FakeAgentProcess[]): string[] {
  return processes.flatMap((proc) => proc.written.join('').split('\n').flatMap((text) => {
    try { return strings(JSON.parse(text)); } catch { return []; }
  }));
}

function baseDeps(spawn: SpawnFn, fetch: typeof globalThis.fetch): AgentProcessDeps {
  return {
    spawn,
    fetch,
    resolvePath: async () => '/usr/bin',
    // Pinned, not inherited: Codex's sandbox probe is Linux-only.
    platform: 'linux',
    isDirectory: () => true,
    exists: () => true,
    workspaceEnv: async () => ({}),
  };
}

const noHttp = (async () => { throw new Error('no HTTP for this runner'); }) as unknown as typeof fetch;

function claudeCode(script: FakeRunnerScript): FakeRunner {
  const answers = new Map<string, string>();
  const argvs: string[][] = [];
  let asks = 0;
  const serverOf = (args: string[]): { url: string } | null => {
    const at = args.indexOf('--mcp-config');
    if (at < 0) return null;
    return (JSON.parse(readFileSync(args[at + 1], 'utf8')) as { mcpServers: Record<string, { url: string }> }).mcpServers.ordewell ?? null;
  };
  // Read at spawn: the file is removed with the process that read it.
  const urls: (string | null)[] = [];
  const spawned: FakeSpawnResult = respondingSpawn((written, proc, args) => {
    const msg = JSON.parse(written) as {
      type: string;
      request_id?: string;
      request?: { subtype?: string };
      response?: { request_id?: string; response?: { behavior?: string } };
    };
    if (msg.type === 'control_request' && msg.request?.subtype === 'mcp_status') {
      const mcpServers = args.includes('--mcp-config') ? [{ name: 'ordewell', status: script.attach }] : [];
      proc.emitStdout(line({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { mcpServers } } }));
    } else if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
      proc.emitStdout(line({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { commands: [], models: [] } } }));
    } else if (msg.type === 'control_response' && msg.response?.request_id) {
      answers.set(msg.response.request_id, msg.response.response?.behavior ?? '');
    } else if (msg.type === 'user' && script.reply !== undefined) {
      const permissionMode = args[args.indexOf('--permission-mode') + 1];
      proc.emitStdout(line({ type: 'system', subtype: 'init', session_id: 'sess-1', permissionMode }));
      proc.emitStdout(line({ type: 'assistant', session_id: 'sess-1', message: { id: 'm-reply', content: [{ type: 'text', text: script.reply }] } }));
      proc.emitStdout(line({ type: 'result', subtype: 'success', session_id: 'sess-1', is_error: false, result: script.reply }));
    }
  });
  const spawn: SpawnFn = (cmd, argv, options) => {
    argvs.push(argv);
    urls.push(serverOf(argv)?.url ?? null);
    return spawned.spawn(cmd, argv, options);
  };
  const proc = () => spawned.processes[spawned.processes.length - 1];
  const ask = async (toolName: string, input: Record<string, unknown>): Promise<RunnerAnswer> => {
    const id = `req-${++asks}`;
    proc().emitStdout(line({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: toolName, input, tool_use_id: `tu-${id}` } }));
    const behavior = await answered(() => answers.get(id));
    return behavior === undefined ? 'open' : behavior === 'allow' ? 'allow' : 'deny';
  };
  return {
    deps: baseDeps(spawn, noHttp),
    launches: () => argvs.length,
    injectedUrl: (n = argvs.length - 1) => urls[n] ?? null,
    commandLine: () => spawned.lastArgs().join(' '),
    launched: () => spawned.launches(),
    received: () => writtenStrings(spawned.processes),
    preAllows: (name) => {
      const args = spawned.lastArgs();
      const at = args.indexOf('--allowedTools');
      return at >= 0 && args[at + 1].split(',').includes(name);
    },
    instructions: () => flagFile(spawned.lastLaunch(), '--append-system-prompt-file') ?? '',
    turnOpen: async () => { await answered(() => (proc().written.some((w) => w.includes('"type":"user"')) ? true : undefined)); },
    callOrdewellTool: (tool) => {
      proc().emitStdout(line({ type: 'assistant', session_id: 'sess-1', message: { id: `m-${tool}`, content: [{ type: 'tool_use', id: `tu-${tool}`, name: `mcp__ordewell__${tool}`, input: {} }] } }));
    },
    askOrdewellTool: (tool) => ask(`mcp__ordewell__${tool}`, {}),
    askWrite: () => ask('Write', { file_path: '/repo/a.txt', content: 'a' }),
    say: (text) => {
      proc().emitStdout(line({ type: 'assistant', session_id: 'sess-1', message: { id: 'm-say', content: [{ type: 'text', text }] } }));
    },
    killed: (n) => spawned.processes[n]?.killed ?? false,
  };
}

interface RpcLine {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string };
}

interface CodexThreadParams {
  developerInstructions?: string;
  config?: { mcp_servers?: Record<string, { url?: string; default_tools_approval_mode?: string }> };
}

function codex(script: FakeRunnerScript): FakeRunner {
  const threads: CodexThreadParams[] = [];
  const answers = new Map<number, RpcLine>();
  let requests = 100;
  let turns = 0;
  const spawned: FakeSpawnResult = respondingSpawn((written, proc) => {
    const msg = JSON.parse(written) as RpcLine;
    if (msg.method === 'initialize') {
      proc.emitStdout(fixture('codex', 'handshake'));
    } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
      const params = (msg.params ?? {}) as CodexThreadParams;
      threads[spawned.processes.indexOf(proc)] = params;
      proc.emitStdout(line({ ...(JSON.parse(fixture('codex', 'task-thread')) as RpcLine), id: msg.id }));
      if (params.config?.mcp_servers?.ordewell) {
        const status = script.attach === 'connected' ? 'ready' : 'failed';
        proc.emitStdout(line({ jsonrpc: '2.0', method: 'mcpServer/startupStatus/updated', params: { name: 'ordewell', status } }));
      }
    } else if (msg.method === 'config/read') {
      proc.emitStdout(line({ jsonrpc: '2.0', id: msg.id, result: { config: { mcp_servers: {} }, origins: {} } }));
    } else if (msg.method === 'skills/list' || msg.method === 'mcpServerStatus/list') {
      proc.emitStdout(line({ jsonrpc: '2.0', id: msg.id, result: { data: [], nextCursor: null } }));
    } else if (msg.method === 'turn/start') {
      const turn = `turn-${++turns}`;
      proc.emitStdout(line({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turn, status: 'inProgress', items: [] } } }));
      proc.emitStdout(line({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr-task-1', turn: { id: turn, status: 'inProgress', items: [] } } }));
      if (script.reply === undefined) return;
      proc.emitStdout(line({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'thr-task-1', turnId: turn, item: { id: `item-${turn}`, type: 'agentMessage', text: script.reply } } }));
      proc.emitStdout(line({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-task-1', turn: { id: turn, status: 'completed', items: [] } } }));
    } else if (!msg.method && typeof msg.id === 'number') {
      answers.set(msg.id, msg);
    }
  });
  const proc = () => spawned.processes[spawned.processes.length - 1];
  const thread = (n = spawned.processes.length - 1) => threads[n];
  const ask = async (method: string, params: Record<string, unknown>, allowed: (answer: RpcLine) => boolean): Promise<RunnerAnswer> => {
    const id = ++requests;
    proc().emitStdout(line({ jsonrpc: '2.0', id, method, params: { threadId: 'thr-task-1', turnId: `turn-${turns}`, ...params } }));
    const answer = await answered(() => answers.get(id));
    return answer === undefined ? 'open' : allowed(answer) ? 'allow' : 'deny';
  };
  return {
    deps: baseDeps(spawned.spawn, noHttp),
    launches: () => spawned.processes.length,
    injectedUrl: (n) => thread(n)?.config?.mcp_servers?.ordewell?.url ?? null,
    commandLine: () => spawned.lastArgs().join(' '),
    launched: () => spawned.launches(),
    received: () => writtenStrings(spawned.processes),
    // Codex grants by server, and calls that server's tools `mcp__<server>__<tool>`.
    preAllows: (name) => name.startsWith('mcp__ordewell__') && thread()?.config?.mcp_servers?.ordewell?.default_tools_approval_mode === 'approve',
    instructions: () => thread()?.developerInstructions ?? '',
    turnOpen: async () => { await answered(() => (turns > 0 ? true : undefined)); },
    callOrdewellTool: (tool) => {
      proc().emitStdout(line({ jsonrpc: '2.0', method: 'item/started', params: { threadId: 'thr-task-1', turnId: `turn-${turns}`, item: { id: `mcp-${tool}`, type: 'mcpToolCall', server: 'ordewell', tool, status: 'inProgress', arguments: {} } } }));
    },
    askOrdewellTool: (tool) => ask(
      'mcpServer/elicitation/request',
      { serverName: 'ordewell', mode: 'form', message: `Allow ordewell to run ${tool}?`, requestedSchema: { type: 'object', properties: {} } },
      (answer) => answer.result?.action === 'accept',
    ),
    askWrite: () => ask(
      'item/commandExecution/requestApproval',
      { itemId: 'item-c', startedAtMs: 1, command: 'rm -rf src', cwd: '/repo' },
      (answer) => answer.result?.decision === 'accept' || answer.result?.decision === 'acceptForSession',
    ),
    say: (text) => {
      proc().emitStdout(line({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'thr-task-1', turnId: `turn-${turns}`, item: { id: 'item-say', type: 'agentMessage', text } } }));
    },
    killed: (n) => spawned.processes[n]?.killed ?? false,
  };
}

const OPENCODE_BASE = 'http://127.0.0.1:4096';
const SES = 'ses_fake';

function respond(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    json: async () => {
      if (body === undefined) throw new SyntaxError('no body');
      return body;
    },
  } as unknown as Response;
}

function openCode(script: FakeRunnerScript): FakeRunner {
  const spawned = fakeSpawn([]);
  const envs: NodeJS.ProcessEnv[] = [];
  const streams: FakeEventStream[] = [];
  const replies = new Map<string, string>();
  let asks = 0;
  let turns = 0;
  let system = '';
  let prompted = false;
  const bodies: Record<string, unknown>[] = [];
  const spawn: SpawnFn = (cmd, argv, options) => {
    envs.push(options.env ?? {});
    const proc = spawned.spawn(cmd, argv, options);
    queueMicrotask(() => spawned.processes[spawned.processes.length - 1].emitStdout(`opencode server listening on ${OPENCODE_BASE}\n`));
    return proc;
  };
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const path = String(input).replace(OPENCODE_BASE, '');
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    if (body) bodies.push(body);
    if (path === '/event') {
      const { response, stream } = sseResponse(init);
      streams.push(stream);
      return response;
    }
    // A 1.x server: no `/api/info`.
    if (path === '/api/info') return respond(404);
    if (method === 'POST' && path === '/session') return respond(200, { id: SES });
    if (path === '/mcp') return respond(200, { ordewell: { status: script.attach } });
    if (path.endsWith('/prompt_async') || path === `/session/${SES}/message`) prompted = true;
    if (typeof body?.system === 'string') system = body.system;
    const permission = path.match(/^\/permission\/([^/]+)\/reply$/);
    if (permission) {
      replies.set(permission[1], String(body?.reply));
      return respond(200, true);
    }
    if (method === 'POST' && path === `/session/${SES}/message`) {
      // A planner's turn is this request; with nothing scripted it stays open, as a working server's does.
      // Held as a real socket is: it ends with an abort, or with the server's death.
      if (script.reply === undefined) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true });
          spawned.processes[spawned.processes.length - 1]?.once('close', () => reject(new Error('socket hang up')));
        });
      }
      return respond(200, { info: { id: 'msg_reply', role: 'assistant', sessionID: SES }, parts: [{ id: 'prt_reply', messageID: 'msg_reply', type: 'text', text: script.reply }] });
    }
    if (path.endsWith('/prompt_async')) return respond(204);
    if (path === '/session/status') return respond(200, {});
    if (method === 'GET' && path.endsWith('/message')) return respond(200, []);
    return respond(200, true);
  }) as unknown as typeof fetch;
  const configOf = (n = envs.length - 1): { mcp?: Record<string, { url?: string }>; permission?: Record<string, unknown> } | null => {
    const content = envs[n]?.OPENCODE_CONFIG_CONTENT;
    return content ? JSON.parse(content) as { mcp?: Record<string, { url?: string }>; permission?: Record<string, unknown> } : null;
  };
  const stream = () => streams[streams.length - 1];
  const frame = (type: string, properties: Record<string, unknown>) => stream().push({ type, properties: { sessionID: SES, ...properties } });
  const ask = async (permission: string): Promise<RunnerAnswer> => {
    const id = `per_${++asks}`;
    frame('permission.asked', { id, permission, patterns: ['*'], metadata: {} });
    const reply = await answered(() => replies.get(id));
    return reply === undefined ? 'open' : reply === 'reject' ? 'deny' : 'allow';
  };
  return {
    deps: baseDeps(spawn, fetchImpl),
    launches: () => envs.length,
    injectedUrl: (n) => configOf(n)?.mcp?.ordewell?.url ?? null,
    commandLine: () => spawned.lastArgs().join(' '),
    launched: () => spawned.launches(),
    received: () => bodies.flatMap(strings),
    // OpenCode's permission rules, as it matches them: a trailing `*` is a prefix.
    preAllows: (name) => Object.entries(configOf()?.permission ?? {}).some(([rule, action]) =>
      action === 'allow' && (rule === name || (rule.endsWith('*') && name.startsWith(rule.slice(0, -1))))),
    instructions: () => system,
    turnOpen: async () => {
      // One `/event` connection per turn.
      await answered(() => (streams.length > turns && prompted ? true : undefined));
      turns = streams.length;
      frame('session.status', { status: { type: 'busy' } });
      frame('message.updated', { info: { id: 'msg_turn', role: 'assistant', sessionID: SES } });
    },
    callOrdewellTool: (tool) => {
      frame('message.part.updated', { part: { id: `prt_${tool}`, messageID: 'msg_turn', sessionID: SES, callID: `call_${tool}`, type: 'tool', tool: `ordewell_${tool}`, state: { status: 'running', input: { from: 'fake' } } } });
    },
    askOrdewellTool: (tool) => ask(`ordewell_${tool}`),
    askWrite: () => ask('edit'),
    say: (text) => {
      frame('message.part.updated', { part: { id: 'prt_say', messageID: 'msg_turn', sessionID: SES, type: 'text', text, time: { start: 1, end: 2 } } });
    },
    killed: (n) => spawned.processes[n]?.killed ?? false,
  };
}

/** Copilot's own answer to `initialize`, as recorded. */
const COPILOT_INITIALIZED = (JSON.parse(readFileSync(join(__dirname, 'fixtures/acp/copilot-cli/ordewell-tool.jsonl'), 'utf8').split('\n')[2]) as { line: { result: unknown } }).line.result;
const COPILOT_SESSION = 'sess-copilot';

/**
 * Copilot CLI over ACP, in the words its recordings show: a tool call
 * reported as `ordewell-<tool>`, then a permission request for it under the
 * bare `<tool>`; with `--allow-all` it asks about nothing.
 */
function copilotCli(script: FakeRunnerScript): FakeRunner {
  const kit = fakeSpawn([]);
  const agents: FakeAcpAgent[] = [];
  // Read at spawn: the directory is removed with the process that read it.
  const instructions: string[] = [];
  let calls = 0;
  const steps = (): FakeAcpStep[] => [
    { expect: 'initialize', reply: COPILOT_INITIALIZED },
    { expect: 'session/new', reply: { sessionId: COPILOT_SESSION } },
    // Copilot lists the server's tools once the session has it, and that use
    // of the token is the only attach evidence ACP leaves (ADR-0060, R5). Not
    // awaited: a start given a contact record of its own names no live server.
    ...(script.attach === 'connected' ? [{ run: (agent: FakeAcpAgent) => { void agent.listMcpTools().catch(() => undefined); } }] : []),
    script.reply === undefined
      ? { expect: 'session/prompt' }
      : { expect: 'session/prompt', reply: (_params: unknown, agent: FakeAcpAgent) => { agent.send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: script.reply } })); return { stopReason: 'end_turn' }; } },
  ];
  const update = (body: Record<string, unknown>) => ({ sessionId: COPILOT_SESSION, update: body });
  const spawn: SpawnFn = (cmd, argv, options) => {
    // A restricted start finds AGENTS.md in the private directory it starts in.
    const dir = options.env?.COPILOT_CUSTOM_INSTRUCTIONS_DIRS ?? (typeof options.cwd === 'string' ? options.cwd : undefined);
    instructions.push(dir && existsSync(join(dir, 'AGENTS.md')) ? readFileSync(join(dir, 'AGENTS.md'), 'utf8') : '');
    const proc = kit.spawn(cmd, argv, options);
    const agent = new FakeAcpAgent(steps());
    agent.attach(proc as unknown as FakeAgentProcess);
    agents.push(agent);
    return proc;
  };
  const agent = () => agents[agents.length - 1];
  const ask = async (report: Record<string, unknown>, permission: Record<string, unknown>): Promise<RunnerAnswer> => {
    const toolCallId = `call_${++calls}`;
    agent().send('session/update', update({ sessionUpdate: 'tool_call', toolCallId, status: 'pending', rawInput: {}, ...report }));
    let outcome: { outcome?: string; optionId?: string } | undefined;
    void agent().ask('session/request_permission', {
      sessionId: COPILOT_SESSION,
      toolCall: { toolCallId, status: 'pending', rawInput: {}, ...permission },
      options: [
        { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'allow_always', kind: 'allow_always', name: 'Always allow' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Deny' },
      ],
    }).then((answer) => { outcome = (answer.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome ?? {}; });
    const answer = await answered(() => outcome);
    return answer === undefined ? 'open' : answer.optionId?.startsWith('allow') ? 'allow' : 'deny';
  };
  const allowsAll = () => kit.lastArgs().includes('--allow-all');
  const bare = (name: string) => (name.startsWith('ordewell-') ? name.slice('ordewell-'.length) : name);
  return {
    deps: baseDeps(spawn, noHttp),
    launches: () => agents.length,
    injectedUrl: (n = agents.length - 1) => agents[n]?.mcpServers.find((server) => server.name === 'ordewell')?.url ?? null,
    commandLine: () => kit.lastArgs().join(' '),
    launched: () => kit.launches(),
    received: () => writtenStrings(kit.processes),
    preAllows: async (name) => allowsAll() || (await ask({ title: name, kind: 'other' }, { title: bare(name), kind: 'other' })) === 'allow',
    instructions: () => instructions[instructions.length - 1] ?? '',
    turnOpen: async () => { await answered(() => (agent().requests('session/prompt').length > 0 ? true : undefined)); },
    callOrdewellTool: (tool) => {
      agent().send('session/update', update({ sessionUpdate: 'tool_call', toolCallId: `call_${tool}`, title: `ordewell-${tool}`, kind: 'other', status: 'pending', rawInput: {} }));
      // A pending call is not yet running, and is not reported until it is.
      agent().send('session/update', update({ sessionUpdate: 'tool_call_update', toolCallId: `call_${tool}`, status: 'in_progress' }));
    },
    askOrdewellTool: (tool) => ask({ title: `ordewell-${tool}`, kind: 'other' }, { title: tool, kind: 'other' }),
    askWrite: () => ask({ title: 'Creating /repo/a.txt', kind: 'edit' }, { title: 'Create file', kind: 'edit' }),
    say: (text) => {
      agent().send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }));
    },
    killed: (n) => kit.processes[n]?.killed ?? false,
    withServer: (start) => {
      if (!start.mcp) return start;
      const used = script.attach === 'connected';
      return { ...start, mcp: { ...start.mcp, contact: { contacted: () => used, whenContacted: async () => used } } };
    },
  };
}

/** Qwen Code's own answers to `initialize` and `session/new`, as recorded. */
const QWEN_RECORDING = readFileSync(join(__dirname, 'fixtures/acp/qwen-code/ordewell-tool.jsonl'), 'utf8').split('\n').filter(Boolean).map((text) => JSON.parse(text) as { dir: string; line?: { id?: number; result?: unknown } });
const qwenAnswer = (id: number) => QWEN_RECORDING.find((entry) => entry.dir === 'in' && entry.line?.id === id)!.line!.result as { sessionId?: string; configOptions?: Array<{ id: string; currentValue: unknown }> };
const QWEN_SESSION = qwenAnswer(2).sessionId!;

/**
 * Qwen Code over ACP, in the words its recordings show: every request names
 * the tool in `_meta.toolName` (an MCP tool as `mcp__ordewell__<tool>`, a
 * native one bare) and puts the call's arguments in its title; a call is first
 * reported under a placeholder title ("ToolCall"). Its mode is a config
 * option set after `session/new`; in `yolo` it asks about nothing.
 */
function qwenCode(script: FakeRunnerScript): FakeRunner {
  const kit = fakeSpawn([]);
  const agents: FakeAcpAgent[] = [];
  let calls = 0;
  const steps = (): FakeAcpStep[] => [
    { expect: 'initialize', reply: qwenAnswer(1) },
    { expect: 'session/new', reply: qwenAnswer(2) },
    // Qwen contacts the server while the session is made, and that use of the
    // token is the only attach evidence ACP leaves (ADR-0060, R5).
    ...(script.attach === 'connected' ? [{ run: (agent: FakeAcpAgent) => { void agent.listMcpTools().catch(() => undefined); } }] : []),
    // It answers a setting with the whole list, the new value in it. A task
    // sets its mode; a planner given no model sets nothing.
    {
      expect: 'session/set_config_option',
      optional: true,
      reply: (params: unknown) => {
        const { configId, value } = params as { configId: string; value: string };
        return { configOptions: qwenAnswer(2).configOptions!.map((option) => (option.id === configId ? { ...option, currentValue: value } : option)) };
      },
    },
    script.reply === undefined
      ? { expect: 'session/prompt' }
      : { expect: 'session/prompt', reply: (_params: unknown, agent: FakeAcpAgent) => { agent.send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: script.reply } })); return { stopReason: 'end_turn' }; } },
  ];
  const update = (body: Record<string, unknown>) => ({ sessionId: QWEN_SESSION, update: body });
  const spawn: SpawnFn = (cmd, argv, options) => {
    const proc = kit.spawn(cmd, argv, options);
    const agent = new FakeAcpAgent(steps());
    agent.attach(proc as unknown as FakeAgentProcess);
    agents.push(agent);
    return proc;
  };
  const agent = () => agents[agents.length - 1];
  const ask = async (tool: string, kind: string, title: string): Promise<RunnerAnswer> => {
    const toolCallId = `call_${++calls}`;
    let outcome: { outcome?: string; optionId?: string } | undefined;
    void agent().ask('session/request_permission', {
      sessionId: QWEN_SESSION,
      toolCall: { toolCallId, status: 'pending', title, kind, content: [], locations: [], rawInput: {}, _meta: { toolName: tool } },
      options: [
        { optionId: 'proceed_always_project', name: 'Always Allow in project', kind: 'allow_always' },
        { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
      ],
    }).then((answer) => { outcome = (answer.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome ?? {}; });
    const answer = await answered(() => outcome);
    return answer === undefined ? 'open' : answer.optionId?.startsWith('proceed') ? 'allow' : 'deny';
  };
  return {
    deps: baseDeps(spawn, noHttp),
    launches: () => agents.length,
    injectedUrl: (n = agents.length - 1) => agents[n]?.mcpServers.find((server) => server.name === 'ordewell')?.url ?? null,
    commandLine: () => kit.lastArgs().join(' '),
    launched: () => kit.launches(),
    received: () => writtenStrings(kit.processes),
    preAllows: async (name) => (await ask(name, 'other', JSON.stringify({ from: 'fake' }))) === 'allow',
    // The contract rides in the first prompt: Qwen has no channel apart from it.
    instructions: () => ((agent().requests('session/prompt')[0]?.params as { prompt?: Array<{ text?: string }> } | undefined)?.prompt ?? []).map((part) => part.text ?? '').join('\n'),
    turnOpen: async () => { await answered(() => (agent().requests('session/prompt').length > 0 ? true : undefined)); },
    callOrdewellTool: (tool) => {
      agent().send('session/update', update({ sessionUpdate: 'tool_call', toolCallId: `call_${tool}`, status: 'pending', title: 'ToolCall', kind: 'other', rawInput: {}, _meta: { toolName: 'tool_call', provenance: 'builtin', phase: 'preparing' } }));
      agent().send('session/update', update({ sessionUpdate: 'tool_call_update', toolCallId: `call_${tool}`, status: 'in_progress', title: `${tool} (ordewell MCP Server): {}`, kind: 'other', _meta: { toolName: `mcp__ordewell__${tool}`, provenance: 'mcp', serverId: 'ordewell' } }));
    },
    askOrdewellTool: (tool) => ask(`mcp__ordewell__${tool}`, 'other', JSON.stringify({ from: 'fake' })),
    askWrite: () => ask('write_file', 'edit', 'Writing to a.txt'),
    say: (text) => {
      agent().send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }));
    },
    killed: (n) => kit.processes[n]?.killed ?? false,
    withServer: (start) => {
      if (!start.mcp) return start;
      const used = script.attach === 'connected';
      return { ...start, mcp: { ...start.mcp, contact: { contacted: () => used, whenContacted: async () => used } } };
    },
  };
}

/** Cline's own answers to `initialize` and `session/new`, as recorded. */
const CLINE_RECORDING = readFileSync(join(__dirname, 'fixtures/acp/cline/ordewell-tool.jsonl'), 'utf8').split('\n').filter(Boolean).map((text) => JSON.parse(text) as { dir: string; line?: { id?: number; result?: unknown } });
const clineAnswer = (id: number) => CLINE_RECORDING.find((entry) => entry.dir === 'in' && entry.line?.id === id)!.line!.result as { sessionId?: string };
const CLINE_SESSION = clineAnswer(2).sessionId!;

/**
 * Cline over ACP, in the words its recordings show: it reads the Ordewell
 * server from the settings file `CLINE_MCP_SETTINGS_PATH` names, once, as it
 * starts; every call's title is `<tool>: <summary>`, an MCP tool named
 * `<server>__<tool>` and given the kind `other` like a native one; and with
 * `--auto-approve true` it asks about nothing.
 */
function cline(script: FakeRunnerScript): FakeRunner {
  const kit = fakeSpawn([]);
  const agents: FakeAcpAgent[] = [];
  let calls = 0;
  const steps = (): FakeAcpStep[] => [
    { expect: 'initialize', reply: clineAnswer(1) },
    { expect: 'session/new', reply: clineAnswer(2) },
    script.reply === undefined
      ? { expect: 'session/prompt' }
      : { expect: 'session/prompt', reply: (_params: unknown, agent: FakeAcpAgent) => { agent.send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: script.reply } })); return { stopReason: 'end_turn' }; } },
  ];
  const update = (body: Record<string, unknown>) => ({ sessionId: CLINE_SESSION, update: body });
  const settings = { env: 'CLINE_MCP_SETTINGS_PATH', servers: (contents: string) => Object.entries((JSON.parse(contents) as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> }).mcpServers).map(([name, server]) => ({ name, ...server })) };
  const spawn: SpawnFn = (cmd, argv, options) => {
    const proc = kit.spawn(cmd, argv, options);
    const agent = new FakeAcpAgent(steps(), { settings });
    agent.attach(proc as unknown as FakeAgentProcess, options.env);
    agents.push(agent);
    return proc;
  };
  const agent = () => agents[agents.length - 1];
  const ask = async (title: string, kind: string): Promise<RunnerAnswer> => {
    const toolCallId = `call_${++calls}`;
    // Cline reports the call before it asks about it, under the same title.
    agent().send('session/update', update({ sessionUpdate: 'tool_call_update', toolCallId, title, kind, status: 'pending', rawInput: {} }));
    let outcome: { outcome?: string; optionId?: string } | undefined;
    void agent().ask('session/request_permission', {
      sessionId: CLINE_SESSION,
      toolCall: { toolCallId, title, kind, status: 'pending', rawInput: {} },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    }).then((answer) => { outcome = (answer.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome ?? {}; });
    const answer = await answered(() => outcome);
    return answer === undefined ? 'open' : answer.optionId?.startsWith('allow') ? 'allow' : 'deny';
  };
  const allowsAll = () => kit.lastArgs().join(' ').includes('--auto-approve true');
  const settingsOf = (n: number) => {
    const contents = agents[n]?.settingsReads[0]?.contents;
    return contents ? settings.servers(contents) : [];
  };
  return {
    // Cline's key is handed in as Ordewell's environment would hold it, so no fake reads Cline's own store.
    deps: { ...baseDeps(spawn, noHttp), workspaceEnv: async () => ({ CLINE_API_KEY: 'sk-fake' }) },
    launches: () => agents.length,
    injectedUrl: (n = agents.length - 1) => settingsOf(n).find((server) => server.name === 'ordewell')?.url ?? null,
    commandLine: () => kit.lastArgs().join(' '),
    launched: () => kit.launches(),
    received: () => writtenStrings(kit.processes),
    preAllows: async (name) => allowsAll() || (await ask(`${name}: {}`, 'other')) === 'allow',
    // The contract rides in the first prompt: Cline has no channel apart from it.
    instructions: () => ((agent().requests('session/prompt')[0]?.params as { prompt?: Array<{ text?: string }> } | undefined)?.prompt ?? []).map((part) => part.text ?? '').join('\n'),
    turnOpen: async () => { await answered(() => (agent().requests('session/prompt').length > 0 ? true : undefined)); },
    callOrdewellTool: (tool) => {
      agent().send('session/update', update({ sessionUpdate: 'tool_call', toolCallId: `call_${tool}`, title: `ordewell__${tool}: {}`, kind: 'other', status: 'pending', rawInput: {} }));
      agent().send('session/update', update({ sessionUpdate: 'tool_call_update', toolCallId: `call_${tool}`, status: 'in_progress' }));
    },
    askOrdewellTool: (tool) => ask(`ordewell__${tool}: {}`, 'other'),
    askWrite: () => ask('apply_patch: {"input":"*** Begin Patch\\n*** Add File: a.txt\\n+x\\n*** End Patch"}', 'other'),
    say: (text) => {
      agent().send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }));
    },
    killed: (n) => kit.processes[n]?.killed ?? false,
    withServer: (start) => {
      if (!start.mcp) return start;
      const used = script.attach === 'connected';
      return { ...start, mcp: { ...start.mcp, contact: { contacted: () => used, whenContacted: async () => used } } };
    },
  };
}

/** Gemini CLI's own answers to `initialize` and `session/new`, as recorded. */
const GEMINI_RECORDING = readFileSync(join(__dirname, 'fixtures/acp/gemini-cli/ordewell-tool.jsonl'), 'utf8').split('\n').filter(Boolean).map((text) => JSON.parse(text) as { dir: string; line?: { id?: number; result?: unknown } });
const geminiAnswer = (id: number) => GEMINI_RECORDING.find((entry) => entry.dir === 'in' && entry.line?.id === id)!.line!.result as { sessionId?: string };
const GEMINI_SESSION = geminiAnswer(2).sessionId!;

/**
 * Gemini CLI over ACP, in the words its recordings show: a call id is the
 * tool's name, `__` and a counter, an MCP tool named `mcp_<server>_<tool>`;
 * a call's title is the call as the model wrote it, and with no arguments
 * the tool's display name (`formatToolDescription` in Gemini 0.66.0). Its
 * mode is set with `session/set_mode`; in `yolo` it asks about nothing.
 */
function geminiCli(script: FakeRunnerScript): FakeRunner {
  const kit = fakeSpawn([]);
  const agents: FakeAcpAgent[] = [];
  let calls = 0;
  const steps = (): FakeAcpStep[] => [
    { expect: 'initialize', reply: geminiAnswer(1) },
    { expect: 'session/new', reply: geminiAnswer(2) },
    // In a trusted folder Gemini contacts the server while the session is
    // made, the only attach evidence ACP leaves (ADR-0060, R5).
    ...(script.attach === 'connected' ? [{ run: (agent: FakeAcpAgent) => { void agent.listMcpTools().catch(() => undefined); } }] : []),
    // A task sets its mode; a planner sets none, as the planner recording shows.
    { expect: 'session/set_mode', optional: true, reply: {} },
    script.reply === undefined
      ? { expect: 'session/prompt' }
      : { expect: 'session/prompt', reply: (_params: unknown, agent: FakeAcpAgent) => { agent.send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: script.reply } })); return { stopReason: 'end_turn' }; } },
  ];
  const update = (body: Record<string, unknown>) => ({ sessionId: GEMINI_SESSION, update: body });
  const spawn: SpawnFn = (cmd, argv, options) => {
    const proc = kit.spawn(cmd, argv, options);
    const agent = new FakeAcpAgent(steps());
    agent.attach(proc as unknown as FakeAgentProcess);
    agents.push(agent);
    return proc;
  };
  const agent = () => agents[agents.length - 1];
  const ask = async (tool: string, kind: string, title: string): Promise<RunnerAnswer> => {
    const toolCallId = `${tool}__call_${++calls}`;
    let outcome: { outcome?: string; optionId?: string } | undefined;
    void agent().ask('session/request_permission', {
      sessionId: GEMINI_SESSION,
      toolCall: { toolCallId, status: 'pending', title, content: [], locations: [], kind },
      options: [
        { optionId: 'proceed_always', name: 'Allow for this session', kind: 'allow_always' },
        { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
      ],
    }).then((answer) => { outcome = (answer.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome ?? {}; });
    const answer = await answered(() => outcome);
    return answer === undefined ? 'open' : answer.optionId?.startsWith('proceed') ? 'allow' : 'deny';
  };
  const allowsAll = () => agent().requests('session/set_mode').some((request) => (request.params as { modeId?: string }).modeId === 'yolo');
  return {
    deps: baseDeps(spawn, noHttp),
    launches: () => agents.length,
    injectedUrl: (n = agents.length - 1) => agents[n]?.mcpServers.find((server) => server.name === 'ordewell')?.url ?? null,
    commandLine: () => kit.lastArgs().join(' '),
    launched: () => kit.launches(),
    received: () => writtenStrings(kit.processes),
    preAllows: async (name) => allowsAll() || (await ask(name, 'other', `${name}(from: fake)`)) === 'allow',
    // The contract rides in the first prompt: Gemini has no channel apart from it.
    instructions: () => ((agent().requests('session/prompt')[0]?.params as { prompt?: Array<{ text?: string }> } | undefined)?.prompt ?? []).map((part) => part.text ?? '').join('\n'),
    turnOpen: async () => { await answered(() => (agent().requests('session/prompt').length > 0 ? true : undefined)); },
    callOrdewellTool: (tool) => {
      const toolCallId = `mcp_ordewell_${tool}__call_${++calls}`;
      agent().send('session/update', update({ sessionUpdate: 'tool_call', toolCallId, status: 'pending', title: `${tool} (ordewell MCP Server)`, content: [], locations: [], kind: 'other' }));
      agent().send('session/update', update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress' }));
    },
    askOrdewellTool: (tool) => ask(`mcp_ordewell_${tool}`, 'other', `${tool}(from: fake)`),
    askWrite: () => ask('write_file', 'edit', 'Writing to a.txt'),
    say: (text) => {
      agent().send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }));
    },
    killed: (n) => kit.processes[n]?.killed ?? false,
    withServer: (start) => {
      if (!start.mcp) return start;
      const used = script.attach === 'connected';
      return { ...start, mcp: { ...start.mcp, contact: { contacted: () => used, whenContacted: async () => used } } };
    },
  };
}

/** Cursor's own answers to `initialize` and `session/new`, as recorded. */
const CURSOR_RECORDING = readFileSync(join(__dirname, 'fixtures/acp/cursor-agent/ordewell-tool.jsonl'), 'utf8').split('\n').filter(Boolean).map((text) => JSON.parse(text) as { dir: string; line?: { id?: number; method?: string; result?: unknown } });
const cursorAnswer = (id: number) => CURSOR_RECORDING.find((entry) => entry.dir === 'in' && entry.line?.id === id && entry.line.method === undefined)!.line!.result as { sessionId?: string };
const CURSOR_SESSION = cursorAnswer(2).sessionId!;

/**
 * Cursor's CLI over ACP, in the words its recordings show: every MCP call is
 * first reported as "MCP: tool" and asked about as `<server>-<tool>: <tool>`,
 * a command as itself in backticks. Its mode is a launch flag: under
 * `--force` it asks about nothing.
 */
function cursorAgent(script: FakeRunnerScript): FakeRunner {
  const kit = fakeSpawn([]);
  const agents: FakeAcpAgent[] = [];
  let calls = 0;
  const steps = (): FakeAcpStep[] => [
    { expect: 'initialize', reply: cursorAnswer(1) },
    { expect: 'session/new', reply: cursorAnswer(2) },
    // Cursor contacts the server while the session is made, the only attach
    // evidence ACP leaves (ADR-0060, R5).
    ...(script.attach === 'connected' ? [{ run: (agent: FakeAcpAgent) => { void agent.listMcpTools().catch(() => undefined); } }] : []),
    script.reply === undefined
      ? { expect: 'session/prompt' }
      : { expect: 'session/prompt', reply: (_params: unknown, agent: FakeAcpAgent) => { agent.send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: script.reply } })); return { stopReason: 'end_turn' }; } },
  ];
  const update = (body: Record<string, unknown>) => ({ sessionId: CURSOR_SESSION, update: body });
  const spawn: SpawnFn = (cmd, argv, options) => {
    // `cursor-agent --version`, a restricted start's check of the build: the kit answers it.
    if (isProbe(argv, cmd)) return kit.spawn(cmd, argv, options);
    const proc = kit.spawn(cmd, argv, options);
    const agent = new FakeAcpAgent(steps());
    agent.attach(proc as unknown as FakeAgentProcess);
    agents.push(agent);
    return proc;
  };
  const agent = () => agents[agents.length - 1];
  // Cursor reports a call before it asks about it, and the adapter pairs the
  // request with that report.
  const ask = async (title: string, kind: string, reportTitle: string): Promise<RunnerAnswer> => {
    const toolCallId = `call-fake-${++calls}\nfc_fake_0`;
    agent().send('session/update', update({ sessionUpdate: 'tool_call', toolCallId, title: reportTitle, kind, status: 'pending', rawInput: {} }));
    let outcome: { outcome?: string; optionId?: string } | undefined;
    void agent().ask('session/request_permission', {
      sessionId: CURSOR_SESSION,
      toolCall: { toolCallId, title, kind, status: 'pending', content: [] },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    }).then((answer) => { outcome = (answer.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome ?? {}; });
    const answer = await answered(() => outcome);
    return answer === undefined ? 'open' : answer.optionId?.startsWith('allow') ? 'allow' : 'deny';
  };
  const allowsAll = () => kit.lastArgs().includes('--force');
  const askTool = (tool: string) => ask(`ordewell-${tool}: ${tool}`, 'other', 'MCP: tool');
  return {
    deps: baseDeps(spawn, noHttp),
    launches: () => agents.length,
    injectedUrl: (n = agents.length - 1) => agents[n]?.mcpServers.find((server) => server.name === 'ordewell')?.url ?? null,
    commandLine: () => kit.lastArgs().join(' '),
    launched: () => kit.launches(),
    received: () => writtenStrings(kit.processes),
    preAllows: async (name) => allowsAll() || (await askTool(name)) === 'allow',
    // The contract rides in the first prompt: Cursor has no channel apart from it.
    instructions: () => ((agent().requests('session/prompt')[0]?.params as { prompt?: Array<{ text?: string }> } | undefined)?.prompt ?? []).map((part) => part.text ?? '').join('\n'),
    turnOpen: async () => { await answered(() => (agent().requests('session/prompt').length > 0 ? true : undefined)); },
    callOrdewellTool: (tool) => {
      const toolCallId = `call-fake-${++calls}\nfc_fake_0`;
      agent().send('session/update', update({ sessionUpdate: 'tool_call', toolCallId, title: 'MCP: tool', kind: 'other', status: 'pending', rawInput: {} }));
      agent().send('session/update', update({ sessionUpdate: 'tool_call_update', toolCallId, title: `ordewell: ${tool}`, rawInput: { providerIdentifier: 'ordewell', toolName: tool, args: {} } }));
      agent().send('session/update', update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress' }));
    },
    askOrdewellTool: askTool,
    askWrite: () => ask('`touch a.txt`', 'execute', '`touch a.txt`'),
    say: (text) => {
      agent().send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }));
    },
    killed: (n) => kit.processes[n]?.killed ?? false,
    withServer: (start) => {
      if (!start.mcp) return start;
      const used = script.attach === 'connected';
      return { ...start, mcp: { ...start.mcp, contact: { contacted: () => used, whenContacted: async () => used } } };
    },
  };
}

/** goose's own answers to `initialize` and `session/new`, as recorded. */
const GOOSE_RECORDING = readFileSync(join(__dirname, 'fixtures/acp/goose/ordewell-tool.jsonl'), 'utf8').split('\n').filter(Boolean).map((text) => JSON.parse(text) as { dir: string; line?: { id?: number; method?: string; result?: unknown } });
const gooseAnswer = (id: number) => GOOSE_RECORDING.find((entry) => entry.dir === 'in' && entry.line?.id === id && entry.line.method === undefined)!.line!.result as { sessionId?: string; configOptions?: Array<{ id: string }> };
const GOOSE_SESSION = gooseAnswer(2).sessionId!;

/**
 * goose over ACP, in the words its recordings show: it reports a call before
 * it asks about it, titles both in its own words (`ordewell: task complete`,
 * `write · a.txt`) with the kind `other`, and names the tool and its
 * extension only in the report's `_meta.goose.toolCall`. Its mode is a config
 * option: under `auto` it asks about nothing.
 */
function goose(script: FakeRunnerScript): FakeRunner {
  const kit = fakeSpawn([]);
  const agents: FakeAcpAgent[] = [];
  let calls = 0;
  let mode = 'auto';
  // It answers a setting with the whole list, the new value in it. A task
  // sets its mode and its model; a planner given no model sets nothing.
  const setting = (): FakeAcpStep => ({
    expect: 'session/set_config_option',
    optional: true,
    reply: (params: unknown) => {
      const { configId, value } = params as { configId: string; value: string };
      if (configId === 'mode') mode = value;
      return { configOptions: gooseAnswer(2).configOptions!.map((option) => (option.id === configId ? { ...option, currentValue: value } : option)) };
    },
  });
  const steps = (): FakeAcpStep[] => [
    { expect: 'initialize', reply: gooseAnswer(1) },
    { expect: 'session/new', reply: gooseAnswer(2) },
    // goose contacts the server while the session is made, the only attach
    // evidence ACP leaves (ADR-0060, R5).
    ...(script.attach === 'connected' ? [{ run: (agent: FakeAcpAgent) => { void agent.listMcpTools().catch(() => undefined); } }] : []),
    setting(),
    setting(),
    script.reply === undefined
      ? { expect: 'session/prompt' }
      : { expect: 'session/prompt', reply: (_params: unknown, agent: FakeAcpAgent) => { agent.send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: script.reply } })); return { stopReason: 'end_turn' }; } },
  ];
  const update = (body: Record<string, unknown>) => ({ sessionId: GOOSE_SESSION, update: body });
  const spawn: SpawnFn = (cmd, argv, options) => {
    mode = 'auto';
    const proc = kit.spawn(cmd, argv, options);
    const agent = new FakeAcpAgent(steps());
    agent.attach(proc as unknown as FakeAgentProcess);
    agents.push(agent);
    return proc;
  };
  const agent = () => agents[agents.length - 1];
  const report = (toolCallId: string, title: string, toolName: string) => {
    const extensionName = toolName.startsWith('ordewell__') ? 'ordewell' : 'developer';
    agent().send('session/update', update({ sessionUpdate: 'tool_call', toolCallId, title, rawInput: {}, _meta: { goose: { toolCall: { toolName, extensionName } } } }));
  };
  const ask = async (toolName: string, title: string): Promise<RunnerAnswer> => {
    const toolCallId = `call_fake_${++calls}`;
    report(toolCallId, title, toolName);
    if (mode === 'auto') return 'allow';
    let outcome: { outcome?: string; optionId?: string } | undefined;
    void agent().ask('session/request_permission', {
      sessionId: GOOSE_SESSION,
      toolCall: { toolCallId, kind: 'other', status: 'pending', title, rawInput: {} },
      options: [
        { optionId: 'allow_always', name: 'allow_always', kind: 'allow_always' },
        { optionId: 'allow_once', name: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'reject_once', kind: 'reject_once' },
        { optionId: 'reject_always', name: 'reject_always', kind: 'reject_always' },
      ],
    }).then((answer) => { outcome = (answer.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome ?? {}; });
    const answer = await answered(() => outcome);
    return answer === undefined ? 'open' : answer.optionId?.startsWith('allow') ? 'allow' : 'deny';
  };
  const spoken = (name: string) => `ordewell: ${name.replace(/^ordewell__/, '').replaceAll('_', ' ')}`;
  return {
    deps: baseDeps(spawn, noHttp),
    launches: () => agents.length,
    injectedUrl: (n = agents.length - 1) => agents[n]?.mcpServers.find((server) => server.name === 'ordewell')?.url ?? null,
    commandLine: () => kit.lastArgs().join(' '),
    launched: () => kit.launches(),
    received: () => writtenStrings(kit.processes),
    preAllows: async (name) => (await ask(name, spoken(name))) === 'allow',
    // The contract rides in the first prompt: goose has no channel apart from it.
    instructions: () => ((agent().requests('session/prompt')[0]?.params as { prompt?: Array<{ text?: string }> } | undefined)?.prompt ?? []).map((part) => part.text ?? '').join('\n'),
    turnOpen: async () => { await answered(() => (agent().requests('session/prompt').length > 0 ? true : undefined)); },
    callOrdewellTool: (tool) => {
      const toolCallId = `call_fake_${++calls}`;
      report(toolCallId, spoken(tool), `ordewell__${tool}`);
      agent().send('session/update', update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress' }));
    },
    askOrdewellTool: (tool) => ask(`ordewell__${tool}`, spoken(tool)),
    askWrite: () => ask('write', 'write · a.txt'),
    say: (text) => {
      agent().send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }));
    },
    killed: (n) => kit.processes[n]?.killed ?? false,
    withServer: (start) => {
      if (!start.mcp) return start;
      const used = script.attach === 'connected';
      return { ...start, mcp: { ...start.mcp, contact: { contacted: () => used, whenContacted: async () => used } } };
    },
  };
}

/** agy's own answers to `initialize` and `session/new`, as recorded. */
const AGY_RECORDING = readFileSync(join(__dirname, 'fixtures/acp/antigravity-cli/ordewell-tool.jsonl'), 'utf8').split('\n').filter(Boolean).map((text) => JSON.parse(text) as { dir: string; line?: { id?: number; method?: string; result?: unknown } });
const agyAnswer = (id: number) => AGY_RECORDING.find((entry) => entry.dir === 'in' && entry.line?.id === id && entry.line.method === undefined)!.line!.result as { sessionId?: string; configOptions?: Array<{ id: string }> };
const AGY_SESSION = agyAnswer(2).sessionId!;

/**
 * Antigravity CLI over ACP, in the words its recordings show: it reports a
 * call and asks about it under its own `name` for the tool (`write_file`,
 * `mcp_ordewell_task_complete`), titles a call to an MCP tool `Run <name>`
 * with the kind `other`, and offers `allow` and `deny`. Started with
 * `--dangerously-skip-permissions` it asks about nothing.
 */
function antigravityCli(script: FakeRunnerScript): FakeRunner {
  const kit = fakeSpawn([]);
  const agents: FakeAcpAgent[] = [];
  let calls = 0;
  let asks = true;
  // It answers a setting with the whole list, the new value in it: a task sets its model.
  const setting = (): FakeAcpStep => ({
    expect: 'session/set_config_option',
    optional: true,
    reply: (params: unknown) => {
      const { configId, value } = params as { configId: string; value: string };
      return { configOptions: agyAnswer(2).configOptions!.map((option) => (option.id === configId ? { ...option, currentValue: value } : option)) };
    },
  });
  const steps = (): FakeAcpStep[] => [
    { expect: 'initialize', reply: agyAnswer(1) },
    { expect: 'session/new', reply: agyAnswer(2) },
    // agy contacts the server while the session is made, the only attach
    // evidence ACP leaves (ADR-0060, R5).
    ...(script.attach === 'connected' ? [{ run: (agent: FakeAcpAgent) => { void agent.listMcpTools().catch(() => undefined); } }] : []),
    setting(),
    setting(),
    script.reply === undefined
      ? { expect: 'session/prompt' }
      : { expect: 'session/prompt', reply: (_params: unknown, agent: FakeAcpAgent) => { agent.send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: script.reply } })); return { stopReason: 'end_turn' }; } },
  ];
  const update = (body: Record<string, unknown>) => ({ sessionId: AGY_SESSION, update: body });
  const spawn: SpawnFn = (cmd, argv, options) => {
    asks = !argv.includes('--dangerously-skip-permissions');
    const proc = kit.spawn(cmd, argv, options);
    const agent = new FakeAcpAgent(steps());
    agent.attach(proc as unknown as FakeAgentProcess);
    agents.push(agent);
    return proc;
  };
  const agent = () => agents[agents.length - 1];
  const call = (toolCallId: string, name: string, title: string, status: string) =>
    ({ toolCallId, name, title, kind: name.startsWith('mcp_') ? 'other' : 'edit', status, rawInput: {} });
  const ask = async (name: string, title: string): Promise<RunnerAnswer> => {
    const toolCallId = `call_fake_${++calls}`;
    agent().send('session/update', update({ sessionUpdate: 'tool_call', ...call(toolCallId, name, title, 'in_progress') }));
    if (!asks) return 'allow';
    let outcome: { outcome?: string; optionId?: string } | undefined;
    void agent().ask('session/request_permission', {
      sessionId: AGY_SESSION,
      toolCall: { sessionUpdate: 'tool_call', ...call(toolCallId, name, title, 'pending') },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    }).then((answer) => { outcome = (answer.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome ?? {}; });
    const answer = await answered(() => outcome);
    return answer === undefined ? 'open' : answer.optionId === 'allow' ? 'allow' : 'deny';
  };
  return {
    deps: baseDeps(spawn, noHttp),
    launches: () => agents.length,
    injectedUrl: (n = agents.length - 1) => agents[n]?.mcpServers.find((server) => server.name === 'ordewell')?.url ?? null,
    commandLine: () => kit.lastArgs().join(' '),
    launched: () => kit.launches(),
    received: () => writtenStrings(kit.processes),
    preAllows: async (name) => (await ask(name, `Run ${name}`)) === 'allow',
    // The contract rides in the first prompt.
    instructions: () => ((agent().requests('session/prompt')[0]?.params as { prompt?: Array<{ text?: string }> } | undefined)?.prompt ?? []).map((part) => part.text ?? '').join('\n'),
    turnOpen: async () => { await answered(() => (agent().requests('session/prompt').length > 0 ? true : undefined)); },
    callOrdewellTool: (tool) => {
      const toolCallId = `call_fake_${++calls}`;
      agent().send('session/update', update({ sessionUpdate: 'tool_call', ...call(toolCallId, `mcp_ordewell_${tool}`, `Run mcp_ordewell_${tool}`, 'in_progress') }));
    },
    askOrdewellTool: (tool) => ask(`mcp_ordewell_${tool}`, `Run mcp_ordewell_${tool}`),
    askWrite: () => ask('write_file', 'File a.txt'),
    say: (text) => {
      agent().send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }));
    },
    killed: (n) => kit.processes[n]?.killed ?? false,
    withServer: (start) => {
      if (!start.mcp) return start;
      const used = script.attach === 'connected';
      return { ...start, mcp: { ...start.mcp, contact: { contacted: () => used, whenContacted: async () => used } } };
    },
  };
}

/** Grok Build's own answers to `initialize` and `session/new`, as recorded. */
const GROK_RECORDING = readFileSync(join(__dirname, 'fixtures/acp/grok-build/ordewell-tool.jsonl'), 'utf8').split('\n').filter(Boolean).map((text) => JSON.parse(text) as { dir: string; line?: { id?: number; method?: string; result?: unknown; params?: unknown } });
const grokAnswer = (id: number) => GROK_RECORDING.find((entry) => entry.dir === 'in' && entry.line?.id === id && entry.line.method === undefined)!.line!.result as { sessionId?: string; configOptions?: Array<{ id: string }> };
const GROK_SESSION = grokAnswer(2).sessionId!;
/** The options Grok offers on every request, as recorded. */
const GROK_OPTIONS = (GROK_RECORDING.find((entry) => entry.dir === 'in' && entry.line?.method === 'session/request_permission')!.line!.params as { options: unknown[] }).options;

/**
 * Grok Build over ACP, in the words its recordings show: it names its own
 * tool for a call in `_meta['x.ai/tool'].name` (`write`, `use_tool`), reaches
 * an MCP tool through `use_tool` with the tool's `<server>__<tool>` in
 * `rawInput.tool_name`, and asks about every call it does not run itself,
 * offering `allow-once` and `reject-once`. It has no mode to start in: the
 * adapter answers for the autonomous one. Its contract rides in
 * `session/new`'s `_meta.rules`. It runs on the OpenRouter key Ordewell
 * holds here, the only key a planner of it starts on.
 */
function grokBuild(script: FakeRunnerScript): FakeRunner {
  const kit = fakeSpawn([]);
  const agents: FakeAcpAgent[] = [];
  let calls = 0;
  const setting = (): FakeAcpStep => ({
    expect: 'session/set_config_option',
    optional: true,
    reply: (params: unknown) => {
      const { configId, value } = params as { configId: string; value: string };
      return { configOptions: grokAnswer(2).configOptions!.map((option) => (option.id === configId ? { ...option, currentValue: value } : option)) };
    },
  });
  const steps = (): FakeAcpStep[] => [
    { expect: 'initialize', reply: grokAnswer(1) },
    { expect: 'session/new', reply: grokAnswer(2) },
    // Grok lists the server's tools while the session is made, the only attach evidence ACP leaves (ADR-0060, R5).
    ...(script.attach === 'connected' ? [{ run: (agent: FakeAcpAgent) => { void agent.listMcpTools().catch(() => undefined); } }] : []),
    setting(),
    script.reply === undefined
      ? { expect: 'session/prompt' }
      : { expect: 'session/prompt', reply: (_params: unknown, agent: FakeAcpAgent) => { agent.send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: script.reply } })); return { stopReason: 'end_turn' }; } },
  ];
  const update = (body: Record<string, unknown>) => ({ sessionId: GROK_SESSION, update: body });
  const spawn: SpawnFn = (cmd, argv, options) => {
    // `grok --version`, a restricted start's check of the build: the kit answers it.
    if (isProbe(argv, cmd)) return kit.spawn(cmd, argv, options);
    const proc = kit.spawn(cmd, argv, options);
    const agent = new FakeAcpAgent(steps());
    agent.attach(proc as unknown as FakeAgentProcess);
    agents.push(agent);
    return proc;
  };
  const agent = () => agents[agents.length - 1];
  const call = (toolCallId: string, tool: string, used: string | null, status: string) => ({
    toolCallId,
    title: used ?? `Write \`a.txt\``,
    kind: used ? 'other' : 'edit',
    status,
    rawInput: used ? { variant: 'UseTool', tool_name: used, tool_input: {} } : { file_path: 'a.txt', content: 'x' },
    _meta: { 'x.ai/tool': { version: 1, name: tool, kind: tool, namespace: 'grok_build' } },
  });
  const ask = async (tool: string, used: string | null): Promise<RunnerAnswer> => {
    const toolCallId = `call_fake_${++calls}`;
    agent().send('session/update', update({ sessionUpdate: 'tool_call', ...call(toolCallId, tool, used, 'pending') }));
    let outcome: { outcome?: string; optionId?: string } | undefined;
    void agent().ask('session/request_permission', { sessionId: GROK_SESSION, toolCall: call(toolCallId, tool, used, 'pending'), options: GROK_OPTIONS })
      .then((answer) => { outcome = (answer.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome ?? {}; });
    const answer = await answered(() => outcome);
    return answer === undefined ? 'open' : answer.optionId === 'allow-once' || answer.optionId === 'always-allow' ? 'allow' : 'deny';
  };
  const ordewell = (tool: string) => `ordewell__${tool}`;
  return {
    deps: { ...baseDeps(spawn, noHttp), workspaceEnv: async () => ({ OPENROUTER_API_KEY: 'sk-or-fake', AI_PROVIDER: 'openrouter', ORCHESTRATOR_MODEL: 'openai/gpt-4.1' }) },
    launches: () => agents.length,
    injectedUrl: (n = agents.length - 1) => agents[n]?.mcpServers.find((server) => server.name === 'ordewell')?.url ?? null,
    commandLine: () => kit.lastArgs().join(' '),
    launched: () => kit.launches(),
    received: () => writtenStrings(kit.processes),
    preAllows: async (name) => (await ask(name.startsWith('ordewell__') ? 'use_tool' : name, name.startsWith('ordewell__') ? name : null)) === 'allow',
    instructions: () => ((agent().requests('session/new')[0]?.params as { _meta?: { rules?: string } } | undefined)?._meta?.rules ?? ''),
    turnOpen: async () => { await answered(() => (agent().requests('session/prompt').length > 0 ? true : undefined)); },
    callOrdewellTool: (tool) => {
      agent().send('session/update', update({ sessionUpdate: 'tool_call', ...call(`call_fake_${++calls}`, 'use_tool', ordewell(tool), 'in_progress') }));
    },
    askOrdewellTool: (tool) => ask('use_tool', ordewell(tool)),
    askWrite: () => ask('write', null),
    say: (text) => {
      agent().send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }));
    },
    killed: (n) => kit.processes[n]?.killed ?? false,
    withServer: (start) => {
      if (!start.mcp) return start;
      const used = script.attach === 'connected';
      return { ...start, mcp: { ...start.mcp, contact: { contacted: () => used, whenContacted: async () => used } } };
    },
  };
}

/**
 * Pi over its RPC mode, as the recordings in `fixtures/pi/` show it: a
 * `prompt` opens a run that `agent_settled` ends, Ordewell's server comes
 * from the extension file `-e` names, and Pi asks about nothing: a tool runs
 * when its start's `--tools` list holds it, or always without one. Its only
 * questions are an extension's dialogs, as a `confirm` before a write.
 */
function pi(script: FakeRunnerScript): FakeRunner {
  const servers: Array<{ url: string; headers: Record<string, string> } | null> = [];
  const answers = new Map<string, Record<string, unknown>>();
  let asks = 0;
  const line = (value: unknown) => `${JSON.stringify(value)}\n`;
  const kit: FakeSpawnResult = silentSpawn((written, proc) => {
    for (const text of written.split('\n').filter(Boolean)) {
      const msg = JSON.parse(text) as { id?: string; type?: string };
      if (msg.type === 'extension_ui_response' && msg.id) answers.set(msg.id, msg);
      if (msg.type !== 'prompt') continue;
      proc.emitStdout(line({ id: msg.id, type: 'response', command: 'prompt', success: true }) + line({ type: 'agent_start' }));
      if (script.reply !== undefined) {
        const message = { role: 'assistant', content: [{ type: 'text', text: script.reply }] };
        proc.emitStdout(line({ type: 'message_start', message }) + line({ type: 'message_end', message }) + line({ type: 'agent_settled', aborted: false }));
      }
    }
  });
  // The extension is read at spawn, as Pi loads it: it is removed with the process.
  const serverOf = (launch: FakeLaunch): { url: string; headers: Record<string, string> } | null => {
    const extension = [...launch.files].find(([file]) => file.endsWith('ordewell.ts'))?.[1];
    const config = extension ? /const CONFIG = (.*);/.exec(extension)?.[1] : undefined;
    return config ? (JSON.parse(config) as { server: { url: string; headers: Record<string, string> } }).server : null;
  };
  const spawn: SpawnFn = (cmd, argv, options) => {
    const proc = kit.spawn(cmd, argv, options);
    const server = serverOf(kit.lastLaunch());
    servers.push(server);
    // Pi connects to the server its extension registers as the session starts, which is the attach.
    if (server && script.attach === 'connected') {
      const client = new Client({ name: 'pi', version: '1.5.2' });
      void client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } })).then(() => client.listTools()).catch(() => undefined);
    }
    return proc;
  };
  const proc = () => kit.processes[kit.processes.length - 1];
  const preAllows = (name: string): boolean => {
    const args = kit.lastArgs();
    const at = args.indexOf('--tools');
    return at < 0 || args[at + 1].split(',').some((entry) => (entry.endsWith('*') ? name.startsWith(entry.slice(0, -1)) : name === entry));
  };
  const say = (text: string) => {
    const message = { role: 'assistant', content: [{ type: 'text', text }] };
    proc().emitStdout(line({ type: 'message_start', message }) + line({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } }) + line({ type: 'message_end', message }));
  };
  return {
    deps: baseDeps(spawn, noHttp),
    launches: () => kit.processes.length,
    injectedUrl: (n = servers.length - 1) => servers[n]?.url ?? null,
    commandLine: () => kit.lastArgs().join(' '),
    launched: () => kit.launches(),
    received: () => writtenStrings(kit.processes),
    preAllows,
    instructions: () => flagFile(kit.lastLaunch(), '--append-system-prompt') ?? '',
    turnOpen: async () => { await answered(() => (proc()?.written.some((w) => w.includes('"type":"prompt"')) ? true : undefined)); },
    callOrdewellTool: (tool) => {
      proc().emitStdout(line({ type: 'tool_execution_start', toolCallId: `call_${tool}`, toolName: `mcp__ordewell__${tool}`, args: {} }));
    },
    // Pi asks about no tool: one its start allows runs, and there is no other.
    askOrdewellTool: async (tool) => (preAllows(`mcp__ordewell__${tool}`) ? 'allow' : 'deny'),
    // An extension's gate before a write, Pi's only way to ask.
    askWrite: async () => {
      const id = `confirm-${++asks}`;
      proc().emitStdout(line({ type: 'extension_ui_request', id, method: 'confirm', title: 'Write a.txt?', message: 'An extension asks before each write.' }));
      const answer = await answered(() => answers.get(id));
      return answer === undefined ? 'open' : answer.confirmed === true ? 'allow' : 'deny';
    },
    say,
    killed: (n) => kit.processes[n]?.killed ?? false,
    withServer: (start) => {
      if (!start.mcp) return start;
      const used = script.attach === 'connected';
      return { ...start, mcp: { ...start.mcp, contact: { contacted: () => used, whenContacted: async () => used } } };
    },
  };
}

/** dsh's own answers to `initialize` and `session/new`, as recorded. */
const DSH_RECORDING = readFileSync(join(__dirname, 'fixtures/acp/deepseek-harness/ordewell-tool.jsonl'), 'utf8').split('\n').filter(Boolean).map((text) => JSON.parse(text) as { dir: string; line?: { id?: number; method?: string; result?: unknown } });
const dshAnswer = (id: number) => DSH_RECORDING.find((entry) => entry.dir === 'in' && entry.line?.id === id && entry.line.method === undefined)!.line!.result as { sessionId?: string };
const DSH_SESSION = dshAnswer(2).sessionId!;

/**
 * DeepSeek Harness over ACP, in the words its recordings show: it reports a
 * call under the tool's own name as its title (`write`,
 * `mcp__ordewell__task_complete`) with the kind `other`, and a request carries
 * the call's id alone, with `allow-once` and `reject-once`. It needs a key
 * Ordewell can hand it, here as Ordewell's environment would hold one.
 */
function deepseekHarness(script: FakeRunnerScript): FakeRunner {
  const kit = fakeSpawn([]);
  const agents: FakeAcpAgent[] = [];
  let calls = 0;
  const steps = (): FakeAcpStep[] => [
    { expect: 'initialize', reply: dshAnswer(1) },
    { expect: 'session/new', reply: dshAnswer(2) },
    // dsh contacts the server while the session is made, the only attach
    // evidence ACP leaves (ADR-0060, R5).
    ...(script.attach === 'connected' ? [{ run: (agent: FakeAcpAgent) => { void agent.listMcpTools().catch(() => undefined); } }] : []),
    script.reply === undefined
      ? { expect: 'session/prompt' }
      : { expect: 'session/prompt', reply: (_params: unknown, agent: FakeAcpAgent) => { agent.send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: script.reply } })); return { stopReason: 'end_turn' }; } },
  ];
  const update = (body: Record<string, unknown>) => ({ sessionId: DSH_SESSION, update: body });
  const spawn: SpawnFn = (cmd, argv, options) => {
    const proc = kit.spawn(cmd, argv, options);
    const agent = new FakeAcpAgent(steps());
    agent.attach(proc as unknown as FakeAgentProcess);
    agents.push(agent);
    return proc;
  };
  const agent = () => agents[agents.length - 1];
  const report = (toolCallId: string, title: string) => agent().send('session/update', update({ sessionUpdate: 'tool_call', toolCallId, title, kind: 'other', status: 'in_progress', rawInput: {} }));
  const ask = async (title: string): Promise<RunnerAnswer> => {
    const toolCallId = `call_fake_${++calls}`;
    report(toolCallId, title);
    let outcome: { outcome?: string; optionId?: string } | undefined;
    void agent().ask('session/request_permission', {
      sessionId: DSH_SESSION,
      toolCall: { toolCallId },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    }).then((answer) => { outcome = (answer.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome ?? {}; });
    const answer = await answered(() => outcome);
    return answer === undefined ? 'open' : answer.optionId === 'allow-once' ? 'allow' : 'deny';
  };
  return {
    deps: { ...baseDeps(spawn, noHttp), workspaceEnv: async () => ({ OPENROUTER_API_KEY: 'sk-or-fake' }) },
    launches: () => agents.length,
    injectedUrl: (n = agents.length - 1) => agents[n]?.mcpServers.find((server) => server.name === 'ordewell')?.url ?? null,
    commandLine: () => kit.lastArgs().join(' '),
    launched: () => kit.launches(),
    received: () => writtenStrings(kit.processes),
    preAllows: async (name) => (await ask(name)) === 'allow',
    // The contract rides in the first prompt: dsh has no channel apart from it.
    instructions: () => ((agent().requests('session/prompt')[0]?.params as { prompt?: Array<{ text?: string }> } | undefined)?.prompt ?? []).map((part) => part.text ?? '').join('\n'),
    turnOpen: async () => { await answered(() => (agent().requests('session/prompt').length > 0 ? true : undefined)); },
    callOrdewellTool: (tool) => {
      const toolCallId = `call_fake_${++calls}`;
      report(toolCallId, `mcp__ordewell__${tool}`);
    },
    askOrdewellTool: (tool) => ask(`mcp__ordewell__${tool}`),
    askWrite: () => ask('write'),
    say: (text) => {
      agent().send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }));
    },
    killed: (n) => kit.processes[n]?.killed ?? false,
    withServer: (start) => {
      if (!start.mcp) return start;
      const used = script.attach === 'connected';
      return { ...start, mcp: { ...start.mcp, contact: { contacted: () => used, whenContacted: async () => used } } };
    },
  };
}

/** Kimi Code's own answers to `initialize` and `session/new`, as recorded. */
const KIMI_RECORDING = readFileSync(join(__dirname, 'fixtures/acp/kimi-code/ordewell-tool.jsonl'), 'utf8').split('\n').filter(Boolean).map((text) => JSON.parse(text) as { dir: string; line?: { id?: number; method?: string; result?: unknown } });
const kimiAnswer = (id: number) => KIMI_RECORDING.find((entry) => entry.dir === 'in' && entry.line?.id === id && entry.line.method === undefined)!.line!.result as { sessionId?: string; configOptions?: Array<{ id: string }> };
const KIMI_SESSION = kimiAnswer(2).sessionId!;

/**
 * Kimi Code over ACP, in the words its recordings show: it titles a call and
 * its request with the tool's own name (`Write`, `mcp__ordewell__task_complete`),
 * gives a request no kind, and offers `approve_once`, `approve_always` and
 * `reject`. In `default` it asks about every call this fake makes; in `yolo`
 * about none. It runs on a key Ordewell holds, the only route a planner takes,
 * so every start carries a model (ADR-0060, R9).
 */
function kimiCode(script: FakeRunnerScript): FakeRunner {
  const kit = fakeSpawn([]);
  const agents: FakeAcpAgent[] = [];
  let calls = 0;
  let mode = 'default';
  const steps = (): FakeAcpStep[] => [
    { expect: 'initialize', reply: kimiAnswer(1) },
    { expect: 'session/new', reply: kimiAnswer(2) },
    // Kimi contacts the server while the session is made (ADR-0060, R5).
    ...(script.attach === 'connected' ? [{ run: (agent: FakeAcpAgent) => { void agent.listMcpTools().catch(() => undefined); } }] : []),
    {
      expect: 'session/set_config_option',
      optional: true,
      reply: (params: unknown) => {
        const { configId, value } = params as { configId: string; value: string };
        if (configId === 'mode') mode = value;
        return { configOptions: kimiAnswer(2).configOptions!.map((option) => (option.id === configId ? { ...option, currentValue: value } : option)) };
      },
    },
    script.reply === undefined
      ? { expect: 'session/prompt' }
      : { expect: 'session/prompt', reply: (_params: unknown, agent: FakeAcpAgent) => { agent.send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: script.reply } })); return { stopReason: 'end_turn' }; } },
  ];
  const update = (body: Record<string, unknown>) => ({ sessionId: KIMI_SESSION, update: body });
  const spawn: SpawnFn = (cmd, argv, options) => {
    // `kimi doctor`, a restricted start's check of its config, passes: the kit answers it.
    if (isProbe(argv)) return kit.spawn(cmd, argv, options);
    mode = 'default';
    const proc = kit.spawn(cmd, argv, options);
    const agent = new FakeAcpAgent(steps());
    agent.attach(proc as unknown as FakeAgentProcess);
    agents.push(agent);
    return proc;
  };
  const agent = () => agents[agents.length - 1];
  const report = (toolCallId: string, title: string) =>
    agent().send('session/update', update({ sessionUpdate: 'tool_call', toolCallId, title, kind: title.startsWith('mcp__') ? 'other' : 'edit', status: 'pending', content: [] }));
  const ask = async (title: string): Promise<RunnerAnswer> => {
    const toolCallId = `0:call_fake_${++calls}`;
    // Kimi's own write is asked for as its subagent's was in the fail-open
    // recording, with no report of the call: a report of a tool of Kimi's
    // own ends a restricted start before any request (kimiCode.test.ts).
    if (title.startsWith('mcp__')) report(toolCallId, title);
    if (mode === 'yolo') return 'allow';
    let outcome: { outcome?: string; optionId?: string } | undefined;
    void agent().ask('session/request_permission', {
      sessionId: KIMI_SESSION,
      options: [
        { optionId: 'approve_once', name: 'Approve once', kind: 'allow_once' },
        { optionId: 'approve_always', name: 'Approve for this session', kind: 'allow_always' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
      toolCall: { toolCallId, title, content: [] },
    }).then((answer) => { outcome = (answer.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome ?? {}; });
    const answer = await answered(() => outcome);
    return answer === undefined ? 'open' : answer.optionId?.startsWith('approve') ? 'allow' : 'deny';
  };
  return {
    deps: { ...baseDeps(spawn, noHttp), workspaceEnv: async () => ({ OPENROUTER_API_KEY: 'sk-or-fake' }) },
    launches: () => agents.length,
    injectedUrl: (n = agents.length - 1) => agents[n]?.mcpServers.find((server) => server.name === 'ordewell')?.url ?? null,
    commandLine: () => kit.lastArgs().join(' '),
    launched: () => kit.launches(),
    received: () => writtenStrings(kit.processes),
    preAllows: async (name) => (await ask(name)) === 'allow',
    // The contract rides in the first prompt.
    instructions: () => ((agent().requests('session/prompt')[0]?.params as { prompt?: Array<{ text?: string }> } | undefined)?.prompt ?? []).map((part) => part.text ?? '').join('\n'),
    turnOpen: async () => { await answered(() => (agent().requests('session/prompt').length > 0 ? true : undefined)); },
    callOrdewellTool: (tool) => {
      const toolCallId = `0:call_fake_${++calls}`;
      report(toolCallId, `mcp__ordewell__${tool}`);
      agent().send('session/update', update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress' }));
    },
    askOrdewellTool: (tool) => ask(`mcp__ordewell__${tool}`),
    askWrite: () => ask('Write'),
    say: (text) => {
      agent().send('session/update', update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }));
    },
    killed: (n) => kit.processes[n]?.killed ?? false,
    // On the key route the plan's model reaches Kimi at spawn, so a start names one.
    withServer: (start) => {
      const modelled: AgentStartOptions = start.model ? start : { ...start, model: 'openai/gpt-4.1' };
      if (!modelled.mcp) return modelled;
      const used = script.attach === 'connected';
      return { ...modelled, mcp: { ...modelled.mcp, contact: { contacted: () => used, whenContacted: async () => used } } };
    },
  };
}

/** A fake for every built-in runner, by runner id. */

/** A fake for every built-in runner, by runner id. */
export const FAKE_RUNNERS: Record<string, (script: FakeRunnerScript) => FakeRunner> = {
  'claude-code': claudeCode,
  codex,
  opencode: openCode,
  pi,
  'copilot-cli': copilotCli,
  'qwen-code': qwenCode,
  cline,
  'gemini-cli': geminiCli,
  'cursor-agent': cursorAgent,
  goose,
  'antigravity-cli': antigravityCli,
  'deepseek-harness': deepseekHarness,
  'grok-build': grokBuild,
  'kimi-code': kimiCode,
};
