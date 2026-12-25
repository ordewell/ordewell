import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ToolOutcome } from '../../interfaces/IFileSystem';
import type { PlannerCompaction } from '../../models/Task';
import type { SessionMessage, SessionNotice } from '../SessionMessage';
import { fakeConfig, fakeFileSystem } from '../../testing';
import { createEmptyPlan, createTask } from '../../models/Task';
import { RUN_SETTINGS_DEFAULTS } from '../SettingsService';

const createSpy = vi.hoisted(() => vi.fn());

// The real Chat Completions adapter, its transport each test's `createSpy`: given a request's wire body, it returns the chunks to stream back.
vi.mock('../model', async (importOriginal) => {
  const { overChatCompletions } = await import('./plannerWire');
  return {
    ...await importOriginal<typeof import('../model')>(),
    createModelClient: (options: import('../model').ModelClientOptions) => overChatCompletions(options, (body, call) => createSpy(body, call)),
    withRetry: (client: import('../model').ModelClient) => client,
  };
});

import { OpenAiService } from '../OpenAiService';
import { makeSession, testWorkspace } from './sessionTestKit';

interface SentMessage {
  role: string;
  content?: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
}
interface SentRequest { model: string; messages: SentMessage[]; tools?: unknown[]; max_tokens?: number }
type Sent = SentRequest & { tokens: number };

const SUMMARY = '<conversation_summary>The user asked for every build step to run. The planner ran the earlier steps with bash, each passing, and still has the later steps to run before it reports back to the user.</conversation_summary>';

const says = (text: string) => [{ choices: [{ delta: { content: text }, finish_reason: 'stop' }] }];
const calls = (id: string, name: string, args: Record<string, unknown>) => [{
  choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }],
}];
const bashCall = (n: number) => calls(`bash_${n}`, 'bash', { command: `make step${n}` });

/**
 * A local server: it answers every request, however long, and counts what it
 * read of it by `count`, which is given the prompt's real size at four
 * characters to a token and that of the planner request before it. A turn
 * runs `steps` commands and then answers.
 */
class LocalServer {
  /** Thinking each reply carries, which goes back to the server with it. */
  thinking = '';
  readonly requests: Sent[] = [];
  readonly summaries: Sent[] = [];
  steps = 0;
  step = bashCall;
  answer = 'All steps done.';
  private made = 0;

  constructor(public count: (tokens: number, before: number) => number | undefined) {}

  static tokensOf(req: SentRequest): number {
    const text = req.messages.map((m) => (m.content ?? '') + JSON.stringify(m.tool_calls ?? '')).join('') + JSON.stringify(req.tools ?? []);
    return Math.ceil(text.length / 4);
  }

  create = (req: SentRequest): AsyncIterable<unknown> => {
    const sent: Sent = { ...req, messages: req.messages.map((m) => ({ ...m })), tokens: LocalServer.tokensOf(req) };
    const planner = req.tools !== undefined;
    const before = this.requests.at(-1)?.tokens ?? 0;
    (planner ? this.requests : this.summaries).push(sent);
    let chunks: unknown[];
    if (!planner) chunks = says(SUMMARY);
    else if (this.steps > 0) {
      this.steps--;
      chunks = this.step(this.made++);
    } else chunks = says(this.answer);
    if (planner && this.thinking) chunks = [{ choices: [{ delta: { reasoning_content: this.thinking } }] }, ...chunks];
    const read = this.count(sent.tokens, before);
    return (async function* () {
      yield* chunks;
      if (read !== undefined) yield { choices: [], usage: { prompt_tokens: read, completion_tokens: 5 } };
    })();
  };
}

const cutsAt = (limit: number) => (tokens: number) => Math.min(tokens, limit);

const MODEL = 'qwen3-coder';
const GOAL = 'run the build';

