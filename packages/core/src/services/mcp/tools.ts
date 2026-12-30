import { taskOpSchema, taskRef, taskSpecSchema } from '../TaskSpec';
import { z } from 'zod/v4';
import { TASK_QUERY_TASK_FIELDS, OUTPUT_LINES_MAX } from '../TaskQuery';
import { TASK_LOG_KINDS } from '../taskLogRead';
import type { ToolOutcome } from '../../interfaces/IFileSystem';
import type { McpCaller } from './mcpCaller';
import { acceptedChars, HANDOFF_LIMITS, SUMMARY_TARGET_CHARS } from '../../models/Handoff';
import { ONE_LINE } from '../../models/lineBreaks';
import { DECISION_RECORD_KINDS, type TurnAuthority } from '../../models/Task';
import { CONSTRAINT_CHARS, RECORD_LIMIT } from '../decisionRecord';
import { BOARD_LIMITS, BOARD_REF, BOARD_TYPES, TASK_ENTRY_TYPES, type BoardEntryType } from '../../models/Board';

/**
 * The tools of the Ordewell MCP server, per token role (ADR-0022), and the
 * handler interfaces the session side implements to answer them.
 *
 * Every handler method is optional so each tool can be wired on its own; one
 * left unset answers its call with a "not available" error rather than
 * disappearing from `tools/list`, so the list a runner sees never depends on
 * how far the wiring has got.
 */

/** A refinement and not a pattern: a refusal says the same, and a pattern's text would go out on every spawn. */
const oneLine = (text: string): boolean => ONE_LINE.test(text);

/**
 * A text told to stay within `limit` and refused only past what
 * {@link acceptedChars} takes: the schema a runner lists, and the refusal, name
 * the limit, so an author never learns to aim for the room above it.
 */
const lenientMax = <T extends z.ZodString>(text: T, limit: number, message?: string): T => text.check((ctx) => {
  if (ctx.value.length > acceptedChars(limit)) ctx.issues.push({ code: 'too_big', origin: 'string', maximum: limit, inclusive: true, input: ctx.value, ...(message ? { message } : {}) });
}).meta({ maxLength: limit });

const handoffReference = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('file'),
    path: z.string().min(1).max(HANDOFF_LIMITS.reference).refine(oneLine, 'A path is one line.').describe('A path in the repository.'),
    line: z.number().int().min(1).optional(),
  }),
  z.object({
    kind: z.literal('commit'),
    sha: z.string().regex(/^[0-9a-fA-F]{4,64}$/, 'A commit sha is 4 to 64 hex characters.'),
    repo: z.string().min(1).max(HANDOFF_LIMITS.reference).refine(oneLine, 'A repository is one line.').optional().describe('The repository it is in, where the run has several.'),
  }),
  z.object({
    kind: z.literal('task'),
    task: z.union([z.string().min(1), z.number().int().min(0)]).transform(String).pipe(z.string().max(HANDOFF_LIMITS.reference))
      .describe('A task of this plan: "#order", "#4/F3", its id or its title.'),
    finding: z.string().max(HANDOFF_LIMITS.reference).regex(/^F[1-9][0-9]*$/, 'A finding is named as Ordewell numbered it: "F1", "F2", ….').optional()
      .describe('One of its findings, as "F3".'),
  }),
  z.object({
    kind: z.literal('url'),
    url: z.string().min(1).max(HANDOFF_LIMITS.reference).refine(oneLine, 'A URL is one line.').describe('An http or https URL.'),
  }),
]);

const handoffFinding = z.object({
  severity: z.enum(['blocker', 'major', 'minor', 'info'])
    .describe('How much it matters to the next reader. It never changes the verdict.'),
  title: lenientMax(z.string().trim().min(1), HANDOFF_LIMITS.title).refine(oneLine, 'A title is one line.'),
  detail: lenientMax(z.string(), HANDOFF_LIMITS.detail).optional(),
  evidence: z.array(handoffReference).max(HANDOFF_LIMITS.evidence).optional().describe('Where a reader can check it.'),
});

const handoffCommit = z.object({
  subject: z.string().trim()
    .min(1, 'The commit subject is required: one line saying what changed.')
    .max(HANDOFF_LIMITS.commitSubject, 'Put the why in body.')
    .refine(oneLine, 'The commit subject is one line: put the why in body.')
    .describe(`One line of at most ${HANDOFF_LIMITS.commitSubject} characters, best 72 or fewer, in the imperative mood: "Add a daily version check behind ORDEWELL_NO_VERSION_CHECK".`),
  body: z.string().max(HANDOFF_LIMITS.commitBody, 'One to three lines on why; the specifics go in summary.').optional()
    .describe(`One to three lines on why, at most ${HANDOFF_LIMITS.commitBody} characters. No trailers: those are Ordewell's to add.`),
});

/** How long a summary may be, and where the rest goes: said where one is written, and nowhere else. */
const SUMMARY_SIZE = `Aim for about ${SUMMARY_TARGET_CHARS} characters; at most ${HANDOFF_LIMITS.summary} characters, or the call is refused: what to act on goes in findings, the long form in report.`;

const summaryText = lenientMax(z.string(), HANDOFF_LIMITS.summary, `Move the detail into report (up to ${HANDOFF_LIMITS.report} characters) or findings, and call again.`);

/**
 * What ends a task. Each limit is in the description of the field it bounds,
 * which a runner reads as it fills that field. What a handoff holds is the
 * completion contract's to say, which every task runner has beside this.
 */
const taskCompleteInput = z.object({
  status: z.enum(['done', 'blocked', 'failed'])
    .describe("'done' only when the task is fully complete; 'blocked' for an obstacle outside your control, never for how much work remains. 'blocked' or 'failed' end the attempt without passing."),
  summary: summaryText.describe(`The handoff the next task reads first. ${SUMMARY_SIZE}`),
  reason: z.string().optional().describe("Why the task is blocked or failed. Expected for anything but 'done'."),
  commit: handoffCommit.optional()
    .describe("A change task's commit message, for a human reviewer. Only kept with status 'done'."),
  findings: z.array(handoffFinding).max(HANDOFF_LIMITS.findings).optional()
    .describe(`What the next reader must act on, one item each, most important first. At most ${HANDOFF_LIMITS.findings}, each with a title of one line, at most ${HANDOFF_LIMITS.title} characters, a detail of at most ${HANDOFF_LIMITS.detail}, and at most ${HANDOFF_LIMITS.evidence} pieces of evidence. Ordewell numbers them F1, F2, … in this order.`),
  artifacts: z.array(handoffReference).max(HANDOFF_LIMITS.artifacts).optional()
    .describe(`What this task produced, for the next reader to start from. At most ${HANDOFF_LIMITS.artifacts}.`),
  report: z.string().max(HANDOFF_LIMITS.report).optional()
    .describe(`The long form, for a reader who needs it all, never put in another task's prompt. At most ${HANDOFF_LIMITS.report} characters.`),
});

const reportReferences = (what: string, max: number) => z.array(z.string().min(1).max(HANDOFF_LIMITS.reference)).max(max).optional().describe(what);

/** A subplanner's report (ADR-0057 R2): it passes a finding up only by reference, so nothing is reworded on the way, and only its token takes these. It has no completion contract, so its summary says here what it holds. */
const subplannerCompleteInput = taskCompleteInput.extend({
  summary: summaryText.describe(`The handoff the plan above reads first, written for that reader: what changed and why, the interfaces and paths a dependent relies on, the assumptions you acted on, what is left. ${SUMMARY_SIZE}`),
  promote: reportReferences(`At most ${HANDOFF_LIMITS.promoted} findings of your subtree to pass up, each rendered in its author's words: "#4/F3", or "2:#4/F3" in a plan below, as a report shows it.`, HANDOFF_LIMITS.promoted),
  open: reportReferences('What the plan above must decide, the same way, or one of your own findings, "F2".', HANDOFF_LIMITS.findings),
});

/** Only a subplanner's report takes these; a runner that sends one is told, not silently dropped (ADR-0057 R2). */
const REPORT_ONLY_FIELDS = ['promote', 'open'] as const;

const checkpointInput = z.object({
  question: z.string().min(1).describe('The question for the user. The call returns their answer.'),
});

