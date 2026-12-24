import http from 'node:http';
import WebSocket from 'ws';
import { DAEMON_CALL_TIMEOUT_MS, bearerHeaderValue, isConnectionRefused, machineHeaders, thisMachine, tokenSubprotocols, type MachineIdentity } from '@ordewell/core/daemon-client';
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
}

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

  call(request: DaemonRequest): Promise<DaemonCallResult> {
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
      const req = http.request(
        { host: '127.0.0.1', port, method: request.method, path: request.path, headers, timeout: this.idleBound(request) },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => { chunks.push(chunk); });
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            const text = Buffer.concat(chunks).toString('utf8');
            const data = parseJson(text);
            if (status >= 200 && status < 300) {
              resolve({ ok: true, status, data });
              return;
            }
            resolve({ ok: false, status, error: errorText(data, text, status), ...(data !== undefined ? { data } : {}) });
          });
          // Cut off part way, it answered nothing: no status, as for a call that never reached it.
          res.on('error', (err) => {
            if (isDropped(err)) this.deps.onUnreachable?.();
            resolve({ ok: false, error: err.message });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('The daemon did not answer in time.')));
      req.on('error', (err) => {
        if (isConnectionRefused(err) || isDropped(err)) this.deps.onUnreachable?.();
        resolve({ ok: false, error: isConnectionRefused(err) ? 'The daemon is not running.' : err.message });
      });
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

function isDropped(err: Error): boolean {
  return (err as NodeJS.ErrnoException).code === 'ECONNRESET';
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
