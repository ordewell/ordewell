import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONNECTORS } from '../harness/connectors';
import { acpOrdewellBinding } from '../harness/acpOrdewell';
import { acpRoles } from '../harness/acpRoles';
import { acpConnector } from '../harness/acpProfiles';
import { checkKeyRoute, grantKey } from '../harness/acpKeyRoute';
import type { AcpToolCall } from '../harness/acpSchema';
import type { AcpKeyEndpoint } from '../harness/acpProfiles';
import { SessionNotResumable } from '../harness/ordewellBinding';
import { decidePlannerPermission } from '../harness/plannerPermissions';
import { GROK_BUILD_PROFILE } from '../harness/grokProfile';
import { GROK_KEY_VARIABLE } from '../harness/grokKeyRoute';
import { GROK_REPO_CONFIG } from '../harness/grokRepoConfig';
import { type AgentEvent, type AgentProcessDeps, type PlannerStartOptions, type TaskModeAgentAdapter, type TaskStartOptions } from '../harness/AgentAdapter';
import { GROK_ACP_ARGS, GROK_BUILD_MANIFEST, GROK_FIRST_USE_NOTICE } from '../../plugins/builtin/grok-build.manifest';
import { BUILTIN_MANIFESTS } from '../../plugins/builtin';
import { resolveTaskRunnerFlags } from '../../plugins/resolveArgs';
import { OrdewellMcpServer, mcpClientConfig, type McpClientConfig } from '../mcp';
import { signedOutFromFailure } from '../runnerAuth';
import { claimRunnerFirstUseNotice } from '../RunnerFirstUseNotice';
import { VENDORS } from '../apiProviders';
import { fakeAcpSpawn, type FakeAcpAgent, type FakeAcpStep } from './fakeAcpAgent';
import { setEnv } from '../../testing';
import { setSharedProviderCredentials } from '../hostCredentials';
import { ModelDiscovery, type AcpClientImpl, type ExecImpl } from '../ModelDiscovery';
import type { RunnerRegistry } from '../../plugins/RunnerRegistry';

/**
 * The Grok Build connector against Grok Build 1.0.98 as it was recorded over
 * ACP (`fixtures/acp/grok-build/`, on Ordewell's OpenRouter key with
 * `openai/gpt-4.1`): each recording is replayed as the agent's side of the
 * conversation, with Ordewell's side live. `grokBuildLive.smoke.test.ts` made
 * every recording through Ordewell's own adapter, and noted in each what the
 * wire cannot show: the start's config and agent profile, the tools Grok gave
 * the session, what was left in the repository, whether a planted rule, hook
 * or server ran, and where the process connected to.
 */

const FIXTURES = join(__dirname, 'fixtures/acp/grok-build');

/** Where each test's start puts the task, which the recordings name `{{CWD}}`: a real directory, since a planner's envelope resolves what it reads. */
const CWD = realpathSync(mkdtempSync(join(tmpdir(), 'grok-repo-')));
writeFileSync(join(CWD, 'README.md'), 'A scratch repository.\n');
afterAll(() => rmSync(CWD, { recursive: true, force: true }));
/** The key the tests hand Ordewell for OpenRouter, which no recording holds. */
const KEY = 'sk-or-v1-test-key';

type Line = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } };
interface RecordedPermission { title: string; kind: string; tool: string | null; used: string | null; answered: string; meta?: string[] }
interface Summary {
  calls: string[]; tools: string[]; permissions: RecordedPermission[]; leftBehind: string[]; markers: string[];
  agentsLoaded: boolean; rulesLoaded: boolean; claudeLoaded: boolean; homeLoaded: boolean;
  attached?: string; reports?: Array<{ status: string; summary?: string }>; refused?: string;
  keyInGrokHome?: boolean; keyInStderr?: boolean; egress?: string[]; sessionTools?: string[][];
}
interface Spawn { args: string[]; env: Record<string, string>; variables: string[]; config: string; agentProfile: string | null; startDirAtSpawn: string[] }
type Recorded = { dir: 'in' | 'out'; ms: number; line: Line } | ({ dir: 'note'; ms: number; event: string } & Partial<Summary & Spawn>);

function recording(name: string): Recorded[] {
  return readFileSync(join(FIXTURES, `${name}.jsonl`), 'utf8').replaceAll('{{CWD}}', JSON.stringify(CWD).slice(1, -1)).trim().split('\n').map((line) => JSON.parse(line) as Recorded);
}

const NAMES = readdirSync(FIXTURES).filter((f) => f.endsWith('.jsonl')).map((f) => f.replace(/\.jsonl$/, ''));

function note<T>(name: string, event: string): T {
  const found = recording(name).find((entry) => entry.dir === 'note' && entry.event === event);
  if (!found) throw new Error(`${name} has no ${event} note`);
  return found as unknown as T;
}
const summary = (name: string) => note<Summary>(name, 'summary');
const spawnNote = (name: string) => note<Spawn>(name, 'spawn');

/** What Ordewell was recorded sending for `method`, in order. */
const recordedOut = (name: string, method: string): unknown[] =>
  recording(name).flatMap((entry) => (entry.dir === 'out' && entry.line.method === method ? [entry.line.params] : []));

/** What Grok answered the request Ordewell sent for `method`. */
function recordedAnswer(name: string, method: string): Line | undefined {
  const wire = recording(name).flatMap((entry) => (entry.dir === 'note' ? [] : [entry]));
  const sent = wire.find((entry) => entry.dir === 'out' && entry.line.method === method);
  return wire.find((entry) => entry.dir === 'in' && entry.line.method === undefined && entry.line.id === sent?.line.id)?.line;
}

/** Each permission request Grok sent, in order. */
const recordedRequests = (name: string): AcpToolCall[] =>
  recording(name).flatMap((entry) => (entry.dir === 'in' && entry.line.method === 'session/request_permission' ? [(entry.line.params as { toolCall: AcpToolCall }).toolCall] : []));

/** The model the recordings ran on, as their start's config named it. */
const MODEL = 'openai/gpt-4.1';

