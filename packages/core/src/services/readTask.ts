import { flattenTasks, type Task } from '../models/Task';
import type { TaskLogEvent } from '../models/TaskLog';
import { voidsReport } from '../models/settleFromLog';
import type { TaskNumbers } from './TaskNumbers';
import { artifactLines, byGoneId, findingLines, goneRefText, handoffFrom, handoffLines, nodeText, openingLines, parseFindingRef, parseListingPage, parsePlanPath, readableTaskIds, removedAttempt, resolveWrittenRef, wordsFrom, type HandoffDigest, type HandoffLogs, type HandoffTaskName, type StoredHandoff } from '../models/Handoff';
import type { McpToolReply, ReadTaskArgs } from './mcp/tools';
import { listed } from './harness/ordewellBinding';
import type { CarriedHandoff } from './promptAugment';
import { restOfSubtree, subtreeListing, withStillOpen, type NodePlan, type Subtree } from './Subtree';
import { taskRefOf, titledTaskRefOf } from './TaskRefs';

/** The session's saved task logs, as `read` reads them (ADR-0018, P1). */
export interface TaskLogReader {
  /** The attempts of a task that have a saved log, oldest first. */
  attempts(taskId: string): number[];
  events(taskId: string, attempt: number): readonly TaskLogEvent[];
  /** The patch a read-only attempt saved beside its log (ADR-0050), or undefined when it kept none. */
  patch?(taskId: string, attempt: number): Buffer | undefined;
}

/** The attempt a read that names none reads: the latest, but a delegated task's report outlasts the attempt of a repair (ADR-0057 R2). */
export function handoffAttempt(task: Task | undefined, attempts: readonly number[]): number | undefined {
  const report = task?.type === 'delegated' ? task.handoff?.attempt : undefined;
  return report !== undefined && attempts.includes(report) ? report : attempts.at(-1);
}

/** The saved logs as a reference is pinned against (ADR-0057 R1). */
export function handoffLogs(log: Pick<TaskLogReader, 'attempts' | 'events'>): HandoffLogs {
  return {
    attempts: (taskId) => log.attempts(taskId),
    handoff: (taskId, attempt) => loggedHandoff(log.events(taskId, attempt)),
  };
}

/** Where a `read` lands: a plan, what the reader may read of it, and how that plan's tasks are named to it. */
interface ReadScope {
  plan: readonly Task[];
  log: TaskLogReader;
  readable: ReadonlySet<string>;
  /** The reader's plan names its own tasks; a plan below names them with its path. */
  path: string;
  subtree: Subtree | null;
  /** What the reader's first message carried, while its context holds it. */
  carried?: ReadonlyMap<string, CarriedHandoff>;
  /** The numbers the plan gave, read only where a reference names no task of it. */
  numbers?: () => TaskNumbers | undefined;
}

/**
 * A `read` call (ADR-0047): the whole handoff of one attempt of a task, from
 * that attempt's log, with its report only when asked. A task reads only what
 * is in its readable set, so the plan's own graph scopes what one task learns
 * of another's work, and `readerId` absent is a planner, which reads its whole
 * plan. It reads a handoff and nothing else: no transcript, no tool calls, no
 * output. A pinned reference pasted as `task`, `#4@2/F3`, reads the attempt it
 * names (ADR-0057 R1), of a task since removed too, when a handoff the reader
 * may read cites it; one with no attempt reads the newest such attempt. One
 * with a path, `3/2:#4@2/F3`, reads a plan below, as a delegated task's report
 * shows it, within what `subtree` reaches. What `carried` says the reader
 * holds already is left out unless it asks for the `whole`.
 */
