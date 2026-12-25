/**
 * How much of its model's window an API planner's next call may fill. The
 * check runs before every call, against the model configured at that moment,
 * so a model switched mid-turn is budgeted on its own window from its next
 * call. A harness planner's agent and every task runner keep their own
 * context; nothing here reaches them.
 *
 * Nothing here is an exact count: no provider counts a prompt offline. What
 * a call costs is estimated from what the provider measured the last call of
 * the same model at, with a margin, and the provider's refusal of a prompt
 * too long stays the backstop. An estimate never leaves this module as usage.
 */

import type { ImageMemory } from './model';
import { PromptCutDetector, type PromptCut } from './promptCut';
import { CHARS_PER_TOKEN, estimateTokens, formatTokens } from '../utils/tokenEstimate';

/** What a provider's own catalog states about a model; either may be unknown. */
export interface ModelLimits {
  /** The whole window: the prompt and the reply together, as an OpenAI-compatible catalog states it. */
  contextWindow?: number;
  /**
   * The longest prompt alone, the reply having a limit of its own, as Gemini
   * states its `inputTokenLimit`. Budgeted on in place of `contextWindow`.
   */
  inputTokenLimit?: number;
  /** The longest reply the provider serves for the model. */
  maxOutputTokens?: number;
}

/** What an API planner reads, before each call, to budget it. */
export interface PlannerContextDeps {
  /** The model's limits from catalogs already held: never awaits a fetch. Undefined or no window: unknown. */
  modelLimits?: (source: string, model: string) => ModelLimits | undefined;
  /** The config file's `plannerAutoCompaction`, read at each call; absent means on. */
  autoCompaction?: () => boolean;
  /** The session's record of the models whose provider refused an image; each client's own when absent. */
  images?: ImageMemory;
}

export const CONTEXT_BUDGET = {
  /** The share of a known window a prompt may fill before older output is pruned. */
  fillShare: 0.9,
  /**
   * Pruning goes on to this share of the ceiling, not just under it, so the
   * next calls do not each prune a little — every pruning changes the prompt's
   * head and voids the provider's prompt cache.
   */
  lowWaterShare: 0.75,
  /** The reply asked for when nothing smaller is known: a whole plan must fit in it. */
  defaultMaxOutputTokens: 32_000,
  /** At most this share of a known window is set aside for the reply, so a small window keeps room for its prompt. */
  maxOutputShare: 0.25,
  /** Before any call was measured: few enough characters to a token that the estimate errs high. */
  defaultCharsPerToken: 3,
  /** A measured ratio is taken as at most this; a provider reporting nonsense must not shrink every estimate. */
  maxCharsPerToken: 6,
  /** Over a measurement of the same model: what was added since may tokenize denser than what was measured. */
  measuredMargin: 1.1,
  /** Over another model's measurement, until this one reports: a different tokenizer. */
  borrowedMargin: 1.25,
};

/** One call's budget on a model whose window is known. */
export interface CallBudget {
  /** The window budgeted on: the whole window, or the prompt's alone where the provider states that. */
  contextWindow: number;
  /** The reply the call asks for. */
  maxOutputTokens: number;
  /** Prompt tokens a call may carry: 90% of the window, and never into the reply's share. */
  ceiling: number;
  /** The most the prompt can hold at all: past it, a call is refused rather than sent. */
  promptLimit: number;
  /** Where pruning stops once it has started. */
  lowWater: number;
}

/**
 * The reply a call asks for: `wanted`, or the provider's cap when it states a
 * lower one, and on a known whole window no more than its share of it. An
 * OpenAI-compatible window holds prompt and reply together, so asking for more
 * than is left fails the call or, on some servers, cuts the prompt. A limit on
 * the prompt alone leaves the reply its own.
 */
export function replyTokens(limits: ModelLimits | undefined, wanted = CONTEXT_BUDGET.defaultMaxOutputTokens): number {
  const cap = positive(limits?.maxOutputTokens);
  const window = positive(limits?.contextWindow);
  return Math.min(
    wanted,
    cap ?? Infinity,
    window !== undefined && positive(limits?.inputTokenLimit) === undefined ? Math.floor(window * CONTEXT_BUDGET.maxOutputShare) : Infinity,
  );
}

/**
 * The longest reply a call can ask for: the provider's own cap where it states
 * one above `wanted`, still within the window's share. For a call whose reply
 * was cut off at the usual allowance.
 */
export function largestReplyTokens(limits: ModelLimits | undefined, wanted = CONTEXT_BUDGET.defaultMaxOutputTokens): number {
  return replyTokens(limits, Math.max(wanted, positive(limits?.maxOutputTokens) ?? 0));
}