const subplannerCheckpointInput = z.object({
  question: z.string().min(1).describe('The question for the plan above.'),
});

const listRunnersInput = z.object({});

const listModelsInput = z.object({
  runner: z.string().min(1).describe('A runner id from list_runners.'),
});

/**
 * What a sealed run is, said where the model chooses the tool (ADR-0036 S4)
 * and shared with the API planner's `bash`, so a sealed failure on the
 * network reads as the sandbox's doing rather than one to retry.
 */
export const SEALED_RUNS = 'Where this machine has a sandbox, a command that would be refused without asking (a loop, a here-document, a pipe into python3) runs sealed instead: no network, no home directory or credentials, and nothing it writes reaches the workspace; $TMPDIR, also $HOME, is scratch kept for this session\'s sealed runs. Without a sandbox it is refused. Its result starts with "[Ran sealed".';

export const SEALED_PARAM = 'Run it sealed, without asking anyone: for local computation over the workspace, such as a loop over files or a pipeline into python3. Never for a command that needs the network or the user\'s accounts; it fails sealed. An allowlist exclusion and a command the user denied are refused either way.';

const runCommandInput = z.object({
  command: z.string().min(1).describe('One shell command line, run from the workspace root.'),
  sealed: z.boolean().optional().describe(SEALED_PARAM),
});

const taskRunCommandInput = z.object({
  command: z.string().min(1).describe("One shell command line, run from this task's working directory."),
});

const fetchInput = z.object({
  url: z.string().min(1).describe('The http or https URL to read.'),
});

const webSearchInput = z.object({
  query: z.string().trim().min(1).describe('What to search for.'),
});

const loadSkillInput = z.object({
  name: z.string().min(1).describe('The name of an Ordewell planner skill to load.'),
});

const spawnResearchAgentInput = z.object({
  prompt: z.string().trim().min(1).describe('A self-contained research task: the area or question, the paths or symbols to start from, and exactly what the digest must report back.'),
});


const readTaskInput = z.object({
  task: taskRef,
  attempt: z.number().int().min(1).optional().describe('One of its saved attempts; omit for the latest.'),
  include_report: z.boolean().optional().describe('Also return its report, the long form.'),
});

/** A task's own: only its first message carries handoffs, which `read` then leaves out. */
const taskReadInput = readTaskInput.extend({
  whole: z.boolean().optional().describe('Send again what your first message carried.'),
});

/** An entry as its author sends it (ADR-0057 R8): the fields R9's flags read are typed, and Ordewell pins the files, so no author claims a blob. */
const postInput = <T extends readonly [BoardEntryType, ...BoardEntryType[]]>(types: T) => z.object({
  type: z.enum(types).describe('claim: goes stale with its files. attempt: tried and failed. contract: an interface, named by its key. scope_change: work outside your scope.'),
  title: z.string().trim().min(1).max(BOARD_LIMITS.title).refine(oneLine, 'A title is one line.'),
  key: z.string().max(BOARD_LIMITS.key).optional().describe('One key with different values shows as contested.'),
  value: z.string().max(BOARD_LIMITS.value).optional(),
  detail: z.string().max(BOARD_LIMITS.detail).optional(),
  files: z.array(z.string().min(1).max(HANDOFF_LIMITS.reference)).max(BOARD_LIMITS.files).optional().describe('Paths it rests on.'),
});

const taskPostInput = postInput(TASK_ENTRY_TYPES);
const plannerPostInput = postInput(BOARD_TYPES).extend({
  why: z.string().max(BOARD_LIMITS.why).refine(oneLine, 'A reason is one line.').optional().describe('Required of a pin.'),
  replaces: z.string().max(200).optional().describe('Your pin this corrects or lifts.'),
});

const savePatchInput = z.object({});

const applyPatchInput = z.object({
  task: taskRef,
  attempt: z.number().int().min(1).optional().describe('One of its saved attempts; omit for the latest.'),
});

const waitForInput = z.object({
  tasks: z.array(taskRef).min(1).max(HANDOFF_LIMITS.evidence).describe('The tasks whose work you need.'),
  reason: z.string().trim().min(1).max(HANDOFF_LIMITS.title).refine(oneLine, 'A reason is one line.').describe('What of their work you need, in one line.'),
});

// One table shapes a task's fields for every route (`TaskSpec`), so this tool
// and a text reply take the same tasks; what a field means is the plan's rules'
// to judge (`PlanChangeCheck`, ADR-0022 P2), by the message that says why.
const submitPlanInput = z.object({
  tasks: z.array(taskSpecSchema()).min(1),
});

const editPlanInput = z.object({
  ops: z.array(taskOpSchema()).min(1).describe('Applied as one batch, whole or not at all. Name a task by id, "#order" ("#2.1" for a subtask), bare order or title: every ref resolves against the plan as it stands when the call is made, before any op runs.'),
});

const taskQueryInput = z.object({
  tasks: z.array(taskRef).optional(),
  fields: z.array(z.enum(TASK_QUERY_TASK_FIELDS)).optional().describe('Omit to read every field. A task\'s output is read with task_output.'),
  catalog: z.boolean().optional().describe('Also return every runner with its models, thinking-effort variants and modes.'),
  closedRecord: z.boolean().optional().describe('Also list the decision record\'s retired and superseded entries, and why.'),
}).refine((q) => (q.tasks?.length ?? 0) > 0 || q.catalog === true || q.closedRecord === true, { message: 'Name at least one task, or set catalog or closedRecord: true.' });

const taskOutputInput = z.object({
  attempt: z.number().int().min(1).optional().describe('Read this saved attempt; omit for the latest. Supplying attempt or kinds selects the structured log.'),
  kinds: z.array(z.enum(TASK_LOG_KINDS)).optional().describe('Only these TaskLogEvent types. Commands appear in tool_call and tool_result; runner messages in text/text_delta.'),
  task: taskRef,
  lines: z.number().int().min(1).optional().describe(`How many lines to return; the default is 80 and anything over ${OUTPUT_LINES_MAX} is cut to ${OUTPUT_LINES_MAX}.`),
  since: z.number().int().min(0).optional().describe("A previous answer's nextOffset: return only what came after it."),
});

const taskDiffInput = z.object({
  task: taskRef,
  repo: z.string().min(1).optional().describe('A repository path from the file list; default is every repo.'),
  path: z.string().min(1).optional().describe('A literal repo-relative file path from the list. Omit for file change stats.'),
  lines: z.number().int().min(1).optional().describe('Maximum lines per page (default 80, cap 400).'),
  since: z.number().int().min(0).optional().describe('A previous nextOffset, in characters of this diff or file list.'),
});

// ADR-0067: bounded per call and per entry, since the whole record rides every fresh context.
const recordInput = z.object({
  entries: z.array(z.object({
    kind: z.enum(DECISION_RECORD_KINDS),
    text: z.string().max(CONSTRAINT_CHARS).describe('At most 600 characters, a constraint 2000: whole sentences or lines of one message, "..." only between.'),
    why: z.string().max(400).optional().describe('At most 400 characters.'),
    supersedes: z.union([z.string(), z.array(z.string()).min(1).max(50)]).optional().describe('The id this one replaces, as Q1, or several it merges.'),
  })).min(1).max(20).optional(),
  retire: z.array(z.object({
    id: z.string(),
    reason: z.string().max(300).describe('One line.'),
    cause: z.enum(['replaced', 'ended']).optional().describe('Required for a constraint: replaced by the user\'s later words, quoted in reason, or the work it governed ended.'),
  })).min(1).max(RECORD_LIMIT).optional().describe('Entries to close with no replacement.'),
}).refine((change) => change.entries !== undefined || change.retire !== undefined, { message: 'Name entries to add, or entries to retire.' });

const runPlanInput = z.object({});

const oneTaskInput = z.object({ task: taskRef });

const retryTaskInput = z.object({
  task: taskRef,
  from: z.enum(['fresh', 'session'])
    .describe('"fresh": a new attempt from the task\'s prompt as the plan holds it now. "session": continue its saved session with "message"; for a completed, failed or stopped task, or one paused on a usage limit.'),
  message: z.string().optional().describe('"session": what the runner should do next, required unless resuming a task paused on a usage limit. "fresh": your note on what to do differently; it counts as a change to the identical-retry guard.'),
});

