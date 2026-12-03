import { readFileSync } from 'fs';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONNECTORS } from '../harness/connectors';
import { acpOrdewellBinding } from '../harness/acpOrdewell';
import { acpRoles } from '../harness/acpRoles';
import { modelsFromSession } from '../harness/acpModels';
import { newSessionResponseSchema, parseAcp, type AcpToolCall } from '../harness/acpSchema';
import { ANTIGRAVITY_CLI_PROFILE } from '../harness/antigravityProfile';
import type { AgentEvent, AgentProcessDeps, TaskModeAgentAdapter, TaskStartOptions } from '../harness/AgentAdapter';
import { ANTIGRAVITY_CLI_MANIFEST, ANTIGRAVITY_FIRST_USE_NOTICE } from '../../plugins/builtin/antigravity-cli.manifest';
import { BUILTIN_MANIFESTS } from '../../plugins/builtin';
import { resolveTaskRunnerFlags } from '../../plugins/resolveArgs';
import { OrdewellMcpServer, mcpClientConfig, type McpClientConfig } from '../mcp';
import { signedOutFromFailure } from '../runnerAuth';
import { VENDORS } from '../apiProviders';
import { fakeAcpSpawn, type FakeAcpAgent, type FakeAcpStep } from './fakeAcpAgent';

/**
 * The Antigravity CLI connector against agy 1.5.22 as it was recorded over ACP
 * (`fixtures/acp/antigravity-cli/`, `gemini-4-hydrogen`, 2026-12-02): each
 * recording is replayed as the agent's side of the conversation, with
 * Ordewell's side live. `antigravityLive.smoke.test.ts` made every recording
 * through Ordewell's own spawn, adapter and MCP server.
 */

const FIXTURES = join(__dirname, 'fixtures/acp/antigravity-cli');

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

/** What agy answered the request Ordewell sent for `method`. */
function recordedAnswer(name: string, method: string): Line | undefined {
  const wire = recording(name).flatMap((entry) => (entry.dir === 'note' ? [] : [entry]));
  const sent = wire.find((entry) => entry.dir === 'out' && entry.line.method === method);
  return wire.find((entry) => entry.dir === 'in' && entry.line.method === undefined && entry.line.id === sent?.line.id)?.line;
}

/** The model the recordings ran on, as Ordewell set it. */
const MODEL = (recordedOut('ordewell-tool', 'session/set_config_option') as Array<{ configId: string; value: string }>).find((s) => s.configId === 'model')?.value ?? '';

/**
 * The agent's side of a recording as a script: what Ordewell sent becomes what
 * the agent waits for, and what agy sent is sent again, each answer to the
 * request it answered. A request of agy's waits for its answer unless the
 * recording shows Ordewell saying something else first, as a cancel does.
 * `after` adds steps the wire cannot show, keyed by the method they follow:
 * agy's MCP traffic goes to the server, not over stdio. The adapter's
 * closing `session/close` and agy's answer to it are left out: it is sent at
 * dispose, after a test.
 */