/** Undefined when the window is unknown: then nothing is budgeted, and nothing pruned ahead of a call. */
export function callBudget(limits: ModelLimits | undefined, wanted?: number): CallBudget | undefined {
  const maxOutputTokens = replyTokens(limits, wanted);
  const inputLimit = positive(limits?.inputTokenLimit);
  const contextWindow = inputLimit ?? positive(limits?.contextWindow);
  if (contextWindow === undefined) return undefined;
  const promptLimit = inputLimit ?? contextWindow - maxOutputTokens;
  const ceiling = Math.floor(Math.min(contextWindow * CONTEXT_BUDGET.fillShare, promptLimit));
  return { contextWindow, maxOutputTokens, ceiling, promptLimit, lowWater: Math.floor(ceiling * CONTEXT_BUDGET.lowWaterShare) };
}

/** How a planner's chat budgets each call. A subagent's chat has none. */
export interface ChatBudget {
  limits(model: string): ModelLimits | undefined;
  autoCompaction(): boolean;
  gauge: TokenGauge;
  /** The model's context changed under what earlier turns were sent (ADR-0012 T10). */
  onCompacted(): void;
}

/** What automatic compaction does for the planner's model now, for a surface to state. */
export type PlannerContextStatus =
  | { auto: 'off' }
  | { auto: 'unknown_window'; model: string }
  | { auto: 'on'; model: string; contextWindow: number; maxOutputTokens: number };

/**
 * Characters to a token, per model, from what each model's provider reported
 * for a call whose characters were counted here. Kept per model so a switch
 * never reads the previous model's measurement as the new one's: until the
 * new model reports, the last measurement stands in with a wider margin.
 */
export class TokenGauge {
  private readonly measured = new Map<string, number>();
  private last: number | undefined;
  /** Windows a provider stated, per model, in refusing a call as too long: its own word on them. */
  private readonly stated = new Map<string, ModelLimits>();
  /** The smallest prompt, in characters, a provider refused per model: whatever its window says, it takes less. */
  private readonly refusals = new Map<string, number>();
  /** Whether each model's server cuts prompts without an error, from its counts. */
  private readonly cuts = new Map<string, PromptCutDetector>();
  /** The fewest characters to a token measured per model: a count of a cut prompt only ever makes them more. */
  private readonly densest = new Map<string, number>();

  /** A call of `chars` was refused as too long, with the window the provider stated, if it did. Kept with the measurements, so a chat opened after a `/compact` knows it too. */
  learnRefusal(model: string, chars: number, stated?: ModelLimits): void {
    if (stated) this.stated.set(model, stated);
    this.refusals.set(model, Math.min(this.refusals.get(model) ?? Infinity, chars));
  }

  refusedAt(model: string): number | undefined {
    return this.refusals.get(model);
  }

  /**
   * Reads the count of a call whose own words are `chars` long: the cut it
   * shows, if this is the call that shows one. From then on the length read is
   * the model's window, and its characters to a token are the densest measured,
   * as the counts of the prompts cut on the way there said too few tokens.
   */
  counted(model: string, chars: number, promptTokens: number | undefined, catalog: ModelLimits | undefined, thoughtsMayGo = false): PromptCut | undefined {
    if (!promptTokens || promptTokens <= 0) return undefined;
    let detector = this.cuts.get(model);
    if (!detector) this.cuts.set(model, detector = new PromptCutDetector());
    detector.undone(promptTokens);
    const known = this.known(model, catalog);
    const cut = detector.counted(estimateTokens(chars), promptTokens, positive(known.inputTokenLimit) ?? positive(known.contextWindow) ?? Infinity, thoughtsMayGo);
    if (cut) this.measured.set(model, Math.min(this.densest.get(model) ?? Infinity, CHARS_PER_TOKEN));
    return cut;
  }

  /** The length `model`'s server was seen to cut prompts at, while no later count undid it. */
  cutOf(model: string): PromptCut | undefined {
    return this.cuts.get(model)?.cut;
  }

  /** The next prompt past a length seen says whether the server still stops there ({@link PromptCutDetector.measureAgain}). Whether any was seen. */
  measureCutsAgain(): boolean {
    return [...this.cuts.values()].filter((detector) => detector.measureAgain()).length > 0;
  }

  /** Nothing seen of any server holds: a new conversation measures from nothing. */
  forgetCuts(): void {
    this.cuts.clear();
  }

