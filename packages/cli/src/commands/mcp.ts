import { isAbsolute } from 'path';
import { statusName } from '@ordewell/core';
import {
  RUNNER_MARKER_VARIABLE, RUNNER_PLAN_REFUSAL, callerAncestry, handoffLines, isolationViewOfPlan, mintSessionId, redactAgentText,
  resolveUserTaskRef, scriptTaskText, serveStdioMcp, taskOrderLabel, textHead,
  type CallerProcess, type IsolationHandoff, type McpPrompt, type McpTool, type McpToolReply, type SessionResponse, type Task,
} from '@ordewell/core';
import { ensureDaemonOwned, resolvePort } from '../daemon';
import { ApiClient } from '../apiClient';
import { cliVersion } from '../version';
import { allTasksOf, goneText, numbersOf } from '../utils';
import { sessionGoalPreview, sessionStatusWord } from '../utils/output';
import { chooseRunners } from './plan';
import { headlessPlannerRefusal, headlessSignedOut } from './shared';

/**
 * `ordewell mcp` (ADR-0083): Ordewell for any MCP client, over stdio. It is a
 * surface like `ordewell status`, a client of the daemon, and none of its
 * tools runs, approves or lands anything (S3).
 */

/** What the tools ask of the daemon: a fake stands in for it in tests. */
export type McpSurfaceApi = Pick<ApiClient, 'getSessions' | 'getSession' | 'getRunners' | 'startUnattendedPlanning'>;

export interface McpSurfaceContext {
  /** The daemon's client, started on the first call that needs it, so `initialize` never waits on a daemon. */
  api(): Promise<McpSurfaceApi>;
  /** This server runs under an Ordewell runner, whose marker its environment carries (ADR-0083 S4, layer 1). */
  insideRun?: boolean;
  /** The caller's process chain, which start_plan hands the daemon to judge (S4, layer 2). */
  ancestry?(): Promise<CallerProcess[]>;
  /** Where this runs: outside Windows an ancestry `ps` could not read is refused. */
  platform?: NodeJS.Platform;
  /** How often plan_status reads the session while it waits. */
  pollMs?: number;
}

/** The most one reply carries; a client puts every reply in its model's context. */
const REPLY_MAX_CHARS = 20_000;
const SESSIONS_LISTED = 50;
/** plan_status's longest wait: under the 60 seconds after which Claude Desktop and TypeScript-SDK clients drop a call. */
const WAIT_MAX_SECONDS = 45;
const WAIT_DEFAULT_SECONDS = 30;
const POLL_MS = 2_000;

type Args = Record<string, unknown>;

class Refusal extends Error {}

const WORKSPACE = { type: 'string', description: 'The absolute path of the project folder.' };
const SESSION = { type: 'string', description: 'A session id from list_sessions, or its last characters.' };

function workspaceOf(args: Args): string {
  const { workspace } = args;
  if (typeof workspace !== 'string' || !workspace.trim()) throw new Refusal('workspace is required: the absolute path of the project folder.');
  if (!isAbsolute(workspace)) throw new Refusal(`workspace must be an absolute path; got "${workspace}".`);
  return workspace;
}

function stringArg(args: Args, name: string): string | undefined {
  const value = args[name];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new Refusal(`${name} must be a string.`);
  return value.trim();
}

/** What a reply cut at its bound ends with, unless its tool names a narrower call. */
const CUT = `Cut at ${REPLY_MAX_CHARS} characters.`;

/** Redacted, then cut: a cut first could split a secret from the name that marks it (ADR-0061 C1). */
function bounded(lines: string[], cut = CUT): string {
  const text = redactAgentText(lines.join('\n'));
  if (text.length <= REPLY_MAX_CHARS) return text;
  const note = `\n[${cut}]`;
  return textHead(text, REPLY_MAX_CHARS - note.length) + note;
}

/** A reply's lines, and what its cut note says to ask for instead when it is cut. */
type Answered = string[] | { lines: string[]; cut: string };

type Answer = (context: McpSurfaceContext, workspace: string, args: Args, signal: AbortSignal) => Promise<Answered>;

