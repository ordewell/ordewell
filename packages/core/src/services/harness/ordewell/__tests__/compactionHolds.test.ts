import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../../AgentAdapter';
import { ModelError } from '../../../model';
import type { ModelClient, ModelEvent, ModelMessage, ModelRequest } from '../../../model';
import { SUMMARY_HEADINGS, summarize } from '../compaction';
import { OrdewellLoop, type LoopOptions } from '../loop';
import { defaultModelInfo } from '../models';
import { foldTranscript } from '../transcript';
import { scratch } from '../tools/__tests__/helpers';
import { call, eventsOf, fakeTaskTools, MemoryTranscriptStore, STOP } from './loopKit';

// What binds a task, held over one compaction and over ten, against a provider
// that counts what it is sent: characters over four, as the runner estimates.

const SYSTEM = [{ text: 'You are a test agent. The rules stand.', cacheBreakpoint: true }];
const BRIEF = 'Fix the parser.\n\nDone when: `npm test` prints 42 passing.\nLimit: never touch src/legacy.\n\n### Skill: tdd\n\nOne failing test first.\n\nYou are this loop\'s check: `failed` when you confirm any problem.';
const SUMMARY = SUMMARY_HEADINGS.map((heading) => `${'#'.repeat(heading.level)} ${heading.name}\nbody of ${heading.name}`).join('\n\n');

/** Ten words to forty-odd characters, so what is counted reads as prose. */
const prose = (chars: number): string => 'the quick brown fox jumps over one lazy dog. '.repeat(Math.ceil(chars / 45)).slice(0, chars);
const text = (value: string): ModelEvent => ({ type: 'text-delta', text: value });
const usage = (inputTokens: number, outputTokens = 10): ModelEvent => ({ type: 'usage', usage: { inputTokens, outputTokens } });
const never = (): { stop: AbortSignal; hard: AbortSignal } => ({ stop: new AbortController().signal, hard: new AbortController().signal });

function tokensOf(request: ModelRequest): number {
  const shown = (message: ModelMessage): string =>
    message.role === 'tool' ? message.results.map((r) => r.output).join('') : message.text + (message.role === 'assistant' ? (message.toolCalls ?? []).map((c) => c.rawArguments).join('') : '');
  return Math.ceil((request.system.map((p) => p.text).join('').length + JSON.stringify(request.tools).length + request.messages.map(shown).join('').length) / 4);
}

type Summarizer = (request: ModelRequest, index: number) => readonly ModelEvent[];

interface Provider extends ModelClient {
  main: ModelRequest[];
  /** The main requests it answered rather than refused. */
  answered: ModelRequest[];
  summaries: ModelRequest[];
}

/** Answers each task request with `step`, and each summary request with `summary`; `window` refuses a longer prompt, `cutsAt` silently reads only that much of it. */
function provider(options: { step: (n: number) => readonly ModelEvent[]; summary?: Summarizer; window?: number; refusal?: string; cutsAt?: number }): Provider {
  const main: ModelRequest[] = [];
  const answered: ModelRequest[] = [];
  const summaries: ModelRequest[] = [];
  return {
    provider: 'openrouter',
    dialect: 'chat-completions',
    main,
    answered,
    summaries,
    async *stream(request) {
      const isSummary = request.tools.length === 0;
      (isSummary ? summaries : main).push(request);
      const tokens = tokensOf(request);
      if (options.window !== undefined && tokens > options.window) throw new ModelError({ kind: 'context-overflow', message: options.refusal ?? 'prompt is too long' });
      if (isSummary) {
        yield* options.summary?.(request, summaries.length - 1) ?? [text(SUMMARY), usage(tokens), STOP];
        return;
      }
      answered.push(request);
      yield* options.step(answered.length);
      yield usage(Math.min(tokens, options.cutsAt ?? Infinity));
      yield STOP;
    },
  };
}

