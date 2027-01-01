import { flattenTasks, type DecisionRecordEntry, type RunnerId, type SkillLoad, type Task } from '../models/Task';
import { statusName } from '../models/cutReasons';
import { skillTooLarge, type SkillInfo } from './SkillsService';
import { modelInvocablePlannerSkills, snapshotSkill } from './skillInvocation';
import { autonomyLevelLabel, readOnlyMode } from './ModeResolver';
import type { AssignmentAdjustment } from './TaskAssignment';
import {
  fitTail, handoffDetail, readsInCap, readTask, taskReadDetail, verdictRead, outputSummaryRead, taskQuerySignature,
  OUTPUT_LINES_DEFAULT, OUTPUT_LINES_MAX, OUTPUT_TAIL_MAX_CHARS, TASK_QUERY_TASK_FIELDS, TASK_READ_ANSWER_OR_EDIT,
  type LiveOutputLookup, type TaskQuery, type TaskQueryCatalog, type TaskQueryField,
} from './TaskQuery';
import { checkpointCommand } from './checkpointAnswer';
import { addedLine, type TaskOp } from './TaskOps';
import type { PlannerRules } from './PlanPrompts';
import type { CheckedChange, PlanChangeError } from './PlanChangeCheck';
import type { RecordAnswer, ToolRead } from './PlannerConversation';
import { closedEntries, RECORD_BUDGET_TOKENS, type RecordChange } from './decisionRecord';
import type { McpCaller } from './mcp/mcpCaller';
import { commandReply, type McpToolContext, McpToolReply, type PlannerToolHandler, type PostArgs, type ReadTaskArgs } from './mcp/tools';
import { isBoardRef } from '../models/Board';
import { parseTreeRef } from '../models/TreeOverview';
import type { TaskLogEvent } from '../models/TaskLog';
import { byGoneId, goneRefText, namedHandoff, parseFindingRef, parseListingPage, parsePlanPath, resolveWrittenRef } from '../models/Handoff';
import type { Subtree } from './Subtree';
import { renderTaskLog } from './taskLogRead';
import { taskReadPage } from './taskReadPage';
import type { TaskDiffRead, TaskDiffResult } from './taskDiffRead';
import type { BashOptions, ToolOutcome } from '../interfaces/IFileSystem';
import type { CommandOutcome, ExecutionCommand } from './ExecutionCommands';
import { goneTaskText, type TaskNumbers } from './TaskNumbers';
import type { LandedFates } from './landedFates';
import { resolveTaskRef, taskRefOf } from './TaskRefs';
import { chainReviewNote, longestChain, TOOL_CHAIN_REVIEW_MIN } from './PlanChainReview';

const NO_TURN_TO_LOAD = 'No planning turn is open to load a skill.';

/**
 * The session side of the planner's catalog and submission tools (ADR-0022):
 * every answer is read from live state at the call, so what the planner plans
 * against is what its submission is checked against (L2, L3).
 */
