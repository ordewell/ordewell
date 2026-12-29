import { Hono, type Context } from 'hono';
import { OrchestratorPool, getSessionList, keptWorkLine, removeSession, type RemovedSession } from '../pool/orchestratorPool';
import {
  assertWorkspaceExists,
  hasSavedSession,
  isPinnableId,
  listPins,
  markSessionOpened,
  migratePins,
  pinSession,
  unpinSession,
  type MigratePinsResponse,
  type SessionOpenedResponse,
  type SessionPinsResponse,
  listTaskLogAttempts,
  listedPlanStatus,
  machineFromHeaders,
  type DisconnectResponse,
  type ErrorBody,
  migratePlanState,
  readSession,
  sessionDataBytes,
  sessionTrimmedAt,
  readTaskLog,
  surfacePlan,
  surfacePlanState,
  type AdoptSessionResponse,
  type LastGoalResponse,
  type LegacyPlanState,
  type OkResponse,
  type SessionListResponse,
  type SessionMeta,
  type SessionResponse,
  SessionNotFoundError,
  type TaskLogAttemptsResponse,
  type TaskLogResponse,
} from '@ordewell/core';
import { failure, InvalidBodyError, jsonObject, refuse } from './errors';
import { callerWorkspace, sameWorkspace } from './liveSession';
import { answerPlan } from '../phone/lightCopy';
import { SessionParts } from '../phone/sessionParts';
import { taskLogAnswer } from '../phone/taskLogParts';
import { METERED_HEADER } from '../ws/metered';

/**
 * The meta a save of this plan writes (core's `sessionData`), for a session held
 * in memory: `lastUpdated` is stamped at each save, so it stands for the file's
 * `updatedAt`.
 */
function liveMeta(id: string, goal: string, plan: LegacyPlanState, ws: string): SessionMeta {
  const trimmedAt = sessionTrimmedAt(id, ws);
  return {
    id,
    goal: goal || '(untitled)',
    runners: plan.runners,
    taskCount: plan.tasks.flatMap((t) => [t, ...(((t as unknown) as { subtasks?: unknown[] }).subtasks || [])]).length,
    status: listedPlanStatus(plan),
    createdAt: plan.generatedAt,
    updatedAt: plan.lastUpdated,
    ...(trimmedAt ? { trimmedAt } : {}),
  };
}

const MAX_PIN_SOURCE = 4200;

