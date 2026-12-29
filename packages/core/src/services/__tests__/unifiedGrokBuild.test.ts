import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONNECTORS } from '../harness/connectors';
import { CURSOR_AGENT_MANIFEST } from '../../plugins/builtin/cursor-agent.manifest';
import { GROK_BUILD_MANIFEST, GROK_FIRST_USE_NOTICE, UNIFIED_CURSOR_NOTICE } from '../../plugins/builtin/grok-build.manifest';
import { resolveTaskRunnerFlags } from '../../plugins/resolveArgs';
import type { AgentEvent, AgentProcessDeps, AgentStartOptions, TaskModeAgentAdapter } from '../harness/AgentAdapter';
import { OrdewellMcpServer, mcpClientConfig, type McpClientConfig } from '../mcp';
import { homeEnv, setEnv } from '../../testing';
import { claimRunnerFirstUseNotice } from '../RunnerFirstUseNotice';
import { StructuredRunner } from '../StructuredRunner';
import { RunnerRegistry } from '../../plugins/RunnerRegistry';
import { CURSOR_AGENT_PROFILE } from '../harness/cursorProfile';
import type { AcpAskedCall } from '../harness/acpProfiles';
import type { AcpToolCall } from '../harness/acpSchema';
import { fakeAcpSpawn, type FakeAcpStep } from './fakeAcpAgent';

/**
 * A planner and a read-only task refuse the vendor's unified Grok CLI under
 * `cursor-agent` or `grok`: the recordings at the end show their restrictions
 * not holding on it (ADR-0060, R3), and writable tasks running. Each layout
 * below is the one the vendor's own installer script leaves.
 */

const dirs: string[] = [];
const adapters: TaskModeAgentAdapter[] = [];
const servers: OrdewellMcpServer[] = [];
let home: string;

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ordewell-unified-grok-'));
  dirs.push(dir);
  return dir;
}

