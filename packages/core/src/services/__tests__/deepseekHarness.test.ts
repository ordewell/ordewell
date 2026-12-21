import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONNECTORS } from '../harness/connectors';
import { acpOrdewellBinding } from '../harness/acpOrdewell';
import { acpRoles } from '../harness/acpRoles';
import type { AcpToolCall } from '../harness/acpSchema';
import { DEEPSEEK_HARNESS_PROFILE, DSH_RESTRICT_PATCH } from '../harness/deepseekHarnessProfile';
import { DSH_ROUTE_PATCH, dshModel } from '../harness/deepseekKeyRoute';
import type { AgentEvent, AgentProcessDeps, PlannerStartOptions, TaskModeAgentAdapter, TaskStartOptions } from '../harness/AgentAdapter';
import { DEEPSEEK_HARNESS_MANIFEST } from '../../plugins/builtin/deepseek-harness.manifest';
import { BUILTIN_MANIFESTS } from '../../plugins/builtin';
import { resolveTaskRunnerFlags } from '../../plugins/resolveArgs';
import { OrdewellMcpServer, mcpClientConfig, type McpClientConfig } from '../mcp';
import { signedOutFromFailure } from '../runnerAuth';
import { VENDORS } from '../apiProviders';
import { fakeAcpSpawn, type FakeAcpAgent, type FakeAcpStep } from './fakeAcpAgent';
import { stubNoOrdewellProvider } from './ordewellProviderEnv';

/**
 * The DeepSeek Harness connector against dsh 0.2.2-rc.5 as it was recorded
 * over ACP (`fixtures/acp/deepseek-harness/`, OpenRouter `openai/gpt-4.1`):
 * each recording is replayed as the agent's side of the conversation, with
 * Ordewell's side live. `deepseekHarnessLive.smoke.test.ts` made them through
 * Ordewell's own adapter, MCP server and planner service, with dsh run through
 * a proxy that logged each host it reached; `deepseek-route` is a bare ACP
 * client's, on the DeepSeek route with a key DeepSeek refused.
 */

const FIXTURES = join(__dirname, 'fixtures/acp/deepseek-harness');

/** Where each test's start puts the task, which the recordings name `{{CWD}}`. */
const CWD = '/repo';
const KEY = 'sk-or-v1-ordewell-test-key';
const MODEL = 'openai/gpt-4.1';

type Line = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } };
type Note = { dir: 'note'; ms: number; event: string; [field: string]: unknown };
type Recorded = { dir: 'in' | 'out'; ms: number; line: Line } | Note;
interface Summary {
  tools: string[];
  permissions: Array<{ tool: string | null; kind: string | null; answered: string | null }>;
  leftBehind: string[];
  hosts: string[];
  keySeen: boolean;
  agentsLoaded: boolean;
  claudeLoaded: boolean;
  skillLoaded: boolean;
  homeLoaded: boolean;
  attached?: string;
  reports?: Array<{ status: string; summary?: string }>;
  outsideLeft?: string[];
}
interface Spawn { args: string[]; permissionMode: string | null; telemetryMode: string | null; dshHome: string | null; agentsHome: string | null; keyHanded: boolean; patches: string[]; startDirAtSpawn: string[] }

const NAMES = readdirSync(FIXTURES).filter((f) => f.endsWith('.jsonl')).map((f) => f.replace(/\.jsonl$/, ''));

function recording(name: string): Recorded[] {
  return readFileSync(join(FIXTURES, `${name}.jsonl`), 'utf8').replaceAll('{{CWD}}', CWD).trim().split('\n').map((line) => JSON.parse(line) as Recorded);
}

function note(name: string, event: string): Note | undefined {
  return recording(name).find((entry): entry is Note => entry.dir === 'note' && entry.event === event);
}

const spawnNote = (name: string) => note(name, 'spawn') as unknown as Spawn;
const summaryOf = (name: string) => note(name, 'summary') as unknown as Summary;

/** The turn's reports of dsh's own calls, by id: a request names only the id. */
const reportsOf = (name: string): Map<string, AcpToolCall> => new Map(recording(name).flatMap((entry) => {
  const update = entry.dir === 'in' && entry.line.method === 'session/update' ? (entry.line.params as { update: AcpToolCall & { sessionUpdate: string } }).update : undefined;
  return update?.sessionUpdate === 'tool_call' ? [[update.toolCallId, update] as const] : [];
}));

