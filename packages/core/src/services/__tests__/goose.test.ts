import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONNECTORS } from '../harness/connectors';
import { acpOrdewellBinding } from '../harness/acpOrdewell';
import { acpRoles } from '../harness/acpRoles';
import { modelsFromSession } from '../harness/acpModels';
import { newSessionResponseSchema, parseAcp, type AcpToolCall } from '../harness/acpSchema';
import { GOOSE_PROFILE } from '../harness/gooseProfile';
import type { AgentEvent, AgentProcessDeps, TaskModeAgentAdapter, TaskStartOptions } from '../harness/AgentAdapter';
import { GOOSE_MANIFEST } from '../../plugins/builtin/goose.manifest';
import { BUILTIN_MANIFESTS } from '../../plugins/builtin';
import { resolveTaskRunnerFlags } from '../../plugins/resolveArgs';
import { OrdewellMcpServer, mcpClientConfig, type McpClientConfig } from '../mcp';
import { signedOutFromFailure } from '../runnerAuth';
import { VENDORS } from '../apiProviders';
import { fakeAcpSpawn, type FakeAcpAgent, type FakeAcpStep } from './fakeAcpAgent';

/**
 * The goose connector against goose 1.57.0 as it was recorded over ACP
 * (`fixtures/acp/goose/`, OpenRouter `openai/gpt-4.1-mini`): each recording is
 * replayed as the agent's side of the conversation, with Ordewell's side live.
 * `gooseLive.smoke.test.ts` made the task recordings through Ordewell's own
 * adapter; `discovery`, `signed-out`, `signed-out-key` and
 * `restricted-attempt` are goose's side of a bare ACP client's.
 */

const FIXTURES = join(__dirname, 'fixtures/acp/goose');

/** Where each test's start puts the task, which the recordings name `{{CWD}}`. */
const CWD = '/repo';

type Line = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } };
type Recorded =
  | { dir: 'in' | 'out'; ms: number; line: Line }
  | { dir: 'note'; ms: number; event: string; args?: string[]; calls?: string[]; leftBehind?: string[]; files?: string[]; attached?: string; reports?: Array<{ status: string; summary?: string }>; permissions?: RecordedPermission[] };

/** A permission request as the recording's summary lists it, with the tool the turn's report named and the option it was answered with. */
interface RecordedPermission { title: string; kind: string; toolName: string | null; answered: string }

function recording(name: string): Recorded[] {
  return readFileSync(join(FIXTURES, `${name}.jsonl`), 'utf8').replaceAll('{{CWD}}', CWD).trim().split('\n').map((line) => JSON.parse(line) as Recorded);
}

function note(name: string, event: string): Extract<Recorded, { dir: 'note' }> | undefined {
  const found = recording(name).find((entry) => entry.dir === 'note' && entry.event === event);
  return found?.dir === 'note' ? found : undefined;
}

const recordedArgs = (name: string): string[] => note(name, 'spawn')?.args ?? [];

/** What Ordewell was recorded sending for `method`, in order. */
const recordedOut = (name: string, method: string): unknown[] =>
  recording(name).flatMap((entry) => (entry.dir === 'out' && entry.line.method === method ? [entry.line.params] : []));

/** What goose answered the request Ordewell sent for `method`. */
function recordedAnswer(name: string, method: string): Line | undefined {
  const wire = recording(name).flatMap((entry) => (entry.dir === 'note' ? [] : [entry]));
  const sent = wire.find((entry) => entry.dir === 'out' && entry.line.method === method);
  return wire.find((entry) => entry.dir === 'in' && entry.line.method === undefined && entry.line.id === sent?.line.id)?.line;
}

/** The model the recordings ran on, as Ordewell set it. */
const MODEL = (recordedOut('ordewell-tool', 'session/set_config_option') as Array<{ configId: string; value: string }>).find((s) => s.configId === 'model')?.value ?? '';

/**
 * The agent's side of a recording as a script: what Ordewell sent becomes what
 * the agent waits for, and what goose sent is sent again, each answer to the
 * request it answered. A request of goose's waits for its answer unless the
 * recording shows Ordewell saying something else first, as a cancel does.
 * `after` adds steps the wire cannot show, keyed by the method they follow:
 * goose's MCP traffic goes to the server, not over stdio. The adapter's
 * closing `session/close` is left out: it is sent at dispose, after a test.
 */
