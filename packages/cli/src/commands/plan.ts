import { createInterface } from 'readline';
import { allTasksOf, flag, flagGiven, flags, hasFlag, saveLastSession, workspaceOf } from '../utils';
import { ensureDaemon, resolvePort } from '../daemon';
import { ApiClient } from '../apiClient';
import { createApprovalHandler } from '../approvals';
import { createStepLog, type LogLine } from './researchLog';
import type { SerializedTask, DiscoveredModel, LegacyPlanState, RunnersResponse, Task } from '@ordewell/core';
import { AGENT_SIGN_IN_NOTE, agentInstallRoutes, isPlannerBackend, readSessionFile, sessionFileOf } from '@ordewell/core';
import { AFTER_ALL, AFTER_ALL_TEXT, costText, delegatedRowView, formatElapsed, formatTokenCount, loopRowParts, mintSessionId, spendCount, taskOrderLabel, taskRowView, walkPlan } from '@ordewell/core';
import type { PlanBody, StartingPlanner, WsEvent } from '../apiClient';
import { sanitize, visibleQuestion } from '../tui/ansi';
import { wholeTitle } from './belowRoot';
import { barred, fullPlan, fullPlanText, plannerWords, safeJson } from './fullPlan';
import { namedScope } from './status';
import { resolveSessionId } from './run';
import { connect, fail, headlessPlannerRefusal, headlessSignedOut, lostReplyHint, scriptBodyLines } from './shared';
import { printSubplannerNote } from '../subplannerNote';
import { shellEnvValue } from '../utils/env';

// The one-shot endpoint answers with the stored plan state (`pendingTasks`),
// the conversation with the wire plan (`tasks`); read as `tasks` alone, a
// one-shot plan printed as "Plan: 0 tasks" over the tasks it had just made.
function planTasks(plan: PlanBody): SerializedTask[] {
  return plan ? allTasksOf(plan as unknown as Record<string, unknown>) as unknown as SerializedTask[] : [];
}

/** The runners a plan names; a plan still in its planning phase names none, so the request's stand in. */
function runnersOf(plan: PlanBody, requested: string[]): string[] {
  return ('runners' in plan && plan.runners) || requested;
}

/**
 * The planner committed once its dialogue records a submitted plan. Task count
 * cannot say so: a script task the planner runs itself in its turn (a research
 * probe) is a task before any plan exists, and a reply that outlines a plan and
 * asks a question would read as committed.
 */
function hasCommittedPlan(plan: PlanBody): boolean {
  const history = ('conversationHistory' in plan && plan.conversationHistory) || [];
  return history.some((entry) => entry.kind === 'plan_generated');
}

function lastPlannerMessage(plan: PlanBody): string {
  const history = ('conversationHistory' in plan && plan.conversationHistory) || [];
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === 'assistant' && history[i].kind !== 'skill_load') return history[i].content;
  }
  return '(the planner returned no plan and no message)';
}

/** What kind of entry the planner's last words are: 'error' for a turn that ended on its usage limit. */
function lastPlannerKind(plan: PlanBody): string | undefined {
  const history = ('conversationHistory' in plan && plan.conversationHistory) || [];
  return history.filter((entry) => entry.role === 'assistant' && entry.kind !== 'skill_load').at(-1)?.kind;
}

/**
 * Why what was sent has no answer yet, though the daemon took it: the planner
 * is at its usage limit or paused on a full context, and the message is kept
 * for its next turn. Undefined when the planner answered.
 */
function heldBack(plan: PlanBody): string | undefined {
  const { pendingTurns, plannerResend, plannerContextPause } = plan as Partial<Pick<LegacyPlanState, 'pendingTurns' | 'plannerResend' | 'plannerContextPause'>>;
  if (!pendingTurns?.length || !(plannerResend || plannerContextPause)) return undefined;
  const why = plannerContextPause ? 'The planner is paused on its context: `ordewell compact retry` carries it on.'
    : lastPlannerKind(plan) === 'error' ? visibleQuestion(lastPlannerMessage(plan)) : 'The planner is at its usage limit.';
  return `${why}\nYour message is saved in the session and goes with the planner's next turn: do not send it again.`;
}