/** A tool: every one takes the workspace and echoes it first. */
function tool(
  name: string,
  description: string,
  properties: Record<string, object>,
  required: string[],
  annotations: NonNullable<McpTool<McpSurfaceContext>['annotations']>,
  answer: Answer,
): McpTool<McpSurfaceContext> {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties: { workspace: WORKSPACE, ...properties }, required: ['workspace', ...required], additionalProperties: false },
    annotations,
    async call(context, args, { signal }): Promise<McpToolReply> {
      const given = (args ?? {}) as Args;
      let workspace: string | undefined;
      try {
        workspace = workspaceOf(given);
        for (const key of required) if (stringArg(given, key) === undefined) throw new Refusal(`${key} is required.`);
        const answered = await answer(context, workspace, given, signal);
        const { lines, cut } = Array.isArray(answered) ? { lines: answered, cut: undefined } : answered;
        return { text: bounded([`Workspace: ${workspace}`, ...lines], cut) };
      } catch (err) {
        // A daemon's error too: it may carry a secret or run long as any reply.
        const message = err instanceof Error ? err.message : String(err);
        return { text: bounded([...(workspace ? [`Workspace: ${workspace}`] : []), message]), isError: true };
      }
    },
  };
}

/** A read tool, which changes nothing. */
function readTool(
  name: string,
  description: string,
  properties: Record<string, object>,
  required: string[],
  read: (api: McpSurfaceApi, workspace: string, args: Args) => Promise<Answered>,
): McpTool<McpSurfaceContext> {
  return tool(name, description, properties, required, { readOnlyHint: true }, async (context, workspace, args) => read(await context.api(), workspace, args));
}

/** A session's id from itself or the tail `ordewell status` prints. */
async function sessionIdOf(api: McpSurfaceApi, workspace: string, given: string): Promise<string> {
  const listed = await api.getSessions(workspace);
  const exact = listed.find((s) => s.id === given);
  const tails = listed.filter((s) => s.id.endsWith(given));
  const id = exact?.id ?? (tails.length === 1 ? tails[0].id : undefined);
  if (!id) throw new Refusal(`No session "${given}" in ${workspace}. list_sessions lists them.`);
  return id;
}

async function sessionOf(api: McpSurfaceApi, workspace: string, given: string): Promise<SessionResponse> {
  return api.getSession(await sessionIdOf(api, workspace, given), workspace);
}

const when = (iso: string) => iso.slice(0, 16).replace('T', ' ');
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function sessionLine({ meta }: SessionResponse): string {
  return `Session: ${meta.id} (${sessionStatusWord(meta)})`;
}

/** Each task with its parent, in plan order. */
function* tasksOf(plan: SessionResponse['plan']): Generator<{ task: Task; parent?: Task }> {
  for (const task of allTasksOf(plan as unknown as Record<string, unknown>)) {
    yield { task };
    for (const sub of task.subtasks ?? []) yield { task: sub, parent: task };
  }
}

const label = (task: Task, parent?: Task) => `${parent ? '  ' : ''}#${taskOrderLabel(task, parent)} ${task.title}`;

function branchLines(handoff: IsolationHandoff | null | undefined): string[] {
  const repos = handoff?.repos ?? [];
  if (repos.length === 0) return ['Branch: none yet; the run has not started.'];
  const from = (repo: IsolationHandoff['repos'][number]) => `${repo.integrationBranch}, from ${repo.baseBranch ?? 'a detached HEAD'} @ ${repo.baseRef.slice(0, 8)}`;
  if (repos.length === 1) return [`Branch: ${from(repos[0])}`];
  return ['Branches:', ...repos.map((repo) => `- ${repo.path}: ${from(repo)}`)];
}

