/**
 * The relay's front door (ADR-0088). `POST /v1/code` leaves and takes an invite
 * sealed under a typed code, which the `CodeDesk` holds and counts. The three
 * push routes are in push.ts. The other is `GET /v1/connect`,
 * where it decides everything it can before a Durable Object is billed: the
 * upgrade, the stop switch, the address, the header, the time window, the
 * signature and the rate limits. Only a request that has proved which key it
 * holds reaches the room named by the computer's key, where the allow list, the
 * nonce check and the frames are.
 *
 * It never reads a frame: the room forwards DATA it cannot read.
 */
import { addressKeys, passes } from './address';
import { verifySignature } from './auth';
import { bodyOf } from './body';
import { AUTH_HEADER, LIMITS, checkAuthTime, decodeAuth, decodeCodeRequest } from './codec';
import { deskOf } from './codeDesk';
import { REFUSAL_HEADER, count, type Refusal, type Refused } from './counts';
import { PRICE, countRequest, dayOver, untilTomorrow } from './day';
import { RETRY_AFTER } from './limits';
import { PUSH_ROUTES, push } from './push';
import { ADMIT_HEADER, type Admission } from './room';
import { stopped } from './stop';

export { AddressMeter } from './addressMeter';
export { CodeDesk } from './codeDesk';
export { PushDesk } from './pushDesk';
export { RelayRoom } from './room';

/** What a refusal says. Only `not-allowed` is a 403: a phone takes that for its removal and never asks again. */
const REFUSALS: Record<Refusal, { status: number; text: string; retryAfter?: number | 'tomorrow' }> = {
  'not-found': { status: 404, text: 'not found' },
  'no-upgrade': { status: 426, text: 'upgrade required' },
  'bad-header': { status: 400, text: `bad ${AUTH_HEADER}` },
  stale: { status: 401, text: 'signature too old or too new' },
  'bad-signature': { status: 401, text: 'bad signature' },
  replayed: { status: 401, text: 'nonce already used' },
  'not-allowed': { status: 403, text: 'phone not allowed' },
  'no-room': { status: 404, text: 'this computer is not here, and not known here' },
  'address-limit': { status: 429, text: 'too many requests from this address', retryAfter: RETRY_AFTER.limited },
  'key-limit': { status: 429, text: 'too many connects', retryAfter: RETRY_AFTER.limited },
  'socket-limit': { status: 429, text: 'too many open sockets', retryAfter: RETRY_AFTER.limited },
  // 429 and not 503: a computer up to 0.18.9 does not read Retry-After, and waits a minute after a 429 and half of one after a 503.
  'day-limit': { status: 429, text: 'this address or this computer has used up its day', retryAfter: 'tomorrow' },
  'day-full': { status: 429, text: 'the relay takes no more connections today', retryAfter: 'tomorrow' },
  'bad-body': { status: 400, text: 'bad body' },
  'no-code': { status: 404, text: 'no such code' },
  'code-taken': { status: 409, text: 'this code is in use' },
  'code-limit': { status: 429, text: 'too many typed codes', retryAfter: RETRY_AFTER.limited },
  'too-large': { status: 413, text: 'too large' },
  'no-credential': { status: 410, text: 'no such credential' },
  'push-limit': { status: 429, text: 'too many notices', retryAfter: RETRY_AFTER.limited },
  'push-off': { status: 503, text: 'push is not turned on here', retryAfter: RETRY_AFTER.closed },
  apple: { status: 503, text: 'Apple did not take this now', retryAfter: RETRY_AFTER.limited },
  stopped: { status: 503, text: 'the relay is stopped', retryAfter: RETRY_AFTER.closed },
  'limit-reached': { status: 503, text: 'the relay has used up its limit for now', retryAfter: 'tomorrow' },
  unavailable: { status: 503, text: 'the relay cannot take this now', retryAfter: RETRY_AFTER.unavailable },
};