/** The host's notes on the plan the conversation committed last, a skill check's warnings among them. */
function commitNotes(plan: PlanBody): string[] {
  const history = ('conversationHistory' in plan && plan.conversationHistory) || [];
  const marker = history.map((e) => e.kind).lastIndexOf('plan_generated');
  return marker < 0 ? [] : history.slice(marker + 1).filter((e) => e.kind === 'system').map((e) => e.content);
}

/**
 * What the user does with the plan now. Autorun (ADR-0030) starts a plan the
 * planner submits once its reply ends, and its start approves the plan before
 * the reply reaches this command — so "run it" is said only of a plan nobody
 * has approved or started, and a running one is pointed at, not run again.
 */
async function nextStep(api: ApiClient, plan: PlanBody, sessionId: string): Promise<string> {
  const approved = 'approved' in plan && plan.approved === true;
  // A submitted task reads `approved` before anything has run it.
  const moving = planTasks(plan).some((t) => t.status !== undefined && t.status !== 'pending' && t.status !== 'approved');
  if (!approved && !moving) return `Run 'ordewell run' to execute, 'ordewell status' to inspect, or 'ordewell tui' for the full UI.`;
  const follow = `Follow it with 'ordewell status', or 'ordewell tui' for the full UI.`;
  // The session's own copy decided whether this plan started, not the file a
  // second surface may have moved since.
  const autorun = await api.getSettings(sessionId).then((settings) => settings.run?.autorun === true, () => false);
  return autorun ? `Autorun started the plan. ${follow}` : `The plan is running. ${follow}`;
}

type PlannerUsageEvent = Extract<WsEvent, { type: 'planner_usage' }>;

/**
 * What the planner had spent when planning failed, from the last running
 * ledger the daemon broadcast. A plan that fails saves no session, so this
 * line is all that is left of its spend.
 */
export function failedPlanSpend(usage: PlannerUsageEvent | undefined): string | null {
  if (!usage) return null;
  const { inputTokens, outputTokens, estimatedTokens } = usage.totals;
  const parts = [
    inputTokens !== undefined ? `${formatTokenCount(inputTokens)} tokens in` : null,
    outputTokens !== undefined ? `${formatTokenCount(outputTokens)} out` : null,
    estimatedTokens ? `${spendCount(estimatedTokens, true)} tokens not reported by it` : null,
    costText(usage.totals),
  ].filter((p): p is string => p !== null);
  return parts.length > 0 ? `The planner had spent ${parts.join(', ')} when it failed.` : null;
}

/** Answers for planner questions. `null` means stdin is exhausted — no answer is coming. */
export interface Reader {
  ask(question: string): Promise<string | null>;
  close(): void;
}

/**
 * One readline over stdin for the whole dialogue. Works for a terminal and for
 * piped answers alike; EOF surfaces as `null` rather than a hang, so
 * `printf 'a\nb\n' | ordewell plan …` is a supported way to drive the planner.
 *
 * Lines are buffered rather than read via `rl.question`: a piped stdin drains
 * and closes while we're waiting on the planner's HTTP round-trip, so anything
 * not captured by a live 'line' listener would be lost.
 */
export function stdinReader(input: NodeJS.ReadableStream = process.stdin): Reader {
  const rl = createInterface({ input, output: process.stderr });
  const buffered: string[] = [];
  let waiting: ((answer: string | null) => void) | null = null;
  let ended = false;

  const settle = (answer: string | null): boolean => {
    if (!waiting) return false;
    const resolve = waiting;
    waiting = null;
    resolve(answer);
    return true;
  };

  rl.on('line', (line) => { if (!settle(line)) buffered.push(line); });
  rl.on('close', () => { ended = true; settle(null); });

  return {
    ask(question) {
      if (buffered.length > 0) return Promise.resolve(buffered.shift()!);
      if (ended) return Promise.resolve(null);
      rl.setPrompt(question);
      rl.prompt();
      return new Promise((resolve) => { waiting = resolve; });
    },
    close() {
      if (!ended) rl.close();
    },
  };
}

async function withSpinner<T>(label: string, work: () => Promise<T>): Promise<T> {
  process.stderr.write(label);
  const spinner = setInterval(() => process.stderr.write('.'), 800);
  try {
    return await work();
  } finally {
    clearInterval(spinner);
    process.stderr.write('\n');
  }
}

