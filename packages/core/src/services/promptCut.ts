/**
 * Notices a provider that reads only part of a prompt and answers as if it had
 * read it all: some servers cut a prompt past their context length without an
 * error (Ollama's `num_ctx`), and what goes first is what the model works by.
 * The built-in runner's compactor (ADR-0070) and an API planner's chat
 * (ADR-0002) both read their provider's counts through it.
 */

/** Below this a provider's low count of a prompt says nothing: a short prompt's estimate is mostly error. */
export const CUT_MIN_TOKENS = 4_000;

/** A count this much above the highest is a prompt read further, not the noise of a server that cuts by whole messages. */
const PEAK_MARGIN = 1.05;

/** An estimate this far past a length measured again shows, by one count at that length, that the server still stops there. */
const STILL_CUT_MARGIN = 1.25;

/** A cut as it was seen: the length prompts are cut at, and the estimate of the request that showed it. */
export interface PromptCut {
  at: number;
  sent: number;
}

/**
 * Follows one model's requests over one conversation. Between two compactions
 * the prompt only grows, so a count that stands still while the estimate grows
 * by half of it is the length the server reads. A count no larger than what
 * was just added leaves out what a cache served, and says nothing of a length.
 */
export class PromptCutDetector {
  /** The most prompt tokens the provider has counted since the prompt last shrank, and the estimate of the request it did so on. */
  private peak = { read: 0, sent: 0 };
  private lastSent = 0;
  private seen: PromptCut | undefined;
  /** A cut to be measured again: the first prompt past it says whether it still holds. */
  private doubted: PromptCut | undefined;

  /** The cut in force, until a count above it undoes it. */
  get cut(): PromptCut | undefined {
    return this.seen;
  }

  /** A count above the length taken undoes it: that cut, for the caller to put back what it changed. Asked before {@link counted}. */
  undone(inputTokens: number): PromptCut | undefined {
    const { seen } = this;
    if (!seen || inputTokens <= seen.at * PEAK_MARGIN) return undefined;
    this.seen = undefined;
    return seen;
  }

  /**
   * Lift the cut in force until a prompt past it is counted: one kept under it
   * never shows that the server was given a longer context. Whether one was.
   */
  measureAgain(): boolean {
    if (!this.seen) return false;
    this.doubted = this.seen;
    this.seen = undefined;
    return true;
  }

  /**
   * Takes the provider's count of a request estimated at `sent`; the cut, when
   * this count shows one below `window`. `thoughtsMayGo`: a new user message
   * opened after turns that carried their thinking, which some chat templates
   * then drop, so a lower count is a shorter prompt and not a cut one.
   */
  counted(sent: number, inputTokens: number, window: number, thoughtsMayGo = false): PromptCut | undefined {
    if (this.doubted && inputTokens > this.doubted.at * PEAK_MARGIN) this.doubted = undefined;
    if (this.doubted && sent >= this.doubted.at * STILL_CUT_MARGIN && inputTokens >= this.doubted.at * 0.75 && this.doubted.at < window) {
      this.seen = { at: this.doubted.at, sent };
      this.doubted = undefined;
      return this.seen;
    }
    const added = sent - this.lastSent;
    this.lastSent = sent;
    if (added < 0 || inputTokens > this.peak.read * PEAK_MARGIN || (thoughtsMayGo && inputTokens * PEAK_MARGIN < this.peak.read)) {
      this.peak = { read: inputTokens, sent };
      return undefined;
    }
    const standsStill = sent - this.peak.sent >= Math.max(CUT_MIN_TOKENS / 2, this.peak.read / 2) && inputTokens >= this.peak.read * 0.75;
    if (!standsStill || inputTokens < CUT_MIN_TOKENS / 4 || inputTokens <= added * 1.5 || this.peak.read >= window) return undefined;
    this.seen = { at: this.peak.read, sent };
    return this.seen;
  }
}