const skipTaskInput = z.object({
  task: taskRef,
  reason: z.string().describe('Why the run should go on without this task. Shown to the user, and told to the tasks that depend on it.'),
});

const messageTaskInput = z.object({
  task: taskRef,
  text: z.string().trim().min(1).describe('The message. A running task reads it at its next step; one waiting for input takes it as its answer.'),
});

// What the body holds is judged by the plan's rules, as a script task's in submit_plan is (ADR-0035).
const runScriptInput = z.object({
  title: z.string().trim().min(1).describe('What the script does, as its task in the plan is titled.'),
  commands: z.array(z.array(z.string())).optional()
    .describe('Argument vectors run in order with no shell, stopping at the first that fails, like [["git", "push", "origin", "main"]]. Exactly one of commands or script.'),
  script: z.string().optional().describe('A script, run by the shell your own commands use unless its first line is a #! line naming another shell (bash, zsh), for an effect that needs one (a pipe, a loop). Exactly one of commands or script.'),
  timeoutMs: z.number().optional().describe('Its time limit in milliseconds; ten minutes when left out.'),
  outsideCheckout: z.boolean().optional().describe('As in submit_plan: never for one that builds, pushes or touches the checkout.'),
  dependencies: z.array(taskRef).optional().describe('Tasks in the plan it runs after. It waits for the user to merge their work into their branch first, unless outsideCheckout.'),
});

const answerApprovalInput = z.object({
  task: taskRef,
  approval: z.string().optional().describe('Which request, when the task has more than one waiting; a refusal lists them.'),
  answer: z.string().min(1).describe('"deny" or "escalate"; at Act also "allow", which the classifier gates.'),
  note: z.string().optional().describe('With "deny": what the runner should do instead. It reads this.'),
});

const answerCheckpointInput = z.object({
  task: taskRef,
  answer: z.enum(['approve', 'reject']).describe('"approve": the task goes on. "reject": the runner is told the reason and acts on it.'),
  reason: z.string().optional().describe('Required with "reject": what the runner should do instead. It reads this.'),
});

export type TaskCompleteArgs = z.infer<typeof subplannerCompleteInput>;
export type CheckpointArgs = z.infer<typeof checkpointInput>;
export type ReadTaskArgs = z.infer<typeof taskReadInput>;
export type PostArgs = z.infer<typeof plannerPostInput>;
export type SavePatchArgs = z.infer<typeof savePatchInput>;
export type ApplyPatchArgs = z.infer<typeof applyPatchInput>;
export type WaitForArgs = z.infer<typeof waitForInput>;
export type ListRunnersArgs = z.infer<typeof listRunnersInput>;
export type ListModelsArgs = z.infer<typeof listModelsInput>;
export type LoadSkillArgs = z.infer<typeof loadSkillInput>;
export type SpawnResearchAgentArgs = z.infer<typeof spawnResearchAgentInput>;
export type RunCommandArgs = z.infer<typeof runCommandInput>;
export type TaskRunCommandArgs = z.infer<typeof taskRunCommandInput>;
export type FetchArgs = z.infer<typeof fetchInput>;
export type WebSearchArgs = z.infer<typeof webSearchInput>;
export type SubmitPlanArgs = z.infer<typeof submitPlanInput>;
export type EditPlanArgs = z.infer<typeof editPlanInput>;
export type TaskQueryArgs = z.infer<typeof taskQueryInput>;
export type TaskOutputArgs = z.infer<typeof taskOutputInput>;
export type TaskDiffArgs = z.infer<typeof taskDiffInput>;
export type RecordArgs = z.infer<typeof recordInput>;
export type RunPlanArgs = z.infer<typeof runPlanInput>;
export type OneTaskArgs = z.infer<typeof oneTaskInput>;
/** With the raise only a planner that may delegate is offered. */
export type RetryTaskArgs = z.infer<typeof retryTaskInput> & { raiseTokens?: number };
export type MessageTaskArgs = z.infer<typeof messageTaskInput>;
export type SkipTaskArgs = z.infer<typeof skipTaskInput>;
export type AnswerApprovalArgs = z.infer<typeof answerApprovalInput>;
export type AnswerCheckpointArgs = z.infer<typeof delegatingAnswerCheckpointInput>;
export type RunScriptArgs = z.infer<typeof runScriptInput>;

/** What a handler answers with. `isError` marks a refusal the caller should act on. */
export interface McpToolReply {
  text: string;
  isError?: boolean;
}

/**
 * How a checkpoint call ended. `withdrawn` is the attempt going away under it
 * (verdict, cancel, retry, stop) or the call being refused, not a verdict on
 * the question. `by` is who answered, the user when it is absent: the
 * supervisor at Act answers for them (ADR-0029). `answered` is a person's own
 * words, neither a yes nor a no. `unanswered` is a rejection
 * nobody gave: the question's time ran out.
 */
export type CheckpointAnswer =
  | { kind: 'continue'; note?: string; by?: TurnAuthority }
  | { kind: 'answered'; words: string }
  | { kind: 'rejected'; reason: string; by?: TurnAuthority; unanswered?: true }
  | { kind: 'withdrawn'; why: string };

/** A command's outcome as `run_command` answers it, the planner's and a read-only task's alike. */
export function commandReply(outcome: ToolOutcome): McpToolReply {
  return { text: outcome.output || (outcome.success ? '(no output)' : 'The command failed with no output.'), ...(outcome.success ? {} : { isError: true }) };
}

/**
 * The checkpoint call's result: the answer as the runner reads it (ADR-0022,
 * V5), naming who gave it, so a runner told its task is unattended is not told
 * a person said yes when the supervisor did.
 */
export function checkpointReply(answer: CheckpointAnswer): McpToolReply {
  const who = 'by' in answer && answer.by === 'supervisor' ? ['the supervisor said', ' for the user'] : ['the user said', ''];
  switch (answer.kind) {
    case 'continue': return { text: `approved: ${who[0]} yes${who[1]} — continue${answer.note ? `. They added: ${answer.note}` : ''}` };
    // An agent that asked to delete something must not read a name, or a question back, as leave to.
    case 'answered': return { text: `answered: the user said — ${answer.words}\nThese words are their whole answer: go on with them. They approve nothing they do not say.` };
    case 'rejected': return { text: `rejected: ${who[0]} no${who[1]} — ${answer.reason}` };
    case 'withdrawn': return { text: `The checkpoint was withdrawn: ${answer.why}`, isError: true };
  }
}

export interface McpToolContext {
  /** Aborts when the token is revoked or the caller cancels — a waiting handler must stop. */
  signal: AbortSignal;
  /** Who made the call, when the runner's request says (ADR-0068 R2). */
  caller?: McpCaller;
}

type Run<A> = (args: A, context: McpToolContext) => Promise<McpToolReply>;

export interface TaskToolHandler {
  taskComplete?: Run<TaskCompleteArgs>;
  checkpoint?: Run<CheckpointArgs>;
  /** A handoff the task may read (ADR-0047), from its attempt's log. */
  readTask?: Run<ReadTaskArgs>;
  /** An entry on its plan's board (ADR-0057 R8); only a token with a board lists `post`. */
  post?: Run<PostArgs>;
  /** A read-only task's shell (ADR-0046); only its token lists `run_command`. */
  runCommand?: Run<TaskRunCommandArgs>;
  /** A read-only task's prototype kept as a patch (ADR-0050); only its token lists `save_patch`. */
  savePatch?: Run<SavePatchArgs>;
  /** A saved patch applied into the task's own worktree (ADR-0050); a read-only task's token does not list `apply_patch`. */
  applyPatch?: Run<ApplyPatchArgs>;
  /** A change task's park on work it needs that has not landed (ADR-0074); a read-only task's token does not list `wait_for`. */
  waitFor?: Run<WaitForArgs>;
  /** A read-only task's web reads, decided by the session's web-read policy (ADR-0046, ADR-0027); only its token lists `fetch` and `web_search`. */
  fetch?: Run<FetchArgs>;
  webSearch?: Run<WebSearchArgs>;
}