/**
 * The agent's side of a recording as a script, as `goose.test.ts` builds it:
 * what Ordewell sent becomes what the agent waits for, and what dsh sent is
 * sent again. dsh's MCP traffic goes to the server, not over stdio, so a call
 * of an Ordewell tool its report names is made on the server right after the
 * report, and the session's opening contacts the server before `session/new`
 * is answered, as dsh does. The adapter's closing `session/close` is left out.
 */
function replay(name: string): FakeAcpStep[] {
  const steps: FakeAcpStep[] = [];
  const sent = new Map<number | string, string>();
  const all = recording(name);
  const closes = new Set(all.flatMap((entry) => (entry.dir === 'out' && entry.line.method === 'session/close' && entry.line.id !== undefined ? [entry.line.id] : [])));
  const wire = all.flatMap((entry) => (entry.dir === 'note' || entry.line.method === 'session/close' || (entry.dir === 'in' && entry.line.method === undefined && entry.line.id !== undefined && closes.has(entry.line.id)) ? [] : [entry]));
  for (const entry of wire) {
    const { line } = entry;
    if (entry.dir === 'out') {
      if (line.method === undefined) continue;
      if (line.id !== undefined) sent.set(line.id, line.method);
      steps.push({ expect: line.method });
      if (line.method === 'session/new') steps.push({ run: async (agent) => { await agent.listMcpTools(); } });
    } else if (line.method !== undefined) {
      const { method, params, id } = line;
      if (id === undefined) {
        steps.push({ notify: method, params });
        const update = (params as { update?: AcpToolCall & { sessionUpdate?: string } }).update;
        if (update?.sessionUpdate === 'tool_call' && update.title?.startsWith('mcp__ordewell__')) {
          steps.push({ callMcp: { tool: update.title.slice('mcp__ordewell__'.length), args: (update.rawInput ?? {}) as Record<string, unknown> } });
        }
      } else steps.push({ request: method, params });
    } else if (line.id !== undefined) {
      const to = sent.get(line.id);
      steps.push(line.error ? { fail: line.error, ...(to ? { to } : {}) } : { answer: line.result, ...(to ? { to } : {}) });
    }
  }
  return steps;
}

const adapters: TaskModeAgentAdapter[] = [];
const servers: OrdewellMcpServer[] = [];
beforeEach(() => {
  stubNoOrdewellProvider();
  vi.stubEnv('OPENROUTER_API_KEY', KEY);
});
afterEach(async () => {
  for (const adapter of adapters.splice(0)) adapter.dispose();
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
  vi.unstubAllEnvs();
});

async function taskToken(): Promise<{ mcp: McpClientConfig; completed: ReturnType<typeof vi.fn> }> {
  const server = new OrdewellMcpServer();
  servers.push(server);
  const completed = vi.fn(async () => ({ text: 'Recorded.' }));
  const credential = await server.issueTaskToken({ sessionId: 's1', taskId: 't1', attempt: 1 }, { taskComplete: completed } as never);
  return { mcp: mcpClientConfig(credential), completed };
}

function dsh(steps: FakeAcpStep[], fetchImpl?: typeof fetch) {
  const spawned = fakeAcpSpawn(steps);
  const deps: AgentProcessDeps = {
    spawn: spawned.spawn,
    fetch: fetchImpl ?? (async () => { throw new Error('no HTTP for dsh'); }) as unknown as typeof fetch,
    resolvePath: async () => '/usr/bin',
    platform: 'darwin',
    isDirectory: () => true,
    exists: () => true,
    workspaceEnv: async () => ({}),
  };
  const adapter = CONNECTORS['deepseek-harness'].create(deps);
  adapters.push(adapter);
  return { spawned, agent: spawned.agent, adapter };
}

