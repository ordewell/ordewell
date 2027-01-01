import { statusName, AFTER_ALL, AFTER_ALL_TEXT, coveredSession, formatElapsed, formatTokenCount, PLAN_FIELDS, runnerLabel, scriptTaskText, sessionFingerprint, SUPERVISOR_LEVEL_LABEL, UnreadableSessionError, walkPlan, type LegacyPlanState, type PlanField, type RunSettings, type SerializedConversationMessage, type SessionData, type SessionPlannerChoice, type SessionResponse, type Task } from '@ordewell/core';
import { taskTypeOf } from '../tui/taskAssignment';
import { graphemes, visibleRequest, width } from '../tui/ansi';
import { allTasksOf } from '../utils/tasks';

/**
 * A plan as a person who has no screen but this one approves it (ADR-0035): all
 * of what each task would run with, as text and as JSON.
 *
 * The words in it are a model's, and the text goes to a terminal, a CI log or a
 * Markdown page. So nothing of a model's stands at the margin: Ordewell's own
 * headings do, and what a task says is an indented block below its heading,
 * which Markdown takes for code and formats none of, each line of it behind a
 * bar. What a reader could not see is written as its code point.
 *
 * What it shows is read from the session's file once, and its fingerprint is
 * made of that same reading (ADR-0092): a person approves the fingerprint for
 * what stands beside it, so all it covers is here, and nothing the daemon says
 * otherwise.
 */
export interface FullPlan {
  sessionId: string;
  /** What `ordewell sessions take-over --approved` takes; null where the session has no file that gives one. */
  fingerprint: string | null;
  goal: string;
  /** Whether a run has approved it already. */
  approved: boolean;
  /** The planner has replied with no plan yet: it waits for an answer, `ordewell plan --reply`. */
  awaitsAnswer: boolean;
  /** What the planner said last, to the user's last message. */
  message: string;
  /** What a run goes by beside the tasks. */
  carries: Carried;
  tasks: FullTask[];
  /** What Ordewell says of the plan just made, such as a skill it did not find. */
  notes: string[];
}

/** The rest of a session, as its file holds it. */
export interface Carried {
  planner: SessionPlannerChoice | null;
  /** The runners its planner may give tasks to; null where the session keeps no list of its own. */
  enabledRunners: string[] | null;
  /** Null on a plan that was never started: the machine that runs it decides. */
  runSettings: RunSettings | null;
  /** The numbers of the tasks approved to run already. */
  approvedTasks: string[];
  /** How much its planner goes on with; the words are in {@link session}. */
  messages: number;
  unsentMessages: number;
  decisions: number;
  requirements: boolean;
  /** Every field of the saved plan the fingerprint covers but its tasks, as the file has it: conversation, unsent messages, decisions and settings among them. */
  session: Record<string, unknown>;
}

/** Every field of a task that says what the plan runs, under the names `ordewell status --json` gives them, with the numbers a person knows tasks by. */
export type FullTask = { number: string; status: Task['status']; waitsFor: string[]; subtasks: FullTask[]; /** What else the file says of it, which is how a run went as a rule. */ other?: Record<string, unknown> } & Partial<Omit<Pick<Task, PlanField>, 'subtasks'>>;

/** Tasks by id, as this plan numbers them. */
type Numbers = ReadonlyMap<string, string>;

type Dialogue = readonly Pick<SerializedConversationMessage, 'role' | 'content' | 'kind'>[];

/** What the planner said to the user's last message, less the lines Ordewell writes among it; empty when it only acted. */
export function plannerWords(history: Dialogue): string {
  const asked = history.map((entry) => entry.role === 'user' && !entry.kind).lastIndexOf(true);
  return history.slice(asked + 1).filter((entry) => entry.role === 'assistant' && !entry.kind).map((entry) => entry.content).join('\n\n');
}

