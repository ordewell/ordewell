/**
 * The primitives of the suite `25519_AESGCM_SHA256` (Noise rev 34, sections
 * 12.1, 12.3, 12.4) on node:crypto alone, so the daemon runs them in the
 * standalone binary and in Electron's utility process, which is BoringSSL.
 */
import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, sign, timingSafeEqual,
} from 'node:crypto';
import { fromBase64url } from '../relay/codec';

export const DHLEN = 32;
export const HASHLEN = 32;
export const TAGLEN = 16;
/** Noise rev 34, section 3: no Noise message is longer. */
export const MAX_MESSAGE_BYTES = 65535;

/**
 * Why a Noise operation was refused. The message names the code and the step,
 * never a key, a secret or a plaintext, so it may be logged.
 */
export type NoiseErrorCode =
  | 'decrypt' // an AEAD check failed: a wrong key, psk or prologue, or a changed, replayed, reordered or truncated message
  | 'short' // shorter than the message's fixed parts and tag
  | 'too-large' // longer than a Noise message may be, or than the session allows
  | 'low-order' // a peer key whose Diffie-Hellman result is all zeros
  | 'bad-key' // a key that is not 32 bytes
  | 'bad-frame' // a decrypted transport frame of no known kind
  | 'state' // a call out of turn, or on a session that already failed
  | 'nonce-exhausted'
  | 'unsupported' // a protocol name this implementation does not speak
  | 'wrong-peer' // a first message whose relay key is not the peer the relay named
  | 'unknown-device' // a phone not in devices.json
  | 'no-pairing' // no pending pairing, or it expired, or another daemon took it
  | 'bad-confirm' // a pairing's first transport message that is not a confirmation
  | 'too-many-phones' // a pairing past the eight phones a computer pairs
  | 'store' // devices.json could not be read or written
  | 'unpadded'; // a push notice not padded to its bucket, whose length would show

export class NoiseError extends Error {
  constructor(readonly code: NoiseErrorCode, detail: string) {
    super(`noise ${code}: ${detail}`);
    this.name = 'NoiseError';
  }
}

// DER wrappers around a raw X25519 key (RFC 8410), the only raw import node:crypto offers on every runtime.
const X25519_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X25519_SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const ED25519_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');

export interface RawKeyPair {
  publicKey: Buffer;
  privateKey: Buffer;
}

function checkKey(key: Uint8Array, what: string): Buffer {
  if (key.length !== DHLEN) throw new NoiseError('bad-key', `${what} is ${key.length} bytes, not ${DHLEN}`);
  return Buffer.from(key);
}

/** The X25519 public key of a 32-byte private scalar. */
export function x25519PublicKey(privateKey: Uint8Array): Buffer {
  const key = createPrivateKey({ key: Buffer.concat([X25519_PKCS8, checkKey(privateKey, 'a private key')]), format: 'der', type: 'pkcs8' });
  return createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(X25519_SPKI.length);
}

export function generateX25519(): RawKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  return {
    privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(X25519_PKCS8.length),
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(X25519_SPKI.length),
  };
}

/** An Ed25519 key pair, the private half as its 32-byte seed. */
export function generateEd25519(): RawKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(ED25519_PKCS8.length),
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(X25519_SPKI.length),
  };
}

/** The Ed25519 signature of `message` by a relay key, from its 32-byte seed. */
export function signEd25519(seed: Uint8Array, message: Uint8Array): Buffer {
  return sign(null, message, createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, checkKey(seed, 'a private key')]), format: 'der', type: 'pkcs8' }));
}

const ZERO_DH = Buffer.alloc(DHLEN);

/**
 * X25519, refusing a peer key of small order. OpenSSL and BoringSSL both fail
 * the derivation when the result is all zeros; the explicit check keeps the
 * refusal whatever a runtime does, as Noise's section 12.1 allows.
 */
export function dh(privateKey: Uint8Array, publicKey: Uint8Array): Buffer {
  const priv = createPrivateKey({ key: Buffer.concat([X25519_PKCS8, checkKey(privateKey, 'a private key')]), format: 'der', type: 'pkcs8' });
  const pub = createPublicKey({ key: Buffer.concat([X25519_SPKI, checkKey(publicKey, 'a peer key')]), format: 'der', type: 'spki' });
  let shared: Buffer;
  try {
    shared = diffieHellman({ privateKey: priv, publicKey: pub });
  } catch {
    throw new NoiseError('low-order', 'the peer key gives no shared secret');
  }
  if (timingSafeEqual(shared, ZERO_DH)) throw new NoiseError('low-order', 'the peer key gives no shared secret');
  return shared;
}

/** AESGCM's nonce: 32 bits of zeros, then the counter as 64 bits big-endian (section 12.3). */
function nonceOf(counter: bigint): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(counter, 4);
  return nonce;
}

export function encrypt(key: Uint8Array, counter: bigint, ad: Uint8Array, plaintext: Uint8Array): Buffer {
  const cipher = createCipheriv('aes-256-gcm', key, nonceOf(counter), { authTagLength: TAGLEN });
  cipher.setAAD(ad);
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

export function decrypt(key: Uint8Array, counter: bigint, ad: Uint8Array, ciphertext: Uint8Array): Buffer {
  if (ciphertext.length < TAGLEN) throw new NoiseError('short', 'a ciphertext shorter than its tag');
  const body = ciphertext.subarray(0, ciphertext.length - TAGLEN);
  const decipher = createDecipheriv('aes-256-gcm', key, nonceOf(counter), { authTagLength: TAGLEN });
  decipher.setAAD(ad);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAGLEN));
  try {
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw new NoiseError('decrypt', 'authentication failed');
  }
}

export function hash(...parts: Uint8Array[]): Buffer {
  const h = createHash('sha256');
  for (const part of parts) h.update(part);
  return h.digest();
}

function hmac(key: Uint8Array, ...parts: Uint8Array[]): Buffer {
  const mac = createHmac('sha256', key);
  for (const part of parts) mac.update(part);
  return mac.digest();
}

/** Noise's HKDF (section 4.3), two or three outputs. */
export function hkdf(chainingKey: Uint8Array, input: Uint8Array, outputs: 2 | 3): Buffer[] {
  const temp = hmac(chainingKey, input);
  const first = hmac(temp, Uint8Array.of(1));
  const second = hmac(temp, first, Uint8Array.of(2));
  if (outputs === 2) return [first, second];
  return [first, second, hmac(temp, second, Uint8Array.of(3))];
}

/** A key or id from a file or URI, as base64url of `length` bytes. */
export function fromKey(text: string, length = DHLEN): Buffer {
  const bytes = fromBase64url(text);
  if (!bytes || bytes.length !== length) throw new NoiseError('bad-key', `a stored key is not ${length} bytes of base64url`);
  return Buffer.from(bytes);
}

/** Equal, in time that depends on the length alone. */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}