export function sessionsRoute(pool: OrchestratorPool) {
  const router = new Hono();
  const parts = new SessionParts(pool);

  router.get('/', async (c) => {
    try {
      const ws = c.req.query('workspace') || process.cwd();
      // The saved status reads approved for as long as a run lasts: whether one is at work is the pool's word, or its holder's.
      // Who else is connected is said to the machine doing the work only (ADR-0084 M9).
      const caller = machineFromHeaders(c.req.header());
      const here = caller !== undefined && caller.id === pool.machine?.id;
      const sessions: SessionListResponse = await Promise.all(getSessionList(ws).map(async (meta) => {
        const connected = here ? pool.connectedTo(meta.id, ws) : [];
        // Read in the tick the saved record was, not after the disk walk: a turn that ends meanwhile saves its plan first, and the record would then lag the activity.
        const activity = pool.listedActivity(meta.id, ws, meta);
        // Walked with the event loop free between reads, so a list of long sessions holds no other request up.
        const dataBytes = await sessionDataBytes(meta.id, ws);
        return { ...meta, ...activity, ...(connected.length > 0 ? { connected } : {}), dataBytes };
      }));
      return c.json(sessions);
    } catch (err) {
      return failure(c, err, 'list sessions');
    }
  });

  // Before `/:id` too. Read afresh each time: a start screen asks once, and the answer is a file or two away.
  router.get('/last', async (c) => {
    try {
      return c.json({ last: await pool.lastGoal(workspaceOf(c)) } satisfies LastGoalResponse);
    } catch (err) {
      return failure(c, err, 'read the last session');
    }
  });

  /*
   * The workspace's one pin list (core's sessionPins): every surface reads and
   * changes it here, and nothing else writes it. Each change is told on every
   * socket of the workspace, so a pin made on one surface shows on the others.
   * Registered before `/:id`, which would take `pins` for a session id.
   */
  const workspaceOf = (c: Context): string => {
    const ws = c.req.query('workspace') || process.cwd();
    // A typo must not make a folder: the state folder is created on the first write.
    assertWorkspaceExists(ws);
    return ws;
  };
  const pinId = (c: Context): string => {
    const id = c.req.param('id');
    if (!isPinnableId(id)) throw new InvalidBodyError('Not a session id.');
    return id;
  };

  router.get('/pins', (c) => {
    try {
      return c.json({ pins: listPins(workspaceOf(c)) } satisfies SessionPinsResponse);
    } catch (err) {
      return failure(c, err, 'list pins');
    }
  });

  router.post('/pins/migrate', async (c) => {
    try {
      const ws = workspaceOf(c);
      const { source, pins } = await jsonObject<{ source?: unknown; pins?: unknown }>(c);
      // A source names a surface's store, `desktop:` and a window's key (a path): no longer than a path and its prefix.
      if (typeof source !== 'string' || !source || source.length > MAX_PIN_SOURCE) return refuse(c, 400, 'source is required');
      if (!Array.isArray(pins) || !pins.every(isPinnableId)) return refuse(c, 400, 'pins must be session ids');
      // A source is one computer's store: two computers' desktops on the same remote
      // workspace send the same window key, and the second's pins must not be taken as
      // already in. So the source is kept under the computer that sent it, and an offer
      // that names none could be anyone's.
      const machine = machineFromHeaders(c.req.header());
      if (!machine) return refuse(c, 400, 'the request must name its computer');
      const answer = migratePins(ws, `${machine.id}:${source}`, pins);
      if (answer.migrated) pool.sessionsChanged(ws, 'pins');
      return c.json(answer satisfies MigratePinsResponse);
    } catch (err) {
      return failure(c, err, 'migrate pins');
    }
  });

  router.put('/:id/pin', (c) => {
    try {
      const ws = workspaceOf(c);
      const pins = pinSession(ws, pinId(c));
      pool.sessionsChanged(ws, 'pins');
      return c.json({ pins } satisfies SessionPinsResponse);
    } catch (err) {
      return failure(c, err, 'pin session');
    }
  });

  router.delete('/:id/pin', (c) => {
    try {
      const ws = workspaceOf(c);
      const pins = unpinSession(ws, pinId(c));
      pool.sessionsChanged(ws, 'pins');
      return c.json({ pins } satisfies SessionPinsResponse);
    } catch (err) {
      return failure(c, err, 'unpin session');
    }
  });

  // What a surface calls when its user opens a session, and nothing else: a load or a save leaves `lastOpenedAt` as it was.
  router.post('/:id/open', (c) => {
    try {
      const ws = workspaceOf(c);
      const id = pinId(c);
      if (!pool.holds(id, ws) && !hasSavedSession(id, ws)) return refuse(c, 404, 'Session not found', 'session_not_found');
      const lastOpenedAt = markSessionOpened(ws, id);
      pool.sessionsChanged(ws, 'opened');
      return c.json({ lastOpenedAt } satisfies SessionOpenedResponse);
    } catch (err) {
      return failure(c, err, 'record session open');
    }
  });

  router.post('/:id/presence/disconnect', sameWorkspace(pool, 'id'), async (c) => {
    try {
      const { machine } = await jsonObject<{ machine?: unknown }>(c);
      if (typeof machine !== 'string' || !machine) return refuse(c, 400, 'machine is required');
      // A workspace named is judged where the sockets are closed, not before the body arrived.
      pool.live(c.req.param('id'), callerWorkspace(c));
      return c.json({ disconnected: pool.disconnect(machine) } satisfies DisconnectResponse);
    } catch (err) {
      return failure(c, err, 'disconnect');
    }
  });

  /**
   * The saved file answers for a session nobody is holding. While the pool has
   * one, its store is the only honest source of task status: the file is
   * normalized as if nothing were running (`in_progress` → `pending`), so
   * serving it mid-run told every surface that the tasks it is watching had
   * never started.
   */
  router.get('/:id', (c) => {
    try {
      const ws = c.req.query('workspace') || process.cwd();
      const id = c.req.param('id');
      // The pool keeps one session per id: one open for another workspace is not this file's session.
      const live = pool.holds(id, ws);
      // A held session is answered from memory: its file is parsed whole (megabytes, for a long one) only for this read's meta and a plan this read then discards.
      const livePlan = live ? pool.getPlan(id) : null;
      const livePlanState = live ? pool.getPlanState(id) : null;
      // Read as saved, adopting nothing: naming a pre-upgrade run reads every session file, and only adopting asks whose it is (ADR-0013).
      const saved = livePlan && livePlanState ? null : readSession(id, ws);
      if (!saved && !(livePlan && livePlanState)) return refuse(c, 404, 'Session not found', 'session_not_found');
      const run = live ? pool.runSnapshot(id) : null;
      const plannerTurnId = live ? pool.plannerTurnId(id) : undefined;
      const plannerCompaction = live ? pool.plannerCompaction(id) : undefined;
      // What the running turn has shown that the transcript below lacks: read in this tick, as the position is (ADR-0017 R1).
      const plannerTurn = live ? pool.plannerTurn(id) : undefined;
      // The phase-tagged plan keeps no transcript: a client that joins or only reads the session redraws its chat from this.
      const { conversationHistory, researchLog, plannerUsage, pendingTurns } = surfacePlan(livePlan ?? saved!.plan);
      return answerPlan(c, {
        meta: saved?.meta ?? liveMeta(id, pool.getGoal(id), livePlan!, ws),
        plan: surfacePlanState(livePlanState ?? migratePlanState(saved!.plan)),
        conversation: { conversationHistory, researchLog, plannerUsage, pendingTurns },
        ...(run ? { run } : {}),
        ...(plannerTurnId ? { plannerTurnId } : {}),
        ...(plannerCompaction ? { plannerCompaction } : {}),
        ...(plannerTurn ? { plannerTurn } : {}),
        // Taken in the same turn as the read, so a client drops exactly the held frames it already holds.
        ...(live ? { position: pool.streamPosition(id) } : {}),
      } satisfies SessionResponse);
    } catch (err) {
      return failure(c, err, 'read session');
    }
  });

  /**
   * Adopt a saved session into the running server. `GET /:id` only reads the
   * file; until a session is registered with the pool there is no orchestrator
   * behind it, so execution and task control answer "Session not found".
   *
   * `part` names what a client that draws the chat before the plan wants of
   * it now (ADR-0090). Any other value is a newer client's, and is answered as
   * none is: whole, which such a client reads as an older daemon's answer.
   */
  router.post('/:id/load', (c) => {
    const ws = c.req.query('workspace') || process.cwd();
    try {
      const id = c.req.param('id');
      const plan = pool.adoptSavedSession(id, ws);
      const part = c.req.query('part');
      if (part === 'chat' || part === 'plan' || part === 'task') {
        const query = { since: c.req.query('since'), after: c.req.query('after'), before: c.req.query('before'), light: c.req.query('light') === '1', task: c.req.query('task'), metered: c.req.header(METERED_HEADER) !== undefined };
        return c.json(parts[part](id, ws, plan, query));
      }
      const run = pool.runSnapshot(id);
      const plannerTurnId = pool.plannerTurnId(id);
      const plannerCompaction = pool.plannerCompaction(id);
      const plannerTurn = pool.plannerTurn(id);
      const trimmedAt = sessionTrimmedAt(id, ws);
      return answerPlan(c, {
        ok: true,
        plan: surfacePlan(plan),
        goal: pool.getGoal(id),
        ...(trimmedAt ? { trimmedAt } : {}),
        ...(run ? { run } : {}),
        ...(plannerTurnId ? { plannerTurnId } : {}),
        ...(plannerCompaction ? { plannerCompaction } : {}),
        ...(plannerTurn ? { plannerTurn } : {}),
        position: pool.streamPosition(id),
      } satisfies AdoptSessionResponse);
    } catch (err: unknown) {
      if (err instanceof SessionNotFoundError && pool.isOpening(c.req.param('id'), ws)) {
        return c.json({ error: err.message, code: 'session_not_found', opening: true } satisfies ErrorBody, 404);
      }
      return failure(c, err, 'load session', { message: 'Failed to load session' });
    }
  });

  /**
   * A structured task's saved log (ADR-0018, P1), read off disk whether or
   * not the pool holds the session: every attempt is written as it happens,
   * so the file is as current as the stream a reopened view catches up with.
   */
  // Another workspace's session under this id streams nothing this log is part of.
  const position = (id: string, ws: string) => (pool.heldElsewhere(id, ws) ? {} : { position: pool.streamPosition(id) });

  router.get('/:id/tasks/:taskId/log', (c) => {
    try {
      const ws = c.req.query('workspace') || process.cwd();
      return c.json({ attempts: listTaskLogAttempts({ baseDir: ws, sessionId: c.req.param('id') }, c.req.param('taskId')), ...position(c.req.param('id'), ws) } satisfies TaskLogAttemptsResponse);
    } catch (err) {
      return failure(c, err, 'list task log');
    }
  });

  router.get('/:id/tasks/:taskId/log/:attempt', (c) => {
    try {
      const ws = c.req.query('workspace') || process.cwd();
      const attempt = Number(c.req.param('attempt'));
      if (!Number.isInteger(attempt) || attempt < 1) return refuse(c, 400, 'attempt must be a positive integer');
      return c.json({ ...taskLogAnswer(c, attempt, readTaskLog({ baseDir: ws, sessionId: c.req.param('id') }, c.req.param('taskId'), attempt)), ...position(c.req.param('id'), ws) } satisfies TaskLogResponse);
    } catch (err) {
      return failure(c, err, 'read task log');
    }
  });

  // The live session goes before its files: it persists as it changes, so one
  // left running would write its file back and reappear in the list. Only this
  // workspace's: another's open under the same id is not the one deleted, and
  // the containers its tree runs in carry the same id. The pool judges whose
  // session the id names at each step, not here: the tree stop can take long
  // enough for another workspace to open its own session of the id.
  // `discardUnmerged`, as a query parameter or in a JSON body, gives up what
  // the session's run or a child plan's holds that the user's branch lacks;
  // without it, such work refuses the delete. A run at work in another live
  // host refuses it either way; one that only holds it open closes it.
  // That refusal is judged before the tree stops, so a session at work is left
  // running; one that comes only once it has stopped (work a closing attempt
  // brought back, a child's worktree git could not let go) leaves the session
  // open, its tree stopped.
  router.delete('/:id', async (c) => {
    const ws = c.req.query('workspace') || process.cwd();
    const id = c.req.param('id');
    const held = pool.holds(id, ws);
    const body: unknown = await c.req.json().catch(() => null);
    const discardUnmerged = c.req.query('discardUnmerged') === 'true' || (!!body && typeof body === 'object' && (body as { discardUnmerged?: unknown }).discardUnmerged === true);
    let removed: RemovedSession;
    try {
      removed = await removeSession(id, ws, () => pool.stopTree(id, ws), () => pool.close(id, ws), () => pool.reclaim(id, ws), {
        discardUnmerged,
        runIsLive: (plan) => pool.userRunIsLive(id, ws, plan),
        runLiveElsewhere: () => pool.runLiveElsewhere(id, ws),
        markDeleted: () => pool.markDeleted(id, ws),
      });
    } catch (err) {
      return c.json({ ok: false, message: err instanceof Error ? err.message : String(err) } satisfies OkResponse);
    }
    const ok = held || removed.removed;
    const kept = removed.preserved ? keptWorkLine(removed.preserved) : undefined;
    return c.json({
      ok,
      ...(ok ? (kept ? { message: kept } : {}) : { message: `No session "${id}" was found in ${ws}.` }),
    } satisfies OkResponse);
  });

  // Stops the orchestrator (killing every runner it spawned, and every container
  // with what serves it) and drops the in-memory planner conversation, answering
  // once they have gone. No-op if already closed/unregistered, or open for
  // another workspace: that is another project's session under the same id.
  router.post('/:id/close', async (c) => {
    try {
      const id = c.req.param('id');
      await pool.close(id, c.req.query('workspace') || process.cwd());
      return c.json({ ok: true } satisfies OkResponse);
    } catch (err) {
      return failure(c, err, 'close session');
    }
  });

  return router;
}