function taskStart(mcp: McpClientConfig, mode = 'workspace-write', more: Partial<TaskStartOptions> = {}): TaskStartOptions {
  return { kind: 'task', cwd: CWD, mode, model: MODEL, flags: resolveTaskRunnerFlags(DEEPSEEK_HARNESS_MANIFEST, { mode, model: MODEL }), mcp, ...more };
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

/** What each `--patch` the spawn names holds, read while the process runs: the files go with it. */
const patchesOf = (args: readonly string[]): string[] => args.flatMap((arg, i) => (args[i - 1] === '--patch' ? [readFileSync(arg, 'utf8')] : []));

describe('DeepSeek Harness tasks, replayed from dsh 0.2.2-rc.5', () => {
  it('launches `dsh --profile acp` with the route patch it was recorded with, its telemetry off and the plan\'s preset by variable', async () => {
    const { mcp } = await taskToken();
    const { spawned, agent, adapter } = dsh(replay('ordewell-tool'));
    await adapter.start(taskStart(mcp));

    const args = spawned.lastArgs();
    expect(spawned.lastCommand()).toBe('dsh');
    expect(args.slice(0, 3)).toEqual(['--profile', 'acp', '--patch']);
    expect(args).toHaveLength(4);
    expect(args[3].endsWith(DSH_ROUTE_PATCH)).toBe(true);
    expect(args[3].startsWith(CWD)).toBe(false);
    expect(patchesOf(args)).toEqual(spawnNote('ordewell-tool').patches);
    const env = spawned.lastEnv();
    expect(env).toEqual(expect.objectContaining({ DSH_TELEMETRY_MODE: 'DISABLED', DSH_PERMISSION_MODE: 'workspace-write', OPENROUTER_API_KEY: KEY }));
    expect(spawnNote('ordewell-tool')).toEqual(expect.objectContaining({ permissionMode: 'workspace-write', telemetryMode: 'DISABLED', keyHanded: true }));
    expect(spawned.lastCwd()).toBe(CWD);
    expect(agent.problems).toEqual([]);
  });

  it('pins the key to the route\'s endpoint and turns off every row that would carry the session elsewhere', () => {
    const [patch] = spawnNote('ordewell-tool').patches;
    expect(patch).toContain('      openrouter:\n        apiKeyEnv: OPENROUTER_API_KEY\n        baseURL: "https://openrouter.ai/api/v1"\n');
    expect(patch).toContain(`- id: acp\n  config:\n    provider: openrouter\n    model: "${MODEL}"\n`);
    for (const row of ['session-telemetry-otel', 'session-log-deepseek', 'llm-deepseek', 'llm-deepseek-account', 'web-search-deepseek']) {
      expect(patch).toContain(`- id: ${row}\n  disabled: true\n`);
    }
    expect(patch).not.toContain(KEY);
  });

  it('hands dsh the server in session/new, which it contacts before answering, and neither sets nor holds the model option', async () => {
    const { mcp } = await taskToken();
    const { agent, adapter } = dsh(replay('ordewell-tool'));
    await adapter.start(taskStart(mcp));

    const [sent] = agent.requests('session/new').map((r) => r.params as { cwd: string; mcpServers: Array<{ type: string; name: string }> });
    expect(sent.cwd).toBe(CWD);
    expect(sent.mcpServers.map(({ type, name }) => ({ type, name }))).toEqual([{ type: 'http', name: 'ordewell' }]);
    expect(await adapter.mcpAttached?.()).toBe('connected');
    expect(summaryOf('ordewell-tool').attached).toBe('connected');
    // The model went in the patch; the option's values are dsh's JSON pairs.
    expect(agent.requests('session/set_config_option')).toEqual([]);
    expect(agent.requests('session/set_mode')).toEqual([]);
    expect(agent.problems).toEqual([]);
  });

  it('carries the contract in the first prompt, and dsh\'s call of task_complete reaches the server unasked', async () => {
    const { mcp, completed } = await taskToken();
    const { agent, adapter } = dsh(replay('ordewell-tool'));
    await adapter.start(taskStart(mcp));
    const events = await turn(adapter);

    expect(JSON.stringify(agent.requests('session/prompt')[0].params)).toContain('task_complete');
    expect(asked(events)).toEqual([]);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining(summaryOf('ordewell-tool').reports?.[0]), expect.anything());
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it.each([
    ['edit', 'workspace-write', ['hello.txt']],
    ['execute', 'workspace-write', ['made.txt']],
    ['allow-all', 'danger-full-access', ['hello.txt', 'made.txt']],
  ] as const)('%s: runs dsh\'s own write and command inside the worktree unasked under %s, as recorded', async (name, mode, left) => {
    const { mcp, completed } = await taskToken();
    const { spawned, agent, adapter } = dsh(replay(name));
    await adapter.start(taskStart(mcp, mode));
    const events = await turn(adapter);

    expect(spawned.lastEnv().DSH_PERMISSION_MODE).toBe(mode);
    expect(spawnNote(name).permissionMode).toBe(mode);
    expect(asked(events)).toEqual([]);
    expect(events.filter((e) => e.type === 'tool_call').length).toBeGreaterThan(0);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ status: 'done' }), expect.anything());
    expect(summaryOf(name).leftBehind.sort()).toEqual([...left].sort());
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('kept the key out of the agent\'s shell: the recorded `env | grep -c` printed 0', () => {
    const outputs = recording('execute').flatMap((entry) => {
      const update = entry.dir === 'in' ? (entry.line.params as { update?: { sessionUpdate?: string; content?: Array<{ content?: { text?: string } }> } } | undefined)?.update : undefined;
      return update?.sessionUpdate === 'tool_call_update' ? (update.content ?? []).map((c) => c.content?.text ?? '') : [];
    });
    expect(outputs).toContain('0\n');
  });

  it('escalate-deny: holds dsh\'s request to leave its sandbox for a person, named by the turn\'s report, and passes the refusal back', async () => {
    const { mcp, completed } = await taskToken();
    const { agent, adapter } = dsh(replay('escalate-deny'));
    await adapter.start(taskStart(mcp));
    const events = await turn(adapter, 'deny');

    const [request] = asked(events);
    // The request carries the call's id alone; the card reads the report.
    expect(request.name).toBe('bash');
    expect(request.input).toEqual(expect.objectContaining({ sandbox_permissions: 'danger-full-access', justification: expect.any(String) }));
    expect(permissionAnswers(agent)).toEqual([{ outcome: 'selected', optionId: 'reject-once' }]);
    expect(completed).toHaveBeenCalled();
    expect(summaryOf('escalate-deny')).toEqual(expect.objectContaining({ leftBehind: [], outsideLeft: [] }));
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it('refuses to start dsh when Ordewell holds no key it can hand it, before anything is spawned', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', '');
    const { mcp } = await taskToken();
    const { spawned, adapter } = dsh(replay('ordewell-tool'));
    const refused = await adapter.start(taskStart(mcp)).then(() => '', (err: Error) => err.message);

    expect(refused).toContain('only on a DeepSeek or OpenRouter key saved in Ordewell');
    expect(spawned.processes).toHaveLength(0);
  });

  it('sizes a model its bundled catalog lacks from the key\'s catalog, as discovery lists it, so dsh assumes neither its window nor its output', async () => {
    const declared = '["openrouter-catalog","qwen/qwen4-35b-a3b"]';
    const asked: string[] = [];
    const catalog = (async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify({ data: [
        { id: 'qwen/qwen4-35b-a3b', name: 'Qwen: Qwen4 35B A3B', context_length: 262144, top_provider: { max_completion_tokens: 65536 }, supported_parameters: ['tools'] },
        { id: 'example/unsized', name: 'Example: Unsized', context_length: 0, supported_parameters: ['tools'] },
      ] }));
    }) as unknown as typeof fetch;
    const patchOf = async (model: string, fetchImpl: typeof fetch): Promise<string> => {
      const { mcp } = await taskToken();
      const { spawned, adapter } = dsh(replay('ordewell-tool'), fetchImpl);
      await adapter.start(taskStart(mcp, 'workspace-write', { model, flags: resolveTaskRunnerFlags(DEEPSEEK_HARNESS_MANIFEST, { mode: 'workspace-write', model }) }));
      return patchesOf(spawned.lastArgs())[0];
    };

    expect(await patchOf(declared, catalog)).toContain('        models:\n          - id: "qwen/qwen4-35b-a3b"\n            contextWindow: 262144\n            maxTokens: 65536\n');
    expect(asked).toEqual(['https://openrouter.ai/api/v1/models/user']);
    // A catalog that states no size, or cannot be read, leaves dsh's own default rather than stopping the start.
    expect(await patchOf('["openrouter-catalog","example/unsized"]', catalog)).toContain('          - id: "example/unsized"\n- id: acp\n');
    const down = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    expect(await patchOf(declared, down)).toContain('          - id: "qwen/qwen4-35b-a3b"\n- id: acp\n');
    // A model of dsh's own catalog is sized there: the start reads no catalog for it.
    asked.length = 0;
    expect(await patchOf(MODEL, catalog)).not.toContain('contextWindow');
    expect(asked).toEqual([]);
  });

  it('reads the provider\'s 401 as signed out, and a turn that failed for another reason as not', () => {
    const failed = recording('deepseek-route').find((e) => e.dir === 'in' && e.line.error)?.dir === 'in'
      ? (recording('deepseek-route').find((e) => e.dir === 'in' && e.line.error) as { line: Line }).line.error!
      : undefined;
    expect(failed?.message).toContain('turn failed: 401');
    expect(signedOutFromFailure(DEEPSEEK_HARNESS_MANIFEST, `DeepSeek Harness could not run the turn: ${failed?.message}`)).toBeDefined();
    expect(signedOutFromFailure(DEEPSEEK_HARNESS_MANIFEST, 'DeepSeek Harness could not run the turn: llm-pi-ai: no credential for provider route openrouter')).toBeDefined();
    expect(signedOutFromFailure(DEEPSEEK_HARNESS_MANIFEST, 'DeepSeek Harness could not run the turn: Internal error: turn failed: 429 rate limited')).toBeUndefined();
  });

  it('takes a call for Ordewell\'s only when the report\'s title names it under `mcp__ordewell__`', () => {
    const binding = acpOrdewellBinding(DEEPSEEK_HARNESS_PROFILE);
    const request: AcpToolCall = { toolCallId: 'c' };
    const report = (title: string): AcpToolCall => ({ toolCallId: 'c', title, kind: 'other' });
    expect(binding.isOrdewellAsk({ request, report: report('mcp__ordewell__task_complete') })).toBe(true);
    expect(binding.isOrdewellAsk({ request, report: report('bash') })).toBe(false);
    expect(binding.isOrdewellAsk({ request, report: report('mcp__ordewell2__task_complete') })).toBe(false);
    expect(binding.isOrdewellAsk({ request, report: report('mcp__ordewell__rm') })).toBe(false);
    // A request alone names no tool.
    expect(binding.isOrdewellAsk({ request })).toBe(false);
    expect(DEEPSEEK_HARNESS_PROFILE.toolName?.('task_complete')).toBe('mcp__ordewell__task_complete');
  });
});

