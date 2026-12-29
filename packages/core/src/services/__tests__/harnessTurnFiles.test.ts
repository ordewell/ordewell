import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../harness/ClaudeCodeAdapter';
import { CodexAdapter } from '../harness/CodexAdapter';
import { PiAdapter } from '../harness/PiAdapter';
import { AcpAdapter } from '../harness/AcpAdapter';
import type { AcpProfile } from '../harness/acpProfiles';
import type { RunnerManifest } from '../../plugins/types';
import { mcpClientConfig } from '../mcp';
import { fakeAcpSpawn } from './fakeAcpAgent';
import type { AgentEvent, AgentProcessDeps, TaskStartOptions } from '../harness/AgentAdapter';
import type { TurnFile } from '../harness/turnFiles';
import { resolveTaskRunnerFlags } from '../../plugins/resolveArgs';
import { CODEX_MANIFEST } from '../../plugins/builtin/codex.manifest';
import { codexAnswer, fakeSpawn, fixture, type ScriptedReply } from './harnessTestKit';

/**
 * A message's images and PDFs as each runner's protocol takes them (#61): an
 * image inline where the protocol takes its bytes or its path, and every file
 * it does not take named in the text by its path on disk, for the runner to
 * read with its own tools.
 */

const DIR = mkdtempSync(join(tmpdir(), 'ordewell-turn-files-'));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** Bytes whose base64 is a known literal: `png-bytes` is `cG5nLWJ5dGVz`. */
const PNG_PATH = join(DIR, 'a1.png');
writeFileSync(PNG_PATH, 'png-bytes');
const PDF_PATH = join(DIR, 'b2.pdf');
writeFileSync(PDF_PATH, 'pdf-bytes');

const IMAGE: TurnFile = { kind: 'image', mime: 'image/png', path: PNG_PATH, name: 'shot.png', width: 800, height: 600 };
const PDF: TurnFile = { kind: 'pdf', mime: 'application/pdf', path: PDF_PATH, name: 'spec.pdf' };

const NOTE = (...lines: string[]) => ['Attached files, on disk for you to read:', ...lines].join('\n');
const IMAGE_LINE = `- shot.png (image, 800x600): ${PNG_PATH}`;
const PDF_LINE = `- spec.pdf (PDF): ${PDF_PATH}`;

function stdioDeps(replies: ScriptedReply[]) {
  const spawned = fakeSpawn(replies);
  const processDeps: AgentProcessDeps = {
    spawn: spawned.spawn,
    fetch: (async () => { throw new Error('no HTTP in this test'); }) as unknown as typeof fetch,
    resolvePath: async () => '/usr/bin',
    platform: 'linux',
    isDirectory: () => true,
    exists: () => true,
    workspaceEnv: async () => ({}),
  };
  return { spawned, processDeps };
}

const lines = (written: string[]) => written.flatMap((w) => w.split('\n').filter(Boolean)).map((l) => JSON.parse(l) as Record<string, unknown>);

describe('Claude Code', () => {
  const claudeTask = (): TaskStartOptions => ({ kind: 'task', cwd: '/repo', mode: 'acceptEdits', flags: { permissionMode: 'acceptEdits', modeSettings: {} } });
  const result = `${JSON.stringify({ type: 'result', session_id: 's', subtype: 'success', is_error: false, result: 'ok' })}\n`;

  it('sends an image as a base64 image block ahead of the text, and a PDF as its path in the text', async () => {
    const { spawned, processDeps } = stdioDeps([result]);
    const adapter = new ClaudeCodeAdapter(processDeps);
    await adapter.start(claudeTask());
    const events: AgentEvent[] = [];
    await adapter.send('look at these', (e) => events.push(e), undefined, undefined, [IMAGE, PDF]);

    const user = lines(spawned.processes[0].written).find((l) => l.type === 'user');
    expect(user?.message).toEqual({
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'cG5nLWJ5dGVz' } },
        { type: 'text', text: `look at these\n\n${NOTE(PDF_LINE)}` },
      ],
    });
    adapter.dispose();
  });

  it('steers a message of images alone with no empty text block, which the Messages API refuses', async () => {
    const { spawned, processDeps } = stdioDeps([]);
    const adapter = new ClaudeCodeAdapter(processDeps);
    await adapter.start(claudeTask());
    expect(await adapter.steer('m1', '', [IMAGE])).toBe(true);

    const user = lines(spawned.processes[0].written).find((l) => l.type === 'user');
    expect(user?.message).toEqual({
      role: 'user',
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'cG5nLWJ5dGVz' } }],
    });
    adapter.dispose();
  });

  it('names an image it cannot read by its path, as it names a PDF', async () => {
    const { spawned, processDeps } = stdioDeps([result]);
    const adapter = new ClaudeCodeAdapter(processDeps);
    await adapter.start(claudeTask());
    const gone: TurnFile = { ...IMAGE, path: join(DIR, 'removed.png') };
    await adapter.send('', () => {}, undefined, undefined, [gone]);

    const user = lines(spawned.processes[0].written).find((l) => l.type === 'user');
    expect(user?.message).toEqual({
      role: 'user',
      content: [{ type: 'text', text: NOTE(`- shot.png (image, 800x600): ${join(DIR, 'removed.png')}`) }],
    });
    adapter.dispose();
  });
});