function localPlanner(server: LocalServer, opts: { outputChars?: number; auto?: boolean; window?: number } = {}) {
  const bash = vi.fn(async () => output);
  createSpy.mockImplementation(server.create);
  const notices: SessionNotice[] = [];
  const events: SessionMessage[] = [];
  const output: ToolOutcome = { success: true, output: 's'.repeat(opts.outputChars ?? 12_000), truncated: false };
  const config = fakeConfig({ aiProvider: 'openai_compatible', orchestratorModel: MODEL, openaiCompatibleBaseUrl: 'http://127.0.0.1:11434/v1', researchMaxSteps: 60, getProviderBaseUrl: () => 'http://127.0.0.1:11434/v1', getProviderApiKey: () => '' });
  const session = makeSession({
    config,
    fsAdapter: fakeFileSystem({ bash }),
    broadcast: (m) => events.push(m),
    onNotice: (n) => notices.push(n),
    modelResolver: { modelsForRunners: vi.fn().mockResolvedValue({}), contextWindowFor: () => opts.window, warmPickerOptions: vi.fn() },
    settings: () => ({ run: { ...RUN_SETTINGS_DEFAULTS, supervisorLevel: 'off' }, plannerAutoCompaction: opts.auto ?? true, plannerReadLimit: false }),
  });
  session.loadPlan({
    ...createEmptyPlan(),
    tasks: [createTask({ id: 't1', order: 1, title: 'Ship the parser', prompt: 'Write it.' })],
    decisionRecord: [{ id: 'C1', kind: 'constraint', text: 'Never rewrite the lexer.', at: 0, timestamp: '2026-12-01T09:00:00Z' }],
    conversationHistory: [{ role: 'user', content: GOAL, timestamp: '2026-12-01T09:00:00Z' }],
  }, GOAL, testWorkspace, { persist: false });
  const turn = (text: string, steps: number) => {
    server.steps = steps;
    return session.continueConversation(text);
  };
  const said = () => notices.filter((n) => /reads only/.test(n.message));
  const condensed = () => (events.flatMap((m) => (m.type === 'planner_compaction' ? [m.compaction] : [])) as PlannerCompaction[]).filter((c) => c.phase === 'ended' && c.outcome === 'condensed');
  const commands = () => bash.mock.calls.map((c) => String((c as unknown[])[0]));
  return { session, config, turn, said, condensed, commands };
}

const textOf = (req: Sent) => req.messages.map((m) => m.content ?? '').join('\n');