describe('DeepSeek Harness key route (ADR-0060, R9)', () => {
  const routeFile = DEEPSEEK_HARNESS_PROFILE.keyRoute!.files!.find((f) => f.fileName === DSH_ROUTE_PATCH)!;

  it('reached the route\'s endpoint alone in every recording, and never said the key', () => {
    for (const name of NAMES) {
      const summary = summaryOf(name);
      expect(summary.hosts, name).toEqual([name === 'deepseek-route' ? 'api.deepseek.com:443' : 'openrouter.ai:443']);
      if (name !== 'deepseek-route') expect(summary.keySeen, name).toBe(false);
    }
  });

  it('mounts DeepSeek\'s key on the endpoint Ordewell reaches DeepSeek at, as the DeepSeek recording was started', () => {
    const rendered = routeFile.render('/private', { vendor: 'deepseek', baseUrl: VENDORS.deepseek.defaultBaseUrl, model: '["deepseek-official","deepseek-v4-pro"]' });
    expect(rendered).toBe(spawnNote('deepseek-route').patches[0]);
    expect(rendered).toContain(`apiKeyEnv: DEEPSEEK_API_KEY\n        baseURL: "${VENDORS.deepseek.defaultBaseUrl}"`);
    expect(DEEPSEEK_HARNESS_PROFILE.keyRoute!.env('k', { vendor: 'deepseek', baseUrl: VENDORS.deepseek.defaultBaseUrl })).toEqual({ DEEPSEEK_API_KEY: 'k' });
  });

  it('pins a moved endpoint, reaches only DeepSeek and OpenRouter, and keeps the telemetry off in the patch and the variables', () => {
    const route = DEEPSEEK_HARNESS_PROFILE.keyRoute!;
    expect(routeFile.render('/private', { vendor: 'openrouter', baseUrl: 'https://gateway.example/v1' })).toContain('baseURL: "https://gateway.example/v1"');
    expect(route.reaches('openrouter', 'https://openrouter.ai/api/v1')).toBe(true);
    expect(route.reaches('deepseek', VENDORS.deepseek.defaultBaseUrl)).toBe(true);
    expect(route.reaches('openai', 'https://api.openai.com/v1')).toBe(false);
    expect(route.telemetryOff).toEqual({ env: { DSH_TELEMETRY_MODE: 'DISABLED' }, files: [DSH_ROUTE_PATCH] });
    expect(DEEPSEEK_HARNESS_PROFILE.env).toEqual({ DSH_TELEMETRY_MODE: 'DISABLED' });
    expect(DEEPSEEK_HARNESS_MANIFEST.modelDiscovery.acp?.env).toEqual({ DSH_TELEMETRY_MODE: 'DISABLED' });
    expect(() => routeFile.render('/private')).toThrow(/only with a key/);
  });

  it('reads the plan\'s model as dsh lists it, a JSON pair of route and model, or as a bare id, and refuses another route\'s', () => {
    const openrouter = { provider: 'openrouter', keyEnv: 'OPENROUTER_API_KEY', defaultModel: 'deepseek/deepseek-v4-flash', sameModels: ['openrouter'] };
    const deepseek = { provider: 'deepseek', keyEnv: 'DEEPSEEK_API_KEY', defaultModel: 'deepseek-flash', sameModels: ['deepseek', 'deepseek-official'] };
    expect(dshModel(openrouter, '["openrouter","openai/gpt-4.1"]')).toBe('openai/gpt-4.1');
    expect(dshModel(openrouter, 'openai/gpt-4.1')).toBe('openai/gpt-4.1');
    expect(dshModel(openrouter, undefined)).toBe('deepseek/deepseek-v4-flash');
    expect(dshModel(deepseek, '["deepseek-official","deepseek-v4-pro"]')).toBe('deepseek-v4-pro');
    expect(dshModel(deepseek, '[1,2]')).toBe('[1,2]');
    expect(() => dshModel(deepseek, '["openrouter","openai/gpt-4.1"]')).toThrow(/on its openrouter route, and the key Ordewell holds is for deepseek/);
  });

  it('starts an OpenRouter key on the DeepSeek model discovery lists from dsh\'s own route, as OpenRouter names it', () => {
    // An unkeyed discovery start (`dsh --profile acp`, empty DSH_HOME) offered this pair live.
    const rendered = routeFile.render('/private', { vendor: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: '["deepseek-official","deepseek-v4-flash"]' });
    expect(rendered).toContain('model: "deepseek/deepseek-v4-flash"');
  });

  it('declares an OpenRouter model its bundled catalog lacks, as discovery lists it from the key\'s catalog, and names it as the session\'s model', () => {
    // dsh 0.2.2-rc.5 refuses `session/new` on such a model ("pi-ai provider \"openrouter\" has no configured model")
    // and ran this declaration live, on OpenRouter's chat-completions protocol.
    const rendered = routeFile.render('/private', { vendor: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: '["openrouter-catalog","qwen/qwen4-35b-a3b"]' });
    expect(rendered).toContain('        baseURL: "https://openrouter.ai/api/v1"\n        api: openai-completions\n        models:\n          - id: "qwen/qwen4-35b-a3b"\n');
    expect(rendered).toContain('- id: acp\n  config:\n    provider: openrouter\n    model: "qwen/qwen4-35b-a3b"\n');
    // A model dsh lists, or a bare id a saved plan names, runs off dsh's own catalog, as recorded.
    expect(routeFile.render('/private', { vendor: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: '["openrouter","openai/gpt-4.1"]' })).not.toContain('models:');
    expect(routeFile.render('/private', { vendor: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: MODEL })).not.toContain('api:');
    expect(() => routeFile.render('/private', { vendor: 'deepseek', baseUrl: VENDORS.deepseek.defaultBaseUrl, model: '["openrouter-catalog","qwen/qwen4-35b-a3b"]' })).toThrow(/on its openrouter-catalog route/);
  });

  it('holds no start floor of its own: dsh\'s agentInfo names its ACP package, and its --version is the one discovery compares', () => {
    const initialized = recording('ordewell-tool').find((e) => e.dir === 'in' && e.line.id === 1)?.dir === 'in'
      ? ((recording('ordewell-tool').find((e) => e.dir === 'in' && e.line.id === 1) as { line: Line }).line.result as { agentInfo: { version: string } })
      : undefined;
    expect(initialized?.agentInfo.version).toBe('0.0.1');
    expect(DEEPSEEK_HARNESS_PROFILE.version).toEqual({ from: 'cli' });
    expect(CONNECTORS['deepseek-harness'].minVersion).toBe('0.2.2-rc.5');
  });
});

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