export interface PlannerToolHandler {
  /** A handoff below this plan by reference (ADR-0057 R11); only a planner that may hold delegated tasks lists `read`. */
  readTask?: Run<ReadTaskArgs>;
  /** An entry on this node's board (ADR-0057 R8); a planner lists it where `read` is. */
  post?: Run<PostArgs>;
  loadSkill?: Run<LoadSkillArgs>;
  /** Ordewell's own research agent (ADR-0066); only a token with `research` lists it. */
  spawnResearchAgent?: Run<SpawnResearchAgentArgs>;
  runCommand?: Run<RunCommandArgs>;
  fetch?: Run<FetchArgs>;
  webSearch?: Run<WebSearchArgs>;
  listRunners?: Run<ListRunnersArgs>;
  listModels?: Run<ListModelsArgs>;
  submitPlan?: Run<SubmitPlanArgs>;
  editPlan?: Run<EditPlanArgs>;
  taskQuery?: Run<TaskQueryArgs>;
  taskOutput?: Run<TaskOutputArgs>;
  taskDiff?: Run<TaskDiffArgs>;
  /** The decision record (ADR-0067): it writes only the plan, as `edit_plan` does. */
  record?: Run<RecordArgs>;
  runPlan?: Run<RunPlanArgs>;
  runTask?: Run<OneTaskArgs>;
  stopTask?: Run<OneTaskArgs>;
  stopRun?: Run<RunPlanArgs>;
  retryTask?: Run<RetryTaskArgs>;
  skipTask?: Run<SkipTaskArgs>;
  messageTask?: Run<MessageTaskArgs>;
  answerApproval?: Run<AnswerApprovalArgs>;
  answerCheckpoint?: Run<AnswerCheckpointArgs>;
  mergeAll?: Run<RunPlanArgs>;
  runScript?: Run<RunScriptArgs>;
  /** A subplanner's end and its questions, handled by the parent's attempt (ADR-0055 D5); only its token lists them. */
  taskComplete?: Run<TaskCompleteArgs>;
  checkpoint?: Run<CheckpointArgs>;
}

export interface McpTool<H> {
  name: string;
  description: string;
  inputSchema: { type: 'object'; [key: string]: unknown };
  annotations?: { readOnlyHint: boolean; destructiveHint?: boolean };
  /** An older name a call may still use: it is in no list, so it costs nothing and breaks no prompt cache (ADR-0057 R11). */
  alias?: string;
  /** Validate `args` and hand them to the handler's method for this tool. */
  call(handler: H, args: unknown, context: McpToolContext): Promise<McpToolReply>;
}

/** A tool set as `tools/list` answers with it: what a runner is sent, and pays for. */
export function toolListing<H>(tools: readonly McpTool<H>[]) {
  return tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, ...(annotations ? { annotations } : {}) }));
}

/**
 * One rejected slot of a tool call, said so the caller can mend the call in
 * one try. Three kinds cover every schema failure: a count problem (a missing
 * or unexpected parameter, a wrong number of items), a parse problem (the
 * value's shape) and a constraint problem (the value's content).
 */
const slotOf = (path: readonly PropertyKey[]): string =>
  path.length === 0 ? 'arguments' : path.map(String).reduce((at, part, i) => (i === 0 ? part : /^\d+$/.test(part) ? `${at}[${part}]` : `${at}.${part}`));

/** Whether the slot an issue names ever arrived in the raw call arguments. */
function arrived(args: unknown, path: readonly PropertyKey[]): boolean {
  let at: unknown = args;
  for (const part of path) {
    if (at === null || typeof at !== 'object') return true;
    if (!(part in at)) return false;
    at = (at as Record<PropertyKey, unknown>)[part];
  }
  return true;
}

function issueLines(issue: z.core.$ZodIssue, args: unknown): string[] {
  const at = slotOf(issue.path);
  switch (issue.code) {
    case 'invalid_type': {
      // A slot that never arrived is a count problem, not a shape one.
      if (!arrived(args, issue.path)) return [`wrong number of parameters: '${at}' is required and missing`];
      // This zod build neither types nor sets `received`; it says it only in the message.
      const received = /received (\S+)$/.exec(issue.message)?.[1] ?? 'nothing';
      return [`parameter parsing failed: '${at}' expected ${issue.expected}, the call sent ${received}`];
    }
    case 'invalid_union': {
      if ((issue as { note?: string }).note === 'No matching discriminator') return [`invalid parameter: '${at}' matches none of the accepted values`];
      const forms = issue.errors.map((option) => option[0]).filter(Boolean).map((first) => (first as { expected?: string }).expected ?? first.message);
      return [`parameter parsing failed: '${at}' matches none of its accepted forms: ${forms.length > 0 ? forms.join('; ') : 'none'}`];
    }
    case 'unrecognized_keys':
      return issue.keys.map((key) => `wrong number of parameters: '${at === 'arguments' ? key : `${at}.${key}`}' is not a parameter of this tool`);
    case 'too_small':
    case 'too_big':
      // An array bound counts items; every other bound is about one value's content.
      return issue.origin === 'array'
        ? [`wrong number of parameters: '${at}' ${issue.message}`]
        : [`invalid parameter: '${at}' ${issue.message}`];
    default: {
      // An enum: this zod build reports one code, `invalid_value`, with the choices but not what arrived.
      if ('values' in issue && Array.isArray(issue.values)) {
        return arrived(args, issue.path)
          ? [`invalid parameter: '${at}' — expected one of: ${issue.values.join(', ')}`]
          : [`wrong number of parameters: '${at}' is required and missing`];
      }
      return [`invalid parameter: '${at}' ${issue.message}`];
    }
  }
}

/** The cap on rejected slots in one reply: enough to mend a call, not enough to bury the fix. */
const ISSUE_LINES_MAX = 8;

/**
 * The reply to a call the schema rejected: every rejected slot with its kind
 * and its slot path (`ops[0].taskId`), then the parameters the tool takes.
 * Nothing ran, and the reply says so — several of these tools write.
 */
/** A field's path as a runner reads it in a refusal: `summary`, `findings[0].title`. */
function fieldPath(path: readonly PropertyKey[]): string {
  return path.reduce<string>((text, part) => (typeof part === 'number' ? `${text}[${part}]` : text ? `${text}.${String(part)}` : String(part)), '');
}

function valueAt(value: unknown, path: readonly PropertyKey[]): unknown {
  let current = value;
  for (const part of path) {
    if (typeof part === 'number') {
      if (!Array.isArray(current)) return undefined;
      current = current[part];
    } else if (current !== null && typeof current === 'object') {
      current = (current as Record<PropertyKey, unknown>)[part];
    } else return undefined;
  }
  return current;
}

/**
 * A refusal that says how far past its bound an argument went. Naming only the
 * limit left a runner that had cut its summary to 380 characters with no way
 * to see that 9000 had arrived, and that its findings and report had leaked in
 * beside it (ADR-0047).
 */
function boundedRefusal(issue: z.core.$ZodIssue, args: unknown): string | undefined {
  if (issue.code !== 'too_big' || (issue.origin !== 'string' && issue.origin !== 'array')) return undefined;
  const value = valueAt(args, issue.path);
  const size = issue.origin === 'string'
    ? typeof value === 'string' ? value.length : typeof value === 'number' ? String(value).length : undefined
    : Array.isArray(value) ? value.length : undefined;
  if (size === undefined) return undefined;
  const unit = issue.origin === 'string' ? 'characters' : 'items';
  const hint = issue.message.startsWith('Too big:') ? '' : ` ${issue.message}`;
  const over = size - Number(issue.maximum);
  // What to do about it, so the next call is the right one.
  const cut = issue.origin === 'string' ? `cut at least ${over} character${over === 1 ? '' : 's'}` : `drop at least ${over} item${over === 1 ? '' : 's'}`;
  return `${fieldPath(issue.path)} is ${size} ${unit}; the limit is ${issue.maximum}, ${over} over: ${cut}.${hint}`;
}

const LEAKED_PARAMETER = /<\/parameter>|<parameter\s+name\s*=\s*"([^"]*)">/g;

interface LeakedMarkup {
  path: string;
  names: string[];
  closing: boolean;
}

