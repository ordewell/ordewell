import type { AgentEvent } from '../AgentAdapter';
import type { UsageRecord } from '../../../models/Usage';
import { imageLine, isModelError } from '../../model';
import type { ModelClient, ModelMessage, ModelRequest, ModelUsage, SystemPart, ToolDefinition } from '../../model';
import { statedLimits } from '../../modelPlannerChat';
import type { ModelInfo } from './models';
import type { CompactionEntry, LoadedTranscript, TranscriptStore } from './transcript';
import { clampTaskCompactAt, type TaskCompactAt } from '../../taskCompactWindow';
import { textHead, textTail } from '../../../utils/textCut';
import { CHARS_PER_TOKEN, estimateTokens } from '../../../utils/tokenEstimate';

/**
 * Context compaction for the built-in runner (ADR-0070): spend fewer tokens
 * without losing the task. When the next prompt would not leave room to work,
 * the middle of the conversation is replaced by a model-written summary. The
 * task message (its prompt and the earlier tasks' handoffs), the messages sent
 * to the task since and the newest messages stay word for word. The compacted
 * conversation is one transcript line, so a resume continues from it.
 */

/** Room left for the next reply and the next tool results: 15% of the window, never under 16k tokens. */
export const RESERVE_FRACTION = 0.15;
export const RESERVE_MIN_TOKENS = 16_000;

/**
 * A compaction that would start below this share of the window is not one:
 * with a window under about 32k the reserve alone is the whole window, and
 * compacting on every step would leave no conversation to keep.
 */
const THRESHOLD_FLOOR_FRACTION = 0.5;

/** How much of the window the verbatim tail may take. */
export const TAIL_FRACTION = 0.25;

/** How much of the window the messages sent to the task, kept word for word, may take; past it the newest that fit stay. */
export const KEPT_FRACTION = 0.2;

/** The shares of the window, or of the refused prompt where that was smaller, an overflow retry shrinks the request to, tried in order (then it fails). */
export const OVERFLOW_FRACTIONS: readonly number[] = [0.85, 0.7, 0.5, 0.35];

const MESSAGE_OVERHEAD_CHARS = 12;

/** The longest summary asked for, and the least a summary is assumed to take when sizing what is left. */
const SUMMARY_MAX_OUTPUT_TOKENS = 8_000;

/**
 * How far the prompt grows after a compaction, or a try at one, before the
 * next: a share of the start, so one whose kept parts alone pass the start
 * does not pay for a summary on every step.
 */
const REGROWTH_FRACTION = 0.15;
const REGROWTH_MIN_TOKENS = 4_000;

/** Summaries in a row that fail before a compaction goes on without one. */
const SUMMARY_TRIES = 2;

/** Under this many replaced tokens a compaction before a request frees less than its summary costs. */
const WORTH_REPLACING_TOKENS = 2_000;

/** Below this a provider's low count of a prompt says nothing: a short prompt's estimate is mostly error. */
const CUT_MIN_TOKENS = 4_000;

/** A count this much above the highest is a prompt read further, not the noise of a server that cuts by whole messages. */
const PEAK_MARGIN = 1.05;

/** The changed files a summary names, the latest: a task that changed more has them in its working tree. */
const FILES_NAMED = 100;

export function compactionReserve(contextWindow: number): number {
  return Math.max(RESERVE_MIN_TOKENS, Math.ceil(contextWindow * RESERVE_FRACTION));
}

/** The estimated prompt size above which the conversation is compacted before the next request. */
export function compactionThreshold(contextWindow: number): number {
  return Math.max(contextWindow - compactionReserve(contextWindow), Math.floor(contextWindow * THRESHOLD_FLOOR_FRACTION));
}

/** The most a summary takes: its reply is asked for at this, and one longer is cut to it. */
function summaryTokens(model: ModelInfo, window: number): number {
  return Math.min(SUMMARY_MAX_OUTPUT_TOKENS, model.maxOutputTokens, Math.max(1_000, Math.floor(window * 0.1)));
}

export function shouldCompact(estimatedPrompt: number, contextWindow: number, startAt?: number): boolean {
  return estimatedPrompt > Math.min(startAt ?? Infinity, compactionThreshold(contextWindow));
}

/**
 * The least context a set start size compacts from. Below it what a compaction
 * keeps (the system prompt and tools, the task message, a summary of up to
 * {@link SUMMARY_MAX_OUTPUT_TOKENS} and a verbatim tail) would leave too little
 * room under the start to work in before the next one.
 */
export const COMPACT_AT_MIN_TOKENS = 32_000;

/**
 * Where a task on this runner starts compacting under `taskCompactAt`. `auto`
 * is the capacity guard ({@link compactionThreshold}); a number is held
 * between {@link COMPACT_AT_MIN_TOKENS} and that guard, with one line to `log`
 * when it moves. `off` cannot mean no compaction: the loop is Ordewell's own,
 * and with nothing compacting it would run into the provider's overflow
 * error, so it is `auto`, said in one line.
 */
export function compactionStart(window: number, at: TaskCompactAt, runner: string, log: (line: string) => void): number {
  const guard = compactionThreshold(window);
  if (at === 'off') {
    log(`${runner}: taskCompactAt off is not honoured: without compaction this runner would run into the provider's context limit, so it compacts as auto does, from ${guard} tokens.`);
  }
  if (typeof at !== 'number') return guard;
  return clampTaskCompactAt(at, { min: Math.min(COMPACT_AT_MIN_TOKENS, guard), max: guard }, runner, log);
}