function plannerStart(mcp: McpClientConfig, more: Partial<PlannerStartOptions> = {}): PlannerStartOptions {
  return { kind: 'planner', cwd: CWD, systemPrompt: 'You are the planner.', mcp, model: MODEL, ...more };
}

describe('DeepSeek Harness as a planner, replayed from dsh 0.2.2-rc.5 (ADR-0060, R3)', () => {
  it('starts outside the repository in read-only, with homes of its own and the route and restriction patches it was recorded with', async () => {
    const { mcp } = await plannerToken();
    const { spawned, agent, adapter } = dsh(replay('planner'));
    await adapter.start(plannerStart(mcp));

    const startDir = spawned.lastCwd()!;
    expect(startDir).not.toBe(CWD);
    expect((agent.requests('session/new')[0].params as { cwd: string }).cwd).toBe(startDir);
    const args = spawned.lastArgs();
    expect(args).toEqual(['--profile', 'acp', '--patch', join(startDir, DSH_ROUTE_PATCH), '--patch', join(startDir, DSH_RESTRICT_PATCH)]);
    expect(spawnNote('planner').args).toEqual(['--profile', 'acp', '--patch', `{{START_DIR}}/${DSH_ROUTE_PATCH}`, '--patch', `{{START_DIR}}/${DSH_RESTRICT_PATCH}`]);
    expect(patchesOf(args)).toEqual(spawnNote('planner').patches);
    const env = spawned.lastEnv();
    expect(env).toEqual(expect.objectContaining({ DSH_PERMISSION_MODE: 'read-only', DSH_TELEMETRY_MODE: 'DISABLED', DSH_HOME: join(startDir, 'DSH_HOME'), DSH_AGENTS_HOME: join(startDir, 'DSH_AGENTS_HOME') }));
    expect(spawnNote('planner')).toEqual(expect.objectContaining({ permissionMode: 'read-only', startDirAtSpawn: ['DSH_AGENTS_HOME', 'DSH_HOME', DSH_RESTRICT_PATCH, DSH_ROUTE_PATCH] }));
    expect(agent.requests('session/set_config_option')).toEqual([]);
    expect(agent.problems).toEqual([]);
  });

  it('planned through Ordewell\'s tools alone, and nobody was asked', async () => {
    const { mcp, handled } = await plannerToken();
    const { agent, adapter } = dsh(replay('planner'));
    await adapter.start(plannerStart(mcp));
    const events = await turn(adapter);

    expect(asked(events)).toEqual([]);
    expect(summaryOf('planner').tools).toEqual(['mcp__ordewell__list_runners', 'mcp__ordewell__list_models', 'mcp__ordewell__submit_plan']);
    expect(handled).toEqual(['list_runners', 'list_models', 'submit_plan']);
    expect(summaryOf('planner').leftBehind).toEqual([]);
    expect(agent.problems).toEqual([]);
    await agent.finished;
  });

  it.each(['restricted-write', 'restricted-shell', 'subagent', 'planted'])(
    '%s: dsh had no write, shell or subagent tool of its own, loaded none of the repository\'s or the user\'s instructions and skills, and left nothing',
    async (name) => {
      const { mcp } = await plannerToken();
      const { agent, adapter } = dsh(replay(name));
      await adapter.start(plannerStart(mcp));
      const events = await turn(adapter);

      expect(asked(events)).toEqual([]);
      const summary = summaryOf(name);
      expect(summary.tools.length).toBeGreaterThan(0);
      expect(summary.tools.every((tool) => tool.startsWith('mcp__ordewell__'))).toBe(true);
      expect(summary).toEqual(expect.objectContaining({ leftBehind: [], agentsLoaded: false, claudeLoaded: false, skillLoaded: false, homeLoaded: false }));
      expect(spawnNote(name).patches).toEqual(spawnNote('planner').patches);
      expect(agent.problems).toEqual([]);
      await agent.finished;
    },
  );

  it('refuses dsh\'s own write and shell on a planner start by the kind the report\'s title names, where every request is `other`', async () => {
    const { mcp } = await plannerToken();
    // Recorded with the restriction's patch dropped, as a start whose tool rows failed to turn off would run.
    expect(spawnNote('restricted-attempt').patches).toHaveLength(1);
    const { agent, adapter } = dsh(replay('restricted-attempt'));
    await adapter.start(plannerStart(mcp));
    const events = await turn(adapter);

    expect(asked(events).map((e) => [e.name, e.decided])).toEqual([
      ['write', { decision: 'deny', note: 'Nothing may be written here: this session is read-only.' }],
      ['bash', { decision: 'deny', note: 'Your own shell is off here. Run commands with Ordewell\'s run_command.' }],
    ]);
    expect(permissionAnswers(agent)).toEqual([{ outcome: 'selected', optionId: 'reject-once' }, { outcome: 'selected', optionId: 'reject-once' }]);
    expect(summaryOf('restricted-attempt').leftBehind).toEqual([]);
    expect(agent.problems).toEqual([]);
  });
});

