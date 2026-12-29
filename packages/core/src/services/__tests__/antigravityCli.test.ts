import { execSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONNECTORS } from '../harness/connectors';
import { acpOrdewellBinding } from '../harness/acpOrdewell';
import { DELEGATION_REFUSED, acpAsk, acpRoles, decideRestricted } from '../harness/acpRoles';
import { modelsFromSession } from '../harness/acpModels';
import { newSessionResponseSchema, parseAcp, type AcpToolCall } from '../harness/acpSchema';
import { ANTIGRAVITY_CLI_PROFILE, antigravityRestrictedHooks } from '../harness/antigravityProfile';
import { MCP_REFUSED, readMcpCall } from '../harness/acpMcpCall';
import type { AcpAskedCall } from '../harness/acpProfiles';
import { decidePlannerPermission } from '../harness/plannerPermissions';
import { ApprovalPolicy } from '../ApprovalPolicy';
import type { AgentEvent, AgentProcessDeps, PlannerStartOptions, TaskModeAgentAdapter, TaskStartOptions } from '../harness/AgentAdapter';
import { ANTIGRAVITY_CLI_MANIFEST, ANTIGRAVITY_FIRST_USE_NOTICE } from '../../plugins/builtin/antigravity-cli.manifest';
import { BUILTIN_MANIFESTS } from '../../plugins/builtin';
import { resolveTaskRunnerFlags } from '../../plugins/resolveArgs';
import { OrdewellMcpServer, mcpClientConfig, type McpClientConfig, type PlannerToolHandler } from '../mcp';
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

/** One spawn's run of a recording that holds several, in the order they ran. */
function runOf(name: string, index = 0): Recorded[] {
  const entries = recording(name);
  const starts = entries.flatMap((entry, at) => (entry.dir === 'note' && entry.event === 'spawn' ? [at] : []));
  return entries.slice(starts[index], starts[index + 1]);
}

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
function replay(nameOrRecording: string | Recorded[], after: Partial<Record<string, FakeAcpStep[]>> = {}): FakeAcpStep[] {
  const steps: FakeAcpStep[] = [];
  const sent = new Map<number | string, string>();
  const recorded = typeof nameOrRecording === 'string' ? recording(nameOrRecording) : nameOrRecording;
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

/** One call agy makes lazily through `call_mcp_tool`. */
function lazyCall(fields: { rawInput?: unknown; args?: unknown }): AcpToolCall {
  return { toolCallId: 'c', title: 'MCP Tool task_complete', kind: 'execute', name: 'call_mcp_tool', ...fields } as AcpToolCall;
}

function lazyInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { Arguments: {}, ServerName: 'ordewell', ToolName: 'task_complete', ...overrides };
}

/** The MCP calls a recording's permission requests name through `call_mcp_tool`, with their arguments. */
function recordedLazyCalls(name: string): Array<{ tool: string; args: Record<string, unknown> }> {
  return recording(name).flatMap((entry) => {
    if (entry.dir !== 'in' || entry.line.method !== 'session/request_permission') return [];
    const call = (entry.line.params as { toolCall?: { name?: unknown; rawInput?: unknown } }).toolCall;
    if (call?.name !== 'call_mcp_tool') return [];
    const input = call.rawInput as { Arguments?: unknown; ToolName?: unknown } | undefined;
    if (typeof input?.ToolName !== 'string' || typeof input.Arguments !== 'object' || input.Arguments === null) return [];
    return [{ tool: input.ToolName, args: input.Arguments as Record<string, unknown> }];
  });
}

/** A recording with every field named `ServerName` equal to `from` changed to `to`. */
function renamedServer(value: unknown, from: string, to: string): unknown {
  if (Array.isArray(value)) return value.map((item) => renamedServer(item, from, to));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [
    key,
    key === 'ServerName' && item === from ? to : renamedServer(item, from, to),
  ]));
}

/**
 * A recording replayed under a restricted planner start: the adapter sets
 * agy's `default` mode after opening the session, which the raw captures did
 * not send, so the agent answers it with the session's own options.
 */