/** Each task with its kind, dependencies, and (for AI tasks) runner, model and mode. */
function planLines(session: SessionResponse): string[] {
  const all = [...tasksOf(session.plan)];
  const orderOf = new Map(all.map(({ task, parent }) => [task.id, taskOrderLabel(task, parent)]));
  if (all.length === 0) return ['No tasks yet.'];
  return ['Tasks:', ...all.flatMap(({ task, parent }) => {
    const after = (task.dependencies ?? []).map((id) => `#${orderOf.get(id) ?? id}`);
    const suffix = after.length ? ` After ${after.join(', ')}.` : '';
    if (task.type === 'script') {
      const indent = parent ? '      ' : '    ';
      const body = scriptTaskText(task).split('\n').map((line) => (line ? `${indent}${line.replace(/\t/g, '    ')}` : ''));
      return [`${label(task, parent)}. Script task: Ordewell runs it, with no runner or model.${suffix}`, ...body];
    }
    if (task.type === 'user') {
      return [`${label(task, parent)}. Manual task: a person does it.${suffix}`];
    }
    const model = task.assignedModel ? `model ${task.assignedModel.modelLabel || task.assignedModel.modelId}` : "the runner's default model";
    return [`${label(task, parent)}. Runner ${task.assignedRunner}, ${model}, mode ${task.taskMode ?? 'default'}.${suffix}`];
  })];
}

type History = NonNullable<NonNullable<SessionResponse['conversation']>['conversationHistory']>;

/**
 * Where the planning stands: over once no planner turn is live. A plan counts
 * as committed once the dialogue records one (`ordewell plan`'s
 * `hasCommittedPlan`): a task count cannot tell a research probe from a plan,
 * save in a plan made in one shot, which has no dialogue. A turn that ended
 * with no answer after the goal was cut, by a daemon restart or a stop.
 */
function planningOutcome(session: SessionResponse): { over: false } | { over: true; committed: boolean; said?: History[number] } {
  if (session.plannerTurnId !== undefined) return { over: false };
  const history: History = session.conversation?.conversationHistory ?? [];
  const lastAsked = history.map((entry) => entry.role).lastIndexOf('user');
  const said = history.slice(lastAsked + 1).filter((entry) => entry.role === 'assistant' && entry.kind !== 'skill_load' && entry.kind !== 'plan_generated' && entry.kind !== 'machine_action').at(-1);
  const oneShot = history.length === 0 && [...tasksOf(session.plan)].length > 0;
  const committed = oneShot || history.some((entry) => entry.kind === 'plan_generated');
  return { over: true, committed, ...(said ? { said } : {}) };
}

function planningLines(session: SessionResponse, workspace: string): string[] {
  const outcome = planningOutcome(session);
  if (!outcome.over) {
    const steps = session.conversation?.researchLog?.length ?? 0;
    return ['Still planning: ' + plural(steps, 'research step') + ' so far.', 'Call plan_status again to keep waiting.'];
  }
  if (outcome.committed) {
    return [
      'Planning finished: the plan is ready.',
      ...planLines(session),
      ...(outcome.said ? [`The planner said: ${outcome.said.content}`] : []),
      'Nothing runs until the person runs it; how_to_run says how.',
    ];
  }
  if (outcome.said?.kind === 'error') return [`Planning failed: ${outcome.said.content}`];
  if (!outcome.said) {
    return [
      'The planning stopped before the planner answered: the daemon was restarted or the turn was stopped.',
      'Tell the person: they continue it in the Ordewell TUI (`ordewell` in that folder, then /sessions and this session), the desktop app or VS Code, or start_plan starts it again.',
    ];
  }
  return [
    'The planner answered without a plan:',
    outcome.said?.content ?? '',
    'plan_status cannot answer it, and no tool here can: the person answers it, not you.',
    `Tell the person: run \`ordewell\` in ${workspace}, type /sessions, pick ${session.meta.id} and reply in the chat. The desktop app and VS Code answer it in the same session.`,
    'Then call plan_status again: it follows the planning from there.',
  ];
}

/** Resolves after `ms`, or at once when `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}

function waitSeconds(args: Args): number {
  const value = args.wait_seconds;
  if (value === undefined || value === null) return WAIT_DEFAULT_SECONDS;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Refusal('wait_seconds must be a number of seconds.');
  return Math.min(Math.max(value, 0), WAIT_MAX_SECONDS);
}

function runnersArg(args: Args): string[] {
  const value = args.runners;
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((r) => typeof r === 'string')) throw new Refusal('runners must be a list of runner ids.');
  return value;
}

const NO_ANCESTRY = 'start_plan could not read this process\'s ancestors with `ps`, which it needs to check that no Ordewell run is asking, so it did not start. '
  + 'Install `ps` (procps on Linux) where `ordewell mcp` runs, or plan from an Ordewell surface. The read tools stay available.';

/** The daemon's refusal in the command line's words, which this surface's person reads too (ADR-0083). */
function startRefusal(err: unknown): string {
  const planner = headlessPlannerRefusal(err);
  if (planner) return planner;
  const message = err instanceof Error ? err.message : String(err);
  return message === RUNNER_PLAN_REFUSAL ? message : `Planning failed: ${headlessSignedOut(message)}`;
}