describe('Codex', () => {
  type Rpc = { id?: number; method?: string; params?: Record<string, unknown> };
  const rpcLine = (msg: Rpc & { result?: unknown }) => `${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`;
  const named = (written: string[], method: string) => lines(written).filter((l) => l.method === method) as Rpc[];
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  async function until(condition: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !condition(); i++) await tick();
    if (!condition()) throw new Error('condition never held');
  }

  async function started() {
    const { spawned, processDeps } = stdioDeps([fixture('codex', 'handshake'), codexAnswer('task-thread')]);
    const adapter = new CodexAdapter(processDeps);
    await adapter.start({ kind: 'task', cwd: '/repo', mode: 'agent', flags: resolveTaskRunnerFlags(CODEX_MANIFEST, { mode: 'agent' }) });
    return { adapter, proc: spawned.processes[0] };
  }

  it('starts a turn with an image as a localImage by its path, and a PDF as its path in the text', async () => {
    const { adapter, proc } = await started();
    void adapter.send('look at these', () => {}, undefined, undefined, [IMAGE, PDF]);
    await until(() => named(proc.written, 'turn/start').length > 0);

    const [turnStart] = named(proc.written, 'turn/start');
    expect(turnStart.params?.input).toEqual([
      { type: 'localImage', path: PNG_PATH },
      { type: 'text', text: `look at these\n\n${NOTE(PDF_LINE)}` },
    ]);
    adapter.dispose();
  });

  it('steers images into the running turn the same way', async () => {
    const { adapter, proc } = await started();
    void adapter.send('go', () => {});
    await until(() => named(proc.written, 'turn/start').length > 0);
    const [turnStart] = named(proc.written, 'turn/start');
    proc.emitStdout(rpcLine({ id: turnStart.id, result: { turn: { id: 'turn-a', status: 'inProgress', items: [] } } }));
    const steered = adapter.steer('m1', '', [IMAGE, PDF]);
    await until(() => named(proc.written, 'turn/steer').length > 0);

    const [steer] = named(proc.written, 'turn/steer');
    expect(steer.params?.input).toEqual([
      { type: 'localImage', path: PNG_PATH },
      { type: 'text', text: NOTE(PDF_LINE) },
    ]);
    proc.emitStdout(rpcLine({ id: steer.id, result: { turnId: 'turn-a' } }));
    expect(await steered).toBe(true);
    adapter.dispose();
  });
});

