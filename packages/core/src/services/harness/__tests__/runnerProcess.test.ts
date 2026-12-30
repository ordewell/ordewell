import { describe, it, expect, afterEach, vi } from 'vitest';
import { ClaudeCodeAdapter } from '../ClaudeCodeAdapter';
import { OpenCodeAdapter } from '../OpenCodeAdapter';
import { CodexAdapter } from '../CodexAdapter';
import type { AgentAdapter, AgentEvent, AgentProcessDeps, TaskStartOptions } from '../AgentAdapter';
import { ABSENT_REPO, fakeProcessDeps, fakeSpawn, spawnedProcess } from '../../__tests__/harnessTestKit';
import { OPENCODE_PLANNER_PERMISSION } from '../openCodeOrdewell';
import type { PlacedLaunch, RunnerLaunch } from '../../executionLease';

/**
 * What the harness adapters owe the runner process they start, whatever its
 * protocol: a write racing its death must not take the host down with it,
 * and the host's own debugging and nesting variables stay with the host.
 */

/** Just enough of `opencode serve` for a planner session to start. */
const serveFetch = (async (input: unknown, init?: RequestInit) => {
  if (init?.method !== 'POST' || !String(input).endsWith('/session')) throw new Error(`unrouted request: ${String(input)}`);
  return { ok: true, status: 200, json: async () => ({ id: 'ses_1' }) } as unknown as Response;
}) as unknown as typeof fetch;

function deps(spawned: ReturnType<typeof fakeSpawn>, workspace: Record<string, string> = {}, envs: NodeJS.ProcessEnv[] = []): AgentProcessDeps {
  return fakeProcessDeps(
    (command, args, options) => { envs.push(options.env); return spawned.spawn(command, args, options); },
    { fetch: serveFetch, platform: 'linux', workspaceEnv: async () => workspace },
  );
}

async function startOpenCode(spawned: ReturnType<typeof fakeSpawn>, processDeps = deps(spawned)): Promise<OpenCodeAdapter> {
  const adapter = new OpenCodeAdapter(processDeps);
  const started = adapter.start({ kind: 'planner', cwd: ABSENT_REPO, systemPrompt: 'plan read-only' });
  (await spawnedProcess(spawned)).emitStdout('opencode server listening on http://127.0.0.1:4096\n');
  await started;
  return adapter;
}

const taskStart: TaskStartOptions = { kind: 'task', cwd: ABSENT_REPO, mode: 'acceptEdits', flags: { permissionMode: 'acceptEdits', modeSettings: {} } };

function epipe(): Error {
  return Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
}

describe('a write to a dying runner', () => {
  it('does not throw from the stdio adapter\'s stdin', async () => {
    const spawned = fakeSpawn([]);
    const adapter = new ClaudeCodeAdapter(deps(spawned));
    await adapter.start(taskStart);
    expect(() => spawned.processes[0].stdin!.emit('error', epipe())).not.toThrow();
    adapter.dispose();
  });

  it('does not throw from the OpenCode server\'s stdin', async () => {
    const spawned = fakeSpawn([]);
    const adapter = await startOpenCode(spawned);
    expect(() => spawned.processes[0].stdin!.emit('error', epipe())).not.toThrow();
    adapter.dispose();
  });
});