/** The tool-call markup a runner's harness left inside a string argument instead of sending it as an argument. */
function leakedMarkupIn(value: unknown): LeakedMarkup[] {
  const found: LeakedMarkup[] = [];
  const walk = (node: unknown, path: string): void => {
    if (typeof node === 'string') {
      const names: string[] = [];
      let closing = false;
      for (const match of node.matchAll(LEAKED_PARAMETER)) {
        if (match[1] !== undefined) names.push(match[1]);
        else closing = true;
      }
      if (names.length > 0 || closing) found.push({ path, names: [...new Set(names)], closing });
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, `${path}[${i}]`));
      return;
    }
    if (node !== null && typeof node === 'object') {
      for (const [key, item] of Object.entries(node)) walk(item, path ? `${path}.${key}` : key);
    }
  };
  walk(value, '');
  return found;
}

/**
 * Says which parameters leaked into a string, without reading them out of it:
 * another tool's markup is not evidence of what the runner meant (ADR-0047),
 * so the runner is told to send each one as its own argument.
 */
function markupRefusal(leaks: readonly LeakedMarkup[]): string {
  return leaks.map(({ path, names, closing }) => {
    const tags = [...names.map((n) => `<parameter name="${n}">`), ...(closing ? ['</parameter>'] : [])];
    const guide = names.length > 0
      ? ` The parameters ${names.map((n) => JSON.stringify(n)).join(', ')} are inside it; pass them as separate arguments, not inside ${path}.`
      : ' Pass each argument separately, not inside one string.';
    return `${path} contains leaked tool-call markup: ${tags.join(', ')}.${guide}`;
  }).join('\n');
}

function invocationError(name: string, input: z.ZodObject, error: z.ZodError, args: unknown): string {
  const issues = error.issues.map((issue) => {
    const refusal = boundedRefusal(issue, args);
    return refusal === undefined ? issue : { ...issue, message: refusal };
  });
  const leaks = leakedMarkupIn(args);
  const lines = issues.flatMap((issue) => issueLines(issue, args));
  return [
    `Invocation error: ${name} rejected the call before it ran; nothing changed.`,
    ...lines.slice(0, ISSUE_LINES_MAX),
    ...(lines.length > ISSUE_LINES_MAX ? [`… and ${lines.length - ISSUE_LINES_MAX} more rejected slots`] : []),
    `Parameters of ${name}: ${Object.keys(input.shape).join(', ') || 'none'}.`,
    ...(leaks.length > 0 ? [markupRefusal(leaks)] : []),

  ].join('\n');
}

const INTEGER_BOUNDS = ['minimum', 'maximum', 'exclusiveMinimum'];

function withoutChecks(schema: Record<string, unknown>): Record<string, unknown> {
  const inner = (value: unknown): unknown => Array.isArray(value) ? value.map(inner)
    : typeof value === 'object' && value !== null ? withoutChecks(value as Record<string, unknown>) : value;
  return Object.fromEntries(Object.entries(schema)
    .filter(([key, value]) => key !== '$schema' && key !== 'propertyNames' && !(key === 'minLength' && value === 1) && !(schema.type === 'integer' && INTEGER_BOUNDS.includes(key)))
    // The keys of `properties` are a tool's own names, not the schema's words.
    .map(([key, value]) => [key, key === 'properties' ? Object.fromEntries(Object.entries(value as object).map(([name, one]) => [name, inner(one)])) : inner(value)]));
}

/**
 * A tool's schema as a model is shown it. Every call is still checked by zod,
 * whose refusal says what was wrong, so what only repeats that check is left
 * out, since a runner is sent it with every request: an integer's bounds (zod
 * writes the whole safe range on each), a text's "not empty", a record's keys
 * being text, and `$schema`, whose draft is the one MCP assumes. Taken out
 * once zod has written the schema, not in its `override`: a union with no
 * bounds left it writes as a list of types, which not every provider takes.
 */
function listedSchema(input: z.ZodObject): McpTool<never>['inputSchema'] {
  return { ...withoutChecks(z.toJSONSchema(input, { io: 'input' })), type: 'object' };
}

function tool<H, S extends z.ZodObject>(
  name: string,
  description: string,
  input: S,
  pick: (handler: H) => Run<z.infer<S>> | undefined,
  annotations?: McpTool<H>['annotations'],
): McpTool<H> {
  return {
    name,
    description,
    inputSchema: listedSchema(input),
    ...(annotations ? { annotations } : {}),
    async call(handler, args, context) {
      const run = pick(handler);
      if (!run) return { text: `Invocation error: ${name} is not available in this session — no handler is wired, so the call ran nothing.`, isError: true };
      const parsed = input.safeParse(args ?? {});
      if (!parsed.success) return { text: invocationError(name, input, parsed.error, args ?? {}), isError: true };

      return run(parsed.data, context);
    },
  };
}

/** The task tool whose call settles the attempt (ADR-0022, V1). */
export const TASK_COMPLETE_TOOL = 'task_complete';

/**
 * How a task is told to end. It rides in the runner's instructions rather than
 * in the first message: a runner compacts its own context and rewrites that
 * message into a summary, while its instructions are re-applied whole. It says
 * what a handoff holds; what bounds a field is in that field's description.
 */
export const TASK_COMPLETION_CONTRACT = [
  `When you have fully completed this task, call the \`${TASK_COMPLETE_TOOL}\` tool with status \`done\` and your handoff. If you cannot complete it, call \`${TASK_COMPLETE_TOOL}\` with status \`blocked\` or \`failed\` and the reason instead. Call it once, as your last action. Once your brief's done criterion holds, commit (if your work lands as a commit) and call \`${TASK_COMPLETE_TOOL}\`: work beyond your brief belongs to other tasks, so name it in your handoff (an open question or a follow-up) instead of doing it. Leave content your brief does not name as it is; if you remove any, say so in your handoff.`,
  `Its \`summary\` is this task's handoff to the next task: the planner and the tasks that depend on this one read it first, and nothing else you write reaches them unless they ask. Write it for that reader, not as a log: what changed and the decisions behind it; the interfaces and paths a dependent relies on; the assumptions you acted on; what is left or open.`,
  `Put anything the next reader must act on in \`findings\`, each with evidence to check it by. A finding about work another task has landed cites that task, and the file the defect is in as its first file, with the input that shows it: that is how a blocker in it reaches a fix while the run goes on. Waiting on work not yet landed is no blocker: list it as an \`info\` finding that cites that task. List what you produced in \`artifacts\`.`,
  `Work from your brief and the prior task outputs you were given; pull more with \`read\` only when you need it, and read the code your task touches, not the whole repository.`,
  `To wait for a command, wait on the PID of a process you started yourself, never by matching its command name (\`pgrep -f\`), which also matches the same command another task is running.`,
  `The \`report\` is read only on demand, so a number you measured that a later task may need (a timing, a count, a size) goes in the summary or a finding, not only in the report. A review or other read-only task especially: its findings are its result, so state each one, and do not write the report to a file.`,
].join('\n\n');

const COMMIT_CONTRACT = `This task's work lands as a commit, so with status \`done\` also give \`commit\`. Never set a git identity: leave what git refuses to commit, Ordewell commits it. The commit tells a human reviewer what changed and why, so the summary no longer repeats that: it holds what the next agent needs (paths, symbols, decisions, interfaces, assumptions) beside \`artifacts\`, and what is left or open. The summary may be empty.`;

/** The completion contract for one attempt: only one whose work lands as a commit is asked for its message (ADR-0047). `rules` are the attempt's standing ones, which bind it as long (ADR-0018 C2). */
export function taskCompletionContract(opts: { commits?: true; rules?: string }): string {
  return [TASK_COMPLETION_CONTRACT, ...(opts.commits ? [COMMIT_CONTRACT] : []), ...(opts.rules ? [opts.rules] : [])].join('\n\n');
}

/** A tool whose schema stays as it is, a runner's list not moving by a byte, that refuses `fields` where a stricter one would only drop them. */
function refusing<H>(fields: readonly string[], base: McpTool<H>): McpTool<H> {
  return {
    ...base,
    call(handler, args, context) {
      const sent = fields.filter((field) => typeof args === 'object' && args !== null && field in args);
      if (sent.length === 0) return base.call(handler, args, context);
      return Promise.resolve({ isError: true, text: `Invocation error: ${base.name} rejected the call before it ran; nothing changed.\n${sent.map((field) => `'${field}' is a subplanner's: a task's report does not take it.`).join('\n')}` });
    },
  };
}

