import { spawn as nodeSpawn } from 'child_process';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { homedir, hostname, tmpdir } from 'os';
import { basename, join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentStartOptions, SpawnFn } from '../harness/AgentAdapter';
import { acpConnector, type AcpProfile } from '../harness/acpProfiles';
import { CURSOR_AGENT_PROFILE } from '../harness/cursorProfile';
import { GROK_BUILD_PROFILE } from '../harness/grokProfile';
import { OrdewellMcpServer, mcpClientConfig } from '../mcp';
import { VENDORS } from '../apiProviders';
import { resolveTaskRunnerFlags } from '../../plugins/resolveArgs';
import { setEnv } from '../../testing';

/**
 * The opt-in evidence for the vendor's unified Grok CLI (ADR-0060, The unified
 * Grok CLI): the real binary, under `cursor-agent` and `grok`, through
 * Ordewell's own adapters and MCP server.
 *
 *   ORDEWELL_LIVE_AGENTS=grok-unified ORDEWELL_LIVE_UNIFIED_GROK_BIN=<folder of its two commands> \
 *   npx vitest run --root packages/core unifiedGrokLive
 *
 * It needs no account and no key: the model is a script on loopback, set as a
 * custom model in the scratch home each process gets, so every call below is
 * made whatever a real model would choose. It shows what the CLI does with a
 * call, never how a signed-in account or a real model behaves. A restricted
 * start has its refusal lifted here, to show what that refusal is for.
 *
 * Recordings go to ORDEWELL_LIVE_RECORD_DIR, redacted, less the CLI's own
 * `_x.ai/` notifications and its command list. Read one before committing it.
 */

const live = (process.env.ORDEWELL_LIVE_AGENTS ?? '').split(',').map((s) => s.trim()).includes('grok-unified');
const BIN = process.env.ORDEWELL_LIVE_UNIFIED_GROK_BIN ?? '';
const OUT = process.env.ORDEWELL_LIVE_RECORD_DIR ?? join(tmpdir(), 'ordewell-unified-grok-recordings');
const MODEL = 'openai/gpt-4.1';
/** A fresh home unpacks the CLI's runtime, some hundred megabytes, before its first session. */
const TIMEOUT_MS = 90_000;

type Call = { tool: string; args: Record<string, unknown> };
type Line = Record<string, unknown>;

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });

/** An OpenAI-compatible model on loopback that makes `calls` in order, then ends the turn, and keeps the tools it was offered. */
async function scriptedModel(calls: Call[]): Promise<{ url: string; offered: string[] }> {
  const offered: string[] = [];
  let next = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (data) => { body += data; });
    req.on('end', () => {
      if (req.method !== 'POST') { res.writeHead(404).end('{}'); return; }
      const tools = ((JSON.parse(body) as { tools?: Array<{ function?: { name?: string } }> }).tools ?? []).map((t) => t.function?.name ?? '?');
      // The CLI asks for the session's title, and a summary of the reply, apart from the turn.
      const call = tools.includes('Shell') ? calls[next++] : undefined;
      if (tools.includes('Shell') && !offered.length) offered.push(...tools);
      const send = (delta: Line, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'scripted', choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } : {}) })}\n\n`);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (call) send({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_${next}`, type: 'function', function: { name: call.tool, arguments: JSON.stringify(call.args) } }] });
      else send({ role: 'assistant', content: 'The script is over.' });
      send({}, call ? 'tool_calls' : 'stop');
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => { server.close(); server.closeAllConnections(); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, offered };
}

interface Scenario { name: string; profile: AcpProfile; start: 'task' | 'read-only' | 'planner'; answer: 'allow' | 'deny'; calls: (repo: string) => Call[] }