describe('the environment a runner starts under', () => {
  /** The user's own `ordewell mcp`, off in every OpenCode Ordewell starts (ADR-0083 S4.3). */
  const SURFACE_OFF = { 'ordewell-plans': { enabled: false } };
  const HOST_ONLY = ['CLAUDECODE', 'NODE_OPTIONS', 'NODE_INSPECT', 'NODE_DEBUG'];

  afterEach(() => { vi.unstubAllEnvs(); });

  it('starts OpenCode in its workspace when the host and workspace supply a different PWD', async () => {
    vi.stubEnv('PWD', '/daemon');
    const spawned = fakeSpawn([]);
    const envs: NodeJS.ProcessEnv[] = [];
    const adapter = await startOpenCode(spawned, deps(spawned, { PWD: '/stale-workspace' }, envs));
    try {
      expect(envs[0].PWD).toBe(ABSENT_REPO);
    } finally {
      adapter.dispose();
    }
  });

  function hostLaunchedFromClaudeCode(): void {
    vi.stubEnv('CLAUDECODE', '1');
    vi.stubEnv('NODE_OPTIONS', '--inspect');
    vi.stubEnv('NODE_INSPECT', '1');
    vi.stubEnv('NODE_DEBUG', 'net');
    vi.stubEnv('ORDEWELL_TEST_KEPT', 'yes');
  }

  const adapters: Array<[string, (spawned: ReturnType<typeof fakeSpawn>, processDeps: AgentProcessDeps) => Promise<AgentAdapter>]> = [
    ['the stdio adapter', async (_spawned, processDeps) => {
      const adapter = new ClaudeCodeAdapter(processDeps);
      await adapter.start(taskStart);
      return adapter;
    }],
    ['the OpenCode adapter', startOpenCode],
  ];

  it.each(adapters)('%s leaves the host\'s nesting and debugging variables behind', async (_label, start) => {
    hostLaunchedFromClaudeCode();
    const spawned = fakeSpawn([]);
    const envs: NodeJS.ProcessEnv[] = [];
    const adapter = await start(spawned, deps(spawned, {}, envs));
    for (const name of HOST_ONLY) expect(envs[0]).not.toHaveProperty(name);
    expect(envs[0].ORDEWELL_TEST_KEPT).toBe('yes');
    adapter.dispose();
  });

  // What each agent's shell tool sets for the commands it runs, read from the agents' own builds
  // (Claude Code 2.1.330, Codex 0.170.0, OpenCode), and seen set in an Antigravity CLI 1.5.22 shell
  // command's environment, and what VS Code hands an MCP server it starts: a daemon started from either carries them.
  const PARENT_SESSION = {
    CLAUDE_CODE_SESSION_ID: '925f0553-parent',
    CLAUDE_CODE_CHILD_SESSION: '1',
    CLAUDE_CODE_CHILD_NOTES_DIR: '/home/u/.claude/projects/p/925f0553/notes',
    CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/claude-501/messaging.sock',
    CLAUDE_CODE_MESSAGING_TOKEN: 'parent-messaging-synthetic',
    CLAUDE_CODE_SESSION_ATTENDED: '0',
    CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS: '925f0553-parent',
    CLAUDE_CODE_BRIDGE_SESSION_ID: 'bridge-parent',
    CLAUDE_CODE_STARTER_MAY_HOLD_CONNECTOR_FILE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
    CLAUDE_CODE_EXECPATH: '/opt/claude/bin/claude.exe',
    CLAUDE_PID: '4711',
    CLAUDE_EFFORT: 'high',
    CODEX_THREAD_ID: 'thread-parent',
    CODEX_TOOL_CALL_ID: 'call-parent',
    OPENCODE_SESSION_ID: 'ses_parent',
    ANTIGRAVITY_CONVERSATION_ID: 'conversation-parent',
    ANTIGRAVITY_TRAJECTORY_ID: 'trajectory-parent',
    ANTIGRAVITY_CSRF_TOKEN: 'parent-csrf-synthetic',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41000-parent',
    ANTIGRAVITY_LS_VERSION: 'cli-1.5.22-parent',
    ANTIGRAVITY_AGENT: '1-parent',
    ANTIGRAVITY_AGENTAPI_EXE: '/opt/antigravity/antigravity-parent',
    ANTIGRAVITY_PROJECT_ID: 'default-cli-project-parent',
    ANTIGRAVITY_SOURCE_METADATA: '{"tool":{"conversationId":"parent"}}',
    // What VS Code's extension host hands the MCP servers it starts, `ordewell mcp` among them (ADR-0083 S6).
    VSCODE_IPC_HOOK: '/tmp/vscode-parent-main.sock',
    VSCODE_IPC_HOOK_CLI: '/tmp/vscode-ipc-parent.sock',
    VSCODE_PID: '4242-parent',
    VSCODE_PARENT_PID: '4243-parent',
    VSCODE_CRASH_REPORTER_PROCESS_TYPE: 'extensionHost-parent',
    VSCODE_ESM_ENTRYPOINT: 'vs/workbench/api/node/extensionHostProcess-parent',
    VSCODE_HANDLES_UNCAUGHT_ERRORS: 'true-parent',
    VSCODE_CODE_CACHE_PATH: '/home/u/.config/Code/CachedData/parent',
  };
  // What a user sets on purpose to point an agent at an endpoint, a model, an account or a proxy.
  const AGENT_CONFIGURATION = {
    ANTHROPIC_BASE_URL: 'https://gateway.example/anthropic',
    ANTHROPIC_MODEL: 'claude-sonnet-5-5',
    CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CONFIG_DIR: '/home/u/.claude-work',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '32000',
    OPENAI_BASE_URL: 'https://gateway.example/openai',
    CODEX_HOME: '/home/u/.codex-work',
    HTTPS_PROXY: 'http://proxy.example:3128',
    ANTIGRAVITY_APP_DATA_DIR: '/home/u/.gemini/antigravity-cli',
  };

  it.each(adapters)('%s leaves a parent agent session\'s identity and messaging token behind, under any spelling, and keeps what configures an agent', async (_label, start) => {
    for (const [name, value] of Object.entries(PARENT_SESSION)) vi.stubEnv(name, value);
    vi.stubEnv('Claude_Code_Messaging_Token', 'parent-messaging-synthetic-2');
    for (const [name, value] of Object.entries(AGENT_CONFIGURATION)) vi.stubEnv(name, value);
    const spawned = fakeSpawn([]);
    const envs: NodeJS.ProcessEnv[] = [];
    const adapter = await start(spawned, deps(spawned, {}, envs));
    const parentNames = new Set([...Object.keys(PARENT_SESSION), 'CLAUDECODE']);
    expect(Object.keys(envs[0]).filter((name) => parentNames.has(name.toUpperCase()))).toEqual([]);
    expect(Object.values(envs[0]).some((value) => value?.includes('parent'))).toBe(false);
    for (const [name, value] of Object.entries(AGENT_CONFIGURATION)) expect(envs[0][name]).toBe(value);
    adapter.dispose();
  });

  it.each(adapters)('%s leaves a parent Ordewell\'s MCP tokens behind, under any spelling', async (_label, start) => {
    vi.stubEnv('ORDEWELL_MCP_TOKEN_0', 'Bearer parent-synthetic-0');
    vi.stubEnv('Ordewell_Mcp_Token_3', 'Bearer parent-synthetic-3');
    vi.stubEnv('ORDEWELL_TEST_KEPT', 'yes');
    const spawned = fakeSpawn([]);
    const envs: NodeJS.ProcessEnv[] = [];
    const adapter = await start(spawned, deps(spawned, {}, envs));
    expect(Object.keys(envs[0]).filter((name) => name.toUpperCase().startsWith('ORDEWELL_MCP_TOKEN_'))).toEqual([]);
    expect(envs[0].ORDEWELL_TEST_KEPT).toBe('yes');
    // Windows spells the one PATH key `Path` (withPath).
    expect(Object.entries(envs[0]).filter(([name]) => name.toUpperCase() === 'PATH').map(([, value]) => value)).toEqual(['/usr/bin']);
    adapter.dispose();
  });

  it.each(adapters)('%s never hands a runner the web-search key or URL, from the host or the workspace (ADR-0027)', async (_label, start) => {
    vi.stubEnv('ORDEWELL_WEB_SEARCH_KEY', 'BSA-synthetic');
    vi.stubEnv('Ordewell_Web_Search_Url', 'https://user:pass@search.example');
    vi.stubEnv('ORDEWELL_WEB_SEARCH', 'brave');
    const spawned = fakeSpawn([]);
    const envs: NodeJS.ProcessEnv[] = [];
    const adapter = await start(spawned, deps(spawned, { ORDEWELL_WEB_SEARCH_KEY: 'workspace-synthetic' }, envs));
    expect(Object.keys(envs[0]).filter((name) => /^ORDEWELL_WEB_SEARCH_(KEY|URL)$/i.test(name))).toEqual([]);
    expect(envs[0].ORDEWELL_WEB_SEARCH).toBe('brave');
    adapter.dispose();
  });

  it.each(adapters)('%s leaves a parent Ordewell\'s OpenCode server behind, from the host and the workspace alike', async (label, start) => {
    const parent = { type: 'remote', url: 'http://127.0.0.1:4999/mcp', headers: { Authorization: 'Bearer parent-synthetic' } };
    vi.stubEnv('OPENCODE_CONFIG_CONTENT', JSON.stringify({ model: 'host/model', mcp: { ordewell: parent }, permission: { 'ordewell_*': 'allow' } }));
    const workspace = { Opencode_Config_Content: JSON.stringify({ model: 'workspace/model', mcp: { ordewell: parent, other: { type: 'local', command: ['x'] } } }) };
    const spawned = fakeSpawn([]);
    const envs: NodeJS.ProcessEnv[] = [];
    const adapter = await start(spawned, deps(spawned, workspace, envs));
    expect(Object.values(envs[0]).some((value) => value?.includes('parent-synthetic'))).toBe(false);
    // The OpenCode planner's server carries Ordewell's own permission policy in place of any it inherited (ADR-0026), and no language server (ADR-0028).
    const planner = label === 'the OpenCode adapter' ? { lsp: false, permission: OPENCODE_PLANNER_PERMISSION, mcp: SURFACE_OFF } : {};
    expect(JSON.parse(envs[0].OPENCODE_CONFIG_CONTENT ?? 'null')).toEqual({ model: 'host/model', ...planner });
    expect(JSON.parse(envs[0].Opencode_Config_Content ?? 'null')).toEqual({ model: 'workspace/model', mcp: { other: { type: 'local', command: ['x'] } } });
    adapter.dispose();
  });

  /** A host that reports itself as Windows, whatever this machine is: Windows CI is where these cases otherwise first show. */
  async function onWindowsHost<T>(run: () => Promise<T>): Promise<T> {
    const real = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      return await run();
    } finally {
      if (real) Object.defineProperty(process, 'platform', real);
    }
  }

  const parentServer = { type: 'remote', url: 'http://127.0.0.1:4999/mcp', headers: { Authorization: 'Bearer parent-synthetic' } };
  const hostConfig = JSON.stringify({ model: 'host/model', mcp: { ordewell: parentServer }, permission: { 'ordewell_*': 'allow' } });
  const workspaceConfig = JSON.stringify({ model: 'workspace/model', mcp: { ordewell: parentServer, other: { type: 'local', command: ['x'] } } });
  const configsIn = (env: NodeJS.ProcessEnv) => Object.entries(env).filter(([name]) => name.toUpperCase() === 'OPENCODE_CONFIG_CONTENT').map(([name, value]) => [name, JSON.parse(value ?? 'null') as unknown]).sort(([a], [b]) => (String(a) < String(b) ? -1 : 1));

  it.each(adapters)('%s builds the environment by its runner\'s platform, not the host\'s, so a POSIX runner keeps both spellings on a Windows host', async (label, start) => {
    vi.stubEnv('OPENCODE_CONFIG_CONTENT', hostConfig);
    const spawned = fakeSpawn([]);
    const envs: NodeJS.ProcessEnv[] = [];
    const adapter = await onWindowsHost(() => start(spawned, deps(spawned, { Opencode_Config_Content: workspaceConfig }, envs)));
    const planner = label === 'the OpenCode adapter' ? { lsp: false, permission: OPENCODE_PLANNER_PERMISSION, mcp: SURFACE_OFF } : {};
    expect(configsIn(envs[0])).toEqual([
      ['OPENCODE_CONFIG_CONTENT', { model: 'host/model', ...planner }],
      ['Opencode_Config_Content', { model: 'workspace/model', mcp: { other: { type: 'local', command: ['x'] } } }],
    ]);
    adapter.dispose();
  });

  // Windows reads one variable whatever its case, and Node hands a child only the first spelling in sort order:
  // a second spelling would be dropped there unseen, so the workspace's has to replace the host's (ADR-0016).
  it.each(adapters)('%s on Windows hands one OpenCode configuration, the workspace\'s in its own spelling, without a parent Ordewell\'s server', async (label, start) => {
    vi.stubEnv('OPENCODE_CONFIG_CONTENT', hostConfig);
    const spawned = fakeSpawn([]);
    const envs: NodeJS.ProcessEnv[] = [];
    const adapter = await onWindowsHost(() => start(spawned, { ...deps(spawned, { Opencode_Config_Content: workspaceConfig }, envs), platform: 'win32' }));
    expect(Object.values(envs[0]).some((value) => value?.includes('parent-synthetic'))).toBe(false);
    const workspace = { model: 'workspace/model', mcp: { other: { type: 'local', command: ['x'] } } };
    expect(configsIn(envs[0])).toEqual(label === 'the OpenCode adapter'
      ? [['OPENCODE_CONFIG_CONTENT', { ...workspace, lsp: false, permission: OPENCODE_PLANNER_PERMISSION, mcp: { ...workspace.mcp, ...SURFACE_OFF } }]]
      : [['Opencode_Config_Content', workspace]]);
    adapter.dispose();
  });

  it.each(adapters)('%s starts its runner as the leader of a process group, so Stop reaches what it starts', async (_label, start) => {
    const spawned = fakeSpawn([]);
    const detached: Array<boolean | undefined> = [];
    const processDeps = deps(spawned);
    const adapter = await start(spawned, { ...processDeps, spawn: (command, args, options) => { detached.push(options.detached); return processDeps.spawn(command, args, options); } });
    expect(detached).toEqual([true]);
    adapter.dispose();
  });

  // `ordewell plan` and `run` start a daemon with no console on Windows, where each agent then opened a window of its own.
  it.each(adapters)('%s starts its runner with no console window', async (_label, start) => {
    const spawned = fakeSpawn([]);
    const hidden: unknown[] = [];
    const processDeps = deps(spawned);
    const adapter = await start(spawned, { ...processDeps, spawn: (command, args, options) => { hidden.push(options.windowsHide); return processDeps.spawn(command, args, options); } });
    expect(hidden).toEqual([true]);
    adapter.dispose();
  });

  it.each(adapters)('%s still passes one the workspace sets on purpose (ADR-0016)', async (_label, start) => {
    hostLaunchedFromClaudeCode();
    const spawned = fakeSpawn([]);
    const envs: NodeJS.ProcessEnv[] = [];
    const adapter = await start(spawned, deps(spawned, { NODE_OPTIONS: '--max-old-space-size=8192' }, envs));
    expect(envs[0].NODE_OPTIONS).toBe('--max-old-space-size=8192');
    expect(envs[0]).not.toHaveProperty('CLAUDECODE');
    adapter.dispose();
  });
});

