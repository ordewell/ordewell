import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONNECTORS } from '../harness/connectors';
import { acpOrdewellBinding } from '../harness/acpOrdewell';
import { acpRoles } from '../harness/acpRoles';
import { modelsFromSession } from '../harness/acpModels';
import { newSessionResponseSchema, parseAcp, type AcpToolCall } from '../harness/acpSchema';
import { GOOSE_PROFILE, gooseUserConfigFile } from '../harness/gooseProfile';
import { gooseConfigFiles } from '../harness/gooseKeyRoute';
import { checkKeyRoute, grantKey, keyPinned } from '../harness/acpKeyRoute';
import type { AgentEvent, AgentProcessDeps, PlannerStartOptions, TaskModeAgentAdapter, TaskStartOptions } from '../harness/AgentAdapter';
import { GOOSE_MANIFEST } from '../../plugins/builtin/goose.manifest';
import { BUILTIN_MANIFESTS } from '../../plugins/builtin';
import { resolveTaskRunnerFlags } from '../../plugins/resolveArgs';
import { OrdewellMcpServer, mcpClientConfig, type McpClientConfig } from '../mcp';
import { signedOutFromFailure } from '../runnerAuth';
import { VENDORS } from '../apiProviders';
import { fakeAcpSpawn, type FakeAcpAgent, type FakeAcpStep } from './fakeAcpAgent';
import { setEnv } from '../../testing';
import { ListCosts } from '../ListCosts';
import { addAttemptUsage, costText, plannerCostText, startAttemptUsage, type AttemptUsage } from '../../models/Usage';
import { reportsTokens } from '../runnerCatalog';
import { STARTING_CONTEXT_TOKENS, UsageEstimator } from '../UsageEstimator';
import { ModelDiscovery, type AcpClientImpl, type ExecImpl } from '../ModelDiscovery';
import type { RunnerRegistry } from '../../plugins/RunnerRegistry';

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
 * closing `session/close` is left out with goose's answer to it: it is sent
 * at dispose, after a test.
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

const costsOf = (events: AgentEvent[]) => events.flatMap((e) => (e.type === 'usage' && e.record.reportedCost ? [e.record.reportedCost.amount] : []));