/** Steps that each read something new, until `count` are done. */
const steps = (count: number) => (n: number): readonly ModelEvent[] => (n <= count ? [call(`c${n}`, 'note', { n })] : [text('Done.')]);

function run(client: ModelClient, overrides: Partial<LoopOptions> & { window?: number; resultChars?: number } = {}, store = new MemoryTranscriptStore()) {
  const { window = 60_000, resultChars = 20_000, ...options } = overrides;
  const { worktree, outputDir } = scratch();
  const events: AgentEvent[] = [];
  const loop = new OrdewellLoop({
    client,
    model: { ...defaultModelInfo('openrouter', 'mock/test'), contextWindow: window, contextWindowSource: 'setting' },
    system: SYSTEM,
    store,
    taskTools: fakeTaskTools(['note'], async () => ({ text: prose(resultChars) })),
    toolContext: { worktree, outputDir, env: process.env },
    hide: (value) => value,
    emit: (event) => events.push(event),
    ...options,
  });
  return { loop, store, events };
}

const userTexts = (request: ModelRequest | undefined): string[] => (request?.messages ?? []).flatMap((m) => (m.role === 'user' ? [m.text] : []));
const summaryIn = (request: ModelRequest | undefined): string => userTexts(request).find((t) => t.includes('<summary>')) ?? '';
const compactions = (store: MemoryTranscriptStore): number => foldTranscript(store.entries).compactions;

describe('what binds a task, after its context was compacted', () => {
  it.each([[1, 11], [10, 90]])('holds word for word after %i compaction(s)', async (least, count) => {
    const client = provider({ step: steps(count) });
    const messages = ['From the user: call the flag --strict, never --hard.', 'From the planner: task 4 now owns src/lexer.ts, so leave it.'];
    const { loop, store } = run(client, { onStepBoundary: ({ step }) => (step === 2 ? { inject: [messages[0]!] } : step === 4 ? { inject: [messages[1]!] } : undefined) });
    await loop.runTurn(BRIEF, never());

    expect(compactions(store)).toBeGreaterThanOrEqual(least);
    const last = client.main.at(-1);
    expect(last?.messages[0]).toEqual({ role: 'user', text: BRIEF });
    expect(last?.system).toEqual(SYSTEM);
    expect(userTexts(last).filter((t) => messages.includes(t))).toEqual(messages);
    // Fixed for the attempt, whatever was compacted.
    expect(new Set(client.main.map((r) => JSON.stringify([r.system, r.tools]))).size).toBe(1);
    for (const request of client.summaries) expect(JSON.stringify(request)).not.toContain(SYSTEM[0]!.text);
  });
});

describe('messages too many to keep whole', () => {
  it('keeps the newest that fit, and says how many are only in the summary', async () => {
    const client = provider({ step: steps(40) });
    // Three of 6k tokens against a fifth of a 60k window: one stays.
    const long = [1, 2, 3].map((n) => `Message ${n}. ${prose(26_000)}`);
    const { loop } = run(client, { resultChars: 8_000, onStepBoundary: ({ step }) => (step >= 2 && step <= 4 ? { inject: [long[step - 2]!] } : undefined) });
    await loop.runTurn(BRIEF, never());
    const last = client.main.at(-1);
    expect(userTexts(last).filter((t) => long.includes(t))).toEqual([long[2]]);
    expect(summaryIn(last)).toContain('2 more sent to you, too long to keep whole, are only in the summary.');
    expect(client.summaries.length).toBeGreaterThan(1);
  });
});