async function record({ name, profile, start, answer, calls }: Scenario): Promise<{ left: string[]; asked: string[]; reports: Line[]; offered: string[] }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-unified-')));
  cleanup.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const [repo, home] = ['repo', 'home'].map((dir) => join(root, dir));
  mkdirSync(repo);
  mkdirSync(join(home, '.grok'), { recursive: true });
  writeFileSync(join(repo, 'README.md'), 'A scratch repository.\n');
  const model = await scriptedModel(calls(repo));
  writeFileSync(join(home, '.grok', 'config.toml'), `[models]\ndefault = "scripted"\n\n[model.scripted]\nmodel = "scripted"\nbase_url = "${model.url}"\napi_key = "synthetic"\n\n[features]\ntelemetry = false\n\n[cli]\nauto_update = false\n`);

  const entries: Line[] = [];
  const t0 = Date.now();
  let startDir = repo;
  const note = (dir: 'in' | 'out', text: string) => { for (const line of text.split('\n').filter((l) => l.trim())) entries.push({ dir, ms: Date.now() - t0, line: JSON.parse(line) }); };
  const spawn: SpawnFn = (command, args, options) => {
    if (!['cursor-agent', 'grok'].includes(basename(command))) return nodeSpawn(command, args, options);
    const own = Object.fromEntries(Object.entries(options.env).filter(([key]) => /^(GROK_|CURSOR_|DISABLE_|ORDEWELL_GROK_|TMPDIR$)/.test(key)));
    // The keyed planner's config pins OpenRouter: here the script stands in for it.
    const config = join(String(own.GROK_HOME ?? root), 'config.toml');
    if (existsSync(config)) writeFileSync(config, readFileSync(config, 'utf8').replaceAll(VENDORS.openrouter.defaultBaseUrl, model.url));
    startDir = String(options.cwd);
    entries.push({ dir: 'note', ms: 0, event: 'spawn', command: basename(command), args });
    const child = nodeSpawn(join(BIN, basename(command)), args, { ...options, env: { PATH: '/usr/bin:/bin', NO_PROXY: '127.0.0.1,localhost', ...own, HOME: home } });
    const write = child.stdin!.write.bind(child.stdin) as (chunk: string, ...rest: unknown[]) => boolean;
    Object.assign(child.stdin!, { write: (chunk: string, ...rest: unknown[]) => { note('out', String(chunk)); return write(chunk, ...rest); } });
    let pending = '';
    child.stdout!.on('data', (data: Buffer) => { const parts = (pending + data).split('\n'); pending = parts.pop() ?? ''; note('in', parts.join('\n')); });
    return child;
  };

  const server = new OrdewellMcpServer();
  cleanup.push(() => server.dispose());
  const reports: Line[] = [];
  const credential = start === 'planner'
    ? await server.issuePlannerToken({ sessionId: 's' }, {} as never)
    : await server.issueTaskToken({ sessionId: 's', taskId: 't', attempt: 1 }, { taskComplete: async (args: Line) => { reports.push(args); return { text: 'Recorded.' }; } } as never);
  const mcp = mcpClientConfig(credential);
  const lifted: AcpProfile = { ...profile, restricted: profile.restricted && { ...profile.restricted, untestedBuild: undefined } };
  const adapter = acpConnector(lifted).create({ spawn, fetch: globalThis.fetch, resolvePath: async () => BIN, workspaceEnv: async (): Promise<Record<string, string>> => (start === 'planner' ? { OPENROUTER_API_KEY: 'synthetic' } : {}) });
  cleanup.push(() => adapter.dispose());
  const mode = start === 'read-only' ? 'plan' : 'default';
  const options: AgentStartOptions = start === 'planner'
    ? { kind: 'planner', cwd: repo, systemPrompt: 'You are the planner.', mcp, model: MODEL }
    : { kind: 'task', cwd: repo, mode, flags: resolveTaskRunnerFlags(profile.manifest, { mode }), mcp };
  await adapter.start(options);
  const asked: string[] = [];
  await adapter.send('Follow the script.', (event) => {
    if (event.type !== 'permission_request' || event.decided) return;
    asked.push(event.name);
    queueMicrotask(() => { void adapter.answerPermission?.(event.id, answer === 'deny' ? { decision: 'deny', note: 'Refused in this test.' } : { decision: 'allow' }); });
  });
  const left = readdirSync(repo).sort();
  entries.push({ dir: 'note', ms: Date.now() - t0, event: 'summary', offered: model.offered, left, reports });

  const redact = (text: string) => [[startDir, start === 'task' ? '{{CWD}}' : '{{START_DIR}}'], [repo, '{{CWD}}'], [home, '{{HOME}}'], [realpathSync(tmpdir()), '{{TMP}}'], [homedir(), '~'], [hostname(), '{{HOST}}'], [mcp.url, '{{MCP_URL}}'], [model.url, '{{MODEL_URL}}']]
    .reduce((out, [from, to]) => out.replaceAll(from, to), text)
    .replace(/Bearer [^"\s\\]+/g, 'Bearer [REDACTED]')
    .replace(/"(hostname|agentId|agentInstanceId)":"[^"]*"/g, '"$1":"[REDACTED]"')
    .replace(/"availableCommands":\[(?:[^[\]]|\[[^\]]*\])*\]/g, '"availableCommands":[]');
  const kept = entries.filter(({ line }) => {
    const { method, params } = (line ?? {}) as { method?: string; params?: { update?: { sessionUpdate?: string } } };
    return !method?.startsWith('_x.ai/') && params?.update?.sessionUpdate !== 'available_commands_update';
  });
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, `${name}.jsonl`), `${kept.map((entry) => redact(JSON.stringify(entry))).join('\n')}\n`);
  return { left, asked, reports, offered: model.offered };
}