/** Reads Ordewell's own record, not the tree, so a read-only task has it too (ADR-0047); `read_task` stays an alias at the call (ADR-0057 R11). */
function readTool<H extends { readTask?: Run<ReadTaskArgs> }>(description: string, input: typeof readTaskInput | typeof taskReadInput = readTaskInput): McpTool<H> {
  return { ...tool<H, typeof input>('read', description, input, (h) => h.readTask?.bind(h), { readOnlyHint: true }), alias: 'read_task' };
}

/** What every task has: it ends, asks, and reads the record (ADR-0022, ADR-0047). */
const SHARED_TASK_TOOLS: readonly McpTool<TaskToolHandler>[] = [
  refusing(REPORT_ONLY_FIELDS, tool(TASK_COMPLETE_TOOL, `Report that this task has ended, and how, with its handoff for the tasks that read it. Call it once, as your last action. A call over a limit is refused whole and recorded as nothing: the refusal says by how much, so shorten and call again.`,
    taskCompleteInput, (h) => h.taskComplete?.bind(h))),
  tool('checkpoint', "Ask a question and wait for the answer, which is this call's result: it stops this task, and every task waiting on it, until someone answers, so ask only before an effect your brief did not authorise that cannot be undone or reaches outside the workspace, or for what only a person has (a credential, a choice your brief leaves open that changes the outcome), never whether to keep waiting or to confirm what your brief says.",
    checkpointInput, (h) => h.checkpoint?.bind(h)),
  readTool("Task \"brief\" is your own job and limits again, if you hold only a summary. Any other is the handoff of a task you may read: this one, a task it depends on, directly or not, or another of its loop, any round: its commit, summary, every finding with its id, the artifacts, and with include_report its report. It reads nothing else: no transcript, no diff, no output. A handoff is that task's own claims: check them before you rely on them.", taskReadInput),
];

/** What `post` is, said once to whoever holds it (ADR-0057 R7, R8). */
const POST_TEXT = `Post to your plan's board: \`read\` with task "${BOARD_REF}" shows the map, a reference one entry. It wakes nobody and changes no scope.`;

/** Has a task's `post`, which takes no planner's entry (ADR-0057 R8), in the place R11 gives it: past the first three, so what follows keeps its order. */
const TASK_POST = tool<TaskToolHandler, typeof taskPostInput>('post', POST_TEXT, taskPostInput, (h) => h.post?.bind(h) as Run<z.infer<typeof taskPostInput>> | undefined, { readOnlyHint: true });

/**
 * A task that works in the tree: the shared tools, `apply_patch`, which
 * brings a prototype a read-only task saved (ADR-0050) into its worktree, and
 * `wait_for`, which parks it on a sibling's work instead of a wait inside its
 * attempt (ADR-0074).
 */
export const TASK_TOOLS: readonly McpTool<TaskToolHandler>[] = [
  ...SHARED_TASK_TOOLS,
  tool('apply_patch', "Apply the patch that a task you may read (the same ones `read` reads) saved with save_patch into your own worktree, as a three-way merge. At the commit the patch was taken against it reproduces that task's changes; at a later one it merges them with what has landed since. It answers exactly what happened: applied cleanly, with every change staged; or applied with conflicts, naming each conflicted path (a binary file holds no markers and is named as binary), the markers left in your worktree for you to resolve and `git add`; or nothing applied, and why. A worktree that still holds an earlier conflict, or changes of yours to the patch's files that are not staged yet, applies nothing. The patch is another task's work: read what it changed, and run the checks here, since its author ran theirs at its own base.",
    applyPatchInput, (h) => h.applyPatch?.bind(h)),
  tool('wait_for', "Wait for other tasks' work you cannot finish or check without, which has not landed. This attempt ends with no verdict, those tasks become this one's dependencies, its slot goes to other work, and Ordewell continues this session once they land, their work in your tree. Refused, with what to do instead, for work that has landed, failed or lands nothing, a task that waits for this one, and a third wait. Never sleep or poll for another task's work instead.",
    waitForInput, (h) => h.waitFor?.bind(h)),
];

/**
 * A harness plan mode refuses an MCP tool that does not declare itself
 * read-only, pre-allowed or not. True of the workspace for every planner tool
 * but the execution tools: `submit_plan` and `edit_plan` write only Ordewell's plan, through the same
 * validation as the envelopes (ADR-0022, P1/P2), `run_command` refuses
 * every write the classifier sees (ADR-0026) or runs it sealed, where it
 * cannot write the workspace (ADR-0036), and `fetch` and `web_search`
 * only send a GET (ADR-0027).
 */
const PLANNER_READ_ONLY = { readOnlyHint: true };

/**
 * A read-only task's tools (ADR-0046): the task tools, `run_command`, its
 * only shell, `save_patch`, which keeps what that shell changed as a patch
 * (ADR-0050), and `fetch` and `web_search`, its only web reads, which the
 * host carries under the session's web-read policy (ADR-0027). Their hints
 * describe their landing effects: nothing any of them changes reaches the
 * plan's branches.
 */
export const READ_ONLY_TASK_TOOLS: readonly McpTool<TaskToolHandler>[] = [
  ...SHARED_TASK_TOOLS,
  tool('run_command', "Run a shell command: git, the project's tests and scripts, anything you need to look at or try. Nothing you change lands: this task's own worktree, when it has one, is thrown away when the task ends, and only your task_complete handoff comes back, with the patch save_patch kept if you saved one. Read-only commands, and those the user's allowlist covers, run at once; anything else runs sealed instead, and nobody is ever asked: no network, no home directory or credentials, nothing writable but $TMPDIR (which is also $HOME) and the task's own worktree, so you can try a fix or add a failing test and run the suite there. On macOS a sealed command can still read the command lines and environments of the user's other processes, so it can see a secret one of them holds. Once one command has run sealed, every later one does too, so run a network command such as gh first; web pages and searches go through fetch and web_search, which work either way. git can read the repository but not record anything in it. Where this machine has no sandbox, a command that would run sealed is refused. Use it instead of a shell of your own.",
    taskRunCommandInput, (h) => h.runCommand?.bind(h), PLANNER_READ_ONLY),
  tool('save_patch', "Keep what your commands changed in this task's worktree as a patch, so a later task can apply your prototype after the worktree is thrown away. Ordewell takes every change against the commit the worktree was cut from (new, changed, deleted, renamed and binary files and modes), runs the capture sealed, checks that the patch replays to the same tree, keeps it with this attempt and names it in your handoff as a patch artifact. Nothing of it lands. Not carried: links, submodules, ignored files, empty directories, and what Ordewell linked in. A file over the size cap is dropped and named; one git normalizes on the way in (its text, eol or filter attributes) is carried as git stores it, and named; a case-only rename, or an unreadable file, refuses the whole save. Saving again replaces the patch. Save once your prototype is as you want it handed on, before task_complete.",
    savePatchInput, (h) => h.savePatch?.bind(h), PLANNER_READ_ONLY),
  tool('fetch', "Read a web page over http or https: documentation, a changelog, an API reference. Your runner's own web fetch and search are off on a read-only task; this is how you read the web, and it works whether or not your commands have started running sealed. Ordewell reads the page for you under the user's web-read settings, and nobody is asked: a page those settings would only allow after asking is refused, as are private and local addresses and URLs that carry a credential, and this task attempt has a limited number of web reads. A refusal says why: do not retry it, report what you could not read in your task_complete handoff.",
    fetchInput, (h) => h.fetch?.bind(h), PLANNER_READ_ONLY),
  tool('web_search', 'Search the web for result titles, URLs and snippets, then read the most promising result with fetch. Decided like fetch, without asking anyone: a search the user\'s web-read settings would only allow after asking is refused, a query that carries a credential is refused, and searches count toward this attempt\'s web reads. A refusal says why: do not retry it, report the gap in your task_complete handoff.',
    webSearchInput, (h) => h.webSearch?.bind(h), PLANNER_READ_ONLY),
];

const ON_A_BOARD: readonly McpTool<TaskToolHandler>[] = [...SHARED_TASK_TOOLS, TASK_POST, ...TASK_TOOLS.slice(SHARED_TASK_TOOLS.length)];
const READ_ONLY_ON_A_BOARD: readonly McpTool<TaskToolHandler>[] = [...SHARED_TASK_TOOLS, TASK_POST, ...READ_ONLY_TASK_TOOLS.slice(SHARED_TASK_TOOLS.length)];

