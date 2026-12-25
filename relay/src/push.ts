/**
 * The three push routes (ADR-0088, "Push"): a phone registers Apple's device
 * token for a credential, its computer sends a sealed notice with that, and the
 * phone takes it back. What is looked at here needs no object; the `PushDesk`
 * holds the rest. It is this Worker that waits for Apple, so that the desk, one
 * object for everybody, is not billed for the wait nor held to its connections.
 */
import { addressKeys, passes } from './address';
import { askApple, pushIsOff } from './apple';
import { verifySignature } from './auth';
import { bodyOf } from './body';
import { AUTH_HEADER, LIMITS, checkAuthTime, decodeAuth, decodePushRequest, toBase64url, type Action } from './codec';
import { count, type Refused } from './counts';
import { PRICE, dayOver } from './day';
import { pushDeskOf } from './pushDesk';
import { stopped } from './stop';

export const PUSH_ROUTES: Record<string, Exclude<Action, 'connect'> | undefined> = {
  '/v1/push/register': 'push.register',
  '/v1/push/send': 'push.send',
  '/v1/push/unregister': 'push.unregister',
};

const sha256 = async (bytes: Uint8Array): Promise<string> => toBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));

export async function push(request: Request, env: Env, action: Exclude<Action, 'connect'>): Promise<Response | Refused> {
  if (stopped(env)) return { refused: 'stopped' };
  if (action !== 'push.unregister' && pushIsOff(env)) return { refused: 'push-off' };
  const address = addressKeys(request.headers.get('CF-Connecting-IP'));
  if (!(await passes(address, env))) return { refused: 'address-limit' };

  const header = request.headers.get(AUTH_HEADER);
  if (header === null || header.length > LIMITS.maxHeaderBytes) return { refused: 'bad-header' };
  const decoded = decodeAuth(header);
  if (!decoded.ok) return { refused: 'bad-header', detail: decoded.error };
  const auth = decoded.value;
  if (auth.action !== action) return { refused: 'bad-header', detail: `not a ${action}` };
  if (!checkAuthTime(auth, Math.floor(Date.now() / 1000)).ok) return { refused: 'stale' };
  const body = await bodyOf(request, LIMITS.maxPushBodyBytes);
  if (!body) return { refused: 'too-large' };
  if (auth.body !== (await sha256(body)) || !(await verifySignature(auth, new URL(request.url).host))) return { refused: 'bad-signature' };

  const from = address.site ?? address.own;
  const over = await dayOver(env, from, PRICE.push);
  if (over) return { refused: over };

  const asked = decodePushRequest(new TextDecoder().decode(body));
  if (!asked.ok) return { refused: asked.error === 'too-large' ? 'too-large' : 'bad-body', detail: asked.error };
  const message = asked.value;
  if (message.type !== action) return { refused: 'bad-body', detail: `not a ${action}` };

  const desk = pushDeskOf(env);
  const signed = { key: auth.key, ts: auth.ts, nonce: auth.nonce, from };
  if (message.type === 'push.register') {
    const given = await desk.register(signed, message.token, message.environment);
    if ('refused' in given) return given;
    count(env, 'push', 'registered');
    return Response.json({ type: 'push.credential', credential: given.credential }, { headers: { 'Cache-Control': 'no-store' } });
  }
  // The desk is never shown a credential it did not make itself.
  const hash = await sha256(new TextEncoder().encode(message.credential));
  if (message.type === 'push.unregister') {
    await desk.unregister(auth.key, hash);
    count(env, 'push', 'unregistered');
    return new Response(null, { status: 204 });
  }

  const to = await desk.send(signed, hash);
  if ('refused' in to) return to;
  const { status, reason } = await askApple({ ...message, token: to.token, environment: to.environment }, to.appleToken);
  count(env, 'apple', reason);
  if (status === 200) return new Response(null, { status: 202 });
  if (status === 410 || (status === 400 && (reason === 'BadDeviceToken' || reason === 'DeviceTokenNotForTopic'))) {
    await desk.forget(hash);
    return { refused: 'no-credential' };
  }
  if (status === 429) return { refused: 'push-limit' };
  if (reason === 'ExpiredProviderToken') await desk.expired(to.environment, to.appleToken);
  return { refused: 'apple' };
}