describe('what a compaction restores and what it tells the summary', () => {
  it('names every file the task edited, ten compactions later', async () => {
    const client = provider({ step: (n) => (n === 2 ? [call('w', 'write', { path: 'src/first.ts', content: 'export {};\n' })] : steps(90)(n)) });
    const { loop, store } = run(client);
    await loop.runTurn(BRIEF, never());
    expect(compactions(store)).toBeGreaterThanOrEqual(10);
    expect(summaryIn(client.main.at(-1))).toContain('src/first.ts');
  });

  it('shows the summary call the task message, so it does not guess the objective', async () => {
    const client = provider({ step: steps(11) });
    await run(client).loop.runTurn(BRIEF, never());
    expect(JSON.stringify(client.summaries[0]?.messages)).toContain('never touch src/legacy');
  });

  it('gives the next summary call the last summary whole, however little room there is', async () => {
    const last = SUMMARY.replace('body of Important Context', 'The seed is 7741.');
    const middle: ModelMessage[] = [
      { role: 'user', text: `Your context was compacted. It is.\n<summary>\n${last}\n</summary>\nContinue.` },
      ...Array.from({ length: 40 }, (_, i): ModelMessage => ({ role: 'assistant', text: `step ${i} ${prose(1_000)}` })),
    ];
    const client = provider({ step: steps(0) });
    await summarize(client, defaultModelInfo('openrouter', 'mock/test'), middle, { maxInputChars: 6_000 });
    const given = userTexts(client.summaries[0]).join('');
    expect(given).toContain('The seed is 7741.');
    expect(given).toContain('step 39');
  });

  it('keeps the newest steps when a message arrives just before the compaction', async () => {
    const client = provider({ step: steps(9) });
    // The estimate passes the 44k start at the step the message is delivered on.
    const { loop, store } = run(client, { onStepBoundary: ({ step }) => (step === 10 ? { inject: ['One more thing: keep the changelog.'] } : undefined) });
    await loop.runTurn(BRIEF, never());
    expect(compactions(store)).toBe(1);
    expect(client.main[9]?.messages.some((m) => m.role === 'tool' && m.results.some((r) => r.callId === 'c9'))).toBe(true);
  });
});

describe('what the model is acting on', () => {
  it('keeps results it has not read yet, over budget and with a message after them', async () => {
    const client = provider({ step: (n) => (n === 2 ? Array.from({ length: 6 }, (_, i) => call(`b${i}`, 'note', { big: i })) : steps(3)(n)) });
    const { loop, store } = run(client, { resultChars: 32_000, onStepBoundary: ({ step }) => (step === 3 ? { inject: ['A short word.'] } : undefined) });
    await loop.runTurn(BRIEF, never());
    expect(compactions(store)).toBeGreaterThan(0);
    expect(client.main[2]?.messages.some((m) => m.role === 'tool' && m.results.some((r) => r.callId === 'b5'))).toBe(true);
  });

  it('is told the brief again after a compaction without a second copy of it', async () => {
    const brief = `${BRIEF}\n\n${prose(60_000)}`;
    const store = new MemoryTranscriptStore();
    let told = 0;
    const client = provider({ step: steps(30) });
    const { loop } = run(client, {
      resultChars: 6_000,
      onStepBoundary: () => {
        if (compactions(store) === told) return undefined;
        told = compactions(store);
        return { inject: [`(Ordewell) Your context was just compacted. Your task is:\n\n${brief}\n\nIf what the brief asks is done, commit.`] };
      },
    }, store);
    await loop.runTurn(`${brief}\n\nMore of the prompt.`, never());
    const again = store.entries.flatMap((e) => (e.kind === 'message' && e.message.role === 'user' && e.message.text.startsWith('(Ordewell)') ? [e.message.text] : []));
    expect(again.length).toBeGreaterThan(0);
    for (const words of again) expect(words).toBe('(Ordewell) Your context was just compacted. Your task is:\n\n(as the task message above gives it, still whole)\n\nIf what the brief asks is done, commit.');
    expect(told).toBeLessThanOrEqual(2);
  });
});