/**
 * What a loop's check is told where every runner sends it with every request,
 * its tool list: a compaction the runner does not show cannot take it away (ADR-0018 C3).
 */
const CHECK_STATUS = " You are this loop's check: your status is its verdict, so `failed` when you confirm any problem, `done` only when you confirm none.";

function forCheck(tools: readonly McpTool<TaskToolHandler>[]): readonly McpTool<TaskToolHandler>[] {
  return tools.map((t) => t.name === TASK_COMPLETE_TOOL ? { ...t, description: `${t.description}${CHECK_STATUS}` } : t);
}

/** What a task's token serves (ADR-0057 R11): the flat list itself where it has no board, so a flat run's does not move by a byte. */
export function taskToolSet({ readOnly, board, check }: { readOnly?: boolean; board?: boolean; check?: boolean }): readonly McpTool<TaskToolHandler>[] {
  const tools = board ? readOnly ? READ_ONLY_ON_A_BOARD : ON_A_BOARD : readOnly ? READ_ONLY_TASK_TOOLS : TASK_TOOLS;
  return check ? forCheck(tools) : tools;
}

/**
 * The execution tools (ADR-0029) change what runs, so they say so. Every
 * harness planner is pre-authorized for the server by name, not by this hint,
 * and none runs in a plan mode that would refuse them for it.
 */
const PLANNER_EXECUTES = { readOnlyHint: false };

/**
 * The planner's execution tools (ADR-0029, #91): each call goes to the
 * session's command seam, which checks it, asks the user where consent needs
 * one, and records it. The API planner offers the same tools as its own.
 */
export const PLANNER_EXECUTION_TOOLS: readonly McpTool<PlannerToolHandler>[] = [
  tool('run_plan', 'Start the whole plan, as the user\'s own run of it does, or make the tasks already running one scheduled run, so their dependents start. What failed stays failed and blocks its dependents: retry_task gives it a new attempt. Only a plan the user has approved, or any with autorun on in Full, when nobody is asked; the user is asked first in Guarded, and in Full for tasks not yet approved.',
    runPlanInput, (h) => h.runPlan?.bind(h), PLANNER_EXECUTES),
  tool('run_task', 'Start one task now. Refused for a task whose dependencies are unfinished, one waiting at its merge gate, or one the user has not approved; the user is asked first in Guarded, and in Full for one not yet approved unless autorun is on. Nothing starts after it on its own: run_plan is what starts the rest. A task this reply\'s edit_plan added is in the plan already: name it by that call\'s ref or handle, or its title.',
    oneTaskInput, (h) => h.runTask?.bind(h), PLANNER_EXECUTES),
  tool('stop_task', 'Stop one running task: its open approvals are denied, and it goes back to not started and stays held, through a run_plan too, blocking every task that depends on it, until it is retried, force started or skipped. After changing its prompt with edit_plan, retry it in the same reply.',
    oneTaskInput, (h) => h.stopTask?.bind(h), PLANNER_EXECUTES),
  tool('stop_run', 'Stop every running task and the run. The plan is kept.',
    runPlanInput, (h) => h.stopRun?.bind(h), PLANNER_EXECUTES),
  tool('retry_task', 'Start a new attempt of a failed, stopped or waiting task: fresh from its prompt, or continuing its saved session. To change what a fresh attempt is told, pass a message, your note, or edit its prompt with edit_plan and retry in the same reply: an edit alone starts nothing. Once the user says a usage limit has been reset, resume a task paused on it early with from "session". In Guarded the user is asked first. A task this reply\'s edit_plan added is in the plan already: name it by that call\'s ref or handle, or its title.',
    retryTaskInput, (h) => h.retryTask?.bind(h), PLANNER_EXECUTES),
  tool('skip_task', 'Give up waiting for a task that failed, is blocked or is waiting for input: it ends as skipped, none of its work lands, and the tasks that depend on it go ahead without it once the work it waited on is done, told your reason. It never marks work complete. Only the supervisor at Act may, in a wake-up turn; otherwise the user does.',
    skipTaskInput, (h) => h.skipTask?.bind(h), PLANNER_EXECUTES),
  tool('message_task', 'Send a message to a running task, or answer one waiting for input. A message to a task paused on a usage limit resumes it in its saved session. A task waiting at a checkpoint is answered with answer_checkpoint, not a message.',
    messageTaskInput, (h) => h.messageTask?.bind(h), PLANNER_EXECUTES),
  tool('answer_approval', 'Answer a request a task\'s runner is waiting on: deny it with a note, or escalate it to the user. It does not cover a checkpoint: that is answer_checkpoint.',
    answerApprovalInput, (h) => h.answerApproval?.bind(h), PLANNER_EXECUTES),
  tool('answer_checkpoint', 'Answer the checkpoint a task\'s runner waits at, as the user does: approve it and the task goes on, or reject it with a reason the runner acts on. Only the supervisor at Act may, in a wake-up turn; in the user\'s own turn they answer it themselves, so tell them what it asks. A checkpoint that asks for the user\'s judgement on an irreversible or outward effect is not yours to approve: leave it for the user and say why.',
    answerCheckpointInput, (h) => h.answerCheckpoint?.bind(h), PLANNER_EXECUTES),
  tool('merge_all', 'Merge the run\'s landed work into the user\'s branch, as their own merge does, opening the merge gates that wait on it. Only the supervisor at Act may, in a wake-up turn; otherwise the user merges, or automatic merging does.',
    runPlanInput, (h) => h.mergeAll?.bind(h), PLANNER_EXECUTES),
  tool('run_script', 'Perform an exact effect yourself — a push, a tag, one setting on a cloud resource — as a script task: added to the plan and started at once, at the workspace root, with no model. Returns its verdict and the end of its output, or after a minute that it is still running; its result then reaches you in a run update when it ends. The user consents first: in Guarded, or in Full without autorun, they are asked to approve it, shown the commands as written, and a denial leaves the task in the plan, not approved. For an effect that needs judgment, add an ops task instead; a change to repository files is a change task.',
    runScriptInput, (h) => h.runScript?.bind(h), PLANNER_EXECUTES),
];

/**
 * The planner's decision record (ADR-0067). Named, as `post` is, so an API
 * planner lists it beside its reads: it writes only Ordewell's plan.
 */
export const PLANNER_RECORD = tool<PlannerToolHandler, typeof recordInput>('record',
  'Add to the decision record, which outlives every compaction: a decision with its why, a constraint quoted verbatim from the user, a rejected option with its why, an open question. Record each as it is made. A decision says what constrains future choices and why, never status, statistics, release announcements or lists of task numbers: those belong in the summary. Close a question in the call that records its answer, by a decision superseding it. A call lands whole or not at all.',
  recordInput, (h) => h.record?.bind(h), PLANNER_READ_ONLY);