function replay(name: string, after: Partial<Record<string, FakeAcpStep[]>> = {}): FakeAcpStep[] {
  const steps: FakeAcpStep[] = [];
  const sent = new Map<number | string, string>();
  const recorded = recording(name);
  // agy answers the close too, which goes with it.
  const closes = new Set(recorded.flatMap((entry) => (entry.dir === 'out' && entry.line.method === 'session/close' && entry.line.id !== undefined ? [entry.line.id] : [])));
  const wire = recorded.flatMap((entry) => (entry.dir === 'note' || entry.line.method === 'session/close' || (entry.dir === 'in' && entry.line.method === undefined && entry.line.id !== undefined && closes.has(entry.line.id)) ? [] : [entry]));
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

/** agy contacts the server while it opens the session, before it answers `session/new` or `session/resume`. */
const EAGER_CONTACT: Partial<Record<string, FakeAcpStep[]>> = {
  'session/new': [{ run: async (agent) => { await agent.listMcpTools(); } }],
  'session/resume': [{ run: async (agent) => { await agent.listMcpTools(); } }],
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

function agy(steps: FakeAcpStep[]) {
  const spawned = fakeAcpSpawn(steps);
  const deps: AgentProcessDeps = {
    spawn: spawned.spawn,
    fetch: (async () => { throw new Error('no HTTP for agy'); }) as unknown as typeof fetch,
    resolvePath: async () => '/usr/bin',
    platform: 'linux',
    isDirectory: () => true,
    exists: () => true,
    workspaceEnv: async () => ({}),
  };
  const adapter = CONNECTORS['antigravity-cli'].create(deps);
  adapters.push(adapter);
  return { spawned, agent: spawned.agent, adapter };
}

function taskStart(mcp: McpClientConfig, mode = 'default', more: Partial<TaskStartOptions> = {}): TaskStartOptions {
  return { kind: 'task', cwd: CWD, mode, model: MODEL, flags: resolveTaskRunnerFlags(ANTIGRAVITY_CLI_MANIFEST, { mode, model: MODEL }), mcp, ...more };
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

/**
 * The task_complete agy was recorded calling, as its permission request
 * carried it. agy adds a `toolSummary` of its own to every call's arguments
 * and strips it before the call reaches the server.
 */
function recordedCompletion(name: string): Record<string, unknown> {
  for (const entry of recording(name)) {
    if (entry.dir !== 'in' || entry.line.method !== 'session/request_permission') continue;
    const call = (entry.line.params as { toolCall: { name?: string; rawInput?: Record<string, unknown> } }).toolCall;
    if (call.name === 'mcp_ordewell_task_complete') {
      return Object.fromEntries(Object.entries(call.rawInput ?? {}).filter(([key]) => key !== 'toolSummary'));
    }
  }
  throw new Error(`${name} has no call of task_complete`);
}

/** agy reports a completed task_complete the server answered; the server is not replayed, so the call is made at the request. */
const completing = (name: string): Partial<Record<string, FakeAcpStep[]>> => ({
  ...EAGER_CONTACT,
  'session/request_permission': [{ callMcp: { tool: 'task_complete', args: recordedCompletion(name) } }],
});

describe('Antigravity CLI, replayed from agy 1.5.22', () => {
  it('launches `agy acp --process-per-session`, the one way agy 1.5.22 takes an HTTP MCP server, as it was recorded', async () => {
    const { mcp } = await taskToken();
    const { spawned, agent, adapter } = agy(replay('ordewell-tool', EAGER_CONTACT));
    await adapter.start(taskStart(mcp));

    expect(spawned.lastCommand()).toBe('agy');
    expect(spawned.lastArgs()).toEqual(recordedArgs('ordewell-tool'));
    expect(spawned.lastArgs()).toEqual(['acp', '--process-per-session']);
    expect(agent.problems).toEqual([]);
  });

  it('hands agy the server in session/new, as agy advertises HTTP MCP and the recording shows it attaching', async () => {
    const { mcp } = await taskToken();
    const { agent, adapter } = agy(replay('ordewell-tool', EAGER_CONTACT));
    await adapter.start(taskStart(mcp));

    const initialized = recordedAnswer('ordewell-tool', 'initialize')?.result as { agentInfo: { version: string }; agentCapabilities: { mcpCapabilities: { http: boolean } } };
    expect(initialized.agentInfo.version).toBe('1.5.22');
    expect(initialized.agentCapabilities.mcpCapabilities.http).toBe(true);
    const [recorded] = recordedOut('ordewell-tool', 'session/new') as Array<{ mcpServers: Array<{ type: string; name: string }> }>;
    const [sent] = agent.requests('session/new').map((r) => r.params as { cwd: string; mcpServers: Array<{ type: string; name: string }> });
    expect(sent.cwd).toBe(CWD);
    expect(sent.mcpServers.map(({ type, name }) => ({ type, name }))).toEqual(recorded.mcpServers.map(({ type, name }) => ({ type, name })));
    expect(await adapter.mcpAttached?.()).toBe('connected');
    expect(note('ordewell-tool', 'summary')?.attached).toBe('connected');
  });

  it('sets the plan\'s model as a config option and no mode in the session, as the recording shows Ordewell doing', async () => {
    const { mcp } = await taskToken();
    const { agent, adapter } = agy(replay('ordewell-tool', EAGER_CONTACT));
    await adapter.start(taskStart(mcp));

    const recorded = recordedOut('ordewell-tool', 'session/set_config_option');
    expect(recorded).toEqual([expect.objectContaining({ configId: 'model', value: 'gemini-4-hydrogen' })]);
    expect(agent.requests('session/set_config_option').map((r) => r.params)).toEqual([expect.objectContaining({ configId: 'model', value: 'gemini-4-hydrogen' })]);
    expect(agent.requests('session/set_mode')).toEqual([]);
    expect(agent.problems).toEqual([]);
  });

  it('carries the contract in the first prompt', async () => {
    const { mcp } = await taskToken();
    const { agent, adapter } = agy(replay('ordewell-tool', completing('ordewell-tool')));
    await adapter.start(taskStart(mcp));
    void turn(adapter);
    await vi.waitFor(() => expect(agent.requests('session/prompt')).toHaveLength(1));

    expect(JSON.stringify(agent.requests('session/prompt')[0].params)).toContain('task_complete');
  });

  it('allows agy\'s request to call task_complete at once, by the name agy gives the call, and the call reaches the server', async () => {
    const { mcp, completed } = await taskToken();
    const { agent, adapter } = agy(replay('ordewell-tool', completing('ordewell-tool')));
    await adapter.start(taskStart(mcp));
    const events = await turn(adapter);

    expect(asked(events).map((e) => e.decided)).toEqual([{ decision: 'allow' }]);
    expect(permissionAnswers(agent)).toEqual([{ outcome: 'selected', optionId: 'allow' }]);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining(note('ordewell-tool', 'summary')?.reports?.[0]), expect.anything());
    expect(note('ordewell-tool', 'summary')?.permissions).toEqual([{ title: 'Run mcp_ordewell_task_complete', kind: 'other', toolName: 'mcp_ordewell_task_complete', answered: 'allow_once' }]);
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it.each([
    ['edit', 'File hello.txt', ['hello.txt']],
    ['execute', 'touch made.txt && echo hi once', ['made.txt']],
  ])('holds agy\'s %s for a person, passes the answer back, and allows its task_complete itself', async (name, title, left) => {
    const { mcp, completed } = await taskToken();
    const { agent, adapter } = agy(replay(name, completing(name)));
    await adapter.start(taskStart(mcp));
    const events = await turn(adapter, 'allow');

    const requests = asked(events);
    expect(requests.map((e) => [e.name, e.decided])).toEqual([[title, undefined], ['Run mcp_ordewell_task_complete', { decision: 'allow' }]]);
    expect(permissionAnswers(agent)).toEqual([{ outcome: 'selected', optionId: 'allow' }, { outcome: 'selected', optionId: 'allow' }]);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ status: 'done' }), expect.anything());
    expect(note(name, 'summary')?.leftBehind).toEqual(left);
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('answers a person\'s refusal of agy\'s write with its deny option, and the refused write was recorded leaving nothing', async () => {
    const { mcp } = await taskToken();
    const { agent, adapter } = agy(replay('deny', EAGER_CONTACT));
    await adapter.start(taskStart(mcp));
    await turn(adapter, 'deny');

    expect(permissionAnswers(agent)).toEqual([{ outcome: 'selected', optionId: 'deny' }]);
    expect(note('deny', 'summary')).toEqual(expect.objectContaining({ leftBehind: [], permissions: [{ title: 'File hello.txt', kind: 'edit', toolName: 'write_file', answered: 'reject_once' }] }));
    await agent.finished;
  });

  it('interrupts a turn agy is waiting on a person in: the held command is answered cancelled', async () => {
    const { mcp } = await taskToken();
    const steps = replay('cancel', EAGER_CONTACT);
    // The recording goes on to a second turn, which this test does not take.
    const { agent, adapter } = agy(steps.slice(0, steps.findIndex((s, i) => i > 0 && 'expect' in s && s.expect === 'session/prompt' && steps.slice(0, i).some((p) => 'expect' in p && p.expect === 'session/cancel'))));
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

  it('starts agy with --dangerously-skip-permissions under the plan\'s allow-all mode, where it asks about nothing', async () => {
    const { mcp } = await taskToken();
    const { spawned, agent, adapter } = agy(replay('allow-all', EAGER_CONTACT));
    await adapter.start(taskStart(mcp, 'allowAll'));
    const events = await turn(adapter);

    expect(spawned.lastArgs()).toEqual(recordedArgs('allow-all'));
    expect(spawned.lastArgs()).toEqual(['acp', '--process-per-session', '--dangerously-skip-permissions']);
    expect(asked(events)).toEqual([]);
    expect(events.filter((e) => e.type === 'tool_call').length).toBeGreaterThan(0);
    expect(note('allow-all', 'summary')?.leftBehind).toEqual(['hello.txt', 'made.txt']);
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('resumes a session with session/resume, handing it the server again', async () => {
    const { mcp, completed } = await taskToken();
    const [resumed] = recordedOut('resume', 'session/resume') as Array<{ sessionId: string }>;
    const opened = recordedAnswer('resume-first', 'session/new')?.result as { sessionId: string };
    expect(resumed.sessionId).toBe(opened.sessionId);
    const { agent, adapter } = agy(replay('resume', completing('resume')));
    await adapter.start(taskStart(mcp, 'default', { resumeSessionId: resumed.sessionId }));
    await turn(adapter);

    const [sent] = agent.requests('session/resume').map((r) => r.params as { sessionId: string; mcpServers: Array<{ name: string }> });
    expect(sent.sessionId).toBe(resumed.sessionId);
    expect(sent.mcpServers.map((s) => s.name)).toEqual(['ordewell']);
    expect(agent.requests('session/new')).toEqual([]);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ status: 'done', summary: 'PINEAPPLE' }), expect.anything());
    expect(note('resume', 'summary')?.attached).toBe('connected');
    await agent.finished;
  });

  it('takes a call for Ordewell\'s only when agy names it on the server `ordewell`, the same on the request and the report', () => {
    const binding = acpOrdewellBinding(ANTIGRAVITY_CLI_PROFILE);
    const call = (name: unknown): AcpToolCall => ({ toolCallId: 'c', title: 'Run mcp_ordewell_task_complete', kind: 'other', name } as AcpToolCall);
    expect(binding.isOrdewellAsk({ request: call('mcp_ordewell_task_complete') })).toBe(true);
    expect(binding.isOrdewellAsk({ request: call('mcp_ordewell_task_complete'), report: call('mcp_ordewell_task_complete') })).toBe(true);
    // A native tool is bare; another server's tool carries its own name; a
    // lookalike server shares only the start; a tool Ordewell does not have
    // is not one of its calls; a request and a report that disagree name
    // nothing for certain.
    expect(binding.isOrdewellAsk({ request: call('write_file') })).toBe(false);
    expect(binding.isOrdewellAsk({ request: call('mcp_ordewell2_task_complete') })).toBe(false);
    expect(binding.isOrdewellAsk({ request: call('mcp_other_task_complete') })).toBe(false);
    expect(binding.isOrdewellAsk({ request: call('mcp_ordewell_rm') })).toBe(false);
    expect(binding.isOrdewellAsk({ request: call('run_command'), report: call('mcp_ordewell_task_complete') })).toBe(false);
    expect(binding.isOrdewellAsk({ request: call(7) })).toBe(false);
    // The title is agy's words for the call, never read.
    expect(binding.isOrdewellAsk({ request: { toolCallId: 'c', title: 'Run mcp_ordewell_task_complete', kind: 'other' } })).toBe(false);
  });

  it('names an Ordewell tool the way agy shows it to the model', () => {
    expect(ANTIGRAVITY_CLI_PROFILE.toolName?.('task_complete')).toBe('mcp_ordewell_task_complete');
  });

  it('reads agy with no sign-in as signed out, from ACP\'s auth-required error, naming agy acp --login', async () => {
    const { mcp } = await taskToken();
    const { adapter } = agy(replay('signed-out'));
    const refused = await adapter.start(taskStart(mcp)).then(() => null, (err: Error) => err);

    expect(recordedAnswer('signed-out', 'session/new')?.error).toEqual({ code: -32000, message: 'Authentication required' });
    expect(refused?.name).toBe('RunnerSignedOutError');
    expect(refused?.message).toContain('agy acp --login');
    expect(signedOutFromFailure(ANTIGRAVITY_CLI_MANIFEST, refused?.message ?? '')?.signIn).toEqual(expect.objectContaining({ login: ['agy', 'acp', '--login'] }));
  });
});

describe('Antigravity CLI roles (ADR-0060, R3)', () => {
  it('claims none: it runs writable tasks only, never plans, and offers no read-only mode', () => {
    expect(acpRoles(ANTIGRAVITY_CLI_PROFILE)).toEqual({ plans: false, readOnly: false });
    expect(CONNECTORS['antigravity-cli'].plans).toBe(false);
    expect(ANTIGRAVITY_CLI_MANIFEST.modes?.some((mode) => mode.readOnly)).toBe(false);
    expect(ANTIGRAVITY_CLI_PROFILE.restricted).toBeUndefined();
  });

  it('offers agy\'s own default as the safe mode and the skip-permissions flag as the autonomous one, leaving agy\'s other session modes out', () => {
    const offered = (recordedAnswer('ordewell-tool', 'session/new')?.result as { modes: { availableModes: Array<{ id: string }> } }).modes.availableModes.map((m) => m.id);
    expect(offered).toEqual(['default', 'accept-edits', 'auto', 'plan']);
    expect(ANTIGRAVITY_CLI_MANIFEST.modes?.map((m) => [m.id, m.safe ?? false, m.autonomous ?? false])).toEqual([['default', true, false], ['allowAll', false, true]]);
  });
});

describe('Antigravity CLI model discovery', () => {
  it('lists the model agy 1.5.22 offers in session/new\'s model option, its thinking levels as efforts', () => {
    const parsed = parseAcp(newSessionResponseSchema, recordedAnswer('ordewell-tool', 'session/new')?.result);
    expect(parsed.ok).toBe(true);
    const models = parsed.ok ? modelsFromSession(parsed.value) : [];
    expect(models).toEqual([{ modelId: 'gemini-4-hydrogen', modelLabel: 'Gemini 4 Hydrogen', variants: ['low', 'medium', 'high', 'xhigh'].map((id) => expect.objectContaining({ id })) }]);
    expect(ANTIGRAVITY_CLI_MANIFEST.modelDiscovery).toEqual(expect.objectContaining({ method: 'acp', acp: { args: ['acp', '--process-per-session'] } }));
  });
});

describe('runner ids and API vendor ids', () => {
  it('gives Antigravity CLI the id `antigravity-cli`, which is no API vendor\'s, and lists it with the built-in runners', () => {
    expect(Object.keys(VENDORS)).not.toContain('antigravity-cli');
    expect(BUILTIN_MANIFESTS.map((m) => m.name)).toContain('antigravity-cli');
    expect(CONNECTORS['antigravity-cli']).toBeDefined();
  });

  it('says on first use what Google\'s terms allowed when it was admitted, whose they are to enforce, and that Ordewell leaves agy\'s credentials alone', () => {
    expect(ANTIGRAVITY_CLI_MANIFEST.firstUseNotice).toBe(ANTIGRAVITY_FIRST_USE_NOTICE);
    expect(ANTIGRAVITY_FIRST_USE_NOTICE).toContain('2026-12-02');
    expect(ANTIGRAVITY_FIRST_USE_NOTICE).toMatch(/enforcing them is Google's/);
    expect(ANTIGRAVITY_FIRST_USE_NOTICE).toMatch(/never reads, copies or touches agy's sign-in/);
  });
});
