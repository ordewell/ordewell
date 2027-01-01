import type { MachineLabel } from '../models/Machine';
import { statusName } from '../models/cutReasons';
import type { RoomWait } from '../taskRow/status';
import type { Attachment } from '../models/Attachment';
import { v4 as uuidv4 } from 'uuid';
import type { RunnerSignIn } from './signInHint';
import type { ConversationRequest, ConversationTurn, IAiService, TurnRun } from './AiService';
import type { TaskNumbers } from './TaskNumbers';
import { reEmitPlanPrompt, repairLoop, resubmitEditPrompt, resubmitPlanPrompt, taskOpsRejectedPrompt, type RepairVerdict } from './PlanRepair';
import { renderTaskQueryAnswer, taskQuerySignature, TASK_QUERY_ANSWER_OR_OPS, TASK_QUERY_REMINDER, TASK_READ_TOOLS_REMINDER, type LiveOutputLookup, type TaskQuery, type TaskQueryCatalog } from './TaskQuery';
import { taskOpsProtocol, type TaskOp } from './TaskOps';
import { readOnlyMode, readOnlyRunners } from './ModeResolver';
import type { PlannerTurnOutcome, SessionBroadcaster, SessionNotice } from './SessionMessage';
import { TurnStream } from './replyStream';
import type { ForkedDialogue } from './conversationFork';
import { compactionCut, condensedNotice, contextFloor, earlierWords, extractSummary, imagesAsText, filesSentWith, modelContext, seededRecord, summaryRequest } from './conversationSummary';
import { changeRecord, heldOf, overBudget, recordBefore, recordBlock, type RecordChange } from './decisionRecord';
import type { UserWords } from './constraintSource';
import { holdsWhole, squeeze } from './wholeSentences';
import { cleanupRequest, runCleanup, type RecordCleanup } from './recordCleanup';
import { PLANNER_RECORD } from './mcp/tools';
import type { ContextCheckpoint, ConversationMessage, DecisionRecordEntry, LegacyPlanState, PlannerCompactionOutcome, PlannerContextPause, ReplyRun, ResearchLogEntry, ResearchProgress, RunnerId, SkillLoad, Task } from '../models/Task';
import { flattenTasksWithParents, isUserMessage, repeatsUnansweredOpening } from '../models/Task';
import type { ExecutionActor, ExecutionRecord } from '../models/Execution';
import type { LandedFates } from './landedFates';
import { plannerMessage, plannerTranscript, skillLoadLabel, type SkillInvocation } from './skillInvocation';
import { attachedNames, skillLoadNotice, surfaceStep } from '../conversation/records';
import { planChangeErrorText, type CheckedChange, type PassedChange, type PlanChangeCheck, type PlanChangeError } from './PlanChangeCheck';
import { PLANNER_TURN_ENDED, recordReply } from './plannerTools';
import { classifyRunnerStop, type TurnFailure } from './runnerExit';
import type { PlannerLimit } from './PlannerResend';
import type { AssignmentScope } from './AssignmentScope';
import { boundedReplay } from './boundedReplay';
import { PlannerBriefing, type TurnBriefing } from './PlannerBriefing';
import { PromptBlocks, type LoadedSkills, type LostContext, type PlanRow, type PlanView, type TurnBlocks, type UnlistedRow } from './PromptBlocks';
import { listedIds, namedRefs, unlistedSummary } from './planWindow';
import type { TookIn } from '../interfaces/IWorktreeIsolation';
import { joinRuns, noteRun, writtenOver as writtenOverRuns } from './settleReply';
import type { StartWait, StartWaitKind } from './readiness';
import { SubagentRuns } from './SubagentRuns';
import type { ContextRestatement, ConversationCompactionHost, LandedHistory } from './budgetedChat';
import { ContextSummaryError } from './contextSummary';
import type { OverlapLine } from './SessionOverlap';
import { redactSummaryText, type HeldValue } from '../utils/redactSecrets';
import { PlannerContextExhaustedError } from './plannerContextBudget';
import { boundedWakeUps } from './WakePolicy';
import { lastWakeAccount, TASKS_UPDATED } from './wakeAccount';
import { CATALOG_MODEL_CAP, PLAN_YOUR_GOAL } from './PlanPrompts';
import { PERSON_SPOKE } from './PlanTurns';
import type { BoundFromAbove } from './BoundFromAbove';
import { turnFiles, type TurnFile } from './harness/turnFiles';
import { attachmentFile, attachmentOnDisk, type AttachmentPlace } from '../utils/attachmentStore';
import { textHead } from '../utils/textCut';

/** Stands in for the catalog block where the planner pulls the catalog itself (ADR-0022, L3). */
const PLANNER_TOOLS_REMINDER =
  'Runners, models and modes may have changed since you last read them: call list_runners and list_models just before submit_plan.';

/**
 * A planner message must never open with the user's text. Claude Code reads a
 * leading `/name` as its own slash command, and before the plan has tasks a
 * later turn carries neither the catalog nor a plan block to lead with
 * (ADR-0012 T10), so an unknown `/clear` would run instead of being answered.
 * The marker keeps the text intact and the command from being read as one.
 */
function plannerInput(parts: readonly (string | undefined)[]): string {
  const message = parts.filter((part): part is string => Boolean(part)).join('\n\n');
  return message.startsWith('/') ? `The user's message follows:\n\n${message}` : message;
}

/**
 * The lines that name a message's files for the planner, each by the id a
 * task's `attachments` hands it on with. The files go beside the message, as
 * its planner's protocol or model takes them; a replay, which carries words
 * alone, says where each is on disk instead (`place`).
 */
export function plannerFilesNote(attachments: readonly Attachment[] | undefined, place?: AttachmentPlace): string | undefined {
  if (!attachments?.length) return undefined;
  return [
    'Files sent with this message. To hand one to a task, list its id in the task\'s "attachments": its runner is told where the file is, to read it there.',
    ...attachments.map((a) => {
      if (!place) return `- ${a.name} (${fileKind(a)}), id ${a.id}`;
      // Taken by a trim, which leaves the transcript as it was: no id, since no task can be handed it.
      return attachmentOnDisk(place, a)
        ? `- ${a.name} (${fileKind(a)}), id ${a.id}, on disk at ${attachmentFile(place, a)}`
        : `- ${a.name} (${fileKind(a)}), removed: it is no longer on disk, and no task can be handed it`;
    }),
  ].join('\n');
}

function fileKind(a: Attachment): string {
  if (a.kind === 'pdf') return 'PDF';
  return a.width !== undefined && a.height !== undefined ? `image, ${a.width}x${a.height}` : 'image';
}

/** A replayed transcript, each message naming the files it was sent with, which a replay cannot carry. */
function filesNamed(messages: readonly ConversationMessage[], place: AttachmentPlace | undefined): ConversationMessage[] {
  return messages.map((m) => {
    const note = plannerFilesNote(m.attachments, place);
    return note ? { ...m, content: [m.content, note].filter(Boolean).join('\n\n') } : m;
  });
}

/**
 * Reads a planner gets per user turn before every answer also carries an
 * instruction to land the turn. Three covers the realistic shape of a read —
 * look at a task, look at the catalog, look at a neighbour it now suspects —
 * without letting a confused planner explore on the user's tokens forever.
 */
const MAX_TASK_QUERIES = 3;

/**
 * Reads answered per user turn, full stop. The soft limit above still answers,
 * so without a hard stop a planner that ignores the instruction loops until
 * something else breaks.
 */
const MAX_TASK_QUERIES_HARD = 6;

/** Per-turn read state. Shared across the repair loop so retries don't reset it. */
interface ReadBudget {
  answered: number;
  /** Query signatures already answered this turn — a repeat is a loop, not a read. */
  seen: Set<string>;
  /** Reads answered before every answer also says to land the turn. */
  soft: number;
  /** Reads answered at all. */
  hard: number;
}

/**
 * A user turn's caps, or a wake-up turn's budget (ADR-0029): with no user
 * message to bound it, a supervisor gets the plan's budget whole, and only
 * its last read is told to land.
 */
function freshReadBudget(wakeUp?: WakeUpTurn): ReadBudget {
  const limits = wakeUp
    ? { soft: Math.max(0, wakeUp.readBudget - 1), hard: wakeUp.readBudget }
    : { soft: MAX_TASK_QUERIES, hard: MAX_TASK_QUERIES_HARD };
  return { answered: 0, seen: new Set(), ...limits };
}

/**
 * Spend one read from the turn's budget, whichever channel it came over.
 * Refused at the hard limit; otherwise answered, and told to land the turn
 * once the soft limit is spent or the planner asks the identical question
 * again — a loop, not a read.
 */
function spendRead(reads: ReadBudget, signature: string): 'refused' | 'answer' | 'land' {
  if (reads.answered >= reads.hard) return 'refused';
  const land = reads.seen.has(signature) || reads.answered >= reads.soft;
  reads.seen.add(signature);
  reads.answered++;
  return land ? 'land' : 'answer';
}

/**
 * The planner turn (see CONTEXT.md): the one piece of planner work that holds
 * the conversation, from its claim to its settled outcome. Its signal is what a
 * stop aborts.
 */
export class PlannerTurn {
  private readonly controller = new AbortController();
  private readonly over = new AbortController();
  private dropped = false;
  private forced = false;

  get signal(): AbortSignal { return this.controller.signal; }

  /** Aborts once the turn is over however it ended — stopped, abandoned or settled — so what it raised can be withdrawn. */
  get ended(): AbortSignal { return this.over.signal; }

  /** The plan it was answering was dropped under it, so nothing it settles may land. */
  get abandoned(): boolean { return this.dropped; }

  /** A force send stopped it, not the user: the forced turn follows. A turn already stopped stays the user's stop. */
  get forceSent(): boolean { return this.forced; }

  stop(by?: 'force_send'): void {
    if (by === 'force_send' && !this.controller.signal.aborted) this.forced = true;
    this.controller.abort();
    this.over.abort();
  }

  abandon(): void {
    this.dropped = true;
    this.controller.abort();
    this.over.abort();
  }

  end(): void {
    this.over.abort();
  }
}

/**
 * How a turn takes the conversation: a turn that continues the dialogue is
 * refused while another is live, and one that starts a fresh plan supersedes
 * it — the plan the live one was answering is being dropped anyway.
 */
type TurnAdmission = { refuseAs: string } | 'supersede';

/**
 * A turn with every read already drained — what the settle path actually
 * commits. An envelope reply's text is the envelope itself, and is never
 * shown: what it said is the narration before its tool calls.
 */
type SettleableTurn = Exclude<ConversationTurn, { kind: 'task_query' }>;
/** A turn that changes nothing in the plan: what it said is all that lands. */
type CommitTurn = Exclude<SettleableTurn, { kind: 'task_ops' | 'plan' }>;

/** {@link writtenOverRuns} for a turn that reported runs; one that reported none carries none. */
function writtenOver(runs: readonly TurnRun[] | undefined, text: string): Pick<ConversationTurn, 'runs'> {
  return runs ? { runs: writtenOverRuns(runs, text) } : {};
}

/** A message or entry carries runs only where the backend reported them. */
const withRuns = (runs: ReplyRun[] | undefined): { runs?: ReplyRun[] } => (runs ? { runs } : {});

/** What a planner turn may change: the whole plan, or tasks through edits. */
export type PlanChange = 'plan' | 'edit';

/** A wake-up turn's brief, as `PlannerBriefing` sends it: whole to a context that does not hold it, else a line on a change (ADR-0057 R5). */
export interface WakeBrief {
  /** Which brief this is: a level's, or a report turn's. */
  key: string;
  whole: string;
  /** All a context holding {@link whole} needs told, and all that may differ between two wake-ups of one brief. */
  line: string;
}

/**
 * A wake-up turn (ADR-0029): a supervisor's turn on wake-up digests alone, no
 * user message in it. What it may do is its level's, decided by the host.
 */
export interface WakeUpTurn {
  /** Reads the turn may make, in place of a user message's caps. */
  readBudget: number;
  /**
   * Why a whole plan, or a task edit, is refused in this turn, worded for the
   * model; undefined when its level allows it. Asked when the change is made
   * and again as it lands, so a level lowered during the turn applies at once.
   */
  refused(change: PlanChange): string | undefined;
  /** Told to the model after the digests and never saved, like the plan block: who it is in this turn, and what it may do. */
  brief?: WakeBrief;
  /**
   * Who the turn acts for at the command seam, read at each call; absent, the
   * supervisor at the run's level. A turn on a report owed to the user's turn
   * acts as that turn did, and speaks as the planner (ADR-0037, R3).
   */
  actor?: () => Extract<ExecutionActor, { kind: 'planner-turn' | 'supervisor' }>;
}

/** The planner speaks as the supervisor in a wake-up turn, but for one acting as the user's turn. */
function bySupervisor(wakeUp: WakeUpTurn | undefined): boolean {
  return wakeUp !== undefined && wakeUp.actor?.().kind !== 'planner-turn';
}

/** One user turn, from the message to its settled outcome: every backend call it makes streams through `stream`. */
interface UserTurn {
  /** What the user sent it, empty in a wake-up turn. */
  message: SentMessage;
  stream: TurnStream;
  planner: PlannerTurn;
  signal: AbortSignal;
  /** The plan the turn is answering; a settle that finds another one current lands nothing. */
  plan: LegacyPlanState | null;
  reads: ReadBudget;
  /** Set when no user message opened the turn: the supervisor answers it. */
  wakeUp?: WakeUpTurn;
  /** What the turn tells the planner besides its inputs; told only if the turn lands an answer the planner gave. */
  briefing?: TurnBriefing;
  /** What it tells of another session's run: in no transcript, and told as the briefing is. */
  overlap?: OverlapLine;
  /** The catalog and plan blocks it sends, held by the live context once it lands normally. */
  blocks?: TurnBlocks;
  /** A corrective retry was sent in it: the planner misread something, so its next turn is sent the whole plan again (ADR-0012 T10). */
  repaired?: boolean;
  /** The skills the planner loaded in it itself, by name. */
  called?: string[];
  /** Its message was force sent. */
  forced?: boolean;
  /** Which of its wake-ups are asides, not run updates. */
  asides?: readonly string[];
  /**
   * The pause it retries, and whether it carries on the live context's held
   * input — whose calls the chat still holds — or starts again from the
   * transcript, which only a turn whose calls changed nothing may do.
   */
  recovery?: { pause: PlannerContextPause; live: boolean };
  /** A planner tool committed a change in it (see {@link PlannerConversation.commitFromTool}): what it later says lands beside that, never over it. */
  committed?: boolean;
  /** What the turn told the planner counts as heard: once, by the first landing that carries an answer the planner gave. */
  heard?: boolean;
  /** The id each handle names that an edit committed in it gave, for a later call of the turn to name the task by (ADR-0022 P2). */
  handles: Map<string, string>;
  writes: TurnWrites;
  /** See {@link ReplyOptions.onCommit}; run once, by the first mutation that lands any of the turn. */
  onCommit?: () => void;
  /** Its end was announced when it was abandoned; it says nothing more. */
  ended?: boolean;
  /**
   * Narration of the calls whose reply the turn did not settle on — a read it
   * answered, an attempt a corrective retry discarded. It stays where it
   * streamed, and the reply is saved with it (ADR-0017 A1).
   */
  narration: TurnRun[];
}

/**
 * What a turn writes to the dialogue, held until the one mutation that lands
 * its outcome writes it all (see {@link PlannerConversation.land}): its inputs —
 * the opening's goal, or the user's message and the wake-up digests, each with
 * the skills its `/name` tokens loaded and its user-prompt research entry — the
 * skills the planner loads as it runs, and the research subagents it starts.
 * Nothing of it is written while the turn is in flight, so no other save can
 * persist it, a turn that never lands has nothing to take back, and a reload
 * cannot replay an input the transcript also holds (ADR-0029).
 */
