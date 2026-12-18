/**
 * The names the end-to-end layer is built on (ADR-0088). The Noise code
 * itself lives elsewhere, on node:crypto and CryptoKit; these are the strings
 * and the prologue layout both sides must agree on byte for byte.
 */

/** Noise rev 34. AESGCM, not ChaChaPoly: Electron's BoringSSL has no chacha20-poly1305. */
export const NOISE_PROTOCOLS = {
  /** First contact: the QR secret is the psk, the phone the initiator. */
  pair: 'Noise_IKpsk1_25519_AESGCM_SHA256',
  /** Every later connection, the phone the initiator. */
  connect: 'Noise_IK_25519_AESGCM_SHA256',
  /** One way, computer to phone, sealed for the phone's static key. */
  push: 'Noise_K_25519_AESGCM_SHA256',
} as const;

/**
 * Each prologue is this ASCII label, then the room key's 32 bytes, then the
 * pairing id's 16 bytes (pair) or the phone's relay key's 32 bytes (connect,
 * push). Binding them means a handshake made for one room, pairing or phone
 * fails in any other.
 */
export const NOISE_PROLOGUE_LABELS = {
  pair: 'ordewell-pair/1',
  connect: 'ordewell-conn/1',
  push: 'ordewell-push/1',
} as const;
