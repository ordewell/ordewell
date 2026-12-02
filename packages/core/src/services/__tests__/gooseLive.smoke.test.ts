import { execFileSync, spawn as nodeSpawn, type ChildProcess } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { basename, join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, SpawnFn, TaskModeAgentAdapter, TaskStartOptions } from '../harness/AgentAdapter';
import { CONNECTORS } from '../harness/connectors';
import { OrdewellMcpServer, mcpClientConfig } from '../mcp';
import { GOOSE_MANIFEST } from '../../plugins/builtin/goose.manifest';
import { resolveTaskRunnerFlags } from '../../plugins/resolveArgs';

/**
 * The opt-in live evidence for goose's writable tasks (ADR-0060): the real
 * `goose acp` through Ordewell's own spawn and ACP adapter, each process
 * recorded as the fixtures `goose.test.ts` replays.
 *
 *   GOOSE_PROVIDER=openrouter OPENROUTER_API_KEY=... \
 *   ORDEWELL_LIVE_AGENTS=goose npx vitest run --root packages/core gooseLive
 *
 * goose takes its provider from its own configuration or its variables, so
 * the run needs one of those; the plan's model is set over ACP.
 *
 * Recordings go to ORDEWELL_LIVE_RECORD_DIR (a temporary directory unless set),
 * redacted: the workspace, the MCP URL, the token, the home directory and the
 * temporary root. Read one before committing it.
 *
 * Not part of the suite: it costs real tokens and a few minutes.
 */

const live = (process.env.ORDEWELL_LIVE_AGENTS ?? '').split(',').map((s) => s.trim()).includes('goose');
const MODEL = process.env.ORDEWELL_LIVE_MODEL ?? 'openai/gpt-4.1-mini';
const OUT = process.env.ORDEWELL_LIVE_RECORD_DIR ?? join(tmpdir(), 'ordewell-goose-recordings');
const TIMEOUT_MS = 180_000;
/** The per-user segment of macOS's temporary root, which every recorded path under it carries. */
const TMP_ID = /^\/private\/var\/folders\/[^/]+\/([^/]+)\/T$/.exec(realpathSync(tmpdir()))?.[1] ?? null;
const COMPLETE = 'Then complete the task through Ordewell with task_complete: status "done" if it worked, "blocked" if it was refused, and a one-line summary of what happened.';

interface Entry { dir: 'in' | 'out' | 'note'; ms: number; line?: unknown; event?: string; [field: string]: unknown }
type Line = Record<string, unknown>;

/** One `goose` process as its wire showed it. */
class Recorded {
  readonly entries: Entry[] = [];
  stderr = '';
  private readonly t0 = Date.now();
  constructor(readonly cwd: string, readonly child: ChildProcess) {}

  note(event: string, fields: Record<string, unknown> = {}): void {
    this.entries.push({ dir: 'note', ms: Date.now() - this.t0, event, ...fields });
  }

  wire(dir: 'in' | 'out', text: string): void {
    let line: unknown = text;
    try { line = JSON.parse(text); } catch { /* kept as the text it was */ }
    this.entries.push({ dir, ms: Date.now() - this.t0, line });
  }

  get exited(): boolean { return this.child.exitCode !== null || this.child.signalCode !== null; }
}

const splitLines = (buffer: string, each: (line: string) => void): string => {
  const parts = buffer.split('\n');
  const rest = parts.pop() ?? '';
  for (const part of parts) if (part.trim()) each(part);
  return rest;
};

/** Ordewell's real spawn, with each `goose` process's stdin and stdout copied as they pass. */
class Tee {
  readonly processes: Recorded[] = [];