describe('Pi', () => {
  it('prompts with each image as RPC ImageContent, and a PDF as its path in the message', async () => {
    const { spawned, processDeps } = stdioDeps([]);
    const agentDir = join(DIR, 'pi-agent');
    const adapter = new PiAdapter({ ...processDeps, workspaceEnv: async () => ({ PI_CODING_AGENT_DIR: agentDir }) });
    await adapter.start({ kind: 'planner', cwd: DIR, systemPrompt: 'PLAN', mcp: mcpClientConfig({ url: 'http://127.0.0.1:4555/mcp', token: 'tok' }) });
    void adapter.send('look at these', () => {}, undefined, undefined, [IMAGE, PDF]);

    const prompt = lines(spawned.processes[0].written).find((l) => l.type === 'prompt');
    expect(prompt).toMatchObject({
      message: `look at these\n\n${NOTE(PDF_LINE)}`,
      images: [{ type: 'image', data: 'cG5nLWJ5dGVz', mimeType: 'image/png' }],
    });
    adapter.dispose();
  });

  it('sends no images field for a message without images', async () => {
    const { spawned, processDeps } = stdioDeps([]);
    const adapter = new PiAdapter({ ...processDeps, workspaceEnv: async () => ({ PI_CODING_AGENT_DIR: join(DIR, 'pi-agent') }) });
    await adapter.start({ kind: 'planner', cwd: DIR, systemPrompt: 'PLAN', mcp: mcpClientConfig({ url: 'http://127.0.0.1:4555/mcp', token: 'tok' }) });
    void adapter.send('read this', () => {}, undefined, undefined, [PDF]);

    const prompt = lines(spawned.processes[0].written).find((l) => l.type === 'prompt');
    expect(prompt?.message).toBe(`read this\n\n${NOTE(PDF_LINE)}`);
    expect(prompt).not.toHaveProperty('images');
    adapter.dispose();
  });
});

describe('ACP', () => {
  const PROFILE: AcpProfile = {
    manifest: {
      name: 'fake-acp',
      displayName: 'Fake Agent',
      runner: { command: 'fake-agent' },
      modelDiscovery: { method: 'hardcoded', models: [] },
      modes: [{ id: 'ask', label: 'Ask', description: 'Asks before it acts.', safe: true }],
    } as unknown as RunnerManifest,
    limits: { messages: [], none: 'A fake agent has no limits.' },
    args: ['--acp'],
    ordewellTool: () => null,
    instructions: { kind: 'prompt' },
  };

  /** The second prompt of a task, past the first's completion contract, with `files`. */
  async function secondPrompt(promptCapabilities: Record<string, boolean> | undefined, files: TurnFile[]): Promise<unknown> {
    const spawned = fakeAcpSpawn([
      { expect: 'initialize', reply: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, ...(promptCapabilities ? { promptCapabilities } : {}) }, agentInfo: { name: 'fake-agent', version: '1.4.0' } } },
      { expect: 'session/new', reply: { sessionId: 'sess-1' } },
      { expect: 'session/prompt' },
      { answer: { stopReason: 'end_turn' }, to: 'session/prompt' },
      { expect: 'session/prompt' },
      { answer: { stopReason: 'end_turn' }, to: 'session/prompt' },
    ]);
    const { processDeps } = stdioDeps([]);
    const adapter = new AcpAdapter({ ...processDeps, spawn: spawned.spawn }, PROFILE);
    await adapter.start({ kind: 'task', cwd: '/repo', mode: 'ask', flags: { permissionMode: 'ask', modeSettings: {} }, mcp: mcpClientConfig({ url: 'http://127.0.0.1:4555/mcp', token: 'tok' }) });
    await adapter.send('first', () => {});
    await adapter.send('look at these', () => {}, undefined, undefined, files);
    adapter.dispose();
    return (spawned.agent.requests('session/prompt')[1].params as { prompt: unknown }).prompt;
  }

  it('sends an image as an ACP image block to an agent whose promptCapabilities take images, and a PDF as its path', async () => {
    expect(await secondPrompt({ image: true }, [IMAGE, PDF])).toEqual([
      { type: 'image', mimeType: 'image/png', data: 'cG5nLWJ5dGVz' },
      { type: 'text', text: `look at these\n\n${NOTE(PDF_LINE)}` },
    ]);
  });

  it('names every file by its path to an agent that does not say it takes images', async () => {
    expect(await secondPrompt(undefined, [IMAGE, PDF])).toEqual([
      { type: 'text', text: `look at these\n\n${NOTE(IMAGE_LINE, PDF_LINE)}` },
    ]);
    expect(await secondPrompt({ image: false, embeddedContext: true }, [IMAGE])).toEqual([
      { type: 'text', text: `look at these\n\n${NOTE(IMAGE_LINE)}` },
    ]);
  });
});