export interface PlannerToolsHost {
  /** What a task waits at a checkpoint with, whole. */
  checkpointQuestion?(taskId: string): string | undefined;
  /** The one wait the task is in now, by its id (ADR-0053), and its words. */
  waitAsked?(taskId: string): { asked: string; words: string } | undefined;
  /** These waits' questions were said whole in a tool's answer. */
  questionsSaid?(asked: readonly string[]): void;
  skills(): readonly SkillInfo[];
  /** Ordewell's own rules this planner may load, by name, ahead of any skill of that name. */
  rules?(): readonly PlannerRules[];
  /** The open planner turn's id: a call commits its plan or edit only in the turn it was made in. */
  turnId(): string | undefined;
  recordSkillLoad(skill: SkillLoad): boolean;
  /**
   * Offered runners, their modes and their allowlisted models, as of now,
   * discovering the models of `runners` (every offered one unless named).
   */
  liveCatalog(runners?: readonly RunnerId[]): Promise<TaskQueryCatalog>;
  /** A submitted plan held to the one check of a plan change (`PlanChangeCheck`), against the live catalog. */
  checkPlan(tasks: unknown): Promise<CheckedChange>;
  /**
   * Why wake-up turn `turnId` may take no whole plan (ADR-0029), asked
   * before the plan is checked so a refused one is not first told to fix
   * its tasks. Undefined when it may.
   */
  planRefused?(turnId: string): string | undefined;
  /** Commit a checked plan now, in the planner turn `turn` the call was made in (ADR-0022 P2). */
  submitPlan(tasks: Task[], turn: string): Promise<PlanEditOutcome>;
  /** No person reads this planner's replies, so an answer asks for one line (ADR-0057 R5). */
  unread?(): boolean;
  /** Whether the planner's live context does not hold this fixed wording yet, which this answer then says; absent, it is always said. */
  firstInAnswer?(text: string): boolean;
  /** Check a batch against the live catalog and commit it now, whole or not at all, in the planner turn `turn` the call was made in. */
  editPlan(ops: TaskOp[], turn: string): Promise<PlanEditOutcome>;
  /** Change the decision record in the planner turn `turn` the call was made in, or in the cleanup a checkpoint opens with (ADR-0067). */
  record?(change: RecordChange, turn: string | undefined): RecordAnswer;
  /** The record as it stands, closed entries included. */
  decisionRecord?(): readonly DecisionRecordEntry[];
  /** The plan's tasks as they are now. */
  tasks(): readonly Task[];
  /** The numbers the plan gave, to say what became of a task that left it. */
  numbers?(): TaskNumbers;
  /** What became of the work each task landed. */
  landed?(): LandedFates;
  /** Spend one read of the open turn's budget, shared with the envelope's reads, and answer it. */
  read<T>(signature: string, answer: () => Promise<T>): Promise<ToolRead<T>>;
  /** The orchestrator's live capture for a task's latest attempt. */
  liveOutput: LiveOutputLookup;
  /** What a task's newest saved attempt did, or null when it left nothing to report. */
  lastAttempt(taskId: string): string | null;
  taskLogAttempts(taskId: string): number[];
  taskLog(taskId: string, attempt: number): TaskLogEvent[];
  /** A handoff by reference, its whole plan and what is below it (ADR-0057 R11). */
  readHandoff?(args: ReadTaskArgs): Promise<McpToolReply>;
  /** An entry on this node's board (ADR-0057 R8). */
  post?(args: PostArgs): Promise<McpToolReply>;
  /** The plans below this one; null with nothing delegated. */
  below?(): Promise<Subtree | null>;
  taskDiff(taskId: string, options: TaskDiffRead): Promise<TaskDiffResult>;
  /** The planner's research shell: classified, confined and approved as the API planner's `bash` is (ADR-0026), or sealed (ADR-0036). */
  runCommand(command: string, signal: AbortSignal, opts?: BashOptions, caller?: McpCaller): Promise<ToolOutcome>;
  /** A fetch through the session's web fetcher, whose web-read policy decides it (ADR-0027). */
  fetchUrl(url: string): Promise<ToolOutcome>;
  /** A search the same way; undefined when the fetcher has no search. */
  webSearch(query: string): Promise<ToolOutcome | undefined>;
  /**
   * An execution command through the session's command seam (ADR-0029), asked
   * by this planner turn. `signal` ends a wait on the caller's behalf: the
   * call's own cancellation, or its turn ending.
   */
  execute(command: ExecutionCommand, signal?: AbortSignal): Promise<CommandOutcome>;
}

/**
 * Refused when the turn a call was made in ends while the call waits on a
 * catalog or skill check: a plan or edit committed then would land in a turn
 * that never asked for it.
 */
export const PLANNER_TURN_ENDED = 'The planning turn this call was made in has ended, so nothing was changed.';

/** What `list_models` adds for a runner whose models discovery has not found yet (ADR-0022 L4). */
export const STILL_DISCOVERING = 'Ordewell is still listing this runner\'s models: call list_models again shortly for them.';

/** Refused by a child whose report is taken: its plan and work stay as that report describes them (ADR-0055 D7). */
export const NODE_REPORTED = 'This child plan has reported, so nothing starts here and its plan takes no more edits.';

/** A task as a planner tool's answer names it, by the id and the reference a later call can read or start it by. */
export interface TaskHead {
  id: string;
  ref: string;
  title: string;
}

/** What a plan or an edit made through the tool came to: committed, or refused with nothing changed. */
export type PlanEditOutcome =
  | {
    ok: true;
    /** What an edit changed; empty for a plan. */
    summary: string[];
    coerced?: AssignmentAdjustment[];
    warnings?: string[];
    /** A plan's tasks, or the tasks an edit added. */
    tasks: TaskHead[];
    /** The task each handle the edit gave names. */
    handles?: Record<string, TaskHead>;
  }
  | { ok: false; errors: PlanChangeError[]; runners?: RunnerId[] };