describe('a server that reads only part of the planner\'s prompt, without an error', () => {
  beforeEach(() => { createSpy.mockReset(); });

  it('is noticed from its own count, said once, and the planner\'s context kept under what it reads', async () => {
    const server = new LocalServer(cutsAt(32_000));
    const { turn, said, condensed } = localPlanner(server);

    await turn('run all the steps', 14);

    expect(said()).toHaveLength(1);
    expect(said()[0]).toMatchObject({ level: 'warn' });
    expect(said()[0].message).toContain(MODEL);
    expect(said()[0].message).toMatch(/32k tokens/);
    expect(said()[0].message).toMatch(/num_ctx/);
    expect(condensed()).toHaveLength(1);
    // From the first request after the cut was seen on, everything sent is read.
    const over = server.requests.map((r) => r.tokens > 32_000);
    const fitted = server.requests.slice(over.lastIndexOf(true) + 1);
    expect(fitted.length).toBeGreaterThan(0);
    expect(over.filter(Boolean).length).toBeLessThanOrEqual(8);
    // What the planner works by is in it still.
    const first = fitted[0];
    expect(first.messages[0].content).toBe(server.requests[0].messages[0].content);
    expect(textOf(first)).toContain('run all the steps');
    expect(textOf(first)).toContain('Ship the parser');
    expect(textOf(first)).toContain('Never rewrite the lexer.');
    // Every summary was asked for in a call the server reads whole.
    for (const summary of server.summaries) expect(summary.tokens).toBeLessThanOrEqual(32_000);
  });

  it('is said once a conversation and model, over later turns and a switch to another model and back', async () => {
    const server = new LocalServer(cutsAt(32_000));
    const { config, turn, said } = localPlanner(server, { outputChars: 8_000 });
    await turn('run all the steps', 16);
    await turn('again', 6);
    expect(said()).toHaveLength(1);
    (config as { orchestratorModel: string }).orchestratorModel = 'other-model';
    await turn('on the other model', 16);
    (config as { orchestratorModel: string }).orchestratorModel = MODEL;
    await turn('back again', 2);
    expect(said().map((n) => /running (\S+) reads/.exec(n.message)?.[1])).toEqual([MODEL, 'other-model']);
  });

  it('is noticed under a larger window its catalog states', async () => {
    const server = new LocalServer(cutsAt(32_000));
    const { turn, said, condensed } = localPlanner(server, { window: 200_000 });
    await turn('run all the steps', 14);
    expect(said()).toHaveLength(1);
    expect(condensed()).toHaveLength(1);
  });

  it('pays for one compaction a turn, then pauses the planner, saying what to raise, rather than condense again or send what is not read', async () => {
    const server = new LocalServer(cutsAt(32_000));
    const { session, turn, commands, condensed } = localPlanner(server);
    await turn('run all the steps', 40);

    expect(condensed()).toHaveLength(1);
    const summaries = server.summaries.length;
    const { reason } = session.planState!.plannerContextPause!;
    expect(reason).toMatch(/reads only about 32k tokens of a prompt: raise the context length on the server \(num_ctx in Ollama/);
    expect(new Set(commands()).size).toBe(commands().length);
    const sent = server.requests.length;

    // The user raised it: their Retry is consent to one more, and the server is measured again.
    server.count = (tokens) => tokens;
    await session.retryPlannerCompaction();
    expect(server.requests.length).toBeGreaterThan(sent);
    expect(server.summaries.length).toBeGreaterThan(summaries);
    expect(session.planState!.plannerContextPause).toBeUndefined();
    expect(new Set(commands()).size).toBe(commands().length);
  });

  it('is measured again after /compact, so a server given a longer context is used in full', async () => {
    const server = new LocalServer(cutsAt(32_000));
    const { session, turn, said, condensed } = localPlanner(server);
    await turn('hello', 0);
    await turn('look around', 0);
    await turn('run all the steps', 14);
    expect(said()[0].message).toMatch(/then run \/compact/);
    server.count = (tokens) => tokens;
    await session.compactConversation();
    const before = condensed().length;
    await turn('run them all again', 20);
    expect(server.requests.at(-1)!.tokens).toBeGreaterThan(50_000);
    expect(condensed()).toHaveLength(before);
    expect(session.planState!.plannerContextPause).toBeUndefined();
  });

  it('with automatic compaction off is said, with that, and nothing is condensed', async () => {
    const server = new LocalServer(cutsAt(32_000));
    const { turn, said } = localPlanner(server, { auto: false });
    await turn('run all the steps', 14);
    expect(said()).toHaveLength(1);
    expect(said()[0].message).toMatch(/Automatic compaction is off/);
    expect(said()[0].message).not.toMatch(/now kept under/);
    expect(server.summaries).toEqual([]);
    expect(server.requests.at(-1)!.max_tokens).toBe(server.requests[0].max_tokens);
  });

  it('is said to be measured again when /compact finds the conversation too short to condense', async () => {
    const server = new LocalServer(cutsAt(32_000));
    const { session, turn, condensed } = localPlanner(server);
    await turn('run all the steps', 14);
    server.count = (tokens) => tokens;
    await expect(session.compactConversation()).rejects.toThrow(/too short to condense.*measured again/);
    const before = condensed().length;
    await turn('run them all again', 20);
    expect(server.requests.at(-1)!.tokens).toBeGreaterThan(50_000);
    expect(condensed()).toHaveLength(before);
  });

  it('is held to again at once when a Retry finds the server reads no more than it did', async () => {
    const server = new LocalServer(cutsAt(32_000));
    const { session, turn, said } = localPlanner(server);
    await turn('run all the steps', 60);
    const from = server.requests.length;
    await session.retryPlannerCompaction();
    expect(session.planState!.plannerContextPause).toBeDefined();
    // A quarter past the length, plus the round that passed it, says it still holds; found from nothing it would take half as much again.
    expect(server.requests.length).toBeGreaterThan(from);
    expect(Math.max(...server.requests.slice(from).map((r) => r.tokens))).toBeLessThanOrEqual(32_000 * 1.25 + 3_500);
    expect(said()).toHaveLength(1);
  });
});

describe('a one-shot plan on a server that cuts prompts', () => {
  beforeEach(() => { createSpy.mockReset(); });

  it('says so in its research log, and prunes older reads to stay under what the server reads', async () => {
    const server = new LocalServer(cutsAt(20_000));
    server.steps = 14;
    server.step = (n) => calls(`read_${n}`, 'read_file', { path: `src/part${n}.ts` });
    server.answer = JSON.stringify({ tasks: [{ id: 'task-1', order: 1, title: 'Ship it', description: 'Ship the parser', type: 'ai', prompt: 'Ship the parser.', assignedRunner: 'claude-code', assignedModel: { modelId: 'm', modelLabel: 'M' }, taskMode: 'acceptEdits', autonomy: 'AFK', sliceType: 'AFK', userStoriesCovered: [], dependencies: [], subtasks: [] }] });
    createSpy.mockImplementation(server.create);
    const service = new OpenAiService(fakeConfig({ aiProvider: 'openai_compatible', orchestratorModel: MODEL, openaiCompatibleBaseUrl: 'http://127.0.0.1:11434/v1', researchMaxSteps: 60, getProviderBaseUrl: () => 'http://127.0.0.1:11434/v1', getProviderApiKey: () => '' }));
    const fs = fakeFileSystem({ readFile: async (path: string) => ({ success: true, output: path.startsWith('src/part') ? 'r'.repeat(12_000) : '', truncated: false }) });

    const { tasks, researchLog } = await service.researchAndPlan(GOAL, ['claude-code'], {}, fs, () => {});

    const told = (log: typeof researchLog) => log.flatMap((e) => ('content' in e && typeof e.content === 'string' && /reads only about 20k tokens/.test(e.content) ? [e.content] : []));
    expect(tasks.map((t) => t.title)).toEqual(['Ship it']);
    expect(told(researchLog)).toHaveLength(1);
    // There is no conversation to condense: the command would do nothing here.
    expect(told(researchLog)[0]).not.toContain('/compact');
    expect(server.requests.at(-1)!.tokens).toBeLessThanOrEqual(20_000);

    server.steps = 14;
    const second = await service.researchAndPlan(GOAL, ['claude-code'], {}, fs, () => {});
    expect(told(second.researchLog)).toHaveLength(1);
  });
});

describe('a server that reads less than the planner\'s own instructions', () => {
  beforeEach(() => { createSpy.mockReset(); });

  it('is said plainly, once, and no turn pays to condense what cannot help', async () => {
    const server = new LocalServer(cutsAt(8_000));
    const { session, turn, said, condensed } = localPlanner(server, { outputChars: 4_000 });
    await turn('run all the steps', 12);
    await turn('and again', 12);

    expect(said()).toHaveLength(1);
    expect(said()[0].message).toMatch(/reads only about 8k tokens/);
    expect(said()[0].message).toMatch(/instructions and tools take about \d+k, which leaves no room/);
    expect(said()[0].message).toMatch(/num_ctx/);
    expect(said()[0].message).not.toMatch(/now kept under/);
    expect(server.summaries).toEqual([]);
    expect(condensed()).toEqual([]);
    expect(session.planState!.plannerContextPause).toBeUndefined();
    // The calls go out as before, their replies as long.
    expect(server.requests.at(-1)!.max_tokens).toBe(server.requests[0].max_tokens);
  });

  it('stays so for the conversation, however dense its text: what was said cannot help is not tried', async () => {
    // More tokens than the usual four characters each: the instructions fill most of what is read.
    const server = new LocalServer((tokens) => Math.min(Math.ceil(tokens * 1.3), 24_000));
    const { session, turn, said, condensed } = localPlanner(server, { outputChars: 6_000 });
    await turn('run all the steps', 30);
    expect(said()).toHaveLength(1);
    expect(said()[0].message).toMatch(/leaves no room/);
    expect(condensed()).toEqual([]);
    expect(session.planState!.plannerContextPause).toBeUndefined();
  });
});

describe('a provider that is not cutting the planner\'s prompt', () => {
  beforeEach(() => { createSpy.mockReset(); });

  it.each<[string, (tokens: number, before: number) => number | undefined]>([
    ['no usage', () => undefined],
    ['a zero', () => 0],
    ['the whole prompt', (tokens) => tokens],
    ['a fifth fewer tokens than estimated', (tokens) => Math.ceil(tokens * 0.8)],
    ['a fifth more', (tokens) => Math.ceil(tokens * 1.2)],
    ['a quarter of them, as repetitive text has', (tokens) => Math.ceil(tokens / 4)],
    ['only what its cache did not serve', (tokens, before) => Math.max(1, tokens - before)],
    ['the first prompt whole and then only what is new', (tokens, before) => (before === 0 ? tokens : 600)],
  ])('is not suspected of a count of %s', async (_what, count) => {
    const server = new LocalServer(count);
    const { session, turn, said, condensed } = localPlanner(server);
    await turn('run all the steps', 16);
    await turn('once more', 6);
    expect(said()).toEqual([]);
    expect(condensed()).toEqual([]);
    expect(server.summaries).toEqual([]);
    expect(session.planState!.plannerContextPause).toBeUndefined();
  });

  it('is not suspected when thinking sent back with each turn is counted as few tokens', async () => {
    // Kept for the provider, dropped by it from the prompt: it adds characters and no tokens.
    const server = new LocalServer((tokens) => tokens);
    server.thinking = 't'.repeat(12_000);
    const { turn, said } = localPlanner(server, { outputChars: 200 });
    await turn('run all the steps', 20);
    expect(said()).toEqual([]);
  });

  it('is not suspected when its chat template drops the thinking of earlier turns, so that a longer prompt counts less', async () => {
    const thoughts = (req: SentRequest): number => {
      const opened = req.messages.map((m) => m.role).lastIndexOf('user');
      return req.messages.slice(opened + 1).reduce((n, m) => n + ((m as { reasoning_content?: string }).reasoning_content?.length ?? 0), 0) / 4;
    };
    const server = new LocalServer((tokens) => tokens);
    server.count = (tokens) => tokens + thoughts(server.requests.at(-1)!);
    server.thinking = 't'.repeat(12_000);
    const { turn, said, condensed } = localPlanner(server, { outputChars: 6_000 });
    await turn('run all the steps', 12);
    server.thinking = 't'.repeat(200);
    for (let i = 0; i < 6; i++) await turn(`more, part ${i}`, 6);
    expect(said()).toEqual([]);
    expect(condensed()).toEqual([]);
  });
});
