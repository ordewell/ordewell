import type { ConversationCompactionHost } from './budgetedChat';
import type { McpToolContext, McpToolReply, PlannerToolHandler } from './mcp/tools';

/**
 * The calls that change the plan or set work going. Made first after a
 * compaction, one would be judged against what the planner no longer holds, so
 * it is not run: the planner reads the note and makes it again. A stop is
 * never held up.
 */
const HELD_FOR_NOTE: ReadonlySet<keyof PlannerToolHandler> = new Set<keyof PlannerToolHandler>([
  'submitPlan', 'editPlan', 'runPlan', 'runTask', 'retryTask', 'skipTask', 'messageTask', 'answerApproval', 'answerCheckpoint', 'mergeAll', 'runScript',
]);

/** The most an answer may grow to with the note in it. Claude Code puts a tool's answer past about 25,000 tokens in a file, where the note would be said to nobody. */
const ANSWER_MAX_CHARS = 60_000;
/** An answer this short gives way to no other: the note is what makes it long. */
const SHORT_ANSWER_CHARS = 2_000;

/**
 * A call this soon after the note was made beside the one that carried it: no
 * model reads an answer and asks for the next tool in less.
 */
export const SAME_ROUND_MS = 500;
const SAME_ROUND = 'Not run, and nothing was changed: another call of this round was answered with a note on the compaction of your context. Read it, then make this call again if it still stands.';

const NOT_RUN = 'Not run, and nothing was changed: your context was compacted since you last read the plan and the decision record. Read them below, then make this call again if it still stands.';

/**
 * A harness planner's tools, whose next answer after its agent compacted its
 * own context carries what Ordewell had told it (ADR-0002): the agent holds
 * the context, so a tool's answer is the one place a running turn can be told
 * anything. A subagent's call is answered as it is: the note is the planner's.
 */
export function restateOnAnswer(handler: PlannerToolHandler, host: Pick<ConversationCompactionHost, 'restate'> | undefined, now: () => number = Date.now): PlannerToolHandler {
  if (!host) return handler;
  let notedAt = -Infinity;
  return Object.fromEntries(Object.entries(handler).map(([name, run]) => [name, async (args: unknown, context: McpToolContext): Promise<McpToolReply> => {
    const call = (): Promise<McpToolReply> => (run as (args: unknown, context: McpToolContext) => Promise<McpToolReply>)(args, context);
    if (context?.caller?.subagent) return call();
    if (HELD_FOR_NOTE.has(name as keyof PlannerToolHandler)) {
      if (now() - notedAt < SAME_ROUND_MS) return { isError: true, text: SAME_ROUND };
      const owed = host.restate('all');
      if (owed?.binding) {
        if (!context?.signal.aborted) {
          owed.sent();
          notedAt = now();
        }
        return { isError: true, text: `${NOT_RUN}\n\n${owed.text}` };
      }
    }
    const reply = await call();
    // Read once the call is answered, so the plan shown is the plan it left; a call its caller gave up on reaches nobody.
    const owed = context?.signal.aborted ? null : host.restate('all');
    // Beside a long answer it waits for the next one.
    if (!owed || (reply.text.length > SHORT_ANSWER_CHARS && reply.text.length + owed.text.length > ANSWER_MAX_CHARS)) return reply;
    owed.sent();
    if (owed.binding) notedAt = now();
    return { ...reply, text: `${reply.text}\n\n${owed.text}` };
  }])) as PlannerToolHandler;
}
