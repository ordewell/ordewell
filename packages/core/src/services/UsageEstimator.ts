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
  /** Known to report no tokens, so each call is charged as it starts: a turn can be the whole attempt. Any other agent's turn is judged as it ends. */
  silent: boolean;
  /** What the session already holds, where it is resumed. */
  context?: number;
}

/** The most one tool result, or one message, is thought to put in a context: agents cut longer ones before a model reads them. */
const READ_CAP_TOKENS = 50_000;
/** The most a context is thought to hold: no model an agent runs on reads more, and it compacts before. */
const CONTEXT_CAP_TOKENS = 1_000_000;

/** How many times what an agent reported an estimate may come to and still be of the same work: recorded short sessions reach eleven. */
const SAME_WORK = 25;

/**
 * Estimates what an agent spends where it reports nothing (ADR-0056 M5), from
 * what can be seen of it: the text into and out of each context, the size it
 * states of its own, and how many model calls its steps took. A call reads its
 * whole context, so the count of calls times the context is nearly all of it,
 * and what the agent wrote is the rest. Hidden reasoning cannot be seen.
 *
 * What the agent reports of a turn stands in the estimate's place, whenever it
 * comes; one listed as reporting nothing is believed only for a whole turn's
 * total, and not one far too small to be of the same work. So the two never add
 * up, and the sum is never under what was reported.
 */
export class UsageEstimator {
  private readonly contexts = new Map<string, Context>();
  /** Charge each call as it starts: this agent is known to report nothing. */
  private live: boolean;
  /** A turn is under way; between turns only a late report of the last one counts. */
  private open = false;
  /** All that this turn is thought to have taken. */
  private estimate = 0;
  /** What of it was handed on. */
  private charged = 0;
  /** What of that is in a cost the agent stated. */
  private costed = 0;
  /** The agent has stated a cost since the last call started. */
  private costKnown = false;
  /** Model calls not handed on yet. */
  private calls = 0;
  /** This turn used a tool, or made room: a model was at work, and what it said is no notice of its program's own. */
  private worked = false;
  /** Its process ended in this turn. */
  private died = false;
  /** The turn failed on a call that was refused. */
  private failed = false;
  /** The turn is a command of the agent's own. */
  private command = false;
  /** What the turn before was charged, while no report of it has come. */
  private unreported = 0;
  /** What of that is in a cost the agent stated. */
  private unreportedCosted = 0;
  /** The main context's calls sized without the agent having confirmed that size since. */
  private unconfirmed = 0;
  /** It reported a turn once: one without is an odd turn, not a silent agent. */
  private hasReported = false;
  /** What the agent reported of this turn, and whether that named what it read. */
  private reported = { tokens: 0, input: false, whole: false };

  constructor(private readonly options: UsageEstimatorOptions) {
    this.live = options.silent;
    this.contexts.set('', this.fresh(options.context));
  }

  /** What `event` changes of the estimate, to be charged now and ahead of a usage event's own record, or null. */
  observe(event: StructuredEvent | AgentEvent): UsageRecord | null {
    switch (event.type) {
      case 'turn_start':
        this.begin();
        // The agent's own command, a `/clear` say, may ask no model: one that does is counted by its first words.
        if ('command' in event && event.command) {
          this.command = true;
          this.main.begun = false;
        }
        else this.read('', event.text);
        return null;
      case 'message_delivered':
        if ('text' in event) this.read('', event.text);
        return null;
      case 'assistant_text_delta': return this.wrote('', 'text', event.text, true);
      case 'assistant_text': return this.wrote('', 'text', event.text, false);
      case 'thinking_delta':
        this.worked = true;
        return this.wrote(event.subagentId, 'thinking', event.text, true);
      case 'thinking':
        this.worked = true;
        return this.wrote(event.subagentId, 'thinking', event.text, false);
      case 'tool_call':
        this.worked = true;
        return this.wrote(event.subagentId, 'text', `${event.name}${JSON.stringify(event.args)}`, null);
      case 'tool_result':
        this.worked = true;
        this.read(event.subagentId, event.output);
        return null;
      case 'compaction': return this.compacted(event.postTokens);
      case 'usage': return this.told(event.record);
      case 'error':
        // A call that failed was refused, unless the agent died waiting for it.
        if (event.died) this.died = true;
        else {
          this.failed = true;
          this.main.unread = false;
        }
        return null;
      case 'turn_end': return this.settle('reason' in event ? event.reason === 'interrupted' : event.interrupted === true);
      default: return null;
    }
  }

  /** The agent is gone, or its turn is over without saying so: a call on its way was sent all the same. */
  finish(): UsageRecord | null {
    return this.open ? this.settle(true) : null;
  }

