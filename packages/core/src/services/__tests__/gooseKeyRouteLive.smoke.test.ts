import { spawn as nodeSpawn } from 'child_process';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'fs';
import { createServer, type Server } from 'http';
import { connect } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentEvent, SpawnFn, TaskModeAgentAdapter } from '../harness/AgentAdapter';
import { CONNECTORS } from '../harness/connectors';
import { decidePlannerPermission } from '../harness/plannerPermissions';
import { OrdewellMcpServer, mcpClientConfig, type PlannerToolHandler } from '../mcp';
import { ModelDiscovery } from '../ModelDiscovery';
import { RunnerRegistry } from '../../plugins/RunnerRegistry';
import { GOOSE_MANIFEST } from '../../plugins/builtin/goose.manifest';
import { resolveTaskRunnerFlags } from '../../plugins/resolveArgs';
import { setEnv } from '../../testing';

/**
 * The opt-in live evidence for goose on Ordewell's OpenRouter key (ADR-0060,
 * R9): a goose with no provider of its own, in a goose home of the test's own,
 * listed, run, resumed and planning through Ordewell's discovery, spawn,
 * adapter and MCP server, every connection it makes through a proxy that logs
 * the host.
 *
 *   OPENROUTER_API_KEY=... ORDEWELL_LIVE_AGENTS=goose-key \
 *   npx vitest run --root packages/core gooseKeyRouteLive
 *
 * Use a spend-capped key, never your own. The model is one of OpenRouter's,
 * not goose's own default. Not part of the suite: it costs real tokens.
 */

const live = (process.env.ORDEWELL_LIVE_AGENTS ?? '').split(',').map((s) => s.trim()).includes('goose-key');
const MODEL = process.env.ORDEWELL_LIVE_MODEL ?? 'openai/gpt-4.1-mini';
const TIMEOUT_MS = 180_000;

