/**
 * A pairing invite sealed under a code short enough to type (ADR-0088, "A
 * typed code"). The relay holds the sealed invite and is not trusted, so all
 * that keeps it out is what a guess costs: the code's 60 bits and the slow
 * function in front of them. Held to protocol/vectors/code.json, with the iOS
 * app's `TypedCode`.
 */
import { pbkdf2, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { toBase64url } from '../relay/codec';
import { encodePairingUri, type PairingInvite } from '../relay/pairing';
import { TYPED_CODE_ALPHABET, TYPED_CODE_LENGTH } from '../relay/typedCode';
import { HASHLEN, encrypt, hkdf } from './crypto';

const LABEL = 'ordewell-code/1';
/** 0.7 seconds on the oldest iPhone the app runs on, by the ADR's estimate. Another number is another protocol. */
const ROUNDS = 2 ** 21;
/** An invite is padded to this, so the relay learns nothing from its length. */
const PLAINTEXT_BYTES = 1024;
const DAY_SECONDS = 86_400;

/** Twelve characters from the system's random source. */
export function makeTypedCode(): string {
  // 32 characters divide a byte's 256 values evenly, so none is likelier than another.
  return Array.from(randomBytes(TYPED_CODE_LENGTH), (byte) => TYPED_CODE_ALPHABET[byte % TYPED_CODE_ALPHABET.length]).join('');
}

/** What the relay is given: where the phone will look, and what it will find. Both base64url. */
export interface SealedInvite {
  address: string;
  sealed: string;
}

/** `invite` under `code`, or undefined for one too long to be sealed, whose QR code still works. */
export async function sealUnderCode(code: string, invite: PairingInvite): Promise<SealedInvite | undefined> {
  const uri = Buffer.from(encodePairingUri(invite));
  if (uri.length > PLAINTEXT_BYTES) return undefined;
  const day = Math.floor(invite.expires / DAY_SECONDS);
  // One block: more would cost us and not whoever guesses, who needs the first alone.
  const slow = await promisify(pbkdf2)(code, `${LABEL} ${day}`, ROUNDS, HASHLEN, 'sha256');
  const [address, key] = hkdf(Buffer.from(LABEL), slow, 2);
  // The first and only message under this key, so its nonce may be the counter's first.
  return { address: toBase64url(address), sealed: toBase64url(encrypt(key, 0n, address, Buffer.concat([uri, Buffer.alloc(PLAINTEXT_BYTES - uri.length, ' ')]))) };
}
