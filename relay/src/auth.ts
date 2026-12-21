import { fromBase64url, signingString, type Auth } from './codec';

/**
 * True when `auth.sig` is `auth.key`'s Ed25519 signature over the signing
 * string for `host`. WebCrypto, so the relay needs no Node compatibility.
 * A key that is not a point on the curve, or a signature of the wrong
 * length, is a refusal and not an error.
 */
export async function verifySignature(auth: Auth, host: string): Promise<boolean> {
  const key = fromBase64url(auth.key);
  const sig = fromBase64url(auth.sig);
  if (key?.length !== 32 || sig?.length !== 64) return false;
  try {
    const publicKey = await crypto.subtle.importKey('raw', key, { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, publicKey, sig, new TextEncoder().encode(signingString(auth, host)));
  } catch {
    return false;
  }
}
