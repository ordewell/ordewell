import { isAbsolute } from 'path';
import {
  handoffLines, isolationViewOfPlan, redactAgentText, resolveUserTaskRef, serveStdioMcp, taskOrderLabel,
  type IsolationHandoff, type McpTool, type McpToolReply, type SessionResponse, type Task,
} from '@ordewell/core';
import { ensureDaemon, resolvePort } from '../daemon';
import { ApiClient } from '../apiClient';
import { cliVersion } from '../version';
import { allTasksOf } from '../utils';

/**
 * `ordewell mcp` (ADR-0083): Ordewell for any MCP client, over stdio. It is a
 * surface like `ordewell status`, a client of the daemon, and none of its
 * tools runs, approves or lands anything (S3).
 */

/** What the tools read of the daemon: a fake stands in for it in tests. */
export type McpSurfaceApi = Pick<ApiClient, 'getSessions' | 'getSession'>;

export interface McpSurfaceContext {
  /** The daemon's client, started on the first call that needs it, so `initialize` never waits on a daemon. */
  api(): Promise<McpSurfaceApi>;
}

/** The most one reply carries; a client puts every reply in its model's context. */
const REPLY_MAX_CHARS = 20_000;
const SESSIONS_LISTED = 50;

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

/** Redacted, then cut: a cut first could split a secret from the name that marks it (ADR-0061 C1). */
function bounded(lines: string[]): string {
  const text = redactAgentText(lines.join('\n'));
  if (text.length <= REPLY_MAX_CHARS) return text;
  const note = `\n[Cut at ${REPLY_MAX_CHARS} characters: ask for one task with task_result(task).]`;
  return text.slice(0, REPLY_MAX_CHARS - note.length) + note;
}

/** A read tool: every one takes the workspace and echoes it first, and none changes anything. */
function readTool(
  name: string,
  description: string,
  properties: Record<string, object>,
  required: string[],
  read: (api: McpSurfaceApi, workspace: string, args: Args) => Promise<string[]>,
): McpTool<McpSurfaceContext> {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties: { workspace: WORKSPACE, ...properties }, required: ['workspace', ...required], additionalProperties: false },
    annotations: { readOnlyHint: true },
    async call(context, args): Promise<McpToolReply> {
      const given = (args ?? {}) as Args;
      try {
        const workspace = workspaceOf(given);
        for (const key of required) if (stringArg(given, key) === undefined) throw new Refusal(`${key} is required.`);
        const lines = await read(await context.api(), workspace, given);
        return { text: bounded([`Workspace: ${workspace}`, ...lines]) };
      } catch (err) {
        if (err instanceof Refusal) return { text: err.message, isError: true };
        throw err;
      }
    },
  };
}

/** A session by its id or the tail `ordewell status` prints. */
async function sessionOf(api: McpSurfaceApi, workspace: string, given: string): Promise<SessionResponse> {
  const listed = await api.getSessions(workspace);
  const exact = listed.find((s) => s.id === given);
  const tails = listed.filter((s) => s.id.endsWith(given));
  const id = exact?.id ?? (tails.length === 1 ? tails[0].id : undefined);
  if (!id) throw new Refusal(`No session "${given}" in ${workspace}. list_sessions lists them.`);
  return api.getSession(id, workspace);
}

