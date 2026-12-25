import type { StructuredEvent } from '../interfaces/IRunner';
import type { AgentEvent } from './harness/AgentAdapter';
import { spentTokens, type UsageRecord } from '../models/Usage';

/**
 * What a context holds before anything Ordewell can see is in it: the agent's
 * own system prompt and tools. Recorded sessions of agents that do say open at
 * 10k to 23k tokens, so this sits near the top: an estimate a budget is held to
 * errs high.
 */
export const STARTING_CONTEXT_TOKENS = 20_000;

/** UTF-8 bytes counted as one token: prose runs nearer four and code nearer three, and text in other scripts about a token a character. */
const BYTES_PER_TOKEN = 3;

export const textTokens = (text: string): number => Buffer.byteLength(text) / BYTES_PER_TOKEN;

/** One context: the agent's own, or a subagent's. */
interface Context {
  tokens: number;
  /** Something was put in it that no model call has read yet. */
  unread: boolean;
  /** A call has read it: one nothing was put in still opens on a call. */
  begun: boolean;
  /** What streamed since the last whole copy, which repeats it. */
  streamed: { text: number; thinking: number };
}

export interface UsageEstimatorOptions {
  /** The runner the estimate is reported under. */
  source: string;
  /** Known to report no tokens, so each call is charged as it starts: a turn can be the whole attempt. Otherwise a turn is judged as it ends. */
  silent: boolean;
  /** What the session already holds, where it is resumed. */
  context?: number;
}

/**
 * Estimates what an agent spends where it reports nothing (ADR-0056 M5), from
 * what can be seen of it: the text into and out of each context, the size it
 * states of its own, and how many model calls its steps took. A call reads its
 * whole context, so the count of calls times the context is nearly all of it,
 * and what the agent wrote is the rest. Hidden reasoning cannot be seen.
 *
 * A turn the agent reported is its own to state, and is never estimated.
 */
export class UsageEstimator {
  private readonly contexts = new Map<string, Context>();
  private silent: boolean;
  /** Estimated and not handed on yet. */
  private owed = 0;
  /** Model calls behind {@link owed}. */
  private calls = 0;
  /** The main context's calls charged at a size the agent has not confirmed since. */
  private unconfirmed = 0;
  /** It named what it read at least once: one turn without that is an odd turn, not a silent agent. */
  private hasReported = false;
  /** What the agent reported this turn, and whether that covers what it read. */
  private reported = { tokens: 0, input: false };

  constructor(private readonly options: UsageEstimatorOptions) {
    this.silent = options.silent;
    this.contexts.set('', this.fresh(options.context));
  }

  /** What `event` adds to the estimate, to be charged now, or null. */
  observe(event: StructuredEvent | AgentEvent): UsageRecord | null {
    switch (event.type) {
      case 'turn_start':
        // The agent's own command, a `/clear` say, may ask no model: one that does is counted by its first words.
        if ('command' in event && event.command) {
          this.main.begun = false;
          return null;
        }
        this.read('', event.text);
        return null;
      case 'message_delivered':
        if ('text' in event) this.read('', event.text);
        return null;
      case 'assistant_text_delta': return this.wrote('', 'text', event.text, true);
      case 'assistant_text': return this.wrote('', 'text', event.text, false);
      case 'thinking_delta': return this.wrote(event.subagentId, 'thinking', event.text, true);
      case 'thinking': return this.wrote(event.subagentId, 'thinking', event.text, false);
      case 'tool_call': return this.wrote(event.subagentId, 'text', `${event.name}${JSON.stringify(event.args)}`, null);
      case 'tool_result':
        this.read(event.subagentId, event.output);
        return null;
      case 'compaction': return this.compacted(event.postTokens);
      case 'usage': return this.told(event.record);
      case 'error':
        // The call that failed was refused: one that answered had begun to.
        this.main.unread = false;
        return null;
      case 'turn_end': return this.settle('reason' in event ? event.reason === 'completed' : !event.interrupted);
      default: return null;
    }
  }

