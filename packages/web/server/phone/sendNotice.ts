import { createHash, randomBytes } from 'node:crypto';
import {
  RELAY_AUTH_HEADER, RELAY_PATHS, WireEncodeError, encodePushMessage, encodePushNotice, encodeRelayAuth, fromBase64url, pushCollapse, relayAuthSigningString,
  relayHostOf, sealPush, signEd25519, toBase64url, type ComputerIdentity, type PairedPhone, type PushNotice, type PushWait, type RelayAuth,
} from '@ordewell/core';
import { refusalWord, type NoticeTrouble } from './noticeTroubles';
import { askedWait } from './relayConnection';

/** Past what the relay waits for Apple. */
const ANSWER_MS = 20_000;
/** What the endpoint says a refusal is for. */
const REFUSAL_HEADER = 'ordewell-relay-refusal';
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

/** `why` is fit for the log: it names neither the phone nor the credential. */
interface NotTold {
  trouble: NoticeTrouble;
  why: string;
}

export type NoticeAnswer =
  | { kind: 'told' }
  /** Apple or the relay no longer knows the credential. */
  | ({ kind: 'gone' } & NotTold)
  | ({ kind: 'wait'; ms: number } & NotTold)
  | ({ kind: 'failed' } & NotTold);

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
  let word: NoticeTrouble | undefined;
  try {
    const response = await fetch(`${endpoint}${RELAY_PATHS.pushSend}`, {
      method: 'POST', headers: { 'content-type': 'application/json', [RELAY_AUTH_HEADER]: encodeRelayAuth({ ...auth, sig }) }, body,
      redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
    });
    status = response.status;
    asked = askedWait(response.headers.get('retry-after'));
    word = refusalWord(response.headers.get(REFUSAL_HEADER));
    // The status is the answer, whatever becomes of the rest.
    await response.body?.cancel().catch(() => undefined);
  } catch {
    return { kind: 'failed', trouble: 'no-answer', why: 'it did not answer' };
  }
  if (status === 202) return { kind: 'told' };
  const why = `it answered ${status}${word ? ` (${word})` : ''}`;
  if (status === 410) return { kind: 'gone', trouble: 'no-credential', why };
  const trouble = word ?? 'refused';
  if (status === 429 || status === 503) return { kind: 'wait', ms: asked ?? UNSAID_WAIT_MS, trouble, why };
  return { kind: 'failed', trouble, why };
}

/** Without the folder where it does not fit, and without the session where its id does not: a tap then opens the computer's list. */
function plaintext({ session, ...words }: NoticeToSend['words'], workspace: string | undefined): string {
  const notice: PushNotice = { v: 1, id: toBase64url(randomBytes(16)), ts: nowSeconds(), ...words };
  for (const opens of [{ session, workspace }, { session }]) {
    try {
      return encodePushNotice({ ...notice, ...opens });
    } catch (err) {
      if (!(err instanceof WireEncodeError)) throw err;
    }
  }
  return encodePushNotice(notice);
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000);