export function readTask(args: ReadTaskArgs, readerId: string | undefined, plan: readonly Task[], log: TaskLogReader, subtree: Subtree | null = null, numbers?: TaskNumbers, carried?: ReadonlyMap<string, CarriedHandoff>): McpToolReply {
  const text = String(args.task);
  const readable = readerId === undefined ? new Set(flattenTasks(plan).map((t) => t.id)) : readableTaskIds(plan, readerId);
  const across = subtree && !resolveWrittenRef(plan, text) ? parsePlanPath(text) : undefined;
  if (across) {
    const lower = subtree?.at(across.path);
    if (!lower) return { isError: true, text: subtree?.unclear(across.path) ?? `${JSON.stringify(text)} names no plan below this one that you may read.` };
    return readIn({ ...args, task: across.rest }, belowScope(lower, subtree, across.path === lower.node));
  }
  return readIn(args, { plan, log, readable, path: '', subtree, numbers: () => numbers, ...(carried ? { carried } : {}) });
}

/** `whole`: the reader wrote the path from the root, as one that could name two plans has to be, so what it reads next is named so too. */
function belowScope({ node, tasks, logs, numbers }: NodePlan, subtree: Subtree | null, whole: boolean): ReadScope {
  return { plan: tasks, log: logs, readable: new Set(flattenTasks(tasks).map((t) => t.id)), path: `${whole ? node : nodeText(node)}:`, subtree, ...(numbers ? { numbers } : {}) };
}

function readIn(args: ReadTaskArgs, scope: ReadScope): McpToolReply {
  const { plan, log, readable, path } = scope;
  const page = resolveWrittenRef(plan, String(args.task)) ? undefined : parseListingPage(String(args.task));
  const task = page?.rest ?? String(args.task);
  const written = resolveWrittenRef(plan, task);
  if (!written) return readRemoved({ ...args, task }, scope, page?.from) ?? { isError: true, text: goneRefText(scope.numbers?.(), plan, task) ?? `${JSON.stringify(String(args.task))} names no task in the plan: give its "#order", its id or its title.` };
  const target = written.task;
  const named = (id: string) => { const name = titledTaskRefOf(plan, id) ?? id; return `${path}${name}`; };
  const name = named(target.id);
  if (!readable.has(target.id)) {
    const allowed = flattenTasks(plan).filter((t) => readable.has(t.id)).map((t) => named(t.id));
    return { isError: true, text: `${name} is not a task this one may read. It may read itself, the tasks it depends on, directly or not, and the other tasks of its loop: ${listed(allowed)}.` };
  }
  const attempts = log.attempts(target.id);
  const latest = attempts.at(-1);
  const asked = args.attempt ?? written.attempt;
  // A forked session has the plan's digests and none of the logs behind them, so a digest answers for the attempt it is from.
  const digested = asked !== undefined && target.handoff !== undefined && (target.handoff.attempt ?? latest) === asked;
  if (asked !== undefined && !attempts.includes(asked) && !digested) {
    return { isError: true, text: `${name} has no saved attempt ${asked}: ${attempts.length > 0 ? `its saved attempts are ${listed(attempts.map(String))}` : 'it has none'}.` };
  }
  const attempt = asked ?? handoffAttempt(target, attempts);
  const of = `attempt ${attempt} of ${attempts.length}`;
  const taskName = namesIn(scope);
  const logged = attempt === undefined ? undefined : loggedHandoff(log.events(target.id, attempt));
  const at = `${taskName(target.id)}@${attempt}`;
  if (page) return listingPage(logged, `${name}, ${of}`, at, page.from, scope);
  if (logged) {
    const whole = wholeHandoff(logged, `${name}, ${of}`, at, args, scope);
    const held = args.whole === true ? undefined : scope.carried?.get(target.id);
    const rest = held && held.attempt === attempt ? uncarried(logged, held.text, `${name}, ${of}`, args, taskName) : undefined;
    return rest !== undefined && rest.length < whole.text.length ? { text: rest } : whole;
  }
  // A running attempt's handoff is still to come, and an old one read as if it were current misleads.
  const earlier = asked === undefined && !target.handoff && target.status !== 'in_progress' ? earlierHandoff(target, attempts, attempt, scope) : undefined;
  if (earlier) return earlier(args);
  // What the plan keeps is one attempt's, so it stands in for no other.
  if (attempt !== latest && !digested) return { text: `${name} has no handoff from ${of}: it ended without a task_complete call, or ran before handoffs.` };
  if (target.handoff && (asked === undefined || digested)) return { text: [`${name}: no saved log of this session holds its handoff, so this is what the plan keeps of it.`, '', handoffFrom(target.handoff, name), ...digestLines(target.handoff, taskName)].join('\n') };
  return { text: noHandoff(target, name, attempt === undefined ? undefined : of) };
}

