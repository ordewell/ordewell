import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCodeAdapter } from '../ClaudeCodeAdapter';
import { CodexAdapter } from '../CodexAdapter';
import { OpenCodeAdapter } from '../OpenCodeAdapter';
import type { AgentAdapter, AgentProcessDeps, AgentStartOptions, TaskStartOptions } from '../AgentAdapter';
import { childEnv } from '../childEnv';
import { resolveTaskRunnerFlags } from '../../../plugins/resolveArgs';
import { CODEX_MANIFEST } from '../../../plugins/builtin/codex.manifest';
import { CLAUDE_CODE_MANIFEST } from '../../../plugins/builtin/claude-code.manifest';
import { OPENCODE_MANIFEST } from '../../../plugins/builtin/opencode.manifest';
import { ABSENT_REPO, codexAnswer, fakeProcessDeps, fakeSpawn, fixture, spawnedProcess, type ScriptedReply } from '../../__tests__/harnessTestKit';

/**
 * The runner side of `ordewell mcp`'s recursion guard (ADR-0083 S4): every
 * runner and planner Ordewell starts carries the marker naming its host, and
 * has the surface's client key, `ordewell-plans`, switched off, so a run
 * cannot plan through the user's own copy of the surface.
 */

/** The client key, as ADR-0083 S1 fixes it: written out here, not read from the code under test. */
const KEY = 'ordewell-plans';

afterEach(() => { vi.unstubAllEnvs(); });

describe('the marker', () => {
  it('names this host\'s process, whatever the host, the workspace or a launch set', () => {
    vi.stubEnv('ORDEWELL_RUNNER', '1');
    const env = childEnv('task runner', { host: process.env, workspace: { ORDEWELL_RUNNER: '2' }, launch: { ORDEWELL_RUNNER: '3' }, path: '/usr/bin', platform: 'linux' });
    expect(env.ORDEWELL_RUNNER).toBe(String(process.pid));
  });

  it('is one variable on Windows, whatever spelling the host or the workspace used', () => {
    vi.stubEnv('Ordewell_Runner', '1');
    const env = childEnv('planner', { host: process.env, workspace: { ordewell_runner: '2' }, path: 'C:\\bin', platform: 'win32' });
    expect(Object.entries(env).filter(([name]) => name.toUpperCase() === 'ORDEWELL_RUNNER')).toEqual([['ORDEWELL_RUNNER', String(process.pid)]]);
  });
});

describe('the MCP client\'s own variables', () => {
  // Claude Code sets CLAUDE_PROJECT_DIR for the stdio servers it starts (its MCP docs): a daemon `ordewell mcp` starts must not hand project A's to every later runner.
  it('are kept from the daemon `ordewell mcp` starts, and from its runners', () => {
    expect(childEnv('daemon', { host: { CLAUDE_PROJECT_DIR: '/a', CLAUDECODE: '1', PATH: '/bin' }, platform: 'linux' })).toEqual({ PATH: '/bin' });
    vi.stubEnv('CLAUDE_PROJECT_DIR', '/a');
    expect(childEnv('task runner', { host: process.env, path: '/usr/bin', platform: 'linux' }).CLAUDE_PROJECT_DIR).toBeUndefined();
  });
});

/** Just enough of `opencode serve` for a session to start. */
const serveFetch = (async (input: unknown, init?: RequestInit) => {
  if (init?.method !== 'POST' || !String(input).endsWith('/session')) throw new Error(`unrouted request: ${String(input)}`);
  return { ok: true, status: 200, json: async () => ({ id: 'ses_1' }) } as unknown as Response;
}) as unknown as typeof fetch;

function deps(spawned: ReturnType<typeof fakeSpawn>, envs: NodeJS.ProcessEnv[]): AgentProcessDeps {
  return fakeProcessDeps(
    (command, args, options) => { envs.push(options.env); return spawned.spawn(command, args, options); },
    { fetch: serveFetch, platform: 'linux', workspaceEnv: async () => ({}) },
  );
}

const planner: AgentStartOptions = { kind: 'planner', cwd: ABSENT_REPO, systemPrompt: 'plan read-only' };
const changeTask = (mode: string, flags: TaskStartOptions['flags']): TaskStartOptions => ({ kind: 'task', cwd: ABSENT_REPO, mode, flags });

interface Started { adapter: AgentAdapter; spawned: ReturnType<typeof fakeSpawn>; env: NodeJS.ProcessEnv }

async function startClaude(opts: AgentStartOptions): Promise<Started> {
  const spawned = fakeSpawn([]);
  const envs: NodeJS.ProcessEnv[] = [];
  const adapter = new ClaudeCodeAdapter(deps(spawned, envs));
  await adapter.start(opts);
  return { adapter, spawned, env: envs[0] };
}

