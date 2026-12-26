import { createHash, randomBytes } from 'node:crypto';
import {
  RELAY_AUTH_HEADER, RELAY_PATHS, WireEncodeError, encodePushMessage, encodePushNotice, encodeRelayAuth, fromBase64url, pushCollapse, relayAuthSigningString,
  relayHostOf, sealPush, signEd25519, toBase64url, type ComputerIdentity, type PairedPhone, type PushNotice, type PushWait, type RelayAuth,
} from '@ordewell/core';
import { askedWait } from './relayConnection';

/** Past what the relay waits for Apple. */
const ANSWER_MS = 20_000;
/** A refusal that gives no time of its own. */
const UNSAID_WAIT_MS = 60_000;

export interface NoticeToSend {
  /** `OFFICIAL_PUSH_URL`, or a test's stand-in. */
  endpoint: string;
  identity: ComputerIdentity;
  phone: PairedPhone & { push: string };
  words: Pick<PushNotice, 'kind' | 'title' | 'body' | 'session'>;
  /** The folder of the session it opens. */
  workspace?: string;
  about: Omit<PushWait, 'phone'>;
  timeoutMs?: number;
}

export type NoticeAnswer =
  | { kind: 'told' }
  /** Apple or the relay no longer knows the credential. */
  | { kind: 'gone' }
  | { kind: 'wait'; ms: number }
  /** `why` is fit for the log: it names neither the phone nor the credential. */
  | { kind: 'failed'; why: string };

/**
 * Seals one notice for one phone and hands it to the push endpoint (ADR-0088,
 * "Push"), which reads its size, the credential and an opaque id, and no more.
 */
export async function sendNotice({ endpoint, identity, phone, words, workspace, about, timeoutMs = ANSWER_MS }: NoticeToSend): Promise<NoticeAnswer> {
  const key = (text: string): Uint8Array => fromBase64url(text) as Uint8Array;
  const computerNoise = key(identity.noise.private);
  const ciphertext = sealPush({
    computerNoise, phoneNoise: key(phone.noise), room: key(identity.relay.public), phoneRelay: key(phone.relay), notice: Buffer.from(plaintext(words, workspace)),
  });
  const body = encodePushMessage({
    type: 'push.send', credential: phone.push, ciphertext: toBase64url(ciphertext), collapse: pushCollapse(computerNoise, { phone: phone.relay, ...about }),
  });
  const auth: Omit<RelayAuth, 'sig'> = {
    action: 'push.send', role: 'computer', key: identity.relay.public, ts: nowSeconds(), nonce: toBase64url(randomBytes(16)), body: toBase64url(createHash('sha256').update(body).digest()),
  };
  const sig = toBase64url(signEd25519(key(identity.relay.private), Buffer.from(relayAuthSigningString(auth, relayHostOf(endpoint)))));
  let status: number;
  let asked: number | undefined;
  try {
    const response = await fetch(`${endpoint}${RELAY_PATHS.pushSend}`, {
      method: 'POST', headers: { 'content-type': 'application/json', [RELAY_AUTH_HEADER]: encodeRelayAuth({ ...auth, sig }) }, body,
      redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
    });
    status = response.status;
    asked = askedWait(response.headers.get('retry-after'));
    // The status is the answer, whatever becomes of the rest.
    await response.body?.cancel().catch(() => undefined);
  } catch {
    return { kind: 'failed', why: 'it did not answer' };
  }
  if (status === 202) return { kind: 'told' };
  if (status === 410) return { kind: 'gone' };
  if (status === 429 || status === 503) return { kind: 'wait', ms: asked ?? UNSAID_WAIT_MS };
  return { kind: 'failed', why: `it answered ${status}` };
}

/** Without the folder where it does not fit: a tap then opens the computer's list. */
function plaintext(words: NoticeToSend['words'], workspace: string | undefined): string {
  const notice: PushNotice = { v: 1, id: toBase64url(randomBytes(16)), ts: nowSeconds(), ...words };
  if (workspace === undefined) return encodePushNotice(notice);
  try {
    return encodePushNotice({ ...notice, workspace });
  } catch (err) {
    if (!(err instanceof WireEncodeError)) throw err;
    return encodePushNotice(notice);
  }
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000);
