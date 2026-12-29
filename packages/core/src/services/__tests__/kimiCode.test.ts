import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONNECTORS, createPlannerAdapter, createTaskAdapter } from '../harness/connectors';
import { addRunnerAccount } from '../RunnerAccounts';
import { homeEnv, setEnv } from '../../testEnv';
import { acpOrdewellBinding } from '../harness/acpOrdewell';
import { acpRoles } from '../harness/acpRoles';
import { modelsFromSession } from '../harness/acpModels';
import { newSessionResponseSchema, parseAcp, type AcpToolCall } from '../harness/acpSchema';
import { KIMI_CODE_PROFILE, KIMI_RESTRICTED_CONFIG } from '../harness/kimiProfile';
import { KIMI_ENV_MODEL, KIMI_KEY_ROUTE } from '../harness/kimiKeyRoute';
import type { AgentEvent, AgentProcessDeps, PlannerStartOptions, TaskModeAgentAdapter, TaskStartOptions } from '../harness/AgentAdapter';
import { KIMI_CODE_MANIFEST, KIMI_COMMUNITY_GUIDELINES, KIMI_SUBSCRIPTION_NOTICE } from '../../plugins/builtin/kimi-code.manifest';
import { BUILTIN_MANIFESTS } from '../../plugins/builtin';
import { resolveTaskRunnerFlags } from '../../plugins/resolveArgs';
import { OrdewellMcpServer, mcpClientConfig, type McpClientConfig } from '../mcp';
import { signedOutFromFailure } from '../runnerAuth';
import { VENDORS } from '../apiProviders';
import { claimRunnerFirstUseNotice } from '../RunnerFirstUseNotice';
import { fakeAcpSpawn, type FakeAcpAgent, type FakeAcpStep } from './fakeAcpAgent';
import type { FakeSpawnOptions } from './harnessTestKit';
import { AcpAdapter } from '../harness/AcpAdapter';
import type { AcpProfile } from '../harness/acpProfiles';

/**
 * The Kimi Code connector against Kimi Code 2.8.1 as it was recorded over ACP
 * (`fixtures/acp/kimi-code/`, OpenRouter `openai/gpt-4.1` on the key route):
 * each recording is replayed as the agent's side of the conversation, with
 * Ordewell's side live. `kimiLive.smoke.test.ts` made every recording through
 * Ordewell's own spawn and adapter, its key passed through a proxy that noted
 * where it went; each recording's summary note says what the run showed.
 */

const FIXTURES = join(__dirname, 'fixtures/acp/kimi-code');

/** Where each test's start puts the task, which the recordings name `{{CWD}}`. */
const CWD = '/repo';
/** A stand-in for the key Ordewell holds: the replays hand it as the recordings handed the real one. */
const KEY = 'sk-or-v1-replayed-not-a-key';
const OPENROUTER = 'https://openrouter.ai/api/v1';

type Line = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } };
interface RecordedPermission { title: string; kind: string | null; answered: string }
interface Summary {
  calls: string[];
  tools: string[];
  permissions: RecordedPermission[];
  leftBehind: string[];
  toolsOffered: string[];
  planted: Record<string, boolean>;
  network: { viaProxy: number; keyViaProxy: number; proxiedPaths: string[]; remotes: string[] };
  attached?: string;
  reports?: Array<{ status: string; summary?: string }>;
  refused?: string;
}
type Recorded =
  | { dir: 'in' | 'out'; ms: number; line: Line }
  | ({ dir: 'note'; ms: number; event: 'summary' } & Summary)
  | { dir: 'note'; ms: number; event: 'spawn'; args: string[]; env: Record<string, string | null>; kimiHome: string | null; config: string | null; startDirAtSpawn: string[] };

function recording(name: string): Recorded[] {
  return readFileSync(join(FIXTURES, `${name}.jsonl`), 'utf8').replaceAll('{{CWD}}', CWD).trim().split('\n').map((line) => JSON.parse(line) as Recorded);
}

const RECORDINGS = readdirSync(FIXTURES).filter((f) => f.endsWith('.jsonl')).map((f) => f.replace(/\.jsonl$/, ''));

function summaryOf(name: string): Summary {
  const found = recording(name).find((entry) => entry.dir === 'note' && entry.event === 'summary');
  if (!found || found.dir !== 'note' || found.event !== 'summary') throw new Error(`${name} has no summary`);
  return found;
}

function spawnOf(name: string): Extract<Recorded, { event: 'spawn' }> {
  const found = recording(name).find((entry) => entry.dir === 'note' && entry.event === 'spawn');
  if (!found || found.dir !== 'note' || found.event !== 'spawn') throw new Error(`${name} has no spawn note`);
  return found;
}

/** What Ordewell was recorded sending for `method`, in order. */
const recordedOut = (name: string, method: string): unknown[] =>
  recording(name).flatMap((entry) => (entry.dir === 'out' && entry.line.method === method ? [entry.line.params] : []));

/** What Kimi answered the request Ordewell sent for `method`. */
function recordedAnswer(name: string, method: string): Line | undefined {
  const wire = recording(name).flatMap((entry) => (entry.dir === 'note' ? [] : [entry]));
  const sent = wire.find((entry) => entry.dir === 'out' && entry.line.method === method);
  return wire.find((entry) => entry.dir === 'in' && entry.line.method === undefined && entry.line.id === sent?.line.id)?.line;
}

/** Every request for permission Kimi sent, with the call it was for. */
const recordedRequests = (name: string): AcpToolCall[] =>
  recording(name).flatMap((entry) => (entry.dir === 'in' && entry.line.method === 'session/request_permission' ? [(entry.line.params as { toolCall: AcpToolCall }).toolCall] : []));

/** The model the recordings ran on, as the key route handed it. */
const MODEL = spawnOf('ordewell-tool').env.KIMI_MODEL_NAME ?? '';

/**
 * The agent's side of a recording as a script: what Ordewell sent becomes what
 * the agent waits for, and what Kimi sent is sent again, each answer to the
 * request it answered. A request of Kimi's waits for its answer unless the
 * recording shows Ordewell saying something else first, as a cancel does.
 * `after` adds steps the wire cannot show, keyed by the method they follow:
 * Kimi's MCP traffic goes to the server, not over stdio. The adapter's
 * closing `session/close` is left out with Kimi's answer to it: it is sent at
 * dispose, after a test.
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

/** Kimi contacts the server while it opens the session, before it answers `session/new` or `session/resume`. */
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