export const PLANNER_TOOLS: readonly McpTool<PlannerToolHandler>[] = [
  tool('list_runners', 'List the runners enabled right now, and whether each takes a read-only task. Call it just before submit_plan.',
    listRunnersInput, (h) => h.listRunners?.bind(h), PLANNER_READ_ONLY),
  tool('list_models', 'List the models a runner may use right now, with labels and thinking-effort variants.',
    listModelsInput, (h) => h.listModels?.bind(h), PLANNER_READ_ONLY),
  tool('submit_plan', 'Submit the whole plan, in order: checked against the live runners and models, once accepted it is the current plan, its tasks named in the answer; an error names the task, field and what is accepted, and changes nothing.',
    submitPlanInput, (h) => h.submitPlan?.bind(h), PLANNER_READ_ONLY),
  tool('edit_plan', 'Change the current plan with task operations: update, add, remove, reorder, merge, split or rearm. Each call is checked and applied at once, whole or not at all, and answers with each added task\'s ref and its handle or title; an error changes nothing.',
    editPlanInput, (h) => h.editPlan?.bind(h), PLANNER_READ_ONLY),
  tool('task_query', 'Read the long fields of plan tasks that the plan summary leaves out (prompt, user steps, verdict, output summary, handoff, attached skills), and optionally the live runner catalog. Read a task before you rewrite it.',
    taskQueryInput, (h) => h.taskQuery?.bind(h), PLANNER_READ_ONLY),
  tool('task_output', "Read the recent output of a running task, to check what its runner is doing; paged by offset. A task that is not running answers with its verdict, output summary, its whole handoff, its findings and report, and a digest of its last attempt. Supply attempt or kinds to page a saved structured log, latest by default.",
    taskOutputInput, (h) => h.taskOutput?.bind(h), PLANNER_READ_ONLY),
  tool('task_diff', 'Read what a task changed since it started: file stats with repository paths, or a single file patch with path and repo. Paged by since/nextOffset. available: false means it has no diff, not a failure.',
    taskDiffInput, (h) => h.taskDiff?.bind(h), PLANNER_READ_ONLY),
  PLANNER_RECORD,
  tool('run_command', `Run a shell command for research: git, gh, az, kubectl, the project's own tooling, anything you need to look at. Read-only commands run at once; others run if the planner allowlist covers them, else Guarded asks the user once per command family and Full runs them sealed, without the network. Commands that write or reach outward are refused or sealed. ${SEALED_RUNS} Use it instead of a shell of your own.`,
    runCommandInput, (h) => h.runCommand?.bind(h), PLANNER_READ_ONLY),
  // Fallbacks (ADR-0027): a runner's own fetch or search, where it has one, is
  // decided by the same policy and carries the provider's own summaries, so
  // the descriptions send the model there first.
  tool('fetch', 'Read a web page over http or https: documentation, a changelog, an API reference. A fallback: if you have a built-in web fetch tool, use that instead. Whether a site may be read is up to the user\'s settings, and a refusal says why; private and local addresses and URLs that carry a credential are always refused, and each planning turn has a limited number of web reads.',
    fetchInput, (h) => h.fetch?.bind(h), PLANNER_READ_ONLY),
  tool('web_search', 'Search the web for result titles, URLs and snippets, then read the most promising result with a fetch. A fallback: if you have a built-in web search tool, use that instead. Whether a search may run is up to the user\'s settings, and a refusal says why; a query that carries a credential is refused, and searches count toward the turn\'s web reads.',
    webSearchInput, (h) => h.webSearch?.bind(h), PLANNER_READ_ONLY),
  tool('load_skill', 'Load an Ordewell planner skill by name. Returns its instructions; only model-invocable planner skills can be loaded.',
    loadSkillInput, (h) => h.loadSkill?.bind(h), PLANNER_READ_ONLY),
  ...PLANNER_EXECUTION_TOOLS,
];

/**
 * Ordewell's research agent for a harness planner that has no agents of its
 * own (ADR-0066): one stateless agent per call, on the model the workspace
 * names for it, that reads the workspace and nothing else, and answers with
 * its digest when it ends. Read-only by the hint: it changes nothing.
 */
export const PLANNER_RESEARCH_AGENT = tool<PlannerToolHandler, typeof spawnResearchAgentInput>('spawn_research_agent',
  'Launch a stateless read-only research agent that explores the workspace with its own read tools (read, glob, grep, list) and returns its digest as this call\'s result, within your turn. Use it for orientation: a subsystem to map, a question that means reading across several files. To explore several independent areas, call it several times in one reply. The agent sees nothing of this conversation, so its prompt must be self-contained: the question, the paths or symbols to start from, and what the digest must report back (the conclusion and file:line references, no pasted file bodies). It has no shell and no web: run commands and read pages yourself. Do not use it to read one known file.',
  spawnResearchAgentInput, (h) => h.spawnResearchAgent?.bind(h), PLANNER_READ_ONLY);

/** A task as a planner that may delegate writes it: the same list, and `type` takes one more value (ADR-0055 D1). */
const delegatingSubmitPlanInput = z.object({
  tasks: z.array(taskSpecSchema({ delegates: true })).min(1),
});

const delegatingAnswerCheckpointInput = answerCheckpointInput.extend({
  reason: z.string().optional().describe('What the runner is told: why, with "reject". With "approve", on a delegated task: the answer to its question.'),
  raiseTokens: z.number().int().positive().optional().describe('With "approve", on a delegated task: raise the token budget you wrote for it by this many.'),
});

const delegatingRetryTaskInput = retryTaskInput.extend({
  raiseTokens: z.number().int().positive().optional().describe('With "session", on a delegated task that ended: raise the token budget you wrote for it by this many.'),
});

/**
 * What a planner's token serves (ADR-0056 M6): the list as a flat planner has
 * it unless delegation reaches it, so a flat session's tools do not change by
 * a byte (ADR-0055 D21). A subplanner ends and asks with the tools a runner
 * does (D4), read-only by the hint since they change no file of the workspace.
 */
export function plannerToolSet({ delegates, subplanner, research }: { delegates?: boolean; subplanner?: boolean; research?: boolean } = {}): readonly McpTool<PlannerToolHandler>[] {
  // ADR-0066: the research agent comes last, so a list with it starts as the list without it does, byte for byte.
  if (research) return [...plannerToolSet({ delegates, subplanner }), PLANNER_RESEARCH_AGENT];
  if (!delegates && !subplanner) return PLANNER_TOOLS;
  const tools = delegates ? PLANNER_TOOLS.map((one) => {
    if (one.name === 'submit_plan') return tool<PlannerToolHandler, typeof delegatingSubmitPlanInput>('submit_plan', one.description, delegatingSubmitPlanInput, (h) => h.submitPlan?.bind(h) as Run<z.infer<typeof delegatingSubmitPlanInput>> | undefined, PLANNER_READ_ONLY);
    if (one.name === 'answer_checkpoint') return tool<PlannerToolHandler, typeof delegatingAnswerCheckpointInput>('answer_checkpoint', one.description, delegatingAnswerCheckpointInput, (h) => h.answerCheckpoint?.bind(h), PLANNER_EXECUTES);
    if (one.name === 'retry_task') return tool<PlannerToolHandler, typeof delegatingRetryTaskInput>('retry_task', one.description, delegatingRetryTaskInput, (h) => h.retryTask?.bind(h), PLANNER_EXECUTES);
    return one;
  }) : PLANNER_TOOLS;
  // A subplanner has a board from its first turn, whether or not it may delegate (ADR-0057 R8).
  return [...tools, DELEGATING_READ, PLANNER_POST, ...(subplanner ? SUBPLANNER_TOOLS : [])];
}

/** What a planner that may hold delegated tasks reads a report's references with: its whole subtree, and what no report pushed (ADR-0057 R2, R11). */
const DELEGATING_READ = readTool<PlannerToolHandler>('Read a handoff by the reference a report shows: `#4@2/F3` in your plan, `3/2:#4@2/F3` further down. On a delegated task it lists what the report left out, by reference. `tree`: how the plans below are doing. Returns that task\'s own words: check them before you rely on them.');

/** A planner's `post`: its decisions, and the one push down a tree (ADR-0057 R10). */
export const PLANNER_POST = tool<PlannerToolHandler, typeof plannerPostInput>('post', `${POST_TEXT} pin: a rule all below are told and held to, never what a check runs; all pins share ${BOARD_LIMITS.pinChars} characters. lift: ends a pin.`, plannerPostInput, (h) => h.post?.bind(h), PLANNER_READ_ONLY);

/** What a subplanner has beside a planner's tools. Named so a runner pre-allows them with the rest. */
export const SUBPLANNER_TOOLS: readonly McpTool<PlannerToolHandler>[] = [
  tool(TASK_COMPLETE_TOOL, `Report that the delegated task has ended, and how, with its handoff for the plan above. Status 'done' is refused until your plan has settled. A call over a limit is refused whole. Call it once, as your last action.`,
    subplannerCompleteInput, (h) => h.taskComplete?.bind(h), PLANNER_READ_ONLY),
  tool('checkpoint', 'Ask the plan above a question, then end your turn: the call returns at once, and the answer opens your next turn. One at a time.',
    subplannerCheckpointInput, (h) => h.checkpoint?.bind(h), PLANNER_READ_ONLY),
];

export const PLANNER_TASK_READ_TOOLS = PLANNER_TOOLS.filter((t) => ['task_query', 'task_output', 'task_diff'].includes(t.name));