/** As much of a goal as one screen of a plan needs; the whole of it is in the plan. */
const GOAL_LIMIT = 200;

/** What the user approves of a delegated task: the goal its child plans, what it may spend and what it may not change. */
function delegatedLines(task: Pick<Task, 'type' | 'goal' | 'budget' | 'protectedPaths'>): string[] {
  const goal = delegatedRowView(task)?.goal?.replace(/\s+/g, ' ');
  return [
    ...(goal ? [`Goal: ${goal.length > GOAL_LIMIT ? `${goal.slice(0, GOAL_LIMIT - 1).trimEnd()}…` : goal}`] : []),
    ...(task.budget?.tokens !== undefined ? [`Budget: ${formatTokenCount(task.budget.tokens)} tokens`] : []),
    ...(task.budget?.wallClockMs !== undefined ? [`Time limit: ${formatElapsed(task.budget.wallClockMs)}`] : []),
    ...(task.protectedPaths?.length ? [`Protected paths: ${task.protectedPaths.join(', ')}`] : []),
  ];
}

function printPlan(plan: PlanBody, sessionId: string, runners: string[], models: DiscoveredModel[]): void {
  const tasks = planTasks(plan);
  const aiCount = tasks.filter((t: SerializedTask) => t.type !== 'user' && t.type !== 'script' && t.type !== 'delegated').length;
  const subCount = tasks.filter((t: SerializedTask) => t.type === 'delegated').length;
  const manCount = tasks.filter((t: SerializedTask) => t.type === 'user').length;
  const scriptCount = tasks.filter((t: SerializedTask) => t.type === 'script').length;

  const modelSuffix = (task: SerializedTask): string => {
    if (!task.assignedModel) return '';
    const found = models.find((m: DiscoveredModel) => m.modelId === task.assignedModel?.modelId);
    const rp = found?.runnerProvider;
    const label = rp ? rp.split('-').map((w: string) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ') : '';
    return rp
      ? ` (${task.assignedModel.modelLabel} · ${label})`
      : ` (${task.assignedModel.modelLabel})`;
  };

  console.log(`\nPlan: ${tasks.length} task${tasks.length === 1 ? '' : 's'} (${aiCount} AI${subCount > 0 ? `, ${subCount} Subplanner` : ''}${scriptCount > 0 ? `, ${scriptCount} Script` : ''}, ${manCount} Manual): ${runnersOf(plan, runners).join(', ')}`);
  console.log(`Session: ${sessionId}\n`);

  for (const t of tasks) {
    const typeIcon = t.type === 'user' ? '[MAN]' : t.type === 'script' ? '[SCR]' : t.type === 'delegated' ? '[SUB]' : t.ops ? '[OPS]' : t.research ? '[RES]' : '[ AI]';
    const deps = t.dependencies?.length ? ` ← ${t.dependencies.map((d) => (d === AFTER_ALL ? AFTER_ALL_TEXT : d)).join(', ')}` : '';
    console.log(`  ${taskOrderLabel(t).padStart(2)}. ${typeIcon} ${wholeTitle(t.title)}${modelSuffix(t)}${deps}`);
    for (const line of delegatedLines(t as unknown as Task)) console.log(`        ${sanitize(line)}`);
    if (t.type === 'script') for (const line of scriptBodyLines(t, '        ')) console.log(line);
    const loop = taskRowView({ id: t.id, order: t.order, status: t.status ?? 'pending', type: t.type === 'user' || t.type === 'script' ? t.type : 'ai', dependencies: t.dependencies ?? [], loop: t.loop, loopRound: t.loopRound }, { tasks }).loop;
    if (loop) console.log(`        ↻ ${loopRowParts(loop).join(' · ')}`);
    for (const { task: sub, ancestors, label } of walkPlan([t])) {
      // Below a subtask only a script is listed: running the plan approves its commands too (ADR-0035).
      if (ancestors.length === 0 || (ancestors.length > 1 && sub.type !== 'script')) continue;
      const subTypeIcon = sub.type === 'user' ? '[MAN]' : sub.type === 'script' ? '[SCR]' : '[ AI]';
      const subDeps = sub.dependencies?.length ? ` ← ${sub.dependencies.join(', ')}` : '';
      console.log(`    ${label}. ${subTypeIcon} ${wholeTitle(sub.title)}${modelSuffix(sub)}${subDeps}`);
      if (sub.type === 'script') for (const line of scriptBodyLines(sub, '          ')) console.log(line);
    }
  }

  if (manCount > 0) {
    console.log('\n  [MAN] = manual step: run `ordewell tui` to work through it');
  }
  if (subCount > 0) {
    console.log('  [SUB] = subplanner task: plans its goal into a child plan of its own, within any limit shown');
  }
  if (tasks.some((t) => t.ops)) {
    console.log('  [OPS] = ops task: runs in your checkout once the work it depends on is merged (`ordewell merge`)');
  }
  if (tasks.some((t) => t.research)) {
    console.log('  [RES] = research task: read-only, lands nothing; its report wakes the planner when it ends');
  }
  if ([...walkPlan(tasks)].some(({ task }) => task.type === 'script')) {
    console.log('  [SCR] = script task: runs the commands shown, with no model, in your checkout once the work it depends on is merged; the planner writes them, and you approve each');
  }
}

/**
 * Planner settings this CLI documents as environment variables. The daemon
 * reads them from *its* environment, inherited once when it was spawned, so
 * `AI_PROVIDER=<runner> ordewell plan …` — the invocation `ordewell --help` prints —
 * did nothing at all against a daemon that was already running: the variable
 * was set on a client process that only speaks HTTP. Forwarding them is what
 * makes the documented form mean what it says.
 *
 * AI_PROVIDER names a planner, so it goes with the session this command
 * starts ({@link inheritedPlanner}), the model and effort beside it, never as
 * a settings write: one with no session moves the default every new session
 * starts from, which only a pick or a message in a session moves (ADR-0085),
 * and a one-off in the shell must not replace the pick saved in
 * `~/.ordewell/.env`. Beside it go only the model and effort the shell
 * names: `.env` is the saved default, whose model and effort belong to its
 * own planner, not the one the shell names. With no planner named, the model
 * and effort go as the environment the daemon would have inherited, the
 * shell's or `.env`'s. Either way they are only what this process inherited,
 * so they go marked as that: sent as a pick, a model left from an old
 * OpenRouter setup was saved as the detected agent's own and then spawned
 * with it.
 */
const INHERITED_PLANNER_ENV = ['ORCHESTRATOR_MODEL', 'ORDEWELL_PLANNER_EFFORT'] as const;

async function forwardPlannerEnv(api: ApiClient, planner: StartingPlanner | undefined): Promise<void> {
  // The session this command starts carries them beside its planner.
  if (planner) return;
  const env: Record<string, string> = {};
  for (const key of INHERITED_PLANNER_ENV) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  // A vendor's slug left for a coding agent is read past by the daemon, to the agent's own pick.
  if (Object.keys(env).length > 0) await api.updateSettings({ env, inherited: true });
}

/**
 * The planner this shell's AI_PROVIDER names, with the model and effort the
 * shell names beside it, for the new session alone; an id that names none is
 * left out, as the daemon would refuse it. A model or effort that only
 * `.env` supplied is the saved default's, so the session recalls the named
 * planner's own instead: sent, a default's OpenRouter slug went out beside
 * the shell's Anthropic.
 */
function inheritedPlanner(): StartingPlanner | undefined {
  const provider = process.env.AI_PROVIDER;
  if (!provider || !isPlannerBackend(provider)) return undefined;
  const model = shellEnvValue('ORCHESTRATOR_MODEL');
  const effort = shellEnvValue('ORDEWELL_PLANNER_EFFORT');
  return { inherited: { provider, ...(model ? { model } : {}), ...(effort ? { effort } : {}) } };
}

/**
 * The runners a plan is made for, or the refusal: `--runner` picks among the
 * enabled ones, none picked means all of them. The list is every installed
 * runner, enabled or not; one that is installed but off is refused with the
 * command that turns it on, as `ordewell runners` is where the enabled set is
 * chosen. `ordewell mcp`'s start_plan refuses in these same words (ADR-0083).
 */
export function chooseRunners(state: Pick<RunnersResponse, 'runners'>, picked: readonly string[]): { runners: string[] } | { refusal: string[] } {
  const enabledIds = state.runners.filter((r) => r.enabled).map((r) => r.id);
  const enableHint = (id: string) => `Enable it with: ordewell runners ${id} on`;
  if (picked.length === 0) {
    if (enabledIds.length > 0) return { runners: enabledIds };
    const installed = state.runners.map((r) => r.id);
    if (installed.length > 0) return { refusal: ['No runner is enabled.', `Installed: ${installed.join(', ')}. ${enableHint(installed[0])}`] };
    // Nothing installed: say the way on, as the terminal UI's welcome does.
    return {
      refusal: [
        'No runner is enabled.',
        'No supported coding agent is installed or on PATH. Install one (no API key needed):',
        ...agentInstallRoutes(process.platform === 'win32' ? 'windows' : 'posix').flatMap((route) => [
          `  ${route.label}: ${route.command}`,
          ...(route.docs ? [`    ${route.docs}`] : []),
        ]),
        AGENT_SIGN_IN_NOTE,
        'Or use an API key instead: ordewell key set <provider>, then pick its planner model with ordewell planner.',
      ],
    };
  }
  for (const r of picked) {
    if (enabledIds.includes(r)) continue;
    if (state.runners.some((known) => known.id === r)) return { refusal: [`${r} is installed but not enabled. ${enableHint(r)}`] };
    return { refusal: [`Unknown runner: "${r}". Enabled runners: ${enabledIds.join(', ')}`] };
  }
  return { runners: [...picked] };
}

/** How a plan is printed: a line for each task, or all a person approves of it, as text or as the one JSON document on stdout. */
type PlanForm = 'short' | 'full' | 'json';

const formOf = (subArgs: string[]): PlanForm => (hasFlag(subArgs, '--json') ? 'json' : hasFlag(subArgs, '--full') ? 'full' : 'short');

/** The planner's words, printed beside a plan on `screen`: behind the bar, since a CI log acts on a line that begins with `::`, after spaces too. */
const plannerSaid = (words: string, screen: NodeJS.WriteStream): string => `The planner said:\n${barred(words, screen.isTTY ? screen.columns : undefined)}`;

/** The plan as the session holds it, whole: what is printed is what a run would start. */
async function printFullPlan(api: ApiClient, sessionId: string, workspace: string, form: 'full' | 'json', notes: string[] = []): Promise<void> {
  const session = await api.getSession(sessionId, workspace);
  // Read after the daemon answered, once it has saved what its last turn changed.
  const file = sessionFileOf(sessionId, workspace);
  const plan = fullPlan(session, file === null ? undefined : readSessionFile(file), notes);
  if (form === 'json') console.log(safeJson(plan));
  else console.log(fullPlanText(plan, process.stdout.isTTY ? process.stdout.columns : undefined));
}

const USAGE = `Usage: ordewell plan --goal "Your task description" [--runner <id> ...] [--full | --json] [--no-chat] [--verbose] [--workspace /path] [--port N]
       ordewell plan --reply "Your answer" [--session-id <id>] [--full | --json]
       ordewell plan --full | --json [--session-id <id>]`;

/**
 * The exit status of `ordewell plan` when the planner replied with no plan,
 * which is a question as a rule, and no input is left to answer it with. 1 stays
 * the command's own failure, and 3 is what `ordewell run --unattended` ends
 * with on a person's wait: a script reads one number for "someone has to answer".
 */
export const PLAN_ASKS_EXIT = 3;

/** The session `--reply` answers, with its goal and runners as it saved them; refuses one the daemon cannot find. */
async function repliedSession(api: ApiClient, sessionId: string, workspace: string): Promise<{ goal: string; runners: string[] }> {
  try {
    const { meta } = await api.getSession(sessionId, workspace);
    return { goal: meta.goal, runners: meta.runners ?? [] };
  } catch (err) {
    return fail(`Failed to read session ${sessionId}: ${(err as Error).message}`);
  }
}

export async function handlePlan(
  subArgs: string[],
  deps: { api?: ApiClient; reader?: Reader } = {},
): Promise<void> {
  const injectedApi = deps.api;
  const newGoal = flag(subArgs, '--goal');
  const answer = flag(subArgs, '--reply');
  const form = formOf(subArgs);
  const replying = flagGiven(subArgs, '--reply');
  if (replying && (!answer?.trim() || flagGiven(subArgs, '--goal'))) fail(USAGE);
  // An unset variable would send the answer to another session, the last one planned.
  if (replying && flagGiven(subArgs, '--session-id') && !flag(subArgs, '--session-id')?.trim()) fail('--session-id names no session.', USAGE);
  if (!newGoal && !replying) {
    if (form === 'short' || flagGiven(subArgs, '--goal')) fail(USAGE);
    const sessionId = resolveSessionId(subArgs);
    return printFullPlan(await connect(subArgs, injectedApi), sessionId, workspaceOf(subArgs), form);
  }

  const runnerFlags = flags(subArgs, '--runner').filter(Boolean) as string[];
  const workspace = workspaceOf(subArgs);
  const oneShot = !replying && hasFlag(subArgs, '--no-chat');
  const autoApprove = hasFlag(subArgs, '--yes');
  const verbose = hasFlag(subArgs, '--verbose');

  const port = injectedApi ? resolvePort(subArgs) : await ensureDaemon(resolvePort(subArgs));
  const api = injectedApi || new ApiClient(port, workspace);
  const sessionId = replying ? resolveSessionId(subArgs) : mintSessionId();
  // A session that is answered keeps the planner and the runners it has.
  const planner = replying ? undefined : inheritedPlanner();
  const { goal, runners } = replying ? await repliedSession(api, sessionId, workspace) : { goal: newGoal ?? '', runners: await startingRunners(api, planner) };

  async function startingRunners(api: ApiClient, planner: StartingPlanner | undefined): Promise<string[]> {
    await forwardPlannerEnv(api, planner);
    const state = await api.getRunners(workspace);
    const choice = chooseRunners(state, runnerFlags);
    if ('refusal' in choice) fail(...choice.refusal);
    await printSubplannerNote(api, state.runners.map((r) => ({ ...r, enabled: choice.runners.includes(r.id) })));
    console.error(`Generating plan for: "${newGoal}"...`);
    return choice.runners;
  }

  const isTty = !!process.stderr.isTTY;
  let lastLineLength = 0;

  const stepLog = createStepLog({ verbose });

  function renderLine({ text, transient }: LogLine): void {
    if (isTty) {
      // The in-flight call owns the status line; everything settled scrolls
      // above it, so completed calls and their outcomes stay on screen.
      process.stderr.write(`\r\x1b[2K${text}`);
      if (transient) {
        lastLineLength = text.length;
      } else {
        process.stderr.write('\n');
        lastLineLength = 0;
      }
    } else {
      process.stderr.write(`${text}\n`);
    }
  }

  function renderStep(event: WsEvent): void {
    stepLog.push(event).forEach(renderLine);
  }

  function closeStream(): void {
    stream.close();
    stepLog.flush().forEach(renderLine);
  }

  // Opened only if the planner actually asks something.
  let reader = deps.reader;

  // Approval prompts arrive on the same socket as research steps. The reader is
  // created on demand so a run that never triggers one still needs no stdin.
  const handleApproval = createApprovalHandler(sessionId, {
    respond: (sessionId, approvalId, granted) => api.respondToApproval(sessionId, approvalId, granted),
    ask: async (question) => {
      reader = reader || stdinReader();
      return (await reader.ask(question)) ?? '';
    },
    write: (text) => process.stderr.write(text),
    autoApprove,
    interactive: !oneShot && !!process.stdin.isTTY,
  });

  let spent: PlannerUsageEvent | undefined;
  // A saved session may have other turns, and other people at it: what those turns ask is not this command's to grant or deny.
  const ownTurns = new Set<string>();
  const asksOther = (event: WsEvent): boolean => replying && event.type === 'approval_request' && !ownTurns.has(event.turnId ?? '');
  const stream = api.streamPlanning(sessionId, (event) => {
    if (event.type === 'planner_usage') spent = event;
    if (event.type === 'planner_turn_started' && !event.supervisor) ownTurns.add(event.turnId);
    if (asksOther(event)) return;
    renderStep(event);
    // A run snapshot, a child list or an account change is not a planner message; this stream ignores them.
    if (event.type !== 'run_snapshot' && event.type !== 'account_limits' && event.type !== 'child_tree' && event.type !== 'accounts_changed' && event.type !== 'planner_queue' && event.type !== 'settings_changed' && event.type !== 'sessions_changed' && event.type !== 'leftovers_swept' && event.type !== 'presence') void handleApproval(event);
  });

  try {
    await stream.ready;
    let plan: PlanBody;
    let models: DiscoveredModel[] = [];
    let notes: string[] = [];

    if (oneShot) {
      const result = await withSpinner('Researching codebase and building task plan', () =>
        api.generatePlan(goal, runners, workspace, sessionId, planner),
      );
      plan = result.plan;
      models = result.models ?? [];
      notes = result.notes ?? [];
    } else {
      plan = await (replying
        ? withSpinner('Thinking', () => api.sendConversationMessage(sessionId, answer ?? ''))
        : withSpinner('Researching codebase and building task plan', () => api.startConversation(sessionId, goal, runners, workspace, undefined, planner)));

      const held = replying ? heldBack(plan) : undefined;
      if (held) {
        closeStream();
        fail(held);
      }

      // A clarifying turn lands here: the planner asked something
      // instead of committing, so answer it and hand the reply back.
      while (!hasCommittedPlan(plan)) {
        stepLog.flush().forEach(renderLine);
        // Whole or in JSON, stdout is the one document, which has the question too, so the dialogue goes beside it.
        const [say, screen] = form === 'short' ? [console.log, process.stdout] as const : [console.error, process.stderr] as const;
        say(`\n${plannerSaid(lastPlannerMessage(plan), screen)}\n`);

        reader = reader || stdinReader();
        let reply = '';
        while (!reply.trim()) {
          const answer = await reader.ask('> ');
          if (answer === null) {
            reader.close();
            closeStream();
            // A turn that failed on the planner's side is no question.
            const unanswered = heldBack(plan);
            if (unanswered && lastPlannerKind(plan) !== 'error') console.error(unanswered);
            if (unanswered || lastPlannerKind(plan) === 'error') process.exit(1);
            saveLastSession(sessionId, goal, runnersOf(plan, runners), workspace);
            console.error(
              `The planner waits for your answer, and stdin has no more input. The session is saved: \`ordewell plan --reply "<answer>"${namedScope(subArgs, sessionId)}\` answers it. ` +
              'You can also answer interactively, pipe answers on stdin, or use `--no-chat` for a one-shot plan.',
            );
            if (form !== 'short') await printFullPlan(api, sessionId, workspace, form);
            process.exitCode = PLAN_ASKS_EXIT;
            return;
          }
          reply = answer!;
          if (reply.trim() === '/quit') {
            reader.close();
            console.error('Planning aborted.');
            process.exit(1);
          }
        }

        plan = await withSpinner('Thinking', () => api.sendConversationMessage(sessionId, reply));
      }
      reader?.close();
      notes = commitNotes(plan);
    }

    closeStream();
    if (isTty && lastLineLength > 0) process.stderr.write('\r\x1b[2K');
    process.stderr.write('\n');

    saveLastSession(sessionId, goal, runnersOf(plan, runners), workspace);
    // What it said beside the plan, which may be all it did; the whole plan has it.
    const said = replying && form === 'short' ? plannerWords(('conversationHistory' in plan && plan.conversationHistory) || []) : '';
    if (said) console.log(plannerSaid(said, process.stdout));
    if (form === 'short') {
      printPlan(plan, sessionId, runners, models);
      for (const note of notes) console.log(`\n${note}`);
    } else await printFullPlan(api, sessionId, workspace, form, notes);
    if (form !== 'json') console.log(`\n  ${await nextStep(api, plan, sessionId)}`);
  } catch (err) {
    reader?.close();
    closeStream();
    if (isTty && lastLineLength > 0) process.stderr.write('\r\x1b[2K');
    process.stderr.write('\n');
    const refusal = headlessPlannerRefusal(err);
    if (refusal) {
      console.error(refusal);
    } else {
      console.error(`${replying ? 'The planner could not answer' : 'Plan generation failed'}: ${err instanceof Error ? headlessSignedOut((err as Error).message) : String(err)}`);
      const hint = lostReplyHint(err, sessionId);
      if (hint) console.error(hint);
    }
    const spend = failedPlanSpend(spent);
    if (spend) console.error(spend);
    process.exit(1);
  }
}
