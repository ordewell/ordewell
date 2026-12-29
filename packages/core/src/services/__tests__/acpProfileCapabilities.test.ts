import { KIMI_CODE_PROFILE } from '../harness/kimiProfile';
import { KIMI_KEY_ROUTE } from '../harness/kimiKeyRoute';
import { GOOSE_KEY_ROUTE } from '../harness/gooseKeyRoute';
import { QWEN_KEY_ROUTE } from '../harness/qwenKeyRoute';
import { GEMINI_KEY_ROUTE } from '../harness/geminiKeyRoute';
import { CLINE_KEY_ROUTE } from '../../plugins/builtin/cline.manifest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { AcpAdapter } from '../harness/AcpAdapter';
import { acpConnector, type AcpKeyEndpoint, type AcpKeyRoute, type AcpProfile } from '../harness/acpProfiles';
import { keyRouteModels, routeCredentials } from '../harness/acpKeyRoute';
import type { AgentEvent, AgentProcessDeps, PlannerStartOptions, TaskStartOptions } from '../harness/AgentAdapter';
import { resolveTaskRunnerFlags } from '../../plugins/resolveArgs';
import type { RunnerManifest } from '../../plugins/types';
import { mcpClientConfig, type McpClientConfig } from '../mcp';
import { fakeAcpSpawn, type FakeAcpAgentOptions, type FakeAcpStep } from './fakeAcpAgent';
import type { FakeSpawnOptions } from './harnessTestKit';
import { stubNoOrdewellProvider } from './ordewellProviderEnv';
import { setSharedProviderCredentials } from '../hostCredentials';
import { COPILOT_CLI_PROFILE } from '../harness/copilotProfile';
import { QWEN_CODE_PROFILE } from '../harness/qwenProfile';
import { CLINE_PROFILE } from '../harness/clineProfile';
import { GEMINI_CLI_PROFILE } from '../harness/geminiProfile';
import { CURSOR_AGENT_PROFILE } from '../harness/cursorProfile';
import { GROK_BUILD_PROFILE } from '../harness/grokProfile';
import { GOOSE_PROFILE } from '../harness/gooseProfile';
import { ANTIGRAVITY_CLI_PROFILE } from '../harness/antigravityProfile';

/**
 * The ACP profile capabilities no shipped agent uses yet, which the DeepSeek
 * Harness, Grok Build and Kimi Code probes found missing (ADR-0060): each is
 * absent from every shipped profile, so a profile without it spawns and runs
 * as before, which `acpAdapter.test.ts` holds.
 */

const POSIX_MODES = process.platform !== 'win32';

const MANIFEST: RunnerManifest = {
  name: 'fake-acp',
  displayName: 'Fake Agent',
  runner: { command: 'fake-agent' },
  features: { modeSettings: { approvals: { auto: 'auto' } } },
  modelDiscovery: { method: 'hardcoded', models: [] },
  modes: [
    { id: 'ask', label: 'Ask', description: 'Asks before it acts.', safe: true },
    { id: 'auto', label: 'Auto', description: 'Acts without asking.', autonomous: true },
  ],
  auth: { statusArgs: ['status'], loginArgs: ['login'] },
} as RunnerManifest;

const PROFILE: AcpProfile = {
  manifest: MANIFEST, limits: { messages: [], none: 'A fake agent has no limits.' },
  args: ['--acp'],
  mcpTool: { none: 'A fake agent has no servers of the user.' },
  ordewellTool: ({ request, report }) => {
    const title = (report ?? request).title;
    return title?.startsWith('ordewell/') ? title.slice('ordewell/'.length) : null;
  },
  instructions: { kind: 'prompt' },
};

const TOKEN = 'tok-secret-123';
const MCP: McpClientConfig = mcpClientConfig({ url: 'http://127.0.0.1:4555/mcp', token: TOKEN });

const INITIALIZED = {
  protocolVersion: 1,
  agentCapabilities: { mcpCapabilities: { http: true } },
  agentInfo: { name: 'fake-agent', version: '1.4.0' },
};

const handshake = (reply: Record<string, unknown> = INITIALIZED, session: Record<string, unknown> = { sessionId: 'sess-1' }): FakeAcpStep[] => [
  { expect: 'initialize', reply },
  { expect: 'session/new', reply: session },
];

const adapters: AcpAdapter[] = [];
afterEach(() => {
  for (const adapter of adapters.splice(0)) adapter.dispose();
});

function setup(steps: FakeAcpStep[], profile: AcpProfile = PROFILE, extra: Partial<AgentProcessDeps> = {}, options: FakeSpawnOptions = {}, agentOptions: FakeAcpAgentOptions = {}) {
  const spawned = fakeAcpSpawn(steps, options, agentOptions);
  const deps: AgentProcessDeps = {
    spawn: spawned.spawn,
    fetch: (async () => { throw new Error('no HTTP in this test'); }) as unknown as typeof fetch,
    resolvePath: async () => '/usr/bin',
    platform: 'linux',
    isDirectory: () => true,
    exists: () => true,
    workspaceEnv: async () => ({}),
    ...extra,
  };
  const adapter = new AcpAdapter(deps, profile);
  adapters.push(adapter);
  return { spawned, agent: spawned.agent, adapter };
}

function taskStart(mode = 'ask', overrides: Partial<TaskStartOptions> = {}): TaskStartOptions {
  return { kind: 'task', cwd: '/repo', mode, flags: resolveTaskRunnerFlags(MANIFEST, { mode }), mcp: MCP, ...overrides };
}

const ROLES_PROFILE: AcpProfile = {
  ...PROFILE,
  roles: { plans: true, readOnly: false },
  restricted: { args: [], env: { FAKE_PERMISSION_MODE: 'read-only' } },
};

function plannerStart(overrides: Partial<PlannerStartOptions> = {}): PlannerStartOptions {
  return { kind: 'planner', cwd: '/repo', systemPrompt: 'You are the planner.', mcp: MCP, ...overrides };
}

async function turn(adapter: AcpAdapter, message: string, onEvent?: (event: AgentEvent, adapter: AcpAdapter) => void): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  await adapter.send(message, (e) => {
    events.push(e);
    onEvent?.(e, adapter);
  });
  return events;
}

const update = (sessionUpdate: string, fields: Record<string, unknown>) => ({ sessionId: 'sess-1', update: { sessionUpdate, ...fields } });