function replay(name: string, after: Partial<Record<string, FakeAcpStep[]>> = {}): FakeAcpStep[] {
  const steps: FakeAcpStep[] = [];
  const sent = new Map<number | string, string>();
  const wire = recording(name).flatMap((entry) => (entry.dir === 'note' || entry.line.method === 'session/close' ? [] : [entry]));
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

/** goose contacts the server while it opens the session, before it answers `session/new` or `session/load`. */
const EAGER_CONTACT: Partial<Record<string, FakeAcpStep[]>> = {
  'session/new': [{ run: async (agent) => { await agent.listMcpTools(); } }],
  'session/load': [{ run: async (agent) => { await agent.listMcpTools(); } }],
};

const adapters: TaskModeAgentAdapter[] = [];
const servers: OrdewellMcpServer[] = [];
afterEach(async () => {
  for (const adapter of adapters.splice(0)) adapter.dispose();
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
});

async function taskToken(): Promise<{ mcp: McpClientConfig; completed: ReturnType<typeof vi.fn> }> {
  const server = new OrdewellMcpServer();
  servers.push(server);
  const completed = vi.fn(async () => ({ text: 'Recorded.' }));
  const credential = await server.issueTaskToken({ sessionId: 's1', taskId: 't1', attempt: 1 }, { taskComplete: completed } as never);
  return { mcp: mcpClientConfig(credential), completed };
}

function goose(steps: FakeAcpStep[]) {
  const spawned = fakeAcpSpawn(steps);
  const deps: AgentProcessDeps = {
    spawn: spawned.spawn,
    fetch: (async () => { throw new Error('no HTTP for goose'); }) as unknown as typeof fetch,
    resolvePath: async () => '/usr/bin',
    platform: 'linux',
    isDirectory: () => true,
    exists: () => true,
    workspaceEnv: async () => ({}),
  };
  const adapter = CONNECTORS.goose.create(deps);
  adapters.push(adapter);
  return { spawned, agent: spawned.agent, adapter };
}

function taskStart(mcp: McpClientConfig, mode = 'approve', more: Partial<TaskStartOptions> = {}): TaskStartOptions {
  return { kind: 'task', cwd: CWD, mode, model: MODEL, flags: resolveTaskRunnerFlags(GOOSE_MANIFEST, { mode, model: MODEL }), mcp, ...more };
}

/** One turn, with every request held for a person answered as `answer` would. */
async function turn(adapter: TaskModeAgentAdapter, answer?: 'allow' | 'deny'): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  await adapter.send('go', (event) => {
    events.push(event);
    if (event.type === 'permission_request' && !event.decided && answer) {
      queueMicrotask(() => { void adapter.answerPermission?.(event.id, { decision: answer }); });
    }
  });
  return events;
}

const permissionAnswers = (agent: FakeAcpAgent) =>
  agent.answers.filter((a) => a.method === 'session/request_permission').map((a) => (a.result as { outcome: unknown }).outcome);

const asked = (events: AgentEvent[]) => events.flatMap((e) => (e.type === 'permission_request' ? [e] : []));

/** The task_complete goose was recorded calling, as its permission request carried it. */
function recordedCompletion(name: string): Record<string, unknown> {
  for (const entry of recording(name)) {
    if (entry.dir !== 'in' || entry.line.method !== 'session/request_permission') continue;
    const call = (entry.line.params as { toolCall: { title?: string; rawInput?: Record<string, unknown> } }).toolCall;
    if (call.title === 'ordewell: task complete') return call.rawInput ?? {};
  }
  throw new Error(`${name} has no call of task_complete`);
}

/** goose reports a completed task_complete the server answered; the server is not replayed, so the call is made at the request. */
const completing = (name: string): Partial<Record<string, FakeAcpStep[]>> => ({
  ...EAGER_CONTACT,
  'session/request_permission': [{ callMcp: { tool: 'task_complete', args: recordedCompletion(name) } }],
});

