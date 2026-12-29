import http from 'node:http';
import WebSocket from 'ws';
import { DAEMON_CALL_TIMEOUT_MS, bearerHeaderValue, describeLostCall, isConnectionRefused, isDroppedConnection, lostKindOf, machineHeaders, ownConnection, thisMachine, tokenSubprotocols, type MachineIdentity } from '@ordewell/core/daemon-client';
import type { DaemonCallResult, StreamEvent } from '../../shared/bridge';
import type { DaemonRequest } from '../../shared/routes';

export interface DaemonProxyDeps {
  port(): number;
  /**
   * The port `Host` names when it is not the one connected to: a remote
   * daemon's own port, reached through an ssh forward (ADR-0084 M3).
   */
  hostPort?(): number;
  /** Read at each call: a restarted daemon mints a new token. */
  token(): string | undefined;
  /** A call or socket found nothing listening, or a call was dropped before its answer: the daemon left, and may be back before a heartbeat would notice. */
  onUnreachable?(): void;
  /** How long a `GET` read may say nothing: 30 s unless given. */
  timeoutMs?: number;
  /**
   * How long any other call may say nothing: the CLI's 15 minutes unless
   * given. Starting a run answers only once its starts are done, which can
   * run a worktree's setup command for minutes (#504).
   */
  writeTimeoutMs?: number;
  /** Told of each call that got no answer, with the system's own error, which no person is shown. */
  log?(lost: LostCallRecord): void;
}

/** What the log keeps of a lost call: never its query, which names a project's path, nor its body. */
export type LostCallRecord = { method: string; path: string; error: string; reused: boolean; repeated: boolean };

/** One try of a call: the daemon's answer, or the error it ended in instead. */
type Attempt = { answer: DaemonCallResult } | { error: Error; timedOut: boolean; reused: boolean };

/**
 * The renderer's only way to the daemon, and the only place the token is
 * attached (ADR-0063 H4). It takes a request `buildRequest` already checked
 * against the route table and adds what the renderer never holds: the bearer,
 * a loopback `Host` at the daemon's own port, and no `Origin`, since admission
 * refuses any request that carries one. It also says which machine this app is
 * on, which the renderer cannot know (ADR-0084 M9).
 */
export class DaemonProxy {
  private identity: MachineIdentity | undefined;

  constructor(private readonly deps: DaemonProxyDeps) {}

  private machine(): Record<string, string> {
    this.identity ??= thisMachine();
    return machineHeaders(this.identity);
  }

  /** A planner turn has no bound; a read answers at once; anything else may answer only once its work is done. */
  private idleBound(request: DaemonRequest): number {
    if (request.turn) return 0;
    return request.method === 'GET' ? this.deps.timeoutMs ?? 30_000 : this.deps.writeTimeoutMs ?? DAEMON_CALL_TIMEOUT_MS;
  }

  /**
   * A call that changes something goes once, on a connection of its own. One
   * that may be repeated shares a connection, and is made once more when that
   * one broke: what a person sees of an idle connection running out is nothing.
   */
  async call(request: DaemonRequest): Promise<DaemonCallResult> {
    const repeatable = request.method === 'GET' || request.repeatable === true;
    let tried = await this.attempt(request, repeatable ? undefined : ownConnection);
    if ('answer' in tried) return tried.answer;
    if (repeatable && isDroppedConnection(tried.error)) {
      this.note(request, tried, true);
      tried = await this.attempt(request, ownConnection);
      if ('answer' in tried) return tried.answer;
    }
    this.note(request, tried, false);
    const { error, timedOut } = tried;
    if (isConnectionRefused(error) || isDroppedConnection(error)) this.deps.onUnreachable?.();
    const kind = lostKindOf(error);
    return { ok: false, error: describeLostCall({ kind, timedOut, read: repeatable }), ...(repeatable ? {} : { lost: kind }) };
  }

  private note(request: DaemonRequest, { error, reused }: { error: Error; reused: boolean }, repeated: boolean): void {
    const lost: LostCallRecord = { method: request.method, path: request.path.split('?')[0] ?? '', error: error.message, reused, repeated };
    if (this.deps.log) this.deps.log(lost);
    else console.warn('A call to the daemon got no answer:', lost);
  }

  private attempt(request: DaemonRequest, agent: http.Agent | undefined): Promise<Attempt> {
    const port = this.deps.port();
    const token = this.deps.token();
    const headers: Record<string, string> = { Host: `127.0.0.1:${this.deps.hostPort?.() ?? port}`, Accept: 'application/json', ...this.machine() };
    if (token) headers.Authorization = bearerHeaderValue(token);
    const body = request.body !== undefined ? Buffer.from(request.body, 'utf8') : undefined;
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(body.length);
    }

    return new Promise((resolve) => {
      let timedOut = false;
      const failed = (error: Error): void => resolve({ error, timedOut, reused: req.reusedSocket });
      const req = http.request(
        { host: '127.0.0.1', port, method: request.method, path: request.path, headers, timeout: this.idleBound(request), ...(agent ? { agent } : {}) },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => { chunks.push(chunk); });
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            const text = Buffer.concat(chunks).toString('utf8');
            const data = parseJson(text);
            resolve({ answer: status >= 200 && status < 300
              ? { ok: true, status, data }
              : { ok: false, status, error: errorText(data, text, status), ...(data !== undefined ? { data } : {}) } });
          });
          // Cut off part way, it answered nothing: no status, as for a call that never reached it.
          res.on('error', failed);
        },
      );
      req.on('timeout', () => {
        timedOut = true;
        req.destroy(new Error('No answer in time.'));
      });
      req.on('error', failed);
      req.end(body);
    });
  }

  /**
   * Open a session socket and relay its frames. The token rides as a
   * subprotocol, as every client sends it; `ws` sends no `Origin` unless asked.
   */
  stream(path: string, onEvent: (event: StreamEvent) => void): () => void {
    const port = this.deps.port();
    const token = this.deps.token();
    let closed = false;
    if (!token) {
      queueMicrotask(() => onEvent({ kind: 'closed', code: 4401, reason: 'No daemon token to present.' }));
      return () => { closed = true; };
    }
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, tokenSubprotocols(token), {
      headers: { Host: `127.0.0.1:${this.deps.hostPort?.() ?? port}`, ...this.machine() },
      perMessageDeflate: false,
    });
    socket.on('message', (data, isBinary) => {
      if (closed || isBinary) return;
      const frame = parseJson(data.toString());
      if (frame !== undefined) onEvent({ kind: 'frame', frame });
    });
    socket.on('error', (err) => {
      if (isConnectionRefused(err)) this.deps.onUnreachable?.();
    });
    socket.on('close', (code, reason) => {
      if (closed) return;
      closed = true;
      onEvent({ kind: 'closed', code, reason: reason.toString() });
    });
    return () => {
      if (closed) return;
      closed = true;
      socket.close();
    };
  }
}

function parseJson(text: string): unknown {
  if (text === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function errorText(data: unknown, text: string, status: number): string {
  if (typeof data === 'object' && data !== null && 'error' in data && typeof data.error === 'string') return data.error;
  return text.trim() !== '' && text.length < 500 ? text.trim() : `The daemon answered ${status}.`;
}