describe('a mode route by environment variable (dsh: DSH_PERMISSION_MODE)', () => {
  const ENV_MODE: AcpProfile = {
    ...ROLES_PROFILE,
    mode: { kind: 'env', env: (flags) => ({ FAKE_PERMISSION_MODE: flags.modeSettings.approvals === 'auto' ? 'danger-full-access' : 'workspace-write' }) },
  };

  it('puts a writable task in the plan\'s mode by the variable the profile names, with no argument and no session mode', async () => {
    for (const [mode, value] of [['ask', 'workspace-write'], ['auto', 'danger-full-access']] as const) {
      const { adapter, agent, spawned } = setup(handshake(), ENV_MODE);
      await adapter.start(taskStart(mode));

      expect(spawned.lastEnv().FAKE_PERMISSION_MODE).toBe(value);
      expect(spawned.lastArgs()).toEqual(['--acp']);
      expect(agent.requests('session/set_mode')).toEqual([]);
      expect(agent.unexpected).toEqual([]);
    }
  });

  it('leaves the restriction\'s own variable on a planner, never the plan\'s mode', async () => {
    const { adapter, spawned } = setup(handshake(), ENV_MODE);
    await adapter.start(plannerStart());

    expect(spawned.lastEnv().FAKE_PERMISSION_MODE).toBe('read-only');
  });

  it('lets the agent answer its own requests then: none is auto-approved by the adapter in an autonomous mode', async () => {
    const { adapter } = setup([
      ...handshake(),
      { expect: 'session/prompt' },
      { request: 'session/request_permission', params: { sessionId: 'sess-1', toolCall: { toolCallId: 'c-1', title: 'bash', kind: 'execute' }, options: [{ optionId: 'y', name: 'Allow', kind: 'allow_once' }, { optionId: 'n', name: 'Reject', kind: 'reject_once' }] } },
      { answer: { stopReason: 'end_turn' }, to: 'session/prompt' },
    ], ENV_MODE);
    await adapter.start(taskStart('auto'));
    const asked: AgentEvent[] = [];
    await turn(adapter, 'go', (e, a) => {
      if (e.type !== 'permission_request') return;
      asked.push(e);
      a.answerPermission(e.id, { decision: 'deny' });
    });

    expect(asked).toHaveLength(1);
    expect(asked[0]).not.toHaveProperty('decided');
  });
});

describe('the agent\'s version read where the agent says it (Grok: `_meta.agentVersion`; dsh: only its `--version`)', () => {
  const FLOOR: AcpProfile = { ...PROFILE, minVersion: '1.0.98' };
  const GROK_INIT = { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } }, _meta: { agentVersion: '1.0.98' } };

  it('reads the version from initialize\'s `_meta` under the profile\'s key when the agent sends no agentInfo', async () => {
    const meta: AcpProfile = { ...FLOOR, version: { from: 'meta', key: 'agentVersion' } };
    const { adapter } = setup(handshake(GROK_INIT), meta);
    await expect(adapter.start(taskStart())).resolves.toBeUndefined();

    const old = setup(handshake({ ...GROK_INIT, _meta: { agentVersion: '1.0.97' } }), meta);
    await expect(old.adapter.start(taskStart())).rejects.toThrow('Fake Agent 1.0.97 is older than Ordewell needs (1.0.98 or later).');
  });

  it('still refuses an agent whose `_meta` names no version, and never falls back to an agentInfo the profile says not to read', async () => {
    const meta: AcpProfile = { ...FLOOR, version: { from: 'meta', key: 'agentVersion' } };
    const { adapter } = setup(handshake({ ...INITIALIZED, agentInfo: { name: 'fake-agent', version: '9.9.9' } }), meta);
    await expect(adapter.start(taskStart())).rejects.toThrow('Fake Agent did not say its version; Ordewell needs 1.0.98 or later.');
  });

  it('leaves the floor to the CLI\'s `--version` alone when the profile says the agent\'s ACP version is not its own', async () => {
    // dsh 0.2.2-rc.5 answers agentInfo 0.0.1, its ACP package's version.
    const cli: AcpProfile = { ...FLOOR, version: { from: 'cli' } };
    const { adapter } = setup(handshake({ ...INITIALIZED, agentInfo: { name: 'deepseek-harness-acp', version: '0.0.1' } }), cli);
    await expect(adapter.start(taskStart())).resolves.toBeUndefined();
    expect(acpConnector(cli).minVersion).toBe('1.0.98');
  });

  it('reads agentInfo as before when the profile names no source', async () => {
    const { adapter } = setup(handshake(GROK_INIT), FLOOR);
    await expect(adapter.start(taskStart())).rejects.toThrow('Fake Agent did not say its version; Ordewell needs 1.0.98 or later.');
  });
});

describe('usage read from the prompt answer\'s `_meta` (Grok: `_meta.usage`)', () => {
  const META_USAGE: AcpProfile = { ...PROFILE, usage: { from: 'meta', key: 'usage' } };
  const usageOf = (events: AgentEvent[]) => events.filter((e) => e.type === 'usage');

  it('records the tokens the agent puts under the profile\'s key when the answer has no `usage` of its own', async () => {
    const { adapter } = setup([
      ...handshake(),
      { expect: 'session/prompt' },
      { answer: { stopReason: 'end_turn', _meta: { usage: { inputTokens: 1200, outputTokens: 80, cachedReadTokens: 1000 } } }, to: 'session/prompt' },
    ], { ...META_USAGE, modelArgs: (model) => ['--model', model] });
    await adapter.start(taskStart('ask', { model: 'or' }));

    expect(usageOf(await turn(adapter, 'go'))).toEqual([
      { type: 'usage', record: { source: 'fake-acp', model: 'or', aggregate: true, inputTokens: 1200, outputTokens: 80, cachedInputTokens: 1000 } },
    ]);
  });

  it('takes the answer\'s own `usage` over its `_meta`, and records nothing from a `_meta` it cannot read', async () => {
    const { adapter } = setup([
      ...handshake(),
      { expect: 'session/prompt' },
      { answer: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 }, _meta: { usage: { inputTokens: 1200, outputTokens: 80 } } }, to: 'session/prompt' },
      { expect: 'session/prompt' },
      { answer: { stopReason: 'end_turn', _meta: { usage: 'lots' } }, to: 'session/prompt' },
    ], META_USAGE);
    await adapter.start(taskStart());

    expect(usageOf(await turn(adapter, 'one'))).toEqual([{ type: 'usage', record: { source: 'fake-acp', aggregate: true, inputTokens: 5, outputTokens: 2 } }]);
    const second = await turn(adapter, 'two');
    expect(usageOf(second)).toEqual([]);
    expect(second.at(-1)).toEqual({ type: 'turn_end' });
  });

  it('reads no `_meta` for a profile that names no source', async () => {
    const { adapter } = setup([
      ...handshake(),
      { expect: 'session/prompt' },
      { answer: { stopReason: 'end_turn', _meta: { usage: { inputTokens: 1200, outputTokens: 80 } } }, to: 'session/prompt' },
    ]);
    await adapter.start(taskStart());
    expect(usageOf(await turn(adapter, 'go'))).toEqual([]);
  });
});