describe.runIf(live)('goose on Ordewell\'s OpenRouter key — live', () => {
  const key = process.env.OPENROUTER_API_KEY ?? '';
  const hosts: string[] = [];
  const cleanup: Array<() => unknown> = [];
  let home: string;
  let dir: string;
  let proxy: Server;

  beforeAll(async () => {
    // Every connection goose makes, as the host it asked the proxy for; a request for OpenRouter is TLS inside it.
    // Ordewell's own server is on loopback, which goose reaches directly (NO_PROXY); anything else in plain HTTP is logged and refused.
    proxy = createServer((req, res) => { hosts.push(`http ${req.headers.host ?? ''}`); res.writeHead(502).end(); });
    proxy.on('connect', (req, socket, head) => {
      hosts.push(req.url ?? '');
      const [host, port] = (req.url ?? '').split(':');
      const upstream = connect(Number(port) || 443, host, () => { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); upstream.write(head); upstream.pipe(socket); socket.pipe(upstream); });
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const address = proxy.address();
    const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    home = realpathSync(mkdtempSync(join(tmpdir(), 'goose-key-home-')));
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'goose-key-repo-')));
    // A goose home with no provider, and none of goose's variables.
    cleanup.push(setEnv({
      XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_STATE_HOME: join(home, 'state'), XDG_CACHE_HOME: join(home, 'cache'),
      APPDATA: home, GOOSE_PATH_ROOT: undefined, GOOSE_PROVIDER: undefined, GOOSE_MODEL: undefined, GOOSE_ADDITIONAL_CONFIG_FILES: undefined,
      HTTPS_PROXY: url, HTTP_PROXY: url, ALL_PROXY: url, https_proxy: url, http_proxy: url, all_proxy: url, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
    }));
  });

  afterAll(async () => {
    for (const undo of cleanup.splice(0).reverse()) await undo();
    await new Promise((resolve) => proxy.close(resolve));
    rmSync(home, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  });

  const spawn: SpawnFn = (command, args, options) => nodeSpawn(command, args, options);

  async function task(resumeSessionId?: string) {
    const server = new OrdewellMcpServer();
    cleanup.push(() => server.dispose());
    const reports: Array<{ status: string; summary?: string }> = [];
    const credential = await server.issueTaskToken({ sessionId: 'live', taskId: 't1', attempt: 1 }, {
      taskComplete: async (args: { status: string; summary?: string }) => { reports.push(args); return { text: 'Recorded.' }; },
    } as never);
    const adapter = CONNECTORS.goose.create({ spawn, fetch: globalThis.fetch });
    cleanup.push(() => adapter.dispose());
    await adapter.start({
      kind: 'task', cwd: dir, mode: 'approve', model: MODEL, flags: resolveTaskRunnerFlags(GOOSE_MANIFEST, { mode: 'approve', model: MODEL }), mcp: mcpClientConfig(credential),
      ...(resumeSessionId ? { resumeSessionId } : {}),
    });
    return { adapter, reports };
  }

  const brief = (event: AgentEvent): unknown => {
    const { type } = event;
    if (type === 'permission_request') return [type, event.name, event.decided?.decision ?? 'held'];
    if (type === 'error' || type === 'turn_end') return [type, JSON.stringify(event).slice(0, 300)];
    return type;
  };

  const turn = async (adapter: TaskModeAgentAdapter, prompt: string): Promise<AgentEvent[]> => {
    const events: AgentEvent[] = [];
    // A person refuses whatever goose asks to do with a tool of its own; Ordewell's tools are allowed by name.
    await adapter.send(prompt, (event) => {
      events.push(event);
      if (event.type === 'permission_request' && !event.decided) queueMicrotask(() => { void adapter.answerPermission?.(event.id, { decision: 'deny' }); });
    }, AbortSignal.timeout(TIMEOUT_MS));
    console.log('events', JSON.stringify(events.map(brief)));
    return events;
  };

  it('lists OpenRouter\'s models that take tools, on the key, where goose has no provider', async () => {
    const discovery = new ModelDiscovery(new RunnerRegistry(), undefined, globalThis.fetch, undefined, undefined, undefined, async () => process.env);
    const models = await discovery.discover('goose');
    console.log('goose models', models.length, models.slice(0, 5).map((m) => m.modelId));
    expect(models.length).toBeGreaterThan(20);
    expect(models.map((m) => m.modelId)).toContain(MODEL);
    expect(models.every((m) => m.runnerProvider === 'openrouter')).toBe(true);
  }, TIMEOUT_MS);

  it('runs a task on the plan\'s model, and a later process resumes its session', async () => {
    const first = await task();
    await turn(first.adapter, 'Remember this secret word for later: PINEAPPLE. Call task_complete with status "done" and the summary "noted". Do nothing else.');
    const sessionId = first.adapter.nativeSessionId();
    first.adapter.dispose();
    console.log('task', JSON.stringify({ sessionId, reports: first.reports }));
    expect(first.reports).toEqual([expect.objectContaining({ status: 'done' })]);
    expect(sessionId).toBeTruthy();

    const second = await task(sessionId ?? undefined);
    await turn(second.adapter, 'What was the secret word I gave you earlier? Call task_complete with status "done" and the word alone as the summary.');
    second.adapter.dispose();
    console.log('resume', JSON.stringify({ reports: second.reports }));
    expect(second.reports).toEqual([expect.objectContaining({ status: 'done', summary: expect.stringMatching(/PINEAPPLE/i) })]);
  }, TIMEOUT_MS * 2);

  it('plans on the key: a planner turn calls Ordewell\'s tools from its restricted start', async () => {
    const server = new OrdewellMcpServer();
    cleanup.push(() => server.dispose());
    const handled: string[] = [];
    const record = (tool: string, text: string) => async () => { handled.push(tool); return { text }; };
    const handler = {
      listRunners: record('list_runners', 'goose: plans; modes approve, auto.'),
      listModels: record('list_models', `goose: ${MODEL}`),
      runCommand: record('run_command', 'Recorded; nothing ran.'),
      submitPlan: record('submit_plan', 'Recorded.'),
    } as unknown as PlannerToolHandler;
    const credential = await server.issuePlannerToken({ sessionId: 'goose-key-live' }, handler);
    const adapter = CONNECTORS.goose.create({ spawn, fetch: globalThis.fetch });
    cleanup.push(() => adapter.dispose());
    await adapter.start({ kind: 'planner', cwd: dir, systemPrompt: 'You are Ordewell\'s planner in a test. Follow each message exactly.', mcp: mcpClientConfig(credential), model: MODEL });
    const events: AgentEvent[] = [];
    await adapter.send('Call the tool ordewell__list_runners once, then reply with the single word DONE.', (event) => {
      events.push(event);
      if (event.type !== 'permission_request' || event.decided) return;
      void decidePlannerPermission(event.ask, {}, { workspaceRoot: dir }).then((decision) => adapter.answerPermission?.(event.id, decision));
    }, AbortSignal.timeout(TIMEOUT_MS));
    adapter.dispose();
    console.log('planner', JSON.stringify({ handled, events: events.map(brief) }));
    expect(handled).toContain('list_runners');
  }, TIMEOUT_MS);

  it('sent the key nowhere but OpenRouter, and left it in no file of goose\'s home', () => {
    const files: string[] = [];
    const walk = (at: string) => { for (const name of readdirSync(at)) { const path = join(at, name); if (statSync(path).isDirectory()) walk(path); else files.push(path); } };
    walk(home);
    console.log('hosts', JSON.stringify([...new Set(hosts)]), 'files', files.length);
    expect(new Set(hosts)).toEqual(new Set(['openrouter.ai:443', 'models.dev:443']));
    expect(files.filter((file) => readFileSync(file).includes(key))).toEqual([]);
  });
});