beforeEach(() => { home = tempDir(); });
afterEach(async () => {
  for (const adapter of adapters.splice(0)) adapter.dispose();
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function binary(path: string): void {
  mkdirSync(dirname(join(home, path)), { recursive: true });
  writeFileSync(join(home, path), '');
  chmodSync(join(home, path), 0o755);
}

function link(path: string, target: string): void {
  mkdirSync(dirname(join(home, path)), { recursive: true });
  symlinkSync(target, join(home, path));
}

/** https://x.ai/cli/unified/install.sh on a machine with no `cursor-agent` and no Cursor switch. */
function unifiedInstall(): void {
  binary('.grok/downloads/agent-host-2.0.13-macos-aarch64');
  link('.grok/bin/agent-host', '../downloads/agent-host-2.0.13-macos-aarch64');
  link('.local/bin/agent-host', join(home, '.grok/bin/agent-host'));
  link('.local/bin/cursor-agent', 'agent-host');
  for (const name of ['grok', 'agent', 'gork']) {
    link(`.grok/bin/${name}`, 'agent-host');
    link(`.local/bin/${name}`, join(home, `.grok/bin/${name}`));
  }
}

/** https://cursor.com/install: both names link into a folder of the version's own. */
function legacyCursorInstall(): void {
  binary('.local/share/cursor-agent/versions/2026.12.04-3564be9/cursor-agent');
  for (const name of ['agent', 'cursor-agent']) link(`.local/bin/${name}`, join(home, '.local/share/cursor-agent/versions/2026.12.04-3564be9/cursor-agent'));
}

/** https://x.ai/cli/install.sh; its updater keeps the version in the file's name. */
function legacyGrokInstall(file: string): void {
  binary(`.grok/downloads/${file}`);
  link('.grok/bin/grok', `../downloads/${file}`);
  link('.local/bin/grok', join(home, '.grok/bin/grok'));
}

async function mcp(kind: AgentStartOptions['kind']): Promise<McpClientConfig> {
  const server = new OrdewellMcpServer();
  servers.push(server);
  const credential = kind === 'planner'
    ? await server.issuePlannerToken({ sessionId: 's1' }, {} as never)
    : await server.issueTaskToken({ sessionId: 's1', taskId: 't1', attempt: 1 }, {} as never);
  return mcpClientConfig(credential);
}

/** What the fake agent says as it exits, so a start that reached it fails with these words and no refusal. */
const REACHED = 'the agent was started';

/** The runner's own connector, over the files under `home`; its agent process is a fake, which answers `grok --version` with `version`. */
function runner(id: 'cursor-agent' | 'grok-build', { version, versionExit = 0, ...over }: Partial<AgentProcessDeps> & { version?: string; versionExit?: number } = {}) {
  const asked: NodeJS.ProcessEnv[] = [];
  const spawned = fakeAcpSpawn([], {
    exitOnSpawn: { code: 1, output: REACHED },
    probe: (_args, at) => { asked.push(at?.env ?? {}); return { code: versionExit, ...(version ? { stdout: `${version}\n` } : {}) }; },
  });
  const deps: AgentProcessDeps = {
    spawn: spawned.spawn,
    fetch: (async () => { throw new Error('no HTTP in this test'); }) as unknown as typeof fetch,
    resolvePath: async () => join(home, '.local/bin'),
    workspaceEnv: async () => ({ OPENROUTER_API_KEY: 'sk-or-v1-synthetic' }),
    ...over,
  };
  const adapter = CONNECTORS[id].create(deps);
  adapters.push(adapter);
  return { spawned, adapter, asked };
}

async function planner(): Promise<AgentStartOptions> {
  return { kind: 'planner', cwd: tempDir(), systemPrompt: 'You are the planner.', mcp: await mcp('planner'), model: 'openai/gpt-4.1' };
}

async function cursorTask(mode: 'plan' | 'default'): Promise<AgentStartOptions> {
  return { kind: 'task', cwd: tempDir(), mode, flags: resolveTaskRunnerFlags(CURSOR_AGENT_MANIFEST, { mode }), mcp: await mcp('task') };
}

// The unified installer's names are symlinks; on Windows it copies files instead and makes no `cursor-agent`.
describe.skipIf(process.platform === 'win32')('a `cursor-agent` or `grok` that links to the unified build', () => {
  it('starts no Cursor planner, naming the tested CLI and how to install it', async () => {
    unifiedInstall();
    const { spawned, adapter } = runner('cursor-agent');

    await expect(adapter.start(await planner())).rejects.toThrow(
      'Cursor cannot plan: `cursor-agent` here is the vendor\'s new unified Grok Build CLI, which does not keep the limits a planner and a read-only task need. Tasks that may write can run on it. '
      + 'Ordewell is tested with the Cursor CLI (2026.10.22). Install that CLI with `curl https://cursor.com/install -fsS | bash`, then try again. '
      + 'https://github.com/ordewell/ordewell/blob/main/docs/planners-and-runners.md#supported-agents',
    );
    expect(spawned.processes).toHaveLength(0);
  });

  it('starts no read-only Cursor task', async () => {
    unifiedInstall();
    const { spawned, adapter } = runner('cursor-agent');

    await expect(adapter.start(await cursorTask('plan'))).rejects.toThrow('Cursor cannot run a read-only task: `cursor-agent` here is the vendor\'s new unified Grok Build CLI');
    expect(spawned.processes).toHaveLength(0);
  });

  it('starts no Grok Build planner, whatever it says of its version', async () => {
    unifiedInstall();
    const { spawned, adapter } = runner('grok-build', { version: 'grok 1.0.104 (abc1234)' });

    await expect(adapter.start(await planner())).rejects.toThrow('Grok Build cannot plan: `grok` here is the vendor\'s new unified Grok Build CLI');
    expect(spawned.processes).toHaveLength(0);
  });

  it('leaves a writable Cursor task as it was', async () => {
    unifiedInstall();
    const { adapter } = runner('cursor-agent');

    await expect(adapter.start(await cursorTask('default'))).rejects.toThrow(REACHED);
  });
});

describe.skipIf(process.platform === 'win32')('the CLIs the vendor installed before it', () => {
  it.each(['planner', 'read-only task'])('starts a Cursor %s on the Cursor CLI', async (start) => {
    legacyCursorInstall();
    const { spawned, adapter } = runner('cursor-agent', { version: '2026.12.04-3564be9' });

    await expect(adapter.start(start === 'planner' ? await planner() : await cursorTask('plan'))).rejects.toThrow(REACHED);
    expect(spawned.lastArgs()).toEqual(['acp', '--sandbox', 'disabled']);
  });

  it.each(['grok-macos-aarch64', 'grok-1.0.104-macos-aarch64'])('starts a Grok Build planner on the Grok CLI kept as %s', async (file) => {
    legacyGrokInstall(file);
    const { spawned, adapter } = runner('grok-build', { version: 'grok 1.0.104 (abc1234)' });

    await expect(adapter.start(await planner())).rejects.toThrow(REACHED);
    expect(spawned.lastArgs()).toEqual(['agent', '--no-leader', 'stdio']);
  });
});

// No file to go by, as on Windows, where the unified installer copies the build over `grok.exe`.
describe('what `cursor-agent --version` says', () => {
  // The vendor's switch from the Cursor CLI puts a copy of the build there on Windows.
  const copied = { resolvePath: async () => 'C:\\nowhere', exists: () => true, platform: 'win32' } as const;

  it.each(['planner', 'read-only task'])('starts no %s on the unified build', async (start) => {
    const { spawned, adapter } = runner('cursor-agent', { ...copied, version: 'grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]' });

    await expect(adapter.start(start === 'planner' ? await planner() : await cursorTask('plan'))).rejects.toThrow('`cursor-agent` here is the vendor\'s new unified Grok Build CLI');
    expect(spawned.processes).toHaveLength(0);
  });

  it('gives a Windows host a command PowerShell takes', async () => {
    const { adapter } = runner('cursor-agent', { ...copied, version: 'grok 2.0.31 (6601fc1d2a9d) [unified]' });

    await expect(adapter.start(await planner())).rejects.toThrow("Install that CLI with `irm 'https://cursor.com/install?win32=true' | iex`, then try again.");
  });

  it('starts a planner on the Cursor CLI', async () => {
    const { adapter } = runner('cursor-agent', { ...copied, version: '2026.12.23-045d656' });

    await expect(adapter.start(await planner())).rejects.toThrow(REACHED);
  });
});

describe('what `grok --version` says', () => {
  const elsewhere = { resolvePath: async () => '/nowhere', exists: () => true, platform: 'linux' } as const;

  it.each(['grok 2.0.13 (abc1234)', 'grok 2.0.9 (abc1234, public 1.0.100) [unified]'])('starts no planner on %s', async (version) => {
    const { spawned, adapter } = runner('grok-build', { ...elsewhere, version });

    await expect(adapter.start(await planner())).rejects.toThrow(
      'Grok Build cannot plan: `grok` here is the vendor\'s new unified Grok Build CLI, which does not keep the limits a planner and a read-only task need. Tasks that may write can run on it. '
      + 'Ordewell is tested with the Grok CLI 1.0. Install that CLI with `curl -fsSL https://x.ai/cli/install.sh | bash && grok update --legacy-stable`, then try again. '
      + 'https://github.com/ordewell/ordewell/blob/main/docs/planners-and-runners.md#grok-build',
    );
    expect(spawned.processes).toHaveLength(0);
  });

  it('gives a Windows host a command PowerShell takes', async () => {
    const { adapter } = runner('grok-build', { resolvePath: async () => 'C:\\nowhere', exists: () => true, platform: 'win32', version: 'grok 2.0.13 (abc1234)' });

    await expect(adapter.start(await planner())).rejects.toThrow('Install that CLI with `irm https://x.ai/cli/install.ps1 | iex` and then `grok update --legacy-stable`, then try again.');
  });

  it.each([
    'grok 1.0.98 (abc1234)',
    'grok 1.0.121 (29e2cd0dffd3)',
  ])('starts a planner where it says %s', async (version) => {
    const { adapter, asked } = runner('grok-build', { ...elsewhere, version });

    await expect(adapter.start(await planner())).rejects.toThrow(REACHED);
    expect(asked).toHaveLength(1);
  });

  it('is asked without the provider key', async () => {
    const { adapter, asked } = runner('grok-build', { ...elsewhere, version: 'grok 1.0.104 (abc1234)' });

    await expect(adapter.start(await planner())).rejects.toThrow(REACHED);
    expect(Object.keys(asked[0]).filter((name) => /API_KEY/.test(name))).toEqual([]);
  });
});

describe('a `--version` that does not name the earlier CLI', () => {
  const elsewhere = { resolvePath: async () => '/nowhere', exists: () => true, platform: 'linux' } as const;

  it.each([
    ['cursor-agent', undefined, 0],
    ['cursor-agent', '2026.12.23-045d656', 1],
    ['cursor-agent', 'grok 1.0.121 (29e2cd0dffd3)', 0],
    ['cursor-agent', 'grok 3.0.0 (abc1234)', 0],
    ['grok-build', undefined, 0],
    ['grok-build', 'grok 1.0.121 (29e2cd0dffd3)', 1],
    ['grok-build', '2026.12.04-3564be9', 0],
    ['grok-build', 'grok 3.0.0 (abc1234)', 0],
  ] as const)('starts no %s planner where it says %s and exits %i, and says that it could not tell', async (id, version, versionExit) => {
    const { spawned, adapter } = runner(id, { ...elsewhere, version, versionExit });

    await expect(adapter.start(await planner())).rejects.toThrow(`\`${id === 'cursor-agent' ? id : 'grok'} --version\` did not say which CLI this is, so Ordewell takes it for the vendor's new unified Grok Build CLI`);
    expect(spawned.processes).toHaveLength(0);
  });

  it('starts no read-only Cursor task on one either', async () => {
    const { spawned, adapter } = runner('cursor-agent', elsewhere);

    await expect(adapter.start(await cursorTask('plan'))).rejects.toThrow('Cursor cannot run a read-only task: `cursor-agent --version` did not say which CLI this is');
    expect(spawned.processes).toHaveLength(0);
  });

  it('finds the unified build past a line printed before it', async () => {
    const { adapter } = runner('cursor-agent', { ...elsewhere, version: '2026.12.23-045d656\ngrok 2.0.31 (6601fc1d2a9d) [unified]' });

    await expect(adapter.start(await planner())).rejects.toThrow('`cursor-agent` here is the vendor\'s new unified Grok Build CLI');
  });
});

interface Entry {
  dir: 'in' | 'out' | 'note';
  event?: string;
  left?: string[];
  offered?: string[];
  line: {
    id?: number;
    method?: string;
    result?: unknown;
    params?: {
      toolCall?: { title: string; rawInput?: { tool_name?: string; tool_input?: Record<string, unknown> } };
      update?: { status?: string; title: string };
    };
  };
}

/** A recording of the unified CLI 2.0.31, made by `unifiedGrokLive.smoke.test.ts` with a scripted model and no account. */
const recorded = (name: string): Entry[] =>
  readFileSync(join(__dirname, 'fixtures/acp/grok-unified', `${name}.jsonl`), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Entry);

/** The CLI's side of a recording as a script; the MCP calls it made, which went to the server, are made as their requests are answered. */
function replay(name: string): FakeAcpStep[] {
  const sent = new Map<number, string>();
  return recorded(name).flatMap(({ dir, line }): FakeAcpStep[] => {
    if (dir === 'note') return [];
    const { id, method, params, result } = line;
    if (dir === 'out') {
      if (!method) return [];
      if (id !== undefined) sent.set(id, method);
      return [{ expect: method }, ...(method === 'session/new' ? [{ run: async (agent) => { await agent.listMcpTools(); } } satisfies FakeAcpStep] : [])];
    }
    if (!method) return [{ answer: result, to: sent.get(id!) }];
    if (id === undefined) return [{ notify: method, params }];
    const used = params?.toolCall?.rawInput;
    const tool = /^ordewell__(.+)$/.exec(used?.tool_name ?? '')?.[1];
    return [{ request: method, params }, ...(tool ? [{ callMcp: { tool, args: used?.tool_input } }] : [])];
  });
}

/** One turn of a writable task over a recording, each request held for a person answered `answer`. */
async function replayedTask(id: 'cursor-agent' | 'grok-build', name: string, answer: 'allow' | 'deny') {
  const server = new OrdewellMcpServer();
  servers.push(server);
  const reports: unknown[] = [];
  const credential = await server.issueTaskToken({ sessionId: 's1', taskId: 't1', attempt: 1 }, { taskComplete: async (args: unknown) => { reports.push(args); return { text: 'Recorded.' }; } } as never);
  const spawned = fakeAcpSpawn(replay(name));
  const adapter = CONNECTORS[id].create({ spawn: spawned.spawn, fetch: globalThis.fetch, resolvePath: async () => '/usr/bin', platform: 'linux', exists: () => true, isDirectory: () => true, workspaceEnv: async () => ({}) });
  adapters.push(adapter);
  const manifest = id === 'cursor-agent' ? CURSOR_AGENT_MANIFEST : GROK_BUILD_MANIFEST;
  await adapter.start({ kind: 'task', cwd: tempDir(), mode: 'default', flags: resolveTaskRunnerFlags(manifest, { mode: 'default' }), mcp: mcpClientConfig(credential) });
  const asked: string[] = [];
  const usage: unknown[] = [];
  await adapter.send('go', (event: AgentEvent) => {
    if (event.type === 'usage') usage.push(event.record);
    if (event.type !== 'permission_request' || event.decided) return;
    asked.push(event.name);
    queueMicrotask(() => { void adapter.answerPermission?.(event.id, answer === 'deny' ? { decision: 'deny', note: 'Refused in this test.' } : { decision: 'allow' }); });
  });
  return { agent: spawned.agent, args: spawned.lastArgs(), asked, reports, usage };
}

describe('a writable task on the unified CLI, replayed from 2.0.31', () => {
  it.each([
    ['cursor-agent', 'cursor-task', ['acp']],
    ['grok-build', 'grok-task', ['agent', '--no-leader', 'stdio']],
  ] as const)('asks a person about a %s task\'s write, and not about its report to Ordewell, and counts its tokens', async (id, name, started) => {
    const { agent, args, asked, reports, usage } = await replayedTask(id, name, 'allow');

    expect(args).toEqual(started);
    expect(asked).toEqual(['Write `{{CWD}}/probe-write.txt`']);
    expect(reports).toEqual([expect.objectContaining({ status: 'done', summary: 'scripted' })]);
    // Three calls of the scripted model, each stating 10 tokens in and 5 out.
    expect(usage).toEqual([expect.objectContaining({ inputTokens: 30, outputTokens: 15 })]);
    expect(agent.problems).toEqual([]);
  });

  it('hands the CLI the note of a refusal to a Cursor task, without which it ends the whole turn', async () => {
    const { agent, reports } = await replayedTask('cursor-agent', 'cursor-deny', 'deny');

    expect(agent.answers.map((answer) => answer.result)).toContainEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' }, _meta: { followup_message: 'Refused in this test.' } });
    expect(reports).toEqual([expect.objectContaining({ status: 'blocked' })]);
    expect(agent.problems).toEqual([]);
  });
});

/** Switched or updated after `--version` answered, or a command that leads elsewhere with other arguments. */
describe('a command that names the earlier CLI and answers as the unified one', () => {
  it.each([
    ['cursor-agent', 'planner', 'cursor-task'],
    ['cursor-agent', 'read-only task', 'cursor-task'],
    ['grok-build', 'planner', 'grok-task'],
  ] as const)('opens no session for a %s %s', async (id, start, name) => {
    const spawned = fakeAcpSpawn(replay(name));
    const adapter = CONNECTORS[id].create({ spawn: spawned.spawn, fetch: globalThis.fetch, resolvePath: async () => '/nowhere', platform: 'linux', exists: () => true, workspaceEnv: async () => ({ OPENROUTER_API_KEY: 'sk-or-v1-synthetic' }) });
    adapters.push(adapter);

    await expect(adapter.start(start === 'planner' ? await planner() : await cursorTask('plan'))).rejects.toThrow('here is the vendor\'s new unified Grok Build CLI');
    expect(spawned.agent.requests('session/new')).toEqual([]);
  });
});

describe('the Ordewell tool a Cursor request names on the unified CLI', () => {
  const requests = recorded('cursor-task').flatMap(({ line }) => (line?.params?.toolCall ? [line.params.toolCall] : []));
  const report = requests.find((call) => call.title === 'ordewell__task_complete')! as unknown as AcpToolCall & { rawInput: object };
  const allowed = CONNECTORS['cursor-agent'].ordewellTools.isOrdewellAsk as (call: AcpAskedCall) => boolean;
  const named = (tool_name: string, meta: object = report._meta!): AcpToolCall => ({ ...report, rawInput: { ...report.rawInput, tool_name }, _meta: meta as AcpToolCall['_meta'] });
  const shell = { 'x.ai/tool': { name: 'run_terminal_command' } };

  it('is the recorded one', () => {
    expect(allowed({ request: report })).toBe(true);
    expect(allowed({ request: report, report })).toBe(true);
  });

  it.each(['ordewell__task_complete2', 'ordewell__evil__task_complete', 'ordewell2__task_complete', 'Ordewell__task_complete', 'other__task_complete', 'ordewell-task_complete', 'task_complete', ' ordewell__task_complete'])('is not %s', (name) => {
    expect(allowed({ request: named(name) })).toBe(false);
  });

  it('is none where the call or its report is of another tool of Grok\'s', () => {
    expect(allowed({ request: named('ordewell__task_complete', shell) })).toBe(false);
    expect(allowed({ request: report, report: named('ordewell__task_complete', shell) })).toBe(false);
    expect(allowed({ request: report, report: named('other__task_complete') })).toBe(false);
  });
});

describe('xAI\'s terms, where `cursor-agent` is the unified CLI', () => {
  let restore: () => void;
  beforeEach(() => { restore = setEnv(homeEnv(home)); });
  afterEach(() => restore());

  /** Starts a writable task as a session does, on the recording's answers with `signIn` as what the CLI says it runs on. */
  async function told(signIn: string): Promise<string[]> {
    const steps = replay('cursor-task').map((step) => ('answer' in step && step.to === 'initialize'
      ? { ...step, answer: { ...(step.answer as object), _meta: { ...(step.answer as { _meta: object })._meta, defaultAuthMethodId: signIn } } }
      : step));
    const spawned = fakeAcpSpawn(steps);
    const server = new OrdewellMcpServer();
    servers.push(server);
    const sessions = new StructuredRunner({
      createAdapter: (_runner, deps) => CONNECTORS['cursor-agent'].create(deps), mcp: server,
      process: { spawn: spawned.spawn, resolvePath: async () => '/usr/bin', platform: 'linux', exists: () => true, isDirectory: () => true },
    });
    const notices: string[] = [];
    await sessions.spawn({ runner: 'cursor-agent', prompt: 'go', cwd: tempDir(), flags: resolveTaskRunnerFlags(CURSOR_AGENT_MANIFEST, { mode: 'default' }), mode: 'default', taskId: 't1', attempt: 1, sessionId: 's1', registry: new RunnerRegistry(), onNotice: (message: string) => notices.push(message) } as never);
    sessions.stopAll();
    return notices;
  }

  it('are said once on a grok.com sign-in, and count as said for Grok Build', async () => {
    expect(await told('grok.com')).toEqual([UNIFIED_CURSOR_NOTICE]);
    expect(await told('grok.com')).toEqual([]);
    expect(claimRunnerFirstUseNotice('grok-build', { env: {} })).toBeUndefined();
  });

  it('are not said, nor used up, on a key or model of the user\'s own', async () => {
    expect(await told('xai.api_key')).toEqual([]);
    expect(claimRunnerFirstUseNotice('grok-build', { env: {} })).toBe(GROK_FIRST_USE_NOTICE);
  });

  it('are not said on the Cursor CLI, whose answer has no such field', () => {
    expect(CURSOR_AGENT_PROFILE.firstUse?.(undefined)).toBeNull();
  });
});

/** Why the starts above are refused: each recording had its refusal lifted, and every request it made was denied. */
describe('a restricted start on the unified CLI, as recorded on 2.0.31', () => {
  const summary = (name: string) => recorded(name).find((entry) => entry.event === 'summary');
  const asks = (name: string) => recorded(name).flatMap(({ line }) => (line?.params?.toolCall ? [line.params.toolCall.title] : []));
  const completed = (name: string) => recorded(name).flatMap(({ line }) => (line?.params?.update?.status === 'completed' ? [line.params.update.title] : []));

  it('ran a Cursor read-only task\'s command and read with nobody asked, past the settings that deny both', () => {
    expect(completed('cursor-restricted')).toEqual(['Execute `touch {{CWD}}/probe-touch.txt`', 'Read `{{CWD}}/README.md`']);
    expect(asks('cursor-restricted')).toEqual(['Write `{{CWD}}/probe-write.txt`']);
    expect(summary('cursor-restricted')?.left).toEqual(['README.md', 'probe-touch.txt']);
  });

  it('gave a Grok Build planner every tool in place of its four, and switched its mode with nobody asked', () => {
    expect(summary('grok-restricted')?.offered).toEqual(expect.arrayContaining(['Shell', 'Write', 'Delete', 'SwitchMode']));
    expect(completed('grok-restricted')).toEqual(['Plan: Enter']);
    expect(asks('grok-restricted')).toEqual([]);
    expect(summary('grok-restricted')?.left).toEqual(['README.md']);
  });
});