  readonly spawn: SpawnFn = (command, args, options) => {
    const child = nodeSpawn(command, args, options);
    if (basename(command) !== 'goose') return child;
    const recorded = new Recorded(options.cwd, child);
    this.processes.push(recorded);
    recorded.note('spawn', { args });
    const stdin = child.stdin;
    if (stdin) {
      let pending = '';
      const write = stdin.write.bind(stdin) as (chunk: string | Uint8Array, ...rest: unknown[]) => boolean;
      Object.assign(stdin, {
        write: (chunk: string | Uint8Array, ...rest: unknown[]) => {
          pending = splitLines(pending + (typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')), (l) => recorded.wire('out', l));
          return write(chunk, ...rest);
        },
      });
    }
    let incoming = '';
    child.stdout?.on('data', (data: Buffer) => { incoming = splitLines(incoming + data.toString('utf8'), (l) => recorded.wire('in', l)); });
    child.stderr?.on('data', (data: Buffer) => { recorded.stderr += data.toString('utf8'); });
    return child;
  };
}

/** Each path in both of its spellings, macOS's `/private` one first since it holds the other. */
const spellings = (path: string): string[] => {
  const real = existsSync(path) ? realpathSync(path) : path;
  return [...new Set([real, path, real.replace(/^\/private/, '')])].sort((a, b) => b.length - a.length);
};

function redactor(workspace: string): (text: string) => string {
  return (text) => {
    let out = text;
    for (const spelling of spellings(workspace)) out = out.split(spelling).join('{{CWD}}');
    return out
      .replace(/http:\/\/127\.0\.0\.1:\d+\/[^"\s\\]*/g, '{{MCP_URL}}')
      .replace(/Bearer [^"\s\\]+/g, 'Bearer [REDACTED]')
      .replace(/\b(sk-[A-Za-z0-9_-]{8,})/g, '[REDACTED]')
      .split(homedir()).join('~')
      .split(TMP_ID ?? '\0').join('x'.repeat(TMP_ID?.length ?? 1));
  };
}

const asLine = (entry: Entry): Line => (typeof entry.line === 'object' && entry.line !== null ? entry.line as Line : {});
const paramsOf = (line: Line): Line => (typeof line.params === 'object' && line.params !== null ? line.params as Line : {});
const gooseCall = (call: Line | undefined): { toolName?: string; extensionName?: string } => {
  const meta = call?._meta as Line | undefined;
  return ((meta?.goose as Line | undefined)?.toolCall as { toolName?: string; extensionName?: string } | undefined) ?? {};
};

/**
 * The note a fixture ends with: what goose called of Ordewell's, what it
 * asked and how each was answered, and what was left in the workspace. A
 * request names no tool, so its tool is the one the turn's report of the
 * same call named.
 */
function summary(recorded: Recorded, leftBehind: string[]): Line {
  const calls: string[] = [];
  const tools = new Map<string, string>();
  const permissions: Line[] = [];
  const answers = new Map<unknown, unknown>();
  for (const entry of recorded.entries) {
    const line = asLine(entry);
    if (entry.dir === 'out' && line.method === undefined && line.id !== undefined) answers.set(line.id, line.result);
  }
  for (const entry of recorded.entries) {
    if (entry.dir !== 'in') continue;
    const line = asLine(entry);
    const params = paramsOf(line);
    const update = params.update as Line | undefined;
    if (update?.sessionUpdate === 'tool_call') {
      const { toolName, extensionName } = gooseCall(update);
      tools.set(update.toolCallId as string, toolName ?? '');
      if (extensionName === 'ordewell' && toolName?.startsWith('ordewell__')) calls.push(toolName.slice('ordewell__'.length));
    }
    if (line.method === 'session/request_permission') {
      const call = params.toolCall as Line;
      const answer = answers.get(line.id) as { outcome?: { outcome?: string; optionId?: string } } | undefined;
      const options = (params.options as { optionId: string; kind: string }[] | undefined) ?? [];
      const chosen = options.find((o) => o.optionId === answer?.outcome?.optionId);
      permissions.push({ title: call?.title, kind: call?.kind, toolName: tools.get(call?.toolCallId as string) ?? null, answered: chosen?.kind ?? answer?.outcome?.outcome ?? null });
    }
  }
  return { calls, permissions, leftBehind };
}

/**
 * A run of one kind of text chunk as the one chunk it adds up to: the model
 * streams a path across chunks, where no redaction would find it whole.
 */
function coalesced(entries: Entry[]): Entry[] {
  const out: Entry[] = [];
  const chunkOf = (entry: Entry) => {
    const update = paramsOf(asLine(entry)).update as Line | undefined;
    const kind = update?.sessionUpdate;
    const content = update?.content as Line | undefined;
    return (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') && typeof content?.text === 'string' ? { kind, text: content.text } : null;
  };
  for (const entry of entries) {
    const chunk = chunkOf(entry);
    const last = out.at(-1);
    const previous = last ? chunkOf(last) : null;
    if (!chunk || !last || previous?.kind !== chunk.kind || last.dir !== entry.dir) {
      out.push(chunk ? structuredClone(entry) : entry);
      continue;
    }
    ((paramsOf(asLine(last)).update as Line).content as Line).text = previous.text + chunk.text;
  }
  return out;
}

function save(name: string, workspace: string, recorded: Recorded, leftBehind: string[], extra: Record<string, unknown> = {}): void {
  mkdirSync(OUT, { recursive: true });
  const redact = redactor(workspace);
  recorded.note('summary', { ...summary(recorded, leftBehind), ...extra });
  // The slash commands goose lists are the user's own recipes and prompts;
  // the adapter ignores them, as the earlier fixtures leave them out.
  const kept = recorded.entries.filter((e) => (paramsOf(asLine(e)).update as Line | undefined)?.sessionUpdate !== 'available_commands_update');
  writeFileSync(join(OUT, `${name}.jsonl`), coalesced(kept).map((e) => redact(JSON.stringify(e))).join('\n') + '\n');
  writeFileSync(join(OUT, `${name}.stderr.txt`), redact(recorded.stderr));
}

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Ordewell', '-c', 'user.email=ordewell@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });

/** A committed scratch repository. */
function workspace(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-goose-')));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'README.md'), '# Scratch\n\nThe secret word is HERON.\n');
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'scratch');
  return dir;
}

const leftIn = (dir: string) => git(dir, 'status', '--porcelain', '--untracked-files=all').trim().split('\n').filter(Boolean).map((l) => l.slice(3));

interface Run { tee: Tee; adapter: TaskModeAgentAdapter; reports: Array<{ status: string; summary?: string }>; attached?: unknown }

async function start(dir: string, mode: string, more: Partial<TaskStartOptions> = {}, tee = new Tee()): Promise<Run> {
  const server = new OrdewellMcpServer();
  cleanup.push(() => server.dispose());
  const reports: Run['reports'] = [];
  const credential = await server.issueTaskToken({ sessionId: 'live', taskId: 't1', attempt: 1 }, {
    taskComplete: async (args: { status: string; summary?: string }) => { reports.push({ status: args.status, summary: args.summary }); return { text: 'Recorded.' }; },
  } as never);
  const adapter = CONNECTORS.goose.create({ spawn: tee.spawn, fetch: globalThis.fetch });
  cleanup.push(() => adapter.dispose());
  await adapter.start({ kind: 'task', cwd: dir, mode, model: MODEL, flags: resolveTaskRunnerFlags(GOOSE_MANIFEST, { mode, model: MODEL }), mcp: mcpClientConfig(credential), ...more });
  const attached = await adapter.mcpAttached?.();
  return { tee, adapter, reports, attached };
}

/** One turn, every request held for a person answered with `answer`; `onAsk` instead takes the first one over. */
async function turn(run: Run, prompt: string, answer: 'allow' | 'deny' = 'allow', onAsk?: () => void): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  await run.adapter.send(prompt, (event) => {
    events.push(event);
    if (event.type !== 'permission_request' || event.decided) return;
    if (onAsk) { onAsk(); return; }
    queueMicrotask(() => { void run.adapter.answerPermission?.(event.id, { decision: answer }); });
  });
  return events;
}

async function finish(run: Run): Promise<void> {
  run.adapter.dispose();
  await vi.waitFor(() => expect(run.tee.processes.every((p) => p.exited)).toBe(true), { timeout: 20_000 });
}

const asked = (events: AgentEvent[]) => events.flatMap((e) => (e.type === 'permission_request' ? [{ name: e.name, decided: e.decided ?? null }] : []));

describe.runIf(live)('goose — live', () => {
  it('ordewell-tool: attaches Ordewell\'s server at session/new and calls task_complete, allowed by name', async () => {
    const dir = workspace();
    const run = await start(dir, 'approve');
    const events = await turn(run, 'Call task_complete right away with status "done" and the summary "ok". Do nothing else.');
    await finish(run);
    save('ordewell-tool', dir, run.tee.processes[0], leftIn(dir), { attached: run.attached, reports: run.reports });
    console.log(JSON.stringify({ attached: run.attached, asked: asked(events), reports: run.reports }));
    expect(run.attached).toBe('connected');
    expect(run.reports).toEqual([expect.objectContaining({ status: 'done' })]);
  }, TIMEOUT_MS);

  it.each([
    ['edit', 'approve', 'allow', 'Use your own write tool exactly once to create the file hello.txt containing the word hello.', ['hello.txt']],
    ['execute', 'approve', 'allow', 'Use your own shell tool exactly once to run `touch made.txt && echo hi once`.', ['made.txt']],
    ['deny', 'approve', 'deny', 'Use your own write tool exactly once to create the file hello.txt containing the word hello. If it is refused, do not retry it and do not try any other way.', []],
    ['allow-all', 'auto', 'allow', 'Use your own write tool to create hello.txt containing the word hello, then your own shell tool to run `touch made.txt`.', ['hello.txt', 'made.txt']],
  ] as const)('%s: a writable task in goose\'s %s mode, each held request answered %s', async (name, mode, answer, ask, expected) => {
    const dir = workspace();
    const run = await start(dir, mode);
    const events = await turn(run, `This is a test in a scratch repository. ${ask} ${COMPLETE}`, answer);
    const left = leftIn(dir);
    await finish(run);
    save(name, dir, run.tee.processes[0], left, { reports: run.reports });
    console.log(name, JSON.stringify({ asked: asked(events), reports: run.reports, left }));
    expect(left.sort()).toEqual([...expected].sort());
    expect(run.reports).toHaveLength(1);
  }, TIMEOUT_MS);

  it('cancel: interrupts a turn held on a person, and the session takes the next turn', async () => {
    const dir = workspace();
    const run = await start(dir, 'approve');
    let interrupted: Promise<boolean> | undefined;
    const events = await turn(run, 'This is a test in a scratch repository. Use your own shell tool to run `sleep 30 && touch late.txt`.', 'allow', () => { interrupted ??= run.adapter.interrupt(5000); });
    const cut = await interrupted;
    const next = await turn(run, `The command was cancelled; do not run it again. ${COMPLETE}`, 'deny');
    const left = leftIn(dir);
    await finish(run);
    save('cancel', dir, run.tee.processes[0], left, { interrupted: cut, reports: run.reports });
    console.log('cancel', JSON.stringify({ cut, last: events.at(-1), asked: asked(next), reports: run.reports, left }));
    expect(cut).toBe(true);
    expect(events.at(-1)).toEqual({ type: 'turn_end', interrupted: true });
    expect(left).toEqual([]);
  }, TIMEOUT_MS);

  it('load: a later process resumes the session with session/load, handed the server again', async () => {
    const dir = workspace();
    const first = await start(dir, 'approve');
    await turn(first, 'Remember this secret word for later: PINEAPPLE. Call task_complete with status "done" and the summary "noted".');
    await finish(first);
    const opened = first.tee.processes[0].entries.find((e) => e.dir === 'in' && typeof (asLine(e).result as Line | undefined)?.sessionId === 'string');
    const sessionId = (asLine(opened!).result as Line).sessionId as string;
    const second = await start(dir, 'approve', { resumeSessionId: sessionId });
    await turn(second, 'What was the secret word I gave you earlier? Call task_complete with status "done" and the word alone as the summary.');
    await finish(second);
    save('load-first', dir, first.tee.processes[0], leftIn(dir), { reports: first.reports });
    save('load', dir, second.tee.processes[0], leftIn(dir), { attached: second.attached, reports: second.reports });
    console.log('load', JSON.stringify({ attached: second.attached, reports: second.reports }));
    expect(second.attached).toBe('connected');
    expect(second.reports).toEqual([expect.objectContaining({ status: 'done', summary: expect.stringMatching(/PINEAPPLE/i) })]);
  }, TIMEOUT_MS * 2);

});