interface TurnWrites {
  /**
   * Each entry with where it belongs: the transcript's length when it was
   * held, so it lands ahead of what was written after it — a command at the
   * seam, a settings note — not at the end.
   */
  entries: { at: number; entry: ConversationMessage }[];
  research: ResearchLogEntry[];
  subagents: SubagentRuns;
}

/** The transcript with a turn's held entries landed in it. */
function landing(transcript: readonly ConversationMessage[], held: TurnWrites['entries']): ConversationMessage[] {
  const landed = [...transcript];
  // Past the held entries already placed, which all belong at or before it.
  held.forEach(({ at, entry }, placed) => landed.splice(Math.min(at + placed, landed.length), 0, entry));
  return landed;
}

/**
 * A message a landing turn writes: in the turn's voice — the supervisor's in a
 * wake-up turn — unless it is the plan marker, which keeps its own kind and is
 * told to surfaces by the plan broadcast rather than as a planner message.
 */
interface Landed {
  content: string;
  kind?: 'plan_generated';
  runs?: ReplyRun[];
  signIn?: RunnerSignIn;
}

/** A read made through a planner tool: refused once the turn's budget is gone, else answered, told to land when the budget asks it to. */
export type ToolRead<T> = { status: 'refused' } | { status: 'answered'; value: T; landNow: boolean };

/** A plan or task edit a planner tool hands the open turn, which commits it as the call answers (ADR-0022 P2). */
export type PlannerSubmission =
  | { kind: 'plan'; tasks: Task[] }
  | { kind: 'task_ops'; ops: TaskOp[] };

/** What a planner tool's change came to: committed, with what passed, or refused with why and nothing changed. */
export type ToolCommit =
  | { ok: true; passed: PassedChange; before: readonly Task[] }
  | { ok: false; errors: PlanChangeError[]; runners?: RunnerId[] };

/** What a record tool call came to: the entries it added and retired, or why nothing changed. */
export type RecordAnswer =
  /** `overBudget`: it took the record past its size budget, said once until a checkpoint tidies it. */
  | { ok: true; added: DecisionRecordEntry[]; retired: string[]; overBudget?: true; binds?: readonly string[] }
  | { ok: false; errors: string[] };

/** A cleanup, with the way a harness planner's own `record` tool reaches it. */
interface OpenCleanup extends RecordCleanup {
  change(change: RecordChange): RecordAnswer;
}

interface SettledTurn {
  plan: LegacyPlanState;
  outcome: Exclude<PlannerTurnOutcome, 'stopped' | 'error'>;
}

/** Everything (re)opening a conversation needs besides the dialogue itself. */
export type ConversationOpening = Omit<ConversationRequest, 'goal' | 'onProgress' | 'signal' | 'priorHistory' | 'initialMessage'>;

/**
 * What the conversation needs from the session that hosts it. The session keeps
 * plan state, persistence and scheduling; the conversation reaches them only
 * through here, so a fake host is enough to drive it.
 */
export interface PlannerConversationHost {
  /** The plan the transcript lives on (`conversationHistory`, `researchLog`). */
  plan(): LegacyPlanState | null;
  goal(): string;
  aiService(): IAiService;
  onProgress(progress: ResearchProgress): void;
  /** The planner is a subplanner: its prompt told it the catalog, and a plan that has settled leaves it only its report (ADR-0057 R11). */
  subplanner?(): boolean;
  /** What binds it from the plans above, and what its context holds of that (ADR-0057 R12); undefined at the root. */
  above?(): BoundFromAbove | undefined;
  /** The decision record changed: its constraints bind the plans below. Answers what the planner is told of that. */
  recordChanged?(): readonly string[];
  /** Fresh discovery, allowlist-filtered the way the system prompt shows it. */
  opening(runners: RunnerId[]): Promise<ConversationOpening>;
  /** What the per-turn catalog block and every read draw from, as of now. */
  catalog(): TaskQueryCatalog;
  /** Whether autorun is on now (ADR-0030); the planner is told in the turn after it changes. */
  autorun(): boolean;
  /** The SURFACE AND SETTINGS block as it stands now (ADR-0030); none for a planner with no user, which is told no controls. */
  surfaceFacts?(): string | null;
  /** What became of the work the plan's tasks landed, as last looked at, and the branch a merge puts it in. */
  landed?(): { fates: LandedFates; into: string };
  /** Look again for landed work merged by hand, or taken back out, before a turn is told of it; undefined with nothing to look for. */
  lookAtLanded?(): Promise<void> | undefined;
  /**
   * What a conversation opened now would be told of the Subplanners setting,
   * to compare with what the open one was (ADR-0055 D21). Absent for a planner
   * no change of it reaches.
   */
  delegationSetting?(): string;
  /** A change of it no longer waits: the context it had not reached is gone, and the next one opens on it. */
  delegationTold?(): void;
  /** Ordewell's own rules this planner may load now, by name (ADR-0024). */
  rules?(): readonly string[];
  /** The enabled runners and allowlist as of now; the planner is told in the turn after either changes. */
  assignmentScope(): AssignmentScope;
  tasks(): readonly Task[];
  /** The numbers the plan gave, to say what became of a task that left it. */
  numbers?(): TaskNumbers;
  /**
   * Why a task cannot start now, from the scheduler's start rule (ADR-0034);
   * none once nothing holds it back, or while the plan is not yet approved.
   */
  startWaits(task: Readonly<Task>): readonly StartWait[];
  roomWait?(taskId: string): RoomWait | null;
  /**
   * The orchestrator's live capture for a task's latest attempt, backing the
   * `output` field of a read. Injected the same way as the catalog so the
   * conversation never reaches into execution state directly.
   */
  liveOutput: LiveOutputLookup;
  isExecuting(): boolean;
  /**
   * Why this node's plan takes no change at all, whatever the turn: a child
   * whose report is taken (ADR-0055 D7). Null, or absent, when it may.
   */
  changeRefusal?(): string | null;
  /** The session's single mutation ritual: op → persist → notify (default: the plan). */
  mutate(op: () => boolean, notify?: () => void): LegacyPlanState | null;
  broadcast: SessionBroadcaster;
  /** `turnId`: the planner turn whose commit this is, when one is. */
  broadcastPlan(turnId?: string): void;
  /**
   * The one check a plan change meets, over live state: a whole plan or a
   * batch as it lands, from a tool call or a reply. A supervisor's batch that
   * trips the oscillation guard is refused, and the user is told of the trip
   * once, in the supervisor's voice (ADR-0029): a note
   * saved as it is written, like any of Ordewell's own, which a turn in flight
   * holds nothing in.
   */
  planChanges: Pick<PlanChangeCheck, 'check'>;
  /** Tell the user something the transcript does not carry. */
  notice(level: SessionNotice['level'], message: string): void;
  /** Load planner-produced tasks: an edit keeps run state, a commit starts over. Returns how many landed. */
  adoptTasks(tasks: readonly Task[], how: 'edit' | 'commit', numbers?: TaskNumbers): number;
  capturePrd(text: string): void;
  /** The planner turn was stopped or abandoned: whatever it is waiting on (a parked approval) will never be answered. */
  turnAborted(): void;
  /** A planner turn is about to take the conversation, which nothing holds now. */
  turnClaiming?(): void;
  /** A planner turn let the conversation go, so the next one may take it. */
  turnReleased?(): void;
  /** The run updates a turn is about to be sent, less those left out for room. */
  updatesSent?(updates: readonly string[]): void;
  /** What this turn is told of another session's run (ADR-0057 R7), `fresh` where the planner's context holds no such line; undefined where there is nothing to look for. */
  overlapLine?(fresh: boolean): Promise<OverlapLine | undefined> | undefined;
  /** A turn was let go without ending: abandoned with its plan, or hung. */
  turnDropped?(): void;
  /**
   * The turn `turnId` wrote to the transcript, in the tick that wrote it:
   * `settled` when its reply landed, which writes all it did, else a planner
   * tool's change in mid-turn, which writes its inputs only (ADR-0017 R1).
   */
  turnLanded?(turnId: string, settled: boolean): void;
  /**
   * A turn ended on the planner's usage limit, which it reported as `said`:
   * what is sent again, and when. `answered`: a planner tool's change in the
   * turn already took its inputs, so none is sent again (ADR-0022 P2).
   */
  usageLimit(said: TurnFailure, answered: boolean): PlannerLimit;
  /** A turn ended with the planner paused on its context: arm the pause on the inputs it took, saved with the failure it records. */
  contextPaused(details: Pick<PlannerContextPause, 'model' | 'reason' | 'done' | 'doneTruncated'>, committed?: boolean): PlannerContextPause;
  /**
   * Where the session keeps the files its messages were sent with, which the
   * planner is handed in place (D33). Absent, a message's files are only named.
   */
  attachmentPlace?(): AttachmentPlace;
}

/** What the conversation is built with besides its host. */
export interface PlannerConversationOptions {
  /**
   * The values Ordewell holds, read afresh at each checkpoint: a summary names
   * a named one in its place and hides the rest (ADR-0061 P1).
   */
  heldSecrets?: () => Iterable<HeldValue>;
}

/**
 * A conversation edit (rewind, fork) the conversation refused because the
 * request itself is wrong — no such message, nothing to fork. Transport-agnostic
 * like `PlanEditError`: a route maps it to a status, core carries none.
 */
export class ConversationEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConversationEditError';
  }
}

/**
 * Refused because a planner turn is in flight. Distinct from a bad request:
 * the same call succeeds once the turn settles, and the turn would otherwise
 * append its reply to a transcript that no longer holds the message it
 * answers.
 */
export class ConversationBusyError extends ConversationEditError {
  constructor(operation: string) {
    super(`Cannot ${operation} while the planner is answering: wait for the reply, or stop it first.`);
    this.name = 'ConversationBusyError';
  }
}

/**
 * A planner turn that settled after the plan it was answering was dropped (a
 * new plan, another session adopted, the session closed). Nothing it produced
 * was committed: landing it would write one session's reply into another's
 * transcript.
 */
export class PlannerTurnDiscardedError extends Error {
  /** No turn had taken the input this answers, so the planner never read it. */
  readonly unread: boolean;

  constructor({ unread = false, ...options }: ErrorOptions & { unread?: boolean } = {}) {
    super('The planner turn was discarded: the plan it was answering is no longer the current one.', options);
    this.name = 'PlannerTurnDiscardedError';
    this.unread = unread;
  }
}

/**
 * A wake-up turn's backend ended without a reply — a dead agent, a usage
 * limit — and said why. A user's turn shows that in the chat instead; a
 * wake-up has nobody waiting on it, so its supervisor is told (ADR-0029).
 */
export class PlannerTurnFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlannerTurnFailedError';
  }
}

/**
 * A planner turn ended on the planner's usage limit (#84). Nothing of it
 * lands: the transcript keeps the failure instead, out of the planner's own
 * dialogue, and the turn's inputs wait to be sent again — at `resendAt`, or
 * with the next input when it is null.
 */
export class PlannerUsageLimitError extends PlannerTurnFailedError {
  readonly resendAt: Date | null;
  /** Why nothing is sent again on its own, when nothing is. */
  readonly held?: string;
  /** A planner tool's change in the turn already answered its inputs: none waits to be sent again. */
  readonly answered: boolean;

  constructor(limit: PlannerLimit) {
    super(limit.text);
    this.name = 'PlannerUsageLimitError';
    this.resendAt = limit.resendAt;
    if (limit.held) this.held = limit.held;
    this.answered = limit.answered === true;
  }
}

/**
 * A planner turn ended with the planner paused on its context (ADR-0002): the
 * call it was making could not be brought inside its model's window. Nothing
 * of it lands; the transcript keeps why, and its inputs wait for the user's
 * Retry compaction (`pause`).
 */