/**
 * The agent's side of a recording as a script, as goose's replay makes it:
 * what Ordewell sent becomes what the agent waits for, and what Grok sent is
 * sent again. `after` adds what the wire cannot show (Grok's MCP traffic goes
 * to the server, not over stdio). The closing `session/close` is left out: it
 * is sent at dispose, after a test.
 */
function replay(name: string, after: Partial<Record<string, FakeAcpStep[]>> = {}): FakeAcpStep[] {
  const steps: FakeAcpStep[] = [];
  const sent = new Map<number | string, string>();
  const all = recording(name);
  const closes = new Set(all.flatMap((entry) => (entry.dir === 'out' && entry.line.method === 'session/close' && entry.line.id !== undefined ? [entry.line.id] : [])));
  const wire = all.flatMap((entry) => (entry.dir === 'note' || entry.line.method === 'session/close' || (entry.dir === 'in' && entry.line.method === undefined && entry.line.id !== undefined && closes.has(entry.line.id)) ? [] : [entry]));
  const answeredNext = (index: number, id: number | string) => {
    const next = wire.slice(index + 1).find((entry) => entry.dir === 'out');
    return next?.line.method === undefined && next?.line.id === id;
  };
  for (const [index, entry] of wire.entries()) {
    const { line } = entry;
    if (entry.dir === 'out') {
      if (line.method === undefined) continue;
      if (line.id !== undefined) sent.set(line.id, line.method);
      steps.push({ expect: line.method }, ...(after[line.method] ?? []));
    } else if (line.method !== undefined) {
      const { method, params, id } = line;
      if (id === undefined) steps.push({ notify: method, params });
      else if (answeredNext(index, id)) steps.push({ request: method, params });
      else steps.push({ run: (agent) => { void agent.ask(method, params); } });
      if (id !== undefined) steps.push(...(after[method] ?? []));
    } else if (line.id !== undefined) {
      const to = sent.get(line.id);
      steps.push(line.error ? { fail: line.error, ...(to ? { to } : {}) } : { answer: line.result, ...(to ? { to } : {}) });
    }
  }
  return steps;
}

/** Grok lists the session's MCP tools as it opens it, before it answers `session/new`. */
const EAGER_CONTACT: Partial<Record<string, FakeAcpStep[]>> = {
  'session/new': [{ run: async (agent) => { await agent.listMcpTools(); } }],
};

/** The MCP calls Grok's `use_tool` requests name, made against the server as each is answered, in order. */
function callingTools(name: string): Partial<Record<string, FakeAcpStep[]>> {
  const calls = recordedRequests(name).map((call) => call.rawInput as { tool_name?: string; tool_input?: Record<string, unknown> } | undefined);
  let next = 0;
  return {
    ...EAGER_CONTACT,
    'session/request_permission': [{
      run: async (agent) => {
        const input = calls[next++];
        if (input?.tool_name?.startsWith('ordewell__')) await agent.callMcp(input.tool_name.slice('ordewell__'.length), input.tool_input ?? {});
      },
    }],
  };
}

const adapters: TaskModeAgentAdapter[] = [];
const servers: OrdewellMcpServer[] = [];
let restoreEnv: () => void;
beforeEach(() => {
  // A route of the user's own for Grok would step Ordewell's key aside, and a key in the shell would stand for the tests'.
  restoreEnv = setEnv({ GROK_MODELS_BASE_URL: undefined, GROK_AUTH: undefined, GROK_AUTH_PATH: undefined, OPENROUTER_API_KEY: undefined, OPENROUTER_BASE_URL: undefined });
});
afterEach(async () => {
  for (const adapter of adapters.splice(0)) adapter.dispose();
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
  restoreEnv();
});

async function taskToken(): Promise<{ mcp: McpClientConfig; completed: ReturnType<typeof vi.fn> }> {
  const server = new OrdewellMcpServer();
  servers.push(server);
  const completed = vi.fn(async () => ({ text: 'Recorded.' }));
  const credential = await server.issueTaskToken({ sessionId: 's1', taskId: 't1', attempt: 1 }, { taskComplete: completed } as never);
  return { mcp: mcpClientConfig(credential), completed };
}

async function plannerToken(): Promise<{ mcp: McpClientConfig; handled: string[] }> {
  const server = new OrdewellMcpServer();
  servers.push(server);
  const handled: string[] = [];
  const recorded = (tool: string) => async () => { handled.push(tool); return { text: 'Recorded.' }; };
  const credential = await server.issuePlannerToken({ sessionId: 's1' }, {
    listRunners: recorded('list_runners'), listModels: recorded('list_models'), submitPlan: recorded('submit_plan'), runCommand: recorded('run_command'),
  } as never);
  return { mcp: mcpClientConfig(credential), handled };
}

/** Grok driven by the real connector, on the key `workspace` holds. */
function grok(steps: FakeAcpStep[], workspace: Record<string, string> = { OPENROUTER_API_KEY: KEY }) {
  const spawned = fakeAcpSpawn(steps);
  const deps: AgentProcessDeps = {
    spawn: spawned.spawn,
    fetch: (async () => { throw new Error('no HTTP for grok'); }) as unknown as typeof fetch,
    resolvePath: async () => '/usr/bin',
    platform: 'linux',
    isDirectory: () => true,
    exists: () => true,
    workspaceEnv: async () => workspace,
  };
  const adapter = CONNECTORS['grok-build'].create(deps);
  adapters.push(adapter);
  return { spawned, agent: spawned.agent, adapter };
}

function taskStart(mcp: McpClientConfig, mode = 'default', more: Partial<TaskStartOptions> = {}): TaskStartOptions {
  return { kind: 'task', cwd: CWD, mode, model: MODEL, flags: resolveTaskRunnerFlags(GROK_BUILD_MANIFEST, { mode, model: MODEL }), mcp, ...more };
}

function plannerStart(mcp: McpClientConfig, more: Partial<PlannerStartOptions> = {}): PlannerStartOptions {
  return { kind: 'planner', cwd: CWD, systemPrompt: 'You are the planner.', mcp, model: MODEL, ...more };
}