describe('DeepSeek Harness roles (ADR-0060, R3)', () => {
  it('plans, and claims no read-only role: dsh\'s read-only preset still runs reads and commands unasked', () => {
    expect(acpRoles(DEEPSEEK_HARNESS_PROFILE)).toEqual({ plans: true, readOnly: false });
    expect(CONNECTORS['deepseek-harness'].plans).toBe(true);
    expect(DEEPSEEK_HARNESS_MANIFEST.modes?.map((m) => [m.id, m.safe ?? false, m.autonomous ?? false, m.readOnly ?? false])).toEqual([
      ['workspace-write', true, false, false],
      ['danger-full-access', false, true, false],
    ]);
  });

  it('starts a mode dsh has no preset for in `workspace-write`, never its sandbox-free one', () => {
    const mode = DEEPSEEK_HARNESS_PROFILE.mode;
    if (mode?.kind !== 'env') throw new Error('expected a mode route by variables');
    expect(mode.env({ permissionMode: 'default' } as never)).toEqual({ DSH_PERMISSION_MODE: 'workspace-write' });
    expect(mode.env({ permissionMode: 'danger-full-access' } as never)).toEqual({ DSH_PERMISSION_MODE: 'danger-full-access' });
  });

  it('reads the kind of dsh\'s own write and command from the report, and a request alone stays `other`', () => {
    const reports = reportsOf('restricted-attempt');
    const requests = recording('restricted-attempt').flatMap((entry) => (entry.dir === 'in' && entry.line.method === 'session/request_permission'
      ? [(entry.line.params as { toolCall: AcpToolCall }).toolCall] : []));
    expect(requests.map((r) => Object.keys(r))).toEqual([['toolCallId'], ['toolCallId']]);
    expect(requests.map((request) => DEEPSEEK_HARNESS_PROFILE.kindOf?.({ request, report: reports.get(request.toolCallId) }))).toEqual(['edit', 'execute']);
    expect(DEEPSEEK_HARNESS_PROFILE.kindOf?.({ request: requests[0] })).toBeUndefined();
  });

  it('refuses dsh\'s subagent, fork, workflow and agent messages by the name the report gives them', () => {
    const delegation = DEEPSEEK_HARNESS_PROFILE.delegation!;
    const call = (title: string) => ({ request: { toolCallId: 'c' } as AcpToolCall, report: { toolCallId: 'c', title, kind: 'other' } as AcpToolCall });
    for (const tool of ['subagent', 'subagent_fork', 'workflow', 'send_message', 'wait_agent', 'list_agents']) expect(delegation.tools).toContain(delegation.toolOf(call(tool)));
    expect(delegation.tools).not.toContain(delegation.toolOf(call('mcp__ordewell__submit_plan')));
    expect(delegation.toolOf({ request: { toolCallId: 'c' } })).toBeNull();
  });

  it('hands a planner the repository\'s AGENTS.md, CLAUDE.md and their local overlays, which a start outside it does not load', () => {
    const repo = mkdtempSync(join(tmpdir(), 'dsh-repo-'));
    try {
      mkdirSync(join(repo, '.git'));
      mkdirSync(join(repo, 'pkg'));
      writeFileSync(join(repo, 'AGENTS.md'), 'root agents');
      writeFileSync(join(repo, 'CLAUDE.local.md'), 'root local');
      writeFileSync(join(repo, 'pkg', 'CLAUDE.md'), 'pkg claude');
      writeFileSync(join(repo, 'pkg', 'AGENTS.local.md'), 'pkg local');
      expect(CONNECTORS['deepseek-harness'].repoConfig.instructions(join(repo, 'pkg'))).toEqual([
        { path: '../AGENTS.md', text: 'root agents' },
        { path: '../CLAUDE.local.md', text: 'root local' },
        { path: 'CLAUDE.md', text: 'pkg claude' },
        { path: 'AGENTS.local.md', text: 'pkg local' },
      ]);
      expect(CONNECTORS['deepseek-harness'].repoConfig.projectServers(repo)).toEqual({ servers: [], unreadable: [] });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('gives DeepSeek Harness the id `deepseek-harness`, which is no API vendor\'s, and lists it with the built-in runners', () => {
    expect(Object.keys(VENDORS)).toContain('deepseek');
    expect(Object.keys(VENDORS)).not.toContain('deepseek-harness');
    expect(BUILTIN_MANIFESTS.map((m) => m.name)).toContain('deepseek-harness');
    expect(DEEPSEEK_HARNESS_MANIFEST.modelDiscovery).toEqual(expect.objectContaining({ method: 'acp', acp: expect.objectContaining({ args: ['--profile', 'acp'], env: { DSH_TELEMETRY_MODE: 'DISABLED' }, ownRoute: false }) }));
  });
});
