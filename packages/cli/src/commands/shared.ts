import { createInterface } from 'readline';
import { Writable } from 'stream';
import { ensureDaemon, resolvePort } from '../daemon';
import { ApiClient, deliveryOf } from '../apiClient';
import { DaemonRefusal, readSession, scriptTaskText, sessionRunnerListOf, type RunnersResponse } from '@ordewell/core';
import { normalizeCatalog, type Catalog } from '../catalog';
import { saveEnvVar } from '../utils/env';
import { positionals, workspaceOf } from '../utils';
import { allTasksOf } from '../utils/tasks';
import type { TaskView } from '../tui/state';
import { taskTypeOf } from '../tui/taskAssignment';
import { describePlannerNotReady, HEADLESS_CLI_COMMANDS, rewordSignIn, TERMINAL_UI_COMMANDS, type SerializedPlan, type SerializedTask, type SettingsUpdateResponse } from '@ordewell/core';
import type { PlanBody, SessionMeta } from '../apiClient';
import { sessionStatusWord } from '../utils/output';

export async function connect(subArgs: string[], injected?: ApiClient): Promise<ApiClient> {
  return injected ?? new ApiClient(await ensureDaemon(resolvePort(subArgs)), workspaceOf(subArgs));
}

export async function fetchCatalog(api: ApiClient, options?: { refresh?: boolean }): Promise<Catalog> {
  return normalizeCatalog(await api.getModels(options));
}

/** Prints to stderr and exits non-zero. Typed `never` so callers need no `return` after it. */
export function fail(...lines: string[]): never {
  for (const line of lines) console.error(line);
  process.exit(1);
}

/**
 * Refuse a bare word where a command would act on the last session. It is not
 * read as a session id: ids match on any ending, so `ordewell stop 2`, meant as
 * task 2, could stop a session whose id ends in 2.
 */
export function refuseBareWord(command: string, subArgs: string[]): void {
  const [word] = positionals(subArgs);
  if (word) fail(`Usage: ordewell ${command} [--session-id <id>]. To name a session: --session-id ${word}`);
}

/**
 * A failed turn's terminal-UI guidance said in the shell's own commands. The
 * daemon cannot know which surface is asking, so it words a signed-out agent
 * with `/login` and `/key-set`; a shell has neither, so the hint is said again
 * in the shell's own commands (ADR-0052).
 */
export function headlessSignedOut(message: string): string {
  return rewordSignIn(message, TERMINAL_UI_COMMANDS, HEADLESS_CLI_COMMANDS);
}

/** A planner's route refusal, whose way back is a saved key, said in the shell's own command for that. */
export function headlessPlannerModelRefusal(message: string): string {
  // Every route that refuses a planner takes an OpenRouter key.
  return headlessSignedOut(message).replaceAll(TERMINAL_UI_COMMANDS.setKey('openrouter'), `\`${HEADLESS_CLI_COMMANDS.setKey('openrouter')}\``);
}

/**
 * A planner refusal said in the shell's own commands, or null for any other
 * error. The daemon words it for the terminal UI, whose slash commands a shell
 * does not have, and sends the reason as data so a client can re-word it.
 */
export function headlessPlannerRefusal(err: unknown): string | null {
  return err instanceof DaemonRefusal && err.plannerNotReady ? describePlannerNotReady(err.plannerNotReady, HEADLESS_CLI_COMMANDS) : null;
}

/**
 * What to tell a user whose planner call died after the request went out, or
 * null when the daemon answered (or never got it). The daemon runs a turn to
 * its end whether or not anyone waits, so what the call did is the session's to
 * say, and doing it again could do it twice.
 */
export function lostReplyHint(err: unknown, sessionId: string): string | null {
  if (deliveryOf(err) !== 'unknown') return null;
  return `The connection dropped before the planner answered; it may still be running or have finished. The session is kept: \`ordewell sessions load ${sessionId}\` shows it. Sending the request again could run it twice.`;
}