const when = (iso: string) => iso.slice(0, 16).replace('T', ' ');
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function sessionLine({ meta }: SessionResponse): string {
  return `Session: ${meta.id} (${meta.status})`;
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

/** A copyable argument for any platform's shell: double quotes hold a space in POSIX shells, cmd and PowerShell alike. */
const shellArg = (text: string) => (/^[\w./:\\-]+$/.test(text) ? text : `"${text}"`);

/**
 * The tool registry: what `tools/list` answers, in this order. The tools that
 * start and follow planning (ADR-0083 S2) join it here.
 */
export const MCP_TOOLS: McpTool<McpSurfaceContext>[] = [
  readTool('list_sessions', 'List the Ordewell sessions (plans) in a project folder.', {}, [], async (api, workspace) => {
    const sessions = await api.getSessions(workspace);
    if (sessions.length === 0) return ['No sessions in this workspace.'];
    const shown = sessions.slice(0, SESSIONS_LISTED);
    return [
      `${plural(sessions.length, 'session')}:`,
      ...shown.map((s) => `- ${s.id}: ${s.status}, ${plural(s.taskCount, 'task')}, runners ${(s.runners ?? []).join(', ') || 'none'}, created ${when(s.createdAt)}. Goal: ${s.goal}`),
      ...(sessions.length > shown.length ? [`+${sessions.length - shown.length} more, older.`] : []),
    ];
  }),
  readTool('plan_result', "A session's plan: each task with its runner, model and mode.", { session: SESSION }, ['session'], async (api, workspace, args) => {
    const session = await sessionOf(api, workspace, stringArg(args, 'session')!);
    const all = [...tasksOf(session.plan)];
    const orderOf = new Map(all.map(({ task, parent }) => [task.id, taskOrderLabel(task, parent)]));
    const lines = [sessionLine(session), `Goal: ${session.meta.goal}`];
    if (all.length === 0) return [...lines, 'No tasks yet.'];
    return [...lines, 'Tasks:', ...all.map(({ task, parent }) => {
      const model = task.assignedModel ? `model ${task.assignedModel.modelLabel || task.assignedModel.modelId}` : "the runner's default model";
      const after = (task.dependencies ?? []).map((id) => `#${orderOf.get(id) ?? id}`);
      return `${label(task, parent)}. Runner ${task.assignedRunner}, ${model}, mode ${task.taskMode ?? 'default'}.${after.length ? ` After ${after.join(', ')}.` : ''}`;
    })];
  }),
  readTool('run_status', "A session's run: each task's status and the run's branch.", { session: SESSION }, ['session'], async (api, workspace, args) => {
    const session = await sessionOf(api, workspace, stringArg(args, 'session')!);
    const handoff = session.run?.handoff ?? isolationViewOfPlan(session.plan)?.handoff;
    return [sessionLine(session), ...branchLines(handoff), ...[...tasksOf(session.plan)].map(({ task, parent }) => `${label(task, parent)}: ${task.status}`)];
  }),
  readTool(
    'task_result',
    "What finished tasks handed over: each summary and its findings. Give task (an order such as 2 or 1.1, or an id) for one.",
    { session: SESSION, task: { type: 'string', description: 'One task, by its order (2, 1.1) or id. All tasks when left out.' } },
    ['session'],
    async (api, workspace, args) => {
      const session = await sessionOf(api, workspace, stringArg(args, 'session')!);
      const ref = stringArg(args, 'task');
      let picked = [...tasksOf(session.plan)];
      if (ref !== undefined) {
        const found = resolveUserTaskRef(allTasksOf(session.plan as unknown as Record<string, unknown>), ref.replace(/^#/, ''));
        picked = picked.filter(({ task }) => task.id === found?.id);
        if (picked.length === 0) throw new Refusal(`No task "${ref}" in session ${session.meta.id}. plan_result lists them.`);
      }
      // The handoff alone: a transcript is the runner's and stays in its log.
      return [sessionLine(session), ...picked.flatMap(({ task, parent }) => (task.handoff
        ? ['', `${label(task, parent)}: ${task.status}`, ...handoffLines(task.handoff)]
        : [`${label(task, parent)}: ${task.status}. No handoff yet.`]))];
    },
  ),
  readTool('how_to_run', 'How the person runs a plan. No tool here runs one: running a plan approves it.', { session: SESSION }, ['session'], async (api, workspace, args) => {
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

/** Every console line to stderr: stdout is the JSON-RPC stream (ADR-0083 S5). */
function quietStdout(): void {
  const toStderr = (...args: unknown[]) => console.error(...args);
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
}

export async function handleMcp(subArgs: string[]): Promise<void> {
  quietStdout();
  const port = resolvePort(subArgs);
  let client: Promise<McpSurfaceApi> | undefined;
  const context: McpSurfaceContext = {
    api: () => {
      client ??= ensureDaemon(port).then((started) => new ApiClient(started));
      // One that failed is tried again on the next call: the daemon may be up by then.
      client.catch(() => { client = undefined; });
      return client;
    },
  };
  await serveStdioMcp({ version: cliVersion(), tools: MCP_TOOLS, handler: context });
  // The client closed stdin, so it is done; the daemon client's kept-alive socket must not hold the process open after it.
  await new Promise<void>((resolve) => process.stdout.write('', () => resolve()));
  process.exit(0);
}