describe('the prompt cache', () => {
  it('extends the last request on every step but the one that compacts, which keeps everything up to the summary', async () => {
    const client = provider({ step: steps(40) });
    const { loop, store } = run(client);
    await loop.runTurn(BRIEF, never());
    let broken = 0;
    for (let i = 1; i < client.main.length; i++) {
      const before = client.main[i - 1]!.messages.map((m) => JSON.stringify(m));
      const now = client.main[i]!.messages.map((m) => JSON.stringify(m));
      if (before.every((m, j) => m === now[j])) continue;
      broken += 1;
      expect(now[0]).toBe(before[0]);
    }
    expect(broken).toBe(compactions(store));
  });
});

describe('a summary that cannot be had', () => {
  const empty: Summarizer = (request) => [usage(tokensOf(request), 0), STOP];

  it('is not paid for again and again, and the task goes on inside its window', async () => {
    const client = provider({ step: steps(60), summary: empty, window: 60_000 });
    const { loop, store } = run(client);
    await expect(loop.runTurn(BRIEF, never())).resolves.toEqual({ interrupted: false });
    expect(client.answered).toHaveLength(61);
    expect(client.main.at(-1)?.messages[0]).toEqual({ role: 'user', text: BRIEF });
    expect(client.summaries.length).toBeLessThanOrEqual(compactions(store) * 2 + 2);
  });

  it('is billed when it was empty, as the provider billed it', async () => {
    const client = provider({ step: steps(12), summary: empty });
    const { loop, events } = run(client);
    await loop.runTurn(BRIEF, never());
    expect(eventsOf(events, 'usage').filter((e) => e.record.purpose === 'compaction')).toHaveLength(client.summaries.length);
  });

  it('does not fail the step whose request was refused as too long', async () => {
    const client = provider({ step: steps(30), window: 30_000, summary: empty });
    const { loop } = run(client, { window: 128_000 });
    await expect(loop.runTurn(BRIEF, never())).resolves.toEqual({ interrupted: false });
  });

  it('leaves a usage limit to the step, which pauses the task, and takes no record for it', async () => {
    const client = provider({ step: steps(30), window: 30_000, summary: () => { throw new ModelError({ kind: 'usage-limit', message: 'out of credits' }); } });
    const { loop, store } = run(client, { window: 128_000 });
    await expect(loop.runTurn(BRIEF, never())).rejects.toMatchObject({ kind: 'usage-limit' });
    expect(compactions(store)).toBe(0);
  });

  it('is taken from the first reply when the call for its missing heading fails', async () => {
    const client = provider({
      step: steps(11),
      summary: (request, i) => {
        if (i > 0) throw new ModelError({ kind: 'transient', message: 'overloaded' });
        return [text('## Objective\nThe first reply.'), usage(tokensOf(request)), STOP];
      },
    });
    await run(client).loop.runTurn(BRIEF, never());
    expect(summaryIn(client.main.at(-1))).toContain('The first reply.');
  });

  it('is asked for once more, shorter and with more room, when the output limit cut it off', async () => {
    const client = provider({ step: steps(11), summary: (request, i) => (i === 0 ? [text('## Objective\nhalf'), usage(tokensOf(request), 4_096), { type: 'finish', reason: 'length' }] : [text(SUMMARY), usage(100), STOP]) });
    const { loop } = run(client, { model: { ...defaultModelInfo('openrouter', 'mock/test'), contextWindow: 60_000, maxOutputTokens: 32_000 } });
    await loop.runTurn(BRIEF, never());
    expect(client.summaries[1]?.maxOutputTokens).toBeGreaterThan(client.summaries[0]?.maxOutputTokens ?? 0);
    expect(JSON.stringify(client.summaries[1]?.messages.at(-1))).toMatch(/cut off/);
  });

  it('is cut to its share when it is far too long, every section kept', async () => {
    const long = SUMMARY.replace('body of Decisions', prose(100_000));
    const client = provider({ step: steps(11), summary: () => [text(long), usage(100), STOP] });
    await run(client).loop.runTurn(BRIEF, never());
    const kept = summaryIn(client.main.at(-1));
    expect(kept.length).toBeLessThan(60_000);
    expect(kept).toContain('body of Next Move');
    expect(kept).toContain('body of Important Context');
  });
});