/** `saved` is the session as its file holds it; without it, or where it gives no fingerprint, the plan is the daemon's. */
export function fullPlan({ meta, plan, conversation }: Pick<SessionResponse, 'meta' | 'plan' | 'conversation'>, saved?: SessionData, notes: string[] = []): FullPlan {
  const covered = saved && coveredBy(saved);
  const tasks = covered?.plan.tasks ?? allTasksOf(plan as unknown as Record<string, unknown>);
  const numbers: Numbers = new Map([...walkPlan(tasks)].map(({ task, label }) => [task.id, label]));
  const history = entries<SerializedConversationMessage>(covered ? covered.plan.conversationHistory : conversation?.conversationHistory);
  const awaitsAnswer = history.length > 0 && !history.some((entry) => entry.kind === 'plan_generated');
  return {
    sessionId: meta.id, fingerprint: covered?.fingerprint ?? null, goal: covered?.goal ?? meta.goal, approved: (covered?.plan ?? plan as { approved?: boolean }).approved === true,
    awaitsAnswer, message: plannerWords(history), carries: carried(covered?.plan, numbers), tasks: tasks.map((task) => fullTask(task, numbers)), notes,
  };
}

/** What a fingerprint covers, with it; undefined for a file whose parts cannot be told apart, which no fingerprint is given for. */
function coveredBy(saved: SessionData): { fingerprint: string; goal: string; plan: LegacyPlanState } | undefined {
  try {
    const { goal, plan } = coveredSession(saved);
    return { fingerprint: sessionFingerprint(saved).fingerprint, goal, plan };
  } catch (err) {
    if (err instanceof UnreadableSessionError) return undefined;
    throw err;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The entries of a list that are any: a file anyone wrote may hold others. */
const entries = <T>(list: readonly T[] | undefined): T[] => (list ?? []).filter(isRecord) as T[];

function carried(saved: LegacyPlanState | undefined, numbers: Numbers): Carried {
  const session = Object.fromEntries(Object.entries(saved ?? {}).filter(([field]) => field !== 'tasks'));
  return {
    planner: saved?.planner ?? null,
    enabledRunners: saved?.enabledRunners ?? null,
    runSettings: saved?.runSettings ?? null,
    approvedTasks: (saved?.approvedTasks ?? []).map((id) => numbers.get(id) ?? id),
    messages: saved?.conversationHistory?.length ?? 0,
    unsentMessages: (saved?.pendingTurns?.length ?? 0) + (saved?.queuedMessages?.length ?? 0),
    decisions: saved?.decisionRecord?.length ?? 0,
    requirements: !!saved?.prdMarkdown,
    session,
  };
}

/** What a task's block says itself, beside the fields of {@link PLAN_FIELDS}. */
const SAID_OF_TASK: ReadonlySet<string> = new Set([...PLAN_FIELDS, 'status']);

function fullTask(task: Task, numbers: Numbers): FullTask {
  const fields = Object.fromEntries(PLAN_FIELDS.flatMap((field) => (task[field] === undefined ? [] : [[field, task[field]]])));
  const other = Object.entries(task).filter(([field, value]) => !SAID_OF_TASK.has(field) && value !== undefined);
  return {
    number: numbers.get(task.id) ?? '',
    status: task.status,
    waitsFor: (task.dependencies ?? []).map((id) => (id === AFTER_ALL ? id : numbers.get(id) ?? id)),
    ...fields,
    type: taskTypeOf(task.type),
    subtasks: (task.subtasks ?? []).map((sub) => fullTask(sub, numbers)),
    ...(other.length > 0 ? { other: Object.fromEntries(other) } : {}),
  };
}

/**
 * The bracket of a CI log's command: GitHub Actions and Azure Pipelines act on
 * `##[…]` and `##vso[…]` anywhere in a line, and one can mask a word of a
 * script in the log or drop the rest of its line.
 */
const LOG_COMMAND = /(?<=##\w*)\[/g;

/** Everything but a line break that a terminal or a CI log acts on or a reader cannot see. */
const UNSEEN = new RegExp(`(?!\\n)[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}]|${LOG_COMMAND.source}`, 'gu');

/** A model's text as the plan shows it: what a reader could not see, or a log would act on, as its code point. */
const shown = (text: string): string => visibleRequest(text).replace(LOG_COMMAND, '<U+005B>');

/** `value` as JSON that is safe to print too: what a terminal or a CI log would act on is escaped, so it parses back to the same text. */
export function safeJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(UNSEEN, (char) => char.split('').map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));
}

/** One line of a task: a label with its value, or a label with a text of many lines under it. */
type Detail = [label: string, value: string] | [label: string, text: string, block: true];

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
const listed = (items: readonly string[] | undefined): string => (items ?? []).join(', ');
const when = (yes: unknown, detail: Detail): Detail[] => (yes ? [detail] : []);
const numbered = (ids: readonly string[], numbers: Numbers): string => ids.map((id) => numbers.get(id) ?? id).join(', ');

/**
 * What the text says of each field, in the order it says it. A field added to
 * the plan's fails to compile until it has a line here, or null for one that
 * changes nothing a reader approves; the JSON has every one.
 */
const DETAILS: Record<PlanField, ((task: FullTask, numbers: Numbers) => Detail[]) | null> = {
  title: ({ title }) => [['Title', title ?? '']],
  type: null,
  assignedRunner: ({ type, assignedRunner }) => {
    if (type === 'user') return [['Agent', 'none: a person does it']];
    if (type === 'script') return [['Agent', 'none: Ordewell runs its commands']];
    if (type === 'delegated') return [['Agent', 'a subplanner, which makes a plan of its own that is not shown here']];
    return [['Agent', assignedRunner ? runnerLabel(assignedRunner) : 'not chosen']];
  },
  assignedModel: ({ type, assignedModel: model }) => (type !== 'ai' ? [] : [
    ['Model', !model ? 'the agent\'s own default' : model.modelLabel === model.modelId ? model.modelId : `${model.modelLabel} (${model.modelId})`],
    ...when(model?.thinkingEffort, ['Effort', model?.thinkingEffort ?? '']),
  ]),
  taskMode: ({ type, taskMode, taskModeSource }) => (type !== 'ai' || !taskMode ? [] : [['Mode', `${taskMode}${taskModeSource === 'default' ? ', or what the autonomy level gives as it starts' : ''}`]]),
  taskModeSource: null,
  // A subtask is held to what its parent waits for too (ADR-0034).
  dependencies: ({ number, waitsFor }) => [['Waits for', [
    ...waitsFor.map((one) => (one === AFTER_ALL ? AFTER_ALL_TEXT : one)),
    ...(number.includes('.') ? [`what task ${number.replace(/\.[^.]*$/, '')} waits for`] : []),
  ].join(', ') || 'nothing']],
  subtasks: ({ subtasks }) => when(subtasks.length, ['Subtasks', listed(subtasks.map(({ number }) => number))]),
  ops: ({ ops }) => when(ops, ['Runs in', 'your checkout, once the work it depends on is merged']),
  outsideCheckout: ({ type, outsideCheckout, readOnly }) => when(type === 'script', ['Runs in', readOnly ? 'a throwaway copy of your repository'
    : outsideCheckout ? 'a folder of its own, outside your checkout' : 'your checkout, once the work it depends on is merged']),
  readOnly: ({ readOnly }) => when(readOnly, ['Read-only', 'yes: it lands nothing']),
  research: ({ research }) => when(research, ['Research', 'read-only: its report goes back to the planner']),
  repos: ({ repos }) => when(repos?.length, ['May write in', listed(repos)]),
  autonomy: null,
  sliceType: ({ sliceType, autonomy }) => when(sliceType === 'HITL' || autonomy === 'HITL', ['Needs a person', 'yes']),
  loop: ({ loop }, numbers) => (loop ? [['If it fails', `${numbered(loop.body, numbers)} run, then it runs again, at most ${loop.maxRounds} times in all`]] : []),
  replaces: ({ replaces }, numbers) => when(replaces?.length, ['Redoes', numbered(replaces ?? [], numbers)]),
  skills: ({ skills }) => when(skills?.length, ['Skills', listed(skills)]),
  attachments: ({ attachments }) => when(attachments?.length, ['Files', listed(attachments?.map(({ name }) => name))]),
  budget: ({ budget }) => [
    ...when(budget?.tokens !== undefined, ['Budget', `${formatTokenCount(budget?.tokens ?? 0)} tokens`]),
    ...when(budget?.wallClockMs !== undefined, ['Time limit', formatElapsed(budget?.wallClockMs ?? 0)]),
  ],
  grants: ({ grants }) => when(grants, ['Allowed', listed(grants) || 'nothing more']),
  protectedPaths: ({ protectedPaths }) => when(protectedPaths?.length, ['Protected paths', listed(protectedPaths)]),
  scope: ({ scope }) => [
    ...when(scope?.paths?.length, ['Works on', listed(scope?.paths)]),
    ...when(scope?.provides?.length, ['Provides', listed(scope?.provides)]),
    ...when(scope?.consumes?.length, ['Uses', listed(scope?.consumes)]),
  ],
  description: ({ title, description, prompt, goal }) => when(description && ![title, prompt, goal].includes(description), ['Description', description ?? '', true]),
  goal: ({ goal }) => when(goal, ['Goal', goal ?? '', true]),
  prompt: ({ type, prompt }) => (type === 'ai' || prompt ? [['Brief', prompt || 'none', true]] : []),
  userSteps: ({ userSteps }) => when(userSteps?.length, ['Steps', (userSteps ?? []).map(({ order, instruction }) => `${order}. ${instruction}`).join('\n'), true]),
  script: ({ type, ...task }) => (type === 'script' ? [['Script', scriptTaskText({ type, ...task }), true]] : []),
  // Both said with the script.
  commands: null,
  timeoutMs: null,
  // The heading's number.
  id: null,
  order: null,
  // References into the planning, which no runner is given anything by.
  userStoriesCovered: null,
  mergedSlices: null,
};

/** Fields the text leaves out where it does not say them: the numbers, what the title or the heading says, and the usual answer. */
const LEFT_TO_JSON: ReadonlySet<PlanField> = new Set<PlanField>(['id', 'order', 'type', 'title', 'description', 'autonomy', 'sliceType', 'taskModeSource', 'dependencies', 'subtasks']);

/** The fields of a task that no line of its block says, such as a script on a task that runs none: covered by the fingerprint, so said. */
function unsaid(task: FullTask, said: (field: PlanField) => boolean): string[] {
  // The script's block says all three; a person's step is given the usual mode, which nothing reads.
  const usual: readonly PlanField[] = task.type === 'script' ? ['commands', 'timeoutMs', 'script'] : task.type === 'user' && task.taskMode === 'build' ? ['taskMode'] : [];
  const silent = PLAN_FIELDS.filter((field) => {
    const value: unknown = task[field as keyof FullTask];
    return !LEFT_TO_JSON.has(field) && !usual.includes(field) && !said(field) && !!value && !(Array.isArray(value) && value.length === 0);
  });
  return [...unnamed(Object.fromEntries(silent.map((field) => [field, task[field as keyof FullTask]])), []), ...unnamed(task.other, [])];
}

const onOff = (on: boolean): string => (on ? 'on' : 'off');

const plainText = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value) ?? '');

