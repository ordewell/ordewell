import type { Context } from 'hono';
import type {
  AdoptSessionResponse, HandoffDigest, ResearchLogEntry, RunView, SerializedConversationMessage, SessionMessage, SessionNotice, SessionResponse, SurfacePlan,
} from '@ordewell/core';
import { entryStart } from '@ordewell/core';
import { METERED_HEADER } from '../ws/metered';

/**
 * What a phone is sent of a session too large to send whole. A session of
 * weeks is tens of megabytes, asked for each time it is opened, over a mobile
 * network and a relay whose every frame is counted, and most of it is what
 * old tools printed. So past {@link WHOLE_BYTES} the phone gets the recent
 * part: the newest messages and steps, with a line in the conversation where
 * it was cut, and of tasks long settled what a list of them shows.
 *
 * Each answer and message keeps its shape and its numbers, so an app that knows
 * nothing of this draws it, and what is new still follows on from it. A task
 * that may still run or be edited is always whole: its prompt is what a person
 * would change, and a script is what they would agree to.
 */

/** Sent as it is up to here: under half a second at 10 Mbit/s. */
export const WHOLE_BYTES = 512 * 1024;
/** What is kept of a conversation, counted as JSON: some hundred messages with the work between them. */
export const CONVERSATION_BYTES = 192 * 1024;
/** What is kept of what one tool was asked or said. */
const STEP_CHARS = 600;
/** Settled tasks kept whole: the last to end, which a person comes to read. */
const RECENT_TASKS = 20;
const SUMMARY_CHARS = 100;

export const EARLIER_NOTE = 'Earlier messages are not shown on the phone: this session is too long to send whole. They are all on the computer.';
export const PROMPT_NOTE = 'Not shown on the phone: this session is too long to send whole. Open the task on the computer to read this.';

type Conversation = NonNullable<SessionResponse['conversation']>;

type WithPlan = Pick<AdoptSessionResponse, 'plan'> & Partial<AdoptSessionResponse>;

/** A route's answer that carries a session's whole plan: for a phone, of a very large one, the recent part. */
export function answerPlan(c: Context, answer: WithPlan | SessionResponse): Response {
  if (c.req.header(METERED_HEADER) === undefined) return c.json(answer);
  return c.body(sessionForPhone(answer), 200, { 'Content-Type': 'application/json' });
}

/** Such an answer as a phone gets it, as JSON. */
export function sessionForPhone(answer: WithPlan | SessionResponse): string {
  const whole = JSON.stringify(answer);
  if (whole.length <= WHOLE_BYTES) return whole;
  const run = answer.run && lightRun(answer.run);
  // Only the read of a saved or joined session tells its conversation apart from its plan.
  const source: Conversation = 'meta' in answer ? answer.conversation ?? {} : answer.plan;
  const { conversation, dropped } = recentPart(source);
  const plan = 'phase' in answer.plan
    // Its history is the conversation's again, which no surface draws from here.
    ? { ...answer.plan, history: [], pendingTasks: lightTasks(answer.plan.pendingTasks), ...('executionLog' in answer.plan ? { executionLog: lightTasks(answer.plan.executionLog) } : {}) }
    : { ...answer.plan, ...conversation, tasks: lightTasks(answer.plan.tasks) };
  const { plannerTurn } = answer;
  return JSON.stringify({
    ...answer, plan,
    ...('meta' in answer && answer.conversation ? { conversation } : {}),
    ...(run ? { run } : {}),
    // Counted from the transcript's start, which has moved.
    ...(plannerTurn?.transcriptFrom !== undefined && dropped > 0 ? { plannerTurn: { ...plannerTurn, transcriptFrom: Math.max(plannerTurn.transcriptFrom - dropped, 0) } } : {}),
  });
}

/** A frame of a session's socket that shows its whole run or plan, as JSON; `whole` is the frame's own. */
export function frameForPhone(frame: SessionMessage | SessionNotice | { type: 'run_snapshot'; view: RunView }, whole: string): string {
  if (whole.length <= WHOLE_BYTES) return whole;
  switch (frame.type) {
    case 'run_snapshot': return JSON.stringify({ ...frame, view: lightRun(frame.view) });
    case 'status_update': return JSON.stringify({ ...frame, tasks: lightTasks(frame.tasks, inRun) });
    case 'plan_generated': {
      const { conversation } = recentPart(frame.plan);
      return JSON.stringify({ ...frame, plan: { ...frame.plan, tasks: lightTasks(frame.plan.tasks), conversationHistory: conversation.conversationHistory } });
    }
    default: return whole;
  }
}

