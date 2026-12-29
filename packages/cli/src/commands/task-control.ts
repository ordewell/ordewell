import { flag, flagGiven, goneText, hasFlag, numbersOf, optionArgs, positionals, readLastSession, resolveTaskId, textAfter, workspaceOf } from '../utils';
import { askYesNo, fail } from './shared';
import { andBelow, belowFailure, findBelow, oneLine, parseBelow, planNamed, plansUnder, questionOf, wholeTitle, type BelowTask } from './belowRoot';
import { ensureDaemon, resolvePort } from '../daemon';
import { ApiClient, type PlanBody } from '../apiClient';
import { visibleQuestion } from '../tui/ansi';
import { parseCount, pastGateConfirmation, resolveUserTaskRef, taskActionCommand, titledTaskRef, type TaskAction } from '@ordewell/core';

/** The options of every command that names a task. */
const TASK_OPTIONS = ['--session-id', '--workspace', '--port'];

type Action = Extract<TaskAction, 'run' | 'force-start' | 'retry' | 'cancel'>;

/**
 * Resolve `--session-id` (falling back to the last planned session) and the
 * task as the user typed it, with the client to send it by. The reference is
 * resolved by whoever acts on it: the command seam, for a control.
 */
async function sessionAndRef(
  subArgs: string[],
  usage: string,
  injectedApi: ApiClient | undefined,
  takesBelow = false,
): Promise<{ api: ApiClient; sessionId: string; ref: string; workspace: string }> {
  const options = optionArgs(subArgs);
  const workspace = workspaceOf(options);
  let sessionId = flag(options, '--session-id');
  if (!sessionId) {
    const last = readLastSession(workspace);
    if (!last) {
      console.error(`No session specified. Use --session-id <id> or run \`ordewell plan\` in ${workspace} first.`);
      process.exit(1);
    }
    sessionId = last.sessionId;
  }

  const ref = positionals(subArgs)[0];
  if (!ref) {
    console.error(usage);
    process.exit(1);
  }

  if (!takesBelow && parseBelow(ref)) fail(NOT_BELOW(ref));

  const api = injectedApi || new ApiClient(await ensureDaemon(resolvePort(options)), workspace);
  return { api, sessionId, ref, workspace };
}

const NOT_BELOW = (ref: string): string => `${ref} is a task of a subplanner's plan, and it can only be stopped (\`ordewell cancel\`), messaged (\`ordewell continue\`) or answered (\`ordewell checkpoint\`) from here. For anything else ask its subplanner: \`ordewell tui\`.`;

/**
 * Acts on one task of a plan below the root, `1/2:#3`: that plan's own task,
 * never the root's of the same number, and the answer says which plan it was.
 */
async function actBelow(api: ApiClient, sessionId: string, ref: string, what: { failed: string; cannot: string }, act: (at: BelowTask) => Promise<{ message: string }>): Promise<void> {
  let at: BelowTask;
  let message: string;
  try {
    at = await findBelow(api, sessionId, ref);
    ({ message } = await act(at));
  } catch (err) {
    fail(`${what.failed}: ${belowFailure(err, what.cannot)}`);
  }
  console.log(`In ${planNamed(at.plan)}: ${message}`);
}

/**
 * A task-scoped control: the task is sent as typed (an id, "#order" or title)
 * and the daemon's command seam resolves it, so there is no plan to fetch first.
 */
export async function withTaskRef(
  subArgs: string[],
  usage: string,
  injectedApi: ApiClient | undefined,
  run: (api: ApiClient, sessionId: string, ref: string) => Promise<void>,
  /** What it does to a task of a plan below the root; a command without it refuses one. */
  below?: (api: ApiClient, sessionId: string, ref: string) => Promise<void>,
): Promise<void> {
  const { api, sessionId, ref } = await sessionAndRef(subArgs, usage, injectedApi, below !== undefined);
  await (below && parseBelow(ref) ? below : run)(api, sessionId, ref);
}

/** `ordewell status` alone lists sessions; the task numbers print only for one session. */
export const taskNotFoundHint = (sessionId: string): string =>
  `Run ordewell status --session-id ${sessionId} to see the task numbers, ids and titles.`;

/**
 * A plan edit that names a task: not a control, so no seam resolves the name
 * and the task's id is looked up in the plan here.
 */
export async function withResolvedTask(
  subArgs: string[],
  usage: string,
  injectedApi: ApiClient | undefined,
  run: (api: ApiClient, sessionId: string, taskId: string, plan: PlanBody) => Promise<void>,
): Promise<void> {
  const { api, sessionId, ref, workspace } = await sessionAndRef(subArgs, usage, injectedApi);

  let plan;
  try {
    plan = (await api.getSession(sessionId, workspace)).plan;
  } catch (err) {
    console.error(`Failed to load session: ${(err as Error).message}`);
    process.exit(1);
  }

  const taskId = resolveTaskId(plan, ref);
  if (!taskId) fail(goneText(plan, ref) ?? `Task not found: "${ref}"`, taskNotFoundHint(sessionId));

  await run(api, sessionId, taskId, plan);
}

