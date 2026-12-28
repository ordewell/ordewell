import { Hono } from 'hono';
import type { Server } from 'http';
import type { Duplex } from 'stream';
import { attachmentsRoute } from './routes/attachments';
import { childrenRoute } from './routes/children';
import { sessionsRoute } from './routes/sessions';
import { plansRoute } from './routes/plans';
import { runnersRoute } from './routes/runners';
import { accountsRoute } from './routes/accounts';
import { phonesRoute } from './routes/phones';
import { Phones } from './phone/phones';
import { skillsRoute } from './routes/skills';
import { modelsRoute } from './routes/models';
import { workspacesRoute } from './routes/workspaces';
import { approvalsRoute } from './routes/approvals';
import { settingsRoute } from './routes/settings';
import { telemetryRoute } from './routes/telemetry';
import { filesRoute, gitRoute, taskDiffRoute, childTaskDiffRoute } from './routes/workspaceRead';
import { fileWriteRoute, gitWriteRoute, mergePreflightRoute } from './routes/workspaceWrite';
import { WebConfig } from './adapters/WebConfig';
import { createWsHandler } from './ws/stream';
import {
  decideAdmission,
  type AdmissionContext,
  type AdmissionDecision,
} from './security/admission';
import { decidePhoneRequest, decidePhoneSocket } from './security/phoneGate';
import { isPhoneOrigin } from './security/phoneOrigin';
import { whoAsked } from './security/localCaller';
import { OrchestratorPool, scanWorkspaces } from './pool/orchestratorPool';
import {
  DAEMON_CONTRACT,
  SettingsService,
  TelemetryHost,
  createUserGit,
  createWorkspaceReader,
  landingRuns,
  type OkResponse,
  type ServerInfoResponse,
  type UserGit,
  type WorkspaceReader,
} from '@ordewell/core';
import { failure } from './routes/errors';
import { serverVersion } from './utils/serverVersion';

/**
 * The user's git actions (ADR-0062). The pool answers only whether a run is
 * live and where its timeline is: an action never takes a session's lease.
 */
export function userGitFor(pool: OrchestratorPool, reader: WorkspaceReader): UserGit {
  return createUserGit({
    reader,
    landingRuns: (checkout) => landingRuns(checkout, (workspace, sessionId, plan) => pool.userRunIsLive(sessionId, workspace, plan)),
    record: (workspace, held, text) => pool.recordUserAction(held.sessionId, workspace, text),
  });
}