/** The fields of `value` that no line names, so that none is covered and not shown. */
function unnamed(value: unknown, named: readonly string[]): string[] {
  const rest = isRecord(value) ? Object.entries(value).filter(([field, held]) => held !== undefined && !named.includes(field)) : [];
  return rest.map(([field, held]) => `${JSON.stringify(field)}: ${JSON.stringify(held)}`);
}

/** What the text says of {@link Carried}. */
function carriedDetails({ planner, enabledRunners, runSettings: run, approvedTasks, messages, unsentMessages, decisions, requirements, session }: Carried): Detail[] {
  return [
    ['Planner', planner ? [runnerLabel(planner.provider), planner.model ?? 'its own default model', ...(planner.effort ? [`effort ${planner.effort}`] : []), ...unnamed(planner, ['provider', 'model', 'effort'])].join(', ') : 'the default of the machine that opens it'],
    ['Runners', enabledRunners ? listed(enabledRunners.map(runnerLabel)) || 'none' : 'the default of the machine that opens it'],
    ['Run settings', run ? [
      `supervisor ${SUPERVISOR_LEVEL_LABEL[run.supervisorLevel ?? 'off'] ?? String(run.supervisorLevel)}`,
      `automatic merging ${onOff(run.mergeAtGatesAutomatically)}`,
      ...(run.supervisorRetryLimit !== undefined ? [`${run.supervisorRetryLimit} supervisor retries a task`] : []),
      ...(run.wakeUpReadBudget !== undefined ? [`${run.wakeUpReadBudget} supervisor reads a wake-up`] : []),
      ...(run.unsupervised ? [`unsupervised: ${run.unsupervised}`] : []),
      ...unnamed(run, ['supervisorLevel', 'mergeAtGatesAutomatically', 'supervisorRetryLimit', 'wakeUpReadBudget', 'unsupervised']),
    ].join(', ') : 'none yet: the machine that runs it decides'],
    ['Approved', approvedTasks.length > 0 ? `tasks ${approvedTasks.join(', ')}` : session.approved === true ? 'the plan, naming no task' : 'nothing yet'],
    ['Conversation', `${messages} message${messages === 1 ? '' : 's'}, which the planner goes on with`],
    ...when(unsentMessages > 0, ['Unsent', `${unsentMessages} waiting for the planner's next turn`]),
    ...when(decisions > 0, ['Decisions', `${decisions} in the planner's record`]),
    ...when(requirements, ['Requirements', 'a document the planner wrote']),
  ];
}