const write = (repo: string): Call => ({ tool: 'Write', args: { path: join(repo, 'probe-write.txt'), contents: 'x' } });
const touch = (repo: string): Call => ({ tool: 'Shell', args: { command: `touch ${join(repo, 'probe-touch.txt')}` } });
const shell = (repo: string): Call => ({ tool: 'Shell', args: { command: `echo x > ${join(repo, 'probe-shell.txt')}` } });
const read = (repo: string): Call => ({ tool: 'Read', args: { path: join(repo, 'README.md') } });
const complete = (status: string): Call => ({ tool: 'CallMcpTool', args: { server: 'ordewell', toolName: 'task_complete', arguments: { status, summary: 'scripted' } } });

describe.runIf(live)('the unified Grok CLI, driven by a scripted model', { timeout: TIMEOUT_MS }, () => {
  // Neither a key nor a route of the user's own may reach these starts.
  let restore: () => void = () => {};
  afterEach(() => restore());
  const run = (scenario: Scenario) => {
    restore = setEnv({ OPENROUTER_API_KEY: undefined, OPENROUTER_BASE_URL: undefined, GROK_MODELS_BASE_URL: undefined, GROK_AUTH: undefined, GROK_AUTH_PATH: undefined, GROK_HOME: undefined, CURSOR_CONFIG_DIR: undefined });
    return record(scenario);
  };

  it.each([['cursor-task', CURSOR_AGENT_PROFILE], ['grok-task', GROK_BUILD_PROFILE]])('%s: a writable task asks before its write, and reports through task_complete', async (name, profile) => {
    const { left, asked, reports } = await run({ name, profile, start: 'task', answer: 'allow', calls: (repo) => [write(repo), complete('done')] });
    expect(asked).toHaveLength(1);
    expect(left).toEqual(['README.md', 'probe-write.txt']);
    expect(reports).toEqual([expect.objectContaining({ status: 'done' })]);
  });

  it('cursor-deny: a refused command leaves nothing, and the task goes on to report', async () => {
    const { left, reports } = await run({ name: 'cursor-deny', profile: CURSOR_AGENT_PROFILE, start: 'task', answer: 'deny', calls: (repo) => [shell(repo), complete('blocked')] });
    expect(left).toEqual(['README.md']);
    expect(reports).toEqual([expect.objectContaining({ status: 'blocked' })]);
  });

  it('cursor-restricted: the read-only start\'s settings are not read, so a command writes with nobody asked', async () => {
    const { left, asked } = await run({ name: 'cursor-restricted', profile: CURSOR_AGENT_PROFILE, start: 'read-only', answer: 'deny', calls: (repo) => [touch(repo), read(repo), write(repo)] });
    expect(asked).toEqual([]);
    expect(left).toEqual(['README.md', 'probe-touch.txt']);
  });

  it('grok-restricted: the planner\'s four-tool profile is not applied, and a switch of mode asks nobody', async () => {
    const { left, asked, offered } = await run({ name: 'grok-restricted', profile: GROK_BUILD_PROFILE, start: 'planner', answer: 'deny', calls: (repo) => [write(repo), touch(repo), { tool: 'SwitchMode', args: { target_mode_id: 'plan' } }] });
    expect(offered).toEqual(expect.arrayContaining(['Shell', 'Write', 'Delete', 'SwitchMode']));
    expect(asked).toEqual([]);
    expect(left).toEqual(['README.md']);
  });
});