/** A yes/no question on the terminal; no terminal to ask on is a no. */
export async function askYesNo(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await new Promise<string>((resolve) => {
      // Ctrl+D and Ctrl+C close readline unanswered. Left unsettled, the command
      // would end there with exit 0, which reads as a yes that was carried out.
      rl.on('close', () => resolve(''));
      rl.question(`${question} [y/N] `, resolve);
    });
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

/**
 * A secret asked for on the terminal without echoing it, or null when Ctrl+D
 * ends the prompt unanswered. Readline still runs the line editing in raw mode;
 * only what it would echo goes nowhere.
 */
export async function askHidden(question: string, input: NodeJS.ReadStream = process.stdin): Promise<string | null> {
  process.stderr.write(question);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const rl = createInterface({ input, output: silent, terminal: true });
  try {
    return await new Promise<string | null>((resolve) => {
      // Ctrl+D closes readline without answering the question. Left unsettled,
      // Node would run out of work and exit 0, as if the key had been saved.
      rl.on('close', () => resolve(null));
      // Raw mode turns Ctrl+C into a keypress, so it is honoured here.
      rl.on('SIGINT', () => {
        process.stderr.write('\n');
        process.exit(130);
      });
      rl.question('', resolve);
    });
  } finally {
    rl.close();
    process.stderr.write('\n');
  }
}

/** Everything piped in on stdin, read to its end, or null once it passes `maxBytes`. */
export async function readAll(input: NodeJS.ReadableStream, maxBytes: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += bytes.length;
    if (size > maxBytes) return null;
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Writes each key straight to `.env` and `process.env` — no daemon round-trip; an emptied credential is taken out (`saveEnvVar`). */
export function writeEnv(env: Record<string, string>): void {
  for (const [key, value] of Object.entries(env)) saveEnvVar(key, value);
}

/**
 * Push env-backed settings to the daemon, and only then to `.env`. Returns the
 * daemon's response so a caller can read back values it resolved rather than
 * chose — a planner switch's remembered/default model, in particular.
 *
 * The reverse order looks harmless and is not — the TUI's `persistAfterDaemon`
 * documents why, and the CLI has the same exposure: `.env` is the disk, and a
 * refused connection would leave it holding a choice neither the daemon nor the
 * user's next command ever saw. The next daemon then starts from that file.
 */
export async function persistEnv(api: ApiClient, env: Record<string, string>): Promise<SettingsUpdateResponse> {
  const settings = await api.updateSettings({ env });
  writeEnv(env);
  return settings;
}

/**
 * The word the session lists print for this session's status. Their entry carries
 * the run; `getSession`'s `run` is there for any session the daemon holds, so a
 * settled plan would read as running. A session the list lacks falls back to the
 * stored status, and so does a list the daemon cannot read: the word is not worth
 * leaving the session unprinted.
 */
export async function listedStatusWord(api: ApiClient, meta: SessionMeta, workspace: string): Promise<string> {
  try {
    const sessions = await api.getSessions(workspace);
    return sessionStatusWord(sessions.find((s) => s.id === meta.id) ?? meta);
  } catch {
    return sessionStatusWord(meta);
  }
}

/**
 * A session's enabled runners (ADR-0086). Its saved list comes first: the daemon
 * answers `runners.list` with the default for a session it does not hold, which
 * would judge a saved session by another list, and asking it to open the session
 * is more than a read may do. `listed`, its answer for the session, stands where
 * none is saved.
 */
export function sessionEnabledRunners(sessionId: string, workspace: string, listed: Pick<RunnersResponse, 'runners'>): string[] {
  return sessionRunnerListOf(readSession(sessionId, workspace)?.plan.enabledRunners)
    ?? listed.runners.filter((r) => r.enabled).map((r) => r.id);
}

/** What the user approves of a script task and what runs: the body as the plan holds it, not a summary (ADR-0035). */
export function scriptBodyLines(task: Pick<SerializedTask, 'commands' | 'script' | 'timeoutMs'>, indent: string): string[] {
  return scriptTaskText({ ...task, type: 'script' }).split('\n').map((line) => (line ? `${indent}${line.replace(/\t/g, '    ')}` : ''));
}

/**
 * A wire task as the pure assignment rules want it.
 *
 * The rules in `tui/taskAssignment.ts` and core's `plan-utils` are typed against
 * `TaskView` precisely so more than one surface can satisfy them; what the wire
 * shape does not line up on is nullability (`assignedModel: … | null`) and the
 * open `type`/missing `status` fields. Normalizing once here is a translation,
 * not a second copy of a rule — the rules themselves stay in their one home.
 */
export function toTaskView(task: SerializedTask & { status?: string }): TaskView {
  return {
    id: task.id,
    order: task.order,
    title: task.title,
    description: task.description,
    prompt: task.prompt ?? undefined,
    type: taskTypeOf(task.type),
    status: task.status ?? 'pending',
    dependencies: task.dependencies ?? [],
    assignedRunner: task.assignedRunner || undefined,
    taskMode: task.taskMode || undefined,
    assignedModel: task.assignedModel ?? undefined,
    subtasks: (task.subtasks ?? []).map(toTaskView),
    ...(task.ops ? { ops: true } : {}),
    ...(task.commands ? { commands: task.commands.map((argv) => [...argv]) } : {}),
    ...(task.script !== undefined ? { script: task.script } : {}),
    ...(task.timeoutMs !== undefined ? { timeoutMs: task.timeoutMs } : {}),
    ...(task.skills?.length ? { skills: [...task.skills] } : {}),
    ...(task.addedBy ? { addedBy: task.addedBy } : {}),
  };
}

/**
 * Every task in display order, as `TaskView`s — what the TUI's plan pane holds.
 *
 * Sourced through `allTasksOf` rather than `plan.tasks` because a session's plan
 * arrives in more than one shape (`pendingTasks` + `executionLog` on one path,
 * `tasks` on another), and the dependency rules need the *whole* plan: a
 * completed predecessor missing from the list reads as "cannot depend on it".
 */
export function taskViews(plan: PlanBody | SerializedPlan): TaskView[] {
  const tasks = allTasksOf(plan as unknown as Record<string, unknown>) as unknown as (SerializedTask & { status?: string })[];
  return tasks.map(toTaskView);
}