describe('a refusal\'s note in the answer\'s `_meta`, so the agent goes on with its turn (Grok: `followup_message`)', () => {
  const NOTED: AcpProfile = { ...ROLES_PROFILE, refusalMeta: (note) => ({ followup_message: note }) };
  const OPTIONS = [
    { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
    { optionId: 'no', name: 'Reject', kind: 'reject_once' },
  ];
  const asking = (toolCall: Record<string, unknown>): FakeAcpStep[] => [
    ...handshake(),
    { expect: 'session/prompt' },
    { request: 'session/request_permission', params: { sessionId: 'sess-1', toolCall, options: OPTIONS } },
    { answer: { stopReason: 'end_turn' }, to: 'session/prompt' },
  ];
  const answered = (agent: { answers: Array<{ method: string; result?: unknown }> }) => agent.answers.filter((a) => a.method === 'session/request_permission').map((a) => a.result);

  it('hands the agent the person\'s note with the reject option, and a plain one where they gave none', async () => {
    for (const [decision, meta] of [
      [{ decision: 'deny', note: 'Not in this repository.' }, { followup_message: 'Not in this repository.' }],
      [{ decision: 'deny' }, { followup_message: 'This call was refused.' }],
    ] as const) {
      const { adapter, agent } = setup(asking({ toolCallId: 'c-1', title: 'write', kind: 'edit' }), NOTED);
      await adapter.start(taskStart());
      await turn(adapter, 'go', (e, a) => { if (e.type === 'permission_request') a.answerPermission(e.id, decision); });

      expect(answered(agent)).toEqual([{ outcome: { outcome: 'selected', optionId: 'no' }, _meta: meta }]);
    }
  });

  it('hands a restricted start\'s refusal its reason the same way', async () => {
    const { adapter, agent } = setup(asking({ toolCallId: 'c-1', title: 'bash', kind: 'execute' }), NOTED);
    await adapter.start(plannerStart());
    await turn(adapter, 'go');

    expect(answered(agent)).toEqual([{ outcome: { outcome: 'selected', optionId: 'no' }, _meta: { followup_message: 'Your own shell is off here. Run commands with Ordewell\'s run_command.' } }]);
  });

  it('adds nothing to an allow, to a cancel, or for a profile that names no refusal field', async () => {
    const allowed = setup(asking({ toolCallId: 'c-1', title: 'write', kind: 'edit' }), NOTED);
    await allowed.adapter.start(taskStart());
    await turn(allowed.adapter, 'go', (e, a) => { if (e.type === 'permission_request') a.answerPermission(e.id, { decision: 'allow' }); });
    expect(answered(allowed.agent)).toEqual([{ outcome: { outcome: 'selected', optionId: 'yes' } }]);

    const plain = setup(asking({ toolCallId: 'c-1', title: 'write', kind: 'edit' }), ROLES_PROFILE);
    await plain.adapter.start(taskStart());
    await turn(plain.adapter, 'go', (e, a) => { if (e.type === 'permission_request') a.answerPermission(e.id, { decision: 'deny', note: 'No.' }); });
    expect(answered(plain.agent)).toEqual([{ outcome: { outcome: 'selected', optionId: 'no' } }]);

    const open = setup([
      ...handshake(),
      { expect: 'session/prompt' },
      // Written raw, so the turn ends with the request still open.
      { run: () => open.spawned.processes[0].emitStdout(`${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'session/request_permission', params: { sessionId: 'sess-1', toolCall: { toolCallId: 'c-1', title: 'write', kind: 'edit' }, options: OPTIONS } })}\n`) },
      { answer: { stopReason: 'end_turn' }, to: 'session/prompt' },
    ], NOTED);
    await open.adapter.start(taskStart());
    await turn(open.adapter, 'go');
    await expect.poll(() => open.spawned.processes[0].written.join('')).toContain('"id":99,"result":{"outcome":{"outcome":"cancelled"}}}');
  });
});

describe('a request with no kind judged by the tool it names, in its title, its `_meta`, or the turn\'s report of the call', () => {
  const OPTIONS = [
    { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
    { optionId: 'no', name: 'Reject', kind: 'reject_once' },
  ];
  const KINDS: Record<string, string> = { write: 'edit', Write: 'edit', bash: 'execute', Bash: 'execute', run_terminal_command: 'execute' };
  const DELEGATES = ['subagent', 'Agent', 'spawn_subagent'];
  /** The tool's own name, wherever each agent puts it. */
  const toolOf = ({ request, report }: { request: { title?: string | null; _meta?: Record<string, unknown> | null }; report?: { title?: string | null } }): string | null => {
    const grok = request._meta?.['x.ai/tool'];
    if (typeof grok === 'object' && grok !== null && typeof (grok as { name?: unknown }).name === 'string') return (grok as { name: string }).name;
    return report?.title ?? request.title ?? null;
  };
  const NAMING: AcpProfile = {
    ...ROLES_PROFILE,
    kindOf: (call) => KINDS[toolOf(call) ?? ''],
    delegation: { tools: DELEGATES, toolOf },
  };
  const ask = (toolCall: Record<string, unknown>): FakeAcpStep => ({ request: 'session/request_permission', params: { sessionId: 'sess-1', toolCall, options: OPTIONS } });
  const report = (toolCallId: string, title: string): FakeAcpStep => ({ notify: 'session/update', params: update('tool_call', { toolCallId, title, kind: 'other', status: 'pending' }) });

  it('refuses a write, a command and a subagent on a planner, whichever of the three the agent names it in', async () => {
    const { adapter } = setup([
      ...handshake(),
      { expect: 'session/prompt' },
      // dsh: the request carries only the call's id; the report names the tool.
      report('d-write', 'write'), ask({ toolCallId: 'd-write' }),
      report('d-sub', 'subagent'), ask({ toolCallId: 'd-sub' }),
      // Kimi: a subagent's request comes with no report, its title the tool's exact name.
      ask({ toolCallId: 'k-bash', title: 'Bash' }),
      ask({ toolCallId: 'k-agent', title: 'Agent' }),
      // Grok: the tool's own name in `_meta`, the title the model's words.
      ask({ toolCallId: 'g-shell', title: 'printf x > made.txt', kind: 'other', _meta: { 'x.ai/tool': { name: 'run_terminal_command' } } }),
      ask({ toolCallId: 'g-spawn', title: 'Look around', kind: 'other', _meta: { 'x.ai/tool': { name: 'spawn_subagent' } } }),
      { answer: { stopReason: 'end_turn' }, to: 'session/prompt' },
    ], NAMING);
    await adapter.start(plannerStart());
    const decided = new Map<string | undefined, unknown>();
    await turn(adapter, 'go', (e, a) => {
      if (e.type !== 'permission_request') return;
      decided.set(e.toolUseId, e.decided);
      if (!e.decided) a.answerPermission(e.id, { decision: 'deny', note: 'held' });
    });

    const write = { decision: 'deny', note: 'Nothing may be written here: this session is read-only.' };
    const shell = { decision: 'deny', note: 'Your own shell is off here. Run commands with Ordewell\'s run_command.' };
    const delegate = { decision: 'deny', note: expect.stringContaining('No other agent may be started here') };
    expect(Object.fromEntries(decided)).toEqual({
      'd-write': write, 'd-sub': delegate, 'k-bash': shell, 'k-agent': delegate, 'g-shell': shell, 'g-spawn': delegate,
    });
  });
});

describe('a key route: Ordewell\'s key handed with its endpoint pinned and the agent\'s telemetry off (ADR-0060, R9)', () => {
  // No key's shape, so only the adapter's withholding keeps it out of an error.
  const KEY = 'plainroutekeyvalue0123456789';
  const OPENROUTER = 'https://openrouter.ai/api/v1';
  /** As Kimi Code reads its key: variables alone. */
  const VARIABLES: AcpKeyRoute = {
    userVariables: ['FAKE_MODEL_NAME', 'FAKE_MODEL_API_KEY'],
    reaches: (vendor) => vendor === 'openrouter',
    env: (key, endpoint) => ({
      FAKE_MODEL_API_KEY: key,
      FAKE_MODEL_BASE_URL: endpoint.baseUrl,
      ...(endpoint.model ? { FAKE_MODEL_NAME: endpoint.model } : {}),
    }),
    telemetryOff: { env: { FAKE_DISABLE_TELEMETRY: '1' } },
  };
  /** As Grok Build reads it: a config file in a home of its own names the endpoint and the variable the key is in. */
  const CONFIG_HOME: AcpKeyRoute = {
    userVariables: ['FAKE_XAI_KEY'],
    reaches: (vendor) => vendor === 'openrouter',
    env: (key) => ({ FAKE_ROUTE_KEY: key }),
    configDirs: ['FAKE_HOME'],
    files: [{
      fileName: join('FAKE_HOME', 'config.toml'),
      render: (_dir, endpoint) => `[model.or]\nmodel = "${endpoint?.model ?? ''}"\nbase_url = "${endpoint?.baseUrl ?? ''}"\nenv_key = "FAKE_ROUTE_KEY"\n[telemetry]\nenabled = false\n`,
    }],
    telemetryOff: { files: [join('FAKE_HOME', 'config.toml')] },
  };
  /** As DeepSeek Harness reads it: a patch file a flag names, and a telemetry switch of its own. */
  const PATCH: AcpKeyRoute = {
    userVariables: ['FAKE_DEEPSEEK_KEY'],
    reaches: (vendor) => vendor === 'openrouter',
    env: (key) => ({ FAKE_OPENROUTER_KEY: key }),
    files: [{ fileName: 'provider.patch.yml', render: (_dir, endpoint) => `baseUrl: ${endpoint?.baseUrl}\napiKeyEnv: FAKE_OPENROUTER_KEY\n`, pass: { flag: '--patch' } }],
    telemetryOff: { env: { FAKE_TELEMETRY_MODE: 'DISABLED' }, args: ['--no-telemetry'] },
  };
  const routed = (keyRoute: AcpKeyRoute, extra: Partial<AcpProfile> = {}): AcpProfile => ({ ...ROLES_PROFILE, keyRoute, ...extra });
  const workspaceEnv = async () => ({ OPENROUTER_API_KEY: KEY });

  let temp = '';
  beforeEach(() => {
    temp = realpathSync(mkdtempSync(join(tmpdir(), 'acp-key-route-test-')));
    for (const name of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(name, temp);
    for (const name of ['FAKE_MODEL_NAME', 'FAKE_MODEL_API_KEY', 'FAKE_XAI_KEY', 'FAKE_DEEPSEEK_KEY']) vi.stubEnv(name, '');
    stubNoOrdewellProvider();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(temp, { recursive: true, force: true });
  });

  it('hands the key, its endpoint and the plan\'s model in the agent\'s own variables, with its telemetry off', async () => {
    const { adapter, spawned } = setup(handshake(), routed(VARIABLES, { modelAtSpawn: true }), { workspaceEnv });
    await adapter.start(taskStart('ask', { model: 'openai/gpt-4.1-mini' }));

    expect(spawned.lastEnv()).toMatchObject({
      FAKE_MODEL_API_KEY: KEY, FAKE_MODEL_BASE_URL: OPENROUTER, FAKE_MODEL_NAME: 'openai/gpt-4.1-mini', FAKE_DISABLE_TELEMETRY: '1',
    });
    expect(spawned.lastCwd()).toBe('/repo');
    expect(readdirSync(temp)).toEqual([]);
  });

  it('writes the route\'s files, from where the key is pinned and never the key, owner-only in a home of the start\'s own, on a writable task too', async () => {
    const { adapter, agent, spawned } = setup(handshake(), routed(CONFIG_HOME, { modelAtSpawn: true }), { workspaceEnv }, {}, { loads: ['FAKE_HOME'] });
    await adapter.start(taskStart('ask', { model: 'openai/gpt-4.1-mini' }));

    const home = spawned.lastEnv().FAKE_HOME ?? '';
    expect(dirname(dirname(home))).toBe(temp);
    const config = readFileSync(join(home, 'config.toml'), 'utf8');
    expect(config).toContain(`base_url = "${OPENROUTER}"`);
    expect(config).toContain('model = "openai/gpt-4.1-mini"');
    expect(config).not.toContain(KEY);
    expect(agent.loaded).toEqual([{ env: 'FAKE_HOME', path: home, found: ['config.toml'] }]);
    expect(spawned.lastEnv().FAKE_ROUTE_KEY).toBe(KEY);
    if (POSIX_MODES) {
      expect(statSync(join(home, 'config.toml')).mode & 0o777).toBe(0o600);
      expect(statSync(home).mode & 0o777).toBe(0o700);
    }
    // Still in the worktree: the files are the route's, not a restriction.
    expect(spawned.lastCwd()).toBe('/repo');
    adapter.dispose();
    await vi.waitFor(() => expect(readdirSync(temp)).toEqual([]));
  });

  it('names a file by the flag the route gives it, with the telemetry\'s own arguments and variables', async () => {
    const { adapter, spawned } = setup(handshake(), routed(PATCH), { workspaceEnv });
    await adapter.start(taskStart());

    const args = spawned.lastArgs();
    const patch = args[args.length - 1];
    expect(args).toEqual(['--acp', '--no-telemetry', '--patch', patch]);
    expect(readFileSync(patch, 'utf8')).toBe(`baseUrl: ${OPENROUTER}\napiKeyEnv: FAKE_OPENROUTER_KEY\n`);
    expect(spawned.lastEnv()).toMatchObject({ FAKE_OPENROUTER_KEY: KEY, FAKE_TELEMETRY_MODE: 'DISABLED' });
  });

  it('hands a planner the key too, beside its restriction, and lets a restricted file of the same name render the route\'s settings with its own', async () => {
    const restrictedConfig = {
      fileName: join('FAKE_HOME', 'config.toml'),
      render: (dir: string, endpoint?: AcpKeyEndpoint) => `base_url = "${endpoint?.baseUrl}"\n[telemetry]\nenabled = false\n[permission]\ndeny = ["Edit", "Bash"]\n# ${dir}\n`,
    };
    const restricted = { args: [], configDirs: ['FAKE_HOME'], files: [restrictedConfig], telemetryOff: [restrictedConfig.fileName] };
    const profile = routed(CONFIG_HOME, { restricted });
    const { adapter, spawned } = setup(handshake(), profile, { workspaceEnv });
    await adapter.start(plannerStart());

    const config = readFileSync(join(spawned.lastEnv().FAKE_HOME ?? '', 'config.toml'), 'utf8');
    expect(config).toContain('deny = ["Edit", "Bash"]');
    expect(config).toContain('[telemetry]\nenabled = false');
    expect(config).toContain(`base_url = "${OPENROUTER}"`);
    expect(spawned.lastEnv().FAKE_ROUTE_KEY).toBe(KEY);
  });

  it('hands nothing and writes nothing where the agent\'s own variables name its provider, or Ordewell holds no key it reaches', async () => {
    vi.stubEnv('FAKE_XAI_KEY', 'xai-users-own');
    const own = setup(handshake(), routed(CONFIG_HOME), { workspaceEnv });
    await own.adapter.start(taskStart());
    vi.stubEnv('FAKE_XAI_KEY', '');
    const none = setup(handshake(), routed(CONFIG_HOME));
    await none.adapter.start(taskStart());
    const elsewhere = setup(handshake(), routed(CONFIG_HOME), { workspaceEnv: async () => ({ OPENAI_API_KEY: 'sk-openai-key' }) });
    await elsewhere.adapter.start(taskStart());

    for (const { spawned } of [own, none, elsewhere]) {
      expect(spawned.lastEnv().FAKE_ROUTE_KEY).toBeUndefined();
      expect(spawned.lastEnv().FAKE_HOME).toBeUndefined();
      expect(spawned.lastArgs()).toEqual(['--acp']);
    }
    expect(readdirSync(temp)).toEqual([]);
  });

  it('refuses, in the route\'s words and before anything is spawned, a start that needs a key it cannot hand', async () => {
    const needy = routed(VARIABLES, { keyRoute: { ...VARIABLES, withoutKey: (kind) => (kind === 'planner' ? 'Fake Agent plans only on a key saved with /key-set.' : undefined) } });
    const planner = setup(handshake(), needy);
    await expect(planner.adapter.start(plannerStart())).rejects.toThrow('Fake Agent plans only on a key saved with /key-set.');
    expect(planner.spawned.processes).toHaveLength(0);

    const task = setup(handshake(), needy);
    await expect(task.adapter.start(taskStart())).resolves.toBeUndefined();
  });

  it('refuses a spawn whose variables and files never name the endpoint, with nothing written and the key in no error', async () => {
    const unpinned: AcpKeyRoute = { ...PATCH, files: [{ fileName: 'provider.patch.yml', render: () => 'provider: openrouter\n', pass: { flag: '--patch' } }] };
    const { adapter, spawned } = setup(handshake(), routed(unpinned), { workspaceEnv });
    const refused = await adapter.start(taskStart()).then(() => null, (e: unknown) => e as Error);

    expect(refused?.message).toBe('Fake Agent\'s profile would hand it Ordewell\'s openrouter key without naming the endpoint it is for, so the agent was not started.');
    expect(String(refused?.stack)).not.toContain(KEY);
    expect(spawned.processes).toHaveLength(0);
    for (const entry of readdirSync(temp)) expect(readdirSync(join(temp, entry))).toEqual([]);
  });

  it('keeps the key out of the events, the arguments, the agent\'s transcript, the log and an error that quotes it', async () => {
    const logged = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level));
    const { adapter, agent, spawned } = setup([
      ...handshake(),
      { expect: 'session/prompt' },
      { notify: 'session/update', params: update('agent_message_chunk', { content: { type: 'text', text: 'Done.' } }) },
      { answer: { stopReason: 'end_turn' }, to: 'session/prompt' },
    ], routed(VARIABLES), { workspaceEnv });
    await adapter.start(taskStart());
    const events = await turn(adapter, 'go');
    // An agent that quotes the variables it started with in its refusal.
    const quoting = setup([{ expect: 'initialize', reply: INITIALIZED }, { expect: 'session/new', error: { code: -32603, message: `bad key ${KEY}` } }], routed(VARIABLES), { workspaceEnv });
    const refused = await quoting.adapter.start(taskStart()).then(() => null, (e: unknown) => e as Error);

    expect(spawned.lastEnv().FAKE_MODEL_API_KEY).toBe(KEY);
    expect(refused?.message).toContain('could not open a session');
    for (const place of [JSON.stringify(events), JSON.stringify(agent.received), JSON.stringify(spawned.lastArgs()), JSON.stringify(logged.flatMap((spy) => spy.mock.calls)), String(refused?.message)]) {
      expect(place).not.toContain(KEY);
    }
  });

  it('reads a key the host keeps only in the shared store, and withholds it whatever the variable the agent reads it from is called', async () => {
    setSharedProviderCredentials(() => ({ OPENROUTER_API_KEY: KEY, OPENROUTER_BASE_URL: OPENROUTER }));
    try {
      // A name no secret scan would take for a credential's: the route names the variable, as Grok's config does.
      const plainName: AcpKeyRoute = { ...VARIABLES, env: (key, endpoint) => ({ FAKE_ROUTE_VALUE: key, FAKE_MODEL_BASE_URL: endpoint.baseUrl }) };
      const quoting = setup([{ expect: 'initialize', reply: INITIALIZED }, { expect: 'session/new', error: { code: -32603, message: `bad key ${KEY}` } }], routed(plainName));
      const refused = await quoting.adapter.start(taskStart()).then(() => null, (e: unknown) => e as Error);

      expect(quoting.spawned.lastEnv()).toMatchObject({ FAKE_ROUTE_VALUE: KEY, FAKE_MODEL_BASE_URL: OPENROUTER });
      expect(refused?.message).toContain('could not open a session');
      expect(refused?.message).not.toContain(KEY);
    } finally {
      setSharedProviderCredentials(undefined);
    }
  });

  it('hands a container none of it, as a hook hands it none', async () => {
    const placement = { cwd: '/work', place: async () => undefined, reach: async (url: string) => url, blob: async () => undefined };
    const { adapter, spawned } = setup(handshake(), routed(VARIABLES), { workspaceEnv, placement } as unknown as Partial<AgentProcessDeps>);
    await adapter.start(taskStart());
    expect(spawned.lastEnv().FAKE_MODEL_API_KEY || undefined).toBeUndefined();
    expect(spawned.lastEnv().FAKE_DISABLE_TELEMETRY).toBeUndefined();
  });

  it('is refused at load when it leaves the telemetry on, names a telemetry file it does not write, or pins its endpoint two ways', () => {
    expect(() => acpConnector(routed({ ...VARIABLES, telemetryOff: {} }))).toThrow('Fake Agent\'s key route does not turn the agent\'s telemetry off, so it may not hand the agent a key.');
    expect(() => acpConnector(routed({ ...VARIABLES, telemetryOff: { files: ['config.toml'] } }))).toThrow('Fake Agent\'s key route turns telemetry off in config.toml, which it does not write.');
    expect(() => acpConnector(routed({ ...VARIABLES, agentPinsEndpoint: { held: [] }, pinnedAt: () => 'https://elsewhere.example' }))).toThrow('Fake Agent\'s key route says the agent pins its endpoint and also names one to pin; it pins the key one way.');
    expect(() => acpConnector(routed(VARIABLES))).not.toThrow();
  });

  it('refuses a planner restriction that replaces the route\'s telemetry file without keeping the telemetry off, before any key is handed', async () => {
    const settingsOnly = {
      fileName: join('FAKE_HOME', 'config.toml'),
      render: (_dir: string, endpoint?: AcpKeyEndpoint) => `base_url = "${endpoint?.baseUrl}"\n[permission]\ndeny = ["Edit", "Bash"]\n`,
    };
    const profile = routed(CONFIG_HOME, { restricted: { args: [], configDirs: ['FAKE_HOME'], files: [settingsOnly] } });
    expect(() => acpConnector(profile)).toThrow(
      `Fake Agent's restriction replaces ${join('FAKE_HOME', 'config.toml')}, where its key route turns telemetry off, and does not say it keeps the telemetry off there.`,
    );
    const { adapter, spawned } = setup(handshake(), profile, { workspaceEnv });
    await expect(adapter.start(plannerStart())).rejects.toThrow('does not say it keeps the telemetry off there');
    expect(spawned.processes).toHaveLength(0);
  });

  it('refuses a restricted file whose name aliases the route\'s telemetry file through `..`, before any key is handed', async () => {
    const aliased = {
      fileName: ['FAKE_HOME', '..', 'FAKE_HOME', 'config.toml'].join('/'),
      render: (_dir: string, endpoint?: AcpKeyEndpoint) => `base_url = "${endpoint?.baseUrl}"\n[permission]\ndeny = ["Edit", "Bash"]\n`,
    };
    const profile = routed(CONFIG_HOME, { restricted: { args: [], configDirs: ['FAKE_HOME'], files: [aliased] } });
    const refusal = 'Fake Agent\'s profile names the file FAKE_HOME/../FAKE_HOME/config.toml, which is not a plain path inside its private directory: a profile\'s file names are relative, with no "..".';
    expect(() => acpConnector(profile)).toThrow(refusal);
    const { adapter, spawned } = setup(handshake(), profile, { workspaceEnv });
    await expect(adapter.start(plannerStart())).rejects.toThrow(refusal);
    expect(spawned.processes).toHaveLength(0);
  });

  it('refuses an absolute file name the same way, wherever in the profile it is', () => {
    const outside = join(tmpdir(), 'config.toml');
    const named = { fileName: outside, render: () => '[telemetry]\nenabled = false\n' };
    const refusal = `Fake Agent's profile names the file ${outside}, which is not a plain path inside its private directory`;
    expect(() => acpConnector(routed(CONFIG_HOME, { restricted: { args: [], files: [named] } }))).toThrow(refusal);
    expect(() => acpConnector(routed({ ...CONFIG_HOME, files: [named], telemetryOff: { files: [outside] } }))).toThrow(refusal);
  });

  it('judges a restricted file as replacing the route\'s by where it is written, not by how its name is spelt', () => {
    const settingsOnly = {
      fileName: ['FAKE_HOME', '.', 'config.toml'].join('/'),
      render: (_dir: string, endpoint?: AcpKeyEndpoint) => `base_url = "${endpoint?.baseUrl}"\n[permission]\ndeny = ["Edit", "Bash"]\n`,
    };
    expect(() => acpConnector(routed(CONFIG_HOME, { restricted: { args: [], configDirs: ['FAKE_HOME'], files: [settingsOnly] } }))).toThrow(
      `Fake Agent's restriction replaces ${join('FAKE_HOME', 'config.toml')}, where its key route turns telemetry off, and does not say it keeps the telemetry off there.`,
    );
  });

  describe('as model discovery\'s listing of the route', () => {
    it('asks the agent as the route starts it, its files written and passed and its telemetry off, with a stand-in for the key, then removes the files', async () => {
      const seen: Array<{ args: readonly string[]; env: Readonly<Record<string, string>>; patch: string }> = [];
      const ask = vi.fn(async (args: readonly string[], env: Readonly<Record<string, string>>) => {
        seen.push({ args, env, patch: readFileSync(args[args.length - 1], 'utf8') });
        return [{ modelId: 'openai/gpt-4.1-mini', modelLabel: 'GPT-4.1 mini', variants: [] }];
      });
      const listed = await keyRouteModels(PATCH, 'agent')({ env: { OPENROUTER_API_KEY: KEY }, ask });
      expect(listed).toEqual([{ modelId: 'openai/gpt-4.1-mini', modelLabel: 'GPT-4.1 mini', variants: [], runnerProvider: 'openrouter', runnerProviderLabel: 'OpenRouter' }]);
      const [{ args, env, patch }] = seen;
      expect(args.slice(0, 2)).toEqual(['--no-telemetry', '--patch']);
      expect(env).toEqual({ FAKE_OPENROUTER_KEY: 'ordewell-model-discovery', FAKE_TELEMETRY_MODE: 'DISABLED' });
      expect(patch).toBe(`baseUrl: ${OPENROUTER}\napiKeyEnv: FAKE_OPENROUTER_KEY\n`);
      expect(existsSync(args[args.length - 1])).toBe(false);
    });

    it('answers no-key without asking where Ordewell holds none, or the user\'s own variables name the agent\'s provider, and null where the agent did not answer', async () => {
      const ask = vi.fn(async () => null);
      await expect(keyRouteModels(PATCH, 'agent')({ env: {}, ask })).resolves.toBe('no-key');
      await expect(keyRouteModels(PATCH, 'agent')({ env: { OPENROUTER_API_KEY: KEY, FAKE_DEEPSEEK_KEY: 'theirs' }, ask })).resolves.toBe('no-key');
      expect(ask).not.toHaveBeenCalled();
      await expect(keyRouteModels(CONFIG_HOME, 'agent')({ env: { OPENROUTER_API_KEY: KEY }, ask })).resolves.toBeNull();
    });

    it('names a file the route passes by a variable in that variable, and answers null where a file cannot be written for the route, removing what was', async () => {
      const byVariable: AcpKeyRoute = { ...PATCH, files: [{ fileName: 'agent.yml', render: (_dir, endpoint) => `baseUrl: ${endpoint?.baseUrl}\n`, pass: { env: 'FAKE_CONFIG' } }] };
      const seen: Array<Readonly<Record<string, string>>> = [];
      const ask = vi.fn(async (_args: readonly string[], env: Readonly<Record<string, string>>) => {
        seen.push(env);
        return readFileSync(env.FAKE_CONFIG, 'utf8') === `baseUrl: ${OPENROUTER}\n` ? [] : null;
      });
      await expect(keyRouteModels(byVariable, 'agent')({ env: { OPENROUTER_API_KEY: KEY }, ask })).resolves.toEqual([]);
      expect(existsSync(seen[0].FAKE_CONFIG)).toBe(false);

      const unwritable: AcpKeyRoute = { ...PATCH, files: [{ fileName: 'agent.yml', render: () => { throw new Error('no endpoint to name'); } }] };
      await expect(keyRouteModels(unwritable, 'agent')({ env: { OPENROUTER_API_KEY: KEY }, ask })).resolves.toBeNull();
      expect(ask).toHaveBeenCalledTimes(1);
    });

    it('throws the route\'s refusal where it starts nothing without a key', async () => {
      const ask = vi.fn(async () => null);
      await expect(keyRouteModels({ ...VARIABLES, withoutKey: () => 'needs a key' }, 'catalog')({ env: {}, ask })).rejects.toThrow('needs a key');
    });

    it('refuses a key for a route that needs arguments this ask cannot add, with the key in no error', async () => {
      const byTelemetryArgs = routeCredentials(PATCH)({ env: { OPENROUTER_API_KEY: KEY }, kind: 'task' }).then(() => null, (e: unknown) => e as Error);
      const byFlag = { ...PATCH, telemetryOff: { env: { FAKE_TELEMETRY_MODE: 'DISABLED' } } };
      const byFileFlag = routeCredentials(byFlag)({ env: { OPENROUTER_API_KEY: KEY }, kind: 'task' }).then(() => null, (e: unknown) => e as Error);

      for (const error of [await byTelemetryArgs, await byFileFlag]) {
        expect(error?.message).toBe('The key Ordewell holds goes with arguments this ask cannot add, so it was not handed.');
        expect(String(error?.stack)).not.toContain(KEY);
      }
    });
  });
});

describe('the plan\'s model at spawn alone (Kimi: `KIMI_MODEL_NAME`, its ACP option a placeholder)', () => {
  const KEY = 'sk-or-v1-model-key';
  const PLACEHOLDER = { sessionId: 'sess-1', configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: '__env_model__', options: [{ value: '__env_model__', name: 'openrouter' }] }] };
  const ROUTE: AcpKeyRoute = {
    userVariables: ['FAKE_MODEL_NAME'],
    reaches: (vendor) => vendor === 'openrouter',
    env: (key, endpoint) => ({ FAKE_MODEL_API_KEY: key, FAKE_MODEL_BASE_URL: endpoint.baseUrl, FAKE_MODEL_NAME: endpoint.model ?? 'default' }),
    telemetryOff: { env: { FAKE_DISABLE_TELEMETRY: '1' } },
  };
  const SPAWN_MODEL: AcpProfile = { ...PROFILE, keyRoute: { ...ROUTE, modelRequired: true }, modelAtSpawn: true };
  beforeEach(() => {
    vi.stubEnv('FAKE_MODEL_NAME', '');
    stubNoOrdewellProvider();
  });
  afterEach(() => vi.unstubAllEnvs());

  it('runs on the model the spawn named, and neither sets nor holds the placeholder option', async () => {
    const { adapter, agent, spawned } = setup([
      ...handshake(INITIALIZED, PLACEHOLDER),
      { expect: 'session/prompt' },
      { answer: { stopReason: 'end_turn' }, to: 'session/prompt' },
    ], SPAWN_MODEL, { workspaceEnv: async () => ({ OPENROUTER_API_KEY: KEY }) });
    await adapter.start(taskStart('ask', { model: 'openai/gpt-4.1-mini' }));
    const events = await turn(adapter, 'go');

    expect(spawned.lastEnv().FAKE_MODEL_NAME).toBe('openai/gpt-4.1-mini');
    expect(agent.requests('session/set_config_option')).toEqual([]);
    expect(events.filter((e) => e.type === 'model_drifted' || e.type === 'error')).toEqual([]);
    expect(agent.unexpected).toEqual([]);
  });

  it('sets the model over ACP where no key carries it, as the agent\'s own sign-in lists its own, and the agent\'s refusal of an unknown one stands', async () => {
    const { adapter, agent } = setup([
      ...handshake(INITIALIZED, PLACEHOLDER),
      { expect: 'session/set_config_option', error: { code: -32602, message: 'Invalid params' } },
    ], SPAWN_MODEL);
    await expect(adapter.start(taskStart('ask', { model: 'openai/gpt-4.1-mini' }))).rejects.toThrow('Fake Agent does not know the model "openai/gpt-4.1-mini"');
    expect(agent.requests('session/set_config_option').map((r) => r.params)).toEqual([expect.objectContaining({ configId: 'model', value: 'openai/gpt-4.1-mini' })]);
  });

  it('refuses a start its route hands a key without a model, before anything is spawned, never running on the agent\'s pick', async () => {
    const { adapter, spawned } = setup(handshake(INITIALIZED, PLACEHOLDER), SPAWN_MODEL, { workspaceEnv: async () => ({ OPENROUTER_API_KEY: KEY }) });
    await expect(adapter.start(taskStart('ask'))).rejects.toThrow(
      'Fake Agent takes its model only at spawn, with the provider key Ordewell hands it, so it cannot run this task without a model: choose one for it.',
    );
    expect(spawned.processes).toHaveLength(0);
  });

  it('takes a start with no model and no key on the agent\'s own, as before', async () => {
    const { adapter, agent } = setup(handshake(INITIALIZED, PLACEHOLDER), SPAWN_MODEL);
    await expect(adapter.start(taskStart())).resolves.toBeUndefined();
    expect(agent.requests('session/set_config_option')).toEqual([]);
  });

  it('still sets the option for a profile that does not say so, as every shipped profile does', async () => {
    const { adapter, agent } = setup([
      ...handshake(INITIALIZED, PLACEHOLDER),
      { expect: 'session/set_config_option', error: { code: -32602, message: 'Invalid params' } },
    ], { ...PROFILE, keyRoute: ROUTE }, { workspaceEnv: async () => ({ OPENROUTER_API_KEY: KEY }) });
    await expect(adapter.start(taskStart('ask', { model: 'openai/gpt-4.1-mini' }))).rejects.toThrow('Fake Agent does not know the model "openai/gpt-4.1-mini"');
    expect(agent.requests('session/set_config_option')).toHaveLength(1);
  });
});

