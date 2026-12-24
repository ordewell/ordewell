/**
 * The relay's front door (ADR-0088). It serves one route, `GET /v1/connect`,
 * and decides everything it can before a Durable Object is billed: the path,
 * the upgrade, the stop switch, the address, the header, the time window, the
 * signature and the rate limits. Only a request that has proved which key it
 * holds reaches the room named by the computer's key, where the allow list, the
 * nonce check and the frames are.
 *
 * It never reads a frame: the room forwards DATA it cannot read.
 */
import { addressKeys } from './address';
import { verifySignature } from './auth';
import { AUTH_HEADER, LIMITS, checkAuthTime, decodeAuth } from './codec';
import { REFUSAL_HEADER, count, type Refusal } from './counts';
import { RETRY_AFTER } from './limits';
import { ADMIT_HEADER, type Admission } from './room';
import { stopped } from './stop';

export { AddressMeter } from './addressMeter';
export { RelayRoom } from './room';

/** What a refusal says. Only `not-allowed` is a 403: a phone takes that for its removal and never asks again. */
const REFUSALS: Record<Refusal, { status: number; text: string; retryAfter?: number }> = {
  'not-found': { status: 404, text: 'not found' },
  'no-upgrade': { status: 426, text: 'upgrade required' },
  'bad-header': { status: 400, text: `bad ${AUTH_HEADER}` },
  stale: { status: 401, text: 'signature too old or too new' },
  'bad-signature': { status: 401, text: 'bad signature' },
  replayed: { status: 401, text: 'nonce already used' },
  'not-allowed': { status: 403, text: 'phone not allowed' },
  'no-room': { status: 404, text: 'this computer is not here, and not known here' },
  'address-limit': { status: 429, text: 'too many connects from this address', retryAfter: RETRY_AFTER.limited },
  'key-limit': { status: 429, text: 'too many connects', retryAfter: RETRY_AFTER.limited },
  'socket-limit': { status: 429, text: 'too many open sockets', retryAfter: RETRY_AFTER.limited },
  stopped: { status: 503, text: 'the relay is stopped', retryAfter: RETRY_AFTER.closed },
  'limit-reached': { status: 503, text: 'the relay has used up its limit for now', retryAfter: RETRY_AFTER.closed },
  unavailable: { status: 503, text: 'the relay cannot take this now', retryAfter: RETRY_AFTER.unavailable },
};

function refuse(env: Env, why: Refusal, detail?: string): Response {
  count(env, 'refused', why);
  const { status, text, retryAfter } = REFUSALS[why];
  return new Response(`${text}${detail ? `: ${detail}` : ''}\n`, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      [REFUSAL_HEADER]: why,
      ...(retryAfter === undefined ? {} : { 'Retry-After': String(retryAfter) }),
      ...(status === 426 ? { Upgrade: 'websocket' } : {}),
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await connect(request, env);
    } catch (error) {
      // Unanswered, Cloudflare would say 500 with a page of its own. The errors
      // of a used-up daily or spending limit all begin with this word.
      return refuse(env, error instanceof Error && error.message.startsWith('Exceeded ') ? 'limit-reached' : 'unavailable');
    }
  },
} satisfies ExportedHandler<Env>;

async function connect(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== '/v1/connect' || request.method !== 'GET') return refuse(env, 'not-found');
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return refuse(env, 'no-upgrade');
  if (stopped(env)) return refuse(env, 'stopped');

  const address = addressKeys(request.headers.get('CF-Connecting-IP'));
  if (!(await env.ADDRESS_LIMITER.limit({ key: address.own })).success) return refuse(env, 'address-limit');
  if (address.site && !(await env.SITE_LIMITER.limit({ key: address.site })).success) return refuse(env, 'address-limit');

  const header = request.headers.get(AUTH_HEADER);
  if (header === null || header.length > LIMITS.maxHeaderBytes) return refuse(env, 'bad-header');
  const decoded = decodeAuth(header);
  if (!decoded.ok) return refuse(env, 'bad-header', decoded.error);
  const auth = decoded.value;
  const room = auth.room;
  // Decoding already requires a room of a connect; a push action is for another path.
  if (auth.action !== 'connect' || room === undefined) return refuse(env, 'bad-header', 'not a connect');

  if (!checkAuthTime(auth, Math.floor(Date.now() / 1000)).ok) return refuse(env, 'stale');
  if (!(await verifySignature(auth, url.host))) return refuse(env, 'bad-signature');

  // Counted by the key that proved itself, so nobody spends another's allowance,
  // and by room, since a phone has one key for every computer it is paired with.
  if (!(await env.CONNECT_LIMITER.limit({ key: `${auth.key} ${room}` })).success) return refuse(env, 'key-limit');

  const admission: Admission = {
    role: auth.role, key: auth.key, room, ts: auth.ts, nonce: auth.nonce, from: address.site ?? address.own,
    ...(auth.pairing === undefined ? {} : { pairing: auth.pairing }),
  };
  // A request of the Worker's own making, so no header the client sent reaches the room.
  const answer = await env.ROOM.getByName(room).fetch(new Request('https://room.invalid/connect', {
    headers: { Upgrade: 'websocket', [ADMIT_HEADER]: JSON.stringify(admission) },
  }));
  if (answer.status !== 101) return refuse(env, (answer.headers.get(REFUSAL_HEADER) as Refusal | null) ?? 'unavailable');
  count(env, 'connect', auth.role);
  return answer;
}