/** The runners a set of tasks runs on. A user task runs on none, and a script task on no runner (ADR-0035). */
export function runnersOf(tasks: readonly Task[]): RunnerId[] {
  return [...new Set(flattenTasks(tasks).filter((t) => t.type === 'ai' || t.type === 'delegated').map((t) => t.assignedRunner))];
}

export function plannerToolHandler(host: PlannerToolsHost): PlannerToolHandler {
  const chainReviewed = new Set<string>();
  // Bound to the turn it was made in: a late call from a turn that ended has nobody's consent behind it.
  const execute = async (command: ExecutionCommand, signal?: AbortSignal, answers?: McpToolContext): Promise<McpToolReply> => {
    if (host.turnId() === undefined) return { isError: true, text: JSON.stringify({ ok: false, outcome: 'refused', reason: 'No planning turn is open, so nothing was done.' }) };
    const outcome = await host.execute(command, signal);
    // What a subagent was told, or a call its caller gave up on, the planner has not read.
    if (!outcome.ok && outcome.shows && !answers?.caller?.subagent && !answers?.signal.aborted) host.questionsSaid?.(outcome.shows);
    return outcome.ok
      ? answer({ ok: true, result: outcome.message })
      : { isError: true, text: JSON.stringify({ ok: false, outcome: outcome.outcome, reason: outcome.message }) };
  };

  return {
    runPlan: () => execute({ command: 'run_plan' }),
    runTask: ({ task }) => execute({ command: 'run_task', task: String(task) }),
    stopTask: ({ task }) => execute({ command: 'stop_task', task: String(task) }),
    stopRun: () => execute({ command: 'stop_run' }),
    retryTask: ({ task, from, message, raiseTokens }) => execute({ command: 'retry_task', task: String(task), from, ...(message !== undefined ? { message } : {}), ...(raiseTokens !== undefined ? { raiseTokens } : {}) }),
    skipTask: ({ task, reason }) => execute({ command: 'skip_task', task: String(task), reason }),
    messageTask: ({ task, text }, context) => execute({ command: 'message_task', task: String(task), text }, undefined, context),
    answerApproval: ({ task, approval, answer: reply, note }, context) => execute({
      command: 'answer_approval', task: String(task), answer: reply,
      ...(approval !== undefined ? { approval } : {}),
      ...(note !== undefined ? { note } : {}),
    }, undefined, context),
    answerCheckpoint: ({ task, answer: reply, reason, raiseTokens }, context) => execute(checkpointCommand(String(task), reply, { reason, raiseTokens }), undefined, context),
    mergeAll: () => execute({ command: 'merge_all' }),
    runScript: ({ title, commands, script, timeoutMs, outsideCheckout, dependencies }, { signal }) => execute({
      command: 'run_script', title,
      ...(commands !== undefined ? { commands } : {}),
      ...(script !== undefined ? { script } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(outsideCheckout !== undefined ? { outsideCheckout } : {}),
      ...(dependencies !== undefined ? { dependencies: dependencies.map(String) } : {}),
    }, signal),

    async loadSkill({ name }) {
      const rules = host.rules?.() ?? [];
      const own = rules.find((r) => r.name === name);
      if (own) {
        return host.recordSkillLoad({ invokedBy: 'planner', name, source: 'ordewell', path: 'built into Ordewell', content: own.content })
          ? { text: own.content }
          : { isError: true, text: NO_TURN_TO_LOAD };
      }
      const skills = modelInvocablePlannerSkills(host.skills());
      const skill = skills.find((s) => s.name === name);
      if (!skill) {
        return { isError: true, text: `Skill "${name}" cannot be loaded by the planner. Loadable skills: ${[...new Set([...rules, ...skills].map((s) => s.name))].join(', ') || '(none)'}.` };
      }
      const oversize = skillTooLarge(skill);
      if (oversize) return { isError: true, text: `Skill ${oversize}.` };
      if (!host.recordSkillLoad(snapshotSkill(skill, 'planner'))) {
        return { isError: true, text: NO_TURN_TO_LOAD };
      }
      return { text: skill.content };
    },

    async runCommand({ command, sealed }, { signal, caller }) {
      return commandReply(await host.runCommand(command, signal, sealed ? { sealed } : undefined, caller));
    },

    async fetch({ url }) {
      return outcomeReply(await host.fetchUrl(url));
    },

    async webSearch({ query }) {
      const outcome = await host.webSearch(query);
      if (!outcome) return { isError: true, text: 'Web search is not available in this session. If you already know a documentation URL, fetch it instead.' };
      return outcomeReply(outcome);
    },

    async listRunners() {
      // It answers no models, so it waits on no runner's discovery.
      const catalog = await host.liveCatalog([]);
      return answer({
        autonomy: autonomyLevelLabel(catalog.autonomousDefault),
        // No mode names: the planner says only whether a task is read-only (ADR-0031).
        runners: catalog.runners.map((id) => ({ id, readOnly: readOnlyMode(catalog.modes[id]) !== undefined })),
        // Why an enabled one is missing, so the planner neither assigns it nor asks the user to enable it (ADR-0052).
        ...notOffered(catalog),
      });
    },

    async listModels({ runner }) {
      const catalog = await host.liveCatalog([runner]);
      if (!catalog.runners.includes(runner)) return notEnabled(runner, catalog);
      return answer({
        runner,
        models: (catalog.models[runner] ?? []).map((m) => ({
          modelId: m.modelId,
          modelLabel: m.modelLabel,
          variants: (m.variants ?? []).map((v) => ({ id: v.id, label: v.label })),
        })),
        ...(catalog.discovering?.includes(runner) ? { discovering: STILL_DISCOVERING } : {}),
      });
    },

    async submitPlan({ tasks }) {
      const turn = host.turnId();
      if (turn === undefined) return { isError: true, text: JSON.stringify({ ok: false, errors: [{ field: 'tasks', message: 'No planning turn is open to take the plan.' }] }) };
      const refused = host.planRefused?.(turn);
      if (refused) return { isError: true, text: JSON.stringify({ ok: false, errors: [{ field: 'tasks', message: refused }] }) };
      const checked = await host.checkPlan(tasks);
      if (host.turnId() !== turn) return { isError: true, text: JSON.stringify({ ok: false, errors: [{ field: 'tasks', message: PLANNER_TURN_ENDED }] }) };
      const outcome = checked.ok ? await host.submitPlan(checked.tasks, turn) : checked;
      if (!outcome.ok) {
        // A rule a task breaks names what would be accepted; a skill is the skill catalog's, which is not the runners'.
        const skills = outcome.errors.every((e) => e.field === 'skills');
        const runners = skills ? undefined : outcome.runners;
        const withheld = runners ? notOffered(await host.liveCatalog()) : {};
        return { isError: true, text: JSON.stringify({ ok: false, errors: outcome.errors.map(planErrorReply), ...(runners ? { enabledRunners: runners } : {}), ...withheld }) };
      }
      // What reading its JSON warned of, and what committing it did: a skill checked at both says so once.
      const warnings = [...new Set([...(checked.ok ? checked.warnings : []), ...outcome.warnings ?? []])];
      // Offered once a turn, so the plan the review leads to is taken as written (ADR-0072 R3).
      const chain = checked.ok && !chainReviewed.has(turn) ? longestChain(checked.tasks) : [];
      const review = chain.length >= TOOL_CHAIN_REVIEW_MIN ? chainReviewNote(chain) : undefined;
      if (review) chainReviewed.add(turn);
      return answer({
        ok: true,
        tasks: outcome.tasks,
        coerced: outcome.coerced ?? [],
        ...(warnings.length > 0 ? { warnings } : {}),
        ...(review ? { review } : {}),
        next: host.unread?.()
          ? `The plan is committed, and it starts as your turn ends. ${review ? 'Do what review says, then end' : 'End'} your turn now, with one line: nobody reads more.`
          : `The plan is committed: it is the current plan now, and the user is shown it. ${review ? 'Do what review says, then tell' : 'Tell'} them briefly what you submitted; do not repeat the plan as JSON.`,
      });
    },

    async post(args) {
      return await host.post?.(args) ?? { text: 'This session has no board.', isError: true };
    },

    async taskQuery({ tasks, fields, catalog, closedRecord }, context) {
      const query: TaskQuery = { tasks: (tasks ?? []).map(String), fields: fields ?? [...TASK_QUERY_TASK_FIELDS], catalog: catalog === true, ...(closedRecord ? { closedRecord } : {}) };
      let said: string[] = [];
      const reply = await read(host, taskQuerySignature(query), async () => {
        const plan = host.tasks();
        const { reads, unread } = readsInCap(query.tasks, plan, (ref, task) => ({ ...taskDetail(plan, ref, task, query.fields ?? [], host.numbers?.(), host.landed?.()), ...askedBy(host, task) }), (detail) => JSON.stringify(detail).length);
        said = reads.flatMap((one) => ('question' in one && 'id' in one ? host.waitAsked?.(one.id)?.asked ?? [] : []));
        return {
          tasks: reads,
          ...(unread ? { unread } : {}),
          ...(query.catalog ? { catalog: catalogDetail(await host.liveCatalog()) } : {}),
          ...(query.closedRecord ? closedRecordDetail(host.decisionRecord?.() ?? []) : {}),
        };
      });
      // What a subagent read, the planner has not.
      if (!context?.caller?.subagent) host.questionsSaid?.(said);
      return reply;
    },

    async readTask(args) {
      return read(host, JSON.stringify(['read', args]), async () => {
        const reply = await host.readHandoff?.(args);
        return !reply || reply.isError ? { ok: false, error: reply?.text ?? 'Nothing here reads a handoff by reference.' } : { handoff: reply.text };
      });
    },

    async taskOutput({ task: ref, lines, since, attempt: asked, kinds }) {
      // An API planner has no `read`, so a board, the tree and a report's later pages are read here (ADR-0057 R11), on the budget every other read spends.
      const carried = isBoardRef(String(ref)) ? 'board' : parseTreeRef(String(ref)) && !resolveWrittenRef(host.tasks(), String(ref)) ? 'tree' : !resolveWrittenRef(host.tasks(), String(ref)) && parseListingPage(String(ref)) ? 'handoff' : undefined;
      if (carried && host.readHandoff) {
        const { readHandoff } = host;
        let missed = false;
        const answer = await read(host, JSON.stringify([carried, String(ref)]), async () => {
          const reply = await readHandoff.call(host, { task: String(ref) });
          missed = reply.isError === true;
          return { [carried]: reply.text };
        });
        if (!missed) return answer;
      }
      // A reference a run update shows, `#4@2/F3`, reads the attempt it names (ADR-0057 R1).
      const written = resolveWrittenRef(host.tasks(), String(ref));
      const maxLines = Math.min(lines ?? OUTPUT_LINES_DEFAULT, OUTPUT_LINES_MAX);
      const across = written ? undefined : parsePlanPath(String(ref));
      if (across) {
        // A plan below: what a report's reference names, read as a planner reads a removed task, by the log it left (ADR-0057 R1).
        const subtree = await host.below?.();
        const lower = subtree?.at(across.path);
        const found = lower && resolveWrittenRef(lower.tasks, across.rest);
        const goneBelow = lower && !found ? goneRefText(lower.numbers?.(), lower.tasks, across.rest) : undefined;
        if (goneBelow) return { isError: true, text: JSON.stringify({ ok: false, error: `In that plan, ${goneBelow}` }) };
        if (!lower || !found) return { isError: true, text: JSON.stringify({ ok: false, error: `No task below this plan matches "${ref}".` }) };
        const attempts = lower.logs.attempts(found.task.id);
        const selected = asked ?? found.attempt ?? attempts.at(-1);
        if (selected === undefined || !attempts.includes(selected)) return { isError: true, text: JSON.stringify({ ok: false, error: `"${ref}" has no saved log for that attempt.`, attempts }) };
        return read(host, JSON.stringify(['output', lower.node, found.task.id, maxLines, since ?? null, selected, kinds ? [...kinds].sort() : null]), async () => ({
          task: { node: lower.node, id: found.task.id, title: found.task.title, status: found.task.status }, attempt: selected, attempts,
          ...taskReadPage(renderTaskLog(lower.logs.events(found.task.id, selected), kinds), { lines: maxLines, since }),
        }));
      }
      if (!written) {
        // A removed task keeps its log, so a reference to it still reads: the attempt it names, or the latest (ADR-0057 R1).
        const { task: taskId, attempt: pinned } = parseFindingRef(byGoneId(host.numbers?.(), host.tasks(), String(ref)));
        const gone = goneRefText(host.numbers?.(), host.tasks(), String(ref));
        const attempts = host.taskLogAttempts(taskId);
        const removed = asked ?? pinned ?? attempts.at(-1);
        if (removed === undefined || !attempts.includes(removed)) return { isError: true, text: JSON.stringify({ ok: false, error: gone ?? `No task matches "${ref}" in the current plan.` }) };
        return read(host, JSON.stringify(['output', taskId, maxLines, since ?? null, removed, kinds ? [...kinds].sort() : null]), async () => ({
          task: { id: taskId, removed: true, ...(gone ? { was: gone } : {}) }, attempt: removed, attempts,
          ...taskReadPage(renderTaskLog(host.taskLog(taskId, removed), kinds), { lines: maxLines, since }),
        }));
      }
      const { task } = written;
      const attempt = asked ?? written.attempt;
      return read(host, JSON.stringify(['output', task.id, maxLines, since ?? null, attempt ?? null, kinds ? [...kinds].sort() : null]), async () => {
        const head = { task: taskHead(host.tasks(), task) };
        if (attempt !== undefined || kinds !== undefined) {
          const attempts = host.taskLogAttempts(task.id);
          const selected = attempt ?? attempts.at(-1);
          if (selected === undefined || !attempts.includes(selected)) {
            // A forked session has the plan's digests and none of the logs behind them (ADR-0057 R1).
            if (selected !== undefined && task.handoff?.attempt === selected) {
              return { ...head, attempt: selected, attempts, reason: 'No saved log holds this attempt: this is what the plan keeps of it.', handoff: handoffDetail(namedHandoff(host.tasks(), task.handoff)) };
            }
            return { ok: false, error: selected === undefined ? 'No saved task log is available for this task.' : `No saved log for attempt ${selected}.`, attempts };
          }
          const output = renderTaskLog(host.taskLog(task.id, selected), kinds);
          return { ...head, attempt: selected, attempts, ...taskReadPage(output, { lines: maxLines, since }) };
        }
        const tail = host.liveOutput(task.id, { maxLines, sinceOffset: since });
        if (tail?.running) {
          const fitted = fitTail(tail.text, OUTPUT_TAIL_MAX_CHARS);
          return { ...head, running: true, output: fitted.text, nextOffset: tail.nextOffset, ...(fitted.trimmed ? { trimmedToFit: true } : {}) };
        }
        return {
          ...head,
          running: false,
          reason: 'This task is not running, so there is no live output: its outcome is below.',
          verdict: verdictRead(task.verdict),
          outputSummary: outputSummaryRead(task),
          handoff: endedHandoffDetail(host, task),
          lastAttempt: host.lastAttempt(task.id),
        };
      });
    },

    async taskDiff({ task: ref, ...options }) {
      const task = resolveTaskRef(host.tasks(), ref);
      if (!task) return { isError: true, text: JSON.stringify({ ok: false, error: goneTaskText(host.numbers?.(), host.tasks(), ref) ?? `No task matches "${ref}" in the current plan.` }) };
      return read(host, JSON.stringify(['diff', task.id, options]), async () => {
        const result = await host.taskDiff(task.id, options);
        // Only a read that failed is a failed call: a merged run or a read-only task having no diff is how it is, and a surface must not show it as an error.
        if (!result.available && result.cause === 'error') return { ok: false, error: result.reason };
        const head = taskHead(host.tasks(), task);
        if (!result.available) return { task: head, available: false, cause: result.cause, reason: result.reason };
        return { task: head, ...taskReadPage(result.text, options) };
      });
    },

    async editPlan({ ops }, context) {
      // The applier checks each op's fields one by one, so a loose shape is its to refuse.
      const taskOps = ops as unknown as TaskOp[];
      const turn = host.turnId();
      if (turn === undefined) return { isError: true, text: JSON.stringify({ ok: false, errors: [{ message: 'No planning turn is open to take the edit.' }] }) };
      const outcome = await host.editPlan(taskOps, turn);
      if (!outcome.ok) return { isError: true, text: JSON.stringify({ ok: false, errors: outcome.errors.map(opErrorReply) }) };
      const added = addedTasks(outcome);
      // An added task is named below, so its line here would name it twice.
      const lines = new Set(outcome.tasks.map(({ title }) => addedLine(title)));
      const summary = outcome.summary.filter((line) => !lines.has(line));
      const next = host.unread?.() ? `The edit is applied: the plan holds it now.${added.length > 0 ? ' What it added starts as your turn ends, if your budget still pays for tasks.' : ''} A further edit_plan call is a batch of its own.` : 'The edit is applied: the plan holds it now, and the user is shown what changed. A further edit_plan call is a batch of its own, against the plan as it is now. Tell the user briefly; do not repeat it as JSON.';
      // What a subagent is told, the planner's own context does not hold.
      const say = context?.caller?.subagent || (host.firstInAnswer?.(next) ?? true);
      return answer({
        ok: true,
        ...(summary.length > 0 ? { summary } : {}),
        ...(added.length > 0 ? { added } : {}),
        ...(outcome.coerced?.length ? { coerced: outcome.coerced } : {}),
        ...(outcome.warnings?.length ? { warnings: outcome.warnings } : {}),
        ...(say ? { next } : {}),
      });
    },

    record(change) {
      return Promise.resolve(recordReply(host.record?.(change, host.turnId()) ?? { ok: false, errors: ['No planning turn is open to take the entries.'] }));
    },
  };
}

/** Each task an edit added, once: by its reference, with the handle the planner knows it by, or its title where it gave none. */
function addedTasks({ tasks, handles }: Extract<PlanEditOutcome, { ok: true }>): ({ ref: string } & ({ handle: string } | { title: string }))[] {
  const handleOf = new Map(Object.entries(handles ?? {}).map(([handle, { id }]) => [id, handle]));
  return tasks.map(({ id, ref, title }) => {
    const handle = handleOf.get(id);
    return handle === undefined ? { ref, title } : { ref, handle };
  });
}

/** What a `record` call is answered with: the ids it gave, those it retired, and once, that the record has outgrown its budget. */
export function recordReply(outcome: RecordAnswer): McpToolReply {
  if (!outcome.ok) return { isError: true, text: JSON.stringify(outcome) };
  return answer({
    ok: true,
    added: outcome.added.map(({ id, kind }) => ({ id, kind })),
    ...(outcome.retired.length > 0 ? { retired: outcome.retired } : {}),
    ...(outcome.binds?.length ? { binds: outcome.binds } : {}),
    ...(outcome.overBudget ? { note: `The record is over its budget of about ${RECORD_BUDGET_TOKENS} tokens. It will be tidied at the next compaction: nothing for you to do now.` } : {}),
  });
}

/** While `cleaning`, every tool but `record` is refused: a checkpoint's cleanup has no other job (ADR-0067). */
export function recordAloneWhile(cleaning: () => boolean, handler: PlannerToolHandler): PlannerToolHandler {
  const refused: McpToolReply = { isError: true, text: JSON.stringify({ ok: false, error: 'This turn only cleans up the decision record: call record, or end the turn.' }) };
  return Object.fromEntries(Object.entries(handler).map(([name, run]) => [
    name,
    name === 'record' ? run : (...call: unknown[]) => (cleaning() ? Promise.resolve(refused) : (run as (...args: unknown[]) => Promise<McpToolReply>)(...call)),
  ])) as PlannerToolHandler;
}

/** The record's closed entries, newest kept where they pass what an answer may carry. */
function closedRecordDetail(record: readonly DecisionRecordEntry[]): { closedRecord: string[]; closedRecordLeftOut?: number } {
  const lines = closedEntries(record);
  let from = lines.length;
  for (let used = 0; from > 0 && used + lines[from - 1].length <= OUTPUT_TAIL_MAX_CHARS; from--) used += lines[from - 1].length;
  return { closedRecord: lines.slice(from), ...(from > 0 ? { closedRecordLeftOut: from } : {}) };
}

/** A plan's refusal pinned to the task and field it is about. */
function planErrorReply({ taskId, field, message }: PlanChangeError): { taskId?: string; field: string; message: string } {
  return { ...(taskId !== undefined ? { taskId } : {}), field: field ?? 'tasks', message };
}

/** An edit's refusal pinned to the op of this call it is about, so the planner can fix that one. */
function opErrorReply({ op, message }: PlanChangeError): { op?: number; kind?: string; message: string } {
  return op ? { op: op.number, kind: op.kind, message } : { message };
}

/** A read through the budget the envelope's reads share, and what the planner is told when it is spent. */
async function read(host: PlannerToolsHost, signature: string, answerRead: () => Promise<object>): Promise<McpToolReply> {
  const result = await host.read(signature, answerRead);
  if (result.status === 'refused') {
    return { isError: true, text: JSON.stringify({ ok: false, error: 'You have used every read this message allows. Nothing was read: answer the user in prose, or call edit_plan for the change you came to make.' }) };
  }
  return { ...answer({ ...result.value, ...(result.landNow ? { note: TASK_READ_ANSWER_OR_EDIT } : {}) }), ...('ok' in result.value && result.value.ok === false ? { isError: true } : {}) };
}

/** A task's whole handoff from its latest attempt's log, findings and report, else the plan's digest. A report says where its listing is, which this does not hold (ADR-0057 R2). */
function endedHandoffDetail(host: PlannerToolsHost, task: Task) {
  if (!task.handoff) return null;
  const plan = host.tasks();
  const attempt = host.taskLogAttempts(task.id).at(-1);
  const events = attempt === undefined ? [] : host.taskLog(task.id, attempt);
  const logged = events.filter((e): e is Extract<TaskLogEvent, { type: 'handoff' }> => e.type === 'handoff').at(-1);
  const handoff = handoffDetail(namedHandoff(plan, logged?.handoff ?? task.handoff));
  return logged?.handoff.subtree ? { ...handoff, rest: `Read what its report left out of its subtree with task_output: ${JSON.stringify(`${refOf(plan, task)}@${attempt}/from:1`)}.` } : handoff;
}

/** A subtask's order restarts under its parent, so a read names it by its dotted reference, never a bare order. */
function refOf(plan: readonly Task[], task: Task): string {
  return taskRefOf(plan, task.id) ?? `#${task.order}`;
}

function taskHead(plan: readonly Task[], task: Task) {
  return { id: task.id, ref: refOf(plan, task), title: task.title, status: statusName(task) };
}

/** What a waiting task asks, whole: a run update may have cut it. */
function askedBy(host: PlannerToolsHost, task: Task | undefined): { question?: string } {
  const question = task && (host.checkpointQuestion?.(task.id) ?? task.parkedQuestion ?? host.waitAsked?.(task.id)?.words);
  return question ? { question } : {};
}

/** A task read as the tool answers it: the rules are {@link readTask}'s, so both channels state them once. */
function taskDetail(plan: readonly Task[], ref: string, task: Task | undefined, fields: readonly TaskQueryField[], numbers?: TaskNumbers, fates?: LandedFates) {
  return task ? taskReadDetail(readTask(plan, task, fields, fates)) : { ref, error: goneTaskText(numbers, plan, ref) ?? 'no task matches this reference in the current plan.' };
}

function catalogDetail(catalog: TaskQueryCatalog) {
  return {
    runners: catalog.runners.map((id) => {
      return {
        id,
        models: (catalog.models[id] ?? []).map((m) => ({
          modelId: m.modelId,
          modelLabel: m.modelLabel,
          variants: (m.variants ?? []).map((v) => ({ id: v.id, label: v.label })),
        })),
        readOnly: readOnlyMode(catalog.modes[id]) !== undefined,
      };
    }),
    ...notOffered(catalog),
  };
}

function outcomeReply(outcome: ToolOutcome): McpToolReply {
  return { text: outcome.output || (outcome.success ? '(nothing returned)' : 'The read failed with no message.'), ...(outcome.success ? {} : { isError: true }) };
}

function answer(body: unknown): McpToolReply {
  return { text: JSON.stringify(body) };
}

function notEnabled(runner: string, catalog: TaskQueryCatalog): McpToolReply {
  const withheld = catalog.withheld?.find((w) => w.runner === runner);
  if (withheld) return { isError: true, text: `Runner "${runner}" is not offered: ${withheld.reason}. Offered runners: ${catalog.runners.join(', ') || '(none)'}.` };
  return { isError: true, text: `Runner "${runner}" is not enabled. Enabled runners: ${catalog.runners.join(', ') || '(none)'}.` };
}

/** The enabled runners a planner is not offered, as the reasons it is told; nothing when every one is. */
function notOffered(catalog: TaskQueryCatalog): { notOffered?: string[] } {
  return catalog.withheld?.length ? { notOffered: catalog.withheld.map((w) => w.reason) } : {};
}