describe('a runner that fails to start', () => {
  afterEach(() => { vi.useRealTimers(); });

  // Nobody holds an adapter whose start threw — neither caller assigns it —
  // so a process it left running would be orphaned for the host's lifetime.
  it('takes the Codex app-server down with a rejected initialize, reporting the rejection unchanged', async () => {
    const spawned = fakeSpawn([`${JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: 'unsupported client' } })}\n`]);
    const adapter = new CodexAdapter(deps(spawned));

    await expect(adapter.start({ kind: 'planner', cwd: ABSENT_REPO, systemPrompt: 'plan read-only' }))
      .rejects.toThrow(/^The Codex app-server rejected initialize: unsupported client$/);
    expect(spawned.processes[0].killed).toBe(true);
  });

  it('takes the Codex app-server down when its handshake times out, with its stderr in the message', async () => {
    vi.useFakeTimers();
    const spawned = fakeSpawn([]);
    const adapter = new CodexAdapter(deps(spawned));
    const started = adapter.start({ kind: 'planner', cwd: ABSENT_REPO, systemPrompt: 'plan read-only' });
    const rejected = expect(started).rejects.toThrow(/did not complete its handshake[\s\S]*exited with code unknown\.\n\nstill loading/);
    await vi.waitFor(() => expect(spawned.processes[0]?.written.length).toBeGreaterThan(0), { interval: 1 });
    spawned.processes[0].emitStderr('still loading');

    await vi.advanceTimersByTimeAsync(30_000);
    await rejected;
    expect(spawned.processes[0].killed).toBe(true);
  });

  it('takes the OpenCode server down when it never prints where it listens', async () => {
    vi.useFakeTimers();
    const spawned = fakeSpawn([]);
    const adapter = new OpenCodeAdapter(deps(spawned));
    const started = adapter.start({ kind: 'planner', cwd: ABSENT_REPO, systemPrompt: 'plan read-only' });
    const rejected = expect(started).rejects.toThrow(/^The OpenCode planner server did not start\.$/);
    await spawnedProcess(spawned);

    await vi.advanceTimersByTimeAsync(30_000);
    await rejected;
    expect(spawned.processes[0].killed).toBe(true);
    // Given up on, the scanner is detached rather than buffering the server's output for good.
    expect(spawned.processes[0].stdout!.listenerCount('data')).toBe(0);
  });

  it('takes the OpenCode server down when it hands back no session', async () => {
    const spawned = fakeSpawn([]);
    const processDeps = { ...deps(spawned), fetch: (async () => ({ ok: true, status: 200, json: async () => ({}) })) as unknown as typeof fetch };

    await expect(startOpenCode(spawned, processDeps)).rejects.toThrow('The OpenCode planner server did not return a session id.');
    expect(spawned.processes[0].killed).toBe(true);
  });
});

