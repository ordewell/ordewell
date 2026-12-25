/**
 * Apple's push service (APNs), as the relay speaks to it (ADR-0088, "Push"): the
 * keys the owner set, the token made from one, and one request for one notice.
 * Nothing here is ever logged: the token, the device token and the notice are
 * in one request and in no error.
 */
import { toBase64url, type PushEnvironment } from './codec';
import { APPLE_ANSWER_MS, NOTICE_LASTS_SECONDS } from './limits';
import { pushStopped } from './stop';

const TOPIC = 'ai.ordewell.app';
const HOSTS: Record<PushEnvironment, string> = { production: 'api.push.apple.com', sandbox: 'api.sandbox.push.apple.com' };

export interface AppleKey {
  /** The `.p8` file as Apple gives it: a PKCS #8 key in PEM. */
  pem: string;
  id: string;
  team: string;
}

/** The owner's key for one of Apple's two services. None while push is switched off, or while a part of it is missing. */
export function appleKey(env: Env, environment: PushEnvironment): AppleKey | undefined {
  if (pushStopped(env)) return undefined;
  const [pem, id] = environment === 'production' ? [env.APNS_KEY, env.APNS_KEY_ID] : [env.APNS_SANDBOX_KEY, env.APNS_SANDBOX_KEY_ID];
  const key = { pem: (pem ?? '').trim(), id: (id ?? '').trim(), team: (env.APNS_TEAM_ID ?? '').trim() };
  return key.pem && key.id && key.team ? key : undefined;
}

export const pushIsOff = (env: Env): boolean => !appleKey(env, 'production') && !appleKey(env, 'sandbox');

/** The token Apple knows the relay by, good for an hour from `now`. */
export async function signAppleToken({ pem, id, team }: AppleKey, now: number): Promise<string> {
  const der = Uint8Array.from(atob(pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '')), (char) => char.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const part = (value: object) => toBase64url(new TextEncoder().encode(JSON.stringify(value)));
  const text = `${part({ alg: 'ES256', kid: id })}.${part({ iss: team, iat: Math.floor(now / 1000) })}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(text));
  return `${text}.${toBase64url(new Uint8Array(sig))}`;
}

/** Why Apple refused, in its own words. Only these are counted, so that nothing else it might say is. */
const REASONS = [
  'BadCertificate', 'BadCertificateEnvironment', 'BadCollapseId', 'BadDeviceToken', 'BadEnvironmentKeyIdInToken',
  // Not on Apple's page; developers are told it for a key of the other environment.
  'BadEnvironmentKeyInToken', 'BadExpirationDate', 'BadMessageId', 'BadPath', 'BadPriority', 'BadTopic', 'DeviceTokenNotForTopic', 'DuplicateHeaders', 'ExpiredProviderToken', 'ExpiredToken', 'Forbidden', 'IdleTimeout',
  'InternalServerError', 'InvalidProviderToken', 'InvalidPushType', 'MethodNotAllowed', 'MissingDeviceToken', 'MissingProviderToken', 'MissingTopic',
  'PayloadEmpty', 'PayloadTooLarge', 'ServiceUnavailable', 'Shutdown', 'TooManyProviderTokenUpdates', 'TooManyRequests', 'TopicDisallowed',
  'Unregistered', 'UnrelatedKeyIdInToken',
] as const;
/** `NoAnswer`: none in time, or no connection. `Other`: a reason that is not in the list. Both are ours. */
export type AppleReason = (typeof REASONS)[number] | 'Taken' | 'NoAnswer' | 'Other';

export interface AppleAnswer {
  status: number;
  reason: AppleReason;
}

export async function askApple(
  notice: { token: string; environment: PushEnvironment; ciphertext: string; collapse?: string },
  appleToken: string,
): Promise<AppleAnswer> {
  try {
    const response = await fetch(`https://${HOSTS[notice.environment]}/3/device/${notice.token}`, {
      method: 'POST',
      // Followed, a redirect would take the relay's token elsewhere.
      redirect: 'manual',
      signal: AbortSignal.timeout(APPLE_ANSWER_MS),
      headers: {
        authorization: `bearer ${appleToken}`,
        'apns-topic': TOPIC,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'apns-expiration': String(Math.floor(Date.now() / 1000) + NOTICE_LASTS_SECONDS),
        ...(notice.collapse === undefined ? {} : { 'apns-collapse-id': notice.collapse }),
      },
      body: JSON.stringify({
        aps: { alert: { title: 'Ordewell', body: 'News from one of your computers.' }, sound: 'default', 'mutable-content': 1 },
        ordewell: { v: 1, ciphertext: notice.ciphertext },
      }),
    });
    if (response.status === 200) return { status: 200, reason: 'Taken' };
    const said = await response.json<{ reason?: unknown }>().catch(() => undefined);
    return { status: response.status, reason: REASONS.find((reason) => reason === said?.reason) ?? 'Other' };
  } catch {
    return { status: 0, reason: 'NoAnswer' };
  }
}