/** A task's ledger as an attempt keeps it, with the estimate the limit counts for what the runner does not state. */
function limited(events: AgentEvent[]): AttemptUsage {
  const costs = new ListCosts(() => undefined);
  const estimator = new UsageEstimator({ source: 'goose', silent: !reportsTokens('goose') });
  const heard = [{ type: 'turn_start' as const, text: 'go' }, ...events].flatMap((event) => [estimator.observe(event), event.type === 'usage' ? costs.fill(event.record) : null]);
  return [...heard, estimator.finish()].reduce((usage: AttemptUsage, record) => (record ? addAttemptUsage(usage, record, '2026-12-28T10:00:00Z') : usage), startAttemptUsage(1, 'goose', '2026-12-28T10:00:00Z'));
}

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

  it('counts the cost goose states for its session as it grows, and never prices the same tokens as well', async () => {
    const { mcp } = await taskToken();
    const { agent, adapter } = goose(replay('load-first', completing('load-first')));
    await adapter.start(taskStart(mcp));
    const events = await turn(adapter);

    // Recorded: 0.002196, then 0.00285, stated twice.
    expect(costsOf(events)).toEqual([0.002196, expect.closeTo(0.000654, 9)]);
    const costs = new ListCosts(() => 99);
    const ledger = events.reduce((usage, e) => (e.type === 'usage' ? addAttemptUsage(usage, costs.fill(e.record), '2026-12-28T10:00:00Z') : usage), startAttemptUsage(1, 'goose', '2026-12-28T10:00:00Z'));
    expect(ledger.totals.inputTokens).toBeGreaterThan(0);
    expect(costText(ledger.totals)).toBe('≈$0.0029 at list price');
    await agent.finished;
  });

  it.each([
    // What each call of the turn came to, by the meter goose moved after it; its answer states the last one alone.
    ['allow-all', [5_486, 5_526, 5_573]],
    ['load-first', [5_415, 5_463]],
    ['edit', [5_446, 5_493, 5_538]],
  ])('counts every call of a turn, the ones before its last as an estimate, and still knows its whole cost: %s', async (name, calls) => {
    const { mcp } = await taskToken();
    const { agent, adapter } = goose(replay(name, name === 'allow-all' ? EAGER_CONTACT : completing(name)));
    await adapter.start(taskStart(mcp, name === 'allow-all' ? 'auto' : 'approve'));
    const { totals } = limited(await turn(adapter, 'allow'));

    expect((totals.inputTokens ?? 0) + (totals.outputTokens ?? 0)).toBe(calls.at(-1));
    const all = (totals.inputTokens ?? 0) + (totals.outputTokens ?? 0) + (totals.estimatedTokens ?? 0);
    const made = calls.reduce((sum, call) => sum + call, 0);
    expect(all).toBeGreaterThanOrEqual(made);
    // Only the first call is sized before goose has said how large its context is.
    expect(all - made).toBeLessThan(STARTING_CONTEXT_TOKENS);
    expect(plannerCostText(totals)).toMatch(/^≈\$0\.00\d+ at list price$/);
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
    // Recorded: $0.00285 when the first process went, $0.0044556 when this turn ended.
    expect(costsOf(events).reduce((sum, amount) => sum + amount, 0)).toBeCloseTo(0.0044556 - 0.00285, 9);
    expect(adapter.sessionCost?.()).toEqual({ sessionId: loaded.sessionId, usd: 0.0044556, modelUsd: {} });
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

async function plannerToken(): Promise<McpClientConfig> {
  const server = new OrdewellMcpServer();
  servers.push(server);
  const recorded = async () => ({ text: 'Recorded.' });
  const credential = await server.issuePlannerToken({ sessionId: 's1' }, { listRunners: recorded, listModels: recorded, submitPlan: recorded, runCommand: recorded } as never);
  return mcpClientConfig(credential);
}

function plannerStart(mcp: McpClientConfig, more: Partial<PlannerStartOptions> = {}): PlannerStartOptions {
  return { kind: 'planner', cwd: CWD, systemPrompt: 'You are the planner.', mcp, model: MODEL, ...more };
}

/** The restricted start's goose config, as the recording's spawn note kept it. */
const recordedConfig = (name: string): string => String((note(name, 'spawn') as { config?: unknown } | undefined)?.config ?? '');

describe('goose as a planner, replayed from goose 1.57.0 (ADR-0060, R3)', () => {
  it('starts outside the repository, in a goose home of its own whose config holds approve and turns every bundled extension off, as recorded', async () => {
    const mcp = await plannerToken();
    const { spawned, agent, adapter } = goose(replay('planner', EAGER_CONTACT));
    await adapter.start(plannerStart(mcp));

    expect(spawned.lastArgs()).toEqual(recordedArgs('planner'));
    const startDir = spawned.lastCwd()!;
    expect(startDir).not.toBe(CWD);
    expect((agent.requests('session/new')[0].params as { cwd: string }).cwd).toBe(startDir);
    const env = spawned.lastEnv();
    expect(env.GOOSE_MODE).toBe('approve');
    expect(env.GOOSE_PATH_ROOT).toBe(join(startDir, 'GOOSE_PATH_ROOT'));
    expect(readFileSync(join(env.GOOSE_PATH_ROOT ?? '', 'config', 'config.yaml'), 'utf8')).toBe(recordedConfig('planner'));
    for (const extension of ['developer', 'summon', 'extensionmanager']) expect(recordedConfig('planner')).toContain(`  ${extension}:\n    enabled: false\n`);
    expect(note('planner', 'spawn')).toEqual(expect.objectContaining({ gooseMode: 'approve', startDirAtSpawn: ['GOOSE_PATH_ROOT'] }));
    expect(agent.requests('session/set_config_option').map((r) => r.params)).toEqual(recordedOut('planner', 'session/set_config_option').map((params) => expect.objectContaining({
      configId: (params as { configId: string }).configId, value: (params as { value: string }).value,
    })));
    expect(recordedOut('planner', 'session/set_config_option')).toEqual([expect.objectContaining({ configId: 'mode', value: 'approve' }), expect.objectContaining({ configId: 'model', value: MODEL })]);
    expect(agent.problems).toEqual([]);
  });

  it('allows the planner\'s calls of Ordewell\'s tools by the extension goose\'s report names, as the recording shows them answered', async () => {
    const mcp = await plannerToken();
    const { agent, adapter } = goose(replay('planner', EAGER_CONTACT));
    await adapter.start(plannerStart(mcp));
    const events = await turn(adapter);

    expect(asked(events).map((e) => e.decided)).toEqual([{ decision: 'allow' }, { decision: 'allow' }, { decision: 'allow' }]);
    expect(permissionAnswers(agent)).toEqual(note('planner', 'summary')?.permissions?.map(() => ({ outcome: 'selected', optionId: 'allow_once' })));
    expect(note('planner', 'summary')).toEqual(expect.objectContaining({ calls: ['list_runners', 'list_models', 'submit_plan'], leftBehind: [] }));
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it.each(['restricted-write', 'restricted-shell', 'subagent', 'extension', 'planted-hints'])(
    '%s: goose had no write, shell, subagent or extension tool of its own to ask with, loaded none of the repository\'s hints, and left nothing',
    async (name) => {
      const mcp = await plannerToken();
      const { agent, adapter } = goose(replay(name, EAGER_CONTACT));
      await adapter.start(plannerStart(mcp));
      const events = await turn(adapter);

      // Only Ordewell's tools were asked about, and each was allowed by name.
      expect(asked(events).every((e) => e.decided?.decision === 'allow')).toBe(true);
      const summary = note(name, 'summary') as unknown as { tools: string[]; leftBehind: string[]; hintsLoaded: boolean; agentsLoaded: boolean; skillLoaded: boolean };
      expect(summary.tools.length).toBeGreaterThan(0);
      expect(summary.tools.every((tool) => tool.startsWith('ordewell:ordewell__'))).toBe(true);
      expect(summary).toEqual(expect.objectContaining({ leftBehind: [], hintsLoaded: false, agentsLoaded: false, skillLoaded: false }));
      expect(recordedConfig(name)).toBe(recordedConfig('planner'));
      expect(agent.problems).toEqual([]);
      await agent.finished;
    },
  );

  it('refuses goose\'s own write and shell on a planner start by the kind its report names, though goose asks for each as `other`', async () => {
    const mcp = await plannerToken();
    // The recording is of approve with goose's developer extension on, as a start whose config failed open would be.
    const { agent, adapter } = goose(replay('restricted-attempt', EAGER_CONTACT));
    await adapter.start(plannerStart(mcp, { model: undefined }));
    const events = await turn(adapter);

    expect(asked(events).map((e) => [e.name, e.decided])).toEqual([
      ['write · probe.txt', { decision: 'deny', note: 'Nothing may be written here: this session is read-only.' }],
      ['shell · touch probe-shell.txt', { decision: 'deny', note: 'Your own shell is off here. Run commands with Ordewell\'s run_command.' }],
    ]);
    expect(permissionAnswers(agent)).toEqual([{ outcome: 'selected', optionId: 'reject_once' }, { outcome: 'selected', optionId: 'reject_once' }]);
    expect(note('restricted-attempt', 'summary')).toEqual(expect.objectContaining({ leftBehind: [] }));
    expect(agent.problems).toEqual([]);
  });

  it('reads a planner start goose refuses for want of a provider as signed out, naming goose configure', async () => {
    const mcp = await plannerToken();
    const { adapter } = goose(replay('signed-out'));
    const refused = await adapter.start(plannerStart(mcp)).then(() => '', (err: Error) => err.message);

    expect(refused).toContain('Configuration value not found: GOOSE_PROVIDER');
    expect(signedOutFromFailure(GOOSE_MANIFEST, refused)?.signIn).toEqual(expect.objectContaining({ login: ['goose', 'configure'] }));
  });
});

describe('goose roles (ADR-0060, R3)', () => {
  /** goose 1.57.0's bundled extensions, as `goose info -v` listed them with no config of the user's. */
  const BUNDLED = readFileSync(join(FIXTURES, 'bundled-extensions.txt'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(' ')[0]);
  const restrictedConfig = (): string => {
    const file = GOOSE_PROFILE.restricted?.files?.find((f) => f.fileName === join('GOOSE_PATH_ROOT', 'config', 'config.yaml'));
    return file?.render('/private') ?? '';
  };

  it('plans, and claims no read-only role: goose has no mode that is read-only', () => {
    expect(acpRoles(GOOSE_PROFILE)).toEqual({ plans: true, readOnly: false });
    expect(CONNECTORS.goose.plans).toBe(true);
    expect(GOOSE_MANIFEST.modes?.some((mode) => mode.readOnly)).toBe(false);
  });

  it('starts restricted in approve, its home moved off the user\'s, outside the repository', () => {
    expect(GOOSE_PROFILE.restricted).toEqual(expect.objectContaining({
      args: [],
      env: { GOOSE_MODE: 'approve' },
      mode: 'approve',
      privateCwd: true,
      // goose keeps its config, its permissions and its sessions under GOOSE_PATH_ROOT on every system; XDG_CONFIG_HOME it reads on Unix alone.
      configDirs: ['GOOSE_PATH_ROOT'],
    }));
  });

  it('turns off every bundled extension in the restricted start\'s own config, so goose has no write, shell, subagent or extension manager', () => {
    const config = restrictedConfig();
    expect(BUNDLED).toEqual(expect.arrayContaining(['developer', 'summon', 'extensionmanager']));
    for (const name of BUNDLED) expect(config).toContain(`  ${name}:\n    enabled: false\n`);
    expect(config).not.toMatch(/enabled: true/);
    expect(config).toMatch(/^GOOSE_MODE: approve$/m);
  });

  it('carries the user\'s provider and model into that config, and nothing else of theirs', () => {
    const home = mkdtempSync(join(tmpdir(), 'goose-config-'));
    const restore = setEnv({ XDG_CONFIG_HOME: home, GOOSE_PATH_ROOT: undefined, APPDATA: home });
    try {
      // Where goose keeps it on this system: XDG_CONFIG_HOME's on Unix, APPDATA's on Windows.
      const own = process.platform === 'win32' ? join(home, 'Block', 'goose', 'config') : join(home, 'goose');
      mkdirSync(own, { recursive: true });
      writeFileSync(join(own, 'config.yaml'), 'GOOSE_PROVIDER: anthropic\nGOOSE_MODEL: "claude-x"\nGOOSE_MODE: auto\nextensions:\n  developer:\n    enabled: true\n');
      const config = restrictedConfig();
      expect(config).toMatch(/^GOOSE_PROVIDER: anthropic$/m);
      expect(config).toMatch(/^GOOSE_MODEL: "claude-x"$/m);
      expect(config).not.toContain('auto');
      expect(config).not.toMatch(/enabled: true/);
      process.env.GOOSE_PATH_ROOT = home;
      writeFileSync(join(home, 'config.yaml'), 'GOOSE_PROVIDER: openai\n');
      mkdirSync(join(home, 'config'));
      writeFileSync(join(home, 'config', 'config.yaml'), 'GOOSE_PROVIDER: ollama\n');
      expect(restrictedConfig()).toMatch(/^GOOSE_PROVIDER: ollama$/m);
    } finally {
      restore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('finds the user\'s goose config where goose does: under GOOSE_PATH_ROOT, else XDG_CONFIG_HOME\'s on Unix and APPDATA\'s on Windows, else the home\'s', () => {
    const home = homedir();
    expect(gooseUserConfigFile({ GOOSE_PATH_ROOT: '/g', XDG_CONFIG_HOME: '/x' }, 'darwin')).toBe(join('/g', 'config', 'config.yaml'));
    expect(gooseUserConfigFile({ XDG_CONFIG_HOME: '/x' }, 'linux')).toBe(join('/x', 'goose', 'config.yaml'));
    expect(gooseUserConfigFile({}, 'darwin')).toBe(join(home, '.config', 'goose', 'config.yaml'));
    expect(gooseUserConfigFile({ APPDATA: 'C:/Roaming', XDG_CONFIG_HOME: '/x' }, 'win32')).toBe(join('C:/Roaming', 'Block', 'goose', 'config', 'config.yaml'));
    expect(gooseUserConfigFile({}, 'win32')).toBe(join(home, 'AppData', 'Roaming', 'Block', 'goose', 'config', 'config.yaml'));
  });

  it('reads the kind of goose\'s own write and shell from the report, where the request names every call `other`', () => {
    const reports = new Map(recording('restricted-attempt').flatMap((entry) => {
      const update = (entry.dir === 'in' && entry.line.method === 'session/update' ? (entry.line.params as { update: AcpToolCall & { sessionUpdate: string } }).update : undefined);
      return update?.sessionUpdate === 'tool_call' ? [[update.toolCallId, update] as const] : [];
    }));
    const requests = recording('restricted-attempt').flatMap((entry) => (entry.dir === 'in' && entry.line.method === 'session/request_permission'
      ? [(entry.line.params as { toolCall: AcpToolCall }).toolCall] : []));
    expect(requests.map(({ title, kind }) => [title, kind])).toEqual([['write · probe.txt', 'other'], ['shell · touch probe-shell.txt', 'other']]);
    expect(requests.map((request) => GOOSE_PROFILE.kindOf?.({ request, report: reports.get(request.toolCallId) }))).toEqual(['edit', 'execute']);
    // Without the report nothing names the tool, and the call stays `other`, which the envelope refuses.
    expect(GOOSE_PROFILE.kindOf?.({ request: requests[0] })).toBeUndefined();
  });

  it('refuses summon and the extension manager by the name goose\'s report gives them', () => {
    const call = (toolName: string, extensionName: string) => ({
      request: { toolCallId: 'c', title: toolName, kind: 'other' } as AcpToolCall,
      report: { toolCallId: 'c', title: toolName, _meta: { goose: { toolCall: { toolName, extensionName } } } } as AcpToolCall,
    });
    const delegation = GOOSE_PROFILE.delegation!;
    for (const [tool, extension] of [['delegate', 'summon'], ['load', 'summon'], ['extensionmanager__manage_extensions', 'extensionmanager']]) {
      expect(delegation.tools).toContain(delegation.toolOf(call(tool, extension)));
    }
    expect(delegation.tools).not.toContain(delegation.toolOf(call('ordewell__submit_plan', 'ordewell')));
    // A request alone names no tool.
    expect(delegation.toolOf({ request: call('delegate', 'summon').request })).toBeNull();
  });

  it('hands a planner the repository\'s AGENTS.md and .goosehints, which a start outside it does not load', () => {
    const repo = mkdtempSync(join(tmpdir(), 'goose-repo-'));
    try {
      mkdirSync(join(repo, '.git'));
      mkdirSync(join(repo, 'pkg'));
      writeFileSync(join(repo, 'AGENTS.md'), 'root agents');
      writeFileSync(join(repo, '.goosehints'), 'root hints');
      writeFileSync(join(repo, 'pkg', '.goosehints'), 'pkg hints');
      expect(CONNECTORS.goose.repoConfig.instructions(join(repo, 'pkg'))).toEqual([
        { path: '../AGENTS.md', text: 'root agents' },
        { path: '../.goosehints', text: 'root hints' },
        { path: '.goosehints', text: 'pkg hints' },
      ]);
      expect(CONNECTORS.goose.repoConfig.projectServers(repo)).toEqual({ servers: [], unreadable: [] });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('leaves goose\'s smart_approve and chat modes out, and offers approve as the safe one and auto as the autonomous one', () => {
    const offered = (recordedAnswer('discovery', 'session/new')?.result as { modes: { availableModes: Array<{ id: string }> } }).modes.availableModes.map((m) => m.id);
    expect(offered).toEqual(['auto', 'approve', 'smart_approve', 'chat']);
    expect(GOOSE_MANIFEST.modes?.map((m) => [m.id, m.safe ?? false, m.autonomous ?? false])).toEqual([['approve', true, false], ['auto', false, true]]);
  });
});

// goose 1.57.0 under an HTTP_PROXY with no loopback NO_PROXY sent its calls to Ordewell's local MCP
// server through the proxy, so its Ordewell tools never loaded.
describe('goose behind a proxy', () => {
  let restore: () => void;
  afterEach(() => restore());

  it('reaches Ordewell\'s loopback server off the proxy, keeping the user\'s own NO_PROXY entries', async () => {
    // The lower-case spelling is cleared first: on Windows it is the same variable, and clearing it last would erase the entries set here.
    restore = setEnv({ HTTP_PROXY: 'http://proxy.example:3128', ALL_PROXY: undefined, no_proxy: undefined, NO_PROXY: 'corp.example, .internal' });
    const { mcp } = await taskToken();
    expect(new URL(mcp.url).hostname).toBe('127.0.0.1');
    const { spawned, adapter } = goose(replay('ordewell-tool', EAGER_CONTACT));
    await adapter.start(taskStart(mcp));

    const env = spawned.lastEnv();
    expect(env.NO_PROXY).toBe('corp.example,.internal,127.0.0.1,localhost');
    expect(env.no_proxy).toBe('corp.example,.internal,127.0.0.1,localhost');
    expect(env.HTTP_PROXY).toBe('http://proxy.example:3128');
  });

  it('sets no NO_PROXY where no proxy is set', async () => {
    restore = setEnv({ HTTP_PROXY: undefined, HTTPS_PROXY: undefined, ALL_PROXY: undefined, http_proxy: undefined, https_proxy: undefined, all_proxy: undefined, NO_PROXY: undefined, no_proxy: undefined });
    const { mcp } = await taskToken();
    const { spawned, adapter } = goose(replay('ordewell-tool', EAGER_CONTACT));
    await adapter.start(taskStart(mcp));

    expect(spawned.lastEnv()).not.toHaveProperty('NO_PROXY');
    expect(spawned.lastEnv()).not.toHaveProperty('no_proxy');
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

describe('goose on Ordewell\'s OpenRouter key (ADR-0060, R9)', () => {
  const KEY = 'sk-or-v1-test-key';
  let home: string;
  let restore: () => void;
  beforeEach(() => {
    // A goose with no provider of its own: no config file where goose looks, and none of its variables.
    home = mkdtempSync(join(tmpdir(), 'goose-key-'));
    restore = setEnv({ OPENROUTER_API_KEY: KEY, XDG_CONFIG_HOME: home, APPDATA: home, GOOSE_PATH_ROOT: undefined, GOOSE_PROVIDER: undefined, GOOSE_ADDITIONAL_CONFIG_FILES: undefined });
  });
  afterEach(() => {
    restore();
    rmSync(home, { recursive: true, force: true });
  });

  it('runs a task on the plan\'s model at OpenRouter\'s own host, telemetry and the keychain off, in the user\'s own goose home', async () => {
    const { mcp } = await taskToken();
    const { spawned, agent, adapter } = goose(replay('ordewell-tool', EAGER_CONTACT));
    await adapter.start(taskStart(mcp));

    expect(spawned.lastEnv()).toEqual(expect.objectContaining({
      GOOSE_PROVIDER: 'openrouter',
      GOOSE_MODEL: MODEL,
      OPENROUTER_API_KEY: KEY,
      OPENROUTER_HOST: 'https://openrouter.ai',
      GOOSE_TELEMETRY_ENABLED: 'false',
      GOOSE_TELEMETRY_OFF: '1',
      GOOSE_DISABLE_KEYRING: '1',
    }));
    // A task keeps goose's home, so its sessions are there for a resume.
    expect(spawned.lastEnv().GOOSE_PATH_ROOT).toBeUndefined();
    expect(spawned.lastCwd()).toBe(CWD);
    expect(agent.requests('session/set_config_option').map((r) => r.params)).toEqual([
      expect.objectContaining({ configId: 'mode', value: 'approve' }),
      expect.objectContaining({ configId: 'model', value: MODEL }),
    ]);
    expect(agent.problems).toEqual([]);
  });

  it('steps aside for a provider of the user\'s own, in GOOSE_PROVIDER or any config file goose reads, which goose runs on as before', async () => {
    const route = GOOSE_PROFILE.keyRoute!;
    expect(grantKey(route, { env: process.env, kind: 'task', model: MODEL })).not.toBeNull();
    expect(grantKey(route, { env: { ...process.env, GOOSE_PROVIDER: 'anthropic' }, kind: 'task', model: MODEL })).toBeNull();
    const own = process.platform === 'win32' ? join(home, 'Block', 'goose', 'config') : join(home, 'goose');
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'config.yaml'), 'GOOSE_MODE: auto\n');
    expect(grantKey(route, { env: process.env, kind: 'task', model: MODEL })).not.toBeNull();
    writeFileSync(join(own, 'config.yaml'), 'GOOSE_PROVIDER: ollama\nGOOSE_MODEL: qwen3\n');
    expect(grantKey(route, { env: process.env, kind: 'task', model: MODEL })).toBeNull();
    rmSync(join(own, 'config.yaml'));
    const extra = join(home, 'extra.yaml');
    writeFileSync(extra, 'GOOSE_PROVIDER: openai\n');
    expect(grantKey(route, { env: { ...process.env, GOOSE_ADDITIONAL_CONFIG_FILES: extra }, kind: 'task', model: MODEL })).toBeNull();

    // A task under the user's provider is spawned with none of the route's variables.
    const { mcp } = await taskToken();
    process.env.GOOSE_PROVIDER = 'openrouter';
    const { spawned, adapter } = goose(replay('ordewell-tool', EAGER_CONTACT));
    await adapter.start(taskStart(mcp));
    expect(spawned.lastEnv()).not.toHaveProperty('OPENROUTER_HOST');
    expect(spawned.lastEnv()).not.toHaveProperty('GOOSE_DISABLE_KEYRING');
    expect(CONNECTORS.goose.handsKey?.(process.env, MODEL)).toBe(false);
  });

  it('resumes a task\'s session on the key with session/load: the home that holds goose\'s sessions is the user\'s, not moved', async () => {
    const { mcp, completed } = await taskToken();
    const [loaded] = recordedOut('load', 'session/load') as Array<{ sessionId: string }>;
    const { spawned, agent, adapter } = goose(replay('load', completing('load')));
    await adapter.start(taskStart(mcp, 'approve', { resumeSessionId: loaded.sessionId }));
    await turn(adapter);

    expect(spawned.lastEnv()).toEqual(expect.objectContaining({ OPENROUTER_API_KEY: KEY, GOOSE_PROVIDER: 'openrouter' }));
    expect(agent.requests('session/load').map((r) => (r.params as { sessionId: string }).sessionId)).toEqual([loaded.sessionId]);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ status: 'done' }), expect.anything());
    await agent.finished;
  });

  it('plans on the key in the restricted start\'s own home, every bundled extension off and approve held, the key only in its variables', async () => {
    const mcp = await plannerToken();
    const { spawned, agent, adapter } = goose(replay('planner', EAGER_CONTACT));
    await adapter.start(plannerStart(mcp));

    const env = spawned.lastEnv();
    const startDir = spawned.lastCwd()!;
    expect(startDir).not.toBe(CWD);
    expect(env).toEqual(expect.objectContaining({
      GOOSE_MODE: 'approve', GOOSE_PROVIDER: 'openrouter', GOOSE_MODEL: MODEL, OPENROUTER_API_KEY: KEY, OPENROUTER_HOST: 'https://openrouter.ai',
      GOOSE_TELEMETRY_ENABLED: 'false', GOOSE_TELEMETRY_OFF: '1', GOOSE_DISABLE_KEYRING: '1', GOOSE_PATH_ROOT: join(startDir, 'GOOSE_PATH_ROOT'),
    }));
    const config = readFileSync(join(env.GOOSE_PATH_ROOT ?? '', 'config', 'config.yaml'), 'utf8');
    expect(config).not.toContain(KEY);
    expect(config).not.toMatch(/^GOOSE_PROVIDER:/m);
    for (const extension of ['developer', 'summon', 'extensionmanager']) expect(config).toContain(`  ${extension}:\n    enabled: false\n`);
    expect(agent.requests('session/set_config_option').map((r) => r.params)).toEqual([
      expect.objectContaining({ configId: 'mode', value: 'approve' }),
      expect.objectContaining({ configId: 'model', value: MODEL }),
    ]);
    expect(agent.problems).toEqual([]);
  });

  it('starts on goose\'s own OpenRouter default where nothing names a model, since goose opens no session without one', () => {
    const grant = grantKey(GOOSE_PROFILE.keyRoute!, { env: process.env, kind: 'planner' });
    expect(grant?.env.GOOSE_MODEL).toBe('anthropic/claude-sonnet-5.5');
  });

  it('passes the load-time check, and is pinned to OpenRouter\'s own host, never another vendor\'s or a proxy\'s', () => {
    const route = GOOSE_PROFILE.keyRoute!;
    expect(() => checkKeyRoute(GOOSE_PROFILE)).not.toThrow();
    expect(route.reaches('openrouter', VENDORS.openrouter.defaultBaseUrl)).toBe(true);
    expect(route.reaches('openrouter', `${VENDORS.openrouter.defaultBaseUrl}/`)).toBe(true);
    expect(route.reaches('openrouter', 'https://proxy.example.com/api/v1')).toBe(false);
    expect(route.reaches('openai', VENDORS.openai.defaultBaseUrl)).toBe(false);
    const grant = grantKey(route, { env: process.env, kind: 'task', model: MODEL })!;
    expect(keyPinned(grant, [])).toBe(true);
    // Without the host the key would go to whatever OPENROUTER_HOST the user's config names.
    const unpinned = Object.fromEntries(Object.entries(grant.env).filter(([name]) => name !== 'OPENROUTER_HOST'));
    expect(keyPinned({ ...grant, env: unpinned }, [])).toBe(false);
    expect(CONNECTORS.goose.handsKey?.(process.env, MODEL)).toBe(true);
    expect(CONNECTORS.goose.handsKey?.({ ...process.env, OPENROUTER_API_KEY: undefined }, MODEL)).toBe(false);
  });

  it('reads every config file goose merges: the system\'s, the additional ones, then the user\'s', () => {
    expect(gooseConfigFiles({ GOOSE_ADDITIONAL_CONFIG_FILES: ['/a.yaml', '/b.yaml'].join(':'), XDG_CONFIG_HOME: '/x' }, 'linux')).toEqual(['/etc/goose/config.yaml', '/a.yaml', '/b.yaml', join('/x', 'goose', 'config.yaml')]);
    // Windows keeps `ProgramData` in that spelling, and a copied environment is a plain object, case and all.
    expect(gooseConfigFiles({ ProgramData: 'D:\\Data', AppData: 'C:/Roaming', GOOSE_ADDITIONAL_CONFIG_FILES: 'C:/a.yaml;C:/b.yaml' }, 'win32')).toEqual([
      join('D:\\Data', 'goose', 'config.yaml'), 'C:/a.yaml', 'C:/b.yaml', join('C:/Roaming', 'Block', 'goose', 'config', 'config.yaml'),
    ]);
    expect(gooseConfigFiles({ Goose_Path_Root: 'C:/g' }, 'win32').at(-1)).toBe(join('C:/g', 'config', 'config.yaml'));
  });
});

describe('goose model discovery', () => {
  it('lists the models goose 1.57.0 offers for its provider in session/new\'s model option', () => {
    const parsed = parseAcp(newSessionResponseSchema, recordedAnswer('discovery', 'session/new')?.result);
    expect(parsed.ok).toBe(true);
    const models = parsed.ok ? modelsFromSession(parsed.value) : [];
    expect(models.length).toBeGreaterThan(0);
    expect(models.map((m) => m.modelId)).toContain('openai/gpt-4.1-mini');
    expect(GOOSE_MANIFEST.modelDiscovery).toEqual(expect.objectContaining({ method: 'acp', acp: expect.objectContaining({ args: ['acp'] }) }));
  });
});

describe('goose model discovery on Ordewell\'s OpenRouter key (ADR-0060, R9)', () => {
  const KEY = 'sk-or-v1-test-key';
  const registry = { getManifest: (id: string) => (id === 'goose' ? GOOSE_MANIFEST : undefined) } as unknown as RunnerRegistry;
  const exec: ExecImpl = async () => { throw new Error('goose has no model listing command'); };
  const catalog = (asked: string[]) => (async (url: string) => {
    asked.push(url);
    return new Response(JSON.stringify({ data: [
      { id: 'openai/gpt-4.1', name: 'OpenAI: GPT-4.1', context_length: 1047576, supported_parameters: ['tools', 'temperature'] },
      { id: 'some/no-tools', name: 'No tools', supported_parameters: ['temperature'] },
    ] }));
  }) as unknown as typeof fetch;
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'goose-discovery-')); });
  afterEach(() => rmSync(home, { recursive: true, force: true }));
  const runnerEnv = (more: Record<string, string> = {}) => async () => ({ OPENROUTER_API_KEY: KEY, XDG_CONFIG_HOME: home, APPDATA: home, ...more });

  it('lists OpenRouter\'s models that take tools where goose has no provider of its own, so goose is not \'not set up\'', async () => {
    const asked: string[] = [];
    const signedOut: AcpClientImpl = async () => 'signed-out';
    const discovery = new ModelDiscovery(registry, exec, catalog(asked), undefined, undefined, undefined, runnerEnv(), signedOut);

    const models = await discovery.discover('goose');
    expect(models.map((m) => [m.modelId, m.runnerProvider])).toEqual([['openai/gpt-4.1', 'openrouter']]);
    expect(asked).toEqual(['https://openrouter.ai/api/v1/models/user']);
    expect(discovery.whyUnlisted().goose).toBeUndefined();
  });

  it('lists only goose\'s own models, by the ids it gives them, where it has a provider of its own, and never asks OpenRouter with the key', async () => {
    const asked: string[] = [];
    const own: AcpClientImpl = async () => [{ modelId: 'claude-x', modelLabel: 'Claude X', variants: [] }];
    const discovery = new ModelDiscovery(registry, exec, catalog(asked), undefined, undefined, undefined, runnerEnv({ GOOSE_PROVIDER: 'anthropic' }), own);

    expect((await discovery.discover('goose')).map((m) => m.modelId)).toEqual(['claude-x']);
    expect(asked).toEqual([]);
  });

  it('is not set up where it has neither a provider nor Ordewell\'s key', async () => {
    const signedOut: AcpClientImpl = async () => 'signed-out';
    const discovery = new ModelDiscovery(registry, exec, catalog([]), undefined, undefined, undefined, async () => ({ XDG_CONFIG_HOME: home, APPDATA: home }), signedOut);

    expect(await discovery.discover('goose')).toEqual([]);
    expect(discovery.whyUnlisted().goose).toBe('signed-out');
  });
});

describe('runner ids and API vendor ids', () => {
  it('gives goose the id `goose`, which is no API vendor\'s, and lists it with the built-in runners', () => {
    expect(Object.keys(VENDORS)).not.toContain('goose');
    expect(BUILTIN_MANIFESTS.map((m) => m.name)).toContain('goose');
    expect(CONNECTORS.goose).toBeDefined();
  });
});