  /** Whether an estimate stands in for this session's usage, so its context is worth remembering: an agent that reports needs none. */
  get estimates(): boolean {
    return this.live;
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

  private begin(): void {
    this.unreported = this.reported.input ? 0 : this.charged;
    this.unreportedCosted = this.costed;
    this.open = true;
    this.estimate = 0;
    this.charged = 0;
    this.costed = 0;
    this.costKnown = false;
    this.calls = 0;
    this.worked = false;
    this.died = false;
    this.failed = false;
    this.command = false;
    this.reported = { tokens: 0, input: false, whole: false };
  }

  private read(id: string | undefined, text: string): void {
    if (!this.open) this.begin();
    const context = this.context(id);
    context.tokens = Math.min(CONTEXT_CAP_TOKENS, context.tokens + Math.min(READ_CAP_TOKENS, textTokens(text)));
    context.unread = true;
  }

  /** `delta`: a piece of a text whose whole copy follows; null for what has no pieces. */
  private wrote(id: string | undefined, kind: 'text' | 'thinking', text: string, delta: boolean | null): UsageRecord | null {
    if (!this.open) this.begin();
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
    this.estimate += tokens;
    return started ? this.charge() : null;
  }

  private call(context: Context): void {
    context.begun = true;
    context.unread = false;
    this.estimate += context.tokens;
    this.calls += 1;
    this.costKnown = false;
    if (context === this.main) this.unconfirmed += 1;
  }

  private compacted(postTokens: number | undefined): UsageRecord | null {
    if (!this.open) this.begin();
    this.worked = true;
    this.call(this.main);
    this.main.tokens = postTokens || STARTING_CONTEXT_TOKENS;
    this.unconfirmed = 0;
    return this.charge();
  }

  private told(record: UsageRecord): UsageRecord | null {
    const input = (record.inputTokens ?? 0) > 0;
    // Late, of the turn before: this one has asked no model yet.
    if (input && this.open && this.unreported > 0 && this.estimate === 0 && this.believes(record.aggregate === true, spentTokens(record), this.unreported)) {
      const tokens = -this.unreported;
      this.unreported = 0;
      return { source: this.options.source, aggregate: true, estimate: { tokens, ...(this.unreportedCosted ? { costed: -this.unreportedCosted } : {}), context: this.held } };
    }
    if (record.reportedCost && spentTokens(record) === 0) this.costKnown = true;
    this.reported.tokens += spentTokens(record);
    if (input) this.reported.input = true;
    if (input && record.aggregate) this.reported.whole = true;
    // A size of 0 is said as a session opens, before the agent has read its own: no context is empty.
    if (record.contextTokens && !record.subagentId) {
      const short = record.contextTokens - this.main.tokens;
      this.main.tokens = record.contextTokens;
      if (short > 0) {
        this.estimate += short * this.unconfirmed;
        this.calls += this.unconfirmed;
      }
      this.unconfirmed = 0;
    }
    if (this.open) return this.charge();
    // Late, of the turn that was settled without it.
    return this.charged > 0 ? this.handOn(Math.ceil(this.due)) : null;
  }

  /** Whether a report is all of the work an estimate is of: always from an agent that does report, whose own count is the better. */
  private believes(whole: boolean, tokens: number, estimate: number): boolean {
    return !this.options.silent || (whole && tokens * SAME_WORK >= estimate);
  }

  /** The agent's own count of this turn is there. */
  private get covered(): boolean {
    return this.reported.input && this.believes(this.reported.whole, this.reported.tokens, this.estimate);
  }

  /** What the estimate still adds to what was reported. */
  private get due(): number {
    return this.covered ? 0 : Math.max(0, this.estimate - this.reported.tokens);
  }

  /** `cut`: the turn was stopped, so what the agent would have said of it at its end never comes. */
  private settle(cut: boolean): UsageRecord | null {
    if (!this.open) return null;
    for (const context of this.contexts.values()) {
      if (context.unread) this.call(context);
      context.streamed = { text: 0, thinking: 0 };
    }
    this.open = false;
    const reports = this.covered;
    if (reports) {
      this.hasReported = true;
      this.live = false;
      this.unconfirmed = 0;
    } else if (!this.live) {
      const over = !this.died && (!cut || this.failed);
      // An agent that does report left out a turn of words alone: its program wrote them, a limit's notice or a command's answer, and no model was asked. One that died so most often never started, a key missing.
      if ((over || this.command || this.died) && !this.worked && this.reported.tokens === 0) {
        this.estimate = 0;
        this.unconfirmed = 0;
        return null;
      }
      if (over && this.estimate > 0 && !this.hasReported) this.live = true;
    }
    return this.handOn(Math.ceil(this.due));
  }

  /** Whole tokens only, the rest waiting for the turn's end, so rounding adds nothing per step. */
  private charge(): UsageRecord | null {
    return this.live ? this.handOn(Math.floor(this.due)) : null;
  }

  /** `due`: what this turn's estimate should now stand at. */
  private handOn(due: number): UsageRecord | null {
    const tokens = due - this.charged;
    const costed = (this.costKnown ? due : Math.min(this.costed, due)) - this.costed;
    if (tokens === 0 && costed === 0) return null;
    const { calls } = this;
    this.charged = due;
    this.costed += costed;
    this.calls = 0;
    return { source: this.options.source, ...(calls > 1 ? { aggregate: true as const } : {}), estimate: { tokens, ...(costed !== 0 ? { costed } : {}), context: this.held } };
  }
}