/**
 * A copyable argument for the person's shell, single-quoted: a POSIX shell
 * and PowerShell, Windows' default, expand `$`, `$(...)` and backticks inside
 * double quotes. POSIX closes, escapes and reopens a single quote; PowerShell
 * doubles it, and reads the typographic single quotes as one too.
 */
function shellArg(text: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[\w./:\\-]+$/.test(text)) return text;
  return platform === 'win32' ? `'${text.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'` : `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * The tool registry: what `tools/list` answers, in ADR-0083 S2's order.
 * start_plan is the one tool that changes anything, and it only starts a
 * planner: none runs, approves or lands a plan (S3).
 */
export const MCP_TOOLS: McpTool<McpSurfaceContext>[] = [
  tool(
    'start_plan',
    'Start planning a goal in a project folder. Call it only when the user asks to plan with Ordewell. Returns a new session id at once, not a plan: follow it with plan_status. Never runs or approves the plan.',
    {
      goal: { type: 'string', description: 'What the user wants done, in their words.' },
      runners: { type: 'array', items: { type: 'string' }, description: 'Runner ids to plan for. All enabled runners when left out.' },
    },
    ['goal'],
    { readOnlyHint: false, destructiveHint: false },
    async (context, workspace, args) => {
      // Layer 1 of the guard (S4): a runner's own server refuses before the daemon is asked.
      if (context.insideRun) throw new Refusal(RUNNER_PLAN_REFUSAL);
      const goal = stringArg(args, 'goal')!;
      const asked = runnersArg(args);
      const api = await context.api();
      const choice = chooseRunners(await api.getRunners(workspace), asked);
      if ('refusal' in choice) throw new Refusal(choice.refusal.join('\n'));
      const sessionId = mintSessionId();
      const ancestry = await (context.ancestry ?? callerAncestry)();
      // Layer 2 judges by this chain, and an empty one passes it: outside Windows, where runners have groups, it is a `ps` that failed.
      if (ancestry.length === 0 && (context.platform ?? process.platform) !== 'win32') throw new Refusal(NO_ANCESTRY);
      try {
        await api.startUnattendedPlanning(sessionId, goal, choice.runners, workspace, ancestry);
      } catch (err) {
        throw new Refusal(startRefusal(err));
      }
      return [
        `Session: ${sessionId}`,
        `Planning started for: ${goal}`,
        'The planner researches the code first, which takes minutes. Call plan_status with this session to wait for the plan or the planner\'s question.',
        'Nobody is at an Ordewell surface to answer its approval prompts, so they are denied.',
      ];
    },
  ),
  tool(
    'plan_status',
    `Wait up to ${WAIT_MAX_SECONDS} s on a planning start_plan began; returns progress, the finished plan or the planner's question. Cannot answer a question or stop a planning: the person does, in the TUI, desktop app or VS Code. For a plan already made, plan_result.`,
    {
      session: SESSION,
      wait_seconds: { type: 'number', minimum: 0, maximum: WAIT_MAX_SECONDS, description: `How long to wait, at most ${WAIT_MAX_SECONDS} seconds; ${WAIT_DEFAULT_SECONDS} when left out.` },
    },
    ['session'],
    { readOnlyHint: true },
    async (context, workspace, args, signal) => {
      // From the call: a daemon's start counts against the client's own timeout too.
      const deadline = Date.now() + waitSeconds(args) * 1000;
      const api = await context.api();
      const id = await sessionIdOf(api, workspace, stringArg(args, 'session')!);
      for (;;) {
        const session = await api.getSession(id, workspace);
        const lines = planningLines(session, workspace);
        if (planningOutcome(session).over || signal.aborted || Date.now() >= deadline) return [sessionLine(session), ...lines];
        await pause(Math.max(0, Math.min(context.pollMs ?? POLL_MS, deadline - Date.now())), signal);
      }
    },
  ),
  readTool('list_sessions', 'List the sessions (plans) in a project folder, newest first, with status, task count and goal. Start here to find the session id the other tools take. Reads only.', {}, [], async (api, workspace) => {
    const sessions = await api.getSessions(workspace);
    if (sessions.length === 0) return ['No sessions in this workspace.'];
    const shown = sessions.slice(0, SESSIONS_LISTED);
    return [
      `${plural(sessions.length, 'session')}:`,
      ...shown.map((s) => `- ${s.id}: ${sessionStatusWord(s)}, ${plural(s.taskCount, 'task')}, runners ${(s.runners ?? []).join(', ') || 'none'}, created ${when(s.createdAt)}. Goal: ${sessionGoalPreview(redactAgentText(s.goal), 200)}`),
      ...(sessions.length > shown.length ? [`+${sessions.length - shown.length} more, older.`] : []),
    ];
  }),
  readTool('plan_result', "One session's plan as made: each task's title, runner, model, mode and dependencies. No run state: run_status has it, task_result has what tasks handed over. Reads only.", { session: SESSION }, ['session'], async (api, workspace, args) => {
    const session = await sessionOf(api, workspace, stringArg(args, 'session')!);
    return [sessionLine(session), `Goal: ${session.meta.goal}`, ...planLines(session)];
  }),
  readTool('run_status', "Where one session's run stands: each task's status and the run's branch. For the plan itself use plan_result, for task output task_result. Reads only; never runs or merges.", { session: SESSION }, ['session'], async (api, workspace, args) => {
    const session = await sessionOf(api, workspace, stringArg(args, 'session')!);
    const handoff = session.run?.handoff ?? isolationViewOfPlan(session.plan)?.handoff;
    return [sessionLine(session), ...branchLines(handoff), ...[...tasksOf(session.plan)].map(({ task, parent }) => `${label(task, parent)}: ${statusName(task)}`)];
  }),
  readTool(
    'task_result',
    "What finished tasks handed over: each summary and findings, never a transcript. Give task (2, 1.1 or an id) for one, finding (F3) for one finding. For status alone, run_status. Reads only.",
    {
      session: SESSION,
      task: { type: 'string', description: 'One task, by its order (2, 1.1) or id. All tasks when left out.' },
      finding: { type: 'string', description: "One of that task's findings, as F3. Its whole handoff when left out." },
    },
    ['session'],
    async (api, workspace, args) => {
      const session = await sessionOf(api, workspace, stringArg(args, 'session')!);
      const ref = stringArg(args, 'task');
      const findingRef = stringArg(args, 'finding');
      if (findingRef !== undefined && ref === undefined) throw new Refusal('finding needs task: the task whose finding it is.');
      let picked = [...tasksOf(session.plan)];
      if (ref !== undefined) {
        const found = resolveUserTaskRef(allTasksOf(session.plan as unknown as Record<string, unknown>), ref, numbersOf(session.plan));
        picked = picked.filter(({ task }) => task.id === found?.id);
        if (picked.length === 0) throw new Refusal(goneText(session.plan, ref) ?? `No task "${ref}" in session ${session.meta.id}. plan_result lists them.`);
      }
      if (findingRef !== undefined) {
        const [{ task, parent }] = picked;
        const finding = task.handoff?.findings.find((f) => f.id.toUpperCase() === findingRef.toUpperCase());
        if (!finding) throw new Refusal(`No finding "${findingRef}" in task #${taskOrderLabel(task, parent)}. task_result(task) lists them.`);
        return [sessionLine(session), '', `${label(task, parent)}: ${statusName(task)}`, ...handoffLines({ ...task.handoff!, subtree: undefined, findings: [finding], findingCount: 1, report: undefined })];
      }
      // The handoff alone: a transcript is the runner's and stays in its log.
      const lines = [sessionLine(session), ...picked.flatMap(({ task, parent }) => (task.handoff
        ? ['', `${label(task, parent)}: ${statusName(task)}`, ...handoffLines(task.handoff)]
        : [`${label(task, parent)}: ${statusName(task)}. No handoff yet.`]))];
      return { lines, cut: ref === undefined ? `${CUT.slice(0, -1)}: ask for one task with task_result(task).` : `${CUT.slice(0, -1)}: ask for one finding with task_result(task, finding).` };
    },
  ),
  readTool('how_to_run', 'The command and steps the person types to run a session\'s plan, as text to relay. No tool here runs or approves a plan; this one only returns that text.', { session: SESSION }, ['session'], async (api, workspace, args) => {
    const session = await sessionOf(api, workspace, stringArg(args, 'session')!);
    return [
      sessionLine(session),
      'Running a plan approves it, so the person starts it (ADR-0035). Tell them to run, in a terminal:',
      `  ordewell run --session-id ${session.meta.id} --workspace ${shellArg(workspace)}`,
      'Or in the TUI (`ordewell` in that folder): /sessions, pick this session, then /run.',
      'Or open the session in the Ordewell desktop app or VS Code extension and run it there.',
    ];
  }),
];

