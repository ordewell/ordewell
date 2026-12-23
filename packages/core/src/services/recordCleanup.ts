import type { UsageRecord } from '../models/Usage';
import type { DecisionRecordEntry } from '../models/Task';
import type { McpToolReply } from './mcp/tools';
import { currentPlanBlock } from './conversationSummary';
import { live, overBudget, recordBlock, recordTokens, RECORD_BUDGET_TOKENS } from './decisionRecord';
import { textHead } from '../utils/textCut';

/**
 * The step every checkpoint opens with (ADR-0067): one turn with no other job
 * than to retire and merge what the decision record no longer needs, before
 * the summary is written beside it. The planner is never asked to tidy during
 * a run, so this is where a record gets smaller.
 */

export const CLEANUP_LIMITS = {
  /** What is left undone past this stays for the next checkpoint: the user is waiting on this one. */
  timeoutMs: 3 * 60_000,
  /** Calls an API planner's cleanup turn may take: the change, and a refused one put right. */
  maxCalls: 3,
  /** Room for a change to a full record, a reasoning model's thinking included. */
  maxOutputTokens: 16_000,
  /** The newest of the user's words an API planner is shown, which hold what replaced a constraint. */
  userWordsChars: 12_000,
  userMessageChars: 1_000,
};

/** One cleanup, open until its turn is over. */
export interface RecordCleanup {
  /** What the turn is asked. */
  request: string;
  /** Answer the turn's `record` call. */
  record(args: unknown): Promise<McpToolReply>;
  /** The turn is over: a call that comes later changes nothing. */
  close(): void;
}

/** A cleanup turn on an API planner's own provider, model and credentials, offered the `record` tool alone. */
export type RecordCleanupCall = (request: RecordCleanupRequest, onUsage: (record: UsageRecord) => void) => Promise<void>;

export interface RecordCleanupRequest {
  model: string;
  cleanup: RecordCleanup;
  maxOutputTokens: number;
  signal?: AbortSignal;
}

/**
 * What a cleanup turn is asked; null when nothing in the record stands.
 * `userWords` go to a turn that holds none of the conversation itself.
 */
export function cleanupRequest(record: readonly DecisionRecordEntry[], planLines: readonly string[] | null, userWords?: readonly string[]): string | null {
  const block = recordBlock(record);
  if (!block) return null;
  const words = userWords ? newestWords(userWords) : [];
  return [
    'The planning conversation is about to be condensed. This turn has one job, before the summary: clean up the decision record. Every fresh context is told the whole record, so an entry that no longer shapes a future choice crowds out the ones that do.',
    `The record below holds ${live(record).length} live entries, about ${recordTokens(record)} tokens as told; its budget is ${RECORD_BUDGET_TOKENS}. ${overBudget(record) ? 'Bring it under the budget.' : 'It is within budget: change only what plainly no longer stands, or nothing.'}`,
    'Call the record tool, and no other:',
    '- "retire", each with a one-line reason, what no longer shapes a future choice: answered questions, finished one-off work, status, statistics, releases, lists of task numbers.',
    '- Merge related entries: one new entry in "entries" whose "supersedes" lists them all, keeping every limit and reason among them that still holds.',
    '- A constraint (C1, C2, ...) is the user\'s own words: never reword or merge one. Retire one only when a later message of theirs replaces it (cause "replaced", quoting that message in the reason) or the work it governs has ended (cause "ended", naming that work). When unsure, keep it.',
    'Send it all in one call: it lands whole or not at all, so if it is refused, put it right and send it again. Record nothing new. Then end the turn with one short line.',
    ...currentPlanBlock(planLines),
    ...(words.length > 0 ? ['<user_messages>', ...words, '</user_messages>'] : []),
    block,
  ].join('\n');
}

/** The newest of the user's messages that fit, oldest first. */
function newestWords(userWords: readonly string[]): string[] {
  const kept: string[] = [];
  let room = CLEANUP_LIMITS.userWordsChars;
  for (const words of [...userWords].reverse()) {
    const line = `- ${textHead(words.replace(/\s+/g, ' ').trim(), CLEANUP_LIMITS.userMessageChars)}`;
    if (line.length > room) break;
    room -= line.length;
    kept.unshift(line);
  }
  return kept;
}

/**
 * Run a cleanup's turn so that nothing it does can keep the checkpoint from
 * being written: it is answered `failed` for an error and `cut` for a turn past
 * its time, with whatever it had recorded by then kept. Only the caller's own
 * stop is thrown.
 */
export async function runCleanup(cleanup: RecordCleanup, turn: (signal: AbortSignal) => Promise<void>, signal?: AbortSignal): Promise<'ended' | 'failed' | 'cut'> {
  const over = new AbortController();
  const stop = (): void => over.abort();
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  const timer = setTimeout(stop, CLEANUP_LIMITS.timeoutMs);
  try {
    // A backend that ignores its signal is not waited on either.
    const cut = new Promise<'cut'>((resolve) => {
      if (over.signal.aborted) resolve('cut');
      else over.signal.addEventListener('abort', () => resolve('cut'), { once: true });
    });
    const outcome = await Promise.race([cut, turn(over.signal).then(() => 'ended' as const, () => 'failed' as const)]);
    if (signal?.aborted) throw new DOMException('Condensing was stopped.', 'AbortError');
    return outcome;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    cleanup.close();
  }
}