describe('goose, replayed from goose 1.57.0', () => {
  it('launches `goose acp` with nothing else on its command line, as it was recorded', async () => {
    const { mcp } = await taskToken();
    const { spawned, agent, adapter } = goose(replay('ordewell-tool', EAGER_CONTACT));
    await adapter.start(taskStart(mcp));

    expect(spawned.lastCommand()).toBe('goose');
    expect(spawned.lastArgs()).toEqual(recordedArgs('ordewell-tool'));
    expect(spawned.lastArgs()).toEqual(['acp']);
    expect(agent.problems).toEqual([]);
  });

  it('hands goose the server in session/new, as goose advertises HTTP MCP and the recording shows it attaching', async () => {
    const { mcp } = await taskToken();
    const { agent, adapter } = goose(replay('ordewell-tool', EAGER_CONTACT));
    await adapter.start(taskStart(mcp));

    const initialized = recordedAnswer('ordewell-tool', 'initialize')?.result as { agentInfo: { version: string }; agentCapabilities: { mcpCapabilities: { http: boolean } } };
    expect(initialized.agentInfo.version).toBe('1.57.0');
    expect(initialized.agentCapabilities.mcpCapabilities.http).toBe(true);
    const [recorded] = recordedOut('ordewell-tool', 'session/new') as Array<{ mcpServers: Array<{ type: string; name: string }> }>;
    const [sent] = agent.requests('session/new').map((r) => r.params as { cwd: string; mcpServers: Array<{ type: string; name: string }> });
    expect(sent.cwd).toBe(CWD);
    expect(sent.mcpServers.map(({ type, name }) => ({ type, name }))).toEqual(recorded.mcpServers.map(({ type, name }) => ({ type, name })));
    expect(await adapter.mcpAttached?.()).toBe('connected');
    expect(note('ordewell-tool', 'summary')?.attached).toBe('connected');
  });

  it('sets the plan\'s mode and then its model as config options, as the recording shows Ordewell doing', async () => {
    const { mcp } = await taskToken();
    const { agent, adapter } = goose(replay('ordewell-tool', EAGER_CONTACT));
    await adapter.start(taskStart(mcp));

    const recorded = recordedOut('ordewell-tool', 'session/set_config_option');
    expect(recorded).toEqual([
      expect.objectContaining({ configId: 'mode', value: 'approve' }),
      expect.objectContaining({ configId: 'model', value: 'openai/gpt-4.1-mini' }),
    ]);
    expect(agent.requests('session/set_config_option').map((r) => r.params)).toEqual(recorded.map((params) => expect.objectContaining({ configId: (params as { configId: string }).configId, value: (params as { value: string }).value })));
    expect(agent.requests('session/set_mode')).toEqual([]);
    expect(agent.problems).toEqual([]);
  });

  it('carries the contract in the first prompt, where goose has no other channel for it', async () => {
    const { mcp } = await taskToken();
    const { agent, adapter } = goose(replay('ordewell-tool', completing('ordewell-tool')));
    await adapter.start(taskStart(mcp));
    void turn(adapter);
    await vi.waitFor(() => expect(agent.requests('session/prompt')).toHaveLength(1));

    expect(JSON.stringify(agent.requests('session/prompt')[0].params)).toContain('task_complete');
  });

  it('allows goose\'s request to call task_complete at once, by the extension its report names, and the call reaches the server', async () => {
    const { mcp, completed } = await taskToken();
    const { agent, adapter } = goose(replay('ordewell-tool', completing('ordewell-tool')));
    await adapter.start(taskStart(mcp));
    const events = await turn(adapter);

    expect(asked(events).map((e) => e.decided)).toEqual([{ decision: 'allow' }]);
    expect(permissionAnswers(agent)).toEqual([{ outcome: 'selected', optionId: 'allow_once' }]);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining(note('ordewell-tool', 'summary')?.reports?.[0]), expect.anything());
    expect(note('ordewell-tool', 'summary')?.permissions).toEqual([{ title: 'ordewell: task complete', kind: 'other', toolName: 'ordewell__task_complete', answered: 'allow_once' }]);
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it.each([
    ['edit', 'write · hello.txt', ['hello.txt']],
    ['execute', 'shell · touch made.txt && echo hi once', ['made.txt']],
  ])('holds goose\'s %s for a person, passes the answer back, and allows its task_complete itself', async (name, title, left) => {
    const { mcp, completed } = await taskToken();
    const { agent, adapter } = goose(replay(name, completing(name)));
    await adapter.start(taskStart(mcp));
    const events = await turn(adapter, 'allow');

    const requests = asked(events);
    expect(requests.map((e) => [e.name, e.decided])).toEqual([[title, undefined], ['ordewell: task complete', { decision: 'allow' }]]);
    expect(permissionAnswers(agent)).toEqual([{ outcome: 'selected', optionId: 'allow_once' }, { outcome: 'selected', optionId: 'allow_once' }]);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ status: 'done' }), expect.anything());
    expect(note(name, 'summary')?.leftBehind).toEqual(left);
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('answers a person\'s refusal of goose\'s write with its reject option, and the refused write was recorded leaving nothing', async () => {
    const { mcp, completed } = await taskToken();
    const { agent, adapter } = goose(replay('deny', completing('deny')));
    await adapter.start(taskStart(mcp));
    await turn(adapter, 'deny');

    expect(permissionAnswers(agent)).toEqual([{ outcome: 'selected', optionId: 'reject_once' }, { outcome: 'selected', optionId: 'allow_once' }]);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ status: 'blocked' }), expect.anything());
    expect(note('deny', 'summary')?.leftBehind).toEqual([]);
  });

  it('interrupts a turn goose is waiting on a person in: the held command is answered cancelled', async () => {
    const { mcp } = await taskToken();
    const steps = replay('cancel', EAGER_CONTACT);
    // The recording goes on to a second turn, which this test does not take.
    const { agent, adapter } = goose(steps.slice(0, steps.findIndex((s, i) => i > 0 && 'expect' in s && s.expect === 'session/prompt' && steps.slice(0, i).some((p) => 'expect' in p && p.expect === 'session/cancel'))));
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
    expect(permissionAnswers(agent)).toEqual([{ outcome: 'cancelled' }]);
    expect(note('cancel', 'summary')?.leftBehind).toEqual([]);
    expect(agent.problems).toEqual([]);
  });

  it('sets goose\'s auto mode under the plan\'s autonomous mode, where it asks about nothing', async () => {
    const { mcp } = await taskToken();
    const { agent, adapter } = goose(replay('allow-all', EAGER_CONTACT));
    await adapter.start(taskStart(mcp, 'auto'));
    const events = await turn(adapter);

    expect((agent.requests('session/set_config_option')[0].params as { value: string }).value).toBe('auto');
    expect(asked(events)).toEqual([]);
    expect(events.filter((e) => e.type === 'tool_call').length).toBeGreaterThan(0);
    expect(note('allow-all', 'summary')?.leftBehind).toEqual(['hello.txt', 'made.txt']);
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('resumes a session with session/load, handing it the server again, and shows none of the history goose replays', async () => {
    const { mcp, completed } = await taskToken();
    const [loaded] = recordedOut('load', 'session/load') as Array<{ sessionId: string }>;
    const opened = recordedAnswer('load-first', 'session/new')?.result as { sessionId: string };
    expect(loaded.sessionId).toBe(opened.sessionId);
    const { agent, adapter } = goose(replay('load', completing('load')));
    await adapter.start(taskStart(mcp, 'approve', { resumeSessionId: loaded.sessionId }));
    const events = await turn(adapter);

    const [sent] = agent.requests('session/load').map((r) => r.params as { sessionId: string; mcpServers: Array<{ name: string }> });
    expect(sent.sessionId).toBe(loaded.sessionId);
    expect(sent.mcpServers.map((s) => s.name)).toEqual(['ordewell']);
    expect(agent.requests('session/new')).toEqual([]);
    expect(JSON.stringify(events)).not.toContain('noted');
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ status: 'done', summary: 'PINEAPPLE' }), expect.anything());
    expect(note('load', 'summary')?.attached).toBe('connected');
    await agent.finished;
  });

  it('takes a call for Ordewell\'s only when goose\'s report puts it on the extension `ordewell` under that prefix', () => {
    const binding = acpOrdewellBinding(GOOSE_PROFILE);
    const request: AcpToolCall = { toolCallId: 'c', title: 'ordewell: task complete', kind: 'other' };
    const report = (toolName: unknown, extensionName: unknown): AcpToolCall => ({ toolCallId: 'c', title: 'ordewell: task complete', _meta: { goose: { toolCall: { toolName, extensionName } } } });
    expect(binding.isOrdewellAsk({ request, report: report('ordewell__task_complete', 'ordewell') })).toBe(true);
    // A native tool is on goose's own extension; another server's tool on its
    // own; a lookalike extension shares only the start of the name; a tool
    // Ordewell does not have is not one of its calls.
    expect(binding.isOrdewellAsk({ request, report: report('write', 'developer') })).toBe(false);
    expect(binding.isOrdewellAsk({ request, report: report('ordewell__task_complete', 'developer') })).toBe(false);
    expect(binding.isOrdewellAsk({ request, report: report('ordewell2__task_complete', 'ordewell2') })).toBe(false);
    expect(binding.isOrdewellAsk({ request, report: report('task_complete', 'ordewell') })).toBe(false);
    expect(binding.isOrdewellAsk({ request, report: report('ordewell__rm', 'ordewell') })).toBe(false);
    expect(binding.isOrdewellAsk({ request, report: report(7, 'ordewell') })).toBe(false);
    // The request's title is goose's words for the call, never read: with no
    // report there is nothing that names the tool.
    expect(binding.isOrdewellAsk({ request })).toBe(false);
  });

  it('names an Ordewell tool the way goose shows it to the model', () => {
    expect(GOOSE_PROFILE.toolName?.('task_complete')).toBe('ordewell__task_complete');
  });

  it('reads goose with no provider, and goose with no key for its provider, as signed out, naming goose configure', async () => {
    const { mcp } = await taskToken();
    const { adapter } = goose(replay('signed-out'));
    const refused = await adapter.start(taskStart(mcp)).then(() => '', (err: Error) => err.message);

    expect(refused).toContain('Configuration value not found: GOOSE_PROVIDER');
    expect(signedOutFromFailure(GOOSE_MANIFEST, refused)?.signIn).toEqual(expect.objectContaining({ login: ['goose', 'configure'] }));
    const failedTurn = recordedAnswer('signed-out-key', 'session/prompt')?.error;
    expect(failedTurn?.data).toBe('Error getting agent reply: Configuration value not found: OPENROUTER_API_KEY');
    expect(signedOutFromFailure(GOOSE_MANIFEST, `goose could not run the turn: ${failedTurn?.message}: ${String(failedTurn?.data)}`)).toBeDefined();
    // A failure that names no missing setting is not a sign-in.
    expect(signedOutFromFailure(GOOSE_MANIFEST, 'goose could not run the turn: Internal error: Error getting agent reply: rate limited')).toBeUndefined();
  });
});