  /** The agent is gone: a call on its way was sent all the same. */
  finish(): UsageRecord | null {
    return this.settle(false);
  }

  /** Whether anything of this session was estimated, or will be: an agent that reports needs no such thing remembered. */
  get estimates(): boolean {
    return this.silent;
  }

  /** What the session's context is thought to hold. */
  get held(): number {
    return Math.ceil(this.main.tokens);
  }

  private get main(): Context {
    return this.context('');
  }

  private fresh(tokens = STARTING_CONTEXT_TOKENS): Context {
    return { tokens, unread: false, begun: false, streamed: { text: 0, thinking: 0 } };
  }

  private context(id: string | undefined): Context {
    const key = id ?? '';
    const known = this.contexts.get(key) ?? this.fresh();
    this.contexts.set(key, known);
    return known;
  }

  private read(id: string | undefined, text: string): void {
    const context = this.context(id);
    context.tokens += textTokens(text);
    context.unread = true;
  }

  /** `delta`: a piece of a text whose whole copy follows; null for what has no pieces. */
  private wrote(id: string | undefined, kind: 'text' | 'thinking', text: string, delta: boolean | null): UsageRecord | null {
    const context = this.context(id);
    let tokens = textTokens(text);
    if (delta === true) context.streamed[kind] += tokens;
    else if (delta === false) {
      const repeated = Math.min(context.streamed[kind], tokens);
      context.streamed[kind] -= repeated;
      tokens -= repeated;
    }
    const started = context.unread || !context.begun;
    if (started) this.call(context);
    context.tokens += tokens;
    this.owed += tokens;
    return started ? this.charge() : null;
  }

  private call(context: Context): void {
    context.begun = true;
    context.unread = false;
    this.owed += context.tokens;
    this.calls += 1;
    if (context === this.main) this.unconfirmed += 1;
  }

  private compacted(postTokens: number | undefined): UsageRecord | null {
    this.call(this.main);
    this.main.tokens = postTokens ?? STARTING_CONTEXT_TOKENS;
    this.unconfirmed = 0;
    return this.charge();
  }

  private told(record: UsageRecord): UsageRecord | null {
    this.reported.tokens += spentTokens(record);
    if ((record.inputTokens ?? 0) > 0) {
      this.reported.input = true;
      this.hasReported = true;
      this.silent = false;
    }
    if (record.contextTokens === undefined || record.subagentId) return null;
    const short = record.contextTokens - this.main.tokens;
    this.main.tokens = record.contextTokens;
    if (short > 0) {
      this.owed += short * this.unconfirmed;
      this.calls += this.unconfirmed;
    }
    this.unconfirmed = 0;
    return this.charge();
  }

  private settle(ended: boolean): UsageRecord | null {
    for (const context of this.contexts.values()) {
      if (context.unread) this.call(context);
      context.streamed = { text: 0, thinking: 0 };
    }
    const { reported } = this;
    this.reported = { tokens: 0, input: false };
    if (reported.input) {
      this.owed = 0;
      this.calls = 0;
      this.unconfirmed = 0;
      return null;
    }
    if (this.owed > 0) {
      this.owed = Math.max(0, this.owed - reported.tokens);
      // A finished turn that said nothing is how a runner nobody listed is found out.
      if (ended && !this.hasReported) this.silent = true;
    }
    return this.record(Math.ceil(this.owed));
  }

  /** Whole tokens only, the rest waiting for the turn's end, so rounding adds nothing per step. */
  private charge(): UsageRecord | null {
    return this.silent ? this.record(Math.floor(this.owed)) : null;
  }

  private record(tokens: number): UsageRecord | null {
    if (tokens <= 0) return null;
    const { calls } = this;
    this.owed = Math.max(0, this.owed - tokens);
    this.calls = 0;
    return { source: this.options.source, ...(calls > 1 ? { aggregate: true as const } : {}), estimate: { tokens, context: this.held } };
  }
}