export function createApp(
  pool: OrchestratorPool,
  admission: AdmissionContext,
  reader: WorkspaceReader = createWorkspaceReader({ config: new WebConfig() }),
  userGit: UserGit = userGitFor(pool, reader),
  /** The daemon's own shutdown; absent, as in an app a test builds, nothing serves a stop. */
  stop?: () => void,
  phones: Phones = new Phones({ relay: undefined }),
  telemetry: TelemetryHost = new TelemetryHost({ settings: new SettingsService() }),
) {
  const app = new Hono();

  // There is no CORS allowlist: the daemon ships no browser front end, so a
  // browser has no legitimate reason to reach it at all. The bearer token
  // supersedes it, and covers every local caller rather than only browsers.
  app.use('*', async (c, next) => {
    const decision = decideAdmission({
      origin: c.req.header('origin') ?? null,
      // The request URL's authority is built from the Host header upstream, so
      // it is the same value; the fallback only matters when the header is
      // absent entirely, which fails the check anyway.
      host: c.req.header('host') ?? new URL(c.req.url).host,
      authorization: c.req.header('authorization') ?? null,
    }, admission);
    if (!decision.admit) return c.json({ error: decision.reason }, decision.status as 401 | 403);
    await next();
  });

  // A phone, which the relay link marks in process (`isPhoneOrigin`; nothing a
  // request carries sets it), reaches only the routes its table row allows, the
  // settings update only without a credential key (ADR-0084), and no folder but
  // this computer's projects (ADR-0088). A local request is not asked.
  app.use('*', async (c, next) => {
    if (!isPhoneOrigin(c.req.raw)) return next();
    // Hono keeps what is read here for the route.
    const body: unknown = c.req.method === 'GET' ? undefined : await c.req.json().catch(() => undefined);
    const decision = decidePhoneRequest(
      { method: c.req.method, path: c.req.path, workspaces: c.req.queries('workspace') ?? [], body },
      (folder) => pool.isProject(folder),
    );
    if (!decision.allow) return c.json({ error: decision.reason }, decision.status);
    return next();
  });

  // `ordewell stop --server` verifies a PID file against the process that
  // actually owns the port before signalling anything, so a stale file cannot
  // terminate an unrelated process. The desktop app reads the version and the
  // contract before it drives a daemon it did not start (ADR-0063 H3), and a
  // newer CLI whether it may replace one it cannot drive (ADR-0048). Behind
  // admission like every other route.
  app.get('/api/server', (c) => c.json({
    pid: process.pid,
    port: admission.port,
    version: serverVersion(),
    contract: DAEMON_CONTRACT,
    live: pool.workLive(),
    runLive: pool.runLive(),
  } satisfies ServerInfoResponse));

  // `ordewell stop --server` asks here when the OS refuses its signal: a
  // daemon an administrator's ssh session started runs elevated on Windows,
  // and the user's own session may not terminate it, but may hold its token.
  app.post('/api/server/shutdown', (c) => {
    if (!stop) return c.json({ ok: false, message: 'This server cannot be stopped on request.' }, 501);
    // After the answer has left: the shutdown exits the process.
    setTimeout(stop, 100);
    return c.json({ ok: true } satisfies OkResponse);
  });

  // Somebody is at this computer: no phone is told what they can see for themselves (ADR-0088).
  app.post('/api/server/active', (c) => {
    try {
      phones.noteActive();
      return c.json({ ok: true } satisfies OkResponse);
    } catch (err) {
      return failure(c, err, 'note that somebody is here');
    }
  });

  app.route('/api/sessions', sessionsRoute(pool));
  app.route('/api/sessions', childrenRoute(pool));
  app.route('/api/sessions', childTaskDiffRoute(pool, reader));
  app.route('/api/sessions', attachmentsRoute(pool));
  // A run's reads come first: they read the named workspace's saved run, never
  // the pool (ADR-0064 R2), and Hono runs handlers in the order they were
  // mounted, so the plans router's live-session guard never reaches them.
  app.route('/api/plans', taskDiffRoute(reader));
  app.route('/api/plans', mergePreflightRoute(reader));
  app.route('/api/plans', plansRoute(pool));
  app.route('/api/runners', runnersRoute(pool));
  app.route('/api/accounts', accountsRoute(pool));
  app.route('/api/phones', phonesRoute(phones, (request) => whoAsked(request, () => [...pool.workspacesHeld(), ...scanWorkspaces()])));
  app.route('/api/skills', skillsRoute());
  app.route('/api/models', modelsRoute(pool));
  app.route('/api/settings/telemetry', telemetryRoute(telemetry));
  app.route('/api/settings', settingsRoute(pool));
  app.route('/api/workspaces', workspacesRoute(pool));
  app.route('/api/approvals', approvalsRoute(pool));
  // The user's reads of files and git (ADR-0064): the reader, never the pool.
  app.route('/api/files', filesRoute(reader));
  app.route('/api/git', gitRoute(reader));
  // The user's actions on their own checkout (ADR-0062), beside those reads.
  app.route('/api/files', fileWriteRoute(userGit));
  app.route('/api/git', gitWriteRoute(userGit));

  return app;
}

/** Answers how many sockets are open, which is who is following something here. */
export function attachWsHandler(server: Server, pool: OrchestratorPool, admission: AdmissionContext): () => number {
  const handler = createWsHandler(pool);
  server.on('upgrade', (request, socket, head) => {
    const decision = decideAdmission({
      origin: request.headers.origin ?? null,
      host: request.headers.host ?? null,
      authorization: request.headers.authorization ?? null,
      secWebSocketProtocol: request.headers['sec-websocket-protocol'] ?? null,
    }, admission);
    if (!decision.admit) {
      refuseUpgrade(socket, decision);
      return;
    }

    const url = new URL(request.url ?? '', `http://${request.headers.host}`);
    // The relay link marks a phone's upgrade in process; it may follow a session and nothing else.
    const phone = isPhoneOrigin(request) ? decidePhoneSocket(url.pathname, url.searchParams.getAll('workspace'), (folder) => pool.isProject(folder)) : undefined;
    if (phone && !phone.allow) {
      refuseUpgrade(socket, { admit: false, status: phone.status, reason: phone.reason });
      return;
    }
    if (url.pathname.startsWith('/ws/session/')) {
      handler(request, socket, head);
    } else {
      socket.destroy();
    }
  });
  return handler.connected;
}

const REASON_PHRASE: Record<number, string> = { 401: 'Unauthorized', 403: 'Forbidden' };

function refuseUpgrade(socket: Duplex, decision: Extract<AdmissionDecision, { admit: false }>): void {
  const body = JSON.stringify({ error: decision.reason });
  socket.end(
    `HTTP/1.1 ${decision.status} ${REASON_PHRASE[decision.status] ?? 'Forbidden'}\r\n` +
    'Connection: close\r\n' +
    'Content-Type: application/json\r\n' +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    `\r\n${body}`,
  );
  socket.destroy();
}