function lightRun(run: RunView): RunView {
  return { ...run, tasks: lightRunTasks(run.tasks) };
}

export function lightRunTasks(tasks: RunView['tasks']): RunView['tasks'] {
  return lightTasks(tasks, inRun);
}

/** What of a task a list does not show. Of a plan's own task, a run's and a status alike: each has some of these. */
interface LongParts {
  id: string;
  status: string;
  loop?: { body: readonly string[] };
  description?: string;
  prompt?: string | null;
  script?: string;
  commands?: unknown;
  handoff?: HandoffDigest;
  outputSummary?: unknown;
  attemptUsage?: readonly { endedAt?: string }[];
  attemptSkills?: unknown;
  verdict?: { outcome: string; reason: string; checks: readonly unknown[] } | null;
}

/** `tasks` with those settled before the last {@link RECENT_TASKS} as `shorten` leaves them. */
export function lightTasks<T extends LongParts>(tasks: readonly T[], shorten: (task: LongParts) => LongParts = inPlan): T[] {
  // What a loop goes over again runs again, however it stands between two rounds.
  const again = new Set(tasks.flatMap((task) => (isSettled(task) ? [] : task.loop?.body ?? [])));
  const endedAt = (task: T): string => task.attemptUsage?.at(-1)?.endedAt ?? '';
  const settled = tasks.filter((task) => isSettled(task) && !again.has(task.id)).sort((a, b) => (endedAt(a) < endedAt(b) ? -1 : endedAt(a) > endedAt(b) ? 1 : 0));
  const old = new Set(settled.slice(0, Math.max(0, settled.length - RECENT_TASKS)));
  // Only parts a reader already does without are taken away, so it is still a task of its kind.
  return tasks.map((task) => (old.has(task) ? shorten(task) as T : task));
}

/** Nothing of it runs or changes again by itself, and no part under it does. */
function isSettled(task: LongParts & { subtasks?: readonly unknown[] }): boolean {
  return (task.status === 'completed' || task.status === 'skipped') && !task.subtasks?.length;
}

/** As the plan has it: what the task was and how it ended, in a line each. */
function inPlan({ attemptUsage: _usage, attemptSkills: _skills, outputSummary: _output, ...task }: LongParts): LongParts {
  const { prompt, script, handoff, verdict } = task;
  return {
    ...task,
    ...(prompt ? { prompt: PROMPT_NOTE } : {}),
    ...(script !== undefined ? { script: PROMPT_NOTE } : {}),
    ...(handoff ? { handoff: shortHandoff(handoff) } : {}),
    ...(verdict ? { verdict: { ...verdict, reason: cut(verdict.reason, SUMMARY_CHARS), checks: [] } } : {}),
  };
}

/** As the run has it beside the plan: no word of what the plan already says. */
function inRun({ attemptUsage: _usage, script: _script, commands: _commands, ...task }: LongParts): LongParts {
  const { prompt, description, handoff, verdict } = task;
  return {
    ...task,
    ...(prompt ? { prompt: null } : {}),
    ...(description ? { description: '' } : {}),
    ...(handoff ? { handoff: shortHandoff(handoff) } : {}),
    ...(verdict ? { verdict: { ...verdict, reason: '', checks: [] } } : {}),
  };
}

function shortHandoff({ commit: _commit, artifacts: _artifacts, subtree: _subtree, ...handoff }: HandoffDigest): HandoffDigest {
  return { ...handoff, summary: cut(handoff.summary, SUMMARY_CHARS), findings: [] };
}

/** One thing the conversation draws, by when it began: a transcript entry, by its place, or an entry of the research log. */
interface Piece { at: string; first?: number; entry?: ResearchLogEntry }