/** `376k`, `1.05M`: a size as the model reads it, rounded, since the figures behind it are estimates past the last count. */
export function formatTokens(tokens: number): string {
  // From 999,500 the thousands round to 1000k, which is 1M.
  if (tokens >= 999_500) return `${Number((tokens / 1_000_000).toFixed(2))}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}

/**
 * What the model is shown of its own context: the fill, the window it is of
 * and, when a compaction point is in force, where compaction starts. It is
 * said as a fact so the model never has to guess how much room is left
 * (ADR-0070).
 */
export function contextFillText(fill: number, window: number, compactAt?: number): string {
  const start = compactAt !== undefined ? `; compaction starts at ${formatTokens(compactAt)}` : '';
  return `context: ${fillOfWindow(fill, window)}${start}`;
}

/** `376k of 1.05M tokens (36%)`. */
export function fillOfWindow(fill: number, window: number): string {
  return `${formatTokens(fill)} of ${formatTokens(window)} tokens (${Math.round((fill / window) * 100)}%)`;
}

export function messageChars(message: ModelMessage): number {
  let chars = MESSAGE_OVERHEAD_CHARS;
  if (message.role === 'tool') {
    for (const result of message.results) chars += result.callId.length + result.name.length + result.output.length;
    return chars;
  }
  chars += message.text.length;
  if (message.role === 'assistant') {
    for (const call of message.toolCalls ?? []) chars += call.id.length + call.name.length + call.rawArguments.length;
    if (message.providerState) chars += JSON.stringify(message.providerState).length;
  }
  return chars;
}

export function estimateMessageTokens(message: ModelMessage): number {
  return estimateTokens(messageChars(message));
}

/** The tokens the system prompt and tool list take on every request. */
export function estimateFixedTokens(system: readonly SystemPart[], tools: readonly ToolDefinition[]): number {
  return estimateTokens(system.reduce((sum, part) => sum + part.text.length, 0) + JSON.stringify(tools).length);
}

/**
 * The next prompt's size: the provider's own count of the last request and its
 * reply, plus an estimate of everything recorded since. With no count (a fresh
 * attempt, or the step after a compaction) the whole prompt is estimated.
 */
export function estimatePromptTokens(transcript: Readonly<LoadedTranscript>, fixedTokens: number): number {
  const { measured, messages } = transcript;
  if (measured && measured.covers <= messages.length) {
    return measured.tokens + sumTokens(messages.slice(measured.covers));
  }
  return fixedTokens + sumTokens(messages);
}

function sumTokens(messages: readonly ModelMessage[]): number {
  return messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
}

export interface TailSplit {
  /** Leading messages kept word for word: the task message. */
  head: number;
  /** The first message of the verbatim tail; `head`..`tailFrom` is what a summary replaces. */
  tailFrom: number;
}

/**
 * Where the conversation is cut. The head is the task message. The tail starts
 * at a user or an assistant message, never at a tool result, so a call is never
 * apart from its result. The earliest such start that leaves the tail within
 * `tailBudget` is taken, to keep the most: preferring a user message kept only
 * a note that had just arrived, and summarized the steps before it that fit.
 * Unless `allowEmptyTail`, the newest start is kept even over budget, and with
 * it the calls whose results the model has not read yet, though a message came
 * after them: a summary is no substitute for the step it is acting on.
 * Nothing between head and tail means there is nothing to compact.
 */
export function splitForCompaction(
  messages: readonly ModelMessage[],
  tailBudget: number,
  options: { allowEmptyTail?: boolean } = {},
): TailSplit | undefined {
  const head = messages[0]?.role === 'user' ? 1 : 0;
  const suffix: number[] = new Array<number>(messages.length + 1).fill(0);
  for (let i = messages.length - 1; i >= 0; i--) suffix[i] = (suffix[i + 1] ?? 0) + estimateMessageTokens(messages[i] as ModelMessage);

  const starts = messages.flatMap((message, i) => (i >= head && message.role !== 'tool' ? [i] : []));
  const fits = starts.find((i) => (suffix[i] ?? 0) <= tailBudget);
  const lastReply = messages.map((message) => message.role).lastIndexOf('assistant');
  const unread = messages[lastReply + 1]?.role === 'tool' && lastReply >= head ? lastReply : Infinity;
  const tailFrom = options.allowEmptyTail ? fits ?? messages.length : Math.min(fits ?? starts.at(-1) ?? head, unread);
  return tailFrom > head ? { head, tailFrom } : undefined;
}

/**
 * Ordewell's own words to the model, which bind nothing once acted on: the
 * loop's notes and counts, and the brief said again after a compaction, whose
 * original is the head. Read from the text, so a transcript written before
 * this keeps its messages too.
 */
const OWN_NOTE = /^(?:\[Ordewell\]|\[calls: |\[context: |\(Ordewell\)[^\n]*\bcompacted\b)/;
const BRIEF_AGAIN = /^\(Ordewell\)[^\n]*\bcompacted\b/;

/**
 * The message that says the brief again after a compaction (ADR-0018 C3),
 * without the parts `task`, the task message, holds: on this runner that one is
 * still whole above the summary, and a long brief said twice filled the room the
 * compaction had made and brought on the next. Any other message is returned
 * as it is.
 */
export function withoutRepeatedBrief(text: string, task: string): string {
  if (!BRIEF_AGAIN.test(text)) return text;
  const parts = text.split('\n\n');
  const repeated = parts.map((part) => part.trim() !== '' && task.includes(part));
  return parts.flatMap((part, i) => (!repeated[i] ? [part] : repeated[i - 1] ? [] : ['(as the task message above gives it, still whole)'])).join('\n\n');
}

/** Whether a message was sent to the task: by the user, the planner, or as the opening of a continued attempt. */
function sentToTask(message: ModelMessage): boolean {
  return message.role === 'user' && !OWN_NOTE.test(message.text) && !isSummaryMessage(message);
}

/** The messages sent to the task between head and tail that fit `budget` whole, the newest first to be let in; one never fits in part. */
function keptBetween(messages: readonly ModelMessage[], split: TailSplit, budget: number): number[] {
  const kept: number[] = [];
  let left = budget;
  for (let i = split.tailFrom - 1; i >= split.head; i--) {
    const message = messages[i] as ModelMessage;
    const tokens = estimateMessageTokens(message);
    if (!sentToTask(message) || tokens > left) continue;
    kept.unshift(i);
    left -= tokens;
  }
  return kept;
}

/** The files the calls among `messages` changed through the file tools, by the path the model gave; a refused call changed none. */
function filesChanged(messages: readonly ModelMessage[]): string[] {
  const failed = new Set(messages.flatMap((m) => (m.role === 'tool' ? m.results.filter((r) => r.isError).map((r) => r.callId) : [])));
  return messages.flatMap((m) => (m.role === 'assistant' ? m.toolCalls ?? [] : []).flatMap((call) => {
    const { path } = call.arguments;
    return (call.name === 'edit' || call.name === 'write') && typeof path === 'string' && !failed.has(call.id) ? [path] : [];
  }));
}

// ─── The summary ────────────────────────────────────────────────────────────

/** The headings every summary has, in order; `level` is the markdown depth. */
export const SUMMARY_HEADINGS: readonly { name: string; level: 2 | 3 }[] = [
  { name: 'Objective', level: 2 },
  { name: 'Requirements', level: 2 },
  { name: 'Decisions', level: 2 },
  { name: 'Work State', level: 2 },
  { name: 'Completed', level: 3 },
  { name: 'Active', level: 3 },
  { name: 'Blocked', level: 3 },
  { name: 'Next Move', level: 2 },
  { name: 'Relevant Files', level: 2 },
  { name: 'Important Context', level: 2 },
];

const HEADING_LINE = /^\s{0,3}#{1,6}\s*(.*?)\s*:?\s*#*\s*$/;

function headingName(line: string): string | undefined {
  const text = HEADING_LINE.exec(line)?.[1]?.toLowerCase();
  return SUMMARY_HEADINGS.find((heading) => heading.name.toLowerCase() === text)?.name;
}

export function missingHeadings(summary: string): string[] {
  const present = new Set(summary.split('\n').flatMap((line) => headingName(line) ?? []));
  return SUMMARY_HEADINGS.filter((heading) => !present.has(heading.name)).map((heading) => heading.name);
}

const NOT_RECORDED = '(not recorded)';

/**
 * The summary with every heading, in order and at its level. A model that
 * still leaves one out after its reminder gets it filled with a plain "not
 * recorded", so what the next step reads always has the same shape. One longer
 * than `maxChars` is cut within its longest sections, never by losing the last.
 */
export function normalizeSummary(summary: string, maxChars = Infinity): string {
  const sections = new Map<string, string[]>();
  const preamble: string[] = [];
  let current: string[] = preamble;
  for (const line of summary.trim().split('\n')) {
    const name = headingName(line);
    if (name !== undefined && !sections.has(name)) {
      current = [];
      sections.set(name, current);
    } else {
      current.push(line);
    }
  }
  // Words before the first heading are still the model's, so they open the objective.
  const objective = sections.get('Objective');
  if (preamble.some((line) => line.trim() !== '')) {
    if (objective) objective.unshift(...preamble);
    else sections.set('Objective', preamble);
  }
  const bodies = SUMMARY_HEADINGS.map((heading) => (sections.get(heading.name) ?? []).join('\n').trim() || NOT_RECORDED);
  const cap = sectionCap(bodies.map((body) => body.length), maxChars);
  return SUMMARY_HEADINGS.map((heading, i) => {
    const body = bodies[i] as string;
    return `${'#'.repeat(heading.level)} ${heading.name}\n${body.length > cap ? `${textHead(body, cap)}\n${SECTION_CUT}` : body}`;
  }).join('\n\n');
}

const SECTION_CUT = '[section cut: too long]';

/** The length past which a section is cut so all fit `max`: what short sections leave goes to the long ones. */
function sectionCap(lengths: readonly number[], max: number): number {
  if (lengths.reduce((sum, n) => sum + n, 0) <= max) return Infinity;
  let left = max;
  const ascending = [...lengths].sort((a, b) => a - b);
  for (const [i, length] of ascending.entries()) {
    const share = Math.floor(left / (ascending.length - i));
    if (length > share) return share;
    left -= length;
  }
  return Infinity;
}

const SUMMARY_SYSTEM = [
  'You write the working memory of a coding agent whose context is being compacted. The agent will continue its task from the task message and the messages sent to it, which it keeps word for word, your summary and the most recent steps. Of the rest, anything you leave out is lost to it.',
  'Write the summary in exactly these markdown sections, in this order, with these headings:',
  ...SUMMARY_HEADINGS.map((heading) => `${'#'.repeat(heading.level)} ${heading.name}`),
  'Objective: what the task asks, in the task message\'s own terms, in a line or two. Requirements: every constraint and acceptance condition a [user] message or the work itself added to the task message, in its exact words; never loosen or reinterpret one. Decisions: choices made and why, including approaches ruled out. Work State: Completed (what is done and verified, with the command and result), Active (what is in progress and its state), Blocked (what is stuck and on what). Next Move: the single next action. Relevant Files: paths with one line each on what matters there (changed, read, still to change). Important Context: facts the agent would otherwise have to rediscover (error messages, command lines, values, names, outputs it depends on), and any process left running in the background, with its pid and log file.',
  'Be specific and keep exact identifiers, paths, commands and numbers. Do not invent work that was not done. If you are given an earlier summary, it is all that is left of the work before this part: carry forward what is still true. Write only the summary, with no preface.',
].join('\n\n');

const FILE_TAIL = '[output truncated]';

/** The conversation as plain text for the summary call: no tool calls, so the call needs no tool list. */
export function renderConversation(messages: readonly ModelMessage[], maxResultChars: number): string {
  const clip = (text: string): string => (text.length > maxResultChars ? `${textHead(text, maxResultChars)}\n${FILE_TAIL}` : text);
  const blocks: string[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      // A summary is text: each file the message carried is named in its place, as an image too old to send is.
      const files = (message.parts ?? []).map((part) => (part.type === 'image' ? imageLine(part) : `[pdf: ${part.name ?? 'unnamed'}]`));
      blocks.push(['[user]', ...files, message.text].join('\n'));
    } else if (message.role === 'assistant') {
      const calls = (message.toolCalls ?? []).map((call) => `[tool call ${call.name}] ${clip(call.rawArguments)}`);
      blocks.push([`[assistant]${message.text ? `\n${message.text}` : ''}`, ...calls].join('\n'));
    } else {
      for (const result of message.results) {
        blocks.push(`[tool result ${result.name}${result.isError ? ' (error)' : ''}]\n${clip(result.output)}`);
      }
    }
  }
  return blocks.join('\n\n');
}

/**
 * The rendering that fits `maxChars`: tool output is clipped harder until it
 * does, and then the oldest part is dropped, since a summary of the newest
 * part of a long middle serves the task better than a failed call.
 */
function fitConversation(messages: readonly ModelMessage[], maxChars: number): string {
  for (const cap of [4_000, 1_500, 500, 150]) {
    const text = renderConversation(messages, cap);
    if (text.length <= maxChars) return text;
  }
  const text = renderConversation(messages, 150);
  return `[earlier conversation omitted]\n${textTail(text, maxChars)}`;
}

/** What the summaries among `messages` say, and the other messages. */
function apartFromSummaries(messages: readonly ModelMessage[]): { earlier: string; rest: ModelMessage[] } {
  const earlier = messages.flatMap((m) => (m.role === 'user' && isSummaryMessage(m) ? [/<summary>\n([\s\S]*)\n<\/summary>/.exec(m.text)?.[1] ?? m.text] : []));
  return { earlier: earlier.join('\n\n'), rest: messages.filter((m) => !isSummaryMessage(m)) };
}

/**
 * What the summary call reads, within `maxChars`. The earlier summary is all
 * that is left of the work before it, so it is set apart and never dropped as
 * the oldest part of a long conversation is; the task message is there to be
 * read against, not summarized.
 */
function summaryInput(middle: readonly ModelMessage[], task: string | undefined, maxChars: number): string {
  const { earlier, rest } = apartFromSummaries(middle);
  const shownTask = task === undefined ? '' : task.length > maxChars / 4 ? `${textHead(task, Math.floor(maxChars / 4))}\n${FILE_TAIL}` : task;
  const shownEarlier = earlier.length > maxChars / 2 ? normalizeSummary(earlier, Math.floor(maxChars / 2)) : earlier;
  const conversation = fitConversation(rest, Math.max(Math.min(500, maxChars), maxChars - shownTask.length - shownEarlier.length));
  return [
    ...(shownTask ? [`The task message, which the agent keeps:\n\n<task>\n${shownTask}\n</task>`] : []),
    ...(shownEarlier ? [`The earlier summary, which yours replaces:\n\n<earlier-summary>\n${shownEarlier}\n</earlier-summary>`] : []),
    `Here is the part of the conversation to summarize.\n\n<conversation>\n${conversation}\n</conversation>`,
    'Write the summary now, with every heading.',
  ].join('\n\n');
}

interface SummaryReply {
  text: string;
  /** The reply stopped at its output limit. */
  cutOff: boolean;
}

async function collect(client: ModelClient, request: ModelRequest, signal: AbortSignal | undefined, onUsage: (usage: ModelUsage) => void): Promise<SummaryReply> {
  let text = '';
  let cutOff = false;
  for await (const event of client.stream(request, signal)) {
    if (event.type === 'text-delta') text += event.text;
    else if (event.type === 'usage') onUsage(event.usage);
    else if (event.type === 'finish') cutOff = event.reason === 'length';
  }
  return { text, cutOff };
}

function addUsage(a: ModelUsage | undefined, b: ModelUsage | undefined): ModelUsage | undefined {
  if (!a || !b) return a ?? b;
  const sum = (x: number | undefined, y: number | undefined): number | undefined => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  const out: ModelUsage = {};
  for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const) {
    const value = sum(a[key], b[key]);
    if (value !== undefined) out[key] = value;
  }
  if (a.cost && b.cost && a.cost.currency === b.cost.currency) out.cost = { amount: a.cost.amount + b.cost.amount, currency: a.cost.currency };
  else if (a.cost ?? b.cost) out.cost = (a.cost ?? b.cost) as NonNullable<ModelUsage['cost']>;
  return out;
}

/**
 * One summary of `middle`: a call with no tools, and one more if the first
 * left a heading out or was cut off at its output limit, which then gets twice
 * the room and is told to write less. A prompt refused as too long is sent once
 * more at half the length. An empty reply is an error, not a summary. Every
 * call's spend goes to `onUsage` as it is reported, a failed one's included.
 */
export async function summarize(
  client: ModelClient,
  model: ModelInfo,
  middle: readonly ModelMessage[],
  options: { maxInputChars: number; task?: string; maxOutputTokens?: number; signal?: AbortSignal; onUsage?: (usage: ModelUsage) => void },
): Promise<{ summary: string; usage?: ModelUsage }> {
  const maxOutputTokens = options.maxOutputTokens ?? summaryTokens(model, model.contextWindow);
  let usage: ModelUsage | undefined;
  const ask = (messages: ModelMessage[], room: number): Promise<SummaryReply> => collect(
    client,
    { model: model.model, system: [{ text: SUMMARY_SYSTEM }], messages, tools: [], maxOutputTokens: room },
    options.signal,
    (spent) => {
      usage = addUsage(usage, spent);
      options.onUsage?.(spent);
    },
  );
  const given = (maxChars: number): ModelMessage => ({ role: 'user', text: summaryInput(middle, options.task, maxChars) });
  let opening = given(options.maxInputChars);
  let reply: SummaryReply;
  try {
    reply = await ask([opening], maxOutputTokens);
  } catch (err) {
    if (!isModelError(err) || err.kind !== 'context-overflow') throw err;
    opening = given(Math.floor(options.maxInputChars / 2));
    reply = await ask([opening], maxOutputTokens);
  }
  const missing = missingHeadings(reply.text);
  if (reply.cutOff || (reply.text.trim() !== '' && missing.length > 0)) {
    const again: ModelMessage[] = reply.cutOff
      // Without the partial reply: it is what ran too long, and may be empty where thinking took the whole of it.
      ? [{ role: 'user', text: `Your last summary was cut off at its output limit of ${maxOutputTokens} tokens. Write the whole summary again, with every required heading in order, in at most ${Math.floor(maxOutputTokens / 2)} tokens, and keep any thinking short.` }]
      : [
        { role: 'assistant', text: reply.text },
        { role: 'user', text: `Your summary is missing these headings: ${missing.join(', ')}. Write the whole summary again, with every required heading in order.` },
      ];
    let second: SummaryReply = { text: '', cutOff: false };
    try {
      second = await ask([opening, ...again], reply.cutOff ? Math.min(maxOutputTokens * 2, model.maxOutputTokens) : maxOutputTokens);
    } catch (err) {
      // The first reply is paid for, and lacking a heading or its end is better than no summary.
      if (reply.text.trim() === '' || options.signal?.aborted || endsEveryCall(err)) throw err;
    }
    if (second.text.trim() !== '' && (reply.text.trim() === '' || !second.cutOff || missingHeadings(second.text).length <= missing.length)) reply = second;
  }
  if (reply.text.trim() === '') throw new Error('The model returned an empty summary.');
  return { summary: normalizeSummary(reply.text, maxOutputTokens * CHARS_PER_TOKEN), ...(usage ? { usage } : {}) };
}

/** A refused key or a usage limit: no call would go through, so it is the step's to report and says nothing of the summary. */
function endsEveryCall(err: unknown): boolean {
  return isModelError(err) && (err.kind === 'usage-limit' || err.kind === 'auth');
}

/**
 * What stands in for a summary no call could write: the earlier summary and
 * the record itself, shortened, newest part last. Worse than a summary, and
 * better than failing a task whose next request no longer fits.
 */
function recordInPlace(middle: readonly ModelMessage[], maxChars: number): string {
  const { earlier, rest } = apartFromSummaries(middle);
  const before = earlier.length > maxChars / 2 ? normalizeSummary(earlier, Math.floor(maxChars / 2)) : earlier;
  return [before, 'No summary of the messages after that could be written. Their record, shortened:', fitConversation(rest, Math.max(Math.min(500, maxChars), maxChars - before.length))].filter((part) => part !== '').join('\n\n');
}

const SUMMARY_PREFIX = 'Your context was compacted.';

/** The context a compaction left: what the summary tells the model of its room. */
export interface ContextFill {
  tokens: number;
  window: number;
  /** Where compaction starts again, when a compaction point is in force. */
  startAt?: number;
}

/** What a compaction kept beside its summary, which the summary message names. */
export interface KeptBeside {
  /** Messages sent to the task that stay above the summary, and those too long to. */
  messages: number;
  left: number;
  files: readonly string[];
}

/** The user message the summary becomes: said once, so a later reader knows what it stands for. */
export function summaryMessage(summary: string, fill: ContextFill, kept: KeptBeside = { messages: 0, left: 0, files: [] }): Extract<ModelMessage, { role: 'user' }> {
  const again = fill.startAt !== undefined ? `, and compaction starts again at ${formatTokens(fill.startAt)}` : ', and it is compacted for you again as it fills';
  const exact = kept.messages > 0 ? 'The task message above, the messages sent to you since, which follow it,' : 'The task message above';
  const files = kept.files.slice(-FILES_NAMED);
  return {
    role: 'user',
    text: [
      // Said as the routine it is: a model that read compaction as a sign it was running out ended a task with most of its window free.
      `${SUMMARY_PREFIX} ${exact} and the most recent messages below are exact; this summary, written from the messages between them, replaces them and gives way where it differs. Work continues with room restored: your context now holds about ${fillOfWindow(fill.tokens, fill.window)}${again}.`,
      ...(kept.messages > 0 ? ['The messages sent to you still hold, but you have read them before: the summary says what was done about each.'] : []),
      ...(kept.left > 0 ? [`${kept.left} more sent to you, too long to keep whole, ${kept.left === 1 ? 'is' : 'are'} only in the summary.`] : []),
      '<summary>',
      summary,
      '</summary>',
      ...(files.length > 0 ? [`Files you changed with edit or write before the messages below${kept.files.length > files.length ? ` (the latest ${files.length} of ${kept.files.length})` : ''}: ${files.join(', ')}`] : []),
      'Continue the task from "Next Move", and re-read a file before relying on a remembered detail of it.',
    ].join('\n'),
  };
}

function isSummaryMessage(message: ModelMessage | undefined): boolean {
  return message?.role === 'user' && message.text.startsWith(SUMMARY_PREFIX);
}

// ─── The compactor ──────────────────────────────────────────────────────────

export interface CompactorOptions {
  client: ModelClient;
  model: ModelInfo;
  store: TranscriptStore;
  /** The system prompt and tool list every request carries, which count toward the window. */
  tools: readonly ToolDefinition[];
  fallbackSystem: readonly SystemPart[];
  /** Writes a transcript line, secrets redacted (ADR-0061). */
  record: (entry: CompactionEntry) => Promise<void>;
  emit: (event: AgentEvent) => void;
  /** Where a set `taskCompactAt` starts compaction, already held within bounds ({@link compactionStart}); the guard alone when absent. */
  startAt?: number;
}

/** What one compaction aims at: a share of the window with no `target`, else a whole prompt of at most that many tokens. */
interface CompactionPlan {
  target?: number;
  preTokens: number;
}

/** The compaction the loop asks for; each applies to the transcript just loaded. */
export class Compactor {
  /** The estimate the next compaction before a request waits for, set by the last one or the last try at one. */
  private waitUntil = 0;
  /** The same, set by a compaction alone: a try that changed nothing leaves the context as full as the start says. */
  private startsAgainAt = 0;
  /** Summaries that failed since the last one that did not. */
  private failures = 0;
  /** The step whose compaction was last announced: another in the same step only moves the meter. */
  private announcedStep: number | undefined;
  /**
   * The window this attempt runs under: the model's, until the provider
   * refuses a request as too long or is seen to read only part of one. A shrink
   * that let the request through keeps its smaller window for the rest of the
   * attempt, so the next steps compact before they reach the size that was
   * refused (ADR-0070).
   */
  private effectiveWindow: number;
  /** What the shrinks of a refused step are shares of: the window in force, or the prompt refused where that was smaller. */
  private refusedSize: number;
  /** The most prompt tokens the provider has counted since the prompt last shrank, and the estimate of the request it did so on. */
  private peak = { read: 0, sent: 0 };
  private lastSent = 0;
  /** The length the provider was seen to cut prompts at, and the window it took the place of. */
  private cut: { at: number; before: number } | undefined;
  /** A count left out much of its request, so the prompt is estimated whole from then on. */
  private countsShort = false;

  constructor(private readonly options: CompactorOptions) {
    this.effectiveWindow = options.model.contextWindow;
    this.refusedSize = options.model.contextWindow;
  }

  /** The window the meter and the next compaction measure against. */
  get contextWindow(): number {
    return this.effectiveWindow;
  }

  /**
   * Where a set start now has compaction begin: the start, or the guard of a
   * window an overflow left smaller, whichever is lower, and never before the
   * prompt has regrown since the last one. Undefined with no start set, where
   * the guard alone decides (ADR-0018 C4).
   */
  get startTokens(): number | undefined {
    const { startAt } = this.options;
    return startAt === undefined ? undefined : Math.max(this.startUnder(this.effectiveWindow), this.startsAgainAt);
  }

  /**
   * The most a reply may take (ADR-0070): the model's own output limit, held to
   * the room the window keeps above the compaction threshold, so a prompt the
   * guard let through and its reply still fit the window together.
   */
  get replyTokens(): number {
    return Math.min(this.options.model.maxOutputTokens, this.effectiveWindow - compactionThreshold(this.effectiveWindow));
  }

  /** The window in force is the assumed one: no setting, catalog or listing stated it and no overflow has measured it. */
  get windowAssumed(): boolean {
    return this.options.model.contextWindowSource === 'assumed' && this.effectiveWindow === this.options.model.contextWindow;
  }

  /**
   * What the transcript holds as the next prompt: the provider's last count plus
   * an estimate of what came after it, or the whole of it estimated where that
   * is more and the provider's counts have been seen to leave some out.
   */
  fillTokens(transcript: LoadedTranscript): number {
    const fixed = this.fixedTokens(transcript);
    const estimated = estimatePromptTokens(transcript, fixed);
    return this.countsShort ? Math.max(estimated, fixed + sumTokens(transcript.messages.map(shownPart))) : estimated;
  }

  /** The context line the model is shown: its fill of the window in force, and where compaction starts if a point is set. */
  fillText(transcript: LoadedTranscript): string {
    return contextFillText(this.fillTokens(transcript), this.effectiveWindow, this.startTokens);
  }

  /** Compacts when the next prompt passes the threshold; the transcript as it now stands either way. */
  async beforeRequest(transcript: LoadedTranscript, step: number, signal: AbortSignal): Promise<LoadedTranscript> {
    const estimated = this.fillTokens(transcript);
    if (!shouldCompact(estimated, this.effectiveWindow, this.options.startAt) || estimated <= this.waitUntil) return transcript;
    try {
      const compacted = await this.compact(transcript, step, signal, { preTokens: estimated });
      if (compacted) return compacted;
    } catch (err) {
      // A cancelled turn is the turn's to end; any other failure leaves the request as it was, and
      // an overflow then takes the shrink-and-retry path rather than the step being lost here.
      if (signal.aborted) throw err;
    }
    this.waitUntil = this.regrownFrom(estimated, this.effectiveWindow);
    return transcript;
  }

  /**
   * The provider refused the request as too long. The window its refusal states
   * is taken at its word. `first` in its step fixes what {@link shrink} takes its
   * shares of: a prompt refused far below the window says the window is wrong,
   * and shares of that window would only be refused again.
   */
  refused(err: unknown, transcript: LoadedTranscript, first: boolean): void {
    const limits = statedLimits(err);
    const stated = limits?.contextWindow ?? limits?.inputTokenLimit;
    if (stated !== undefined && stated < this.effectiveWindow) this.effectiveWindow = stated;
    if (!first && stated === undefined) return;
    // The larger of the count and the estimate: dense text runs to more tokens than its characters say.
    const sent = Math.max(this.fillTokens(transcript), this.fixedTokens(transcript) + sumTokens(transcript.messages.map(shownPart)));
    this.refusedSize = Math.min(this.effectiveWindow, sent);
  }

  /**
   * After {@link refused}: compact so the whole prompt fits within `fraction` of
   * what was refused. Undefined when that changes nothing, so the caller tries
   * a smaller fraction.
   */
  shrink(transcript: LoadedTranscript, step: number, signal: AbortSignal, fraction: number): Promise<LoadedTranscript | undefined> {
    return this.compact(transcript, step, signal, { target: Math.floor(this.refusedSize * fraction), preTokens: this.fillTokens(transcript) });
  }

  /**
   * Reads the provider's count of a request it answered. Some servers cut a
   * prompt past their context length without a word (Ollama's `num_ctx`), and
   * what goes first is the brief. Between two compactions the prompt only grows,
   * so a count that stands still while the estimate grows by half of it is that
   * length, and becomes the window. A count no larger than what was just added
   * leaves out what a cache served: it says nothing of a window, only that the
   * counts are no measure. A later count above the length taken undoes it.
   */
  counted(request: ModelRequest, inputTokens: number | undefined): void {
    if (inputTokens === undefined) return;
    const sent = estimateFixedTokens(request.system, request.tools) + sumTokens(request.messages.map(shownPart));
    const added = sent - this.lastSent;
    this.lastSent = sent;
    if (this.cut && inputTokens > this.cut.at * PEAK_MARGIN) {
      if (this.effectiveWindow === this.cut.at) this.effectiveWindow = this.cut.before;
      this.cut = undefined;
    }
    if (sent >= CUT_MIN_TOKENS && inputTokens * 2 < sent) this.countsShort = true;
    if (added < 0 || inputTokens > this.peak.read * PEAK_MARGIN) {
      this.peak = { read: inputTokens, sent };
      return;
    }
    const standsStill = sent - this.peak.sent >= Math.max(CUT_MIN_TOKENS / 2, this.peak.read / 2) && inputTokens >= this.peak.read * 0.75;
    if (!standsStill || inputTokens < CUT_MIN_TOKENS / 4 || inputTokens <= added * 1.5 || this.peak.read >= this.effectiveWindow) return;
    this.cut = { at: this.peak.read, before: this.effectiveWindow };
    this.effectiveWindow = this.peak.read;
    this.countsShort = true;
    this.options.emit({
      type: 'command_output',
      text: `[Ordewell] The provider reads only about ${formatTokens(this.peak.read)} tokens of a prompt estimated at ${formatTokens(sent)}, so it cuts the rest without an error. The task's context is now kept under that. A longer context length on the server (Ollama's num_ctx) gives the task more room.`,
    });
  }

  private fixedTokens(transcript: Readonly<LoadedTranscript>): number {
    return estimateFixedTokens(transcript.system ?? this.options.fallbackSystem, this.options.tools);
  }

  /** Where compaction starts under `window`: the start set, or the window's guard where that is lower. */
  private startUnder(window: number): number {
    return Math.min(this.options.startAt ?? Infinity, compactionThreshold(window));
  }

  /** The size a prompt of `tokens` must grow to before compacting it again is worth a summary, half the room left at most. */
  private regrownFrom(tokens: number, window: number): number {
    const least = Math.min(REGROWTH_MIN_TOKENS, Math.floor(window * 0.05));
    return tokens + Math.max(least, Math.min(Math.floor(this.startUnder(window) * REGROWTH_FRACTION), Math.floor((window - tokens) / 2)));
  }

  private async compact(transcript: LoadedTranscript, step: number, signal: AbortSignal, plan: CompactionPlan): Promise<LoadedTranscript | undefined> {
    const { model, store } = this.options;
    const { messages } = transcript;
    const shrinking = plan.target !== undefined;
    const window = plan.target ?? this.effectiveWindow;
    const fixed = this.fixedTokens(transcript);
    const headTokens = messages[0]?.role === 'user' ? estimateMessageTokens(messages[0]) : 0;
    const summaryAllowance = summaryTokens(model, window);
    // A start set below the guard shrinks what is kept in proportion, so it fits well under that start.
    const share = shrinking ? 1 : this.startUnder(window) / compactionThreshold(window);
    const keptBudget = Math.floor(window * KEPT_FRACTION * share);
    const binding = Math.min(keptBudget, sumTokens(messages.slice(1).filter(sentToTask)));
    // A retry's tail shrinks with its target, so each step down leaves less than the one before.
    const tailBudget = shrinking
      ? Math.max(0, Math.min(Math.floor(window * TAIL_FRACTION), window - fixed - headTokens - binding - summaryAllowance))
      : Math.floor(window * TAIL_FRACTION * share);
    const split = splitForCompaction(messages, tailBudget, { allowEmptyTail: shrinking });
    if (!split) return undefined;

    const middle = messages.slice(split.head, split.tailFrom);
    const kept = keptBetween(messages, split, keptBudget);
    const keptMessages = kept.map((i) => messages[i] as ModelMessage);
    const replaced = middle.filter((message) => !keptMessages.includes(message) && !isSummaryMessage(message));
    // Summarizing only the last summary again would spend a call to say the same thing shorter.
    if (replaced.length === 0) return undefined;
    if (!shrinking && sumTokens(replaced) < Math.min(WORTH_REPLACING_TOKENS, Math.floor(window * 0.05))) return undefined;
    const tail = messages.slice(split.tailFrom);
    const { summary, usage } = await this.write(middle, messages[0], { window, maxOutputTokens: summaryAllowance, shrinking }, signal);

    const files = [...new Set([...(transcript.files ?? []), ...filesChanged(middle)].reverse())].reverse();
    const beside: KeptBeside = { messages: kept.length, left: (transcript.left ?? 0) + middle.filter(sentToTask).length - kept.length, files };
    // The window and start in force once this compaction stands: an overflow's shrink moves both.
    const startAfter = (tokens: number): number | undefined => (this.options.startAt === undefined ? undefined : Math.max(this.startUnder(window), this.regrownFrom(tokens, window)));
    const sized = (tokens: number): { message: ReturnType<typeof summaryMessage>; postTokens: number } => {
      const startAt = startAfter(tokens);
      const message = summaryMessage(summary, { tokens, window, ...(startAt !== undefined ? { startAt } : {}) }, beside);
      return { message, postTokens: fixed + headTokens + sumTokens(keptMessages) + estimateMessageTokens(message) + sumTokens(tail) };
    };
    // The message states its own size, so it is sized once to know the figure and again with it.
    const { message, postTokens } = sized(sized(0).postTokens);
    // A summary that is not smaller than what it replaces would only add a call to every compaction.
    if (postTokens >= plan.preTokens && !shrinking) return undefined;
    await this.options.record({
      v: 1,
      kind: 'compaction',
      at: new Date().toISOString(),
      step,
      head: split.head,
      tailFrom: split.tailFrom,
      ...(kept.length > 0 ? { kept } : {}),
      ...(beside.left > 0 ? { left: beside.left } : {}),
      ...(files.length > 0 ? { files } : {}),
      message,
      preTokens: plan.preTokens,
      postTokens,
      ...(usage ? { usage } : {}),
    });
    this.effectiveWindow = window;
    this.waitUntil = this.startsAgainAt = this.regrownFrom(postTokens, window);
    this.announce(step, plan.preTokens, postTokens);
    return store.load();
  }

  /**
   * The summary of `middle`, or its shortened record where none could be had.
   * Before a request the first failure is given up on, as the prompt still fits
   * and a later try may do better; the next one, and any while the request is
   * refused, takes the record, so a model that writes no summary is asked once
   * a compaction and the task goes on. A key or a limit that ends every call is
   * thrown: it is the step's to report, and says nothing of the summary.
   */
  private async write(
    middle: readonly ModelMessage[],
    task: ModelMessage | undefined,
    size: { window: number; maxOutputTokens: number; shrinking: boolean },
    signal: AbortSignal,
  ): Promise<{ summary: string; usage?: ModelUsage }> {
    const { client, model, emit } = this.options;
    let usage: ModelUsage | undefined;
    // The call that writes the summary has the same window, less its own prompt and reply.
    const inputTokens = Math.floor(size.window * (size.shrinking ? 1 : 0.8)) - estimateTokens(SUMMARY_SYSTEM.length) - size.maxOutputTokens;
    try {
      const written = await summarize(client, model, middle, {
        maxInputChars: Math.max(2_000, inputTokens * CHARS_PER_TOKEN),
        maxOutputTokens: size.maxOutputTokens,
        ...(task?.role === 'user' ? { task: task.text } : {}),
        signal,
        onUsage: (spent) => {
          usage = addUsage(usage, spent);
          emit({ type: 'usage', record: compactionUsageRecord(model, spent) });
        },
      });
      this.failures = 0;
      return written;
    } catch (err) {
      if (signal.aborted || endsEveryCall(err)) throw err;
      this.failures += 1;
      const goesOn = size.shrinking || this.failures >= SUMMARY_TRIES;
      const reason = err instanceof Error ? err.message : String(err);
      emit({ type: 'command_output', text: `[Ordewell] The summary of the task's context failed: ${reason} ${goesOn ? 'A shortened record of the messages stands in for it.' : 'It is tried again once the context has grown.'}` });
      if (!goesOn) throw err;
      return { summary: recordInPlace(middle, size.maxOutputTokens * CHARS_PER_TOKEN), ...(usage ? { usage } : {}) };
    }
  }

  /**
   * The task log's compaction line and the meter's reset to the new size. A
   * step compacted again before its request went through (a second refusal) is
   * one compaction to the task: the line is what reminds it of its brief and
   * what running long counts, so only the meter follows the later ones.
   */
  private announce(step: number, preTokens: number, postTokens: number): void {
    const { model, emit } = this.options;
    if (this.announcedStep !== step) emit({ type: 'compaction', trigger: 'auto', preTokens, postTokens });
    this.announcedStep = step;
    const reset: UsageRecord = { source: 'ordewell', model: model.id, compacted: true, contextTokens: postTokens, contextWindow: this.effectiveWindow, ...(this.windowAssumed ? { contextWindowAssumed: true } : {}) };
    emit({ type: 'usage', record: reset });
  }
}

/** A message without its opaque provider state, whose size says little of the tokens it is counted as. */
function shownPart(message: ModelMessage): ModelMessage {
  if (message.role !== 'assistant' || !message.providerState) return message;
  return { role: 'assistant', text: message.text, ...(message.toolCalls ? { toolCalls: message.toolCalls } : {}) };
}

/** The summary call's spend: billed, but an aggregate so it moves no context meter (`purpose`). */
function compactionUsageRecord(model: ModelInfo, usage: ModelUsage): UsageRecord {
  return {
    source: 'ordewell',
    model: model.id,
    aggregate: true,
    purpose: 'compaction',
    ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
    ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
    ...(usage.cacheReadTokens !== undefined ? { cachedInputTokens: usage.cacheReadTokens } : {}),
    ...(usage.cost ? { reportedCost: { amount: usage.cost.amount, currency: usage.cost.currency, kind: 'billed' as const } } : {}),
    ...(usage.provider ? { provider: usage.provider } : {}),
    ...(usage.generationId ? { generationId: usage.generationId } : {}),
  };
}