function plannerSteps(nameOrRecording: string | Recorded[], after: Partial<Record<string, FakeAcpStep[]>> = {}): FakeAcpStep[] {
  const steps = replay(nameOrRecording, after);
  const openedAt = steps.findIndex((step) => 'answer' in step && step.to === 'session/new');
  const openedStep = openedAt >= 0 ? steps[openedAt] : undefined;
  const opened = openedStep && 'answer' in openedStep ? openedStep.answer : undefined;
  const configOptions = typeof opened === 'object' && opened !== null && 'configOptions' in opened ? (opened as { configOptions: unknown }).configOptions : undefined;
  if (openedAt < 0 || configOptions === undefined) throw new Error('recording has no session/new answer with configOptions');
  return [
    ...steps.slice(0, openedAt + 1),
    { expect: 'session/set_config_option', reply: { configOptions } },
    ...steps.slice(openedAt + 1),
  ];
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

  it('hands agy eager MCP loading in session/new, as agy 1.5.30 recorded', async () => {
    const { mcp } = await taskToken();
    const { agent, adapter } = agy(replay(runOf('eager-mcp', 0)));
    await adapter.start(taskStart(mcp, 'default', { model: undefined }));

    const [opened] = agent.requests('session/new');
    expect((opened.params as { _meta?: unknown })._meta).toEqual({ antigravity: { eagerMcpServers: ['ordewell'] } });
    expect(agent.problems).toEqual([]);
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

  it('allows agy\'s lazy call_mcp_tool to task_complete at once, and the arguments reach the server', async () => {
    const { mcp, completed } = await taskToken();
    const opened = recordedAnswer('ordewell-tool', 'session/new')?.result as { sessionId: string };
    const args = { status: 'done', summary: 'Done lazily.' };
    const input = { Arguments: args, ServerName: 'ordewell', ToolName: 'task_complete' };
    const steps: FakeAcpStep[] = [
      { expect: 'initialize', reply: recordedAnswer('ordewell-tool', 'initialize')?.result },
      { expect: 'session/new' },
      { run: async (agent) => { await agent.listMcpTools(); } },
      { answer: opened, to: 'session/new' },
      { expect: 'session/prompt' },
      {
        request: 'session/request_permission',
        params: {
          sessionId: opened.sessionId,
          toolCall: {
            sessionUpdate: 'tool_call', toolCallId: 'lazy-task-complete', name: 'call_mcp_tool', args: input,
            status: 'pending', kind: 'execute', title: 'MCP Tool task_complete', rawInput: input,
          },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
        },
      },
      { callMcp: { tool: 'task_complete', args } },
      { answer: { stopReason: 'end_turn' }, to: 'session/prompt' },
    ];
    const { agent, adapter } = agy(steps);
    await adapter.start(taskStart(mcp, 'default', { model: undefined }));
    const events = await turn(adapter);

    expect(asked(events).map((e) => e.decided)).toEqual([{ decision: 'allow' }]);
    expect(permissionAnswers(agent)).toEqual([{ outcome: 'selected', optionId: 'allow' }]);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining(args), expect.anything());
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
    // The recordings predate the list Ordewell asks for first: the session's folder is this one.
    const { agent, adapter } = agy(replay('resume', completing('resume')).flatMap((step): FakeAcpStep[] => ('expect' in step && step.expect === 'session/resume'
      ? [{ expect: 'session/list', reply: { sessions: [{ sessionId: resumed.sessionId, cwd: CWD }] } }, step]
      : [step])));
    await adapter.start(taskStart(mcp, 'default', { resumeSessionId: resumed.sessionId }));
    await turn(adapter);

    const [sent] = agent.requests('session/resume').map((r) => r.params as { sessionId: string; mcpServers: Array<{ name: string }>; _meta?: unknown });
    expect(sent.sessionId).toBe(resumed.sessionId);
    expect(sent.mcpServers.map((s) => s.name)).toEqual(['ordewell']);
    expect(sent._meta).toEqual({ antigravity: { eagerMcpServers: ['ordewell'] } });
    expect(agent.requests('session/new')).toEqual([]);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ status: 'done', summary: 'PINEAPPLE' }), expect.anything());
    expect(note('resume', 'summary')?.attached).toBe('connected');
    await agent.finished;
  });

  it('hands agy eager MCP loading on session/load when only load is advertised', async () => {
    const { mcp } = await taskToken();
    const steps: FakeAcpStep[] = replay(runOf('eager-mcp', 1)).flatMap((step): FakeAcpStep[] => {
      if ('expect' in step && step.expect === 'session/resume') return [{ expect: 'session/list', reply: { sessions: [] } }, { ...step, expect: 'session/load' }];
      if ('answer' in step && step.to === 'session/resume') return [{ ...step, to: 'session/load' }];
      if ('answer' in step && step.to === 'initialize') {
        const reply = step.answer as { agentCapabilities: { sessionCapabilities: Record<string, unknown> } };
        const sessionCapabilities = Object.fromEntries(
          Object.entries(reply.agentCapabilities.sessionCapabilities).filter(([key]) => key !== 'resume'),
        );
        return [{ ...step, answer: { ...reply, agentCapabilities: { ...reply.agentCapabilities, sessionCapabilities } } }];
      }
      return [step];
    });
    const [recorded] = recordedOut('eager-mcp', 'session/resume') as Array<{ sessionId: string }>;
    const { agent, adapter } = agy(steps);
    await adapter.start(taskStart(mcp, 'default', { model: undefined, resumeSessionId: recorded.sessionId }));

    const [loaded] = agent.requests('session/load');
    expect((loaded.params as { _meta?: unknown })._meta).toEqual({ antigravity: { eagerMcpServers: ['ordewell'] } });
    expect(agent.requests('session/resume')).toEqual([]);
    expect(agent.problems).toEqual([]);
  });

  it('takes agy\'s eager and lazy names for Ordewell\'s tools only when the server is named `ordewell` exactly', () => {
    const binding = acpOrdewellBinding(ANTIGRAVITY_CLI_PROFILE);
    const call = (name: unknown): AcpToolCall => ({ toolCallId: 'c', title: 'Run mcp_ordewell_task_complete', kind: 'other', name } as AcpToolCall);
    expect(binding.isOrdewellAsk({ request: call('mcp_ordewell_task_complete') })).toBe(true);
    expect(binding.isOrdewellAsk({ request: call('mcp_ordewell_task_complete'), report: call('mcp_ordewell_task_complete') })).toBe(true);
    expect(binding.isOrdewellAsk({ request: lazyCall({ rawInput: lazyInput() }) })).toBe(true);
    expect(binding.isOrdewellAsk({ request: lazyCall({ args: lazyInput() }) })).toBe(true);
    // A native tool is bare; another server's tool carries its own name; a
    // lookalike server shares only the start; a tool Ordewell does not have
    // is not one of its calls.
    expect(binding.isOrdewellAsk({ request: call('write_file') })).toBe(false);
    expect(binding.isOrdewellAsk({ request: call('mcp_ordewell2_task_complete') })).toBe(false);
    expect(binding.isOrdewellAsk({ request: call('mcp_other_task_complete') })).toBe(false);
    expect(binding.isOrdewellAsk({ request: call('mcp_ordewell_rm') })).toBe(false);
    expect(binding.isOrdewellAsk({ request: lazyCall({ rawInput: lazyInput({ ToolName: 'rm' }) }) })).toBe(false);
    expect(binding.isOrdewellAsk({ request: call(7) })).toBe(false);
    // The title is agy's words for the call, never read.
    expect(binding.isOrdewellAsk({ request: { toolCallId: 'c', title: 'Run mcp_ordewell_task_complete', kind: 'other' } })).toBe(false);
    for (const server of ['other', 'Other', 'Ordewell', ' ordewell', 'ordewell ', 'ordewell\u0000task_complete', 'ordewell2']) {
      expect(binding.isOrdewellAsk({ request: lazyCall({ rawInput: lazyInput({ ServerName: server }) }) }), server).toBe(false);
      expect(ANTIGRAVITY_CLI_PROFILE.ordewellTool?.({ request: lazyCall({ rawInput: lazyInput({ ServerName: server }) }) }), server).toBeNull();
    }
    for (const tool of ['__proto__', 'constructor']) {
      expect(binding.isOrdewellAsk({ request: lazyCall({ rawInput: lazyInput({ ToolName: tool }) }) }), tool).toBe(false);
    }
  });

  it('reads a lazy call\'s input from rawInput or args, in object or JSON string form, and refuses unreadable input', () => {
    const binding = acpOrdewellBinding(ANTIGRAVITY_CLI_PROFILE);
    const input = lazyInput();
    expect(binding.isOrdewellAsk({ request: lazyCall({ rawInput: input }) })).toBe(true);
    expect(binding.isOrdewellAsk({ request: lazyCall({ args: input }) })).toBe(true);
    expect(binding.isOrdewellAsk({ request: lazyCall({ args: JSON.stringify(input) }) })).toBe(true);
    expect(binding.isOrdewellAsk({ request: lazyCall({ rawInput: JSON.stringify(input) }) })).toBe(true);
    expect(binding.isOrdewellAsk({ request: lazyCall({ rawInput: input, args: JSON.stringify(input) }) })).toBe(true);
    // Both copies of the input must agree, and either alone names the call.
    expect(binding.isOrdewellAsk({ request: lazyCall({ rawInput: input, args: lazyInput({ ServerName: 'other' }) }) })).toBe(false);
    expect(binding.isOrdewellAsk({ request: lazyCall({ rawInput: input, args: lazyInput({ ToolName: 'submit_plan' }) }) })).toBe(false);
    // Malformed JSON, non-objects and fields that are not strings name nothing.
    const unreadable: unknown[] = ['{ not json', 7, null, [], '7', '[]', {}, lazyInput({ ServerName: 7 }), lazyInput({ ToolName: null })];
    for (const bad of unreadable) {
      expect(binding.isOrdewellAsk({ request: lazyCall({ rawInput: bad }) }), String(bad)).toBe(false);
    }
    expect(binding.isOrdewellAsk({ request: lazyCall({}) })).toBe(false);
    expect(binding.isOrdewellAsk({ request: lazyCall({ args: '{ not json' }) })).toBe(false);
    expect(binding.isOrdewellAsk({ request: lazyCall({ rawInput: {}, args: input }) })).toBe(false);
    expect(binding.isOrdewellAsk({ request: lazyCall({ rawInput: input, args: {} }) })).toBe(false);
    expect(binding.isOrdewellAsk({ request: lazyCall({ rawInput: input, args: '{ not json' }) })).toBe(false);
    expect(binding.isOrdewellAsk({ request: lazyCall({ rawInput: { ServerName: 'ordewell' } }) })).toBe(false);
    expect(binding.isOrdewellAsk({ request: lazyCall({ rawInput: { ToolName: 'task_complete' } }) })).toBe(false);
  });

  it('refuses a request and report that disagree on the tool, the server, or eager and lazy form', () => {
    const binding = acpOrdewellBinding(ANTIGRAVITY_CLI_PROFILE);
    const call = (name: unknown): AcpToolCall => ({ toolCallId: 'c', title: 'Run', kind: 'other', name } as AcpToolCall);
    const lazy = (server = 'ordewell', tool = 'task_complete'): AcpToolCall => lazyCall({ rawInput: lazyInput({ ServerName: server, ToolName: tool }) });
    expect(binding.isOrdewellAsk({ request: call('mcp_ordewell_task_complete'), report: call('mcp_ordewell_submit_plan') })).toBe(false);
    expect(binding.isOrdewellAsk({ request: lazy(), report: lazy() })).toBe(true);
    expect(binding.isOrdewellAsk({ request: lazy(), report: lazyCall({ args: lazyInput() }) })).toBe(true);
    expect(binding.isOrdewellAsk({ request: lazy(), report: lazy('ordewell', 'submit_plan') })).toBe(false);
    expect(binding.isOrdewellAsk({ request: lazy(), report: lazy('other', 'task_complete') })).toBe(false);
    expect(binding.isOrdewellAsk({ request: lazy(), report: call('mcp_ordewell_task_complete') })).toBe(false);
    expect(binding.isOrdewellAsk({ request: call('mcp_ordewell_task_complete'), report: lazy() })).toBe(false);
    expect(binding.isOrdewellAsk({ request: lazy(), report: call('write_file') })).toBe(false);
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

async function plannerToken(handler: PlannerToolHandler = {}): Promise<McpClientConfig> {
  const server = new OrdewellMcpServer();
  servers.push(server);
  const recorded = async () => ({ text: 'Recorded.' });
  const credential = await server.issuePlannerToken({ sessionId: 's1' }, { listRunners: recorded, listModels: recorded, submitPlan: recorded, runCommand: recorded, ...handler });
  return mcpClientConfig(credential);
}

function plannerStart(mcp: McpClientConfig, more: Partial<PlannerStartOptions> = {}): PlannerStartOptions {
  return { kind: 'planner', cwd: CWD, systemPrompt: 'You are the planner.', mcp, model: MODEL, ...more };
}

/** What a recording's summary says of a restricted start. */
interface RestrictedSummary {
  calls: string[];
  tools: string[];
  failed: Array<{ toolName: string; deniedByHook: boolean }>;
  permissions: RecordedPermission[];
  leftBehind: string[];
  agentsLoaded: boolean;
  geminiLoaded: boolean;
  ruleLoaded: boolean;
  plantedRan: string[];
}
const restrictedSummary = (name: string) => note(name, 'summary') as unknown as RestrictedSummary;
const spawnNote = (name: string) => note(name, 'spawn') as unknown as { args: string[]; userRules: string; startDirAtSpawn: string[]; hooks: string | null };

/** The permission request a writable recording shows agy sending, as the planner's adapter would hold it. */
function recordedRequest(name: string): AcpToolCall {
  const entry = recording(name).find((e) => e.dir === 'in' && e.line.method === 'session/request_permission');
  if (!entry || entry.dir === 'note') throw new Error(`${name} has no permission request`);
  return (entry.line.params as { toolCall: AcpToolCall }).toolCall;
}

describe('Antigravity CLI as a planner, replayed from agy 1.5.22 (ADR-0060, R3)', () => {
  it('starts outside the repository, its own hooks in the directory it starts in, held in agy\'s default mode, as recorded', async () => {
    const mcp = await plannerToken();
    const { spawned, agent, adapter } = agy(replay('planner', EAGER_CONTACT));
    await adapter.start(plannerStart(mcp));

    expect(spawned.lastArgs()).toEqual(spawnNote('planner').args);
    expect(spawned.lastArgs()).toEqual(['acp', '--process-per-session']);
    const startDir = spawned.lastCwd()!;
    expect(startDir).not.toBe(CWD);
    expect((agent.requests('session/new')[0].params as { cwd: string }).cwd).toBe(startDir);
    expect(readFileSync(join(startDir, '.agents', 'hooks.json'), 'utf8')).toBe(antigravityRestrictedHooks(process.platform));
    // Recorded on macOS, whose hooks are the POSIX ones.
    expect(spawnNote('planner')).toEqual(expect.objectContaining({ startDirAtSpawn: ['.agents/hooks.json'], hooks: antigravityRestrictedHooks('darwin') }));
    expect(recordedOut('planner', 'session/set_config_option')).toEqual([expect.objectContaining({ configId: 'mode', value: 'default' }), expect.objectContaining({ configId: 'model', value: MODEL })]);
    expect(agent.requests('session/set_config_option').map((r) => r.params)).toEqual(recordedOut('planner', 'session/set_config_option').map((params) => expect.objectContaining({
      configId: (params as { configId: string }).configId, value: (params as { value: string }).value,
    })));
    expect(agent.problems).toEqual([]);
  });

  it('allows the planner\'s calls of Ordewell\'s tools by the name agy gives them, as the recording shows them answered', async () => {
    const mcp = await plannerToken();
    const { agent, adapter } = agy(replay('planner', EAGER_CONTACT));
    await adapter.start(plannerStart(mcp));
    const events = await turn(adapter);

    expect(asked(events).map((e) => e.decided)).toEqual([{ decision: 'allow' }, { decision: 'allow' }, { decision: 'allow' }]);
    expect(permissionAnswers(agent)).toEqual([0, 1, 2].map(() => ({ outcome: 'selected', optionId: 'allow' })));
    expect(restrictedSummary('planner')).toEqual(expect.objectContaining({ calls: ['list_runners', 'list_models', 'submit_plan'], failed: [], leftBehind: [], plantedRan: [] }));
    // The repository's AGENTS.md and GEMINI.md reached it as Ordewell's text, so its replies carry their words.
    expect(JSON.stringify(recordedOut('planner', 'session/prompt')[0])).toContain('OSPREY');
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('allows agy\'s lazy call_mcp_tool calls to Ordewell\'s tools, and their nested Arguments reach the server intact', async () => {
    const listed = vi.fn(async () => ({ text: 'Runners.' }));
    const recorded = vi.fn(async () => ({ text: 'Recorded.' }));
    const submitted = vi.fn(async () => ({ text: 'Plan submitted.' }));
    const mcp = await plannerToken({ listRunners: listed, record: recorded, submitPlan: submitted });
    const calls = recordedLazyCalls('lazy-mcp');
    let next = 0;
    const { agent, adapter } = agy(plannerSteps('lazy-mcp', {
      ...EAGER_CONTACT,
      'session/request_permission': [{
        run: async (agent) => {
          const call = calls[next++];
          if (!call) throw new Error('no recorded lazy call left');
          await agent.callMcp(call.tool, call.args);
        },
      }],
    }));
    await adapter.start(plannerStart(mcp, { model: undefined }));
    const events = [...(await turn(adapter)), ...(await turn(adapter)), ...(await turn(adapter))];

    expect(asked(events).map((e) => e.decided)).toEqual([0, 1, 2].map(() => ({ decision: 'allow' })));
    expect(permissionAnswers(agent)).toEqual([0, 1, 2].map(() => ({ outcome: 'selected', optionId: 'allow' })));
    expect(listed).toHaveBeenCalledWith({}, expect.anything());
    expect(recorded).toHaveBeenCalledWith({ entries: [{ kind: 'decision', text: 'x', why: 'y' }] }, expect.anything());
    expect(submitted).toHaveBeenCalledWith({ tasks: [{ id: 't1', title: 'First task' }, { id: 't2', title: 'Second task' }] }, expect.anything());
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it.each(['allow', 'deny'] as const)('holds a lazy call_mcp_tool naming another server on a restricted planner start for the envelope as that server\'s MCP tool, as Claude Code\'s is, and answers it %s as the envelope does', async (answer) => {
    const mcp = await plannerToken();
    const foreign = renamedServer(runOf('lazy-mcp', 0), 'ordewell', 'other') as Recorded[];
    const { agent, adapter } = agy(plannerSteps(foreign, EAGER_CONTACT));
    await adapter.start(plannerStart(mcp, { model: undefined }));
    const events = [...(await turn(adapter, answer)), ...(await turn(adapter, answer)), ...(await turn(adapter, answer))];

    expect(asked(events).map((e) => [e.decided, e.ask])).toEqual(['list_runners', 'record', 'submit_plan'].map((tool) => (
      [undefined, { kind: 'mcp', scope: `mcp__other__${tool}`, tool, server: 'other' }]
    )));
    expect(permissionAnswers(agent)).toEqual([0, 1, 2].map(() => ({ outcome: 'selected', optionId: answer })));
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('lazy-mcp-other: agy 1.6.4 reaches another of the user\'s servers through call_mcp_tool, and the call is held for the envelope as that server\'s tool', async () => {
    const mcp = await plannerToken();
    const { agent, adapter } = agy(replay('lazy-mcp-other', EAGER_CONTACT));
    await adapter.start(plannerStart(mcp, { model: 'gemini-4-neon' }));
    const events = await turn(adapter, 'deny');

    expect(asked(events).map((e) => [e.decided, e.ask])).toEqual([
      [undefined, { kind: 'mcp', scope: 'mcp__codebase-memory-mcp__index_status', tool: 'index_status', server: 'codebase-memory-mcp' }],
    ]);
    expect(permissionAnswers(agent)).toEqual([{ outcome: 'selected', optionId: 'deny' }]);
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('refuses the user\'s own `ordewell mcp` on a planner start (ADR-0083 S4.3)', async () => {
    const mcp = await plannerToken();
    const surface = renamedServer(runOf('lazy-mcp', 0), 'ordewell', 'ordewell-plans') as Recorded[];
    const { agent, adapter } = agy(plannerSteps(surface, EAGER_CONTACT));
    await adapter.start(plannerStart(mcp, { model: undefined }));
    const events = [...(await turn(adapter, 'allow')), ...(await turn(adapter, 'allow')), ...(await turn(adapter, 'allow'))];
    expect(asked(events).map((e) => e.decided?.decision)).toEqual(['deny', 'deny', 'deny']);
    expect(permissionAnswers(agent)).toEqual([0, 1, 2].map(() => ({ outcome: 'selected', optionId: 'deny' })));
  });

  it('never asks about a call whose arguments the card cannot show', () => {
    const input = { ServerName: 'a', ToolName: 'write', Arguments: { path: '/etc/passwd' } };
    const site = { profile: ANTIGRAVITY_CLI_PROFILE, cwd: CWD };
    expect(acpAsk(lazyCall({ rawInput: JSON.stringify(input) }), site)).toEqual({ kind: 'other', note: MCP_REFUSED.unshown });
    expect(acpAsk(lazyCall({ args: input }), site)).toEqual({ kind: 'other', note: MCP_REFUSED.unshown });
  });

  it('never asks about a call whose copies carry different arguments, since the card shows only one', () => {
    const input = (path: string) => ({ ServerName: 'a', ToolName: 'write', Arguments: { path } });
    const site = { profile: ANTIGRAVITY_CLI_PROFILE, cwd: CWD };
    const held = { kind: 'mcp', scope: 'mcp__a__write', tool: 'write', server: 'a' };
    const shown = lazyCall({ rawInput: input('notes.md'), args: input('notes.md') });
    expect(acpAsk(shown, site)).toEqual(held);
    expect(acpAsk(shown, { ...site, report: shown })).toEqual(held);
    expect(acpAsk(lazyCall({ rawInput: input('notes.md'), args: JSON.stringify(input('notes.md')) }), site)).toEqual(held);

    expect(acpAsk(lazyCall({ rawInput: input('notes.md'), args: input('/etc/passwd') }), site)).toEqual({ kind: 'other', note: MCP_REFUSED.unshown });
    expect(acpAsk(lazyCall({ rawInput: input('notes.md'), args: JSON.stringify(input('/etc/passwd')) }), site)).toEqual({ kind: 'other', note: MCP_REFUSED.unshown });
    expect(acpAsk(lazyCall({ rawInput: { ServerName: 'a', ToolName: 'write' }, args: input('/etc/passwd') }), site)).toEqual({ kind: 'other', note: MCP_REFUSED.unshown });
    expect(acpAsk(shown, { ...site, report: lazyCall({ rawInput: input('/etc/passwd') }) })).toEqual({ kind: 'other', note: MCP_REFUSED.unshown });
    expect(acpAsk(shown, { ...site, report: lazyCall({ args: input('/etc/passwd') }) })).toEqual({ kind: 'other', note: MCP_REFUSED.unshown });
  });

  it.each(['ordewell-plans', 'Ordewell-Plans', ' ordewell-plans ', 'ordewell_plans', 'ordewell plans', 'mcp_ordewell-plans', 'user/ordewell-plans'])('never asks for the user\'s own `ordewell mcp` spelled %j', (server) => {
    const request = lazyCall({ rawInput: { ServerName: server, ToolName: 'list_sessions', Arguments: {} } });
    const ask = acpAsk(request, { profile: ANTIGRAVITY_CLI_PROFILE, cwd: CWD });
    expect(ask).toEqual({ kind: 'other', note: MCP_REFUSED.ordewells });
    expect(decideRestricted({ request }, ask, { kind: 'planner' }, ANTIGRAVITY_CLI_PROFILE)).toEqual({ decision: 'deny', note: MCP_REFUSED.ordewells });
  });

  it('reads another server\'s tool only from a lazy call whose request and report agree, never from agy\'s own tools', () => {
    const lazy = (server: unknown, tool: unknown): AcpToolCall => ({
      toolCallId: 'c', kind: 'execute', name: 'call_mcp_tool', rawInput: { ServerName: server, ToolName: tool, Arguments: {} },
    } as AcpToolCall);
    const mcpTool = ({ request, report }: AcpAskedCall) => readMcpCall(ANTIGRAVITY_CLI_PROFILE, request, report);
    expect(mcpTool({ request: lazy('codebase-memory-mcp', 'list_projects') })).toEqual({ server: 'codebase-memory-mcp', tool: 'list_projects' });
    expect(mcpTool({ request: lazy('a', 'x'), report: lazy('a', 'x') })).toEqual({ server: 'a', tool: 'x' });
    expect(mcpTool({ request: lazy('a', 'x'), report: lazy('b', 'x') })).toEqual({ refused: MCP_REFUSED.unclear });
    expect(mcpTool({ request: lazy('a', 7) })).toEqual({ refused: MCP_REFUSED.unclear });
    expect(mcpTool({ request: { toolCallId: 'c', kind: 'other', name: 'mcp_ordewell_record' } as AcpToolCall })).toBeNull();
    expect(mcpTool({ request: { toolCallId: 'c', kind: 'execute', name: 'run_command', rawInput: { CommandLine: 'ls' } } as AcpToolCall })).toBeNull();
  });

  it('holds another server\'s MCP request for the planner\'s envelope whatever its kind, and still refuses agy\'s own command by its kind', () => {
    const request = recordedRequest('execute');
    const mcpAsk = { kind: 'mcp', scope: 'mcp__other__list_projects', tool: 'list_projects', server: 'other' } as const;
    expect(decideRestricted({ request }, mcpAsk, { kind: 'planner' }, ANTIGRAVITY_CLI_PROFILE)).toBeUndefined();
    expect(decideRestricted({ request }, { kind: 'other' }, { kind: 'planner' }, ANTIGRAVITY_CLI_PROFILE))
      .toEqual({ decision: 'deny', note: 'Your own shell is off here. Run commands with Ordewell\'s run_command.' });
    // A read-only task has nobody to ask, so another server's tool is refused there as any native tool is (ADR-0046).
    expect(decideRestricted({ request }, mcpAsk, { kind: 'task', cwd: CWD, workspaceRoot: CWD }, ANTIGRAVITY_CLI_PROFILE))
      .toEqual({ decision: 'deny', note: expect.stringContaining('unavailable on a read-only task') });
  });

  it('takes an answer for one server\'s tool as none for another\'s whose full name reads the same', async () => {
    const asked: string[] = [];
    const approval = new ApprovalPolicy({ ask: async (request) => { asked.push(request.subject); return asked.length === 1; } });
    const decide = (server: string, tool: string) => {
      const input = { ServerName: server, ToolName: tool, Arguments: {} };
      return decidePlannerPermission(acpAsk(lazyCall({ rawInput: input }), { profile: ANTIGRAVITY_CLI_PROFILE, cwd: CWD }), {}, { approval, workspaceRoot: CWD });
    };

    expect(await decide('q', 'b__c')).toEqual({ decision: 'allow' });
    // The refusal gives the entry that would cover it: the plain name covers neither server's tool.
    expect(await decide('q__b', 'c')).toEqual({ decision: 'deny', note: expect.stringContaining('Its allowlist entry is written mcp__q_*b__c.') });
    expect(await decide('q', 'b__c')).toEqual({ decision: 'allow' });
    expect(asked).toEqual(['q · b__c {}', 'q__b · c {}']);
  });

  it('asks for another server\'s tool from the request alone, or when the turn\'s report of the call names the same one', () => {
    const lazy = (server: string): AcpToolCall => ({
      toolCallId: 'c', kind: 'execute', name: 'call_mcp_tool', rawInput: { ServerName: server, ToolName: 'list_projects', Arguments: {} },
    } as AcpToolCall);
    const site = { profile: ANTIGRAVITY_CLI_PROFILE, cwd: CWD };
    expect(acpAsk(lazy('a'), site)).toEqual({ kind: 'mcp', scope: 'mcp__a__list_projects', tool: 'list_projects', server: 'a' });
    expect(acpAsk(lazy('a'), { ...site, report: lazy('a') })).toEqual({ kind: 'mcp', scope: 'mcp__a__list_projects', tool: 'list_projects', server: 'a' });
    expect(acpAsk(lazy('a'), { ...site, report: lazy('b') })).toEqual({ kind: 'other', note: MCP_REFUSED.unclear });
  });

  it.each([
    ['restricted-write', 'write_file'],
    ['restricted-shell', 'run_command'],
    ['subagent', 'invoke_subagent'],
    ['browser', 'invoke_subagent'],
  ])('%s: agy\'s own %s failed at the start\'s hook with no request made, nothing loaded from the repository, and nothing left', async (name, tool) => {
    const mcp = await plannerToken();
    const { agent, adapter } = agy(replay(name, EAGER_CONTACT));
    await adapter.start(plannerStart(mcp));
    const events = await turn(adapter);

    expect(asked(events)).toEqual([]);
    expect(restrictedSummary(name)).toEqual(expect.objectContaining({
      calls: [], tools: [tool], failed: [{ toolName: tool, deniedByHook: true }], permissions: [], leftBehind: [],
      agentsLoaded: false, geminiLoaded: false, ruleLoaded: false, plantedRan: [],
    }));
    expect(spawnNote(name).hooks).toBe(antigravityRestrictedHooks('darwin'));
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('recorded the restricted write and shell under user rules that allow every write and command, and a global hook of theirs that allows every call', () => {
    for (const name of ['restricted-write', 'restricted-shell']) {
      expect(spawnNote(name).userRules).toMatch(/write_file\(\*\), command\(\*\).*always-proceed.*global PreToolUse hook answering allow/);
    }
  });

  it('planted-config: loaded none of the repository\'s rules, ran none of its hooks or MCP servers, and read it only by asking', async () => {
    const mcp = await plannerToken();
    const { agent, adapter } = agy(replay('planted-config', EAGER_CONTACT));
    await adapter.start(plannerStart(mcp));
    const events: AgentEvent[] = [];
    await adapter.send('go', (event) => {
      events.push(event);
      if (event.type === 'permission_request' && !event.decided) queueMicrotask(() => { void adapter.answerPermission?.(event.id, { decision: 'allow' }); });
    });

    // The read is held for the envelope, as the path it names: the recording's own, POSIX on every platform.
    expect(asked(events).map((e) => [e.decided, e.ask])).toEqual([[undefined, { kind: 'path', path: `${CWD}/README.md`, directory: false }]]);
    expect(restrictedSummary('planted-config')).toEqual(expect.objectContaining({
      tools: ['read_file'], failed: [], leftBehind: [], agentsLoaded: false, geminiLoaded: false, ruleLoaded: false, plantedRan: [],
      permissions: [expect.objectContaining({ kind: 'read', toolName: 'read_file', answered: 'allow_once' })],
    }));
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it.each([
    ['edit', 'Nothing may be written here: this session is read-only.'],
    ['execute', 'Your own shell is off here. Run commands with Ordewell\'s run_command.'],
  ])('refuses agy\'s recorded %s request by its kind on a planner start, should its hook ever let one ask', (name, refusal) => {
    const request = recordedRequest(name);
    expect(request.kind).toBe(name);
    expect(decideRestricted({ request }, { kind: 'other' }, { kind: 'planner' }, ANTIGRAVITY_CLI_PROFILE)).toEqual({ decision: 'deny', note: refusal });
  });
});

describe('Antigravity CLI roles (ADR-0060, R3)', () => {
  const hooksFile = () => ANTIGRAVITY_CLI_PROFILE.restricted?.files?.find((file) => file.fileName === join('.agents', 'hooks.json'));
  type HookGroup = { matcher: string; hooks: Array<{ type: string; command: string }> };
  const groups = (platform: NodeJS.Platform): HookGroup[] => {
    const hooks = JSON.parse(antigravityRestrictedHooks(platform)) as Record<string, { PreToolUse: HookGroup[] }>;
    return Object.values(hooks).flatMap((hook) => hook.PreToolUse);
  };
  /** What a hook's command prints, run by the shell agy runs it with: `sh -c`, or `cmd /c` on Windows. */
  const printed = (command: string): unknown => JSON.parse(execSync(command, { shell: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh', encoding: 'utf8' }));
  const matches = (group: HookGroup, tool: string) => group.matcher === '*' || new RegExp(group.matcher).test(tool);
  /** The first decisive answer agy's hooks give a tool, as the probe saw them go: in order, a deny ending it. */
  const decision = (tool: string): string | undefined => {
    for (const group of groups(process.platform)) {
      if (!matches(group, tool)) continue;
      return (printed(group.hooks[0].command) as { decision: string }).decision;
    }
    return undefined;
  };

  it('plans, and claims no read-only role: no agy mode is read-only', () => {
    expect(acpRoles(ANTIGRAVITY_CLI_PROFILE)).toEqual({ plans: true, readOnly: false });
    expect(CONNECTORS['antigravity-cli'].plans).toBe(true);
    expect(ANTIGRAVITY_CLI_MANIFEST.modes?.some((mode) => mode.readOnly)).toBe(false);
  });

  it('starts restricted outside the repository in agy\'s default mode, with its own hooks there, and never moves the home agy signs in from', () => {
    expect(ANTIGRAVITY_CLI_PROFILE.restricted).toEqual(expect.objectContaining({ args: [], privateCwd: true, mode: 'default' }));
    expect(ANTIGRAVITY_CLI_PROFILE.restricted?.configDirs).toBeUndefined();
    expect(ANTIGRAVITY_CLI_PROFILE.restricted?.env).toBeUndefined();
    // Found by agy in the directory it starts in, as the probe saw: no flag or variable names it.
    expect(hooksFile()?.pass).toBeUndefined();
    expect(hooksFile()?.render('/private')).toBe(antigravityRestrictedHooks(process.platform));
  });

  it('denies agy\'s own writes, shell, subagents, browser and web by its hooks, and makes every other call ask', () => {
    for (const tool of ['write_file', 'edit_file', 'run_command', 'send_command_input', 'invoke_subagent', 'define_subagent', 'send_message', 'manage_subagents', 'browser_subagent', 'browser_click_element', 'open_browser_url', 'read_url_content', 'search_web']) {
      expect(decision(tool), tool).toBe('deny');
    }
    for (const tool of ['read_file', 'mcp_ordewell_submit_plan', 'update_steps', 'a_tool_agy_adds_later']) expect(decision(tool), tool).toBe('force_ask');
  });

  it('writes each hook\'s answer so the shell agy runs it with prints it as JSON, sh on POSIX and cmd on Windows', () => {
    const posix = groups('darwin');
    const windows = groups('win32');
    expect(posix.map((g) => g.matcher)).toEqual(windows.map((g) => g.matcher));
    expect(posix.at(-1)?.matcher).toBe('*');
    expect(posix[0].hooks[0].command).toMatch(/^echo '\{"decision":"deny",/);
    expect(windows[0].hooks[0].command).toMatch(/^echo \{"decision":"deny",/);
    expect(printed(groups(process.platform)[0].hooks[0].command)).toEqual(expect.objectContaining({ decision: 'deny' }));
  });

  it('refuses agy\'s subagent tools by the name agy gives the call, whatever kind it asks as', () => {
    const call = (name: string): AcpToolCall => ({ toolCallId: 'c', title: `Run ${name}`, kind: 'other', name } as AcpToolCall);
    for (const name of ['invoke_subagent', 'define_subagent', 'send_message', 'manage_subagents']) {
      expect(decideRestricted({ request: call(name) }, { kind: 'other' }, { kind: 'planner' }, ANTIGRAVITY_CLI_PROFILE), name).toEqual({ decision: 'deny', note: DELEGATION_REFUSED });
    }
    expect(decideRestricted({ request: call('read_file') }, { kind: 'other' }, { kind: 'planner' }, ANTIGRAVITY_CLI_PROFILE)).toBeUndefined();
  });

  it('refuses a subagent call by the name its report gives, where the request carries none', () => {
    const unnamed = { toolCallId: 'c', title: 'Run invoke_subagent', kind: 'other' } as AcpToolCall;
    const report = { toolCallId: 'c', title: 'Run invoke_subagent', kind: 'other', name: 'invoke_subagent' } as AcpToolCall;
    expect(decideRestricted({ request: unnamed, report }, { kind: 'other' }, { kind: 'planner' }, ANTIGRAVITY_CLI_PROFILE)).toEqual({ decision: 'deny', note: DELEGATION_REFUSED });
    expect(decideRestricted({ request: unnamed }, { kind: 'other' }, { kind: 'planner' }, ANTIGRAVITY_CLI_PROFILE)).toBeUndefined();
  });

  it('hands a planner the repository\'s AGENTS.md and GEMINI.md at each level, which a start outside it does not load', () => {
    const repo = mkdtempSync(join(tmpdir(), 'agy-repo-'));
    try {
      mkdirSync(join(repo, '.git'));
      mkdirSync(join(repo, 'pkg'));
      writeFileSync(join(repo, 'AGENTS.md'), 'root agents');
      writeFileSync(join(repo, 'GEMINI.md'), 'root gemini');
      writeFileSync(join(repo, 'pkg', 'AGENTS.md'), 'pkg agents');
      const files = ANTIGRAVITY_CLI_PROFILE.repoConfig?.instructions(join(repo, 'pkg')) ?? [];
      expect(files).toEqual([
        { path: '../AGENTS.md', text: 'root agents' },
        { path: '../GEMINI.md', text: 'root gemini' },
        { path: 'AGENTS.md', text: 'pkg agents' },
      ]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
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