/** Starting a task outside the scheduler, which is what can pass a merge gate. */
const PASSES_GATE: ReadonlySet<Action> = new Set<Action>(['run', 'force-start']);

/**
 * Whether a start passes a merge gate (ADR-0020): asks first, naming the work
 * the task would act without; `--yes` is the scriptable way to have asked
 * already. A start the user confirmed past a gate is the force start that
 * passes it — the seam refuses `run_task` for a gated task.
 */
async function confirmPastGate(subArgs: string[], api: ApiClient, sessionId: string, ref: string, confirm: (question: string) => Promise<boolean>): Promise<boolean> {
  // A daemon that cannot say (an older one, or a session it does not hold) is
  // left to answer the start itself.
  const unmerged = await api.getMergeGate(sessionId, ref).catch(() => []);
  if (unmerged.length === 0) return false;
  if (hasFlag(subArgs, '--yes')) return true;
  const question = `${pastGateConfirmation(unmerged.map((d) => titledTaskRef({ ...d, title: wholeTitle(d.title) })))} Start it anyway?`;
  if (!(await confirm(question))) fail('Not started: nothing was changed. Pass --yes to start it without a prompt.');
  return true;
}

/** A delegated task's plans are on no screen here, so stopping them is asked first, as in the TUI. */
async function stopBelow(subArgs: string[], api: ApiClient, sessionId: string, ref: string, confirm: (question: string) => Promise<boolean>): Promise<void> {
  await actBelow(api, sessionId, ref, { failed: 'Failed to cancel task', cannot: 'stop a task in a subplanner\'s plan' }, async (at) => {
    if (at.task.type === 'delegated' && !hasFlag(subArgs, '--yes')) {
      const below = andBelow(await plansUnder(api, sessionId, at));
      if (!(await confirm(`${ref} "${wholeTitle(at.task.title)}" is a plan of its own: its tasks${below} stop with it. Stop it?`))) fail('Not stopped: nothing was changed. Pass --yes to stop it without a prompt.');
    }
    return api.stopChildTask(sessionId, at.plan.sessionId, at.task.id);
  });
}

function makeHandler(action: Action, command: string = action) {
  const yes = PASSES_GATE.has(action) ? ' [--yes]' : '';
  return async function handle(subArgs: string[], injectedApi?: ApiClient, confirm: (question: string) => Promise<boolean> = askYesNo): Promise<void> {
    await withTaskRef(
      subArgs,
      `Usage: ordewell ${command} <task-id-or-order> [--session-id <id>] [--workspace /path]${yes}`,
      injectedApi,
      async (api, sessionId, ref) => {
        const pastGate = PASSES_GATE.has(action) ? await confirmPastGate(subArgs, api, sessionId, ref, confirm) : false;
        const control: Action = pastGate && action === 'run' ? 'force-start' : action;
        try {
          const { message } = await api.execute(sessionId, taskActionCommand(control, ref));
          console.log(message);
        } catch (err) {
          console.error(`Failed to ${control} task: ${(err as Error).message}`);
          process.exit(1);
        }
      },
      action === 'cancel' ? (api, sessionId, ref) => stopBelow(subArgs, api, sessionId, ref, confirm) : undefined,
    );
  };
}

/** An absent --raise leaves the budget alone. A missing count is invalid. */
function parseRaise(args: string[]): number | null | undefined {
  const options = optionArgs(args);
  return flagGiven(options, '--raise') ? parseCount(flag(options, '--raise'), 1) : undefined;
}

/**
 * Continue a finished structured task in its saved runner session, with the
 * rest of the line as its next turn (ADR-0018, K1). The daemon starts the new
 * attempt; its progress is followed like any run (`ordewell status`). Below the
 * root the words go to the task's runner as a plain message.
 */
export async function handleContinue(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const usage = 'Usage: ordewell continue <task-id-or-order> <message> [--raise <tokens>] [--session-id <id>] [--workspace /path]';
  const message = textAfter(subArgs, 1, [...TASK_OPTIONS, '--raise']);
  const raiseTokens = parseRaise(subArgs);
  if (!message || raiseTokens === null) {
    console.error(raiseTokens === null ? `A raise is a whole number of tokens.\n${usage}` : usage);
    process.exit(1);
  }
  await withTaskRef(subArgs, usage, injectedApi, async (api, sessionId, ref) => {
    try {
      const sent = await api.execute(sessionId, { command: 'retry_task', task: ref, from: 'session', message, ...(raiseTokens !== undefined ? { raiseTokens } : {}) });
      console.log(sent.message);
    } catch (err) {
      console.error(`Failed to continue task: ${(err as Error).message}`);
      process.exit(1);
    }
  }, (api, sessionId, ref) => actBelow(api, sessionId, ref, { failed: 'Failed to message task', cannot: 'message a task in a subplanner\'s plan' },
    ({ plan, task }) => api.messageChildTask(sessionId, plan.sessionId, task.id, message)));
}