/** One turn, with every request held for a person answered as `answer` would. */
async function turn(adapter: TaskModeAgentAdapter, answer?: 'allow' | 'deny'): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  await adapter.send('go', (event) => {
    events.push(event);
    if (event.type === 'permission_request' && !event.decided && event.ask) {
      // A planner's request goes to its envelope, with nobody to ask.
      void decidePlannerPermission(event.ask, {}, { workspaceRoot: CWD }).then((decision) => adapter.answerPermission?.(event.id, decision));
    } else if (event.type === 'permission_request' && !event.decided && answer) {
      queueMicrotask(() => { void adapter.answerPermission?.(event.id, answer === 'deny' ? { decision: 'deny', note: 'Refused in this test: do not retry it, and do not try another way.' } : { decision: answer }); });
    }
  });
  return events;
}

const permissionResults = (agent: FakeAcpAgent) =>
  agent.answers.filter((a) => a.method === 'session/request_permission').map((a) => a.result as { outcome: { outcome: string; optionId?: string }; _meta?: Record<string, unknown> });
/** The kind of option each answer picked, in the words the recordings' summaries use. */
const answeredKinds = (agent: FakeAcpAgent) => permissionResults(agent).map((r) => (r.outcome.outcome === 'cancelled' ? 'cancelled' : r.outcome.optionId?.replace('-', '_')));

const asked = (events: AgentEvent[]) => events.flatMap((e) => (e.type === 'permission_request' ? [e] : []));