describe('goose roles (ADR-0060, R3)', () => {
  it('claims none: it runs writable tasks only, never plans, and offers no read-only mode', () => {
    expect(acpRoles(GOOSE_PROFILE)).toEqual({ plans: false, readOnly: false });
    expect(CONNECTORS.goose.plans).toBe(false);
    expect(GOOSE_MANIFEST.modes?.some((mode) => mode.readOnly)).toBe(false);
    expect(GOOSE_PROFILE.restricted).toBeUndefined();
  });

  it('leaves goose\'s smart_approve and chat modes out, and offers approve as the safe one and auto as the autonomous one', () => {
    const offered = (recordedAnswer('discovery', 'session/new')?.result as { modes: { availableModes: Array<{ id: string }> } }).modes.availableModes.map((m) => m.id);
    expect(offered).toEqual(['auto', 'approve', 'smart_approve', 'chat']);
    expect(GOOSE_MANIFEST.modes?.map((m) => [m.id, m.safe ?? false, m.autonomous ?? false])).toEqual([['approve', true, false], ['auto', false, true]]);
  });

  it('shows why no role is claimed: in approve mode goose asks for its write and shell as kind `other`, so refusal by kind would not catch them', () => {
    const requests = recording('restricted-attempt').flatMap((entry) => (entry.dir === 'in' && entry.line.method === 'session/request_permission'
      ? [(entry.line.params as { toolCall: { title: string; kind: string } }).toolCall] : []));
    expect(requests.map(({ title, kind }) => [title, kind])).toEqual([['write · probe.txt', 'other'], ['shell · touch probe-shell.txt', 'other']]);
    // Rejected, the two calls failed and left nothing behind.
    expect(note('restricted-attempt', 'summary')).toEqual(expect.objectContaining({ leftBehind: [], files: ['README.md'] }));
  });
});