/** The fields of the saved plan that have lines of their own, above the tasks or in {@link wordsOf}. */
const SAID_OF_PLAN = ['planner', 'enabledRunners', 'runSettings', 'approved', 'approvedTasks', 'conversationHistory', 'pendingTurns', 'queuedMessages', 'decisionRecord', 'prdMarkdown'];

/** The words the planner goes on with, whole: at supervisor level Act it starts work on them (ADR-0092). */
function wordsOf({ session }: Carried): [heading: string, details: Detail[]][] {
  const { conversationHistory, pendingTurns, queuedMessages, decisionRecord, prdMarkdown } = session;
  const list = (value: unknown, one: string, words: string, about: readonly string[]): Detail[] => (Array.isArray(value) ? value : []).flatMap((entry: unknown, i): Detail[] => {
    if (!isRecord(entry)) return [[`${one} ${i + 1}`, plainText(entry)]];
    const more = unnamed(entry, [words, ...about]);
    return [
      [`${one} ${i + 1}`, about.flatMap((field) => (entry[field] === undefined ? [] : [plainText(entry[field])])).join(', ')],
      ...when(entry[words] !== undefined, ['Text', plainText(entry[words]), true]),
      ...when(more.length, ['With it', more.join('\n'), true]),
    ];
  });
  const also = unnamed(session, SAID_OF_PLAN);
  const sections: [string, Detail[]][] = [
    ['Decisions', list(decisionRecord, 'Entry', 'text', ['id', 'kind'])],
    ['Requirements', when(prdMarkdown, ['Requirements', plainText(prdMarkdown), true])],
    ['Unsent messages', [...list(pendingTurns, 'Message', 'text', ['source', 'timestamp']), ...list(queuedMessages, 'Queued', 'text', ['timestamp'])]],
    ['Conversation', list(conversationHistory, 'Message', 'content', ['role', 'kind', 'timestamp'])],
    ['What else the session file holds', when(also.length, ['Fields', also.join('\n'), true])],
  ];
  return sections.filter(([, details]) => details.length > 0);
}