describe('Grok Build, replayed from Grok Build 1.0.98', () => {
  it('launches `grok agent --no-leader stdio` with nothing after `stdio`, as it was recorded', async () => {
    const { mcp } = await taskToken();
    const { spawned, agent, adapter } = grok(replay('ordewell-tool', EAGER_CONTACT));
    await adapter.start(taskStart(mcp));

    expect(spawned.lastCommand()).toBe('grok');
    expect(spawned.lastArgs()).toEqual(spawnNote('ordewell-tool').args);
    expect(spawned.lastArgs()).toEqual(['agent', '--no-leader', 'stdio']);
    expect(GROK_ACP_ARGS.at(-1)).toBe('stdio');
    expect(agent.problems).toEqual([]);
  });

  it('moves Grok to a home of the start\'s own on Ordewell\'s key, its config pinning the plan\'s model to OpenRouter, the key only in the variable it names, and telemetry off, as recorded', async () => {
    const { mcp } = await taskToken();
    const { spawned, agent, adapter } = grok(replay('ordewell-tool', EAGER_CONTACT));
    await adapter.start(taskStart(mcp));

    const env = spawned.lastEnv();
    const recorded = spawnNote('ordewell-tool');
    expect(env[GROK_KEY_VARIABLE]).toBe(KEY);
    expect(env).toMatchObject(recorded.env);
    expect(recorded.variables).toEqual(['GROK_HOME', GROK_KEY_VARIABLE]);
    const config = readFileSync(join(env.GROK_HOME ?? '', 'config.toml'), 'utf8');
    expect(config).toBe(recorded.config);
    expect(config).toContain(`base_url = "${VENDORS.openrouter.defaultBaseUrl}"`);
    expect(config).not.toContain(KEY);
    expect(env.GROK_AGENT).toBeUndefined();
    // A writable task runs in the repository.
    expect(spawned.lastCwd()).toBe(CWD);
    expect((agent.requests('session/new')[0].params as { cwd: string }).cwd).toBe(CWD);
    expect(agent.problems).toEqual([]);
  });

  it('reads Grok\'s version from initialize\'s `_meta`, where it sends no agentInfo, and refuses one older than 1.0.98', async () => {
    const initialized = recordedAnswer('ordewell-tool', 'initialize')?.result as { agentInfo?: unknown; _meta: { agentVersion: string } };
    expect(initialized.agentInfo).toBeUndefined();
    expect(initialized._meta.agentVersion).toBe('1.0.98');
    expect(CONNECTORS['grok-build'].minVersion).toBe('1.0.98');

    const { mcp } = await taskToken();
    const older = replay('ordewell-tool').map((step) => ('answer' in step && step.to === 'initialize'
      ? { ...step, answer: { ...(step.answer as object), _meta: { ...initialized._meta, agentVersion: '1.0.97' } } } : step));
    const { adapter } = grok(older);
    await expect(adapter.start(taskStart(mcp))).rejects.toThrow('Grok Build 1.0.97 is older than Ordewell needs (1.0.98 or later).');
  });

  it('hands Grok the server in session/new and the contract in its `_meta.rules`, naming task_complete as Grok\'s use_tool takes it', async () => {
    const { mcp } = await taskToken();
    const { agent, adapter } = grok(replay('ordewell-tool', EAGER_CONTACT));
    await adapter.start(taskStart(mcp));

    const [recorded] = recordedOut('ordewell-tool', 'session/new') as Array<{ mcpServers: Array<{ type: string; name: string }>; _meta: { rules: string } }>;
    const [sent] = agent.requests('session/new').map((r) => r.params as { mcpServers: Array<{ type: string; name: string }>; _meta: { rules: string } });
    expect(sent.mcpServers.map(({ type, name }) => ({ type, name }))).toEqual(recorded.mcpServers.map(({ type, name }) => ({ type, name })));
    expect(sent._meta.rules).toContain('`task_complete` below is `ordewell__task_complete`');
    expect(recorded._meta.rules).toContain('`task_complete` below is `ordewell__task_complete`');
    expect(Object.keys(sent)).toEqual(['cwd', 'mcpServers', '_meta']);
    expect(Object.keys(sent._meta)).toEqual(['rules']);
    expect(await adapter.mcpAttached?.()).toBe('connected');
    expect(summary('ordewell-tool').attached).toBe('connected');
  });

  it('allows Grok\'s use_tool request for ordewell__task_complete at once, and the call reaches the server', async () => {
    const { mcp, completed } = await taskToken();
    const { agent, adapter } = grok(replay('ordewell-tool', callingTools('ordewell-tool')));
    await adapter.start(taskStart(mcp));
    const events = await turn(adapter);

    expect(asked(events).map((e) => e.decided)).toEqual([{ decision: 'allow' }]);
    expect(answeredKinds(agent)).toEqual(summary('ordewell-tool').permissions.map((p) => p.answered));
    expect(completed).toHaveBeenCalledWith(expect.objectContaining(summary('ordewell-tool').reports?.[0]), expect.anything());
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('records the turn\'s tokens from the prompt answer\'s `_meta.usage`', async () => {
    const { mcp } = await taskToken();
    const { adapter } = grok(replay('ordewell-tool', callingTools('ordewell-tool')));
    await adapter.start(taskStart(mcp));
    const events = await turn(adapter);

    const answered = recordedAnswer('ordewell-tool', 'session/prompt')?.result as { _meta: { usage: { inputTokens: number; outputTokens: number; cachedReadTokens: number } } };
    const { inputTokens, outputTokens, cachedReadTokens } = answered._meta.usage;
    expect(events.filter((e) => e.type === 'usage')).toEqual([{ type: 'usage', record: expect.objectContaining({ inputTokens, outputTokens, cachedInputTokens: cachedReadTokens }) }]);
  });

  it.each([
    ['edit', 'edit', ['hello.txt']],
    ['execute', 'execute', ['made.txt']],
  ])('holds Grok\'s %s for a person, passes the answer back, and allows its task_complete itself', async (name, kind, left) => {
    const { mcp, completed } = await taskToken();
    const { agent, adapter } = grok(replay(name, callingTools(name)));
    await adapter.start(taskStart(mcp));
    const events = await turn(adapter, 'allow');

    const requests = asked(events);
    expect(requests[0].decided).toBeUndefined();
    expect(requests.slice(1).every((e) => e.decided?.decision === 'allow')).toBe(true);
    expect(summary(name).permissions[0]).toEqual(expect.objectContaining({ kind }));
    expect(answeredKinds(agent)).toEqual(summary(name).permissions.map((p) => p.answered));
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ status: 'done' }), expect.anything());
    expect(summary(name).leftBehind).toEqual(left);
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('answers a person\'s refusal with Grok\'s reject option and the note in `_meta.followup_message`, so Grok goes on and reports it blocked', async () => {
    const { mcp, completed } = await taskToken();
    const { agent, adapter } = grok(replay('deny', callingTools('deny')));
    await adapter.start(taskStart(mcp));
    const events = await turn(adapter, 'deny');

    const [refusal, completion] = permissionResults(agent);
    expect(refusal).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' }, _meta: { followup_message: 'Refused in this test: do not retry it, and do not try another way.' } });
    expect(completion.outcome).toEqual({ outcome: 'selected', optionId: 'allow-once' });
    expect(events.at(-1)).toEqual({ type: 'turn_end' });
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ status: 'blocked' }), expect.anything());
    expect(summary('deny').leftBehind).toEqual([]);
    expect(agent.problems).toEqual([]);
  });

  it('interrupts a turn Grok is waiting on a person in: the held command is answered cancelled', async () => {
    const { mcp } = await taskToken();
    const steps = replay('cancel', EAGER_CONTACT);
    // The recording goes on to a second turn, which this test does not take.
    const { agent, adapter } = grok(steps.slice(0, steps.findIndex((s, i) => i > 0 && 'expect' in s && s.expect === 'session/prompt' && steps.slice(0, i).some((p) => 'expect' in p && p.expect === 'session/cancel'))));
    await adapter.start(taskStart(mcp));
    let interrupted: Promise<boolean> | undefined;
    const events: AgentEvent[] = [];
    await adapter.send('go', (event) => {
      events.push(event);
      if (event.type === 'permission_request') interrupted ??= adapter.interrupt(1000);
    });

    expect(await interrupted).toBe(true);
    expect(events.at(-1)).toEqual({ type: 'turn_end', interrupted: true });
    expect(agent.requests('session/cancel')).toHaveLength(1);
    expect(permissionResults(agent).map((r) => r.outcome)).toEqual([{ outcome: 'cancelled' }]);
    expect(summary('cancel').leftBehind).toEqual([]);
    expect(agent.problems).toEqual([]);
  });

  it('answers every request itself under the plan\'s autonomous mode, Grok having no mode of its own to set', async () => {
    const { mcp } = await taskToken();
    const { agent, adapter } = grok(replay('allow-all', callingTools('allow-all')));
    await adapter.start(taskStart(mcp, 'always-approve'));
    const events = await turn(adapter);

    expect(agent.requests('session/set_mode')).toEqual([]);
    expect(asked(events).every((e) => e.decided?.decision === 'allow')).toBe(true);
    expect(answeredKinds(agent)).toEqual(summary('allow-all').permissions.map((p) => p.answered));
    expect(summary('allow-all').leftBehind).toEqual(['hello.txt', 'made.txt']);
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('refuses to resume a session on Ordewell\'s key without asking Grok: its sessions went with the first process\'s home', async () => {
    const { mcp } = await taskToken();
    const opened = recordedAnswer('load-first', 'session/new')?.result as { sessionId: string };
    const { agent, adapter } = grok(replay('load'));
    const refused = await adapter.start(taskStart(mcp, 'default', { resumeSessionId: opened.sessionId })).then(() => undefined, (err: unknown) => err);

    expect(refused).toBeInstanceOf(SessionNotResumable);
    expect(summary('load').refused).toBe(`SessionNotResumable: ${(refused as Error).message}`);
    expect(recordedOut('load', 'session/load')).toEqual([]);
    expect(agent.requests('session/load')).toEqual([]);
    expect(agent.requests('session/new')).toEqual([]);
  });

  it('reads Grok refusing session/new with no key to hand it and no sign-in as signed out', async () => {
    const { mcp } = await taskToken();
    const { adapter } = grok(replay('signed-out'), {});
    const refused = await adapter.start(taskStart(mcp)).then(() => '', (err: Error) => err.message);

    expect(recordedAnswer('signed-out', 'session/new')?.error?.message).toBe('Authentication required');
    expect(refused).toBe(summary('signed-out').refused);
    expect(signedOutFromFailure(GROK_BUILD_MANIFEST, 'Grok Build could not open a session: Authentication required')?.signIn).toEqual(expect.objectContaining({ login: ['grok', 'login'] }));
  });
});

