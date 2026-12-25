import { SAME_ROUND_MS } from './restateOnAnswer';

/**
 * What a planner was shown whole of the questions and requests its tasks wait
 * with (ADR-0029), each by the id of its one wait: a runner can ask again while
 * the turn that read its last question still runs, and an answer to the first
 * must not land on the second. In memory only, since a question outlives no
 * restart, and one asked anew is at worst said once more.
 */
export class QuestionsShown {
  /** From when an answer to each counts. */
  private readonly from = new Map<string, number>();
  private standing: ReadonlySet<string> = new Set();

  /** A turn starts. `standing` is what waited as the user wrote what it answers, which their words may be about; nothing in any other turn. */
  turnStarts(standing: readonly string[]): void {
    this.standing = new Set(standing);
  }

  /** Sent with a turn's message: read before any call the turn makes. */
  sent(asked: readonly string[]): void {
    for (const id of asked) this.from.set(id, 0);
  }

  /** Said in a tool's answer, which a call made beside that one has not read. */
  answered(asked: readonly string[]): void {
    for (const id of asked) if (!this.from.has(id)) this.from.set(id, Date.now() + SAME_ROUND_MS);
  }

  read(asked: string): boolean {
    const from = this.from.get(asked);
    return from !== undefined && Date.now() >= from;
  }

  /** Whether it waited as the user wrote the message the turn under way answers. */
  stoodAsWritten(asked: string): boolean {
    return this.standing.has(asked);
  }

  clear(): void {
    this.from.clear();
    this.standing = new Set();
  }
}