const workspaceWords = (args: Record<string, string>) => (args.workspace ? `the workspace ${args.workspace}` : 'this project folder, as an absolute path,');

/**
 * The prompts a client shows as commands the user types (ADR-0083 S2): the
 * user's own message asks for each step, so the model is not left to decide
 * that the user wants a plan.
 */
export const MCP_PROMPTS: McpPrompt[] = [
  {
    name: 'plan',
    description: 'Plan a goal with Ordewell: start its planner and show the plan when it is ready. Nothing runs.',
    arguments: [
      { name: 'goal', description: 'What you want done.', required: true },
      { name: 'workspace', description: 'The absolute path of the project folder.' },
    ],
    messages: (args) => [[
      `Plan this with Ordewell: ${args.goal ?? ''}`,
      `Call start_plan with this goal and ${workspaceWords(args)} then call plan_status with the session it returns until it gives the plan or the planner's question, and show me that.`,
      'Do not run the plan: tell me how with how_to_run.',
    ].join('\n')],
  },
  {
    name: 'status',
    description: "Show where your Ordewell plans stand: the sessions, and a session's plan and run.",
    arguments: [
      { name: 'workspace', description: 'The absolute path of the project folder.' },
      { name: 'session', description: 'One session id, or its last characters.' },
    ],
    messages: (args) => [args.session
      ? `Show me Ordewell session ${args.session} in ${workspaceWords(args)} with plan_result and run_status, and task_result for what finished tasks handed over.`
      : `List my Ordewell sessions in ${workspaceWords(args)} with list_sessions, then show the newest one's plan and run with plan_result and run_status.`],
  },
];