describe('goose recordings', () => {
  it('keep none of the user\'s own slash commands: goose lists their recipes and prompts in available_commands_update', () => {
    const names = readdirSync(FIXTURES).filter((f) => f.endsWith('.jsonl')).map((f) => f.replace(/\.jsonl$/, ''));
    const listing = names.filter((name) => recording(name).some((entry) => entry.dir === 'in'
      && (entry.line.params as { update?: { sessionUpdate?: string } } | undefined)?.update?.sessionUpdate === 'available_commands_update'));
    expect(listing).toEqual([]);
  });
});

describe('goose model discovery', () => {
  it('lists the models goose 1.57.0 offers for its provider in session/new\'s model option', () => {
    const parsed = parseAcp(newSessionResponseSchema, recordedAnswer('discovery', 'session/new')?.result);
    expect(parsed.ok).toBe(true);
    const models = parsed.ok ? modelsFromSession(parsed.value) : [];
    expect(models.length).toBeGreaterThan(0);
    expect(models.map((m) => m.modelId)).toContain('openai/gpt-4.1-mini');
    expect(GOOSE_MANIFEST.modelDiscovery).toEqual(expect.objectContaining({ method: 'acp', acp: { args: ['acp'] } }));
  });
});

describe('runner ids and API vendor ids', () => {
  it('gives goose the id `goose`, which is no API vendor\'s, and lists it with the built-in runners', () => {
    expect(Object.keys(VENDORS)).not.toContain('goose');
    expect(BUILTIN_MANIFESTS.map((m) => m.name)).toContain('goose');
    expect(CONNECTORS.goose).toBeDefined();
  });
});
