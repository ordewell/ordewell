/**
 * The relay's front door (ADR-0088). It serves one route, `GET /v1/connect`,
 * and decides everything it can before a Durable Object is billed: the path,
 * the upgrade, the header, the time window, the signature and the rate limit.
 * Only a request that has proved which key it holds reaches the room named by
 * the computer's key, where the allow list, the nonce check and the frames are.
 *
 * It never reads a frame: the room forwards DATA it cannot read.
 */
import { verifySignature } from './auth';
import { AUTH_HEADER, LIMITS, checkAuthTime, decodeAuth } from './codec';
import { ADMIT_HEADER, type Admission } from './room';

export { RelayRoom } from './room';

const refuse = (status: number, text: string, headers?: Record<string, string>) =>
  new Response(`${text}\n`, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers } });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== '/v1/connect' || request.method !== 'GET') return refuse(404, 'not found');
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return refuse(426, 'upgrade required', { Upgrade: 'websocket' });
    }

    const header = request.headers.get(AUTH_HEADER);
    if (header === null || header.length > LIMITS.maxHeaderBytes) return refuse(400, `bad ${AUTH_HEADER}`);
    const decoded = decodeAuth(header);
    if (!decoded.ok) return refuse(400, `bad ${AUTH_HEADER}: ${decoded.error}`);
    const auth = decoded.value;
    const room = auth.room;
    // Decoding already requires a room of a connect; a push action is for another path.
    if (auth.action !== 'connect' || room === undefined) return refuse(400, `bad ${AUTH_HEADER}: not a connect`);

    const now = Math.floor(Date.now() / 1000);
    if (!checkAuthTime(auth, now).ok) return refuse(401, 'signature too old or too new');
    if (!(await verifySignature(auth, url.host))) return refuse(401, 'bad signature');

    // Counted by the key that proved itself, so nobody spends another's allowance.
    const { success } = await env.CONNECT_LIMITER.limit({ key: auth.key });
    if (!success) return refuse(429, 'too many connects', { 'Retry-After': '60' });

    const admission: Admission = {
      role: auth.role, key: auth.key, room, ts: auth.ts, nonce: auth.nonce,
      ...(auth.pairing === undefined ? {} : { pairing: auth.pairing }),
    };
    // A request of the Worker's own making, so no header the client sent reaches the room.
    return env.ROOM.getByName(room).fetch(new Request('https://room.invalid/connect', {
      headers: { Upgrade: 'websocket', [ADMIT_HEADER]: JSON.stringify(admission) },
    }));
  },
} satisfies ExportedHandler<Env>;