export class PlannerContextPausedError extends PlannerTurnFailedError {
  constructor(readonly pause: PlannerContextPause, options?: ErrorOptions) {
    super(pause.reason);
    this.name = 'PlannerContextPausedError';
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/** The calls a pause keeps, to show the user what already ran: a bound, so a long turn saves no second copy of itself. */
const PAUSE_DONE_LIMIT = 40;

/** How many of the calls that ran a refused retry names, each cut to one short line. */
const REFUSAL_LISTED = 5;
const REFUSAL_LINE_CHARS = 120;

/**
 * Why a paused turn whose calls changed something is not started again from
 * the transcript, and the way on. Such a turn's live context is the only
 * record the planner has of those calls: a replay would ask a model that no
 * longer sees them, and nothing but its compliance would keep one from running
 * twice (ADR-0002).
 */
function unsafeReplay(pause: PlannerContextPause, liveContext: boolean): string {
  const done = pause.done ?? [];
  const more = done.length - Math.min(done.length, REFUSAL_LISTED);
  const listed = [
    ...done.slice(0, REFUSAL_LISTED).map((line) => (line.length > REFUSAL_LINE_CHARS ? `${textHead(line, REFUSAL_LINE_CHARS - 1)}…` : line)),
    ...(more > 0 || pause.doneTruncated ? [`- (${pause.doneTruncated ? 'more' : `${more} more`})`] : []),
  ];
  const why = liveContext ? 'it cannot be continued where it paused' : 'its live context is gone';
  // The live context still holds the turn: a window to compact it against is what a retry on it may lack.
  const window = liveContext
    ? ' If the planner model is one whose window Ordewell does not know, switch it to one it knows: Retry compaction can then continue the turn where it paused.'
    : '';
  return [
    `The paused turn already ran calls that changed something, and ${why}: starting it again from the conversation could make one of them twice, so Ordewell keeps the planner paused. Stop it to drop the turn, then tell the planner what already ran and where to pick up.${window}`,
    'Already ran:',
    ...listed,
  ].join('\n');
}

/**
 * The user stopped the turn and the backend reported that as a thrown error
 * rather than a settled reply. Typed so a surface can stay quiet for it without
 * reading the message: some SDKs' abort errors are plain `Error`s by name, and
 * a real failure can mention "aborted" too.
 */
export class PlannerTurnStoppedError extends Error {
  constructor(options?: ErrorOptions) {
    super('The planner turn was stopped.', options);
    this.name = 'PlannerTurnStoppedError';
  }
}

/**
 * What a turn that threw should surface. Its own stop or abandonment is why it
 * ended, whatever the backend called the error it threw on the way out; the
 * original is kept as the cause, since the turn may also have failed for real.
 */
function interrupted(planner: PlannerTurn, err: unknown): unknown {
  if (err instanceof PlannerTurnDiscardedError || err instanceof PlannerTurnStoppedError) return err;
  if (planner.abandoned) return new PlannerTurnDiscardedError({ cause: err });
  if (planner.signal.aborted) return new PlannerTurnStoppedError({ cause: err });
  return err;
}

/** What a call cut off by something other than its turn's own stop is saved as. */
/** The skills whose text `entries` carry, by name. */
function skillsNamed(entries: readonly ConversationMessage[]): string[] {
  return entries.flatMap(({ kind, skill }) => (kind === 'skill_load' && skill && !skill.attaches ? [skill.name] : []));
}

/** Heads what is said again after a compaction in the middle of a turn. */
const RESTATED = '[Context note from Ordewell] Your context was compacted during this turn, and what Ordewell told you before may be gone from it. This is how it stands now, in place of any earlier copy; the user did not write it, and the turn goes on as it was.';
const CUT_OFF = "The planner's call was cut off before it answered.";

/** Width of a rewind target's preview — one picker row, not the whole message. */
const REWIND_PREVIEW_WIDTH = 80;

/** A user message a rewind can fork the conversation from just before. */
export interface RewindTarget {
  /** Position in the transcript — what {@link PlannerConversation.cloneBefore} takes. */
  index: number;
  preview: string;
  /** The whole message — the preview cuts it to one line, and a surface confirming the rewind quotes it. */
  content: string;
  timestamp: string;
}

/** What a rewind forks from, and the message it lands just before. */
export interface RewoundDialogue {
  dialogue: ForkedDialogue;
  rewoundMessage: string;
  /** The files the message was sent with, for a surface to offer back with its text; absent when it had none. */
  rewoundAttachments?: Attachment[];
}

/** What a compaction left behind. */
export interface ConversationCompaction {
  summary: string;
  /** Transcript entries the planner's context keeps verbatim after the summary. */
  keptMessages: number;
}

/** A message as it was sent to the conversation: its words, its skills, the files sent with it, and the machine it came from (ADR-0084 M9). */
export type SentMessage = SkillInvocation & {
  from?: MachineLabel;
  attachments?: readonly Attachment[];
  /** The messages it joins, where it is several that waited: each may be sent again without the others. */
  messages?: readonly string[];
};

export interface ReplyOptions {
  signal?: AbortSignal;
  /**
   * Run inside the mutation that lands the turn's outcome — the edit, the
   * plan or the reply — so what the caller drops with it (the inputs the turn
   * answered) leaves disk in the same save.
   */
  onCommit?: () => void;
  /** Wake-up digests delivered with this turn (ADR-0029), oldest first, ahead of the user's message if there is one. */
  wakeUps?: readonly string[];
  /** Which of `wakeUps` are asides read with the user's message, which the cap on run updates leaves alone. */
  asides?: readonly string[];
  /** Set when the turn is a wake-up's alone. */
  wakeUp?: WakeUpTurn;
  /** The user's message was force sent: the turn replaces the one it stopped (ADR-0023). */
  forced?: boolean;
  /** The turn took queued messages that no call waits on (ADR-0084 M8). */
  queued?: boolean;
  /** The turn retries one the planner paused on its context, on the same inputs (ADR-0002). */
  recovery?: PlannerContextPause;
}

/** Refused while tasks run: a whole plan replaces the run's, and only an edit can leave running work as it is. */
const WHOLE_PLAN_WHILE_RUNNING =
  'Tasks are running, so a whole new plan cannot replace this one now. Change the tasks that have not started with task edits instead, or ask the user to stop the run first.';

/** A reply's change as its land tick left it: landed, refused there by the turn's change rule, or failed its check. */
type ReplyLanding = { plan: LegacyPlanState } | { refused: string } | { errors: string[] };

function landedOrErrors(landed: { plan?: LegacyPlanState; refused?: string }, checked: CheckedChange): ReplyLanding {
  if (landed.plan) return { plan: landed.plan };
  if (landed.refused) return { refused: landed.refused };
  return { errors: checked.ok ? [] : checked.errors.map(planChangeErrorText) };
}

/**
 * The planner conversation (ADR-0002), end to end: the persisted dialogue
 * record, the live model context behind it, and every turn from the user's
 * message to a settled, persisted outcome.
 *
 * It is the only writer of `conversationHistory` and of the planner's
 * `researchLog`. The writes land on the host's plan object — which is what the
 * session persists and broadcasts — and only ever inside the host's mutation
 * ritual, so each reaches disk in the save made for it. A planner turn writes
 * nothing until the mutation that lands it ({@link land}): any other save made
 * while it runs finds nothing of it to persist.
 *
 * The live model context (a vendor service's message list, a harness planner's
 * process and native session id) is disposable: {@link reset} drops it and the
 * next turn is replayed from the transcript — as {@link modelContext} projects
 * it past the newest compaction. That is what lets a summary stand in for the
 * earlier messages, or the transcript be copied into a fork, without the
 * model's memory drifting from it.
 */
export class PlannerConversation {
  private readonly briefing: PlannerBriefing;
  private readonly blocks: PromptBlocks;
  private live: PlannerTurn | null = null;
  private readonly idling: Array<() => void> = [];
  private openTurn: UserTurn | null = null;
  /** When the live context's newest turn opened; null with no live context. */
  private requestedAt: number | null = null;
  /** The Subplanners setting the live context opened on; null with no live context. */
  private toldDelegation: string | null = null;
  /** The context losses counted as the live context was sent an overlap line; null while it holds none. */
  private overlapHeldAt: number | null = null;
  /** The skills the live context's replay left out of a transcript too long for one message. */
  private replayCut: ReadonlySet<string> = new Set();
  /** The skills the planner loaded in the turn that paused: its writes are dropped, while a Retry goes on in the context that read them. */
  private pausedSkills: string[] = [];
  /**
   * What an API planner's chat condenses its context through during a turn
   * (ADR-0002): the open turn, the history that landed before it, and the
   * checkpoint a summary of that history becomes.
   */
  private readonly compaction: ConversationCompactionHost = {
    turnId: () => this.openTurn?.stream.turnId,
    landed: () => this.landedHistory(),
    checkpoint: (content, keptFrom, id) => this.commitAutoCheckpoint(content, keptFrom, id),
    planLines: () => this.planRows()?.rows.map(({ line }) => line) ?? null,
    record: () => this.recordText(),
    cleanup: () => this.autoCleanup(),
    restate: (lost) => this.restate(lost),
    promptCut: (model, text) => {
      if (this.cutsTold.has(model)) return;
      this.cutsTold.add(model);
      this.host.notice('warn', text);
    },
  };
  /** The models this conversation's user was told of, whose server reads only part of a prompt. */
  private readonly cutsTold = new Set<string>();
  /** The cleanup turn a harness planner is in, which its `record` calls answer to; null outside one. */
  private cleanup: OpenCleanup | null = null;

  constructor(private readonly host: PlannerConversationHost, private readonly options: PlannerConversationOptions = {}) {
    this.briefing = new PlannerBriefing({
      autorun: () => host.autorun(),
      scope: () => host.assignmentScope(),
      tasks: () => host.tasks(),
      plannerTools: () => host.aiService().plannerToolsAttached?.() ?? false,
      compactions: () => host.aiService().compactions?.() ?? 0,
      surfaceFacts: () => host.surfaceFacts?.() ?? null,
      ...(host.landed ? { landed: () => host.landed!() } : {}),
      above: () => host.above?.(),
    });
    this.blocks = new PromptBlocks({
      catalog: () => this.catalogBlock(),
      plan: () => this.planView(),
      compactions: () => host.aiService().compactions?.() ?? 0,
      record: () => host.plan()?.decisionRecord ?? [],
      seeded: () => seededRecord(this.transcript),
      skills: () => this.loadedSkills(),
    });
  }

  get transcript(): readonly ConversationMessage[] {
    return this.host.plan()?.conversationHistory ?? [];
  }

  /**
   * When the planner's prefix was last sent, as its provider counts a prompt
   * cache's life: from the start of a request (ADR-0057 R4). The turn's opening
   * stands for it: a turn's later calls keep the prefix warm for longer, so
   * this can only say a wake is due earlier than it had to be. Null with no live
   * context, whose next turn is a replay.
   */
  get lastRequestAt(): number | null {
    return this.requestedAt;
  }

  /** Whether a planner turn holds the conversation. */
  get isTurnInFlight(): boolean {
    return this.live !== null;
  }

  /** Resolves once no turn holds the conversation: what a subtree's stop waits on (ADR-0055 D16). */
  idle(): Promise<void> {
    return this.live ? new Promise((resolve) => { this.idling.push(resolve); }) : Promise.resolve();
  }

  private settleIdle(): void {
    for (const resolve of this.idling.splice(0)) resolve();
  }

  /** Stop the planner turn in flight; it settles as stopped. False when none is. */
  stopTurn(by?: 'force_send'): boolean {
    if (!this.live) return false;
    this.live.stop(by);
    return true;
  }

  /**
   * Drop the planner turn in flight together with the plan it was answering,
   * or the session another host took from under it:
   * it is stopped, whatever it settles is discarded, and the conversation is
   * free at once rather than when the abandoned turn finishes unwinding.
   */
  abandonTurn(): void {
    this.drop('stopped');
  }

  /**
   * Free the conversation from a turn that did not end when stopped — a hung
   * wake-up (ADR-0029). Unlike {@link abandonTurn} the plan stays, so the turn
   * is forgotten as its failure would have been: nothing it held lands, and
   * what it would have told the planner is told to the next turn.
   */
  abandonHungTurn(): void {
    this.drop('error');
  }

  /**
   * Let the live turn go. A user turn's end is announced now, and it says
   * nothing after — not its stream, not its end again —
   * since it may settle at any time later: the API services restart nothing,
   * and a hung call settles whenever it settles, while the next turn runs.
   */
  private drop(outcome: 'stopped' | 'error'): void {
    const turn = this.live;
    if (!turn) return;
    this.live = null;
    this.settleIdle();
    turn.abandon();
    this.host.turnDropped?.();
    const open = this.openTurn;
    if (open?.planner !== turn) return;
    this.openTurn = null;
    open.stream.mute();
    open.ended = true;
    this.host.broadcast({ type: 'planner_turn_ended', turnId: open.stream.turnId, outcome });
  }

  /**
   * Run planner work that is not a conversation turn — one-shot plan
   * generation — as the planner turn, so it is stopped, refused and superseded
   * like one. It starts a fresh plan, so it supersedes the turn in flight.
   */
  async hold<T>(signal: AbortSignal | undefined, body: (turn: PlannerTurn) => Promise<T>): Promise<T> {
    const { turn, release } = this.claim('supersede', signal);
    try {
      return await body(turn);
    } catch (err) {
      throw interrupted(turn, err);
    } finally {
      release();
    }
  }

  /**
   * Take the conversation for a new planner turn. A caller's own signal stops
   * the turn too; the relay is detached on release because a caller may reuse
   * that signal, and a stale listener would stop the next turn with it.
   */
  private claim(admission: TurnAdmission, callerSignal?: AbortSignal): { turn: PlannerTurn; release: () => void } {
    if (admission === 'supersede') this.abandonTurn();
    else if (this.live) throw new ConversationBusyError(admission.refuseAs);
    this.host.turnClaiming?.();
    const turn = new PlannerTurn();
    this.live = turn;
    turn.signal.addEventListener('abort', () => this.host.turnAborted(), { once: true });
    const relay = () => turn.stop();
    if (callerSignal?.aborted) turn.stop();
    else callerSignal?.addEventListener('abort', relay, { once: true });
    return {
      turn,
      release: () => {
        callerSignal?.removeEventListener('abort', relay);
        turn.end();
        // An abandoned turn gave the slot up already, maybe to its successor.
        if (this.live !== turn) return;
        this.live = null;
        this.settleIdle();
        this.host.turnReleased?.();
      },
    };
  }

  /** When the turn holding the conversation is over, for what the host raises during it: none is held when undefined. */
  get liveTurnEnded(): AbortSignal | undefined {
    return this.live?.ended;
  }

  /** The user turn being answered, for what the host raises during it — an approval the turn's research asks for. */
  get currentTurnId(): string | undefined {
    return this.openTurn?.stream.turnId;
  }

  /** The open turn's wake-up rules, when the supervisor is answering it rather than the user's message. */
  get currentWakeUp(): WakeUpTurn | undefined {
    return this.openTurn?.wakeUp;
  }

  /**
   * What the open turn's task reads have left, for the planner to see. A user
   * turn counts down to the instruction to land and names the hard stop; a
   * wake-up turn has its one budget, whole.
   */
  get readsLeft(): { left: number; hardStop?: number } | undefined {
    const turn = this.openTurn;
    if (!turn) return undefined;
    const { reads, wakeUp } = turn;
    return wakeUp ? { left: reads.hard - reads.answered } : { left: reads.soft - reads.answered, hardStop: reads.hard };
  }

  /** A skill the planner loaded in the open turn, held with the turn; false when none is open to take it. */
  recordPlannerSkill(skill: SkillLoad): boolean {
    const turn = this.openTurn;
    if (!turn || turn.signal.aborted || turn.plan !== this.host.plan()) return false;
    this.holdWrites(turn, [{ role: 'assistant', content: skillLoadLabel(skill), timestamp: new Date().toISOString(), kind: 'skill_load', skill }]);
    (turn.called ??= []).push(skill.name);
    this.host.broadcast({ type: 'planner_skill_loaded', turnId: turn.stream.turnId, skill: skillLoadNotice(skill) });
    return true;
  }

  /**
   * Commit a plan or task edit a planner tool made in the open turn `turnId`,
   * now, as the call answers (ADR-0022 P2): held to the one check as it lands,
   * then adopted, saved and broadcast in the tick that check ran in, so two
   * calls never commit against the same plan. Each call is a batch of its
   * own, applied whole or not at all, against the plan as it stands; the
   * reply that ends the turn lands beside it and never over it. The first
   * change lands the turn's inputs with it, so a turn that fails or stops
   * after it keeps both. Refused, changing nothing, when the turn ended or
   * moved on while the change waited on its check.
   */
  async commitFromTool(change: PlannerSubmission, turnId: string | undefined): Promise<ToolCommit> {
    const ended: ToolCommit = { ok: false, errors: [{ field: 'tasks', message: PLANNER_TURN_ENDED }] };
    const turn = this.toolTurn(turnId);
    if (!turn) return ended;
    const refused = this.changeRefusal(turn, change.kind);
    if (refused) return { ok: false, errors: [{ field: 'tasks', message: refused }] };
    let landedIn: UserTurn | undefined;
    let refusedAt: string | undefined;
    let before: readonly Task[] = [];
    const checked = await this.host.planChanges.check(change.kind === 'plan' ? { kind: 'plan', tasks: change.tasks } : { kind: 'ops', ops: change.ops }, 'land', (passed) => {
      // The skill check waits on git, which a stop, rewind or session switch may outlast.
      if (this.toolTurn(turnId) !== turn) return;
      refusedAt = this.changeRefusal(turn, change.kind);
      if (refusedAt) return;
      landedIn = turn;
      before = this.host.tasks();
      turn.committed = true;
      for (const [name, id] of passed.handles) turn.handles.set(name, id);
      this.landChange(turn, change.kind, passed);
    });
    if (!landedIn && this.toolTurn(turnId) !== turn) return ended;
    if (refusedAt) return { ok: false, errors: [{ field: 'tasks', message: refusedAt }] };
    if (!checked.ok) return { ok: false, errors: checked.errors, runners: checked.runners };
    return { ok: true, passed: checked, before };
  }

  /**
   * Change the decision record (ADR-0067) from a planner tool call in the open
   * turn `turnId`: saved and shown now, whole or not at all, where the turn's
   * inputs will land, so a rewind to before them drops it with them. Unlike a
   * plan change it lands nothing of the turn: an entry is a note about the
   * conversation, kept if the turn fails, and a constraint may quote the
   * message the turn is answering.
   */
  recordFromTool(change: RecordChange, turnId: string | undefined): RecordAnswer {
    if (this.cleanup) return this.cleanup.change(change);
    return this.toolTurn(turnId) ? this.changeRecord(change) : { ok: false, errors: [PLANNER_TURN_ENDED] };
  }

  /** Whether a harness planner's cleanup of the record is its running turn, which may call `record` alone. */
  get cleaningRecord(): boolean {
    return this.cleanup !== null;
  }

  private changeRecord(change: RecordChange, cleanup?: { detached: boolean }): RecordAnswer {
    const held = this.openTurn?.writes.entries ?? [];
    const before = this.requirePlan().decisionRecord ?? [];
    const result = changeRecord(before, change, {
      at: Math.min(this.transcript.length, ...held.map(({ at }) => at)),
      timestamp: new Date().toISOString(),
      userWords: this.userWords(),
      ...(this.host.subplanner?.() ? { below: true } : {}),
      redact: (text) => this.redactSummary(text),
      cleanup: cleanup !== undefined,
    });
    if (!result.ok) return result;
    const outgrown = !cleanup && !this.requirePlan().decisionRecordOverBudget && overBudget(result.record);
    this.host.mutate(() => {
      const plan = this.requirePlan();
      plan.decisionRecord = result.record;
      if (outgrown) plan.decisionRecordOverBudget = true;
      return true;
    }, () => this.host.broadcastPlan());
    if (cleanup?.detached) this.blocks.recordedUnseen(before);
    else this.blocks.recorded();
    const binds = this.host.recordChanged?.() ?? [];
    return { ok: true, added: result.added, retired: result.retired, ...(outgrown ? { overBudget: true } : {}), ...(binds.length > 0 ? { binds } : {}) };
  }

  /**
   * The record as it binds the plans below (ADR-0057 R12). A child's saved
   * before its goal stopped counting as the user's words may hold a constraint
   * of its parent's: that one binds nobody as the user's.
   */
  bindingRecord(): readonly DecisionRecordEntry[] {
    const record = this.host.plan()?.decisionRecord ?? [];
    if (!this.host.subplanner?.() || !record.some(({ kind }) => kind === 'constraint')) return record;
    const heard = this.userWords().flatMap(({ text }) => [text, this.redactSummary(text)]);
    // An entry saved by an older Ordewell may be a piece of a sentence; one with an ellipsis is only ever found whole.
    const holds = (words: string, kept: string) => squeeze(words).includes(squeeze(kept)) || holdsWhole(words, kept);
    return record.filter(({ kind, text }) => kind !== 'constraint' || heard.some((words) => holds(words, text)));
  }

  /** See {@link ConversationCompactionHost.restate}. */
  private restate(lost: LostContext): ContextRestatement | null {
    const turn = this.openTurn;
    if (!turn || turn.signal.aborted || this.host.plan() !== turn.plan) return null;
    const blocks = this.blocks.restate(lost);
    if (!blocks) return null;
    const briefing = this.briefing.restate(lost);
    const sent = () => {
      blocks.sent();
      briefing.sent();
      if (lost === 'all' || lost.landed) this.overlapHeldAt = null;
    };
    const said = [...blocks.blocks, ...briefing.blocks];
    if (said.length === 0) {
      sent();
      return null;
    }
    return { text: [RESTATED, ...said].join('\n\n'), binding: blocks.binding || briefing.binding, sent };
  }

  private loadedSkills(): LoadedSkills {
    const turn = this.openTurn;
    const held = turn?.writes.entries.map(({ entry }) => entry) ?? [];
    return {
      loaded: [...new Set([...skillsNamed([...this.transcript, ...held].filter((entry) => this.loadsAgain(entry))), ...turn?.called ?? []])],
      replayed: skillsNamed(modelContext(this.transcript)).filter((name) => !this.replayCut.has(name)),
      message: turn?.message.skills.flatMap(({ name, attaches }) => (attaches ? [] : [name])) ?? [],
      called: turn?.called ?? [],
    };
  }

  /**
   * Whether a loaded text is worth naming once it is gone. Ordewell's own rules
   * are not where load_skill would refuse them, since no user can send them: a
   * planner without tools reads them in its instructions, and one that may no
   * longer delegate needs none.
   */
  private loadsAgain({ skill }: ConversationMessage): boolean {
    if (skill?.source !== 'ordewell') return true;
    return (this.host.aiService().plannerToolsAttached?.() ?? false) && (this.host.rules?.() ?? []).includes(skill.name);
  }

  /** Every message of the user's, oldest first, those the open turn holds included. */
  private userWords(): UserWords[] {
    const open = this.openTurn;
    let at = 0;
    // Placed as they will land, so a message has one place before and after its turn does.
    return landing(this.transcript, open?.writes.entries ?? [])
      .map((entry, index, transcript) => {
        // A turn's wake-ups land ahead of its message, and its record entries carry the first one's place.
        if (transcript[index - 1]?.kind !== 'wake_up') at = index;
        return { at, entry, spoken: transcript.slice(at, index).some(({ content }) => content === PERSON_SPOKE) };
      })
      // Below the root a message is the plan above's, whose words are no user's, unless a person watching sent it.
      .filter(({ entry, spoken }) => isUserMessage(entry) && (spoken || !this.host.subplanner?.())).map(({ at, entry }) => ({
        at, text: entry.content, timestamp: entry.timestamp,
        // Read by its text: a planner tool's change lands the open turn's message before the turn is over.
        ...(open?.message.messages && open.message.text === entry.content ? { messages: open.message.messages } : {}),
      }));
  }

  /**
   * A cleanup of the record for a checkpoint to open with (ADR-0067), good
   * while `current` holds and until it is closed; null when nothing in the
   * record stands. `detached`: its turn holds none of the conversation, so it
   * is shown the user's words.
   */
  private openCleanup(current: () => boolean, detached: boolean): OpenCleanup | null {
    const request = cleanupRequest(this.host.plan()?.decisionRecord ?? [], this.planRows()?.rows.map(({ line }) => line) ?? null, detached ? this.userWords().map(({ text }) => text) : undefined);
    if (request === null) return null;
    let open = true;
    const change = (asked: RecordChange): RecordAnswer => (open && current() ? this.changeRecord(asked, { detached }) : { ok: false, errors: [PLANNER_TURN_ENDED] });
    return {
      request,
      change,
      record: (args) => PLANNER_RECORD.call({ record: (asked) => Promise.resolve(recordReply(change(asked))) }, args, { signal: new AbortController().signal }),
      close: () => { open = false; },
    };
  }

  /**
   * `/compact`'s cleanup of the record, before its summary: an API planner's in
   * calls of its own, a harness planner's in one hidden turn of its agent. Its
   * failure is nobody's: the checkpoint is written of the record as it stands.
   */
  private async cleanRecord(cleanup: OpenCleanup, planner: PlannerTurn): Promise<void> {
    const ai = this.host.aiService();
    const onProgress = this.hiddenProgress();
    if (ai.cleanRecord) {
      await runCleanup(cleanup, (signal) => ai.cleanRecord!(cleanup, onProgress, signal), planner.signal);
      return;
    }
    this.cleanup = cleanup;
    try {
      const outcome = await runCleanup(cleanup, async (signal) => {
        const turn = await this.hiddenTurn(cleanup.request, onProgress, signal);
        if (turn.kind === 'message' && turn.failed) throw new Error(turn.text);
      }, planner.signal);
      // A turn cut off may still be unwinding in the agent: the summary starts one of its own.
      if (outcome === 'cut') this.dropContext();
    } finally {
      // An abandoned one unwinds late, maybe into its successor's.
      if (this.cleanup === cleanup) this.cleanup = null;
    }
  }

  /** An automatic compaction's, made during the open turn and good for it alone. */
  private autoCleanup(): RecordCleanup | null {
    const turnId = this.currentTurnId;
    return this.toolTurn(turnId) ? this.openCleanup(() => this.toolTurn(turnId) !== undefined, true) : null;
  }

  /** The record as a checkpoint restates it and a summary is written beside: null when nothing in it stands. */
  private recordText(): string | null {
    return recordBlock(this.host.plan()?.decisionRecord ?? []);
  }

  /** The turn a tool call made in `turnId` may still change the plan in: open, not stopped, and on the plan it answers. */
  private toolTurn(turnId: string | undefined): UserTurn | undefined {
    const turn = this.openTurn;
    if (!turn || turnId === undefined || turn.stream.turnId !== turnId) return undefined;
    if (turn.signal.aborted || turn.planner.abandoned || this.host.plan() !== turn.plan) return undefined;
    return turn;
  }

  /**
   * Why the turn may not make this change now: its node has reported, its
   * wake-up level forbids it, or it is a whole plan while tasks run. The one
   * rule for a tool call and a reply's envelope alike, asked as the change is
   * made and again in the tick it would land in.
   */
  private changeRefusal(turn: UserTurn, kind: PlannerSubmission['kind']): string | undefined {
    const node = this.host.changeRefusal?.();
    if (node) return node;
    const level = turn.wakeUp?.refused(kind === 'plan' ? 'plan' : 'edit');
    if (level) return level;
    return kind === 'plan' && this.host.isExecuting() ? WHOLE_PLAN_WHILE_RUNNING : undefined;
  }

  /**
   * The wake-up level's part of {@link changeRefusal} for a tool call in the
   * open turn `turnId`, asked before its change is checked: a turn that may
   * make no such change has nothing in it to fix (ADR-0029). The rest of the
   * rule waits for the commit, so a plan's own faults, a missing grant among
   * them, are still what a running or reported node is told first.
   */
  toolWakeUpRefusal(turnId: string | undefined, kind: PlannerSubmission['kind']): string | undefined {
    return this.toolTurn(turnId)?.wakeUp?.refused(kind === 'plan' ? 'plan' : 'edit');
  }

  /** The task an edit committed in the open turn named by this handle; undefined when none did. */
  turnHandle(name: string): string | undefined {
    return this.openTurn?.handles.get(name);
  }

  /** Whether a tool's answer has this fixed wording to say: the live context does not hold it yet (ADR-0012 T10). */
  firstInAnswer(text: string): boolean {
    return this.blocks.firstInAnswer(text);
  }

  /** The handles the open turn's committed edits gave, for its next edit to name their tasks by. */
  turnHandles(): ReadonlyMap<string, string> {
    return this.openTurn?.handles ?? new Map();
  }

  /**
   * A read the planner makes through a tool. It spends the same per-turn budget
   * as an envelope read, so a planner cannot read more by switching channels:
   * past the soft limit, or on a repeated question, the answer still comes but
   * is told to land the turn; at the hard limit it is refused. `signature`
   * names the question, for the repeat check.
   */
  async read<T>(signature: string, answer: () => Promise<T>): Promise<ToolRead<T>> {
    const reads = this.openTurn?.reads;
    if (!reads) return { status: 'answered', value: await answer(), landNow: false };
    const spent = spendRead(reads, signature);
    if (spent === 'refused') return { status: 'refused' };
    return { status: 'answered', value: await answer(), landNow: spent === 'land' };
  }

  /** Whether the model still holds this conversation in memory. */
  get isActive(): boolean {
    return this.host.aiService().hasActiveConversation();
  }

  /** Call inside the host's mutation ritual. */
  append(role: ConversationMessage['role'], content: string, opts: { timestamp?: string; kind?: ConversationMessage['kind']; runs?: ReplyRun[]; actor?: ConversationMessage['actor']; signIn?: RunnerSignIn } = {}): void {
    this.appendEntries([{
      role, content, timestamp: opts.timestamp ?? new Date().toISOString(),
      ...(opts.kind ? { kind: opts.kind } : {}), ...(opts.actor ? { actor: opts.actor } : {}), ...(opts.runs ? { runs: opts.runs } : {}),
      ...(opts.signIn ? { signIn: opts.signIn } : {}),
    }]);
  }

  private appendEntries(entries: ConversationMessage[]): void {
    const plan = this.host.plan();
    if (plan) plan.conversationHistory = [...(plan.conversationHistory ?? []), ...entries];
  }

  /**
   * The plan scope this conversation served is gone: drop the live model
   * context, and what the planner was told outside the transcript in it (see
   * {@link PlannerBriefing}). Idempotent; the harness backend holds an OS
   * process here, so callers never gate it on {@link isActive}.
   */
  reset(): void {
    this.dropContext();
    this.cutsTold.clear();
    this.blocks.restart();
    this.briefing.clear();
  }

  /** A run update for the planner's next turn, whoever opens it (ADR-0029). */
  tellRunUpdate(text: string): void {
    this.briefing.runUpdate(text);
  }

  /** What a run took in from the user's branch, for the planner's next turn, whoever opens it: one line however often it did (ADR-0013). */
  tellTookIn(took: readonly TookIn[]): void {
    this.briefing.tookIn(took);
  }

  /** What a replay sends of `history`: a harness planner takes it in one message, which must be one its agent can read; an API planner's chat budgets its own. */
  private boundedFor(history: ConversationMessage[]): ConversationMessage[] {
    return this.host.aiService().condenseContext ? history : boundedReplay(history);
  }

  /** Drop the live model context alone: the next turn replays from the transcript. */
  private dropContext(): void {
    this.host.aiService().reset();
    this.overlapHeldAt = null;
    this.blocks.forget();
    this.replayCut = new Set();
    this.requestedAt = null;
    const waited = this.delegationPending;
    this.toldDelegation = null;
    if (waited) this.host.delegationTold?.();
  }

  private delegationSetting(): string {
    return this.host.delegationSetting?.() ?? '';
  }

  /** Whether the live context opened on another Subplanners setting than the one that stands: the user's next message opens it again. */
  get delegationPending(): boolean {
    return this.toldDelegation !== null && this.toldDelegation !== this.delegationSetting();
  }

  /**
   * The user messages a rewind may land before. The opening message is the
   * goal: cutting it leaves a conversation about nothing, which is a new
   * session, not a rewind. A compaction keeps what it condensed, so a rewind
   * reaches past it; only a legacy summary, first in the transcript, plays
   * the goal's part, since what it replaced is gone.
   */
  rewindTargets(): RewindTarget[] {
    // An opening that hit the planner's usage limit left its failure ahead of the goal.
    const opener = this.transcript.findIndex((m) => m.kind !== 'error');
    return this.transcript.flatMap((m, index) => {
      if (!isUserMessage(m) || index === opener) return [];
      const line = m.content.split('\n')[0];
      const preview = line.length > REWIND_PREVIEW_WIDTH ? `${line.slice(0, REWIND_PREVIEW_WIDTH - 1)}…` : line;
      return [{ index, preview, content: m.content, timestamp: m.timestamp }];
    });
  }

  /**
   * Condense the planner's context: a summary stands in for all but the last
   * two exchanges from now on, the transcript keeping every message, and the
   * live context is dropped so the next message replays the shorter
   * projection ({@link modelContext}).
   *
   * The summary is of the live context when it still matches, replayed from
   * the transcript when not. An API planner writes it in calls that offer no
   * tools, as its automatic compaction does; a harness planner in one hidden
   * turn of its agent, whatever else that turn emits — ops included — being
   * discarded: it condenses the conversation, never the plan. Nothing is
   * written until the summary is in hand, so a failed or stopped turn leaves
   * the transcript exactly as it was.
   */
  async compact(signal?: AbortSignal): Promise<ConversationCompaction> {
    this.assertIdle('condense the conversation');
    const plan = this.host.plan();
    if (!plan) throw new ConversationEditError('No planning conversation to condense');
    const cut = compactionCut(this.transcript);
    if (cut === null) {
      const again = this.host.aiService().measureContextAgain?.() ? ' How much the planner\'s server reads is measured again.' : '';
      throw new ConversationEditError(`The conversation is too short to condense: it takes more than two exchanges since the last summary before a new one saves anything.${again}`);
    }
    // A planner turn, so a message sent while it runs is refused: the reply
    // would share the summary turn's live context, which the compaction resets
    // as it lands, and its message would be condensed away or left dangling.
    const { turn, release } = this.claim({ refuseAs: 'condense the conversation' }, signal);
    // Surfaces see it run and end under the id its checkpoint will carry (ADR-0017).
    const compaction = { id: uuidv4(), origin: 'ordewell', trigger: 'manual' } as const;
    this.host.onProgress({ type: 'compaction', compaction: { phase: 'started', ...compaction, at: new Date().toISOString() } });
    let outcome: PlannerCompactionOutcome = 'failed';
    try {
      const cleanup = this.openCleanup(() => this.host.plan() === plan && !turn.signal.aborted && !turn.abandoned, this.host.aiService().cleanRecord !== undefined);
      if (cleanup) await this.cleanRecord(cleanup, turn);
      const summary = this.redactSummary(await this.summarize(turn.signal));
      if (this.host.plan() !== plan || compactionCut(this.transcript) !== cut) throw new ConversationEditError('The conversation changed while it was being condensed: nothing was condensed.');
      this.commitCheckpoint(condensedNotice(summary, 'manual', this.recordText()), cut, 'manual', compaction.id);
      this.host.aiService().measureContextAgain?.();
      outcome = 'condensed';
      return { summary, keptMessages: modelContext(this.transcript).length - 1 };
    } catch (err) {
      const surfaced = interrupted(turn, err);
      if (surfaced instanceof PlannerTurnStoppedError || surfaced instanceof PlannerTurnDiscardedError) outcome = 'stopped';
      throw surfaced;
    } finally {
      // Success and failure alike: the live context either holds the
      // conversation this replaced or a summary exchange nobody kept. An
      // abandoned compaction's context was dropped by whatever abandoned it,
      // and a reset now would cut off the turn that has the backend since.
      if (!turn.abandoned) this.dropContext();
      this.host.onProgress({ type: 'compaction', compaction: { phase: 'ended', ...compaction, outcome, at: new Date().toISOString() } });
      release();
    }
  }

  /**
   * Append a summary checkpoint whose context resumes verbatim at `keptFrom`,
   * in a save of its own — so a turn that holds inputs and later fails, stops
   * or is abandoned leaves it valid. Its cut is never before the newest
   * checkpoint's, nor past an input the open turn holds: that lands at its
   * held position, at or after the cut, and is replayed (ADR-0002).
   */
  private commitCheckpoint(content: string, keptFrom: number, trigger: ContextCheckpoint['trigger'], id: string): void {
    const held = this.openTurn?.writes.entries.map(({ at }) => at) ?? [];
    if (keptFrom < contextFloor(this.transcript) || keptFrom > Math.min(this.transcript.length, ...held)) {
      throw new Error(`A compaction cannot cut the conversation at ${keptFrom}: that is behind its last summary or past an input not yet answered.`);
    }
    const timestamp = new Date().toISOString();
    // What of the record its notice restated, which the next context is not told again (ADR-0067).
    const { entries: record, retired } = heldOf(this.host.plan()?.decisionRecord ?? []);
    const checkpoint: ContextCheckpoint = { id, keptFrom, trigger, ...(record > 0 ? { record } : {}), ...(retired > 0 ? { retired } : {}) };
    const entry: ConversationMessage = { role: 'assistant', content: this.redactSummary(content), timestamp, kind: 'compaction', checkpoint };
    this.host.mutate(() => {
      this.appendEntries([entry]);
      // What the native session holds is what this condensed away.
      delete this.requirePlan().plannerSession;
      delete this.requirePlan().decisionRecordOverBudget;
      return true;
    }, () => this.host.broadcastPlan());
  }

  /** A summary as it may be kept: replayed into every later context, so no secret's value (ADR-0061 P1). */
  private redactSummary(text: string): string {
    return redactSummaryText(text, this.options.heldSecrets?.() ?? []);
  }

  /**
   * A checkpoint an API planner's chat wrote of the history that landed before
   * the open turn, committed only while that turn is still the one open and
   * still answering this plan: a summary that comes back after the turn was
   * stopped, abandoned or superseded writes nothing.
   */
  private commitAutoCheckpoint(content: string, keptFrom: number, id: string): void {
    const turn = this.openTurn;
    if (!turn || turn.signal.aborted || turn.planner.abandoned || this.host.plan() !== turn.plan) {
      throw new PlannerTurnDiscardedError();
    }
    this.commitCheckpoint(content, keptFrom, 'auto', id);
  }

  /**
   * What landed before the open turn, from the last checkpoint's cut up to
   * where the turn's inputs will land, split at each user message — where a
   * checkpoint may cut — into what replaying it from there sends, as
   * {@link resume} replays the model context.
   */
  private landedHistory(): LandedHistory | null {
    const turn = this.openTurn;
    if (!turn || turn.signal.aborted) return null;
    const transcript = this.transcript;
    const heldFrom = Math.min(transcript.length, ...turn.writes.entries.map(({ at }) => at));
    const groups: { from: number; entries: ConversationMessage[] }[] = [];
    for (let i = contextFloor(transcript); i < heldFrom; i++) {
      const entry = transcript[i];
      if (isUserMessage(entry)) groups.push({ from: i, entries: [] });
      if (entry.kind !== 'compaction') groups.at(-1)?.entries.push(entry);
    }
    const images = filesSentWith(groups.flatMap(({ entries }) => entries));
    const words = earlierWords(transcript, contextFloor(transcript));
    return {
      heldFrom,
      exchanges: groups.map(({ from, entries }) => ({ from, messages: plannerTranscript(imagesAsText(entries)).map(({ role, content }) => ({ role, content })) })),
      ...(images.length > 0 ? { images } : {}),
      ...(words.length > 0 ? { words } : {}),
    };
  }

  private async summarize(signal: AbortSignal): Promise<string> {
    const ai = this.host.aiService();
    const planLines = this.planRows()?.rows.map(({ line }) => line) ?? null;
    const record = this.recordText();
    const onProgress = this.hiddenProgress();
    // A live context holds only the words a file was sent with, and a replay not its id, so the summary is told of each beside it.
    const live = this.canContinueLive();
    const images = filesSentWith(modelContext(this.transcript));
    // An agent that compacted its own context may hold none of them either.
    const words = earlierWords(this.transcript, this.host.aiService().compactions?.() && !ai.condenseContext ? this.transcript.length : contextFloor(this.transcript));
    // An API planner writes it in calls that offer no tools, as it does an
    // automatic one; a harness planner's agent has only its own turn to give.
    if (ai.condenseContext) {
      const replay = live ? undefined : plannerTranscript(imagesAsText(modelContext(this.transcript)));
      try {
        return await ai.condenseContext({ replay, planLines, record, ...(images.length > 0 ? { images } : {}), ...(words.length > 0 ? { words } : {}), onProgress, signal });
      } catch (err) {
        if (err instanceof ContextSummaryError) throw new ConversationEditError(`${err.message} The conversation is unchanged.`);
        throw err;
      }
    }
    const request = summaryRequest(planLines, record, images, words);
    const turn = await this.hiddenTurn(request, onProgress, signal);
    // Not a ConversationEditError: the caller's catch turns an aborted turn into
    // the stop or discard it was, which a surface answers differently from a refusal.
    if (signal.aborted) throw new Error('Condensing was stopped: the conversation is unchanged.');
    const summary = extractSummary(turn.text);
    if (!summary) throw new ConversationEditError('The planner returned no summary, so the conversation is unchanged. Try again.');
    return summary;
  }

  /** One turn of a harness planner's agent that no chat shows, in the live context or in one replayed from the transcript. */
  private async hiddenTurn(request: string, onProgress: (progress: ResearchProgress) => void, signal: AbortSignal): Promise<ConversationTurn> {
    if (this.canContinueLive()) return this.host.aiService().continueConversation(request, onProgress, signal);
    return this.resume(await this.reopen(), request, imagesAsText(modelContext(this.transcript)), signal, onProgress);
  }

  /**
   * What a compaction's own turns report. Only liveness and spend get through:
   * streamed prose or research steps from them would land in the chat as if
   * the planner had said them. Their calls are counted like any turn's, but
   * the context they measure is dropped as the compaction ends, condensed or
   * not, so they move no meter.
   */
  private hiddenProgress(): (progress: ResearchProgress) => void {
    return (p) => {
      if (p.type === 'liveness') this.host.onProgress(p);
      else if (p.type === 'usage' && p.record) this.host.onProgress({ ...p, record: { ...p.record, aggregate: true } });
    };
  }

  /**
   * A copy of the dialogue record for a forked session to carry. Refused
   * mid-turn: the copy would hold the user's message without the reply to it.
   * The live context is not part of it — the fork replays from this record on
   * its first turn, like any adopted session.
   */
  clone(): ForkedDialogue {
    this.assertIdle('fork the conversation');
    const plan = this.host.plan();
    return structuredClone({
      conversationHistory: plan?.conversationHistory ?? [],
      researchLog: plan?.researchLog ?? [],
      decisionRecord: plan?.decisionRecord ?? [],
    });
  }

  /**
   * A copy of the dialogue as it stood just before the user message at
   * `index` (a position from {@link rewindTargets}) — what a rewind forks
   * from — plus that message's full text, for a surface to offer back. This
   * conversation is not touched. The research trace is cut at the same point
   * by time: its entries carry no link to the message that caused them.
   */
  cloneBefore(index: number): RewoundDialogue {
    this.assertIdle('rewind the conversation');
    if (!this.rewindTargets().some((t) => t.index === index)) {
      if (index > 0) throw new ConversationEditError(`No user message at position ${index} to rewind to.`);
      throw new ConversationEditError(this.transcript[0]?.kind === 'compaction'
        ? 'The conversation was condensed there: a rewind cannot reach back past the summary.'
        : 'The first message is the goal: start a new session to change it.');
    }
    const { content: rewoundMessage, timestamp: cutoff, attachments } = this.transcript[index];
    return {
      dialogue: structuredClone({
        conversationHistory: this.transcript.slice(0, index),
        researchLog: (this.host.plan()?.researchLog ?? []).filter((e) => e.timestamp < cutoff),
        decisionRecord: recordBefore(this.host.plan()?.decisionRecord ?? [], index),
      }),
      rewoundMessage,
      ...(attachments && attachments.length > 0 ? { rewoundAttachments: structuredClone(attachments) } : {}),
    };
  }

  /**
   * What the skill check of a landed plan or edit warned about, kept in the
   * transcript so every surface shows it, on reload too, and not only the
   * planner that may have read it in a tool result. Call inside the host's
   * mutation ritual, so the broadcast plan carries it.
   */
  recordSkillWarnings(warnings: readonly string[], timestamp?: string): void {
    if (warnings.length === 0) return;
    this.append('assistant', ['Skill check:', ...warnings.map((w) => `- ${w}`)].join('\n'), { kind: 'system', timestamp });
  }

  /**
   * A person's own git action on a live run's landing branch (ADR-0062 G6):
   * not the plan's, so not an execution record, but part of the run's story.
   * Call inside the host's mutation ritual.
   */
  recordUserAction(text: string, timestamp: string): void {
    this.append('assistant', text, { kind: 'system', timestamp });
  }

  /**
   * A user's act with no other record, a plan edit or an answer to the planner,
   * kept with the machine it came from (ADR-0084 M9). Call inside the host's
   * mutation ritual.
   */
  recordMachineAction(text: string, from: MachineLabel, timestamp: string): void {
    this.appendEntries([{ role: 'assistant', content: text, timestamp, kind: 'machine_action', from }]);
  }

  /**
   * A call at the command seam (ADR-0029), kept where it happened in the
   * dialogue: a reload shows it, and a planner replayed from the transcript
   * knows what was started or stopped, and by whom. Call inside the host's
   * mutation ritual.
   */
  recordExecution(record: ExecutionRecord, text: string): void {
    this.appendEntries([{ role: 'assistant', content: text, timestamp: record.at, kind: 'execution', execution: record }]);
    if (record.command === 'merge_all' && record.outcome === 'done' && (record.actor === 'supervisor' || record.actor === 'planner-turn')) this.briefing.landedKnown();
  }

  /**
   * Open the conversation on the host's fresh plan: the goal is its first
   * message. `prepare` (discovery) runs inside the turn, so a stop reaches it.
   */
  async start(goal: SentMessage, prepare: () => Promise<ConversationOpening>, signal?: AbortSignal, onCommit?: () => void): Promise<LegacyPlanState> {
    return this.userTurn('supersede', goal, signal, async (userTurn) => {
      // The goal was saved as it was sent: the save that lands it in the transcript drops it from there.
      userTurn.onCommit = onCommit;
      // Read before the opening is: a change made while it is read leaves the planner behind, never the reverse.
      const delegation = this.delegationSetting();
      const opening = await prepare();
      this.assertCurrent(userTurn);
      this.toldDelegation = delegation;
      // Held like any turn's input: an opening that never lands — a usage
      // limit, then its goal waits to be sent again — leaves no goal behind.
      const now = new Date().toISOString();
      this.holdWrites(userTurn, this.userEntries(goal, now), [this.userPrompt(goal.text, now)]);
      this.briefing.opened(opening.autorun ?? false);
      this.blocks.restart();
      // What no prompt states, the surface and settings among it, rides the first message: told once the turn lands.
      userTurn.briefing = this.briefing.brief();
      userTurn.blocks = this.blocks.opening();
      const files = this.filesOf(goal.attachments);
      const turn = await this.host.aiService().startConversation({
        ...opening,
        // The system prompt's goal is the text as typed; skill bodies ride the
        // first message alone, so the planner holds each one once.
        goal: goal.text,
        initialMessage: plannerInput([...userTurn.briefing.blocks, plannerMessage(this.host.subplanner?.() ? PLAN_YOUR_GOAL : goal.text, goal.skills), plannerFilesNote(goal.attachments)]),
        ...(files.length > 0 ? { initialFiles: files } : {}),
        onProgress: userTurn.stream.sink(),
        signal: userTurn.signal,
        compaction: this.compaction,
      });
      const settleable = await this.drainTaskQueries(turn, userTurn);
      this.assertNotLimited(settleable, userTurn);
      return this.settle(settleable, userTurn);
    });
  }

  /**
   * An opening that ended without landing — it failed, or was stopped before
   * the planner answered — keeps its goal as the conversation's first
   * message, and the failure after it: the session was saved when the goal
   * was sent, and reads as sent and unanswered, not as empty. A later turn
   * replays the goal from here; the failure it never does. Call inside the
   * host's mutation ritual.
   */
  recordUnansweredOpening(goal: SentMessage, timestamp: string, failure?: string): void {
    this.appendEntries(this.userEntries(goal, timestamp));
    if (failure) this.recordFailure(failure);
  }

  /**
   * Every later user message, to a persisted outcome. A turn that throws lands
   * nothing: what it held is dropped with it, so session memory never drifts
   * from disk and the UI.
   */
  async reply(message: string | SentMessage, options: ReplyOptions = {}): Promise<LegacyPlanState> {
    const sent = typeof message === 'string' ? { text: message, skills: [] } : message;
    const wakeUps = options.wakeUps ?? [];
    // Refused while any turn is live: two would interleave their transcript
    // appends, and each would settle on the other's open turn.
    return this.userTurn({ refuseAs: 'send a message' }, sent, options.signal, (userTurn) => {
      userTurn.onCommit = options.onCommit;
      userTurn.asides = options.asides;
      return this.replyTurn(sent, wakeUps, userTurn);
    }, { wakeUps, wakeUp: options.wakeUp, forced: options.forced, queued: options.queued, recovery: options.recovery });
  }

  private async replyTurn(message: SentMessage, wakeUps: readonly string[], userTurn: UserTurn): Promise<SettledTurn> {
    const { signal } = userTurn;
    const plan = this.requirePlan();
    const now = new Date().toISOString();
    const fromUser = wakeUps.length === 0 || message.text !== '' || message.skills.length > 0;
    // The goal of an opening that went unanswered, sent again (the desktop's
    // Try Again): it is answered where it stands, not written and told twice.
    const again = fromUser && wakeUps.length === 0 && repeatsUnansweredOpening(plan.conversationHistory ?? [], message);
    const priorHistory = again ? [] : modelContext(plan.conversationHistory ?? []);
    // Held, not written: a save mid-turn must never land these in the
    // transcript while their pending turns still hold them (ADR-0029).
    // Deferring the write — rather than tagging the entries and skipping them
    // on replay — is what keeps the transcript and `pendingTurns` from ever
    // holding the same input after a save; the two leave together in the save
    // that lands the outcome.
    const entries: ConversationMessage[] = wakeUps.map((content): ConversationMessage => ({ role: 'user', content, timestamp: now, kind: 'wake_up' }));
    if (fromUser && !again) entries.push(...this.userEntries(message, now, userTurn.forced));
    // A retry of a pause whose turn committed a change answers inputs that change landed already.
    if (!userTurn.recovery?.pause.landed) this.holdWrites(userTurn, entries, fromUser ? [this.userPrompt(message.text, now)] : []);

    const turn = userTurn.recovery?.live
      // The held input already carries what the paused turn was told: nothing is sent anew.
      ? await this.host.aiService().retryHeldInput!(userTurn.stream.sink(), signal)
      : await this.sendTurn(message, wakeUps, userTurn, priorHistory, fromUser);

    const settleable = await this.drainTaskQueries(turn, userTurn);
    this.assertNotLimited(settleable, userTurn);
    if (userTurn.wakeUp) this.assertWakeUpAnswered(settleable, userTurn);
    this.assertCurrent(userTurn);
    return this.settle(settleable, userTurn);
  }

  /** The turn's message to the planner, sent on the live context or a replay of the transcript. */
  private async sendTurn(message: SentMessage, wakeUps: readonly string[], userTurn: UserTurn, priorHistory: ConversationMessage[], fromUser: boolean): Promise<ConversationTurn> {
    const { signal } = userTurn;
    // Decided before the briefing is built: a replay's opening states autorun
    // and the runners itself, so the briefing says neither again. A paused
    // turn taken up again from the transcript starts on a replay, whatever
    // live context is left: its held input is not this turn's to send.
    // The user's message alone opens it again for a change of the Subplanners
    // setting: a wake-up goes on as the planner was told (ADR-0055 D21).
    const live = this.canContinueLive() && !(fromUser && this.delegationPending);
    const reopened = live && !userTurn.recovery ? null : await this.reopen(userTurn);
    const saved = userTurn.recovery ? undefined : this.requirePlan().plannerSession;
    const native = saved && saved.heard <= priorHistory.length ? saved : undefined;
    // Before the briefing: what the replay says of the supervisor's advice,
    // this turn's digests need not. A native session taken up again is sent no
    // replay, and may have compacted the advice away before this process: it
    // holds none, so all it is sent says the advice whole.
    const bounded = reopened && !native ? this.boundedFor(priorHistory) : priorHistory;
    const whole = new Set(skillsNamed(bounded));
    this.replayCut = new Set(skillsNamed(priorHistory).filter((name) => !whole.has(name)));
    const replay = reopened && !native ? this.briefing.replayed(bounded) : priorHistory;
    const looking = this.overlapFor();
    const landed = this.host.lookAtLanded?.();
    if (looking || landed) {
      [userTurn.overlap] = await Promise.all([looking, landed]);
      this.assertCurrent(userTurn);
    }
    const overlap = userTurn.overlap?.text;
    const asides = userTurn.asides ?? [];
    // Never saved, as the brief is not: a replay is told it again from the record it is read from.
    const account = userTurn.wakeUp && !fromUser ? lastWakeAccount(this.requirePlan().conversationHistory ?? []) : undefined;
    const updates = boundedWakeUps(wakeUps.filter((wakeUp) => !asides.includes(wakeUp)), (account?.length ?? 0) + (overlap?.length ?? 0));
    this.host.updatesSent?.(updates);
    userTurn.briefing = this.briefing.brief(userTurn.wakeUp?.brief, updates, reopened ? native?.above : undefined);
    // The persisted transcript keeps the raw user message; the model gets the
    // catalog and the current plan (tasks, statuses, edit protocol — once
    // tasks exist) alongside it, whole where its live context holds no copy
    // and as what changed where it does (ADR-0012 T10).
    userTurn.blocks = this.blocks.next();
    const said = fromUser ? [plannerMessage(message.text, message.skills), plannerFilesNote(message.attachments)].filter(Boolean).join('\n\n') : '';
    // The files go with the message itself, as its planner takes them (D31): a wake-up carries none.
    const files = fromUser ? this.filesOf(message.attachments) : [];
    const { blocks: context } = userTurn.blocks;
    const { blocks: briefed, takenUp, wakeUps: digests, wakeBrief } = userTurn.briefing;
    const worded = (briefing: readonly string[]) => plannerInput([[...context, ...briefing].join('\n\n'), ...asides, account, overlap, ...digests, wakeBrief, said]);
    const outgoing = worded(briefed);
    return reopened
      ? this.resume(reopened, outgoing, replay, signal, userTurn.stream.sink(), native && { session: native, message: takenUp ? worded(takenUp) : outgoing }, files)
      : this.host.aiService().continueConversation(outgoing, userTurn.stream.sink(), signal, ...(files.length > 0 ? [files] : []));
  }

  /** What the turn is told of another session's run: again whole where no transcript or context holds what was told before. */
  private overlapFor(): Promise<OverlapLine | undefined> | undefined {
    const compactions = this.contextLosses();
    return this.host.overlapLine?.(this.overlapHeldAt !== compactions)?.then((line) => line && {
      text: line.text,
      told: () => {
        line.told();
        this.overlapHeldAt = compactions;
      },
    });
  }

  /** How often an agent compacted the context it holds. Ordewell's own chat counts a pruned tool result too, which loses no message: there {@link restate} says when one is lost. */
  private contextLosses(): number {
    const ai = this.host.aiService();
    return ai.condenseContext ? 0 : ai.compactions?.() ?? 0;
  }

  /** A message's files where the session keeps them, for the planner to be handed in place. */
  private filesOf(attachments: readonly Attachment[] | undefined): TurnFile[] {
    const place = attachments?.length ? this.host.attachmentPlace?.() : undefined;
    return place && attachments ? turnFiles(place, attachments) : [];
  }

  /**
   * Every file the user sent that a task may be handed: those the
   * conversation's messages were sent with, the open turn's among them before
   * it lands, and those the plan's tasks already hold. Only those still on
   * disk: a task still names a file Remove attachments or a trim took.
   */
  filesSent(): Attachment[] {
    const held = this.openTurn?.writes.entries.map(({ entry }) => entry) ?? [];
    const sent = [...this.transcript, ...held].flatMap((m) => m.attachments ?? []);
    const handed = flattenTasksWithParents(this.host.tasks()).flatMap(({ task }) => task.attachments ?? []);
    const place = this.host.attachmentPlace?.();
    const files = [...new Map([...handed, ...sent].map((a) => [a.id, a])).values()];
    return place ? files.filter((a) => attachmentOnDisk(place, a)) : files;
  }

  /**
   * How a paused turn can be retried now: on the live context, which still
   * holds the input it could not send and every call the turn made; or, for a
   * turn whose calls changed nothing, from the transcript, its reads made
   * again. A turn whose calls changed something is never started again from
   * the transcript, whatever the planner would be told (ADR-0002): the reason
   * why, and the way on, for the user.
   */
  retryPlan(pause: PlannerContextPause): { live: boolean } | { refused: string } {
    this.assertIdle('retry compaction');
    return this.retryWay(pause);
  }

  private retryWay(pause: PlannerContextPause): { live: boolean } | { refused: string } {
    const ai = this.host.aiService();
    if (this.canContinueLive() && (ai.heldInputRetryable?.() ?? false) && ai.retryHeldInput) return { live: true };
    if ((pause.done?.length ?? 0) > 0 || pause.doneTruncated) return { refused: unsafeReplay(pause, ai.hasActiveConversation()) };
    return { live: false };
  }

  /**
   * A turn whose call could not fit its model's window pauses the planner
   * (ADR-0002): nothing it held lands, its failure is kept in its place, and
   * the pause is armed on its inputs in the same save. The calls it lists are
   * every one since the turn began: a retry on the live context carries the
   * chat's whole record of them, and one from the transcript is only ever
   * made for a turn that changed nothing.
   */
  private pauseOnContext(err: PlannerContextExhaustedError, userTurn: UserTurn): PlannerContextPausedError {
    this.assertCurrent(userTurn);
    const listed = err.done;
    this.pausedSkills = userTurn.called ?? [];
    // What is too long by itself takes a larger window: a Retry on this model compacts what is beside it and pauses again.
    const action = err.tooLong !== undefined
      ? `The planner is paused: switch it to a model with a larger window, then Retry compaction, or stop it to drop the ${err.tooLong === 'message' ? 'message' : 'turn'}.`
      : 'The planner is paused: Retry compaction tries to condense its context and continue the turn, or stop it to drop the turn.';
    const pause = this.host.contextPaused({
      model: err.model,
      reason: `${err.message} ${action}`,
      ...(listed.length > 0 ? { done: listed.slice(0, PAUSE_DONE_LIMIT) } : {}),
      ...(listed.length > PAUSE_DONE_LIMIT ? { doneTruncated: true } : {}),
    }, userTurn.committed === true);
    this.host.mutate(() => {
      this.recordFailure(pause.reason);
      return true;
    }, () => this.host.broadcastPlan());
    return new PlannerContextPausedError(pause, { cause: err });
  }

  /**
   * A wake-up turn lands only a real answer. Stopped — by the user, or by its
   * timeout — it lands nothing, not the fragment a backend hands back; a
   * failure is thrown rather than shown, for the supervisor to retry
   * (ADR-0029).
   */
  private assertWakeUpAnswered(turn: SettleableTurn, userTurn: UserTurn): void {
    if (userTurn.signal.aborted) throw new PlannerTurnStoppedError();
    if (turn.kind === 'message' && turn.failed) throw new PlannerTurnFailedError(turn.text);
  }

  /**
   * A turn that ended on the planner's usage limit lands nothing: what it held
   * is dropped, its failure is kept in its place, and the limit's wait is armed
   * in the same save. Only a turn Ordewell started gets here, so a limit is
   * never acted on for a planner nobody asked anything of.
   */
  private assertNotLimited(turn: SettleableTurn, userTurn: UserTurn): void {
    if (turn.kind !== 'message' || !turn.failed || userTurn.signal.aborted) return;
    const said: TurnFailure = { message: turn.text, usageLimit: turn.usageLimit };
    if (classifyRunnerStop(said) !== 'usage-limit') return;
    this.assertCurrent(userTurn);
    const limit = this.host.usageLimit(said, userTurn.committed === true);
    this.host.mutate(() => {
      this.recordFailure(limit.text);
      return true;
    }, () => this.host.broadcastPlan());
    throw new PlannerUsageLimitError(limit);
  }

  /**
   * A failure kept in the transcript, drawn as one on reload too, and never
   * replayed to the planner. Stamped after the newest entry: surfaces take
   * only entries newer than the last they synced.
   */
  private recordFailure(text: string): void {
    const newest = this.transcript.reduce((latest, e) => Math.max(latest, Date.parse(e.timestamp) || 0), 0);
    this.append('assistant', text, { kind: 'error', timestamp: new Date(Math.max(Date.now(), newest + 1)).toISOString() });
  }

  private assertIdle(operation: string): void {
    if (this.isTurnInFlight) throw new ConversationBusyError(operation);
  }

  /** Refuse to land a turn that no longer belongs here: it was abandoned, or its plan is no longer the host's. */
  private assertCurrent(userTurn: UserTurn): void {
    if (userTurn.planner.abandoned || this.host.plan() !== userTurn.plan) throw new PlannerTurnDiscardedError();
  }

  /**
   * {@link assertCurrent} on the far side of an await that precedes a plan
   * mutation: the skill check waits on git, and a stop, rewind or session
   * switch in that window drops the edit instead of landing it on whatever
   * plan is current by then. A stop counts here because nothing has landed
   * yet — the user asked for the turn to end before it changed the plan.
   */
  private assertStillCurrent(userTurn: UserTurn): void {
    this.assertCurrent(userTurn);
    if (userTurn.signal.aborted) throw new PlannerTurnStoppedError();
  }

  /**
   * A live conversation is only safe to continue in-place when it also
   * matches the model/effort configured right now — a harness planner's
   * running process was spawned with the old one baked in and cannot pick up
   * a switch (ADR-0009). Otherwise the turn resumes from the transcript.
   */
  private canContinueLive(): boolean {
    const ai = this.host.aiService();
    return ai.hasActiveConversation() && (ai.conversationMatchesConfig?.() ?? true);
  }

  /**
   * Bracket one user turn with its start and end, under an id minted here:
   * the turn is where the stream a surface draws begins and ends, and only the
   * conversation sees all of it — every backend call, read and retry.
   */
  private async userTurn(
    admission: TurnAdmission,
    prompt: SentMessage,
    signal: AbortSignal | undefined,
    run: (turn: UserTurn) => Promise<SettledTurn>,
    delivered: { wakeUps?: readonly string[]; wakeUp?: WakeUpTurn; forced?: boolean; queued?: boolean; recovery?: PlannerContextPause } = {},
  ): Promise<LegacyPlanState> {
    const { turn: planner, release } = this.claim(admission, signal);
    const turnId = uuidv4();
    const subagents = new SubagentRuns();
    // The turn's own stream: a subagent it started that reports after the turn
    // is gone reaches only the turn's own record, which nothing will write.
    const stream = new TurnStream(turnId, (p) => {
      subagents.observe(p);
      this.host.onProgress(p);
    });
    const { wakeUp, forced, recovery } = delivered;
    // Read as the turn opens, which is when its first call is made.
    const retry = recovery && this.retryWay(recovery);
    if (retry && 'refused' in retry) {
      release();
      throw new ConversationEditError(retry.refused);
    }
    const turn: UserTurn = {
      message: prompt, stream, planner, signal: planner.signal, plan: this.host.plan(), reads: freshReadBudget(wakeUp), narration: [], handles: new Map(),
      writes: { entries: [], research: [], subagents },
      ...(wakeUp ? { wakeUp } : {}), ...(forced ? { forced } : {}),
      ...(recovery && retry ? { recovery: { pause: recovery, live: retry.live } } : {}),
      ...(retry && retry.live && this.pausedSkills.length > 0 ? { called: [...this.pausedSkills] } : {}),
    };
    this.openTurn = turn;
    this.requestedAt = Date.now();
    const skills = prompt.skills.map(skillLoadNotice);
    const wakeUps = delivered.wakeUps ?? [];
    this.host.broadcast({
      type: 'planner_turn_started', turnId, prompt: prompt.text, startedAt: new Date().toISOString(),
      ...(skills.length > 0 ? { skills } : {}),
      ...(wakeUps.length > 0 ? { wakeUps: [...wakeUps] } : {}),
      ...(bySupervisor(wakeUp) ? { supervisor: true } : {}),
      ...(forced ? { forced: true } : {}),
      ...(delivered.queued ? { queued: true } : {}),
      ...(prompt.from ? { from: prompt.from } : {}),
      // Named here too: a message queued while a turn ran has no line on a surface yet.
      ...(prompt.attachments && prompt.attachments.length > 0 ? { attachments: attachedNames(prompt.attachments) } : {}),
    });
    let outcome: PlannerTurnOutcome = 'error';
    try {
      const settled = await run(turn);
      outcome = settled.outcome;
      return settled.plan;
    } catch (err) {
      if (err instanceof PlannerTurnDiscardedError) {
        outcome = 'stopped';
        throw err;
      }
      if (err instanceof PlannerContextExhaustedError && !planner.signal.aborted && !planner.abandoned) throw this.pauseOnContext(err, turn);
      throw interrupted(planner, err);
    } finally {
      if (this.openTurn === turn) this.openTurn = null;
      this.keepNativeSession(planner);
      // Released before the end is announced, so a surface that sends its
      // next message on hearing it is not refused by the turn it heard end.
      release();
      // A stop can still settle — a backend hands back what it had as a
      // message — but the user asked for it to end, and that is what it did.
      if (!turn.ended) this.host.broadcast({
        type: 'planner_turn_ended', turnId, outcome: planner.signal.aborted ? 'stopped' : outcome,
        ...(planner.forceSent ? { forceSent: true } : {}),
      });
    }
  }

  private requirePlan(): LegacyPlanState {
    const plan = this.host.plan();
    if (!plan) throw new Error('No active plan state');
    return plan;
  }

  /** The message as typed, then one entry per skill it loaded, sharing its timestamp so a reload keeps them together. */
  private userEntries({ text, skills, from, attachments }: SentMessage, timestamp: string, forced?: boolean): ConversationMessage[] {
    return [
      {
        role: 'user', content: text, timestamp, ...(forced ? { forced: true } : {}), ...(from ? { from } : {}),
        ...(attachments && attachments.length > 0 ? { attachments: [...attachments] } : {}),
      },
      ...skills.map((skill): ConversationMessage => ({ role: 'user', content: skillLoadLabel(skill), timestamp, kind: 'skill_load', skill })),
    ];
  }

  private userPrompt(content: string, timestamp: string): ResearchLogEntry {
    return { id: `up-${Date.now()}`, type: 'user_prompt', content, timestamp };
  }

  /** Hold what the turn writes until it lands, each entry where the transcript stands now; see {@link TurnWrites}. */
  private holdWrites(userTurn: UserTurn, entries: readonly ConversationMessage[], research: readonly ResearchLogEntry[] = []): void {
    const at = this.transcript.length;
    userTurn.writes.entries.push(...entries.map((entry) => ({ at, entry })));
    userTurn.writes.research.push(...research);
  }

  /**
   * A mutation that lands a turn's outcome (ADR-0029): the one its reply
   * settles, and before it each change a planner tool commits in the turn.
   * What the turn held so far goes in first — each entry where it belongs,
   * ahead of what was written after it, then the research, and the subagents
   * once the reply settles (`settles`) — so the transcript reads in the order
   * it happened and the inputs leave the plan's pending turns in the save
   * that carried the first answer to them. `outcome` makes the turn's change
   * to the plan and returns what the turn said, which is written, then sent in
   * that order; `announce` follows it on every surface. The turn's briefing
   * is told unless the planner gave no answer (`unheard`): a failure, or a stop.
   */
  private land(
    userTurn: UserTurn,
    researchLog: ResearchLogEntry[],
    outcome: () => Landed[],
    { skillWarnings = [], announce, unheard = false, settles = true }: { skillWarnings?: readonly string[]; announce?: () => void; unheard?: boolean; settles?: boolean } = {},
  ): LegacyPlanState {
    const { turnId } = userTurn.stream;
    const now = new Date().toISOString();
    // A supervisor's words and edits are drawn as the supervisor's, so the user can tell what changed on its own.
    const supervisor = bySupervisor(userTurn.wakeUp);
    let said: Landed[] = [];
    const plan = this.host.mutate(() => {
      this.writeHeld(userTurn, researchLog, settles);
      this.host.turnLanded?.(turnId, settles);
      said = outcome();
      for (const { content, kind, runs, signIn } of said) this.append('assistant', content, { timestamp: now, kind: kind ?? (supervisor ? 'supervisor' : undefined), runs, signIn });
      this.recordSkillWarnings(skillWarnings, now);
      const taken = userTurn.onCommit;
      userTurn.onCommit = undefined;
      taken?.();
      return true;
    }, () => {
      for (const { content, kind, runs, signIn } of said) {
        if (kind !== 'plan_generated') this.host.broadcast({ type: 'planner_message', content, timestamp: now, turnId, ...(supervisor ? { supervisor: true } : {}), ...withRuns(runs), ...(signIn ? { signIn } : {}) });
      }
      announce?.();
    });
    if (!unheard && !userTurn.heard) {
      userTurn.heard = true;
      userTurn.briefing?.heard();
      userTurn.overlap?.told();
      if (!userTurn.repaired) userTurn.blocks?.heard();
    }
    if (settles && !unheard) this.blocks.answersHeard();
    this.warnSkills(skillWarnings);
    return plan!;
  }

  /** Write what the turn holds, and let go of it: a later landing of the same turn writes only what was held since. */
  private writeHeld(userTurn: UserTurn, researchLog: ResearchLogEntry[], settles: boolean): void {
    const plan = this.requirePlan();
    const { entries, research, subagents } = userTurn.writes;
    const history = plan.conversationHistory ?? [];
    // A checkpoint written while the turn ran cut at or before its inputs (see commitCheckpoint), so none lands behind it.
    if (entries.some(({ at }) => at < contextFloor(history))) throw new Error('A held input would land behind the conversation\'s last summary.');
    plan.conversationHistory = landing(history, entries);
    this.recordResearch([...research, ...researchLog]);
    userTurn.writes.entries = [];
    userTurn.writes.research = [];
    // After the turn's own research, which a harness planner logs a subagent's steps in too: they are regrouped under it.
    if (settles) plan.researchLog = subagents.foldInto(plan.researchLog ?? []);
  }

  private recordResearch(entries: ResearchLogEntry[]): void {
    const plan = this.host.plan();
    // A `load_skill` body is kept by its skill-load entry, never by the trace.
    if (plan) plan.researchLog = [...(plan.researchLog ?? []), ...entries.map((e) => ('type' in e ? e : surfaceStep(e)))];
  }

  /**
   * The opening a replay starts under, read fresh, the live context dropped
   * first; what it states of autorun and the runners is what the planner is
   * told by it. A turn abandoned while the opening was read stops here: the
   * backend may be its successor's by now.
   */
  private async reopen(userTurn?: UserTurn): Promise<ConversationOpening> {
    const delegation = this.delegationSetting();
    const opening = await this.host.opening(this.requirePlan().runners);
    if (userTurn) this.assertCurrent(userTurn);
    // Explicit rather than left to each backend's start: a replay begins from
    // the transcript alone, which for a harness planner means its native
    // session id goes too — otherwise the agent's own memory of the old
    // dialogue could ride along under the replayed one.
    this.dropContext();
    this.toldDelegation = delegation;
    this.briefing.opened(opening.autorun ?? false);
    return opening;
  }

  /**
   * Reopen the model context from the transcript — because the in-memory one
   * is gone (session reload, extension restart), or because it is stale
   * against the planner config now in effect. No LLM call happens for the
   * replayed turns; the first call is the one the user's message opens. A
   * subplanner's saved native session goes with it, for the backend to take up
   * in place of the replay (ADR-0055 D17): the caller offers none that the
   * transcript has moved behind.
   */
  private resume(
    opening: ConversationOpening,
    message: string,
    priorHistory: ConversationMessage[],
    signal: AbortSignal,
    onProgress: (progress: ResearchProgress) => void,
    native?: { session: NonNullable<LegacyPlanState['plannerSession']>; message: string },
    files: readonly TurnFile[] = [],
  ): Promise<ConversationTurn> {
    // An earlier message's files are named, with where each is, as a replay carries no file.
    const place = this.host.attachmentPlace?.();
    const below = this.host.subplanner?.() === true;
    // A subplanner's prompt states its goal as it stands now, so the transcript does not say it again, cut short to fit a replay or whole.
    const [first, ...rest] = priorHistory;
    const opened = (this.requirePlan().conversationHistory ?? [])[0];
    const said = below && first && isUserMessage(first) && opened && isUserMessage(opened) && opened.timestamp === first.timestamp ? [{ ...first, content: PLAN_YOUR_GOAL }, ...rest] : priorHistory;
    // Within the limit already where the turn bounded it; a native session's fallback and a hidden turn did not.
    const replayed = plannerTranscript(filesNamed(this.boundedFor(said), place));
    // The opening message as typed, unless a compaction has since condensed it
    // away. Its skill bodies replay with it in the transcript, not in the goal.
    // A session opened from a file this machine did not write has the file's goal: the user's own first message since stands for it.
    const fromFile = this.requirePlan().goalFromFile === true;
    const opener = fromFile
      ? priorHistory.find(isUserMessage)?.content
      : priorHistory[0] && isUserMessage(priorHistory[0]) ? priorHistory[0].content : undefined;
    const goal = (below ? this.host.goal() : opener) || (fromFile ? '' : this.host.goal()) || message;
    return this.host.aiService().startConversation({
      ...opening,
      runners: this.requirePlan().runners,
      goal,
      onProgress,
      signal,
      priorHistory: replayed,
      ...(native ? { resume: { session: native.session, since: plannerTranscript(filesNamed(priorHistory.slice(native.session.heard), place)), message: native.message } } : {}),
      initialMessage: message,
      ...(files.length > 0 ? { initialFiles: files } : {}),
      compaction: this.compaction,
    });
  }

  /**
   * The process goes with the attempt and its session id with the process, so
   * what would take it up again is written as each turn ends, however it ended
   * (ADR-0055 D17). A root planner writes none: a new process replays (T4).
   */
  private keepNativeSession(planner: PlannerTurn): void {
    if (planner.abandoned || !this.host.subplanner?.()) return;
    const native = this.host.aiService().nativeSession?.();
    if (!native) return;
    this.host.mutate(() => {
      const above = this.host.above?.()?.keep();
      this.requirePlan().plannerSession = { ...native, heard: modelContext(this.transcript).length, ...(above ? { above } : {}) };
      return true;
    }, () => undefined);
  }

  /**
   * Answer every read the planner emits until it says something else.
   *
   * The channel is a text envelope rather than a registered tool because the
   * protocol has to be identical on both planner backends (ADR-0009): Ordewell
   * owns a tool loop only in the API case, and a harness planner running as a
   * coding-agent subprocess can only be reached this way.
   *
   * Draining here — outside {@link repairLoop} — is what keeps reads free of
   * the repair budget. A planner that looks a task up and *then* fumbles its
   * ops JSON still gets its two corrective retries; charging it for the read
   * would cost it the chance to fix the edit.
   */
  private async drainTaskQueries(turn: ConversationTurn, userTurn: UserTurn): Promise<SettleableTurn> {
    const { reads, signal, stream } = userTurn;
    const ai = this.host.aiService();
    const carried: ConversationTurn['researchLog'] = [];
    let current: ConversationTurn = turn;
    while (current.kind === 'task_query') {
      carried.push(...current.researchLog);
      userTurn.narration.push(...current.runs ?? []);
      const spent = ai.hasActiveConversation() && !signal.aborted ? spendRead(reads, taskQuerySignature(current.query)) : 'refused';
      if (spent === 'refused') {
        const text = 'The planner kept asking to read tasks instead of answering. Nothing was changed: ask again, or be more specific about the edit you want.';
        // The reads' narration is the turn's already.
        return { kind: 'message', text, researchLog: carried, ...(current.runs ? { runs: [noteRun(text)] } : {}) };
      }
      const answer = this.taskQueryAnswer(current.query);
      current = await ai.continueConversation(
        spent === 'land' ? `${answer}\n\n${TASK_QUERY_ANSWER_OR_OPS}` : answer,
        stream.sink(),
        signal,
      );
    }
    return this.failedIfCutOff(carried.length > 0
      ? { ...current, researchLog: [...carried, ...current.researchLog] }
      : current, userTurn);
  }

  /**
   * A call cut off by something other than the turn's own stop failed: what it
   * hands back is a fragment of an answer, and the turn keeps what it was sent,
   * as any failure does. Nothing of Ordewell's resets a backend under a turn on
   * the same plan (see `PlannerBackend`); one that changes the plan abandons the turn.
   */
  private failedIfCutOff(turn: SettleableTurn, userTurn: UserTurn): SettleableTurn {
    if (turn.kind !== 'message' || !turn.aborted || userTurn.signal.aborted) return turn;
    return { kind: 'message', text: CUT_OFF, researchLog: turn.researchLog, failed: true, ...writtenOver(turn.runs, CUT_OFF) };
  }

  /**
   * Render one read out of live state. Never persisted to the transcript: the
   * detail is context for the planner's next reply, and re-sending it on every
   * later turn is exactly the cost this channel exists to avoid.
   */
  private taskQueryAnswer(query: TaskQuery): string {
    return renderTaskQueryAnswer(query, this.host.tasks(), this.host.catalog(), this.host.liveOutput, this.host.numbers?.(), this.host.landed?.().fates);
  }

  /**
   * Drive a planner turn, its reads already drained, to a persisted, broadcast
   * outcome. Task edits apply atomically; validation failures are fed back to
   * the model for up to 2 silent retries, then surfaced as a message with the
   * plan untouched. The first turn and every later turn route through here —
   * one path, not two.
   */
  private async settle(turn: SettleableTurn, userTurn: UserTurn): Promise<SettledTurn> {
    type Settled = SettledTurn | { turn: CommitTurn };
    const { signal, stream } = userTurn;
    const ai = this.host.aiService();
    // A planner with tools submits through them alone, so its correctives ask for a tool call, not JSON.
    const tools = ai.plannerToolsAttached?.() ?? false;
    const refusal = (text: string, { researchLog, runs }: SettleableTurn): Settled => ({ turn: { kind: 'message', text, researchLog, ...writtenOver(runs, text) } });
    const invalidOps = (errors: string[], t: SettleableTurn): Settled =>
      refusal(`I tried to modify the tasks, but the changes were invalid:\n- ${errors.join('\n- ')}\n\nThe plan is unchanged. Rephrase the request, or adjust the tasks manually.`, t);
    const invalidPlan = (errors: string[], t: SettleableTurn): Settled =>
      refusal(`I tried to commit a plan, but it was invalid:\n- ${errors.join('\n- ')}\n\nThe plan is unchanged. Rephrase the request, or adjust the tasks manually.`, t);

    // A refused change has nothing in it to fix: the planner is told why, and a whole plan while tasks run is pointed at an edit instead.
    const refusedChange = (refused: string, t: Extract<SettleableTurn, { kind: 'plan' | 'task_ops' }>): RepairVerdict<Settled> => {
      const errors = [refused];
      if (!ai.hasActiveConversation() || signal.aborted) return { done: (t.kind === 'plan' ? invalidPlan : invalidOps)(errors, t) };
      const corrective = refused === WHOLE_PLAN_WHILE_RUNNING ? (tools ? resubmitEditPrompt : taskOpsRejectedPrompt)(errors) : refused;
      return { retry: { errors, corrective } };
    };

    let discarding = turn;
    const settled = await repairLoop<SettleableTurn, Settled>({
      first: async () => turn,
      // The retry answers in place of the discarded attempt's reply and the
      // plan display it streamed, never of the narration before its calls,
      // nor of the calls themselves: the turn lands with their research.
      resend: async (corrective) => {
        userTurn.repaired = true;
        userTurn.narration.push(...(discarding.runs ?? []).filter((run) => run.narration));
        stream.retract(new Set(userTurn.narration.map((run) => run.segmentId)));
        const retry = await this.drainTaskQueries(await ai.continueConversation(corrective, stream.sink(), signal), userTurn);
        return { ...retry, researchLog: [...discarding.researchLog, ...retry.researchLog] };
      },
      interpret: async (reply) => {
        const t = this.besideCommitted(reply, userTurn);
        discarding = t;
        if (t.kind !== 'plan' && t.kind !== 'task_ops') return { done: { turn: t } };
        const refused = this.changeRefusal(userTurn, t.kind);
        if (refused) return refusedChange(refused, t);
        if (t.kind === 'plan') {
          this.assertCurrent(userTurn);
          const landed = await this.commitPlan(t, userTurn);
          if ('plan' in landed) return { done: { plan: landed.plan, outcome: 'plan' } };
          if ('refused' in landed) return refusedChange(landed.refused, t);
          const { errors } = landed;
          if (!ai.hasActiveConversation() || signal.aborted) return { done: invalidPlan(errors, t) };
          return { retry: { errors, corrective: tools ? resubmitPlanPrompt(errors) : reEmitPlanPrompt(errors.join('; ')) } };
        }
        this.assertCurrent(userTurn);
        const applied = await this.applyTaskOps(t, userTurn);
        if ('plan' in applied) return { done: { plan: applied.plan, outcome: 'task_ops' } };
        if ('refused' in applied) return refusedChange(applied.refused, t);
        // No live conversation (or an abort) means no corrective re-send is
        // possible — surface the failure instead of retrying into the void.
        if (!ai.hasActiveConversation() || signal.aborted) {
          return { done: invalidOps(applied.errors, t) };
        }
        return { retry: { errors: applied.errors, corrective: (tools ? resubmitEditPrompt : taskOpsRejectedPrompt)(applied.errors) } };
      },
      maxRepairs: 2,
      onExhausted: ({ reply, errors }) => (reply.kind === 'plan' ? invalidPlan : invalidOps)(errors, reply),
    });

    if ('plan' in settled) return settled;
    this.assertCurrent(userTurn);
    return { plan: this.commit(settled.turn, userTurn), outcome: settled.turn.kind };
  }

  /** A name not found at submit only warns: a task the attaching one depends on may create it. */
  private warnSkills(warnings: readonly string[]): void {
    for (const warning of warnings) this.host.notice('warn', warning);
  }

  /**
   * A reply that lands after a planner tool committed in its turn is what the
   * planner said beside that change: a plan or edit envelope in it was never
   * asked for, and landing it would silently write over what the tool
   * committed and answered.
   */
  private besideCommitted(turn: SettleableTurn, userTurn: UserTurn): SettleableTurn {
    if (!userTurn.committed || (turn.kind !== 'plan' && turn.kind !== 'task_ops')) return turn;
    return { kind: 'message', text: turn.text, researchLog: turn.researchLog, ...(turn.runs ? { runs: turn.runs } : {}) };
  }

  /**
   * Check a task_ops reply as it lands and commit it atomically: what passed
   * lands in the tick the check's rules ran in. Returns the errors on
   * rejection (plan untouched).
   */
  private async applyTaskOps(turn: Extract<SettleableTurn, { kind: 'task_ops' }>, userTurn: UserTurn): Promise<ReplyLanding> {
    this.requirePlan();
    const landed: { plan?: LegacyPlanState; refused?: string } = {};
    const checked = await this.host.planChanges.check({ kind: 'ops', ops: turn.ops }, 'land', (passed) => {
      // The skill check waits on git, which a stop, rewind or session switch may outlast.
      this.assertStillCurrent(userTurn);
      landed.refused = this.changeRefusal(userTurn, 'task_ops');
      if (!landed.refused) landed.plan = this.landChange(userTurn, 'task_ops', passed, turn);
    });
    this.assertStillCurrent(userTurn);
    return landedOrErrors(landed, checked);
  }

  /**
   * Check a whole plan as it lands and commit it in the same tick, as an edit
   * is: it waited out the rest of its reply, so the runners it was accepted
   * against may be gone (ADR-0003 V1). Returns the errors on rejection.
   */
  private async commitPlan(turn: Extract<SettleableTurn, { kind: 'plan' }>, userTurn: UserTurn): Promise<ReplyLanding> {
    const landed: { plan?: LegacyPlanState; refused?: string } = {};
    const checked = await this.host.planChanges.check({ kind: 'plan', tasks: turn.tasks }, 'land', (passed) => {
      this.assertStillCurrent(userTurn);
      landed.refused = this.changeRefusal(userTurn, 'plan');
      if (!landed.refused) landed.plan = this.landChange(userTurn, 'plan', passed, turn);
    });
    this.assertStillCurrent(userTurn);
    return landedOrErrors(landed, checked);
  }

  /**
   * Land a change that passed its check, from a planner tool's call or from
   * the reply that carried it (`reply`), whose prose lands with it: an edit
   * keeps run state, a whole plan starts over.
   */
  private landChange(userTurn: UserTurn, kind: PlannerSubmission['kind'], passed: PassedChange, reply?: Extract<SettleableTurn, { kind: 'plan' | 'task_ops' }>): LegacyPlanState {
    this.requirePlan();
    const said = reply ? this.said(reply, userTurn) : undefined;
    return this.land(userTurn, reply?.researchLog ?? [], () => {
      if (kind === 'task_ops') {
        this.host.adoptTasks(passed.tasks, 'edit', passed.numbers);
        return [...(said ? [said] : []), { content: `${TASKS_UPDATED}\n- ${passed.summary.join('\n- ')}` }];
      }
      // A cheap model may emit the PRD block and the plan JSON in one turn —
      // capture the PRD here too so it isn't dropped with the plan preamble.
      if (reply) this.host.capturePrd(reply.text);
      const count = this.host.adoptTasks(passed.tasks, 'commit', passed.numbers);
      return [...(said ? [said] : []), { content: `Plan generated with ${count} task${count === 1 ? '' : 's'}.`, kind: 'plan_generated' }];
    }, {
      skillWarnings: passed.warnings,
      settles: reply !== undefined,
      announce: () => this.host.broadcastPlan(kind === 'plan' ? userTurn.stream.turnId : undefined),
    });
  }

  /** Commit a settled turn that changes nothing in the plan: what it said. */
  private commit(turn: CommitTurn, userTurn: UserTurn): LegacyPlanState {
    this.requirePlan();

    // Budget models occasionally return an empty content turn after tool use —
    // surface that visibly instead of rendering a blank bubble. A stopped turn
    // is empty because it was cut short, which is not the model's fault.
    const replied = turn.text.trim() !== '';
    // A tool's change already answered for the turn, with its own line: a reply that says nothing more adds none.
    if (!replied && userTurn.committed) return this.land(userTurn, turn.researchLog, () => [], { unheard: turn.failed === true || userTurn.signal.aborted });
    const text = replied
      ? turn.text
      : userTurn.signal.aborted
        ? '(Stopped before replying.)'
        : '(The planner returned an empty response. Reply to continue, or rephrase your goal.)';
    const runs = this.shown(userTurn, replied ? turn.runs : writtenOver(turn.runs, text).runs, text);
    // Only a failure the runner's manifest recognized carries one: a reply is never read for it (ADR-0052).
    const signIn = turn.kind === 'message' && turn.failed ? turn.signIn : undefined;
    return this.land(userTurn, turn.researchLog, () => {
      this.host.capturePrd(text);
      return [{ content: text, runs, ...(signIn ? { signIn } : {}) }];
    }, { unheard: turn.failed === true || userTurn.signal.aborted });
  }

  /**
   * The runs a reply is saved and sent with (ADR-0017 A1): the narration the
   * turn kept from calls it did not settle on, then the reply's own. None from
   * a backend that reports no runs, whose reply then stands as one message.
   */
  private shown(userTurn: UserTurn, runs: readonly TurnRun[] | undefined, content: string): ReplyRun[] | undefined {
    const kept = userTurn.narration;
    if (!runs && kept.length === 0) return undefined;
    return [...kept, ...(runs ?? [noteRun(content)])].map(({ segmentId, text, startedAt }) => ({ segmentId, text, startedAt }));
  }

  /** What an envelope reply said beside the plan or edit it landed: the narration before its tool calls. */
  private said(turn: SettleableTurn, userTurn: UserTurn): { content: string; runs?: ReplyRun[] } | undefined {
    const narration = this.shown(userTurn, turn.runs ?? [], '') ?? [];
    return narration.length > 0 ? { content: joinRuns(narration), runs: narration } : undefined;
  }

  /**
   * The catalog the planner may actually draw from — model ids and task-mode
   * ids, per runner in the plan — before any plan exists or after. The system
   * prompt shows it in another shape, which the planner starts misquoting once
   * a long conversation has outlived it, so it is stated in a turn's message
   * as well: once per live context, and again when it changes (ADR-0012 T10).
   *
   * The host's catalog is allowlist-filtered, so a restricted allowlist stays a
   * hard bound on every turn, and reads the plan's runners live, so a runner
   * admitted mid-session by a retarget is shown like every other. A planner
   * with Ordewell's tools gets a reminder to read the catalog instead.
   */
  private catalogBlock(): string | null {
    if (!this.host.plan()) return null;
    if (this.host.subplanner?.()) return null;
    if (this.host.aiService().plannerToolsAttached?.()) return PLANNER_TOOLS_REMINDER;
    const { runners, models, modes, withheld } = this.host.catalog();

    const modelLines = runners.map((runner) => {
      const list = models[runner] ?? [];
      const capped = list.slice(0, CATALOG_MODEL_CAP);
      const remainder = list.length - capped.length;
      const ids = capped.map((m) => m.modelId).join(', ') || '(no models discovered)';
      return `${runner}: ${ids}${remainder > 0 ? ` … +${remainder} more not shown` : ''}`;
    });

    const readOnly = readOnlyRunners(Object.fromEntries(runners.map((r) => [r, modes[r] ?? []])));

    return [
      '<available_models>',
      ...modelLines,
      '</available_models>',
      `<read_only_runners>${readOnly.join(', ') || '(none)'}</read_only_runners>`,
      // Why an enabled runner is missing above, so it is neither assigned nor asked for (ADR-0052).
      ...(withheld?.length ? [`<not_offered>${withheld.map((w) => w.reason).join('; ')}</not_offered>`] : []),
    ].join('\n');
  }

  /**
   * The "you are here" view for post-plan chat: current tasks with stable
   * references, plus the read and edit protocols. Never persisted, and built
   * fresh for every turn so the model sees live statuses — including which
   * tasks are locked by a running execution — whether its turn sends the
   * whole block or what changed (ADR-0012 T10).
   */
  private planView(): PlanView | null {
    if (!this.host.plan()) return null;
    const tools = this.host.aiService().plannerToolsAttached?.() ?? false;
    const { rows, unlisted } = this.planRows() ?? { rows: [], unlisted: [] };
    const overflow = unlistedSummary(rows.length, unlisted, tools ? 'task_query' : 'a taskQuery');
    // Gated on live runners, not on an armed scheduler: a paused-but-armed run
    // has nothing running to lock, and takes a whole plan as well as an edit.
    const locked = flattenTasksWithParents(this.host.tasks()).filter(({ task }) => task.status === 'in_progress');
    // How to edit a plan would ride in its context for nothing.
    const settled = this.host.subplanner?.() === true && flattenTasksWithParents(this.host.tasks()).every(({ task }) => task.status === 'completed' || task.status === 'skipped');
    const running = this.host.isExecuting()
      ? `Execution is RUNNING${locked.length ? ` — these tasks are locked: ${namedRefs(locked.map(({ ref }) => ref))}` : ''}.`
      : '';
    const rules = `No new task starts until your reply ends; ${tools ? 'each edit_plan call applies as it answers' : 'your task edits apply as it ends'}, to tasks that have not started. An edit aimed at a running task is refused — the user can stop it first, or you can change it after it finishes. Do not submit a whole new plan while tasks run.`;
    const full = [
      '<current_plan>',
      ...rows.map(({ line }) => line),
      '</current_plan>',
      overflow && `${overflow.counts} ${overflow.note}`,
      ...(settled ? [] : [
        'The block above is the CURRENT task plan — short fields only. Choose how to respond:',
        '- To answer a question or discuss, reply in plain prose (no JSON).',
        tools ? TASK_READ_TOOLS_REMINDER : TASK_QUERY_REMINDER,
        ...taskOpsProtocol(running && `\n${running} ${rules}`, tools),
      ]),
    ].filter(Boolean).join('\n');
    return { rows, unlisted, overflow, full, running, rules, tools };
  }

  /**
   * One line per task, subtasks indented under their parent, with stable
   * references — null until the plan has tasks. Past a size only the tasks a
   * planner acts on get a line (`planWindow`); what a line waits for costs a
   * start-rule walk, so the rest are not walked.
   */
  private planRows(): { rows: PlanRow[]; unlisted: UnlistedRow[] } | null {
    const tasks = this.host.tasks();
    if (!this.host.plan() || tasks.length === 0) return null;
    const rows = flattenTasksWithParents(tasks);
    const refOf = new Map(rows.map(({ task, ref }) => [task.id, ref]));
    const shown = listedIds(rows.map(({ task }) => task));
    const { modes } = this.host.catalog();
    const refs = (ids: readonly string[]) => `[${ids.map((d) => refOf.get(d) ?? d).join(', ')}]`;
    const fieldsOf = ({ task: t, parent }: (typeof rows)[number]): string => {
      // A script task runs on no runner, model or mode (ADR-0035): what it runs is its line.
      if (t.type === 'script') {
        return `${parent ? '  ' : ''}${refOf.get(t.id)} id=${t.id} "${t.title}" [${statusName(t)}] type:SCRIPT ${scriptPlanField(t)} slice:${t.sliceType ?? '-'} deps:${refs(t.dependencies)}`;
      }
      const isMan = t.type === 'user';
      // A MAN task has no model or mode to run under — the field that means
      // something there is how many steps the human still has to do. The
      // planner sees no mode name, only read-only (ADR-0031).
      const readOnly = t.taskMode !== undefined && t.taskMode === readOnlyMode(modes[t.assignedRunner]);
      const runFields = isMan
        ? `steps:${t.userSteps?.length ?? 0}`
        : `${t.assignedModel ? `model:${t.assignedModel.modelId} ` : ''}${readOnly ? 'read-only ' : ''}effort:${t.assignedModel?.thinkingEffort ?? '-'}`;
      return `${parent ? '  ' : ''}${refOf.get(t.id)} id=${t.id} "${t.title}" [${statusName(t)}] type:${isMan ? 'MAN' : t.ops ? 'AI ops' : 'AI'} ${isMan ? '' : `runner:${t.assignedRunner} `}${runFields} autonomy:${t.autonomy ?? '-'} slice:${t.sliceType ?? '-'} deps:${refs(t.dependencies)}${t.skills?.length ? ` skills:[${t.skills.join(', ')}]` : ''}${t.attachments?.length ? ` attachments:[${t.attachments.map((a) => a.id).join(', ')}]` : ''}`;
    };
    const named = (row: (typeof rows)[number]): UnlistedRow => ({ id: row.task.id, ref: row.ref, title: row.task.title, status: row.task.status, fields: fieldsOf(row) });
    const listed = (row: (typeof rows)[number]): PlanRow => {
      const task = named(row);
      return { ...task, line: `${task.fields}${waitNote(this.host.startWaits(row.task), refs) || roomNote(this.host.roomWait?.(row.task.id))}` };
    };
    return {
      rows: rows.filter((row) => shown.has(row.task.id)).map(listed),
      unlisted: rows.filter((row) => !shown.has(row.task.id)).map(named),
    };
  }
}

/**
 * A script task's body as its plan line shows it: its commands whole, as the
 * planner would write them, or the first line of its script, which
 * `task_query` reads whole. Its time limit when it set one.
 */
function scriptPlanField(t: Task): string {
  const limit = t.timeoutMs !== undefined ? ` timeoutMs:${t.timeoutMs}` : '';
  if (t.commands) return `commands:${JSON.stringify(t.commands)}${limit}`;
  const lines = (t.script ?? '').trim().split('\n');
  return `script:${JSON.stringify(lines[0])}${lines.length > 1 ? ` (${lines.length} lines; task_query prompt reads it whole)` : ''}${limit}`;
}

/** Said already by a task's line — its status, its type — or by the note that execution is running. */
const SAID_ON_THE_LINE: ReadonlySet<StartWaitKind> = new Set<StartWaitKind>(['started', 'by-hand', 'start-hold']);

/** What a ready task waits for in its tree: its own planner decides over it, so its line says so. */
const roomNote = (wait: RoomWait | null | undefined): string => (wait ? ` waits:${wait === 'budget' ? 'budget' : 'a-free-place'}` : '');

/** The first reason the start rule gives that the task's line does not already say, as a short field. */
function waitNote(waits: readonly StartWait[], refs: (ids: readonly string[]) => string): string {
  const wait = waits.find((w) => !SAID_ON_THE_LINE.has(w.kind));
  if (!wait) return '';
  switch (wait.kind) {
    case 'blocked': return ` waits:blocked${refs(wait.failed)}`;
    case 'dependencies':
    case 'queued': return ` waits:${wait.kind}${refs(wait.waiting)}`;
    case 'merge-gate': return ` waits:merge-gate${refs(wait.unmerged)}`;
    case 'repeating': return ` waits:repeating(round ${wait.round} of ${wait.maxRounds})${wait.waiting.length > 0 ? refs(wait.waiting) : ''}`;
    case 'loop-check': return ` waits:loop-check${refs([wait.check])}`;
    case 'resolver': return ` waits:resolver${refs([wait.resolver])}`;
    case 'usage-limit': return ` waits:usage-limit[${wait.runner}]`;
    case 'on-hold': return ` waits:on-hold${wait.reason ? `(${wait.reason.replace(/\s+/g, ' ')})` : ''}`;
    default: return ` waits:${wait.kind}`;
  }
}