describe('a window that is not what was expected', () => {
  it('shrinks a refused step from the smaller window already in force, however much one step added', async () => {
    let calls = 0;
    const client = provider({ step: (n) => (n === 20 ? Array.from({ length: 6 }, (_, i) => call(`b${i}`, 'note', { big: i })) : steps(30)(n)), window: 16_000 });
    const { loop } = run(client, { window: 128_000, taskTools: fakeTaskTools(['note'], async (_name, args) => { calls += 1; return { text: prose('big' in (args as object) ? 40_000 : 8_000) }; }) });
    await expect(loop.runTurn(BRIEF, never())).resolves.toEqual({ interrupted: false });
    expect(calls).toBeGreaterThan(30);
  });

  it('takes the window a refusal states, rather than paying for a summary at every size above it', async () => {
    const client = provider({ step: steps(20), window: 32_768, refusal: 'This model\'s maximum context length is 32768 tokens. However, you requested 40000 tokens.' });
    const { loop } = run(client, { window: 128_000 });
    await loop.runTurn(BRIEF, never());
    expect(client.main.length - client.answered.length).toBe(1);
  });

  it('gets under a window far smaller than assumed that the refusal does not state', async () => {
    const client = provider({ step: steps(30), window: 16_000 });
    const { loop } = run(client, { window: 128_000, resultChars: 8_000 });
    await expect(loop.runTurn(BRIEF, never())).resolves.toEqual({ interrupted: false });
    expect(client.main.at(-1)?.messages[0]).toEqual({ role: 'user', text: BRIEF });
  });

  it('does not compact on every step when what is always kept is past the start', async () => {
    const brief = `${BRIEF}\n\n${prose(140_000)}`;
    const client = provider({ step: steps(30) });
    const { loop, store } = run(client, { window: 200_000, compactAt: 32_000, resultChars: 2_000 });
    await loop.runTurn(brief, never());
    expect(compactions(store)).toBeLessThanOrEqual(4);
  });

  it('compacts again by size, not by a message count left over from before the window shrank', async () => {
    let failing = true;
    const client = provider({ step: steps(110), window: 46_000, summary: (request) => (failing ? [usage(10, 0), STOP] : [text(SUMMARY), usage(tokensOf(request)), STOP]) });
    const { loop } = run(client, { window: 60_000, resultChars: 4_000, onStepBoundary: ({ step }) => { failing = step < 46; } });
    await loop.runTurn(BRIEF, never());
    expect(client.main.length - client.answered.length).toBeLessThanOrEqual(1);
  });
});