function refuse(env: Env, why: Refusal, detail?: string, wait?: number): Response {
  count(env, 'refused', why);
  const { status, text, retryAfter = undefined } = { ...REFUSALS[why], ...(wait === undefined ? {} : { retryAfter: wait }) };
  return new Response(`${text}${detail ? `: ${detail}` : ''}\n`, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      [REFUSAL_HEADER]: why,
      ...(retryAfter === undefined ? {} : { 'Retry-After': String(retryAfter === 'tomorrow' ? untilTomorrow(Date.now()) : retryAfter) }),
      ...(status === 426 ? { Upgrade: 'websocket' } : {}),
    },
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      await countRequest(env);
      const { pathname } = new URL(request.url);
      if (pathname === '/v1/connect' && request.method === 'GET') return await connect(request, env);
      if (pathname === '/v1/code' && request.method === 'POST') return await typedCode(request, env);
      const action = request.method === 'POST' ? PUSH_ROUTES[pathname] : undefined;
      if (action) {
        const answer: Response | Refused = await push(request, env, ctx, action);
        return 'refused' in answer ? refuse(env, answer.refused, answer.detail, answer.retryAfter) : answer;
      }
      return refuse(env, 'not-found');
    } catch (error) {
      // Unanswered, Cloudflare would say 500 with a page of its own. The errors
      // of a used-up daily or spending limit all begin with this word.
      return refuse(env, error instanceof Error && error.message.startsWith('Exceeded ') ? 'limit-reached' : 'unavailable');
    }
  },
} satisfies ExportedHandler<Env>;

/** An invite sealed under a typed code, left by a computer or taken by a phone. */
async function typedCode(request: Request, env: Env): Promise<Response> {
  if (stopped(env)) return refuse(env, 'stopped');
  const address = addressKeys(request.headers.get('CF-Connecting-IP'));
  if (!(await passes(address, env))) return refuse(env, 'address-limit');

  const body = await bodyOf(request, LIMITS.maxCodeBodyBytes);
  const asked = body === undefined ? undefined : decodeCodeRequest(new TextDecoder().decode(body));
  if (!asked?.ok) return refuse(env, 'bad-body', asked?.error);

  const from = address.site ?? address.own;
  const over = await dayOver(env, from, PRICE.code);
  if (over) return refuse(env, over);
  if (asked.value.type === 'code.leave') {
    const refused = await deskOf(env).leave(asked.value.address, asked.value.sealed, from);
    if (refused) return refuse(env, refused);
    count(env, 'code', 'left');
    return new Response(null, { status: 204 });
  }
  const answer = await deskOf(env).take(asked.value.address, from);
  if ('refused' in answer) return refuse(env, answer.refused);
  count(env, 'code', 'taken');
  return Response.json({ type: 'code.sealed', sealed: answer.sealed }, { headers: { 'Cache-Control': 'no-store' } });
}

async function connect(request: Request, env: Env): Promise<Response> {
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return refuse(env, 'no-upgrade');
  if (stopped(env)) return refuse(env, 'stopped');

  const address = addressKeys(request.headers.get('CF-Connecting-IP'));
  if (!(await passes(address, env))) return refuse(env, 'address-limit');

  const header = request.headers.get(AUTH_HEADER);
  if (header === null || header.length > LIMITS.maxHeaderBytes) return refuse(env, 'bad-header');
  const decoded = decodeAuth(header);
  if (!decoded.ok) return refuse(env, 'bad-header', decoded.error);
  const auth = decoded.value;
  const room = auth.room;
  // Decoding already requires a room of a connect; a push action is for another path.
  if (auth.action !== 'connect' || room === undefined) return refuse(env, 'bad-header', 'not a connect');

  if (!checkAuthTime(auth, Math.floor(Date.now() / 1000)).ok) return refuse(env, 'stale');
  if (!(await verifySignature(auth, new URL(request.url).host))) return refuse(env, 'bad-signature');

  // Counted by the key that proved itself, so nobody spends another's allowance,
  // and by room, since a phone has one key for every computer it is paired with.
  if (!(await env.CONNECT_LIMITER.limit({ key: `${auth.key} ${room}` })).success) return refuse(env, 'key-limit');

  const from = address.site ?? address.own;
  const over = await dayOver(env, from, PRICE.connect);
  if (over) return refuse(env, over);

  const admission: Admission = {
    role: auth.role, key: auth.key, room, ts: auth.ts, nonce: auth.nonce, from,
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