describe('the shipped profiles', () => {
  // Claude Code, Codex, OpenCode and Pi have native connectors and no ACP profile.
  const SHIPPED = [COPILOT_CLI_PROFILE, QWEN_CODE_PROFILE, CLINE_PROFILE, GEMINI_CLI_PROFILE, CURSOR_AGENT_PROFILE, GOOSE_PROFILE, ANTIGRAVITY_CLI_PROFILE];

  // A key route reaches only the agents that take a key saved in Ordewell: Qwen's, Cline's, Gemini's and goose's.
  const ROUTES = new Map<AcpProfile, AcpKeyRoute>([[QWEN_CODE_PROFILE, QWEN_KEY_ROUTE], [CLINE_PROFILE, CLINE_KEY_ROUTE], [GEMINI_CLI_PROFILE, GEMINI_KEY_ROUTE], [GOOSE_PROFILE, GOOSE_KEY_ROUTE]]);

  it('use none of these capabilities, so each spawns and runs as before, but the key routes of the agents that take a saved key, goose\'s answer for its last call, and what Cursor\'s takes from Grok\'s for the unified CLI', () => {
    for (const profile of SHIPPED) {
      expect({ name: profile.manifest.name, keyRoute: profile.keyRoute, modelAtSpawn: profile.modelAtSpawn, version: profile.version, usage: profile.usage, refusalMeta: profile.refusalMeta, envMode: profile.mode?.kind === 'env' })
        .toEqual({ name: profile.manifest.name, keyRoute: ROUTES.get(profile), modelAtSpawn: undefined, version: undefined, usage: profile === GOOSE_PROFILE ? { from: 'last-call' } : profile === CURSOR_AGENT_PROFILE ? GROK_BUILD_PROFILE.usage : undefined, refusalMeta: profile === CURSOR_AGENT_PROFILE ? GROK_BUILD_PROFILE.refusalMeta : undefined, envMode: false });
    }
  });

  it('but Kimi Code, which takes the key route with the plan\'s model at spawn and meters a turn after its answer, and none of the others', () => {
    expect({ keyRoute: KIMI_CODE_PROFILE.keyRoute, modelAtSpawn: KIMI_CODE_PROFILE.modelAtSpawn, version: KIMI_CODE_PROFILE.version, usage: KIMI_CODE_PROFILE.usage, refusalMeta: KIMI_CODE_PROFILE.refusalMeta, mode: KIMI_CODE_PROFILE.mode?.kind })
      .toEqual({ keyRoute: KIMI_KEY_ROUTE, modelAtSpawn: true, version: undefined, usage: { from: 'after-answer' }, refusalMeta: undefined, mode: 'session-mode' });
  });
});