  /** The length read in place of a window it is under: prompt and reply share it, as they do a server's context length. */
  private underCut(model: string, limits: ModelLimits | undefined): ModelLimits | undefined {
    const at = this.cutOf(model)?.at;
    if (at === undefined || at >= (positive(limits?.inputTokenLimit) ?? positive(limits?.contextWindow) ?? Infinity)) return limits;
    return { ...(limits?.maxOutputTokens !== undefined ? { maxOutputTokens: limits.maxOutputTokens } : {}), contextWindow: at };
  }

  /** The catalog's limits, with the window a provider stated in their place: nothing guessed, and nothing of a cut. */
  stating(model: string, catalog: ModelLimits | undefined): ModelLimits {
    return { ...catalog, ...this.stated.get(model) };
  }

  /** {@link stating}, with the length the model's server was seen to read in place of a longer window. */
  known(model: string, catalog: ModelLimits | undefined): ModelLimits {
    return this.underCut(model, this.stating(model, catalog)) ?? {};
  }

  /**
   * The model's limits, with the window its provider stated in the catalog's
   * place. `asked`: for a call the user asked to have condensed, where a
   * window nobody states is taken as half of what was refused, so each try
   * goes well below the last.
   */
  limits(model: string, catalog: ModelLimits | undefined, asked: boolean): ModelLimits | undefined {
    if (!asked) return this.underCut(model, catalog);
    const known = this.known(model, catalog);
    const refused = this.refusals.get(model);
    if (callBudget(known) !== undefined || refused === undefined) return known;
    return { ...known, contextWindow: Math.floor(refused / this.charsPerToken(model) / 2) };
  }

  record(model: string, chars: number, promptTokens: number | undefined): void {
    if (!promptTokens || promptTokens <= 0 || chars <= 0) return;
    // A server that cuts prompts counts what it read, so its count of one still too long would make the next look shorter than it is.
    const most = this.cutOf(model) ? Math.min(this.densest.get(model) ?? Infinity, CHARS_PER_TOKEN) : CONTEXT_BUDGET.maxCharsPerToken;
    const ratio = Math.min(chars / promptTokens, most);
    this.measured.set(model, ratio);
    this.densest.set(model, Math.min(this.densest.get(model) ?? Infinity, ratio));
    this.last = ratio;
  }

  /** Characters taken as one token for `model`: an estimate that errs high on tokens. */
  charsPerToken(model: string): number {
    const own = this.measured.get(model);
    if (own !== undefined) return own / CONTEXT_BUDGET.measuredMargin;
    if (this.last !== undefined) return this.last / CONTEXT_BUDGET.borrowedMargin;
    return CONTEXT_BUDGET.defaultCharsPerToken;
  }

  /**
   * The model's own measurement, without the margin: what refusing a call
   * outright is judged on. Undefined until a call of this model was measured
   * or refused — a guess, or another tokenizer's ratio, never refuses one.
   */
  plainCharsPerToken(model: string): number | undefined {
    return this.measured.get(model);
  }

  /**
   * The provider refused `chars` as more than `tokens`: fewer characters than
   * that go to a token on `model`, whatever an earlier call measured. A later
   * measurement of the same model replaces it.
   */
  refused(model: string, chars: number, tokens: number): void {
    if (chars <= 0 || tokens <= 0) return;
    // Past what any tokenizer gives, the bound says nothing: taken as it is, a model never measured would be estimated as sparse as that.
    const bound = Math.min(chars / tokens, CONTEXT_BUDGET.maxCharsPerToken);
    const own = this.measured.get(model);
    if (own === undefined || bound < own) this.measured.set(model, bound);
    this.densest.set(model, Math.min(this.densest.get(model) ?? Infinity, bound));
  }
}

/**
 * How condensing by summary fared before a call was found not to fit:
 * `not_tried` — nothing could be condensed, or this chat condenses nothing;
 * `condensed` — a summary stands in, and still the call does not fit;
 * `failed` — no summary could be had, and what it would have replaced stays.
 */
export type ContextSummaryAttempt = 'not_tried' | 'condensed' | 'failed';

/** What a chat that could not fit a call knows of why, beyond how its summary fared. */
export interface ContextExhaustion {
  cause?: unknown;
  summary?: ContextSummaryAttempt;
  /** Why nothing was compacted on its own: the settings file turns it off, or no catalog states the model's window. */
  untried?: 'off' | 'unknown_window';
  /**
   * What alone is past what the model takes, so no compaction can make room:
   * the planner's own instructions and tools; or with them, the call's input —
   * the user's message, or what the last call's tools returned.
   */
  tooLong?: 'instructions' | 'message' | 'results';
  /** The length the model's server was seen to cut prompts at, when that is the window the call does not fit. */
  cutAt?: number;
  /** The calls the turn made that changed something or reached out (`effectLedger`), for a recovery that cannot continue the live context. */
  done?: readonly string[];
}