describe('a provider that silently cuts the prompt', () => {
  it('is noticed from its own count, said once, and compacted under what it reads', async () => {
    const client = provider({ step: steps(40), cutsAt: 16_000 });
    const { loop, events } = run(client, { window: 128_000, resultChars: 8_000 });
    await loop.runTurn(BRIEF, never());
    expect(eventsOf(events, 'command_output').filter((e) => /reads only/.test(e.text))).toHaveLength(1);
    expect(client.main.slice(20).filter((r) => tokensOf(r) > 16_000)).toEqual([]);
    expect(client.main.at(-1)?.messages[0]).toEqual({ role: 'user', text: BRIEF });
  });

  it('is noticed below a start set under twice what it reads', async () => {
    const client = provider({ step: steps(40), cutsAt: 16_000 });
    const { loop, events } = run(client, { window: 128_000, compactAt: 32_000, resultChars: 4_000 });
    await loop.runTurn(BRIEF, never());
    expect(eventsOf(events, 'command_output').filter((e) => /reads only/.test(e.text))).toHaveLength(1);
    expect(client.main.slice(26).filter((r) => tokensOf(r) > 16_000)).toEqual([]);
  });

  it.each([
    // A server that counts only what its cache did not serve, from a short first request on.
    ['only what is new', (sent: number, before: number) => sent - before],
    // Rules and padding: many characters to a token.
    ['few tokens for repetitive output', (sent: number) => Math.ceil(sent / 4)],
  ])('is not suspected of a count of %s', async (_what, count) => {
    const client = provider({ step: steps(30) });
    let before = 0;
    const counted: ModelClient = {
      ...client,
      async *stream(request, signal) {
        const sent = tokensOf(request);
        for await (const event of client.stream(request, signal)) yield event.type === 'usage' && request.tools.length > 0 ? usage(count(sent, before)) : event;
        if (request.tools.length > 0) before = sent;
      },
    };
    const { loop, events, store } = run(counted, { window: 200_000 });
    await loop.runTurn(BRIEF, never());
    expect(eventsOf(events, 'command_output').filter((e) => /reads only/.test(e.text))).toEqual([]);
    expect(compactions(store)).toBeLessThanOrEqual(1);
  });

  it('is not suspected of a count that leaves out what its cache read', async () => {
    // The first request counted whole, each later one only by what was new.
    const client = provider({ step: steps(12) });
    const counted: ModelClient = {
      ...client,
      async *stream(request, signal) {
        const first = client.main.length === 0;
        for await (const event of client.stream(request, signal)) yield event.type === 'usage' && !first && request.tools.length > 0 ? usage(600) : event;
      },
    };
    const { loop, events, store } = run(counted, { window: 128_000 });
    await loop.runTurn(BRIEF, never());
    expect(eventsOf(events, 'command_output').filter((e) => /reads only/.test(e.text))).toEqual([]);
    expect(compactions(store)).toBe(0);
  });
});

describe('a continued attempt', () => {
  it('keeps the earlier messages, its own opening one and the files edited, over its next compactions', async () => {
    const store = new MemoryTranscriptStore();
    const first = provider({ step: (n) => (n === 1 ? [call('w', 'write', { path: 'src/first.ts', content: 'export {};\n' })] : steps(20)(n)) });
    await run(first, { onStepBoundary: ({ step }) => (step === 2 ? { inject: ['Never use --hard.'] } : undefined) }, store).loop.runTurn(BRIEF, never());
    expect(compactions(store)).toBeGreaterThan(0);

    const second = provider({ step: steps(30) });
    await run(second, {}, store).loop.runTurn('The review found two defects: fix both.', never());
    const last = second.main.at(-1);
    expect(last?.messages[0]).toEqual({ role: 'user', text: BRIEF });
    expect(userTexts(last)).toEqual(expect.arrayContaining(['Never use --hard.', 'The review found two defects: fix both.']));
    expect(summaryIn(last)).toContain('src/first.ts');
  });

  it('does not carry Ordewell\'s own notes, nor the brief it repeats after a compaction, as messages to keep', async () => {
    let told = 0;
    const store = new MemoryTranscriptStore();
    const client = provider({ step: steps(90) });
    const { loop } = run(client, {
      stepLimit: 120,
      taskTools: fakeTaskTools(['note', 'task_complete'], async () => ({ text: prose(20_000) })),
      onStepBoundary: () => {
        if (compactions(store) === told) return undefined;
        told = compactions(store);
        return { inject: [`(Ordewell) Your context was just compacted. Your task is:\n\n${BRIEF}`] };
      },
    }, store);
    await loop.runTurn(BRIEF, never());
    expect(told).toBeGreaterThanOrEqual(10);
    const texts = userTexts(client.main.at(-1));
    expect(texts.filter((t) => t.includes('just compacted')).length).toBeLessThanOrEqual(1);
    expect(texts.filter((t) => /^\[(Ordewell|calls)/.test(t)).length).toBeLessThanOrEqual(1);
  });
});