/** A transcript and the research beside it as one line of pieces, newest first, and the steps drawn inside each subagent's. */
function piecesOf(history: readonly SerializedConversationMessage[], research: readonly ResearchLogEntry[]): { pieces: Piece[]; stepsOf: ReadonlyMap<string, ResearchLogEntry[]> } {
  // A subagent is drawn as one row with its steps in it, which are its own only while its entry is there.
  const subagents = new Set(research.flatMap((entry) => ('type' in entry && entry.type === 'subagent' ? [entry.subagentId] : [])));
  const stepsOf = new Map<string, ResearchLogEntry[]>();
  const pieces: Piece[] = history.map((entry, i) => ({ at: entryStart(entry), first: i }));
  for (const entry of research) {
    const owner = 'type' in entry ? undefined : entry.subagentId;
    if (owner === undefined || !subagents.has(owner)) { pieces.push({ at: entry.timestamp, entry }); continue; }
    const steps = stepsOf.get(owner);
    if (steps) steps.push(entry);
    else stepsOf.set(owner, [entry]);
  }
  pieces.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : (b.first ?? 0) - (a.first ?? 0)));
  return { pieces, stepsOf };
}

/**
 * The newest of the transcript and of the research beside it, back to one
 * moment, under a line that says so. `dropped` counts the transcript entries
 * left out, all of them its first: what counts from its start is moved by that.
 */
function recentPart(from: Conversation | Pick<SurfacePlan, 'conversationHistory'>): { conversation: Conversation; dropped: number } {
  const history = from.conversationHistory ?? [];
  const research = ('researchLog' in from ? from.researchLog ?? [] : []).map((entry) => shortStep(entry));
  // A transcript that starts with its summary was condensed already, and is read by that first entry.
  const condensed = history[0]?.kind === 'compaction';
  const { pieces, stepsOf } = piecesOf(condensed ? [] : history, research);

  // The person's newest question stays, with what was said since, unless that alone is as long as all that is kept.
  const question = history.map((entry) => entry.role === 'user' && !entry.kind).lastIndexOf(true);
  const since = question >= 0 && JSON.stringify(history.slice(question)).length <= CONVERSATION_BYTES ? question : history.length;
  let kept = condensed ? 0 : since;
  const keptResearch = new Set<ResearchLogEntry>();
  let bytes = 0;
  let whole = true;
  for (const { first, entry } of pieces) {
    const size = JSON.stringify(first === undefined ? entry : history[first]).length;
    // The newest goes whatever its size: a conversation is never sent empty.
    if (bytes > 0 && bytes + size > CONVERSATION_BYTES) { whole = false; break; }
    bytes += size;
    if (first !== undefined) kept = Math.min(kept, first);
    if (!entry) continue;
    keptResearch.add(entry);
    const steps = 'type' in entry && entry.type === 'subagent' ? stepsOf.get(entry.subagentId) ?? [] : [];
    const inside = JSON.stringify(steps).length;
    // Its row says what it was asked and found: the steps in it go first.
    if (bytes + inside > CONVERSATION_BYTES) continue;
    bytes += inside;
    for (const step of steps) keptResearch.add(step);
  }
  const conversationHistory = history.slice(kept);
  if (!('researchLog' in from)) return { conversation: { ...from, conversationHistory }, dropped: kept };
  const rest = research.filter((entry) => keptResearch.has(entry));
  const note: ResearchLogEntry[] = whole ? [] : [{ id: 'earlier-on-the-computer', type: 'system', content: EARLIER_NOTE, timestamp: justBefore([...conversationHistory.map(entryStart), ...rest.map(({ timestamp }) => timestamp)]) }];
  return { conversation: { ...from, conversationHistory, researchLog: [...note, ...rest] }, dropped: kept };
}

function justBefore(times: readonly string[]): string {
  const first = Date.parse(times.reduce((a, b) => (b < a ? b : a)));
  return Number.isNaN(first) ? '' : new Date(first - 1).toISOString();
}

/** A step with what its tool was asked and said cut to what is kept of each. */
export function shortStep<T extends ResearchLogEntry>(entry: T, most = STEP_CHARS): T {
  if ('type' in entry) return entry;
  return { ...entry, args: cut(entry.args, most), result: cut(entry.result, most) };
}

function cut(text: string, most: number): string {
  if (typeof text !== 'string' || text.length <= most) return text;
  const kept = text.slice(0, most);
  // Never half of a pair: it would not survive being written as UTF-8.
  return `${/[\uD800-\uDBFF]$/.test(kept) ? kept.slice(0, -1) : kept}… (the rest is on the computer)`;
}