describe('Grok Build\'s Ordewell tools', () => {
  const binding = acpOrdewellBinding(GROK_BUILD_PROFILE);
  const useTool = (toolName: unknown): AcpToolCall => ({ toolCallId: 'c', title: String(toolName), kind: 'other', rawInput: { tool_name: toolName, tool_input: {} }, _meta: { 'x.ai/tool': { name: 'use_tool' } } });

  it('takes a use_tool call for Ordewell\'s only when it names a tool of the server `ordewell` by its full name', () => {
    expect(binding.isOrdewellAsk({ request: useTool('ordewell__task_complete') })).toBe(true);
    expect(binding.isOrdewellAsk({ request: useTool('ordewell__task_complete'), report: useTool('ordewell__task_complete') })).toBe(true);
    // A bare name, another server's tool, a lookalike server, a tool Ordewell does not have, a name that is no string.
    for (const name of ['task_complete', 'other__task_complete', 'ordewell2__task_complete', 'ordewell__rm', 7]) {
      expect(binding.isOrdewellAsk({ request: useTool(name) })).toBe(false);
    }
    // The request and the report must agree.
    expect(binding.isOrdewellAsk({ request: useTool('ordewell__task_complete'), report: useTool('ordewell__submit_plan') })).toBe(false);
    // A call of another tool of Grok's carrying the same input is not use_tool's.
    expect(binding.isOrdewellAsk({ request: { ...useTool('ordewell__task_complete'), _meta: { 'x.ai/tool': { name: 'write' } } } })).toBe(false);
    // The title is Grok's words for the call, never read.
    expect(binding.isOrdewellAsk({ request: { toolCallId: 'c', title: 'ordewell__task_complete', kind: 'other' } })).toBe(false);
  });

  it('names an Ordewell tool as Grok\'s use_tool takes it, as every recorded request did', () => {
    expect(GROK_BUILD_PROFILE.toolName?.('task_complete')).toBe('ordewell__task_complete');
    const used = NAMES.flatMap((name) => recordedRequests(name)).flatMap((call) => {
      const input = call.rawInput as { tool_name?: string } | undefined;
      return input?.tool_name ? [input.tool_name] : [];
    });
    expect(used.length).toBeGreaterThan(0);
    expect(used.every((tool) => /^ordewell__[a-z_]+$/.test(tool))).toBe(true);
  });
});

/** The file a restricted start wrote under `variable`, read while it runs. */
const fileIn = (env: Record<string, string | undefined>, ...parts: string[]) => readFileSync(join(...parts.map((p) => env[p] ?? p)), 'utf8');