/**
 * The newest handoff an earlier attempt left, read where the latest ended with
 * none: cut off by a stop, or retried and then skipped. A skipped or failed
 * task's last words stay readable, said to be from that attempt (ADR-0047).
 */
function earlierHandoff(target: Task, attempts: readonly number[], latest: number | undefined, scope: ReadScope): ((args: ReadTaskArgs) => McpToolReply) | undefined {
  const found = attempts.filter((a) => latest === undefined || a < latest).reverse()
    .map((a) => ({ a, handoff: loggedHandoff(scope.log.events(target.id, a)) }))
    .find((e) => e.handoff !== undefined);
  if (!found?.handoff || latest === undefined) return undefined;
  const { a, handoff } = found;
  const name = `${scope.path}${titledTaskRefOf(scope.plan, target.id) ?? target.id}`;
  return (args) => {
    const read = wholeHandoff(handoff, `${name}, attempt ${a} of ${attempts.length}`, `${namesIn(scope)(target.id)}@${a}`, args, scope);
    return { text: `Its attempt ${latest} left no handoff, so this is the newest handoff it has.\n\n${read.text}` };
  };
}

/** A read of a removed task, reached by citation ({@link removedAttempt}); a reader with none is told what any unknown reference is told. */
function readRemoved(args: ReadTaskArgs, scope: ReadScope, from?: number): McpToolReply | undefined {
  const { plan, log, readable, path } = scope;
  const pin = removedAttempt(plan, readable, handoffLogs(log), byGoneId(scope.numbers?.(), plan, String(args.task)), args.attempt);
  if (!pin) return undefined;
  const handoff = loggedHandoff(log.events(pin.taskId, pin.attempt));
  const name = `${path}${pin.taskId}, removed from the plan`;
  const of = `attempt ${pin.attempt} of ${log.attempts(pin.taskId).length}`;
  const at = `${path}${pin.taskId}@${pin.attempt}`;
  if (from !== undefined) return listingPage(handoff, `${name}, ${of}`, at, from, scope);
  if (!handoff) return { text: `${name}, has no handoff from ${of}: it ended without a task_complete call, or ran before handoffs.` };
  return wholeHandoff(handoff, `${name}, ${of}`, at, args, scope);
}

/** How a plan's tasks are named to its reader. */
function namesIn({ plan, path }: ReadScope): HandoffTaskName {
  return (id) => { const ref = taskRefOf(plan, id); return ref && `${path}${ref}`; };
}

/** A logged handoff as a read gives it, what a report left out after it. `at` is the attempt as this reader names it, which is how it asks for more. */
function wholeHandoff(handoff: StoredHandoff, of: string, at: string, args: ReadTaskArgs, scope: ReadScope): McpToolReply {
  const { subtree } = handoff;
  const shown = subtree ? { ...handoff, subtree: withStillOpen(subtree, scope.subtree) } : handoff;
  const lines = storedLines(shown, args.include_report === true, namesIn(scope), { at, asked: parseFindingRef(String(args.task)).finding });
  return { text: [handoffFrom(handoff, of), '', ...lines, ...(shown.subtree ? restOfSubtree(shown.subtree, scope.subtree, at) : [])].join('\n') };
}

/**
 * A handoff without what its reader's first message carried, `held`, and a line
 * saying where that is (ADR-0047). A part is left out only where `held` has it
 * word for word, so the two together always hold the whole. Undefined where
 * `held` lacks the opening, and for a delegated task's report, whose order and
 * counts are read as one.
 */