async function startCodex(opts: AgentStartOptions, replies: ScriptedReply[]): Promise<Started> {
  const spawned = fakeSpawn(replies);
  const envs: NodeJS.ProcessEnv[] = [];
  const adapter = new CodexAdapter(deps(spawned, envs));
  await adapter.start(opts);
  return { adapter, spawned, env: envs[0] };
}

async function startOpenCode(opts: AgentStartOptions): Promise<Started> {
  const spawned = fakeSpawn([]);
  const envs: NodeJS.ProcessEnv[] = [];
  const adapter = new OpenCodeAdapter(deps(spawned, envs));
  const started = adapter.start(opts);
  (await spawnedProcess(spawned)).emitStdout('opencode server listening on http://127.0.0.1:4096\n');
  await started;
  return { adapter, spawned, env: envs[0] };
}

const claudeTask = changeTask('acceptEdits', resolveTaskRunnerFlags(CLAUDE_CODE_MANIFEST, { mode: 'acceptEdits' }));
const codexTask = changeTask('agent', resolveTaskRunnerFlags(CODEX_MANIFEST, { mode: 'agent' }));
const openCodeTask = changeTask('build', resolveTaskRunnerFlags(OPENCODE_MANIFEST, { mode: 'build' }));

const starts: Array<[string, () => Promise<Started>]> = [
  ['a Claude Code planner', () => startClaude(planner)],
  ['a Claude Code change task', () => startClaude(claudeTask)],
  ['a Codex planner', () => startCodex(planner, [fixture('codex', 'handshake'), fixture('codex', 'new-conversation')])],
  ['a Codex change task', () => startCodex(codexTask, [fixture('codex', 'handshake'), codexAnswer('task-thread')])],
  ['an OpenCode planner', () => startOpenCode(planner)],
  ['an OpenCode change task', () => startOpenCode(openCodeTask)],
];

describe('every runner and planner Ordewell starts', () => {
  it.each(starts)('%s carries the marker naming this host', async (_label, start) => {
    const { adapter, env } = await start();
    try {
      expect(env.ORDEWELL_RUNNER).toBe(String(process.pid));
    } finally { adapter.dispose(); }
  });
});

/** The tools a `--disallowedTools` list names. */
function disallowed(args: string[]): string[] {
  const at = args.indexOf('--disallowedTools');
  return at === -1 ? [] : args[at + 1].split(',');
}

describe('Claude Code', () => {
  it.each([['planner', planner], ['change task', claudeTask]] as const)('denies the whole surface server to a %s', async (_label, opts) => {
    const { adapter, spawned } = await startClaude(opts);
    try {
      // A rule naming the server alone denies every tool it serves.
      expect(disallowed(spawned.lastArgs())).toContain(`mcp__${KEY}`);
    } finally { adapter.dispose(); }
  });
});

interface ThreadStart { method?: string; params?: { config?: { mcp_servers?: Record<string, Record<string, unknown>> } } }

describe('Codex', () => {
  it.each([
    ['planner', planner, [fixture('codex', 'handshake'), fixture('codex', 'new-conversation')]],
    ['change task', codexTask, [fixture('codex', 'handshake'), codexAnswer('task-thread')]],
  ] as const)('switches the surface server off in a %s\'s thread config, as an entry Codex accepts with or without one of the user\'s', async (_label, opts, replies) => {
    const { adapter, spawned } = await startCodex(opts, [...replies]);
    try {
      const thread = spawned.processes[0].written.map((w) => JSON.parse(w) as ThreadStart).find((w) => w.method === 'thread/start');
      const entry = thread?.params?.config?.mcp_servers?.[KEY];
      expect(entry?.enabled).toBe(false);
      // Codex refuses an entry naming neither a command nor a URL ("invalid transport", codex-rs/config/src/mcp_types.rs).
      expect(typeof entry?.command).toBe('string');
    } finally { adapter.dispose(); }
  });
});

describe('OpenCode', () => {
  const configOf = (env: NodeJS.ProcessEnv) => JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? 'null') as { model?: string; mcp?: Record<string, unknown> } | null;

  it.each([['planner', planner], ['change task', openCodeTask]] as const)('switches the surface server off for a %s through its inline configuration', async (_label, opts) => {
    const { adapter, env } = await startOpenCode(opts);
    try {
      expect(configOf(env)?.mcp?.[KEY]).toEqual({ enabled: false });
    } finally { adapter.dispose(); }
  });

  it('switches off one the inherited configuration names, keeping the rest of it', async () => {
    vi.stubEnv('OPENCODE_CONFIG_CONTENT', JSON.stringify({ model: 'host/model', mcp: { [KEY]: { type: 'local', command: ['ordewell', 'mcp'] }, notes: { type: 'local', command: ['notes'] } } }));
    const { adapter, env } = await startOpenCode(openCodeTask);
    try {
      expect(configOf(env)).toEqual({ model: 'host/model', mcp: { [KEY]: { type: 'local', command: ['ordewell', 'mcp'], enabled: false }, notes: { type: 'local', command: ['notes'] } } });
    } finally { adapter.dispose(); }
  });
});