/** What a task of the root's plan asks now; undefined where the daemon is one that does not say, or knows no such task and says so itself. */
async function rootQuestion(api: ApiClient, sessionId: string, ref: string): Promise<string | undefined> {
  const { run, plan } = await api.getSession(sessionId);
  const task = run && resolveUserTaskRef(run.tasks, ref, numbersOf(plan));
  if (!task) {
    const gone = goneText(plan, ref);
    if (gone) throw new Error(gone);
    return undefined;
  }
  const question = questionOf(task);
  if (question === undefined) throw new Error(`${ref} "${oneLine(task.title)}" is not waiting at a checkpoint.`);
  return question;
}

/**
 * Answer the checkpoint a task waits at. Approving carries no note — what the
 * runner is told is only that it was approved — so one given is refused rather than
 * dropped; a rejection's reason is the rest of the line. The question is on no
 * screen here and may have been replaced since it was read, so an approval
 * shows it and asks first; at the root only on a terminal, where a script has
 * always been let through.
 */
export async function handleCheckpoint(subArgs: string[], injectedApi?: ApiClient, confirm: (question: string) => Promise<boolean> = askYesNo): Promise<void> {
  const usage = `Usage: ordewell checkpoint <task-id-or-order> approve|reject [reason] [--raise <tokens>] [--answer <words>] [--yes] [--session-id <id>] [--workspace /path]`;
  const answer = positionals(subArgs)[1];
  // A rejection asks nothing, so there the word is part of its reason.
  const reason = textAfter(answer === 'approve' ? subArgs.filter((arg) => arg !== '--yes') : subArgs, 2, [...TASK_OPTIONS, '--raise', '--answer']);
  if (answer !== 'approve' && answer !== 'reject') {
    console.error(usage);
    process.exit(1);
  }
  const said = flag(optionArgs(subArgs), '--answer')?.trim();
  const raiseTokens = parseRaise(subArgs);
  if (raiseTokens === null || (answer === 'reject' && (raiseTokens !== undefined || said !== undefined))) {
    console.error(`A raise is a whole number of tokens, and it and --answer go with approve.\n${usage}`);
    process.exit(1);
  }
  if (answer === 'approve' && reason) {
    console.error(`Approving takes no note: reject with a reason to tell the task something.\n${usage}`);
    process.exit(1);
  }
  await withTaskRef(subArgs, usage, injectedApi, async (api, sessionId, ref) => {
    const question = answer === 'approve' && !hasFlag(optionArgs(subArgs), '--yes') && (process.stdin.isTTY || confirm !== askYesNo)
      ? await rootQuestion(api, sessionId, ref).catch((err: unknown) => fail(`Failed to approve checkpoint: ${(err as Error).message}`))
      : undefined;
    if (question !== undefined && !(await confirm(`${ref} asks: ${oneLine(visibleQuestion(question), Infinity)}\nApprove it?`))) {
      fail('Not answered: nothing was changed. Pass --yes to approve it without a prompt.');
    }
    try {
      const sent = answer === 'approve'
        ? await api.approveTaskCheckpoint(sessionId, ref, { ...(said ? { reason: said } : {}), ...(raiseTokens !== undefined ? { raiseTokens } : {}), ...(question ? { question } : {}) })
        : await api.rejectTaskCheckpoint(sessionId, ref, reason || undefined);
      console.log(sent.message ?? (answer === 'approve' ? 'Checkpoint approved.' : 'Checkpoint rejected.'));
    } catch (err) {
      console.error(`Failed to ${answer} checkpoint: ${(err as Error).message}`);
      process.exit(1);
    }
  }, (api, sessionId, ref) => actBelow(api, sessionId, ref, { failed: `Failed to ${answer} checkpoint`, cannot: 'answer a task in a subplanner\'s plan' }, async ({ plan, task }) => {
    if (raiseTokens !== undefined) throw new Error('A raise is the plan above\'s to give: answer without it here.');
    const question = questionOf(task);
    if (question === undefined) throw new Error(`${ref} "${task.title}" is not waiting at a checkpoint.`);
    const asked = oneLine(visibleQuestion(question), Infinity);
    if (answer === 'approve' && !hasFlag(optionArgs(subArgs), '--yes') && !(await confirm(`${ref} "${oneLine(task.title)}" asks: ${asked}\nApprove it?`))) {
      fail(`Not answered: nothing was changed. ${ref} asks: ${asked}`, 'Pass --yes to approve it without a prompt.');
    }
    const words = answer === 'approve' ? said : reason;
    const { message } = await api.answerChildCheckpoint(sessionId, plan.sessionId, task.id, { answer, question, ...(words ? { reason: words } : {}) });
    return { message: `${message} It asked: ${asked}` };
  }));
}

export const handleRunTask = makeHandler('run', 'run-task');
export const handleForceStart = makeHandler('force-start');
export const handleRetry = makeHandler('retry');
export const handleCancel = makeHandler('cancel');