function uncarried(handoff: StoredHandoff, held: string, of: string, args: ReadTaskArgs, taskName: HandoffTaskName): string | undefined {
  const has = (lines: readonly string[]) => `\n${held}\n`.includes(`\n${lines.join('\n')}\n`);
  if (handoff.subtree || handoff.held || !has(openingLines(handoff))) return undefined;
  const findings = handoff.findings.filter((finding) => !has(findingLines(finding, taskName)));
  const artifacts = artifactLines(handoff, taskName);
  const missing = { ...handoff, findings, findingCount: findings.length, artifacts: has(artifacts) ? [] : handoff.artifacts, commit: undefined, outcome: undefined, summary: '' };
  const below = findings.length > 0 || missing.artifacts?.length || (args.include_report === true && handoff.report);
  const rest = below ? 'What is not below' : handoff.report ? 'All but its report' : 'All of it';
  return [
    handoffFrom(handoff, of),
    `(${rest} is in your first message, under "Prior task outputs". If you no longer hold that, call read again with whole: true.)`,
    // Its first line is the opening's, empty here.
    ...storedLines(missing, args.include_report === true, taskName).slice(1),
  ].join('\n');
}

/** A page of what a report left out, and no more: the handoff has been read already (ADR-0057 R2). */
function listingPage(handoff: StoredHandoff | undefined, of: string, at: string, from: number, { subtree }: ReadScope): McpToolReply {
  if (!handoff?.subtree) return { isError: true, text: `${of}: no report of a subtree here to list.` };
  return { text: [handoffFrom(handoff, of), ...subtreeListing(handoff.subtree, subtree, at, from)].join('\n') };
}

/**
 * The handoff an attempt ended with: the last one its log holds, or, where its
 * turn never closed, the one a report it was told was recorded carries, if no
 * later turn or message voided it (ADR-0081).
 */
export function loggedHandoff(events: readonly TaskLogEvent[]): StoredHandoff | undefined {
  let handoff: StoredHandoff | undefined;
  let reported: StoredHandoff | undefined;
  for (const event of events) {
    if (event.type === 'handoff') handoff = event.handoff;
    else if (event.type === 'reported') reported = event.handoff;
    else if (voidsReport(event)) reported = undefined;
  }
  return handoff ?? reported;
}

/** A logged handoff whole, its report only when asked for and otherwise named, so the reader knows to ask. */
function storedLines(handoff: StoredHandoff, includeReport: boolean, taskName: HandoffTaskName, asking: Parameters<typeof handoffLines>[2] = {}): string[] {
  const { report, ...rest } = handoff;
  const lines = handoffLines(includeReport ? handoff : rest, taskName, asking);
  if (!report || includeReport) return lines;
  return [...lines, '', `It also wrote a report of ${report.length} characters, left out here: call read again with include_report: true to read it.`];
}

/** The plan's digest, saying what it does not hold rather than pointing at a log there is not. */
function digestLines(digest: HandoffDigest, taskName: HandoffTaskName): string[] {
  const more = digest.findingCount - digest.findings.length;
  const lines = handoffLines({ ...digest, findingCount: digest.findings.length }, taskName);
  return more > 0 ? [...lines, '', `Its other ${more} finding${more === 1 ? '' : 's'}, and any report, were not kept in the plan.`] : lines;
}

/**
 * A task with no handoff to read: one still running, or saved before
 * handoffs, whose output summary's report is what it said it did. The end
 * of its output is not a handoff, so it is not read.
 */
function noHandoff(task: Task, name: string, attempt: string | undefined): string {
  const why = task.status === 'in_progress' ? 'it is still running'
    : attempt ? 'it ended without a task_complete call, or ran before handoffs'
    : 'no attempt of it has ended with one';
  const said = `${name} has no handoff ${attempt ? `from ${attempt}` : 'yet'}: ${why}.`;
  const { reviewReason, report } = task.outputSummary ?? {};
  if (!reviewReason && !report) return said;
  return [
    said,
    '',
    wordsFrom('Output summary, as the plan keeps it,', name),
    ...(reviewReason ? [`Review: ${reviewReason}`] : []),
    ...(report ? ['Report:', report] : []),
  ].join('\n');
}