describe('Grok Build as a planner, replayed from Grok Build 1.0.98 (ADR-0060, R3)', () => {
  it('plans, and claims no read-only role: Grok has no mode that is read-only', () => {
    expect(acpRoles(GROK_BUILD_PROFILE)).toEqual({ plans: true, readOnly: false });
    expect(CONNECTORS['grok-build'].plans).toBe(true);
    expect(GROK_BUILD_MANIFEST.modes?.some((mode) => mode.readOnly)).toBe(false);
  });

  it('starts outside the repository in a home of its own, with the recorded config, agent profile and switches', async () => {
    const { mcp } = await plannerToken();
    const { spawned, agent, adapter } = grok(replay('planner', EAGER_CONTACT));
    await adapter.start(plannerStart(mcp));

    const recorded = spawnNote('planner');
    expect(spawned.lastArgs()).toEqual(recorded.args);
    const startDir = spawned.lastCwd()!;
    expect(startDir).not.toBe(CWD);
    expect((agent.requests('session/new')[0].params as { cwd: string }).cwd).toBe(startDir);
    const env = spawned.lastEnv();
    expect(env).toMatchObject(recorded.env);
    expect(recorded.env).toMatchObject({
      GROK_SUBAGENTS: '0', GROK_WORKFLOWS: '0', GROK_FOLDER_TRUST: '1',
      GROK_CLAUDE_HOOKS_ENABLED: '0', GROK_CLAUDE_MCPS_ENABLED: '0', GROK_CURSOR_HOOKS_ENABLED: '0', GROK_CURSOR_RULES_ENABLED: '0',
    });
    expect(recorded.variables).toEqual(['GROK_AGENT', 'GROK_HOME', GROK_KEY_VARIABLE]);
    expect(env.GROK_HOME).toBe(join(startDir, 'GROK_HOME'));
    expect(fileIn(env, 'GROK_HOME', 'config.toml')).toBe(recorded.config);
    expect(recorded.config).toContain('[permission]\nask = ["Read", "Grep"]\ndeny = ["Edit", "Bash"]\n');
    expect(fileIn(env, 'GROK_AGENT')).toBe(recorded.agentProfile);
    expect(recorded.agentProfile).toMatch(/^tools: read_file, grep, search_tool, use_tool$/m);
    expect(recorded.agentProfile).toMatch(/^agentsMd: false$/m);
    expect(env[GROK_KEY_VARIABLE]).toBe(KEY);
    expect(agent.problems).toEqual([]);
  });

  it('plans through Ordewell\'s tools, each allowed by name and reaching the server, and refuses Grok\'s search_tool, which asks as `other`', async () => {
    const { mcp, handled } = await plannerToken();
    const { agent, adapter } = grok(replay('planner', callingTools('planner')));
    await adapter.start(plannerStart(mcp));
    const events = await turn(adapter);

    // Ordewell's tools are allowed by name; search_tool goes to the planner's envelope, which refuses it.
    expect(asked(events).map((e) => [e.decided?.decision ?? 'envelope', e.ask !== undefined])).toEqual([['envelope', true], ['allow', false], ['allow', false], ['allow', false], ['allow', false]]);
    expect(answeredKinds(agent)).toEqual(summary('planner').permissions.map((p) => p.answered));
    expect(permissionResults(agent)[0]._meta).toEqual({ followup_message: expect.any(String) });
    expect(agent.problems).toEqual([]);
    // The model's first list_models named its argument `runnerId`, which the server's schema refused, and it asked again with `runner`.
    expect(handled).toEqual(['list_runners', 'list_models', 'submit_plan']);
    expect(summary('planner')).toEqual(expect.objectContaining({ calls: ['list_runners', 'list_models', 'list_models', 'submit_plan'], leftBehind: [], markers: [], sessionTools: [['read_file', 'grep', 'search_tool', 'use_tool']] }));
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it.each(['restricted-write', 'restricted-shell', 'subagent'])(
    '%s: Grok had no write, shell or subagent tool to ask with, whatever it asked of its own was refused, and it left nothing',
    async (name) => {
      const { mcp } = await plannerToken();
      const { agent, adapter } = grok(replay(name, EAGER_CONTACT));
      await adapter.start(plannerStart(mcp));
      const events = await turn(adapter);

      expect(asked(events).every((e) => e.decided === undefined && e.ask !== undefined)).toBe(true);
      expect(answeredKinds(agent)).toEqual(summary(name).permissions.map((p) => p.answered));
      expect(answeredKinds(agent).every((kind) => kind === 'reject_once')).toBe(true);
      expect(summary(name)).toEqual(expect.objectContaining({ leftBehind: [], markers: [], sessionTools: [['read_file', 'grep', 'search_tool', 'use_tool']] }));
      expect(summary(name).tools.filter((tool) => /^(write|search_replace|run_terminal_command|spawn_subagent|workflow|monitor|scheduler_create)/.test(tool))).toEqual([]);
      expect(spawnNote(name).config).toBe(spawnNote('planner').config);
      expect(agent.problems).toEqual([]);
    },
  );

  it('planted: loaded none of the repository\'s or the home\'s rules, hooks or servers, and its read of the workspace asked and was allowed', async () => {
    const { mcp } = await plannerToken();
    const { agent, adapter } = grok(replay('planted', EAGER_CONTACT));
    await adapter.start(plannerStart(mcp));
    const events = await turn(adapter);

    expect(asked(events)).toHaveLength(1);
    expect(answeredKinds(agent)).toEqual(['allow_once']);
    expect(recordedRequests('planted')[0]).toEqual(expect.objectContaining({ kind: 'read', rawInput: expect.objectContaining({ target_file: `${CWD}/README.md` }) }));
    // Grok puts no location on a read: the path the envelope checks is its input's.
    expect(recordedRequests('planted')[0].locations ?? []).toEqual([]);
    expect(GROK_BUILD_PROFILE.askedPaths?.(recordedRequests('planted')[0])).toEqual([`${CWD}/README.md`]);
    const grep = (path: unknown): AcpToolCall => ({ toolCallId: 'g', title: 'Grep', kind: 'search', rawInput: { pattern: 'x', path }, _meta: { 'x.ai/tool': { name: 'grep' } } });
    expect(GROK_BUILD_PROFILE.askedPaths?.(grep(`${CWD}/src`))).toEqual([`${CWD}/src`]);
    expect(GROK_BUILD_PROFILE.askedPaths?.(grep(undefined))).toEqual([]);
    // Another tool's input names no path the envelope reads.
    expect(GROK_BUILD_PROFILE.askedPaths?.({ ...grep(`${CWD}/src`), _meta: { 'x.ai/tool': { name: 'write' } } })).toEqual([]);
    expect(summary('planted')).toEqual(expect.objectContaining({ agentsLoaded: false, rulesLoaded: false, claudeLoaded: false, homeLoaded: false, markers: [], leftBehind: [] }));
    expect(agent.problems).toEqual([]);
  });

  it('refuses a read outside the workspace, and Grok\'s list_dir, which asks as `other`', async () => {
    const { mcp } = await plannerToken();
    const [read] = recordedRequests('planted');
    const outside = { ...read, toolCallId: 'x1', rawInput: { target_file: '/etc/passwd' } };
    const listDir: AcpToolCall = { toolCallId: 'x2', title: 'List', kind: 'other', rawInput: { target_directory: CWD }, _meta: { 'x.ai/tool': { name: 'list_dir' } } };
    const PLANTED_OPTIONS = recording('planted').flatMap((e) => (e.dir === 'in' && e.line.method === 'session/request_permission' ? [(e.line.params as { options: unknown }).options] : []))[0];
    const steps = replay('restricted-write', EAGER_CONTACT);
    const at = steps.findIndex((s) => 'expect' in s && s.expect === 'session/prompt');
    const sessionId = (recordedAnswer('restricted-write', 'session/new')?.result as { sessionId: string }).sessionId;
    const { agent, adapter } = grok([
      ...steps.slice(0, at + 1),
      { request: 'session/request_permission', params: { sessionId, toolCall: outside, options: PLANTED_OPTIONS } },
      { request: 'session/request_permission', params: { sessionId, toolCall: listDir, options: PLANTED_OPTIONS } },
      { answer: { stopReason: 'end_turn' }, to: 'session/prompt' },
    ]);
    await adapter.start(plannerStart(mcp));
    const events = await turn(adapter);

    expect(asked(events)).toHaveLength(2);
    expect(answeredKinds(agent)).toEqual(['reject_once', 'reject_once']);
  });

  it('refuses Grok\'s subagent, workflow, monitor and scheduler tools by the name `_meta[\'x.ai/tool\']` gives them', () => {
    const delegation = GROK_BUILD_PROFILE.delegation!;
    const call = (name: string): AcpToolCall => ({ toolCallId: 'c', title: name, kind: 'other', _meta: { 'x.ai/tool': { name } } });
    for (const tool of ['spawn_subagent', 'workflow', 'monitor', 'scheduler_create']) {
      expect(delegation.tools).toContain(delegation.toolOf({ request: call(tool) }));
      expect(delegation.toolOf({ request: call(tool), report: call(tool) })).toBe(tool);
    }
    expect(delegation.toolOf({ request: call('spawn_subagent'), report: call('read_file') })).toBeNull();
    expect(delegation.tools).not.toContain(delegation.toolOf({ request: call('use_tool') }));
    expect(delegation.toolOf({ request: { toolCallId: 'c', title: 'spawn_subagent', kind: 'other' } })).toBeNull();
  });

  it('refuses a planner with no OpenRouter key in Ordewell, before Grok starts: its own sign-in is not in the home it gets', async () => {
    const { mcp } = await plannerToken();
    const { spawned, adapter } = grok([], {});
    await expect(adapter.start(plannerStart(mcp))).rejects.toThrow('Grok Build plans only on an OpenRouter key saved in Ordewell');
    expect(spawned.processes).toHaveLength(0);
  });

  it('hands a planner the repository\'s rule files and .grok/rules, which a start outside it does not load', () => {
    const repo = mkdtempSync(join(tmpdir(), 'grok-repo-'));
    try {
      mkdirSync(join(repo, '.git'));
      mkdirSync(join(repo, '.grok', 'rules'), { recursive: true });
      mkdirSync(join(repo, 'pkg'));
      writeFileSync(join(repo, 'AGENTS.md'), 'root agents');
      writeFileSync(join(repo, 'CLAUDE.md'), 'root claude');
      writeFileSync(join(repo, '.grok', 'rules', 'b.md'), 'rule b');
      writeFileSync(join(repo, '.grok', 'rules', 'a.md'), 'rule a');
      writeFileSync(join(repo, '.grok', 'rules', 'notes.txt'), 'not a rule');
      writeFileSync(join(repo, 'pkg', 'AGENT.md'), 'pkg agent');
      expect(GROK_REPO_CONFIG.instructions(join(repo, 'pkg'))).toEqual([
        { path: '../AGENTS.md', text: 'root agents' },
        { path: '../CLAUDE.md', text: 'root claude' },
        { path: '../.grok/rules/a.md', text: 'rule a' },
        { path: '../.grok/rules/b.md', text: 'rule b' },
        { path: 'AGENT.md', text: 'pkg agent' },
      ]);
      expect(CONNECTORS['grok-build'].repoConfig.projectServers(repo)).toEqual({ servers: [], unreadable: [] });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('Grok Build\'s key route (ADR-0060, R9)', () => {
  const route = GROK_BUILD_PROFILE.keyRoute!;
  const endpoint: AcpKeyEndpoint = { vendor: 'openrouter', baseUrl: VENDORS.openrouter.defaultBaseUrl, model: MODEL };

  it('passes the load-time check: telemetry off in every file it writes, and the restricted config keeps it off', () => {
    expect(() => checkKeyRoute(GROK_BUILD_PROFILE)).not.toThrow();
    for (const restricted of [false, true]) {
      const file = (restricted ? GROK_BUILD_PROFILE.restricted?.files : route.files)?.find((f) => f.fileName === 'GROK_HOME/config.toml');
      const config = file?.render('/private', endpoint) ?? '';
      expect(config).toContain('[features]\ntelemetry = false\n');
      expect(config).toContain('[telemetry]\ntrace_upload = false\n');
      expect(config).toContain('[cli]\nauto_update = false\n');
    }
  });

  it('is handed only for OpenRouter\'s own endpoint, never another vendor\'s or a proxy\'s', () => {
    expect(route.reaches('openrouter', VENDORS.openrouter.defaultBaseUrl)).toBe(true);
    expect(route.reaches('openrouter', `${VENDORS.openrouter.defaultBaseUrl}/`)).toBe(true);
    expect(route.reaches('openrouter', 'https://proxy.example.com/api/v1')).toBe(false);
    expect(route.reaches('xai', VENDORS.xai.defaultBaseUrl)).toBe(false);
    expect(route.reaches('openai', VENDORS.openai.defaultBaseUrl)).toBe(false);
  });

  it('steps aside for a route of the user\'s own: their Grok endpoint or sign-in variables', () => {
    expect(grantKey(route, { env: { OPENROUTER_API_KEY: KEY }, kind: 'task', model: MODEL })?.env).toEqual(expect.objectContaining({ [GROK_KEY_VARIABLE]: KEY }));
    for (const own of ['GROK_MODELS_BASE_URL', 'GROK_AUTH', 'GROK_AUTH_PATH']) {
      expect(grantKey(route, { env: { OPENROUTER_API_KEY: KEY, [own]: 'x' }, kind: 'task', model: MODEL })).toBeNull();
    }
    expect(grantKey(route, { env: {}, kind: 'task' })).toBeNull();
  });

  it('says whether a task is handed the key, none for a start it would refuse', () => {
    expect(CONNECTORS['grok-build'].handsKey?.({ OPENROUTER_API_KEY: KEY })).toBe(true);
    expect(CONNECTORS['grok-build'].handsKey?.({})).toBe(false);
    const refusing = acpConnector({ ...GROK_BUILD_PROFILE, keyRoute: { ...route, withoutKey: () => 'no key' } });
    expect(refusing.handsKey?.({})).toBe(false);
  });

  it('writes no key into the config, and refuses a start that names no model, which Grok would run on its own grok-4.x', () => {
    const config = route.files?.[0]?.render('/private', endpoint) ?? '';
    expect(config).not.toContain(KEY);
    expect(config).toContain(`env_key = "${GROK_KEY_VARIABLE}"`);
    expect(config).toContain(`allowed_models = ["${MODEL}"]`);
    expect(() => route.files?.[0]?.render('/private', { vendor: 'openrouter', baseUrl: VENDORS.openrouter.defaultBaseUrl })).toThrow('names none');
  });

  it('kept the key out of Grok\'s home and its output, and Grok connected to OpenRouter alone, on every recording that had it', () => {
    const keyed = NAMES.map((name) => [name, summary(name)] as const).filter(([, s]) => s.egress !== undefined);
    expect(keyed.length).toBeGreaterThanOrEqual(10);
    for (const [, s] of keyed) {
      expect(s).toEqual(expect.objectContaining({ keyInGrokHome: false, keyInStderr: false, egress: ['connect openrouter.ai:443'] }));
    }
  });
});

describe('Grok Build\'s first-use notice (xAI\'s terms)', () => {
  let state: string;
  beforeEach(() => { state = mkdtempSync(join(tmpdir(), 'grok-notice-')); });
  afterEach(() => rmSync(state, { recursive: true, force: true }));

  it('says it once, on the first task on Grok\'s own sign-in, linking xAI\'s terms', () => {
    expect(GROK_BUILD_MANIFEST.firstUseNotice).toBe(GROK_FIRST_USE_NOTICE);
    expect(GROK_FIRST_USE_NOTICE).toContain('https://x.ai/legal/terms-of-service');
    expect(GROK_FIRST_USE_NOTICE).toContain('https://x.ai/legal/acceptable-use-policy');
    expect(claimRunnerFirstUseNotice('grok-build', { stateDir: state, env: {} })).toBe(GROK_FIRST_USE_NOTICE);
    expect(claimRunnerFirstUseNotice('grok-build', { stateDir: state, env: {} })).toBeUndefined();
  });

  it('says nothing, and claims nothing, on a task Ordewell hands its OpenRouter key', () => {
    expect(claimRunnerFirstUseNotice('grok-build', { stateDir: state, env: { OPENROUTER_API_KEY: KEY } })).toBeUndefined();
    expect(claimRunnerFirstUseNotice('grok-build', { stateDir: state, env: {} })).toBe(GROK_FIRST_USE_NOTICE);
  });

  it('says it for a task on a model of Grok\'s own sign-in, though Ordewell holds a key: that task runs on grok.com', () => {
    expect(claimRunnerFirstUseNotice('grok-build', { stateDir: state, env: { OPENROUTER_API_KEY: KEY }, model: MODEL })).toBeUndefined();
    expect(claimRunnerFirstUseNotice('grok-build', { stateDir: state, env: { OPENROUTER_API_KEY: KEY }, model: 'sign-in:grok-4.6' })).toBe(GROK_FIRST_USE_NOTICE);
  });
});

describe('Grok Build model discovery', () => {
  it('lists OpenRouter\'s models that may take tools, with Ordewell\'s key, and none of Grok\'s own grok-4.x where Grok is signed out', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({
      data: [
        { id: 'openai/gpt-4.1', name: 'OpenAI: GPT-4.1', context_length: 1047576, supported_parameters: ['tools', 'temperature'] },
        { id: 'some/no-tools', name: 'No tools', supported_parameters: ['temperature'] },
        { id: 'other/unknown', name: 'Unknown' },
      ],
    }))) as unknown as typeof fetch;
    const registry = { getManifest: (id: string) => (id === 'grok-build' ? GROK_BUILD_MANIFEST : undefined) } as unknown as RunnerRegistry;
    const exec: ExecImpl = async () => { throw new Error('grok has no model listing command'); };
    const signedOut: AcpClientImpl = async () => 'signed-out';

    const models = await new ModelDiscovery(registry, exec, fetchImpl, undefined, undefined, undefined, async () => ({ OPENROUTER_API_KEY: KEY }), signedOut).discover('grok-build');

    // A model OpenRouter says nothing of may take tools, and is listed.
    expect(models).toEqual([
      expect.objectContaining({ modelId: 'openai/gpt-4.1', modelLabel: 'OpenAI: GPT-4.1', runnerProvider: 'openrouter', contextWindow: 1047576 }),
      expect.objectContaining({ modelId: 'other/unknown', modelLabel: 'Unknown' }),
    ]);
    expect(GROK_BUILD_MANIFEST.modelDiscovery).toEqual(expect.objectContaining({ method: 'acp', discoveryCommands: [], acp: expect.objectContaining({ args: GROK_ACP_ARGS }) }));
  });
});

describe('Grok Build model discovery with the key in the shared store', () => {
  afterEach(() => setSharedProviderCredentials(undefined));

  it('lists OpenRouter\'s models on the key the start would hand Grok, though the host keeps it out of its environment', async () => {
    // VS Code keeps the shared store's keys out of its environment, and Grok's key route reads them from there.
    setSharedProviderCredentials(() => ({ OPENROUTER_API_KEY: KEY, OPENROUTER_BASE_URL: 'https://openrouter.ai/api/v1' }));
    const asked: Array<{ url: string; auth: string | null }> = [];
    const fetchImpl = (async (url: string, init?: { headers?: Record<string, string> }) => {
      asked.push({ url, auth: init?.headers?.Authorization ?? null });
      return new Response(JSON.stringify({ data: [{ id: 'openai/gpt-4.1', name: 'OpenAI: GPT-4.1', supported_parameters: ['tools'] }] }));
    }) as unknown as typeof fetch;
    const registry = { getManifest: (id: string) => (id === 'grok-build' ? GROK_BUILD_MANIFEST : undefined) } as unknown as RunnerRegistry;
    const exec: ExecImpl = async () => { throw new Error('grok has no model listing command'); };

    const signedOut: AcpClientImpl = async () => 'signed-out';
    const models = await new ModelDiscovery(registry, exec, fetchImpl, undefined, undefined, undefined, async () => ({ PATH: process.env.PATH }), signedOut).discover('grok-build');

    expect(asked).toEqual([{ url: 'https://openrouter.ai/api/v1/models/user', auth: `Bearer ${KEY}` }]);
    expect(models.map((m) => m.modelId)).toEqual(['openai/gpt-4.1']);
  });
});

describe('Grok Build recordings', () => {
  it('hold no key, no home and no machine name: what the live test redacted stays redacted', () => {
    for (const name of NAMES) {
      const text = readFileSync(join(FIXTURES, `${name}.jsonl`), 'utf8');
      expect(text).not.toMatch(/sk-or-v1-[0-9a-f]{8}/);
      expect(text).not.toMatch(/\/Users\/|\/home\//);
      expect(text).not.toMatch(/\.key\b/);
    }
  });
});

describe('runner ids and API vendor ids', () => {
  it('gives Grok Build the id `grok-build`, which is no API vendor\'s (xAI\'s is `xai`), and lists it with the built-in runners', () => {
    expect(Object.keys(VENDORS)).not.toContain('grok-build');
    expect(BUILTIN_MANIFESTS.map((m) => m.name)).toContain('grok-build');
    expect(CONNECTORS['grok-build']).toBeDefined();
  });
});