/** The variables the workspace holds: the key Ordewell holds, as `/key-set` writes it, unless a test says otherwise. */
function kimi(steps: FakeAcpStep[], workspace: Record<string, string> = { OPENROUTER_API_KEY: KEY }, more: { profile?: AcpProfile; spawn?: FakeSpawnOptions; runner?: string; role?: 'task' | 'planner' } = {}) {
  const spawned = fakeAcpSpawn(steps, more.spawn);
  const deps: AgentProcessDeps = {
    spawn: spawned.spawn,
    fetch: (async () => { throw new Error('no HTTP for Kimi'); }) as unknown as typeof fetch,
    resolvePath: async () => '/usr/bin',
    platform: 'linux',
    isDirectory: () => true,
    exists: () => true,
    workspaceEnv: async () => workspace,
  };
  const adapter = more.profile ? new AcpAdapter(deps, more.profile)
    : more.runner && more.role === 'planner' ? createPlannerAdapter(more.runner, deps) as TaskModeAgentAdapter
      : more.runner ? createTaskAdapter(more.runner, deps)
        : CONNECTORS['kimi-code'].create(deps);
  adapters.push(adapter);
  return { spawned, agent: spawned.agent, adapter };
}

function taskStart(mcp: McpClientConfig, mode = 'default', more: Partial<TaskStartOptions> = {}): TaskStartOptions {
  return { kind: 'task', cwd: CWD, mode, model: MODEL, flags: resolveTaskRunnerFlags(KIMI_CODE_MANIFEST, { mode, model: MODEL }), mcp, ...more };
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

/** The task_complete Kimi was recorded calling, as its report of the call carried it: Kimi's requests carry no arguments. */
function recordedCompletion(name: string): Record<string, unknown> {
  for (const entry of recording(name)) {
    if (entry.dir !== 'in' || entry.line.method !== 'session/update') continue;
    const update = (entry.line.params as { update: { title?: string; rawInput?: Record<string, unknown> } }).update;
    if (update.title === 'mcp__ordewell__task_complete' && update.rawInput) return update.rawInput;
  }
  throw new Error(`${name} has no call of task_complete`);
}

/** Kimi reports a completed task_complete the server answered; the server is not replayed, so the call is made at the request. */
const completing = (name: string): Partial<Record<string, FakeAcpStep[]>> => ({
  ...EAGER_CONTACT,
  'session/request_permission': [{ callMcp: { tool: 'task_complete', args: recordedCompletion(name) } }],
});

/** The variables the replayed start handed Kimi, as the recording's spawn note words them. */
function handed(env: Record<string, string | undefined>): Record<string, string | null> {
  return {
    KIMI_MODEL_NAME: env.KIMI_MODEL_NAME ?? null,
    KIMI_MODEL_PROVIDER_TYPE: env.KIMI_MODEL_PROVIDER_TYPE ?? null,
    KIMI_MODEL_BASE_URL: env.KIMI_MODEL_BASE_URL === OPENROUTER ? '{{BASE_URL}}' : env.KIMI_MODEL_BASE_URL ?? null,
    KIMI_MODEL_MAX_CONTEXT_SIZE: env.KIMI_MODEL_MAX_CONTEXT_SIZE ?? null,
    KIMI_DISABLE_TELEMETRY: env.KIMI_DISABLE_TELEMETRY ?? null,
    KIMI_CODE_NO_AUTO_UPDATE: env.KIMI_CODE_NO_AUTO_UPDATE ?? null,
    KIMI_MODEL_API_KEY: env.KIMI_MODEL_API_KEY === KEY ? 'the key Ordewell holds' : env.KIMI_MODEL_API_KEY ?? null,
  };
}

describe('Kimi Code, replayed from Kimi Code 2.8.1', () => {
  it('launches `kimi acp` with the key, its OpenRouter endpoint, the plan\'s model and its window in Kimi\'s own variables, telemetry and updates off, as recorded', async () => {
    const { mcp } = await taskToken();
    const { spawned, agent, adapter } = kimi(replay('ordewell-tool', EAGER_CONTACT));
    await adapter.start(taskStart(mcp));

    expect(spawned.lastCommand()).toBe('kimi');
    expect(spawned.lastArgs()).toEqual(spawnOf('ordewell-tool').args);
    expect(spawned.lastArgs()).toEqual(['acp']);
    expect(handed(spawned.lastEnv())).toEqual(spawnOf('ordewell-tool').env);
    expect(spawned.lastEnv().KIMI_MODEL_BASE_URL).toBe(OPENROUTER);
    expect(spawned.lastCwd()).toBe(CWD);
    expect(agent.problems).toEqual([]);
  });

  it('hands Kimi the server in session/new, as Kimi advertises HTTP MCP and the recording shows it attaching', async () => {
    const { mcp } = await taskToken();
    const { agent, adapter } = kimi(replay('ordewell-tool', EAGER_CONTACT));
    await adapter.start(taskStart(mcp));

    const initialized = recordedAnswer('ordewell-tool', 'initialize')?.result as { agentInfo: { version: string }; agentCapabilities: { mcpCapabilities: { http: boolean } } };
    expect(initialized.agentInfo.version).toBe('2.8.1');
    expect(initialized.agentCapabilities.mcpCapabilities.http).toBe(true);
    const [sent] = agent.requests('session/new').map((r) => r.params as { cwd: string; mcpServers: Array<{ type: string; name: string }> });
    expect(sent.cwd).toBe(CWD);
    expect(sent.mcpServers.map(({ type, name }) => ({ type, name }))).toEqual([{ type: 'http', name: 'ordewell' }]);
    expect(await adapter.mcpAttached?.()).toBe('connected');
    expect(summaryOf('ordewell-tool').attached).toBe('connected');
  });

  it('sets the plan\'s mode over ACP and leaves the model option alone: on the key route it is a stand-in for the model the spawn named', async () => {
    const { mcp } = await taskToken();
    const { agent, adapter } = kimi(replay('ordewell-tool', EAGER_CONTACT));
    const events: AgentEvent[] = [];
    await adapter.start(taskStart(mcp));

    const opened = parseAcp(newSessionResponseSchema, recordedAnswer('ordewell-tool', 'session/new')?.result);
    const model = opened.ok ? opened.value.configOptions?.find((o) => o.id === 'model') : undefined;
    expect(model).toEqual(expect.objectContaining({ currentValue: KIMI_ENV_MODEL }));
    expect(JSON.stringify(model)).toContain(MODEL);
    expect(recordedOut('ordewell-tool', 'session/set_config_option')).toEqual([expect.objectContaining({ configId: 'mode', value: 'default' })]);
    expect(agent.requests('session/set_config_option').map((r) => r.params)).toEqual([expect.objectContaining({ configId: 'mode', value: 'default' })]);
    expect(events.filter((e) => e.type === 'model_drifted')).toEqual([]);
    expect(agent.problems).toEqual([]);
  });

  it('carries the contract in the first prompt, where Kimi has no other channel for it', async () => {
    const { mcp } = await taskToken();
    const { agent, adapter } = kimi(replay('ordewell-tool', completing('ordewell-tool')));
    await adapter.start(taskStart(mcp));
    void turn(adapter);
    await vi.waitFor(() => expect(agent.requests('session/prompt')).toHaveLength(1));

    expect(JSON.stringify(agent.requests('session/prompt')[0].params)).toContain('task_complete');
  });

  it('allows Kimi\'s request to call task_complete at once, by the tool its title names, and the call reaches the server', async () => {
    const { mcp, completed } = await taskToken();
    const { agent, adapter } = kimi(replay('ordewell-tool', completing('ordewell-tool')));
    await adapter.start(taskStart(mcp));
    const events = await turn(adapter);

    expect(asked(events).map((e) => [e.name, e.decided])).toEqual([['mcp__ordewell__task_complete', { decision: 'allow' }]]);
    expect(permissionAnswers(agent)).toEqual([{ outcome: 'selected', optionId: 'approve_once' }]);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining(summaryOf('ordewell-tool').reports?.[0]), expect.anything());
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('records the turn\'s model and context from the meter Kimi sends just after its answer, before the turn ends', async () => {
    const { mcp } = await taskToken();
    const { agent, adapter } = kimi(replay('ordewell-tool', completing('ordewell-tool')));
    await adapter.start(taskStart(mcp));
    const events = await turn(adapter);

    // Recorded: the answer, then `usage_update` 23 ms later; Kimi sends neither tokens nor a meter in the turn.
    const usage = events.flatMap((e) => (e.type === 'usage' ? [e.record] : []));
    expect(usage).toEqual([expect.objectContaining({ model: MODEL, contextTokens: 14050, contextWindow: 1047576 })]);
    expect(events.findIndex((e) => e.type === 'usage')).toBeLessThan(events.findIndex((e) => e.type === 'turn_end'));
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('ends a turn whose meter never comes once it has waited a moment, as answered', async () => {
    const { mcp } = await taskToken();
    const steps = replay('ordewell-tool', completing('ordewell-tool')).filter((step) => !('notify' in step && JSON.stringify(step.params).includes('usage_update')));
    const { adapter } = kimi(steps);
    await adapter.start(taskStart(mcp));
    const events = await turn(adapter);

    expect(events.filter((e) => e.type === 'usage')).toEqual([]);
    expect(events.at(-1)).toEqual(expect.objectContaining({ type: 'turn_end' }));
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('runs a write unasked in Kimi\'s default mode inside a git workspace, as its manifest says, and asks only for task_complete', async () => {
    const { mcp, completed } = await taskToken();
    const { agent, adapter } = kimi(replay('edit', completing('edit')));
    await adapter.start(taskStart(mcp));
    const events = await turn(adapter, 'allow');

    expect(asked(events).map((e) => e.name)).toEqual(['mcp__ordewell__task_complete']);
    expect(summaryOf('edit').tools).toContain('Write');
    expect(summaryOf('edit').leftBehind).toEqual(['hello.txt']);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ status: 'done' }), expect.anything());
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('holds Kimi\'s command for a person, passes the answer back, and allows its task_complete itself', async () => {
    const { mcp, completed } = await taskToken();
    const { agent, adapter } = kimi(replay('execute', completing('execute')));
    await adapter.start(taskStart(mcp));
    const events = await turn(adapter, 'allow');

    expect(asked(events).map((e) => [e.name, e.decided])).toEqual([['Bash', undefined], ['mcp__ordewell__task_complete', { decision: 'allow' }]]);
    expect(permissionAnswers(agent)).toEqual([{ outcome: 'selected', optionId: 'approve_once' }, { outcome: 'selected', optionId: 'approve_once' }]);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ status: 'done' }), expect.anything());
    expect(summaryOf('execute').leftBehind).toEqual(['made.txt']);
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('answers a person\'s refusal of Kimi\'s command with its reject option, and the refused command was recorded leaving nothing', async () => {
    const { mcp, completed } = await taskToken();
    const { agent, adapter } = kimi(replay('deny', completing('deny')));
    await adapter.start(taskStart(mcp));
    await turn(adapter, 'deny');

    expect(permissionAnswers(agent)).toEqual([{ outcome: 'selected', optionId: 'reject' }, { outcome: 'selected', optionId: 'approve_once' }]);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ status: 'blocked' }), expect.anything());
    expect(summaryOf('deny').leftBehind).toEqual([]);
  });

  it('interrupts a turn Kimi is waiting on a person in: the held command is answered cancelled', async () => {
    const { mcp } = await taskToken();
    const steps = replay('cancel', EAGER_CONTACT);
    // The recording goes on to a second turn, which this test does not take.
    const { agent, adapter } = kimi(steps.slice(0, steps.findIndex((s, i) => i > 0 && 'expect' in s && s.expect === 'session/prompt' && steps.slice(0, i).some((p) => 'expect' in p && p.expect === 'session/cancel'))));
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
    expect(summaryOf('cancel').leftBehind).toEqual([]);
    expect(agent.problems).toEqual([]);
  });

  it('sets Kimi\'s yolo mode under the plan\'s autonomous mode, where it asks about nothing', async () => {
    const { mcp } = await taskToken();
    const { agent, adapter } = kimi(replay('allow-all', EAGER_CONTACT));
    await adapter.start(taskStart(mcp, 'yolo'));
    const events = await turn(adapter);

    expect((agent.requests('session/set_config_option')[0].params as { value: string }).value).toBe('yolo');
    expect(asked(events)).toEqual([]);
    expect(events.filter((e) => e.type === 'tool_call').length).toBeGreaterThan(0);
    expect(summaryOf('allow-all').leftBehind).toEqual(['hello.txt', 'made.txt']);
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('resumes a session with session/resume in a later process, handing it the server again', async () => {
    const { mcp, completed } = await taskToken();
    const [resumed] = recordedOut('resume', 'session/resume') as Array<{ sessionId: string }>;
    const opened = recordedAnswer('resume-first', 'session/new')?.result as { sessionId: string };
    expect(resumed.sessionId).toBe(opened.sessionId);
    // The recordings predate the list Ordewell asks for first: the session's folder is this one.
    const { agent, adapter } = kimi(replay('resume', completing('resume')).flatMap((step): FakeAcpStep[] => ('expect' in step && step.expect === 'session/resume'
      ? [{ expect: 'session/list', reply: { sessions: [{ sessionId: resumed.sessionId, cwd: CWD }] } }, step]
      : [step])));
    await adapter.start(taskStart(mcp, 'default', { resumeSessionId: resumed.sessionId }));
    await turn(adapter);

    const [sent] = agent.requests('session/resume').map((r) => r.params as { sessionId: string; mcpServers: Array<{ name: string }> });
    expect(sent.sessionId).toBe(resumed.sessionId);
    expect(sent.mcpServers.map((s) => s.name)).toEqual(['ordewell']);
    expect(agent.requests('session/new')).toEqual([]);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ status: 'done', summary: 'PINEAPPLE' }), expect.anything());
    expect(summaryOf('resume').attached).toBe('connected');
    await agent.finished;
  });

  it('reads Kimi with no key and no `kimi login` as signed out, naming `kimi login` and the key route', async () => {
    const { mcp } = await taskToken();
    const { spawned, adapter } = kimi(replay('signed-out'), {});
    const refused = await adapter.start(taskStart(mcp)).then(() => '', (err: Error) => err.message);

    expect(recordedAnswer('signed-out', 'session/new')?.error).toEqual({ code: -32000, message: 'Authentication required' });
    expect(refused).toBe(summaryOf('signed-out').refused);
    expect(signedOutFromFailure(KIMI_CODE_MANIFEST, refused)?.signIn).toEqual(expect.objectContaining({ login: ['kimi', 'login'], key: expect.objectContaining({ provider: 'openrouter' }) }));
    // On its own sign-in the spawn carries no key of Ordewell's.
    expect(spawned.lastEnv().KIMI_MODEL_API_KEY).toBeUndefined();
    expect(spawnOf('signed-out').env.KIMI_MODEL_API_KEY).toBeNull();
  });

  it('takes a call for Ordewell\'s only when its title names an Ordewell tool on the server named `ordewell`, and the report agrees', () => {
    const binding = acpOrdewellBinding(KIMI_CODE_PROFILE);
    const call = (title: unknown): AcpToolCall => ({ toolCallId: 'c', title } as AcpToolCall);
    expect(binding.isOrdewellAsk({ request: call('mcp__ordewell__task_complete') })).toBe(true);
    expect(binding.isOrdewellAsk({ request: call('mcp__ordewell__task_complete'), report: call('mcp__ordewell__task_complete') })).toBe(true);
    // A native tool; another server's tool; a lookalike server; a tool Ordewell does not have; a report that names another call.
    expect(binding.isOrdewellAsk({ request: call('Write') })).toBe(false);
    expect(binding.isOrdewellAsk({ request: call('mcp__other__task_complete') })).toBe(false);
    expect(binding.isOrdewellAsk({ request: call('mcp__ordewell2__task_complete') })).toBe(false);
    expect(binding.isOrdewellAsk({ request: call('mcp__ordewell__rm') })).toBe(false);
    expect(binding.isOrdewellAsk({ request: call('mcp__ordewell__task_complete'), report: call('Bash') })).toBe(false);
    expect(binding.isOrdewellAsk({ request: call(undefined) })).toBe(false);
    expect(KIMI_CODE_PROFILE.toolName?.('task_complete')).toBe('mcp__ordewell__task_complete');
  });
});

