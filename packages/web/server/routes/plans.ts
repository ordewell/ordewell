import { Hono, type Context, type MiddlewareHandler } from 'hono';
import {
  flattenTasks,
  isCardEdit,
  NoPlanError,
  parseExecutionCommand,
  resolveUserTaskRef,
  goneTaskText,
  surfacePlan,
  surfacePlanState,
  TaskControlError,
  type AddTaskResponse,
  type CommandOutcome,
  type ConversationCompactResponse,
  type ConversationForkResponse,
  type ConversationRewindResponse,
  type ApproveReviewResponse,
  type AnswerEscalationRequest,
  type ErrorBody,
  type EscalationsResponse,
  type ExecuteCommandResponse,
  type ExecuteResponse,
  type ExecutionCommand,
  type GeneratePlanResponse,
  type IsolationDiffResponse,
  type IsolationMergeResponse,
  type MergeGateResponse,
  type TaskRevertPreviewResponse,
  type OkResponse,
  type PlanResponse,
  type PrdResponse,
  type ResolveConflictResponse,
  type ResumeRunResponse,
  type RewindTargetsResponse,
  type StopResponse,
  type TaskMessageResponse,
  type Task,
  type CancelPlanningResponse,
  type CancelResumeResponse,
  type PlanStartResponse,
  PlanOutdatedError,
  type PlanEditResponse,
  type PlanSender,
  type QueueMessageResponse,
  type UnqueueMessageResponse,
  type PlanEditRevision,
  type MachineLabel,
  type Attachment,
  attachedFiles,
  checkpointCommand,
  REPLY_IS_NO_YES,
  checkpointNotWaiting,
  RUNNER_PLAN_REFUSAL,
  callerInRunnerGroup,
  clientSurface,
  liveRunnerGroups,
  parseCallerAncestry,
  sessionPlannerChoiceOf,
  sessionRunnerListOf,
  type SessionPlannerChoice,
} from '@ordewell/core';
import { OrchestratorPool, scanWorkspaces } from '../pool/orchestratorPool';
import { isPhoneOrigin } from '../security/phoneOrigin';
import { failure, jsonObject, refuse } from './errors';
import { answerPlan } from '../phone/lightCopy';
import { callerWorkspace, sameWorkspace } from './liveSession';
import { callerMachine, recordedMachine, userActor } from './machine';

/**
 * The id of the task a reference names, as the seam resolves it — the user's
 * unique id prefix included; the reference itself when the plan holds no such
 * task, for the seam to refuse. A number whose task is gone is refused here
 * with what became of it.
 */
function idOfRef(session: ReturnType<OrchestratorPool['session']>, ref: string): string {
  const { tasks = [], taskNumbers } = session.planState ?? {};
  const task = resolveUserTaskRef(tasks, ref, taskNumbers);
  const gone = task ? undefined : goneTaskText(taskNumbers, tasks, ref);
  if (gone) throw new TaskControlError(gone);
  return task?.id ?? ref;
}

/** One execution button's command, run as the user (ADR-0029): a refusal becomes the 400 the surface already shows. */
async function runUserCommand(session: ReturnType<OrchestratorPool['session']>, command: ExecutionCommand, from: MachineLabel | undefined): Promise<Extract<CommandOutcome, { ok: true }>> {
  const outcome = await session.execute(command, userActor(from));
  if (!outcome.ok) throw new TaskControlError(outcome.message);
  return outcome;
}

/**
 * The planner a request starting a session names (ADR-0085): absent from an
 * older client, whose session takes the default; null for one naming no
 * planner Ordewell knows, which is refused rather than read past.
 */
function startingPlanner(raw: unknown): SessionPlannerChoice | undefined | null {
  if (raw === undefined) return undefined;
  return sessionPlannerChoiceOf(raw) ?? null;
}

const UNKNOWN_PLANNER = 'planner must name a planner, as { provider, model?, effort? }';

/**
 * The planner the client's environment names, with the model and effort it
 * names beside it (ADR-0085): absent, or null for one that names no planner.
 */
function inheritedPlannerOf(raw: unknown): SessionPlannerChoice | undefined | null {
  if (raw === undefined) return undefined;
  return sessionPlannerChoiceOf(raw) ?? null;
}

const UNKNOWN_INHERITED_PLANNER = 'inheritedPlanner must name a planner, as { provider, model?, effort? }';

/**
 * The runner list a request starting a session carries (ADR-0086): absent
 * from an older client, whose session takes the default; a refusal's words
 * for anything but a list of runner ids this daemon has a manifest for.
 */
function startingRunners(pool: OrchestratorPool, raw: unknown): { list?: string[] } | { refused: string } {
  if (raw === undefined) return {};
  const list = sessionRunnerListOf(raw);
  if (!list) return { refused: 'enabledRunners must be a list of runner ids' };
  const unknown = pool.unknownRunners(list);
  if (unknown.length > 0) return { refused: `enabledRunners names no runner Ordewell knows: ${unknown.join(', ')}` };
  return { list };
}