/**
 * The planner's next call cannot fit its model's window: pruning what may be
 * pruned and condensing what may be condensed left too much, or the provider
 * refused the call as too long after one more compaction and resend. What the
 * call was to send is held by the chat, so sending it again
 * (`ResearchChat.retry`) runs no tool a second time — what the planner
 * conversation pauses the planner on (ADR-0002).
 */
export class PlannerContextExhaustedError extends Error {
  readonly summary: ContextSummaryAttempt;
  readonly untried?: 'off' | 'unknown_window';
  readonly tooLong?: 'instructions' | 'message' | 'results';
  readonly done: readonly string[];

  constructor(readonly model: string, readonly refusedByProvider: boolean, options: ContextExhaustion = {}) {
    const summary = options.summary ?? 'not_tried';
    super(exhaustionText(model, refusedByProvider, { ...options, summary }), { cause: options.cause });
    this.name = 'PlannerContextExhaustedError';
    this.summary = summary;
    if (options.untried) this.untried = options.untried;
    if (options.tooLong) this.tooLong = options.tooLong;
    this.done = options.done ?? [];
  }
}

/** Where to give a server that cuts prompts a longer context, by the names its own settings have. */
const RAISE_CONTEXT = 'raise the context length on the server (num_ctx in Ollama, Context Length in LM Studio)';

/**
 * What the user is told of a server seen to read only part of a prompt.
 * `kept`: the planner's context is now held under that length; `off`: the
 * settings file turns that off; `no_room`: the planner's own instructions and
 * tools, `fixedTokens` long, leave no room under it for a conversation.
 * `conversation`: there is one, for its user to compact.
 */
export function promptCutText(model: string, cut: PromptCut, then: 'kept' | 'off' | 'no_room', fixedTokens: number, conversation: boolean): string {
  const seen = `The server running ${model} reads only about ${formatTokens(cut.at)} tokens of a prompt (the planner's last was about ${formatTokens(cut.sent)}) and drops the rest without an error.`;
  if (then === 'no_room') return `${seen} The planner's own instructions and tools take about ${formatTokens(fixedTokens)}, which leaves no room for the conversation, so condensing cannot help and its answers may be unreliable. To fix it, ${RAISE_CONTEXT}, or switch the planner to another model.`;
  if (then === 'off') return `${seen} Automatic compaction is off in the settings file, so its context is not kept under that. To fix it, ${RAISE_CONTEXT}.`;
  return `${seen} The planner's context is now kept under that. For more room, ${RAISE_CONTEXT}${conversation ? ', then run /compact or start a new conversation, so it is measured again' : ''}.`;
}

/** Why the call could not be made, in what was tried, worded as estimates where they are. */
function exhaustionText(model: string, refused: boolean, exhaustion: ContextExhaustion): string {
  const why = unfitText(model, refused, exhaustion);
  return exhaustion.cutAt === undefined ? why : `${why} Its server reads only about ${formatTokens(exhaustion.cutAt)} tokens of a prompt: ${RAISE_CONTEXT} for more room.`;
}

function unfitText(model: string, refused: boolean, { summary, untried, tooLong, cutAt }: ContextExhaustion): string {
  if (tooLong === 'instructions') return `${model}'s window is too small for the planner's own instructions and tools, before any of the conversation.`;
  if (tooLong === 'message') return `Your message is too long for ${model}'s window by itself, so it was not sent; nothing was cut from it.`;
  if (tooLong === 'results') return `What the planner's last tool calls returned is too long for ${model}'s window by itself, so it was not sent.`;
  if (untried === 'unknown_window') return `${model} refused the planner's call as too long for its window, which no catalog Ordewell holds states, so nothing was condensed on its own.`;
  if (untried === 'off') return `${model} refused the planner's call as too long for its window, and automatic compaction is off in the settings file.`;
  const tried = summary === 'condensed'
    ? 'pruning older file reads and condensing the conversation'
    : summary === 'failed' ? 'pruning older file reads, and no summary could be had to condense the rest' : 'pruning older file reads';
  if (refused) return `${model} refused the planner's call as too long for its window, even after ${tried}.`;
  // A condensed call is held past the share of the window it was condensed for, which may be short of the window itself.
  return summary === 'condensed' && cutAt === undefined
    ? `The planner's context is estimated past the ${Math.round(CONTEXT_BUDGET.fillShare * 100)}% of ${model}'s window it is kept to, even after ${tried}.`
    : `The planner's context is estimated not to fit ${model}'s window, even after ${tried}.`;
}

function positive(n: number | undefined): number | undefined {
  return n !== undefined && Number.isFinite(n) && n > 0 ? n : undefined;
}