describe('a runner disposed while it is still starting', () => {
  // A Stop takes the adapter back while its start runs on. Nothing is running
  // yet for the dispose to kill, so a spawn that went ahead anyway would be a
  // process no one owns.
  const adapters: Array<[string, (processDeps: AgentProcessDeps) => AgentAdapter]> = [
    ['stdio', (processDeps) => new ClaudeCodeAdapter(processDeps)],
    ['server', (processDeps) => new OpenCodeAdapter(processDeps)],
  ];

  it.each(adapters)('never launches the %s runner', async (_name, make) => {
    const spawned = fakeSpawn([]);
    let envReady!: () => void;
    const slowEnv = new Promise<Record<string, string>>((resolve) => { envReady = () => resolve({}); });
    const adapter = make({ ...deps(spawned), workspaceEnv: () => slowEnv });
    const started = adapter.start(taskStart);
    const rejected = expect(started).rejects.toThrow();

    adapter.dispose();
    envReady();
    await rejected;

    expect(spawned.processes).toHaveLength(0);
  });
});

describe('the OpenCode server banner', () => {
  it('takes the address from stdout, not from a URL in a stderr warning', async () => {
    const spawned = fakeSpawn([]);
    const urls: string[] = [];
    const processDeps = { ...deps(spawned), fetch: ((input: unknown, init?: RequestInit) => { urls.push(String(input)); return serveFetch(input as string, init); }) as unknown as typeof fetch };
    const adapter = new OpenCodeAdapter(processDeps);
    const started = adapter.start({ kind: 'planner', cwd: ABSENT_REPO, systemPrompt: 'plan read-only' });
    await spawnedProcess(spawned);

    spawned.processes[0].emitStderr('Warning: could not reach https://models.dev/api.json\n');
    spawned.processes[0].emitStdout('opencode server listening on http://127.0.0.1:4096\n');
    await started;

    expect(urls[0]).toMatch(/^http:\/\/127\.0\.0\.1:4096\//);
    adapter.dispose();
  });

  it('stops scanning once the address is known', async () => {
    const spawned = fakeSpawn([]);
    const adapter = await startOpenCode(spawned);
    expect(spawned.processes[0].stdout!.listenerCount('data')).toBe(0);
    adapter.dispose();
  });
});

describe('a runner\'s last line', () => {
  // The pipe can close with a complete line still in the buffer — no trailing
  // newline to flush it. Acting on the process's `exit` also reads the line as
  // never having arrived and reports a bare "exited with code 0" instead, so
  // the runner's own last words replace the truth.
  it('is delivered when the process ends without a trailing newline', async () => {
    const spawned = fakeSpawn([]);
    const adapter = new ClaudeCodeAdapter(deps(spawned));
    await adapter.start(taskStart);
    const events: AgentEvent[] = [];
    const turn = adapter.send('go', (event) => events.push(event));
    await Promise.resolve();

    spawned.processes[0].emitStdout(JSON.stringify({ type: 'result', subtype: 'success', session_id: 's1', is_error: false, result: 'done' }));
    spawned.processes[0].exit(0);
    await turn;

    expect(events).toContainEqual({ type: 'turn_end' });
    expect(events.some((e) => e.type === 'error')).toBe(false);
    adapter.dispose();
  });
});

describe('a runner whose exit leaves its pipes held', () => {
  afterEach(() => { vi.useRealTimers(); });

  // A descendant holding the runner's stdout or stderr keeps the pipes open
  // past the runner's own exit, so 'close' never comes. The turn still ends,
  // a short grace after 'exit', with what had arrived.
  it('still ends the turn, delivering the last line that arrived', async () => {
    const spawned = fakeSpawn([]);
    const adapter = new ClaudeCodeAdapter(deps(spawned));
    await adapter.start(taskStart);
    vi.useFakeTimers();
    const events: AgentEvent[] = [];
    const turn = adapter.send('go', (event) => events.push(event));
    await Promise.resolve();

    spawned.processes[0].emitStdout(JSON.stringify({ type: 'result', subtype: 'success', session_id: 's1', is_error: false, result: 'done' }));
    spawned.processes[0].exitHoldingPipes(0);
    await vi.advanceTimersByTimeAsync(10_000);
    await turn;

    expect(events).toContainEqual({ type: 'turn_end' });
    adapter.dispose();
  });

  it('reports the death of a runner mid-turn, and its exit to the session', async () => {
    const spawned = fakeSpawn([]);
    const adapter = new ClaudeCodeAdapter(deps(spawned));
    await adapter.start(taskStart);
    vi.useFakeTimers();
    const exits: number[] = [];
    adapter.onProcessExit((code) => exits.push(code));
    const events: AgentEvent[] = [];
    const turn = adapter.send('go', (event) => events.push(event));
    await Promise.resolve();

    spawned.processes[0].emitStderr('fatal: out of memory\n');
    spawned.processes[0].exitHoldingPipes(3);
    await vi.advanceTimersByTimeAsync(10_000);
    await turn;

    expect(events).toContainEqual({ type: 'error', message: expect.stringMatching(/exited with code 3\.\n\nfatal: out of memory/), died: true });
    expect(exits).toEqual([3]);
    adapter.dispose();
  });
});

describe('a consumer that throws', () => {
  // The consumer is Ordewell, not the runner: its bug is not a bad protocol
  // line. Left alone it becomes an uncaught exception inside the stdout
  // listener, which takes the host down; instead the turn ends and the caller
  // hears the error.
  it('does not escape the stdout listener as an uncaught host exception', async () => {
    const spawned = fakeSpawn([]);
    const adapter = new ClaudeCodeAdapter(deps(spawned));
    await adapter.start(taskStart);
    const turn = adapter.send('go', (event) => { throw new Error(`consumer blew up on ${event.type}`); });
    const settled = expect(turn).rejects.toThrow('consumer blew up on assistant_text');
    await Promise.resolve();

    const assistant = JSON.stringify({ type: 'assistant', session_id: 's1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'hello' }] } });
    expect(() => spawned.processes[0].emitStdout(`${assistant}\n`)).not.toThrow();

    await settled;
    adapter.dispose();
  });
});

describe('a runner\'s output split mid-character', () => {
  /** `text` as bytes, cut inside its first multibyte character after `after`. */
  function splitInside(text: string, after: string): [Buffer, Buffer] {
    const bytes = Buffer.from(text);
    const cut = Buffer.byteLength(text.slice(0, text.indexOf(after) + after.length)) + 1;
    return [bytes.subarray(0, cut), bytes.subarray(cut)];
  }

  it('reaches the stdio adapter\'s protocol whole', async () => {
    const spawned = fakeSpawn([]);
    const adapter = new ClaudeCodeAdapter(deps(spawned));
    await adapter.start(taskStart);
    const events: AgentEvent[] = [];
    const turn = adapter.send('go', (event) => events.push(event));
    await Promise.resolve();

    const assistant = `${JSON.stringify({ type: 'assistant', session_id: 's1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'déjà 日本' }] } })}\n`;
    for (const part of splitInside(assistant, 'déjà ')) spawned.processes[0].stdout!.emit('data', part);
    spawned.processes[0].emitStdout(`${JSON.stringify({ type: 'result', subtype: 'success', session_id: 's1', is_error: false, result: 'déjà 日本' })}\n`);
    await turn;

    const text = events.filter((e) => e.type === 'assistant_text').map((e) => (e as { text: string }).text).join('');
    expect(text).toContain('déjà 日本');
    expect(text).not.toContain('�');
    adapter.dispose();
  });

  it('reaches the stdio adapter\'s failure message whole', async () => {
    const spawned = fakeSpawn([]);
    const adapter = new ClaudeCodeAdapter(deps(spawned));
    await adapter.start(taskStart);
    const events: AgentEvent[] = [];
    const turn = adapter.send('go', (event) => events.push(event));
    await Promise.resolve();

    for (const part of splitInside('Fehler: Schlüssel ungültig\n', 'Schl')) spawned.processes[0].stderr!.emit('data', part);
    spawned.processes[0].exit(1);
    await turn;

    expect(events).toContainEqual({ type: 'error', message: expect.stringContaining('Fehler: Schlüssel ungültig'), died: true });
  });
});

describe('a runner a lease placed elsewhere (ADR-0059 L5)', () => {
  const taskWithMcp: TaskStartOptions = { ...taskStart, mcp: { name: 'ordewell', url: 'http://127.0.0.1:9/mcp', headers: { Authorization: 'Bearer secret-token' } } };

  function placement() {
    const stop = vi.fn();
    const ended = vi.fn();
    const place = vi.fn(async (launch: RunnerLaunch): Promise<PlacedLaunch> => ({ command: 'docker', args: ['exec', 'box', launch.command, ...launch.args], env: { FROM_PLACEMENT: '1' }, stop, ended }));
    return { cwd: '/task/work/repo', place, stop, ended, reach: async (url: string) => url, blob: async () => undefined };
  }

  it('launches what the placement answers, with the host\'s workspace variables left behind', async () => {
    const spawned = fakeSpawn([]);
    const envs: NodeJS.ProcessEnv[] = [];
    const placed = placement();
    const adapter = new ClaudeCodeAdapter({ ...deps(spawned, { WORKSPACE_ONLY: 'x' }, envs), placement: placed });

    await adapter.start(taskStart);

    expect(spawned.lastCommand()).toBe('docker');
    expect(spawned.lastArgs().slice(0, 3)).toEqual(['exec', 'box', 'claude']);
    expect(envs[0]).toMatchObject({ FROM_PLACEMENT: '1' });
    expect(envs[0].WORKSPACE_ONLY).toBeUndefined();
    adapter.dispose();
  });

  it('tells it which files of this host the launch reads, so the one holding the token can go too', async () => {
    const spawned = fakeSpawn([]);
    const placed = placement();
    const adapter = new ClaudeCodeAdapter({ ...deps(spawned), placement: placed });

    await adapter.start(taskWithMcp);

    const { args, files, env } = placed.place.mock.calls[0][0];
    // The completion contract goes in a file as well (ADR-0010 §1).
    expect(files).toEqual(['--append-system-prompt-file', '--mcp-config'].map((flag) => args[args.indexOf(flag) + 1]));
    expect(JSON.stringify(env)).not.toContain('secret-token');
    adapter.dispose();
  });

  it('stops the process where it runs, since killing the client leaves it there', async () => {
    const spawned = fakeSpawn([]);
    const placed = placement();
    const adapter = new ClaudeCodeAdapter({ ...deps(spawned), placement: placed });
    await adapter.start(taskStart);

    adapter.dispose();

    expect(placed.stop).toHaveBeenCalledTimes(1);
  });

  it('says so too of one that never started, or a lease would wait for it', async () => {
    const spawned = fakeSpawn([]);
    const placed = placement();
    const adapter = new ClaudeCodeAdapter({ ...deps(spawned), exists: () => false, placement: placed });

    await expect(adapter.start(taskStart)).rejects.toThrow();

    expect(placed.ended).toHaveBeenCalledTimes(1);
    expect(placed.stop).not.toHaveBeenCalled();
  });

  it('says when the process has ended, so a lease can wait for it', async () => {
    const spawned = fakeSpawn([]);
    const placed = placement();
    const adapter = new ClaudeCodeAdapter({ ...deps(spawned), placement: placed });
    await adapter.start(taskStart);

    spawned.processes[0].emit('close', 0, null);

    expect(placed.ended).toHaveBeenCalledTimes(1);
    adapter.dispose();
  });
});