/** Every console line to stderr: stdout is the JSON-RPC stream (ADR-0083 S5). */
function quietStdout(): void {
  const toStderr = (...args: unknown[]) => console.error(...args);
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
}

/** The tools' context: the daemon is started on the first call that needs it. */
export function mcpContext(port: number): McpSurfaceContext {
  let client: Promise<McpSurfaceApi> | undefined;
  return {
    insideRun: Boolean(process.env[RUNNER_MARKER_VARIABLE]),
    api: () => {
      // Quiet: a start nobody answers throws, as the call's error, where a loud one exits the process and the client loses the server.
      client ??= ensureDaemonOwned(port, { quiet: true }).then((started) => new ApiClient(started.port));
      // One that failed is tried again on the next call: the daemon may be up by then.
      client.catch(() => { client = undefined; });
      return client;
    },
  };
}

export async function handleMcp(subArgs: string[]): Promise<void> {
  quietStdout();
  const context = mcpContext(resolvePort(subArgs));
  await serveStdioMcp({ version: cliVersion(), tools: MCP_TOOLS, prompts: MCP_PROMPTS, handler: context });
  // The client closed stdin, so it is done; the daemon client's kept-alive socket must not hold the process open after it.
  await new Promise<void>((resolve) => process.stdout.write('', () => resolve()));
  process.exit(0);
}