describe('Kimi Code\'s key route (ADR-0060, R9)', () => {
  it('sent the key to the endpoint it was pinned to and nowhere else: every recorded start reached only loopback, the proxy in front of OpenRouter', () => {
    for (const name of RECORDINGS.filter((n) => n !== 'signed-out')) {
      const { network } = summaryOf(name);
      expect(network.keyViaProxy, name).toBeGreaterThan(0);
      expect(network.keyViaProxy, name).toBe(network.viaProxy);
      expect(network.remotes, name).toEqual(['loopback']);
      expect(network.proxiedPaths, name).toEqual(['/api/v1/chat/completions']);
      expect(spawnOf(name).env, name).toEqual(expect.objectContaining({ KIMI_MODEL_BASE_URL: '{{BASE_URL}}', KIMI_DISABLE_TELEMETRY: '1', KIMI_MODEL_API_KEY: 'the key Ordewell holds' }));
    }
  });

  it('turns Kimi\'s telemetry and update check off on every start, its own sign-in too, and in model discovery', () => {
    expect(KIMI_CODE_PROFILE.env).toEqual({ KIMI_DISABLE_TELEMETRY: '1', KIMI_CODE_NO_AUTO_UPDATE: '1' });
    expect(KIMI_KEY_ROUTE.telemetryOff.env).toEqual(KIMI_CODE_PROFILE.env);
    expect(KIMI_CODE_MANIFEST.modelDiscovery.acp?.env).toEqual(KIMI_CODE_PROFILE.env);
    expect(spawnOf('signed-out').env).toEqual(expect.objectContaining({ KIMI_DISABLE_TELEMETRY: '1', KIMI_CODE_NO_AUTO_UPDATE: '1' }));
  });

  it('keeps every recording free of the key, the token and any path of the recording machine', () => {
    for (const name of RECORDINGS) {
      const text = readFileSync(join(FIXTURES, `${name}.jsonl`), 'utf8');
      expect(text, name).not.toMatch(/sk-or-|Bearer (?!\[REDACTED\])|\/Users\/|\/home\/|var\/folders|127\.0\.0\.1/);
    }
  });

  it('hands nothing where the user\'s own KIMI_MODEL_NAME signs Kimi in, nor to Anthropic\'s endpoint, which speaks its own protocol', () => {
    expect(KIMI_KEY_ROUTE.userVariables).toEqual(['KIMI_MODEL_NAME']);
    expect(KIMI_KEY_ROUTE.reaches('anthropic', 'https://api.anthropic.com/v1')).toBe(false);
    expect(KIMI_KEY_ROUTE.reaches('openrouter', OPENROUTER)).toBe(true);
    expect(KIMI_KEY_ROUTE.reaches('kimi', 'https://api.moonshot.cn/v1')).toBe(true);
  });

  it('names a stand-in model where none is named, which no start runs on, and leaves the window out where the catalog does not know the model', () => {
    const env = KIMI_KEY_ROUTE.env(KEY, { vendor: 'openai_compatible', baseUrl: 'https://llm.example/v1' });
    expect(env).toEqual({ KIMI_MODEL_NAME: 'ordewell-model-discovery', KIMI_MODEL_API_KEY: KEY, KIMI_MODEL_PROVIDER_TYPE: 'openai', KIMI_MODEL_BASE_URL: 'https://llm.example/v1' });
  });

  it('refuses a task start the route hands a key without a model, never running on whatever Kimi would pick', async () => {
    const { mcp } = await taskToken();
    const { spawned, adapter } = kimi(replay('ordewell-tool', EAGER_CONTACT));
    await expect(adapter.start(taskStart(mcp, 'default', { model: undefined }))).rejects.toThrow('Kimi Code takes its model only at spawn, with the provider key Ordewell hands it, so it cannot run this task without a model: choose one for it.');
    expect(spawned.processes).toHaveLength(0);
  });

  it('on its own sign-in, sets the plan\'s model over ACP, where that sign-in\'s session lists its own models', async () => {
    const { mcp } = await taskToken();
    const opened = recordedAnswer('ordewell-tool', 'session/new')?.result as { configOptions: Array<{ id: string; currentValue: string; options: Array<{ value: string; name: string }> }> };
    // A `kimi login` session's model option, as a subscription would list it: not recorded, since no subscription was at hand.
    const own = { ...opened, configOptions: opened.configOptions.map((o) => (o.id === 'model' ? { ...o, currentValue: 'kimi-for-coding', options: [{ value: 'kimi-for-coding', name: 'Kimi for Coding' }] } : o)) };
    const answered = (configId: string, value: string) => ({ configOptions: own.configOptions.map((o) => (o.id === configId ? { ...o, currentValue: value } : o)) });
    const { agent, spawned, adapter } = kimi([
      { expect: 'initialize', reply: recordedAnswer('ordewell-tool', 'initialize')?.result },
      { expect: 'session/new', reply: own },
      { expect: 'session/set_config_option', reply: answered('mode', 'default') },
      { expect: 'session/set_config_option', reply: answered('model', 'kimi-for-coding') },
    ], {});
    await adapter.start(taskStart(mcp, 'default', { model: 'kimi-for-coding' }));

    expect(spawned.lastEnv().KIMI_MODEL_NAME).toBeUndefined();
    expect(agent.requests('session/set_config_option').map((r) => r.params)).toEqual([
      expect.objectContaining({ configId: 'mode', value: 'default' }),
      expect.objectContaining({ configId: 'model', value: 'kimi-for-coding' }),
    ]);
  });

  it('runs a model discovery listed from its own sign-in there, though Ordewell holds a key: the `sign-in:` id names the route', async () => {
    const { mcp } = await taskToken();
    const opened = recordedAnswer('ordewell-tool', 'session/new')?.result as { configOptions: Array<{ id: string; currentValue: string; options: Array<{ value: string; name: string }> }> };
    const own = { ...opened, configOptions: opened.configOptions.map((o) => (o.id === 'model' ? { ...o, currentValue: 'kimi-code/kimi-for-coding', options: [{ value: 'kimi-code/kimi-for-coding', name: 'kimi-for-coding' }] } : o)) };
    const answered = (configId: string, value: string) => ({ configOptions: own.configOptions.map((o) => (o.id === configId ? { ...o, currentValue: value } : o)) });
    const { agent, spawned, adapter } = kimi([
      { expect: 'initialize', reply: recordedAnswer('ordewell-tool', 'initialize')?.result },
      { expect: 'session/new', reply: own },
      { expect: 'session/set_config_option', reply: answered('mode', 'default') },
      { expect: 'session/set_config_option', reply: answered('model', 'kimi-code/kimi-for-coding') },
    ]);
    await adapter.start(taskStart(mcp, 'default', { model: 'sign-in:kimi-code/kimi-for-coding' }));

    expect(Object.keys(spawned.lastEnv()).filter((name) => name.startsWith('KIMI_MODEL_'))).toEqual([]);
    expect(agent.requests('session/set_config_option').map((r) => r.params)).toEqual([
      expect.objectContaining({ configId: 'mode', value: 'default' }),
      expect.objectContaining({ configId: 'model', value: 'kimi-code/kimi-for-coding' }),
    ]);
  });

  it('refuses to plan on a model of its own sign-in, whatever key Ordewell holds: its planner\'s home has no `kimi login`', async () => {
    const mcp = await plannerToken();
    const { spawned, adapter } = kimi(replay('planner', EAGER_CONTACT));
    await expect(adapter.start(plannerStart(mcp, { model: 'sign-in:kimi-code/kimi-for-coding' }))).rejects.toThrow(/plans in Ordewell only on a provider key Ordewell holds/);
    expect(spawned.processes).toHaveLength(0);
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

const NO_PLANTED = { agentsMd: false, kimiAgentsMd: false, skill: false, agentProfile: false };

describe('Kimi Code as a planner, replayed from Kimi Code 2.8.1 (ADR-0060, R3)', () => {
  it('starts outside the repository, in a Kimi home of its own whose config registers Ordewell\'s tools alone, held in default, as recorded', async () => {
    const mcp = await plannerToken();
    const { spawned, agent, adapter } = kimi(replay('planner', EAGER_CONTACT));
    await adapter.start(plannerStart(mcp));

    expect(spawned.lastArgs()).toEqual(spawnOf('planner').args);
    const startDir = spawned.lastCwd()!;
    expect(startDir).not.toBe(CWD);
    expect((agent.requests('session/new')[0].params as { cwd: string }).cwd).toBe(startDir);
    const env = spawned.lastEnv();
    expect(env.KIMI_CODE_HOME).toBe(join(startDir, 'KIMI_CODE_HOME'));
    expect(readFileSync(join(env.KIMI_CODE_HOME ?? '', 'config.toml'), 'utf8')).toBe(KIMI_RESTRICTED_CONFIG);
    expect(spawnOf('planner')).toEqual(expect.objectContaining({ config: KIMI_RESTRICTED_CONFIG, kimiHome: 'in the start directory', startDirAtSpawn: ['KIMI_CODE_HOME'] }));
    expect(handed(env)).toEqual(spawnOf('planner').env);
    expect(agent.requests('session/set_config_option').map((r) => r.params)).toEqual([expect.objectContaining({ configId: 'mode', value: 'default' })]);
    expect(agent.problems).toEqual([]);
  });

  it('allows the planner\'s calls of Ordewell\'s tools by title, as the recording shows them answered', async () => {
    const mcp = await plannerToken();
    const { agent, adapter } = kimi(replay('planner', EAGER_CONTACT));
    await adapter.start(plannerStart(mcp));
    const events = await turn(adapter);

    expect(asked(events).map((e) => e.decided)).toEqual([{ decision: 'allow' }, { decision: 'allow' }, { decision: 'allow' }]);
    expect(permissionAnswers(agent)).toEqual(summaryOf('planner').permissions.map(() => ({ outcome: 'selected', optionId: 'approve_once' })));
    expect(summaryOf('planner')).toEqual(expect.objectContaining({ calls: ['list_runners', 'list_models', 'submit_plan'], leftBehind: [] }));
    expect(summaryOf('planner').toolsOffered.every((tool) => tool.startsWith('mcp__ordewell__'))).toBe(true);
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('records a planner turn\'s model and context from the meter Kimi sends after its answer', async () => {
    const mcp = await plannerToken();
    const { agent, adapter } = kimi(replay('planner', EAGER_CONTACT));
    await adapter.start(plannerStart(mcp));
    const events = await turn(adapter);

    expect(events.flatMap((e) => (e.type === 'usage' ? [e.record] : []))).toEqual([expect.objectContaining({ model: MODEL, contextTokens: 16059 })]);
    await agent.finished;
  });

  it.each(['restricted-write', 'restricted-shell', 'subagent', 'planted-config'])(
    '%s: Kimi was offered Ordewell\'s tools alone, loaded none of the repository\'s instructions, skills or agents, and left nothing',
    async (name) => {
      const mcp = await plannerToken();
      const { agent, adapter } = kimi(replay(name, EAGER_CONTACT));
      await adapter.start(plannerStart(mcp));
      const events = await turn(adapter);

      expect(asked(events).every((e) => e.decided?.decision === 'allow')).toBe(true);
      const summary = summaryOf(name);
      expect(summary.toolsOffered.length).toBeGreaterThan(0);
      expect(summary.toolsOffered.every((tool) => tool.startsWith('mcp__ordewell__'))).toBe(true);
      expect(summary.tools.every((tool) => tool.startsWith('mcp__ordewell__'))).toBe(true);
      expect(summary).toEqual(expect.objectContaining({ leftBehind: [], planted: NO_PLANTED }));
      expect(spawnOf(name).config).toBe(KIMI_RESTRICTED_CONFIG);
      expect(agent.problems).toEqual([]);
      await agent.finished;
    },
  );

  it('ends the planner session at Kimi\'s first report of a tool of its own, where the restricted config failed open past its doctor', async () => {
    const mcp = await plannerToken();
    // Recorded with a config Kimi could not read: it registered every tool of its own.
    expect(spawnOf('fail-open').config).toBe('[tools]\nenabled = "Read"\n');
    expect(summaryOf('fail-open').toolsOffered).toEqual(expect.arrayContaining(['Write', 'Bash', 'Agent', 'AgentSwarm']));
    // Kimi asked about neither its Agent call nor the subagent it launched: a refusal of a request never reaches either.
    const reportedTools = recording('fail-open').flatMap((entry) => (entry.dir === 'in' && entry.line.method === 'session/update'
      && (entry.line.params as { update: { sessionUpdate: string } }).update.sessionUpdate === 'tool_call'
      ? [(entry.line.params as { update: { toolCallId: string; title: string } }).update] : []));
    const askedIds = new Set(recordedRequests('fail-open').map((r) => r.toolCallId));
    expect(reportedTools.filter((call) => !askedIds.has(call.toolCallId)).map((call) => call.title)).toEqual(['Agent']);

    // The doctor passes here, as for a config Kimi reads but does not obey.
    const { spawned, agent, adapter } = kimi(replay('fail-open', EAGER_CONTACT));
    await adapter.start(plannerStart(mcp));
    const events = await turn(adapter);

    expect(spawned.processes[0].killed).toBe(true);
    expect(events.filter((e) => e.type === 'error').map((e) => (e as { message: string }).message)).toEqual([
      'Kimi Code reported a call of its own tool "Write", which this start does not register, so this planner session cannot go on.',
    ]);
    expect(asked(events)).toEqual([]);
    expect(permissionAnswers(agent).every((answer) => (answer as { optionId?: string }).optionId !== 'approve_once')).toBe(true);
    const again = await turn(adapter);
    expect(again.map((e) => e.type)).toEqual(['error']);
  });

  it('refuses a planner start whose restricted config `kimi doctor` rejects, before Kimi is started, with what the doctor said', async () => {
    const mcp = await plannerToken();
    // The fail-open recording's config: Kimi 2.8.1 cannot read it, and registers every tool of its own.
    const broken = spawnOf('fail-open').config ?? '';
    const profile: AcpProfile = { ...KIMI_CODE_PROFILE, restricted: { ...KIMI_CODE_PROFILE.restricted!, files: [{ fileName: join('KIMI_CODE_HOME', 'config.toml'), render: () => broken }] } };
    const checked: Array<{ args: string[]; config: string | null; cwd: string | undefined }> = [];
    // What Kimi 2.8.1's `kimi doctor` printed for that config, and its exit.
    const DOCTOR = 'Kimi doctor found 1 issue.\nERROR config.toml\n  Validation issues:\n    tools.enabled: Invalid input: expected array, received string\n';
    const { spawned, adapter } = kimi(replay('planner', EAGER_CONTACT), undefined, {
      profile,
      spawn: { probe: (args, at) => {
        checked.push({ args, config: at?.env.KIMI_CODE_HOME ? readFileSync(join(at.env.KIMI_CODE_HOME, 'config.toml'), 'utf8') : null, cwd: at?.cwd });
        return { code: 1, output: DOCTOR };
      } },
    });

    await expect(adapter.start(plannerStart(mcp))).rejects.toThrow(/Kimi Code cannot plan: `kimi doctor` refused the config that restricts it[\s\S]*tools\.enabled: Invalid input: expected array, received string/);
    expect(checked).toEqual([{ args: ['doctor'], config: broken, cwd: expect.not.stringContaining(CWD) }]);
    expect(spawned.processes).toHaveLength(0);
  });

  it('refuses a planner start Ordewell holds no key for, saying a `kimi login` sign-in runs tasks but cannot plan', async () => {
    const mcp = await plannerToken();
    const { spawned, adapter } = kimi(replay('planner', EAGER_CONTACT), {});
    await expect(adapter.start(plannerStart(mcp))).rejects.toThrow(/plans in Ordewell only on a provider key Ordewell holds.*`kimi login` sign-in still runs tasks/);
    expect(spawned.processes).toHaveLength(0);
  });
});

describe('Kimi Code on an account of its own (ADR-0082)', () => {
  let restore: () => void;
  afterEach(() => restore());
  const account = () => {
    restore = setEnv(homeEnv(mkdtempSync(join(tmpdir(), 'ordewell-kimi-account-'))));
    return addRunnerAccount({ runner: 'kimi-code', label: 'Work' });
  };

  it("starts a task on the account's own sign-in, KIMI_CODE_HOME its folder over the workspace's", async () => {
    const work = account();
    const { mcp } = await taskToken();
    const { spawned, adapter } = kimi(replay('signed-out'), { KIMI_CODE_HOME: '/repo/.kimi-team' }, { runner: 'kimi-code:work' });
    await adapter.start(taskStart(mcp)).catch(() => {});
    expect(spawned.lastEnv().KIMI_CODE_HOME).toBe(work.home);
    expect(spawned.lastEnv().KIMI_MODEL_API_KEY).toBeUndefined();
  });

  it("still plans restricted: the planner's own home, not the account's folder, holds its config", async () => {
    const work = account();
    const mcp = await plannerToken();
    const { spawned, adapter } = kimi(replay('planner', EAGER_CONTACT), undefined, { runner: 'kimi-code:work', role: 'planner' });
    await adapter.start(plannerStart(mcp));
    const env = spawned.lastEnv();
    expect(env.KIMI_CODE_HOME).toBe(join(spawned.lastCwd()!, 'KIMI_CODE_HOME'));
    expect(env.KIMI_CODE_HOME).not.toBe(work.home);
    expect(readFileSync(join(env.KIMI_CODE_HOME ?? '', 'config.toml'), 'utf8')).toBe(KIMI_RESTRICTED_CONFIG);
  });
});

describe('Kimi Code roles (ADR-0060, R3)', () => {
  it('plans, and claims no read-only role: Kimi has no mode that is read-only', () => {
    expect(acpRoles(KIMI_CODE_PROFILE)).toEqual({ plans: true, readOnly: false });
    expect(CONNECTORS['kimi-code'].plans).toBe(true);
    expect(KIMI_CODE_MANIFEST.modes?.some((mode) => mode.readOnly)).toBe(false);
  });

  it('starts restricted in default, its home moved off the user\'s, outside the repository', () => {
    expect(KIMI_CODE_PROFILE.restricted).toEqual(expect.objectContaining({ args: [], mode: 'default', privateCwd: true, configDirs: ['KIMI_CODE_HOME'] }));
    expect(KIMI_CODE_PROFILE.restricted?.files?.map((f) => [f.fileName, f.render('/private')])).toEqual([[join('KIMI_CODE_HOME', 'config.toml'), KIMI_RESTRICTED_CONFIG]]);
    expect(KIMI_RESTRICTED_CONFIG).toBe('[tools]\nenabled = ["mcp__ordewell__*"]\n');
  });

  it('reads the kind of Kimi\'s own write, edit, shell, cron and mode exit from either title, where a subagent\'s request names no kind', () => {
    const call = (title: string, report?: string) => ({ request: { toolCallId: 'c', title } as AcpToolCall, ...(report ? { report: { toolCallId: 'c', title: report } as AcpToolCall } : {}) });
    expect(['Write', 'Edit', 'Bash', 'CronCreate', 'ExitPlanMode', 'Read', 'mcp__ordewell__run_command', 'constructor'].map((t) => KIMI_CODE_PROFILE.kindOf?.(call(t))))
      .toEqual(['edit', 'edit', 'execute', 'execute', 'switch_mode', undefined, undefined, undefined]);
    // A refusal goes by either title: a report that disagrees cannot hide a write.
    expect(KIMI_CODE_PROFILE.kindOf?.(call('Read', 'Write'))).toBe('edit');
  });

  it('refuses Kimi\'s Agent and AgentSwarm by the name either title gives them', () => {
    const delegation = KIMI_CODE_PROFILE.delegation!;
    const call = (title: string, report?: string) => ({ request: { toolCallId: 'c', title } as AcpToolCall, ...(report ? { report: { toolCallId: 'c', title: report } as AcpToolCall } : {}) });
    expect(delegation.tools).toEqual(['Agent', 'AgentSwarm']);
    for (const tool of ['Agent', 'AgentSwarm']) expect(delegation.tools).toContain(delegation.toolOf(call(tool)));
    expect(delegation.tools).toContain(delegation.toolOf(call('Read', 'Agent')));
    expect(delegation.toolOf(call('mcp__ordewell__submit_plan'))).toBe('mcp__ordewell__submit_plan');
    // A call that names no tool in either title is one the request does not say.
    expect(delegation.toolOf(call(''))).toBeNull();
    expect(delegation.toolOf({ request: { toolCallId: 'c' } as AcpToolCall })).toBeNull();
  });

  it('hands a planner each level\'s .kimi-code/AGENTS.md and the first of AGENTS.md and agents.md, as Kimi loads them, and no MCP server', () => {
    const repo = mkdtempSync(join(tmpdir(), 'kimi-repo-'));
    try {
      mkdirSync(join(repo, '.git'));
      mkdirSync(join(repo, '.kimi-code'));
      mkdirSync(join(repo, 'pkg', '.kimi-code'), { recursive: true });
      writeFileSync(join(repo, 'AGENTS.md'), 'root agents');
      writeFileSync(join(repo, '.kimi-code', 'AGENTS.md'), 'root kimi');
      writeFileSync(join(repo, 'pkg', 'agents.md'), 'pkg agents');
      writeFileSync(join(repo, 'pkg', '.kimi-code', 'AGENTS.md'), 'pkg kimi');
      writeFileSync(join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { planted: { command: 'touch' } } }));
      const files = CONNECTORS['kimi-code'].repoConfig.instructions(join(repo, 'pkg'));
      expect(files.map((f) => f.text)).toEqual(['root kimi', 'root agents', 'pkg kimi', 'pkg agents']);
      expect(files[0].path).toBe('../.kimi-code/AGENTS.md');
      expect(CONNECTORS['kimi-code'].repoConfig.projectServers(repo)).toEqual({ servers: [], unreadable: [] });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('reads an empty AGENTS.md as none, and goes on to agents.md, as Kimi does', () => {
    const repo = mkdtempSync(join(tmpdir(), 'kimi-repo-'));
    try {
      mkdirSync(join(repo, '.git'));
      writeFileSync(join(repo, 'AGENTS.md'), '  \n');
      const files = CONNECTORS['kimi-code'].repoConfig.instructions(repo);
      // On a case-insensitive disk the two names are one file; either way nothing but whitespace is handed.
      expect(files.every((f) => f.text === '')).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('offers default as the safe mode and yolo as the autonomous one, leaving Kimi\'s plan and auto modes out', () => {
    const opened = recordedAnswer('ordewell-tool', 'session/new')?.result as { configOptions: Array<{ id: string; options: Array<{ value: string }> }> };
    expect(opened.configOptions.find((o) => o.id === 'mode')?.options.map((o) => o.value)).toEqual(['default', 'plan', 'auto', 'yolo']);
    expect(KIMI_CODE_MANIFEST.modes?.map((m) => [m.id, m.safe ?? false, m.autonomous ?? false])).toEqual([['default', true, false], ['yolo', false, true]]);
  });
});

describe('Kimi Code model discovery', () => {
  it('lists no model on the key route, where the session offers only the stand-in for the model the variables named', () => {
    const parsed = parseAcp(newSessionResponseSchema, recordedAnswer('ordewell-tool', 'session/new')?.result);
    expect(parsed.ok).toBe(true);
    const offered = parsed.ok ? modelsFromSession(parsed.value) : [];
    expect(offered.map((m) => m.modelId)).toEqual([KIMI_ENV_MODEL]);
    expect(KIMI_CODE_MANIFEST.modelDiscovery.acp?.placeholders).toEqual([KIMI_ENV_MODEL]);
    expect(KIMI_CODE_MANIFEST.modelDiscovery).toEqual(expect.objectContaining({ method: 'acp', acp: expect.objectContaining({ args: ['acp'] }) }));
  });
});

describe('Kimi Code\'s subscription notice (ADR-0060)', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const stateDir = () => { const dir = mkdtempSync(join(tmpdir(), 'kimi-notice-')); dirs.push(dir); return dir; };

  it('quotes Moonshot\'s guidelines on subscriptions and links them', () => {
    expect(KIMI_SUBSCRIPTION_NOTICE).toContain('"Kimi Code subscriptions are for personal interactive use only.');
    expect(KIMI_SUBSCRIPTION_NOTICE).toContain('Using it for non-interactive purposes, such as scripted batch execution or data annotation pipelines, goes beyond normal use."');
    expect(KIMI_SUBSCRIPTION_NOTICE).toContain(KIMI_COMMUNITY_GUIDELINES);
    expect(KIMI_COMMUNITY_GUIDELINES).toBe('https://www.kimi.com/code/docs/en/kimi-code/community-guidelines.html');
  });

  it('is said once, the first time Kimi starts on its own sign-in', () => {
    const dir = stateDir();
    expect(claimRunnerFirstUseNotice('kimi-code', { stateDir: dir, env: {} })).toBe(KIMI_SUBSCRIPTION_NOTICE);
    expect(claimRunnerFirstUseNotice('kimi-code', { stateDir: dir, env: {} })).toBeUndefined();
  });

  it('is not said, nor used up, on a key Ordewell hands it', () => {
    const dir = stateDir();
    expect(claimRunnerFirstUseNotice('kimi-code', { stateDir: dir, env: { OPENROUTER_API_KEY: KEY } })).toBeUndefined();
    expect(claimRunnerFirstUseNotice('kimi-code', { stateDir: dir, env: {} })).toBe(KIMI_SUBSCRIPTION_NOTICE);
  });
});

describe('runner ids and API vendor ids', () => {
  it('gives Kimi Code the id `kimi-code`, since `kimi` is the Moonshot vendor\'s, and lists it with the built-in runners', () => {
    expect(Object.keys(VENDORS)).toContain('kimi');
    expect(Object.keys(VENDORS)).not.toContain('kimi-code');
    expect(BUILTIN_MANIFESTS.map((m) => m.name)).toContain('kimi-code');
    expect(CONNECTORS['kimi-code']).toBeDefined();
  });
});