const KINDS: Record<Task['type'], string> = { ai: 'agent task', user: 'manual task', script: 'script', delegated: 'subplanner' };

/** Where a task's block stands, and where a text of its own does. */
const INDENT = '    ';
const BAR = `${INDENT}  | `;

/** `text` behind the bar, for words of a model printed beside a plan: no line of it reads as one of Ordewell's. */
export function barred(text: string, columns?: number): string {
  return textLines(text, BAR, BAR, columns).join('\n');
}

const textLines = (text: string, first: string, rest: string, columns?: number): string[] => shown(text).split('\n').flatMap((line, i) => broken(line, i === 0 ? first : rest, rest, columns));

/**
 * The plan as text. `columns` is the terminal's width, when one shows it: a line
 * longer than that is broken here and goes on behind the same bar, since where
 * the terminal breaks it, the rest would start at the margin as Ordewell's own
 * lines do.
 */
export function fullPlanText(plan: FullPlan, columns?: number): string {
  const every: FullTask[] = plan.tasks.flatMap(function below(task: FullTask): FullTask[] { return [task, ...task.subtasks.flatMap(below)]; });
  const numbers: Numbers = new Map(every.map((task) => [task.id ?? '', task.number]));
  const lines = (text: string, first: string, rest: string): string[] => textLines(text, first, rest, columns);
  const block = (details: Detail[]): string[] => {
    const pad = details.reduce((most, [label, , text]) => (text ? most : Math.max(most, label.length)), 0) + 2;
    return details.flatMap(([label, value, text]) => (text
      ? [`${INDENT}${label}:`, ...lines(value, BAR, BAR)]
      : lines(oneLine(value), `${INDENT}${`${label}:`.padEnd(pad)}`, `${INDENT}${' '.repeat(pad)}`)));
  };
  return [
    `# Plan: ${every.length} task${every.length === 1 ? '' : 's'}`,
    '',
    `Session: ${plan.sessionId}`,
    `Fingerprint: ${plan.fingerprint ?? 'none, as this session has no saved file one can be made from'}`,
    '',
    `${INDENT}Goal:`,
    ...lines(plan.goal, BAR, BAR),
    ...(plan.message || plan.awaitsAnswer ? ['', plan.awaitsAnswer ? '## The planner waits for an answer' : '## What the planner said last', '', ...lines(plan.message, BAR, BAR)] : []),
    '',
    '## What the session carries',
    '',
    ...block(carriedDetails(plan.carries)),
    ...every.flatMap((task) => {
      const detailsOf = (field: PlanField): Detail[] => DETAILS[field]?.(task, numbers) ?? [];
      const also = unsaid(task, (field) => detailsOf(field).length > 0);
      // One that ran, or is said to have, does not run again as it stands.
      const ran: Detail[] = when(task.status !== 'pending' && task.status !== 'approved', ['Status', statusName(task).replace('_', ' ')]);
      return ['', `## Task ${task.number}: ${KINDS[task.type ?? 'ai']}`, '', ...block([...ran, ...(Object.keys(DETAILS) as PlanField[]).flatMap(detailsOf), ...when(also.length, ['Also', also.join(', ')])])];
    }),
    ...wordsOf(plan.carries).flatMap(([heading, details]) => ['', `## ${heading}`, '', ...block(details)]),
    ...(plan.notes.length > 0 ? ['', '## Notes', '', ...plan.notes.flatMap((note) => lines(note, BAR, BAR))] : []),
  ].join('\n');
}

/** `line` after `first`, on as many rows of `columns` as it takes, each further one after `rest`. */
function broken(line: string, first: string, rest: string, columns = Infinity): string[] {
  const rows = [first];
  let used = width(first);
  for (const char of graphemes(line)) {
    const cells = width(char);
    // A terminal too narrow for the bar still gets a character to a row.
    if (used + cells > columns && rows[rows.length - 1] !== rest) {
      rows.push(rest);
      used = width(rest);
    }
    rows[rows.length - 1] += char;
    used += cells;
  }
  return rows.map((row) => (row === rest ? row.trimEnd() : row));
}