/** The client a request names itself as, which an older one does not. */
function sender(client: unknown): PlanSender | undefined {
  return typeof client === 'string' && client ? { client } : undefined;
}

/** What a planner message's request adds to its words; empty for an older client, so nothing is passed on. */
function messageExtras(
  client: unknown, from: MachineLabel | undefined, queued?: unknown, attachments: Attachment[] = [],
): [{ sender?: PlanSender; takeQueued?: boolean; from?: MachineLabel; attachments?: Attachment[] }] | [] {
  const by = sender(client);
  if (!by && !from && queued !== true && attachments.length === 0) return [];
  return [{
    ...(by ? { sender: by } : {}), ...(from ? { from } : {}), ...(queued === true ? { takeQueued: true } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
  }];
}

/** The files a message names, as the live session holds them: a reference to one it does not is refused before any turn. */
function messageAttachments(c: Context, pool: OrchestratorPool, refs: unknown): Attachment[] {
  return refs === undefined ? [] : pool.session(c.req.param('sessionId') ?? '', callerWorkspace(c)).attachedFiles(refs);
}

/**
 * The plan the client says it edited, and the one its edit left. With none
 * named there is nothing to check, so no third argument is passed on.
 */
function editRevision(c: Context, pool: OrchestratorPool): { passed: [PlanEditRevision] | []; answer: () => PlanEditResponse } {
  const baseRevision = c.req.query('revision') || undefined;
  const from = recordedMachine(c, pool, c.req.param('sessionId') ?? '');
  let revision: string | undefined;
  const checked = baseRevision === undefined ? undefined : { baseRevision, landed: (left: string) => { revision = left; } };
  return {
    passed: checked || from ? [{ ...checked, ...(from ? { from } : {}) }] : [],
    answer: () => ({ ok: true, ...(revision !== undefined ? { revision } : {}) }),
  };
}

/** A stale edit is answered with the plan as it is now (ADR-0084 M8); every other refusal as `failure` says it. */
function editFailure(c: Context, pool: OrchestratorPool, err: unknown) {
  if (!(err instanceof PlanOutdatedError)) return failure(c, err, 'task edit');
  const plan = pool.live(c.req.param('sessionId') ?? '', callerWorkspace(c))?.planState;
  return c.json({ error: err.message, code: 'plan_outdated', ...(plan ? { plan: surfacePlan(plan) } : {}) } satisfies ErrorBody, 409);
}

export function plansRoute(pool: OrchestratorPool) {
  const router = new Hono();
  router.use('/:sessionId', sameWorkspace(pool, 'sessionId'));
  router.use('/:sessionId/*', sameWorkspace(pool, 'sessionId'));

  // Whatever a phone sends a second time, one id is one start.
  const phoneStartsOnce: MiddlewareHandler = async (c, next) => {
    if (!isPhoneOrigin(c.req.raw)) return next();
    try {
      const { workspace } = await jsonObject<{ workspace?: unknown }>(c);
      const ws = (typeof workspace === 'string' && workspace) || callerWorkspace(c) || process.cwd();
      await pool.startOnce(c.req.param('sessionId') ?? '', ws, next);
    } catch (err) {
      return failure(c, err, 'start session');
    }
  };
  for (const start of ['generate', 'start', 'converse/start']) router.post(`/:sessionId/${start}`, phoneStartsOnce);

  router.post('/:sessionId/generate', async (c) => {
    try {
      const { goal, runners, workspace, model, planner: namedPlanner, inheritedPlanner: shellPlanner, enabledRunners } = await jsonObject<{
        goal?: string; runners?: string[]; workspace?: string; model?: string; planner?: unknown; inheritedPlanner?: unknown; enabledRunners?: unknown;
      }>(c);
      if (!goal) return c.json({ error: 'goal is required' }, 400);
      const planner = startingPlanner(namedPlanner);
      if (planner === null) return refuse(c, 400, UNKNOWN_PLANNER);
      const inheritedPlanner = inheritedPlannerOf(shellPlanner);
      if (inheritedPlanner === null) return refuse(c, 400, UNKNOWN_INHERITED_PLANNER);
      const list = startingRunners(pool, enabledRunners);
      if ('refused' in list) return refuse(c, 400, list.refused);
      const ws = workspace || c.req.query('workspace') || process.cwd();
      const queryRunners = c.req.query('runners');
      // No runners in the request means "whatever is enabled", not claude-code:
      // a hard-coded default here contradicts the /runners toggle state and
      // fails planning for anyone who disabled claude-code. Left undefined for
      // the session to read after its planner gate, since before the installed
      // agents are detected the enabled default is not known yet.
      const runnerList: string[] | undefined = Array.isArray(runners) ? runners : (runners ? [runners] : (queryRunners ? queryRunners.split(',').map(s => s.trim()).filter(Boolean) : undefined));
      const plan = await pool.generatePlan(c.req.param('sessionId'), goal, runnerList, ws, model, {
        ...(planner ? { planner } : {}), ...(inheritedPlanner ? { inheritedPlanner } : {}), ...(list.list ? { enabledRunners: list.list } : {}),
      });
      const { models, modelsByRunner } = await pool.getProviderModels(ws);
      const notes = (pool.session(c.req.param('sessionId'), ws).planState?.conversationHistory ?? [])
        .filter((e) => e.kind === 'system')
        .map((e) => e.content);
      return c.json({ plan: surfacePlanState(plan), models, modelsByRunner, ...(notes.length > 0 ? { notes } : {}) } satisfies GeneratePlanResponse);
    } catch (err) {
      return failure(c, err, 'generate', { message: 'Plan generation failed' });
    }
  });

  // Planning `ordewell mcp` starts (ADR-0083): answered with the session id
  // once the goal is admitted, refusals included, while its first turn runs on
  // asking nobody. The caller's process chain is judged first (S4 layer 2): a
  // runner a live host records never starts a plan of its own.
  router.post('/:sessionId/start', async (c) => {
    try {
      const { goal, runners, workspace, ancestry } = await jsonObject<{ goal?: unknown; runners?: unknown; workspace?: unknown; ancestry?: unknown }>(c);
      if (typeof goal !== 'string' || !goal.trim()) return c.json({ error: 'goal is required' }, 400);
      const ws = (typeof workspace === 'string' && workspace) || c.req.query('workspace') || process.cwd();
      const runnerList = Array.isArray(runners) && runners.every((r) => typeof r === 'string') ? runners as string[] : undefined;
      // Every workspace a runner of this machine may be working for: the caller's runner need not be planning here.
      const groups = liveRunnerGroups([ws, ...pool.workspacesHeld(), ...scanWorkspaces()]);
      if (callerInRunnerGroup(parseCallerAncestry(ancestry), groups)) return refuse(c, 403, RUNNER_PLAN_REFUSAL, 'refused');
      const sessionId = c.req.param('sessionId');
      await pool.startUnattendedPlanning(sessionId, goal, runnerList, ws);
      return c.json({ sessionId } satisfies PlanStartResponse);
    } catch (err) {
      return failure(c, err, 'start planning', { message: 'Planning failed' });
    }
  });

  router.post('/:sessionId/execute', async (c) => {
    try {
      const session = pool.session(c.req.param('sessionId'), callerWorkspace(c));
      // The daemon contract keeps `no_plan` distinct from a plain refusal; the
      // seam refuses either way, so the code it cannot carry is kept here. A
      // run under way is no refusal: executing then approves what waits (#95).
      if (!session.planState || session.planTasks.length === 0) throw new NoPlanError('execute');
      const { message } = await runUserCommand(session, { command: 'run_plan' }, callerMachine(c, pool));
      return c.json({ status: 'running', message } satisfies ExecuteResponse);
    } catch (err) {
      return failure(c, err, 'execute');
    }
  });

  // Resume run (ADR-0081): `resume_run` as the user, its result typed beside its line. The load
  // `pool.session` makes spawns nothing; this act is what lands, continues and starts.
  router.post('/:sessionId/resume-run', async (c) => {
    try {
      const session = pool.session(c.req.param('sessionId'), callerWorkspace(c));
      if (!session.planState || session.planTasks.length === 0) throw new NoPlanError('resume');
      const outcome = await runUserCommand(session, { command: 'resume_run' }, callerMachine(c, pool));
      if (outcome.payload?.kind !== 'resume') throw new Error('resume_run answered without its result');
      return c.json({ message: outcome.message, result: outcome.payload.result } satisfies ResumeRunResponse);
    } catch (err) {
      return failure(c, err, 'resume run');
    }
  });

  router.post('/:sessionId/stop', async (c) => {
    try {
      const session = pool.live(c.req.param('sessionId'), callerWorkspace(c));
      if (session) {
        const outcome = await session.execute({ command: 'stop_run' }, userActor(callerMachine(c, pool)));
        // A refused stop is no failure while nothing can start: "stopped" is still true (ADR-0029).
        if (!outcome.ok && (session.isExecuting || session.startsPending)) throw new TaskControlError(outcome.message);
        return c.json({ status: 'stopped', message: outcome.message } satisfies StopResponse);
      }
      return c.json({ status: 'stopped' } satisfies StopResponse);
    } catch (err) {
      return failure(c, err, 'stop');
    }
  });

  // Distinct from the stop route above, which halts *execution* (running
  // tasks). This aborts a planning turn in flight — a harmless no-op, not a
  // 404, when the session simply isn't planning right now.
  router.post('/:sessionId/planning/stop', async (c) => {
    try {
      // An older client sends no body at all.
      const body: unknown = await c.req.json().catch(() => ({}));
      const from = sender(typeof body === 'object' && body !== null ? Reflect.get(body, 'client') : undefined);
      const sessionId = c.req.param('sessionId');
      if (from) {
        const { cancelled, returned, returnedAttachments } = pool.stopPlanner(sessionId, callerWorkspace(c), from);
        return c.json({
          cancelled, ...(returned?.length ? { returned } : {}), ...(returnedAttachments?.length ? { returnedAttachments } : {}),
        } satisfies CancelPlanningResponse);
      }
      return c.json({ cancelled: pool.cancelPlanning(sessionId, callerWorkspace(c)) } satisfies CancelPlanningResponse);
    } catch (err) {
      return failure(c, err, 'stop planning');
    }
  });

  // Every execution button that is no more than "this command, as the user"
  // (ADR-0029, ADR-0006): the body is an ExecutionCommand, the answer is the
  // seam's own line and payload, and a refusal is the one 400 every route gives.
  // The routes beside it stay because they answer more than the seam does: a
  // `no_plan` code, the 409 for a checkpoint nobody waits at, the Merge all card.
  router.post('/:sessionId/execute-command', async (c) => {
    try {
      const parsed = parseExecutionCommand(await jsonObject(c));
      if (!parsed.ok) return refuse(c, 400, parsed.message, 'refused');
      const outcome = await pool.session(c.req.param('sessionId'), callerWorkspace(c)).execute(parsed.command, userActor(callerMachine(c, pool)));
      if (!outcome.ok) {
        // Not through TaskControlError: a Merge all that git stopped keeps the result it stopped with.
        return c.json({ error: outcome.message, code: 'refused', ...(outcome.payload ? { payload: outcome.payload } : {}) } satisfies ErrorBody, 400);
      }
      return c.json({ ok: true, message: outcome.message, ...(outcome.payload ? { payload: outcome.payload } : {}) } satisfies ExecuteCommandResponse);
    } catch (err) {
      return failure(c, err, 'execute-command');
    }
  });

  router.post('/:sessionId/tasks/:taskId/message', async (c) => {
    try {
      const { message, attachments } = await jsonObject<{ message?: unknown; attachments?: unknown }>(c);
      if (typeof message !== 'string' || !Array.isArray(attachments) || attachments.length === 0) return refuse(c, 400, 'message and attachments are required', 'refused');
      const session = pool.session(c.req.param('sessionId'), callerWorkspace(c));
      const outcome = await session.execute({ command: 'message_task', task: c.req.param('taskId'), text: session.withFiles(message, attachments) }, userActor(callerMachine(c, pool)));
      if (!outcome.ok) return refuse(c, 400, outcome.message, 'refused');
      return c.json({ ok: true, message: outcome.message, ...(outcome.payload ? { payload: outcome.payload } : {}) } satisfies ExecuteCommandResponse);
    } catch (err) {
      return failure(c, err, 'message a task');
    }
  });

  router.get('/:sessionId/escalations', (c) => {
    try {
      return c.json({ escalations: pool.session(c.req.param('sessionId'), callerWorkspace(c)).escalations() } satisfies EscalationsResponse);
    } catch (err) {
      return failure(c, err, 'escalations');
    }
  });

  // Always the user's: a planner or a supervisor has no route here (ADR-0053).
  router.post('/:sessionId/escalations/answer', async (c) => {
    try {
      const { id, option, note, confirmed } = await jsonObject<Partial<AnswerEscalationRequest>>(c);
      if (typeof id !== 'string' || typeof option !== 'string') return refuse(c, 400, 'id and option are required', 'refused');
      const from = callerMachine(c, pool);
      // No raise here, only the machine, and neither argument for a client that names none.
      const labelled: [raiseTokens?: number, from?: MachineLabel] = from ? [undefined, from] : [];
      const outcome = await pool.session(c.req.param('sessionId'), callerWorkspace(c)).answerEscalation(id, option, typeof note === 'string' ? note : undefined, confirmed === true, ...labelled);
      if (!outcome.ok) return c.json({ error: outcome.message, code: 'refused', ...(outcome.payload ? { payload: outcome.payload } : {}) } satisfies ErrorBody, 400);
      return c.json({ ok: true, message: outcome.message, ...(outcome.payload ? { payload: outcome.payload } : {}) } satisfies ExecuteCommandResponse);
    } catch (err) {
      return failure(c, err, 'escalations');
    }
  });

  // The task runner's own slash command (#66): carried to the runner, never
  // one of Ordewell's. A task that cannot take one is refused with the reason.
  router.post('/:sessionId/tasks/:taskId/commands', async (c) => {
    try {
      const body: unknown = await c.req.json().catch(() => ({}));
      const fields = typeof body === 'object' && body !== null ? body as { name?: unknown; args?: unknown } : {};
      if (typeof fields.name !== 'string' || !fields.name.trim()) return c.json({ error: 'name is required' }, 400);
      const args = typeof fields.args === 'string' ? fields.args : '';
      const id = pool.session(c.req.param('sessionId'), callerWorkspace(c)).invokeTaskCommand(c.req.param('taskId'), fields.name.trim(), args);
      return c.json({ id } satisfies TaskMessageResponse);
    } catch (err) {
      return failure(c, err, 'task edit');
    }
  });

  // Answer the checkpoint a task waits at: approve lets it go on, a delegated
  // task's child with its words and a raise, reject sends it the reason, or with `reply` the
  // person's own words, which are no no. Nothing
  // waiting — settled elsewhere, withdrawn, or no runner left to hear it — is a
  // 409, so a surface says so instead of claiming success.
  // The seam refuses a checkpoint nobody waits at too; this route keeps that
  // case apart as its own 409 and code.
  for (const answer of ['approve', 'reject'] as const) {
    router.post(`/:sessionId/tasks/:taskId/checkpoint/${answer}`, async (c) => {
      try {
        const body: unknown = await c.req.json().catch(() => ({}));
        const reason = typeof body === 'object' && body !== null && 'reason' in body && typeof body.reason === 'string' ? body.reason.trim() : '';
        const question = typeof body === 'object' && body !== null && 'question' in body && typeof body.question === 'string' ? body.question : undefined;
        const reply = typeof body === 'object' && body !== null && 'reply' in body && body.reply === true;
        if (reply && answer === 'approve') return refuse(c, 400, REPLY_IS_NO_YES, 'refused');
        const raiseTokens = typeof body === 'object' && body !== null && 'raiseTokens' in body ? body.raiseTokens : undefined;
        const raise = typeof raiseTokens === 'number' && Number.isSafeInteger(raiseTokens) && raiseTokens > 0 ? raiseTokens : undefined;
        if (raiseTokens !== undefined && raise === undefined) return refuse(c, 400, 'A raise is a whole number of tokens, 1 or more.', 'refused');
        const session = pool.session(c.req.param('sessionId'), callerWorkspace(c));
        const taskId = idOfRef(session, c.req.param('taskId'));
        // Resolved once: the pre-check and the seam judge the same task, the
        // user's unique id prefix included (ADR-0029).
        if (!session.awaitsCheckpoint(taskId)) return refuse(c, 409, checkpointNotWaiting(), 'checkpoint_not_waiting');
        const { message } = await runUserCommand(session, checkpointCommand(taskId, reply ? 'reply' : answer, { reason, raiseTokens: raise, question }), callerMachine(c, pool));
        return c.json({ ok: true, message } satisfies OkResponse);
      } catch (err) {
        return failure(c, err, 'task edit');
      }
    });
  }

  // What a task waits on at its merge gate (ADR-0020), for a surface that asks
  // before a force start passes it. Empty when nothing gates the task.
  router.get('/:sessionId/tasks/:taskId/merge-gate', (c) => {
    try {
      const session = pool.session(c.req.param('sessionId'), callerWorkspace(c));
      const tasks = flattenTasks(session.planState?.tasks ?? []);
      // Named as the seam names a task, so a surface asks about the reference the user typed.
      const mergeGate = session.mergeGate(idOfRef(session, c.req.param('taskId'))).map((id) => {
        const dep = tasks.find((t) => t.id === id);
        return { id, order: dep?.order ?? 0, title: dep?.title ?? id };
      });
      return c.json({ mergeGate } satisfies MergeGateResponse);
    } catch (err) {
      return failure(c, err, 'task edit');
    }
  });

  // What reverting a task would do now (ADR-0054), for a surface that confirms
  // before it sends `revert_task`. A refusal is the answer here, not an error.
  router.get('/:sessionId/tasks/:taskId/revert-preview', async (c) => {
    try {
      const session = pool.session(c.req.param('sessionId'), callerWorkspace(c));
      return c.json((await session.revertPreview(idOfRef(session, c.req.param('taskId')))) satisfies TaskRevertPreviewResponse);
    } catch (err) {
      return failure(c, err, 'task edit');
    }
  });

  // Isolated-run handoff (ADR-0013). A merge that conflicts or fails is an
  // outcome the surface reports, not a malformed request, so it answers 200.
  router.get('/:sessionId/isolation/diff', async (c) => {
    try {
      return c.json({ diff: await pool.session(c.req.param('sessionId'), callerWorkspace(c)).reviewRunDiff() } satisfies IsolationDiffResponse);
    } catch (err) {
      return failure(c, err, 'task edit');
    }
  });

  router.post('/:sessionId/isolation/merge', async (c) => {
    try {
      // A merge git stopped is still an outcome the Merge all card shows: the seam refuses it, with the result.
      const body: unknown = await c.req.json().catch(() => ({}));
      const yes = (name: string) => typeof body === 'object' && body !== null && Reflect.get(body, name) === true;
      const outcome = await pool.session(c.req.param('sessionId'), callerWorkspace(c)).execute({
        command: 'merge_all',
        ...(yes('pastChecks') ? { pastChecks: true } : {}),
        ...(yes('besideOps') ? { besideOps: true } : {}),
      }, userActor(callerMachine(c, pool)));
      if (outcome.payload?.kind === 'merge') return c.json(outcome.payload.result satisfies IsolationMergeResponse);
      // Not a refusal of the request: the user is asked, the checks or ops tasks named, and the yes comes in the body.
      if (outcome.payload?.kind === 'merge_hold') return refuse(c, 409, outcome.message, 'merge_past_check');
      if (outcome.payload?.kind === 'merge_beside_ops') return refuse(c, 409, outcome.message, 'merge_beside_ops');
      if (!outcome.ok) throw new TaskControlError(outcome.message);
      // The run is already merged and closed: the seam's ok answer with nothing to merge is information, not a fault.
      if (!outcome.payload) return c.json({ outcome: 'nothing', message: outcome.message } satisfies IsolationMergeResponse);
      throw new Error('Merge all answered without its result.');
    } catch (err) {
      return failure(c, err, 'task edit');
    }
  });

  for (const [segment, run] of [
    ['discard', (s: ReturnType<typeof pool.session>) => s.discardRun()],
    ['cleanup', (s: ReturnType<typeof pool.session>) => s.cleanupRun()],
    // An older app's choice: it starts on the same commit, and the edits stay where they are.
    ['stash-and-continue', (s: ReturnType<typeof pool.session>) => s.continueFromLastCommit()],
    ['from-last-commit', (s: ReturnType<typeof pool.session>) => s.continueFromLastCommit()],
    ['run-without', (s: ReturnType<typeof pool.session>) => s.continueWithoutIsolation()],
  ] as const) {
    router.post(`/:sessionId/isolation/${segment}`, async (c) => {
      try {
        await run(pool.session(c.req.param('sessionId'), callerWorkspace(c)));
        return c.json({ ok: true } satisfies OkResponse);
      } catch (err) {
        return failure(c, err, 'task edit');
      }
    });
  }

  router.post('/:sessionId/tasks/:taskId/resolve-conflict', async (c) => {
    try {
      const plan = await pool.session(c.req.param('sessionId'), callerWorkspace(c)).resolveConflictAsTask(c.req.param('taskId'));
      return c.json({ plan: plan && surfacePlan(plan) } satisfies ResolveConflictResponse);
    } catch (err) {
      return failure(c, err, 'task edit');
    }
  });

  router.put('/:sessionId/tasks/:taskId', async (c) => {
    try {
      const changes = await jsonObject<Partial<Task>>(c);
      // JSON cannot carry undefined, so a null is a client clearing the model.
      if (changes.assignedModel === null) changes.assignedModel = undefined;
      // Moving the task onto another runner is a new pick (ADR-0052).
      if (typeof changes.assignedRunner === 'string') await pool.refuseBlockedTaskRunner(c.req.param('sessionId'), callerWorkspace(c), c.req.param('taskId'), changes.assignedRunner);
      // One edit, whatever it holds: the session takes the fields a direct
      // edit may set, moves the runner with what it scopes, checks the
      // dependency list against the whole plan, and lands it as one save. An
      // empty patch still asks whether the task exists at all.
      const revision = editRevision(c, pool);
      const result = await pool.session(c.req.param('sessionId'), callerWorkspace(c)).updateTask(c.req.param('taskId'), changes, ...revision.passed);
      if (!result) return refuse(c, 404, 'Task not found', 'task_not_found');
      return c.json(revision.answer());
    } catch (err) {
      return editFailure(c, pool, err);
    }
  });

  // The card's edit, whose not-started precondition the session derives from
  // its own run facts: a PUT of the same fields is the wider direct edit.
  router.post('/:sessionId/tasks/:taskId/card-edit', async (c) => {
    try {
      const edit = await jsonObject(c);
      if (!isCardEdit(edit)) return refuse(c, 400, 'Unknown card edit');
      if (edit.kind === 'runner') await pool.refuseBlockedTaskRunner(c.req.param('sessionId'), callerWorkspace(c), c.req.param('taskId'), edit.runner);
      const revision = editRevision(c, pool);
      const result = await pool.session(c.req.param('sessionId'), callerWorkspace(c)).cardEdit(c.req.param('taskId'), edit, ...revision.passed);
      if (!result) return refuse(c, 404, 'Task not found', 'task_not_found');
      return c.json(revision.answer());
    } catch (err) {
      return editFailure(c, pool, err);
    }
  });

  router.delete('/:sessionId/tasks/:taskId', async (c) => {
    try {
      const revision = editRevision(c, pool);
      const result = await pool.session(c.req.param('sessionId'), callerWorkspace(c)).removeTask(c.req.param('taskId'), ...revision.passed);
      if (!result) return refuse(c, 404, 'Task not found', 'task_not_found');
      return c.json(revision.answer());
    } catch (err) {
      return editFailure(c, pool, err);
    }
  });

  router.post('/:sessionId/tasks', async (c) => {
    try {
      const body = await jsonObject<Partial<Task>>(c);
      const revision = editRevision(c, pool);
      // The answer names the task the edit added: the editor tells it once the
      // add has landed, with the id and order it landed with.
      let created: AddTaskResponse['task'];
      const options = [{ ...revision.passed.at(0), added: (task: { id: string; order: number }) => { created = task; } }];
      const result = await pool.session(c.req.param('sessionId'), callerWorkspace(c)).addTask(body, ...options);
      if (!result) return refuse(c, 404, 'Session not found', 'session_not_found');
      return c.json({ ...revision.answer(), ...(created ? { task: created } : {}) } satisfies AddTaskResponse);
    } catch (err) {
      return editFailure(c, pool, err);
    }
  });

  router.post('/:sessionId/review/approve', async (c) => {
    try {
      const session = pool.session(c.req.param('sessionId'), callerWorkspace(c));
      const plan = session.planState;
      if (!plan) throw new NoPlanError('review');
      const { message } = await runUserCommand(session, { command: 'approve_review' }, callerMachine(c, pool));
      return c.json({ plan: surfacePlan(plan), message } satisfies ApproveReviewResponse);
    } catch (err) {
      return failure(c, err, 'review approve');
    }
  });

  // Conversational planning (ADR-0002): start the planner dialogue. The
  // response's plan carries conversationHistory; when tasks are non-empty the
  // planner committed the plan.
  router.post('/:sessionId/converse/start', async (c) => {
    try {
      const { goal, runners, workspace, model, surface, attachments: refs, planner: namedPlanner, inheritedPlanner: shellPlanner, enabledRunners } = await jsonObject<{
        goal?: string; runners?: string[]; workspace?: string; model?: string; surface?: unknown; attachments?: unknown; planner?: unknown; inheritedPlanner?: unknown; enabledRunners?: unknown;
      }>(c);
      if (!goal) return c.json({ error: 'goal is required' }, 400);
      const planner = startingPlanner(namedPlanner);
      if (planner === null) return refuse(c, 400, UNKNOWN_PLANNER);
      const inheritedPlanner = inheritedPlannerOf(shellPlanner);
      if (inheritedPlanner === null) return refuse(c, 400, UNKNOWN_INHERITED_PLANNER);
      const list = startingRunners(pool, enabledRunners);
      if ('refused' in list) return refuse(c, 400, list.refused);
      const ws = workspace || c.req.query('workspace') || process.cwd();
      // The session may not be open yet: its files are where the upload route kept them.
      const attachments = attachedFiles({ baseDir: ws, sessionId: c.req.param('sessionId') }, refs);
      // As in generate: none requested is read by the session, after its gate.
      const runnerList: string[] | undefined = Array.isArray(runners) ? runners : (runners ? [runners] : undefined);
      const from = callerMachine(c, pool);
      const plan = await pool.startPlanning(c.req.param('sessionId'), goal, runnerList, ws, model, {
        surface: clientSurface(surface), ...(from ? { from } : {}), ...(attachments.length > 0 ? { attachments } : {}),
        ...(planner ? { planner } : {}), ...(inheritedPlanner ? { inheritedPlanner } : {}), ...(list.list ? { enabledRunners: list.list } : {}),
      });
      return answerPlan(c, { plan: surfacePlan(plan) } satisfies PlanResponse);
    } catch (err) {
      return failure(c, err, 'converse start', { message: 'Planning failed' });
    }
  });

  // One branch for every user reply — clarifying answers, outline confirm.
  // The planner decides what happens next.
  router.post('/:sessionId/converse/message', async (c) => {
    try {
      const { message, surface, client, attachments: refs } = await jsonObject<{ message?: string; surface?: unknown; client?: unknown; attachments?: unknown }>(c);
      const attachments = messageAttachments(c, pool, refs);
      if (!message && attachments.length === 0) return c.json({ error: 'message is required' }, 400);
      const plan = await pool.continuePlanning(c.req.param('sessionId'), message ?? '', callerWorkspace(c), clientSurface(surface), ...messageExtras(client, callerMachine(c, pool), undefined, attachments));
      return answerPlan(c, { plan: surfacePlan(plan) } satisfies PlanResponse);
    } catch (err) {
      return failure(c, err, 'conversation message');
    }
  });

  // Send now (ADR-0023): stops the planner turn in flight — never the run's
  // tasks — and answers this message in the turn that replaces it, ahead of
  // anything waiting. With no turn in flight it is the plain send above.
  router.post('/:sessionId/converse/message/now', async (c) => {
    try {
      const { message, surface, client, queued, attachments: refs } = await jsonObject<{ message?: string; surface?: unknown; client?: unknown; queued?: unknown; attachments?: unknown }>(c);
      const attachments = messageAttachments(c, pool, refs);
      if (!message && queued !== true && attachments.length === 0) return c.json({ error: 'message is required' }, 400);
      const plan = await pool.forceSendPrompt(c.req.param('sessionId'), message ?? '', callerWorkspace(c), clientSurface(surface), ...messageExtras(client, callerMachine(c, pool), queued, attachments));
      return answerPlan(c, { plan: surfacePlan(plan) } satisfies PlanResponse);
    } catch (err) {
      return failure(c, err, 'conversation message');
    }
  });

  // A message typed behind a turn waits in the queue every client of the
  // session is shown (ADR-0084 M8). Answered at once: the stream says what
  // becomes of it.
  router.post('/:sessionId/converse/queue', async (c) => {
    try {
      const { message, surface, client, attachments: refs } = await jsonObject<{ message?: string; surface?: unknown; client?: unknown; attachments?: unknown }>(c);
      const attachments = messageAttachments(c, pool, refs);
      if (!message && attachments.length === 0) return c.json({ error: 'message is required' }, 400);
      const by = sender(client);
      const from = callerMachine(c, pool);
      const id = pool.userSpokeIn(c.req.param('sessionId'), callerWorkspace(c)).queuePrompt(message ?? '', {
        surface: clientSurface(surface), ...(by ? { sender: by } : {}), ...(from ? { from } : {}), ...(attachments.length > 0 ? { attachments } : {}),
      });
      return c.json({ ...(id ? { id } : {}) } satisfies QueueMessageResponse);
    } catch (err) {
      return failure(c, err, 'conversation message');
    }
  });

  router.delete('/:sessionId/converse/queue/:queueId', (c) => {
    try {
      const back = pool.session(c.req.param('sessionId'), callerWorkspace(c)).unqueuePrompt(c.req.param('queueId'));
      return c.json((back === undefined
        ? { removed: false }
        : { removed: true, text: back.text, ...(back.attachments?.length ? { attachments: [...back.attachments] } : {}) }) satisfies UnqueueMessageResponse);
    } catch (err) {
      return failure(c, err, 'conversation message');
    }
  });

  // What waits on the planner's usage limit then goes with the user's next
  // message instead of at the reset; `cancelled` is false when nothing waited.
  router.post('/:sessionId/converse/resend/cancel', (c) => {
    try {
      const cancelled = pool.session(c.req.param('sessionId'), callerWorkspace(c)).cancelPlannerResend();
      return c.json({ cancelled } satisfies CancelResumeResponse);
    } catch (err) {
      return failure(c, err, 'cancel resend', { fallback: 404, message: 'Not found' });
    }
  });

  // Fork and rewind act on the conversation, never on the plan: the task list
  // rides along as-is (ADR-0002, update of 2026-09-25). A rewind is a fork from
  // just before a user message; the original session is left as it was.
  router.post('/:sessionId/conversation/fork', (c) => {
    try {
      const fork = pool.forkConversation(c.req.param('sessionId'), callerWorkspace(c));
      return c.json({ ...fork, plan: surfacePlan(fork.plan) } satisfies ConversationForkResponse);
    } catch (err) {
      return failure(c, err, 'conversation edit');
    }
  });

  router.get('/:sessionId/conversation/rewind-targets', (c) => {
    try {
      return c.json({ targets: pool.session(c.req.param('sessionId'), callerWorkspace(c)).rewindTargets() } satisfies RewindTargetsResponse);
    } catch (err) {
      return failure(c, err, 'conversation edit');
    }
  });

  router.post('/:sessionId/conversation/rewind', async (c) => {
    try {
      const { index } = await jsonObject<{ index?: number }>(c);
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) return c.json({ error: 'index must be a non-negative integer' }, 400);
      const rewound = pool.rewindConversation(c.req.param('sessionId'), index, callerWorkspace(c));
      return c.json({ ...rewound, plan: surfacePlan(rewound.plan) } satisfies ConversationRewindResponse);
    } catch (err) {
      return failure(c, err, 'conversation edit');
    }
  });

  // The summary is one planner call, so this can take as long as a reply and
  // fail like one — a failure leaves the conversation exactly as it was.
  router.post('/:sessionId/conversation/compact', async (c) => {
    try {
      const compacted = await pool.compactConversation(c.req.param('sessionId'), callerWorkspace(c));
      return c.json({ ...compacted, plan: surfacePlan(compacted.plan) } satisfies ConversationCompactResponse);
    } catch (err) {
      return failure(c, err, 'conversation edit');
    }
  });

  // Retry compaction of a planner paused on its context (ADR-0002): the
  // paused turn opens again on the inputs it kept, and this answers once it
  // has landed — or paused again, which the plan's pause says. A stop of the
  // planner ends it, as it ends any turn.
  router.post('/:sessionId/conversation/compact/retry', async (c) => {
    try {
      const plan = await pool.retryPlannerCompaction(c.req.param('sessionId'), callerWorkspace(c));
      return answerPlan(c, { plan: surfacePlan(plan) } satisfies PlanResponse);
    } catch (err) {
      return failure(c, err, 'retry compaction');
    }
  });

  router.get('/:sessionId/prd', (c) => {
    try {
      const plan = pool.live(c.req.param('sessionId'), callerWorkspace(c))?.planState;
      if (!plan?.prdMarkdown) return refuse(c, 404, 'No PRD found');
      return c.json({ prdMarkdown: plan.prdMarkdown } satisfies PrdResponse);
    } catch (err) {
      return failure(c, err, 'prd');
    }
  });

  return router;
}
